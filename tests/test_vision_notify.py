"""Notifiers: webhook, ntfy and Home Assistant payloads; failures never raise."""
from __future__ import annotations

import base64
import json
import logging
import secrets

import httpx

from forge.config import NotifierConfig
from forge.vision.notify import Notifier

try:
    from test_vision_stubs import jpeg, make_config
except ImportError:  # tests/ collected as a package
    from tests.test_vision_stubs import jpeg, make_config

ATT = {"id": "a_test1234", "created_at": 1.0, "kind": "print_failure", "job_id": "j_1", "title": "Print paused: spaghetti",
       "message": "Tangled strands over the part.", "snapshot_url": "/api/snapshots/20261207/101010-000-bed.jpg",
       "options": [{"action": "resume", "label": "Resume"}, {"action": "cancel", "label": "Cancel print"},
                   {"action": "ignore", "label": "Ignore 10 min"}, {"action": "retry_check", "label": "Check again"}],
       "status": "open", "answer": None}


def capture():
    requests: list[httpx.Request] = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200)

    return requests, httpx.MockTransport(handler)


def notifier(tmp_path, notify, public_url="https://forge.test", transport=None):
    return Notifier(make_config(tmp_path, notify=notify, public_url=public_url), transport=transport)


async def test_webhook_payload_with_photo_and_token(tmp_path):
    token = secrets.token_urlsafe(10)
    (tmp_path / "hook.token").write_text(token)
    reqs, transport = capture()
    n = notifier(tmp_path, [NotifierConfig(kind="webhook", url="http://hooks.test/forge", token_file=str(tmp_path / "hook.token"))],
                 transport=transport)
    await n.attention_new(ATT, jpeg(2), key="k123")
    [req] = reqs
    body = json.loads(req.content)
    assert req.headers["authorization"] == f"Bearer {token}"
    assert body["event"] == "attention.new" and body["attention"] == ATT
    assert body["snapshot_url"] == "https://forge.test/api/snapshots/20261207/101010-000-bed.jpg"
    assert body["answer_url"] == "https://forge.test/api/attention/a_test1234/answer?key=k123"
    assert base64.b64decode(body["snapshot_b64"]) == jpeg(2)
    await n.attention_closed({**ATT, "status": "answered"})
    closed = json.loads(reqs[1].content)
    assert closed["event"] == "attention.answered" and closed["snapshot_b64"] is None and closed["answer_url"] is None


async def test_ntfy_attaches_the_photo_and_answer_buttons(tmp_path):
    token = secrets.token_urlsafe(10)
    (tmp_path / "ntfy.token").write_text(token)
    reqs, transport = capture()
    n = notifier(tmp_path, [NotifierConfig(kind="ntfy", url="https://ntfy.test/", topic="forge prints",
                                           token_file=str(tmp_path / "ntfy.token"))], transport=transport)
    await n.attention_new({**ATT, "title": "Druck pausiert: Spaghetti — prüfen"}, jpeg(3), key="k9")
    [req] = reqs
    assert req.method == "PUT" and req.url.raw_path == b"/forge%20prints"
    assert req.content == jpeg(3) and req.headers["filename"] == "a_test1234.jpg"
    assert req.headers["message"] == "Tangled strands over the part."
    title = req.headers["title"]
    assert title.startswith("=?UTF-8?B?") and base64.b64decode(title[10:-2]).decode() == "Druck pausiert: Spaghetti — prüfen"
    assert req.headers["priority"] == "5" and req.headers["click"] == "https://forge.test/"
    assert req.headers["authorization"] == f"Bearer {token}"
    actions = json.loads(req.headers["actions"])
    assert [a["label"] for a in actions] == ["Resume", "Cancel print", "Ignore 10 min"]   # ntfy's limit is 3
    assert all(a["action"] == "http" and a["method"] == "POST" for a in actions)
    assert actions[0]["url"] == "https://forge.test/api/attention/a_test1234/answer?key=k9"
    assert json.loads(actions[2]["body"]) == {"action": "ignore", "by": "ntfy"}
    await n.attention_closed(ATT)
    assert len(reqs) == 1   # ntfy is not told about answers


async def test_ntfy_without_photo_or_public_url(tmp_path):
    reqs, transport = capture()
    n = notifier(tmp_path, [NotifierConfig(kind="ntfy", url="https://ntfy.test", topic="t")], public_url="", transport=transport)
    await n.attention_new(ATT, None)
    [req] = reqs
    assert req.method == "POST" and req.content == b"Tangled strands over the part."
    assert "actions" not in req.headers and "click" not in req.headers and "authorization" not in req.headers


async def test_home_assistant_actionable_notification_and_clear(tmp_path):
    token = secrets.token_urlsafe(16)
    (tmp_path / "ha.token").write_text(token)
    reqs, transport = capture()
    n = notifier(tmp_path, [NotifierConfig(kind="homeassistant", url="http://ha.test:8123", service="notify.mobile_app_phone",
                                           token_file=str(tmp_path / "ha.token"))], transport=transport)
    await n.attention_new(ATT, jpeg())
    req = reqs[0]
    assert req.url.path == "/api/services/notify/mobile_app_phone"
    assert req.headers["authorization"] == f"Bearer {token}"
    body = json.loads(req.content)
    assert body["title"] == ATT["title"] and body["message"] == ATT["message"]
    data = body["data"]
    assert data["image"] == "https://forge.test" + ATT["snapshot_url"] and data["tag"] == "forge-a_test1234"
    assert data["actions"][0] == {"action": "FORGE:a_test1234:resume", "title": "Resume"} and len(data["actions"]) == 3
    assert data["priority"] == "high" and data["url"] == "https://forge.test/"
    await n.attention_closed({**ATT, "status": "answered"})
    assert json.loads(reqs[1].content) == {"message": "clear_notification", "data": {"tag": "forge-a_test1234"}}


async def test_failures_are_logged_never_raised(tmp_path, caplog):
    def broken(request):
        if "hooks" in request.url.host:
            raise httpx.ConnectError("down", request=request)
        return httpx.Response(500)

    n = notifier(tmp_path, [NotifierConfig(kind="webhook", url="http://hooks.test/x"),
                            NotifierConfig(kind="ntfy", url="https://ntfy.test", topic="t"),
                            NotifierConfig(kind="homeassistant", url="http://ha.test", service="x"),   # no token
                            NotifierConfig(kind="webhook")],                                          # no url
                 transport=httpx.MockTransport(broken))
    with caplog.at_level(logging.WARNING, logger="forge.vision.notify"):
        await n.attention_new(ATT, jpeg())
    text = caplog.text
    assert "webhook (attention.new) failed: ConnectError" in text and "ntfy (attention.new) failed: HTTP 500" in text
    assert "homeassistant (attention.new) failed: ValueError" in text
    assert "hooks.test" not in text and "ntfy.test" not in text
