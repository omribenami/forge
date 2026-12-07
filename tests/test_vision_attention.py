"""Attention requests: open/persist/publish/notify, answers acting on the right job, expiry."""
from __future__ import annotations

import asyncio
import base64
import json
from types import SimpleNamespace

import httpx
import pytest

from forge.config import NotifierConfig
from forge.events import EventBus
from forge.vision.attention import AttentionBoard, AttentionError
from forge.vision.notify import Notifier

try:
    from test_vision_stubs import Recorder, StubJobs, jpeg, make_config, printing_job, services
except ImportError:  # tests/ collected as a package
    from tests.test_vision_stubs import Recorder, StubJobs, jpeg, make_config, printing_job, services


def build(tmp_path, job=None, vision=None):
    sent: list[dict] = []

    def hook(request):
        sent.append(json.loads(request.content))
        return httpx.Response(204)

    cfg = make_config(tmp_path, notify=[NotifierConfig(kind="webhook", url="http://hooks.test/forge")])
    bus = EventBus()
    rec = Recorder(bus)
    svc = services(cfg, bus, jobs=StubJobs(job), vision=vision)
    board = AttentionBoard(cfg, bus, svc, notifier=Notifier(cfg, transport=httpx.MockTransport(hook)))
    svc.attention = board
    return SimpleNamespace(cfg=cfg, bus=bus, rec=rec, svc=svc, board=board, jobs=svc.jobs, sent=sent)


async def test_open_persists_publishes_and_notifies(tmp_path):
    r = build(tmp_path, printing_job(state="paused"))
    att = r.board.open(kind="filament", title="Filament change", message="Load the next colour.",
                       job_id="j_test1", snapshot=jpeg(4))
    assert att["status"] == "open" and att["id"].startswith("a_") and "key" not in att
    assert [o["action"] for o in att["options"]] == ["resume", "cancel"]
    assert r.rec.of("attention.new") == [att]
    saved = json.loads((r.cfg.data / "state" / "attention.json").read_text())["items"][0]
    assert saved["id"] == att["id"] and saved["key"]
    await r.board.drain()
    [hook] = r.sent
    assert hook["event"] == "attention.new" and hook["attention"] == att
    assert base64.b64decode(hook["snapshot_b64"]) == jpeg(4)
    assert hook["snapshot_url"] == "http://forge.test:8484" + att["snapshot_url"]
    assert hook["answer_url"] == f"http://forge.test:8484/api/attention/{att['id']}/answer?key={saved['key']}"
    reloaded = AttentionBoard(r.cfg, EventBus(), r.svc)
    assert reloaded.get(att["id"]) == att


async def test_open_from_async_code_and_other_threads(tmp_path):
    r = build(tmp_path)
    await r.board.start()
    awaited = await r.board.open(kind="needs_input", title="Printer error", message="Thermal runaway")
    assert awaited["kind"] == "needs_input" and awaited["options"] == [{"action": "custom", "label": "OK"}]
    from_thread = await asyncio.to_thread(r.board.open, "needs_input", "From a thread", "serial reader",
                                          None, b"", None, ["resume", {"action": "flush", "label": "Flush"}])
    await asyncio.sleep(0.05)
    assert from_thread["options"] == [{"action": "resume", "label": "Resume"}, {"action": "custom", "label": "Flush"}]
    assert [a["id"] for a in r.rec.of("attention.new")] == [awaited["id"], from_thread["id"]]
    with pytest.raises(ValueError):
        r.board.open(kind="party", title="x", message="y")
    await r.board.stop()


async def test_answers_resume_and_cancel_the_job(tmp_path):
    r = build(tmp_path, printing_job(state="paused"))
    a = r.board.open(kind="print_failure", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    done = await r.board.answer(a["id"], "resume", note="looks fine", by="omarchy")
    assert r.jobs.names() == ["resume"]
    assert done["status"] == "answered" and done["answer"]["by"] == "omarchy" and done["answer"]["note"] == "looks fine"
    assert r.rec.of("attention.answered") == [done]
    r.jobs.job["state"] = "paused"
    b = r.board.open(kind="print_failure", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    await r.board.answer(b["id"], "cancel", by="phone")
    assert r.jobs.calls[-1] == ("cancel", "attention: cancelled by phone")
    await r.board.drain()
    assert [s["event"] for s in r.sent].count("attention.answered") == 2


async def test_answer_errors(tmp_path):
    r = build(tmp_path, printing_job(state="paused"))
    a = r.board.open(kind="filament", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    key = json.loads((r.cfg.data / "state" / "attention.json").read_text())["items"][0]["key"]
    cases = [("a_missing", "resume", None, 404), (a["id"], "ignore", None, 400), (a["id"], "dance", None, 400),
             (a["id"], "resume", "wrong-key", 403)]
    for att_id, action, k, status in cases:
        with pytest.raises(AttentionError) as err:
            await r.board.answer(att_id, action, key=k)
        assert err.value.status == status
    await r.board.answer(a["id"], "resume", key=key)
    with pytest.raises(AttentionError) as err:
        await r.board.answer(a["id"], "resume")
    assert err.value.status == 409

    async def broken():
        raise RuntimeError("printer offline")

    r.jobs.job["state"] = "paused"
    r.jobs.resume = broken
    b = r.board.open(kind="filament", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    with pytest.raises(AttentionError) as err:
        await r.board.answer(b["id"], "resume")
    assert err.value.status == 409 and "printer offline" in err.value.detail
    assert r.board.get(b["id"])["status"] == "open"   # still waiting for a working answer
    await r.board.drain()


async def test_stale_answers_do_not_touch_a_newer_print(tmp_path):
    r = build(tmp_path, printing_job(id="j_new", state="paused"))
    old = r.board.open(kind="print_failure", title="t", message="m", job_id="j_old", snapshot=jpeg())
    await r.board.answer(old["id"], "resume")
    other = r.board.open(kind="print_failure", title="t", message="m", job_id="j_old", snapshot=jpeg())
    await r.board.answer(other["id"], "cancel")
    assert r.jobs.names() == []
    await r.board.drain()


async def test_requests_expire_when_their_situation_is_over(tmp_path):
    r = build(tmp_path, printing_job(state="paused"))
    await r.board.start()
    fil = r.board.open(kind="filament", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    info = r.board.open(kind="needs_input", title="t", message="m", snapshot=jpeg())
    r.bus.publish("job.update", printing_job(state="paused"))
    r.bus.publish("job.update", printing_job(state="printing"))   # resumed on the printer itself
    assert r.board.get(fil["id"])["status"] == "expired"
    assert r.rec.of("attention.answered")[-1]["id"] == fil["id"]
    pf = r.board.open(kind="print_failure", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    done = r.board.open(kind="done", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    r.bus.publish("job.finished", printing_job(state="cancelled"))
    assert r.board.get(pf["id"])["status"] == "expired" and r.board.get(done["id"])["status"] == "open"
    r.bus.publish("job.update", printing_job(id="j_two", state="starting"))
    assert r.board.get(done["id"])["status"] == "expired"
    assert r.board.get(info["id"])["status"] == "open"          # not tied to a job: stays
    await r.board.stop()


async def test_a_printer_error_message_survives_the_failed_job(tmp_path):
    class Cam:
        id = "bed"

        async def snapshot(self):
            await asyncio.sleep(0.05)   # the photo is still on its way when the job fails
            return jpeg(8)

    r = build(tmp_path, printing_job(), vision=SimpleNamespace(active_camera=lambda: Cam()))
    await r.board.start()
    err = await r.board.open(kind="print_failure", title="Printer error", message="Thermal runaway",
                             job_id="j_test1", options=[{"action": "custom", "label": "OK"}])
    r.bus.publish("job.finished", printing_job(state="failed"))
    await r.board.drain()
    assert r.board.get(err["id"])["status"] == "open"
    assert [a["id"] for a in r.rec.of("attention.new")] == [err["id"]] and len(r.sent) == 1
    await r.board.stop()


async def test_photo_is_taken_when_none_is_given(tmp_path):
    class Cam:
        id = "bed"

        async def snapshot(self):
            return jpeg(8)

    vision = SimpleNamespace(active_camera=lambda: Cam())
    r = build(tmp_path, vision=vision)
    att = r.board.open(kind="needs_input", title="Printer error", message="MINTEMP")
    assert att["snapshot_url"] is None and r.rec.of("attention.new") == []
    await r.board.drain()
    [new] = r.rec.of("attention.new")
    assert new["snapshot_url"].endswith("-bed.jpg") and r.board.snapshots.read_url(new["snapshot_url"]) == jpeg(8)
    assert base64.b64decode(r.sent[0]["snapshot_b64"]) == jpeg(8)


async def test_retry_check_hands_over_to_vision(tmp_path):
    asked = []

    async def recheck(att):
        asked.append(att["id"])

    r = build(tmp_path, printing_job(state="paused"), vision=SimpleNamespace(recheck=recheck, active_camera=lambda: None))
    a = r.board.open(kind="print_failure", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    out = await r.board.answer(a["id"], "retry_check")
    await r.board.drain()
    assert out["answer"]["action"] == "retry_check" and asked == [a["id"]] and r.jobs.names() == []


async def test_list_is_newest_first_and_filters(tmp_path):
    r = build(tmp_path, printing_job(state="paused"))
    first = r.board.open(kind="done", title="1", message="m", snapshot=jpeg())
    second = r.board.open(kind="done", title="2", message="m", snapshot=jpeg())
    await r.board.answer(first["id"], "custom")
    assert [a["id"] for a in r.board.list()] == [second["id"], first["id"]]
    assert [a["id"] for a in r.board.list("open")] == [second["id"]]
    assert [a["id"] for a in r.board.list("answered")] == [first["id"]]
    await r.board.drain()
