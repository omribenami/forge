"""The Quest voice bridge uses an isolated simulator and a fake Omarchy server."""
from concurrent.futures import ThreadPoolExecutor
import json
import runpy
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from forge.api import quest
from forge.app import create_app
from forge.config import Config


def test_disabled_without_forge_auth(tmp_path, monkeypatch):
    monkeypatch.delenv("FORGE_API_TOKEN", raising=False)
    cfg = Config(data_dir=str(tmp_path), omarchy_url="https://voice.invalid")
    with TestClient(create_app(cfg, optional_components=False)) as client:
        assert not client.get("/api/quest/voice").json()["enabled"]
        assert client.post("/api/quest/pair", json={"token": "x" * 24}).status_code == 503
        with pytest.raises(WebSocketDisconnect), client.websocket_connect("/api/quest/call"):
            pass


def test_paired_voice_and_private_render(tmp_path, monkeypatch):
    monkeypatch.setenv("FORGE_API_TOKEN", "fixture")
    cfg = Config(data_dir=str(tmp_path), omarchy_url="https://voice.invalid")
    app = create_app(cfg, optional_components=False)

    def fake(req):
        assert "authorization" not in req.headers
        if req.url.path == "/pair":
            if req.url.params["token"] != "a" * 24:
                return httpx.Response(403)
            return httpx.Response(302, headers={"set-cookie": "omarchy_session=test-session; HttpOnly; Secure"})
        assert req.url.path == "/api/live/offer"
        assert req.headers["cookie"] == "omarchy_session=test-session"
        assert json.loads(req.content) == {"sdp": "v=0\r\n"}
        return httpx.Response(200, json={"sdp": "answer"})

    monkeypatch.setattr(quest, "bridge", lambda svc: httpx.AsyncClient(
        base_url=cfg.omarchy_url, transport=httpx.MockTransport(fake)))
    with TestClient(app, base_url="https://testserver") as client, ThreadPoolExecutor(1) as pool:
        path = "/api/quest/command"
        assert client.post(path, json={"action": "inspect"}).status_code == 401
        client.headers["authorization"] = "Bearer fixture"
        assert client.post(path, json={"action": "print"}).status_code == 422
        assert client.post(path, json={"action": "status"}).status_code == 409
        assert client.post("/api/quest/pair", json={"token": "b"*24}).status_code == 403
        result = client.post("/api/quest/pair", json={"token": "a"*24})
        assert "HttpOnly" in result.headers["set-cookie"] and "Secure" in result.headers["set-cookie"]
        assert client.get("/api/quest/voice").json()["paired"]
        with client.websocket_connect("wss://testserver/api/quest/call?token=fixture") as ws:
            ws.send_text("v=0\r\n")
            assert ws.receive_json() == {"sdp": "answer"}
            for action in ["status", "inspect"]:
                response = pool.submit(client.post, path, json={"action": action})
                message = ws.receive_json()
                assert message["action"] == action
                ws.send_json({"key": "wrong", "error": "stale"})
                ws.send_json({"key": message["key"], "selected": "p1", "jpeg": "private-pixels"})
                report = response.result(timeout=3).json()
                assert report["selected"] == "p1"
                assert ("jpeg" in report) == (action == "inspect")
        assert "private-pixels" not in str(app.state.services.bus.recent)
        assert client.post(path, json={"action": "status"}).status_code == 409


def test_omarchy_quest_tool():
    tool = runpy.run_path(str(Path(__file__).parents[1] / "integrations/omarchy/run"))
    sent = []

    class Fake:
        def post(self, url, body, timeout):
            sent.append((url, body))
            return {"selected": "p2"}

    result = tool["op_quest"](Fake(), {"quest_action": "rotate", "args": {"part_id": "p2", "yaw": 30}}, {})
    assert result["selected"] == "p2"
    assert sent == [("/quest/command", {"action": "rotate", "part_id": "p2", "rotation": [0, 0, 30]})]
