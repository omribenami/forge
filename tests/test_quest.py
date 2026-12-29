"""The Quest voice bridge uses an isolated simulator and a fake Omarchy server."""
import base64
import io
from concurrent.futures import ThreadPoolExecutor
import http.server
import json
import runpy
import shutil
import ssl
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace

import httpx
from PIL import Image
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

    offers = []

    def fake(req):
        assert "authorization" not in req.headers
        if req.url.path == "/pair":
            if req.url.params["token"] != "a" * 24:
                return httpx.Response(403)
            return httpx.Response(302, headers={"set-cookie": "omarchy_session=test-session; HttpOnly; Secure"})
        assert req.headers["cookie"] == "omarchy_session=test-session"
        if req.url.path.startswith("/api/wake"):
            return httpx.Response(200, json={"threshold": .5}) if req.url.path == "/api/wake" else httpx.Response(200, content=b"model")
        assert req.url.path == "/api/live/offer"
        offers.append(json.loads(req.content))
        return httpx.Response(200, json={"sdp": "answer", "conversation_id": "talk-1"})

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
        assert client.get("/api/quest/wake").json()["threshold"] == .5
        assert client.get("/api/quest/wake/embedding.onnx").content == b"model"
        assert client.get("/api/quest/wake/other.onnx").status_code == 422
        with client.websocket_connect("wss://testserver/api/quest/call?token=fixture") as ws:
            ws.send_text("v=0\r\n")
            assert ws.receive_json() == {"sdp": "answer"}
            # Omarchy learns where the user is, and what she can do there.
            told = offers[-1]
            assert told["sdp"] == "v=0\r\n" and "conversation_id" not in told
            actions = told["app"]["parameters"]["properties"]["action"]["enum"]
            assert {"look", "gallery_open", "discard", "plate", "style"} <= set(actions) and "print" not in actions
            assert "forge:viewer" in told["app"]["elsewhere"]
            for action in ["status", "inspect"]:
                response = pool.submit(client.post, path, json={"action": action})
                message = ws.receive_json()
                assert message["action"] == action
                ws.send_json({"key": "wrong", "error": "stale"})
                ws.send_json({"key": message["key"], "selected": "p1", "jpeg": "private-pixels"})
                report = response.result(timeout=3).json()
                assert report["selected"] == "p1"
                assert ("jpeg" in report) == (action == "inspect")
        # Called again: the same conversation goes on.
        with client.websocket_connect("wss://testserver/api/quest/call?token=fixture") as ws:
            ws.send_text("v=0\r\n")
            ws.receive_json()
        assert offers[-1]["conversation_id"] == "talk-1"
        # A headset without the API token trades a one-time code for it and for its Omarchy cookie.
        code = client.post("/api/quest/invite", json={"token": "a"*24}).json()["code"]
        del client.headers["authorization"]
        client.cookies.clear()
        assert client.post("/api/quest/invite", json={"token": "a"*24}).status_code == 401
        wrong = f"{(int(code) + 1) % 10**6:06d}"
        assert client.post("/api/quest/join", json={"code": wrong}).status_code == 403
        joined = client.post("/api/quest/join", json={"code": code})
        assert joined.json()["token"] == "fixture" and "HttpOnly" in joined.headers["set-cookie"]
        assert client.post("/api/quest/join", json={"code": code}).status_code == 403
        client.headers["authorization"] = "Bearer fixture"
        code = client.post("/api/quest/invite", json={"token": "a"*24}).json()["code"]
        for _ in range(5):
            assert client.post("/api/quest/join", json={"code": wrong if wrong != code else "000000"}).status_code == 403
        assert client.post("/api/quest/join", json={"code": code}).status_code == 403      # guessed too often
        assert "private-pixels" not in str(app.state.services.bus.recent)
        assert client.post(path, json={"action": "status"}).status_code == 409


def test_find_lists_models_with_pictures(tmp_path):
    app = create_app(Config(data_dir=str(tmp_path)))
    big = io.BytesIO()
    Image.new("RGB", (900, 600), "teal").save(big, "PNG")

    def sites(req):
        return httpx.Response(200, content=big.getvalue() if req.url.path == "/good.png" else b"<html>")

    async def search(q, source, limit):
        rows = [("makerworld", "1", "good"), ("thingiverse", "2", "good"), ("printables", "3", "bad")]
        return [{"source": s, "id": i, "title": q + i, "author": "", "license": "", "thumbnail": f"https://site.invalid/{t}.png"} for s, i, t in rows]

    with TestClient(app) as client:
        found = app.state.services.library.sources
        found._transport, found._client, found.search = httpx.MockTransport(sites), None, search
        results = client.get("/api/quest/find", params={"q": "handle "}).json()["results"]
        # What can be brought in comes first.
        assert [(r["source"], r["free"]) for r in results] == [("thingiverse", True), ("printables", True), ("makerworld", False)]
        picture = client.get(results[0]["picture"])
        assert Image.open(io.BytesIO(picture.content)).size == (320, 213)
        assert client.get(results[1]["picture"]).status_code == 502
        assert client.get("/api/quest/find/thingiverse/999.jpg").status_code == 404
        assert client.post("/api/quest/wake/report", json={"best": .31, "ms": 40}).status_code == 204


def test_notes_outlive_the_log(tmp_path):
    with TestClient(create_app(Config(data_dir=str(tmp_path)), optional_components=False)) as client:
        for text in ("physics got stuck", "נתקע"):
            assert client.post("/api/quest/note", json={"text": text, "state": "physics off"}).status_code == 204
        assert client.post("/api/quest/note", json={"text": ""}).status_code == 422
    notes = [json.loads(line) for line in (tmp_path / "state" / "quest-notes.jsonl").read_text("utf-8").splitlines()]
    assert [(n["text"], n["state"], n["by"]) for n in notes] == [("physics got stuck", "physics off", "user"), ("נתקע", "physics off", "user")]
    assert all(n["at"] > 0 for n in notes)


def test_look_describes_the_render(tmp_path, monkeypatch):
    app = create_app(Config(data_dir=str(tmp_path)), optional_components=False)
    asked = {}

    class Eyes:
        available = True
        config = app.state.services.config

        async def complete(self, system, user, images, max_tokens, think, model):
            asked.update(user=user, images=images, think=think, model=model)
            return "A gearbox. "

    with TestClient(app) as client:
        app.state.services.ai = Eyes()
        Eyes.config.ai.look_model = "fast/eyes"
        body = {"jpeg": base64.b64encode(b"picture").decode(), "question": "Is it tight?", "scene": "gap 0.4 mm"}
        assert client.post("/api/quest/look", json=body).json() == {"seen": "A gearbox."}
        assert not asked["think"] and asked["model"] == "fast/eyes"
        assert asked["images"] == [b"picture"] and "Is it tight?" in asked["user"] and "gap 0.4 mm" in asked["user"]
        assert client.post("/api/quest/look", json={"jpeg": "%"}).status_code == 422
        Eyes.available = False
        assert client.post("/api/quest/look", json=body).status_code == 503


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


@pytest.mark.skipif(not shutil.which("openssl"), reason="needs openssl")
async def test_reissued_omarchy_certificate_is_trusted_by_its_key(tmp_path):
    def issue(name, key, new=False):
        source = ["-newkey", "rsa:2048", "-keyout", str(key)] if new else ["-key", str(key)]
        subprocess.run(["openssl", "req", "-x509", "-nodes", *source, "-out", str(tmp_path / name), "-days", "2",
                        "-subj", "/CN=omarchy-phone-bridge", "-addext", "subjectAltName=IP:127.0.0.1"],
                       check=True, capture_output=True)
    key = tmp_path / "key.pem"
    issue("pinned.pem", key, new=True)
    issue("today.pem", key)
    issue("stranger.pem", tmp_path / "other.pem", new=True)

    class Hello(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Hello)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(tmp_path / "today.pem", key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        async def ask(pinned):
            cfg = Config(omarchy_url=f"https://127.0.0.1:{server.server_port}", omarchy_ca_file=str(tmp_path / pinned))
            async with quest.bridge(SimpleNamespace(config=cfg)) as client:
                return (await client.get("/")).status_code
        assert await ask("pinned.pem") == 204
        with pytest.raises(httpx.ConnectError):
            await ask("stranger.pem")
    finally:
        server.shutdown()
