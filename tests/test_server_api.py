"""The HTTP API end to end (simulated printer): system, printer, jobs, auth, the HUD files."""
from __future__ import annotations

import time
from pathlib import Path
from typing import Callable

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import forge.app as forge_app
from forge import __version__
from forge.app import create_app, load_config
from forge.config import Config


def gcode(tmp_path: Path, layers: int = 6, moves: int = 80) -> Path:
    lines = ["G90", "M83", "M140 S60", "M104 S200", "G28", "M190 S60", "M109 S200", "G92 E0"]
    for layer in range(layers):
        lines += [";LAYER_CHANGE", f";Z:{0.2 * (layer + 1):.1f}", f"G1 Z{0.2 * (layer + 1):.1f} F600"]
        lines += [f"G1 X{40 + i % 20} Y{40 + i // 20} E0.04 F1500" for i in range(moves)]
    path = tmp_path / "part.gcode"
    path.write_text("\n".join(lines + ["M104 S0", "M140 S0", "M84"]) + "\n")
    return path


def wait(client: TestClient, condition: Callable[[dict], bool], path: str = "/api/printer",
         timeout: float = 10.0, **kw) -> dict:
    deadline = time.monotonic() + timeout
    while True:
        data = client.get(path, **kw).json()
        if condition(data):
            return data
        if time.monotonic() > deadline:
            raise AssertionError(f"{path} never matched: {data}")
        time.sleep(0.02)


def make_config(tmp_path: Path) -> Config:
    cfg = Config(data_dir=str(tmp_path / "data"))
    cfg.printer.simulator_speed = 400
    return cfg


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.delenv("FORGE_API_TOKEN", raising=False)
    with TestClient(create_app(make_config(tmp_path), optional_components=False)) as c:
        wait(c, lambda p: p["state"] == "idle")
        yield c


def test_health_and_system(client):
    assert client.get("/api/health").json() == {"ok": True, "version": __version__}
    system = client.get("/api/system").json()
    assert system["version"] == __version__
    assert system["config_summary"]["printer"]["backend"] == "simulator" and system["config_summary"]["auth"] is False
    caps = system["capabilities"]
    assert set(caps) == {"slicer", "openscad", "ffmpeg", "ai", "cameras"}
    assert all(isinstance(caps[k], bool) for k in ("slicer", "openscad", "ffmpeg", "ai")) and caps["cameras"] == 0


def test_printer_controls(client):
    state = client.get("/api/printer").json()
    assert state["connected"] and state["backend"] == "simulator" and state["state"] == "idle"
    assert state["bed"] == {"x": 235.0, "y": 235.0, "z": 270.0} and state["job"] is None
    assert state["temps"]["hotend"]["target"] == 0 and state["firmware"].startswith("Marlin")

    assert client.post("/api/printer/temperature", json={"hotend": 50}).json()["temps"]["hotend"]["target"] == 50
    assert client.post("/api/printer/fan", json={"percent": 50}).json()["fan_percent"] == pytest.approx(50, abs=0.5)
    assert client.post("/api/printer/speed", json={"percent": 120}).json()["speed_percent"] == 120
    assert client.post("/api/printer/flow", json={"percent": 95}).json()["flow_percent"] == 95
    reply = client.post("/api/printer/gcode", json={"lines": ["M105 ; temps", ""]}).json()
    assert reply["ok"] and reply["results"][0]["line"] == "M105"
    assert reply["results"][0]["response"][0].startswith("ok T:")
    assert client.post("/api/printer/home", json={"axes": "XYZ"}).status_code == 200
    moved = client.post("/api/printer/jog", json={"x": 12.5, "y": 4}).json()
    assert moved["position"]["x"] == 12.5 and moved["position"]["y"] == 4
    assert client.post("/api/printer/babystep", json={"z_mm": 0.02}).status_code == 200

    bad = client.post("/api/printer/temperature", json={"hotend": 999})
    assert bad.status_code == 400 and "hotend" in bad.json()["detail"]
    assert client.post("/api/printer/fan", json={"percent": "lots"}).status_code == 422
    assert client.post("/api/printer/home", json={"axes": "Q"}).status_code == 400


def test_print_job_lifecycle(client, tmp_path):
    path = gcode(tmp_path)
    assert client.post("/api/jobs", json={"gcode_id": "g_unknown"}).status_code == 404
    job = client.post("/api/jobs", json={"gcode_id": str(path)}).json()
    assert job["state"] in ("starting", "printing") and job["name"] == "part.gcode" and job["layer_count"] == 6
    wait(client, lambda j: j and j["state"] == "printing" and j["layer"] >= 1, "/api/jobs/current")
    assert client.post("/api/jobs", json={"gcode_id": str(path)}).status_code == 409
    refused = client.post("/api/printer/gcode", json={"lines": ["G28"]})
    assert refused.status_code == 409 and "only" in refused.json()["detail"]
    assert client.post("/api/printer/gcode", json={"lines": ["M106 S100"]}).status_code == 200
    assert client.post("/api/printer/jog", json={"x": 5}).status_code == 409

    assert client.post("/api/jobs/current/pause", json={"reason": "look"}).json()["state"] == "pausing"
    paused = wait(client, lambda j: j["state"] == "paused", "/api/jobs/current")
    assert paused["paused_reason"] == "look"
    assert client.get("/api/printer").json()["state"] == "paused"
    assert client.post("/api/printer/jog", json={"z": 1}).status_code == 200      # moving away is fine
    assert client.post("/api/jobs/current/resume").json()["state"] == "resuming"
    wait(client, lambda j: j["state"] == "printing", "/api/jobs/current")
    assert client.post("/api/jobs/current/cancel", json={"reason": "test over"}).json()["state"] == "cancelling"
    wait(client, lambda j: j is None, "/api/jobs/current")
    history = client.get("/api/jobs").json()
    assert history[0]["id"] == job["id"] and history[0]["state"] == "cancelled"
    assert history[0]["message"] == "test over"
    assert client.post("/api/jobs/current/pause").status_code == 409


def test_emergency_stop_then_reconnect(client):
    state = client.post("/api/printer/emergency_stop").json()
    assert state["state"] == "error" and "Emergency stop" in state["message"]
    assert client.post("/api/printer/gcode", json={"lines": ["G28"]}).status_code == 409
    assert client.post("/api/printer/connect", json={}).json()["state"] == "idle"
    assert client.post("/api/printer/disconnect").json()["state"] == "offline"
    assert client.post("/api/jobs", json={"gcode_id": "/nope.gcode"}).status_code in (404, 409)
    assert client.post("/api/printer/temperature", json={"bed": 40}).status_code == 409
    assert client.post("/api/printer/connect").json()["connected"]


def test_auth_token(tmp_path, monkeypatch):
    monkeypatch.delenv("FORGE_API_TOKEN", raising=False)
    token = "t" + "0123456789abcdef" * 2
    (tmp_path / "api.token").write_text(token + "\n")
    cfg = make_config(tmp_path)
    cfg.api_token_file = str(tmp_path / "api.token")
    with TestClient(create_app(cfg, optional_components=False)) as client:
        assert client.get("/api/health").status_code == 200
        assert client.get("/api/printer").status_code == 401
        assert client.get("/api/printer", headers={"Authorization": "Bearer wrong"}).status_code == 401
        assert client.get("/api/printer", headers={"Authorization": f"Bearer {token}"}).status_code == 200
        assert client.get(f"/api/printer?token={token}").status_code == 200
        assert client.get("/api/system", params={"token": token}).json()["config_summary"]["auth"] is True
        assert client.post("/api/viewer/command", json={"cmd": "scan"}).status_code == 401
        assert client.get("/").status_code == 200                       # the HUD shell loads without it
        assert client.get("/api/snapshots/20261207/1-cam.jpg").status_code != 401
        assert client.post("/api/attention/a_x/answer?key=k1", json={"action": "resume"}).status_code != 401
        assert client.post("/api/attention/a_x/answer", json={"action": "resume"}).status_code == 401
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/api/ws") as ws:
                ws.receive_json()
        with client.websocket_connect(f"/api/ws?token={token}") as ws:
            assert ws.receive_json()["type"] == "hello"


def test_hud_files_and_spa_fallback(client, tmp_path, monkeypatch):
    static = tmp_path / "static"                                          # never the real build dir
    static.mkdir()
    monkeypatch.setattr(forge_app, "STATIC_DIR", static)
    assert "Forge is running" in client.get("/").text                    # nothing built yet
    (static / "assets").mkdir()
    (static / "index.html").write_text("<html>hud</html>")
    (static / "assets" / "app.js").write_text("console.log('hud')")
    (tmp_path / "secret.txt").write_text("not for you")
    assert client.get("/").text == "<html>hud</html>"
    assert client.get("/models/m_123").text == "<html>hud</html>"         # a HUD route
    assert client.get("/assets/app.js").text == "console.log('hud')"
    assert client.get("/assets/missing.js").status_code == 404
    assert client.get("/%2e%2e/secret.txt").status_code == 404
    missing = client.get("/api/nothing-here")
    assert missing.status_code == 404 and missing.headers["content-type"].startswith("application/json")


def test_auth_exemptions_are_narrow():
    def scope(path: str, method: str = "GET", query: bytes = b"") -> dict:
        return {"type": "http", "path": path, "method": method, "query_string": query}

    protected = forge_app._protected
    assert not protected(scope("/")) and not protected(scope("/assets/app.js"))
    assert not protected(scope("/api/health")) and protected(scope("/api/health", "POST"))
    assert not protected(scope("/api/snapshots/20261207/1-cam.jpg"))
    assert protected(scope("/api/snapshots/../printer")) and protected(scope("/api/snapshots/x.jpg", "DELETE"))
    assert not protected(scope("/api/attention/a_1/answer", "POST", b"key=abc"))
    assert protected(scope("/api/attention/a_1/answer", "POST"))
    assert protected(scope("/api/attention/a_1/answer", "POST", b"key="))
    assert protected(scope("/api/attention/a_1/more/answer", "POST", b"key=abc"))
    assert protected(scope("/api/attention", "GET", b"key=abc")) and protected(scope("/api/printer"))
    assert protected({"type": "websocket", "path": "/api/ws", "query_string": b""})


def test_config_without_a_file_keeps_data_in_the_working_directory(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    cfg = load_config(str(tmp_path / "missing" / "forge.yaml"))
    assert cfg.path == "" and cfg.data.resolve() == tmp_path / "data"
    real = tmp_path / "conf" / "forge.yaml"
    real.parent.mkdir()
    real.write_text("data_dir: store\n")
    assert load_config(str(real)).data == tmp_path / "conf" / "store"


def test_missing_optional_components_are_skipped(tmp_path, monkeypatch):
    monkeypatch.delenv("FORGE_API_TOKEN", raising=False)
    monkeypatch.setitem(forge_app.OPTIONAL, "vision", "forge.vision.does_not_exist")
    with TestClient(create_app(make_config(tmp_path))) as client:
        services = client.app.state.services
        assert services.vision is None and services.printer is not None
        assert client.get("/api/health").status_code == 200
        with client.websocket_connect("/api/ws") as ws:
            hello = ws.receive_json()
        assert hello["data"]["vision"]["enabled"] is False
