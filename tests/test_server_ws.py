"""The event WebSocket: hello snapshot, display registration, viewer commands, terminal log."""
from __future__ import annotations

import threading
import time
from typing import Any, Callable

import pytest
from fastapi.testclient import TestClient

from forge.app import create_app
from forge.config import Config


def recv(ws: Any, timeout: float = 5.0) -> dict:
    box: dict = {}

    def run() -> None:
        try:
            box["frame"] = ws.receive_json()
        except BaseException as exc:  # noqa: BLE001 - re-raised below
            box["error"] = exc

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        raise AssertionError(f"no websocket frame within {timeout}s")
    if "error" in box:
        raise box["error"]
    return box["frame"]


def frame_of(ws: Any, kind: str, where: Callable[[Any], bool] = lambda d: True, timeout: float = 5.0) -> Any:
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise AssertionError(f"no {kind} frame")
        frame = recv(ws, remaining)
        assert set(frame) == {"type", "data", "ts"}
        if frame["type"] == kind and where(frame["data"]):
            return frame["data"]


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.delenv("FORGE_API_TOKEN", raising=False)
    cfg = Config(data_dir=str(tmp_path / "data"))
    cfg.printer.simulator_speed = 400
    with TestClient(create_app(cfg, optional_components=False)) as c:
        deadline = time.monotonic() + 10
        while c.get("/api/printer").json()["state"] != "idle":
            assert time.monotonic() < deadline
            time.sleep(0.02)
        yield c


def test_hello_snapshot(client):
    with client.websocket_connect("/api/ws") as ws:
        hello = recv(ws)
        assert hello["type"] == "hello" and isinstance(hello["ts"], float)
        data = hello["data"]
        assert set(data) == {"printer", "job", "viewer", "playground", "vision", "attention"}
        assert data["printer"]["backend"] == "simulator" and data["printer"]["state"] == "idle"
        assert data["job"] is None and data["attention"] == []
        assert data["viewer"]["mode"] == "hologram" and data["viewer"]["displays"] == []
        assert data["playground"] == {"model_id": None, "name": None, "refs": []}
        assert {"enabled", "camera_id", "interval_s", "pause_threshold", "warn_threshold", "last"} <= set(data["vision"])


def test_displays_register_and_viewer_commands_reach_everyone(client):
    with client.websocket_connect("/api/ws") as pc, client.websocket_connect("/api/ws") as tablet:
        recv(pc), recv(tablet)
        tablet.send_json({"type": "hello", "display": "tablet"})
        me = frame_of(tablet, "display")
        assert me["kind"] == "tablet" and me["id"].startswith("d_")
        state = frame_of(pc, "viewer.state", lambda d: d["displays"])
        assert state["displays"][0]["id"] == me["id"]
        assert client.get("/api/viewer/displays").json()[0]["kind"] == "tablet"

        pc.send_json({"type": "viewer.command", "data": {"cmd": "rotate", "args": {"yaw": 30}}})
        for ws in (pc, tablet):
            cmd = frame_of(ws, "viewer.command")
            assert cmd == {"cmd": "rotate", "args": {"yaw": 30.0, "pitch": 0.0, "roll": 0.0}, "target": "all"}
        yaw = frame_of(tablet, "viewer.state")["camera"]["yaw"]
        assert yaw == client.get("/api/viewer/state").json()["camera"]["yaw"]

        state = client.post("/api/viewer/command", json={"cmd": "say", "args": {"text": "hello"},
                                                         "target": "tablet"}).json()
        assert state["camera"]["yaw"] == yaw
        assert frame_of(tablet, "viewer.command")["target"] == "tablet"
        assert client.post("/api/viewer/command", json={"cmd": "scan", "target": "projector"}).status_code == 404
        assert client.post("/api/viewer/command", json={"cmd": "explode", "args": {}}).status_code == 400

        pc.send_json({"type": "viewer.command", "data": {"cmd": "warp"}})
        error = frame_of(pc, "error")
        assert error["for"] == "viewer.command" and "unknown viewer command" in error["message"]
    deadline = time.monotonic() + 5
    while client.get("/api/viewer/displays").json():
        assert time.monotonic() < deadline, "display not unregistered"
        time.sleep(0.02)


def test_playground_set_over_ws(client):
    with client.websocket_connect("/api/ws") as pc, client.websocket_connect("/api/ws") as tablet:
        recv(pc), recv(tablet)
        pc.send_json({"type": "playground.set",
                      "data": {"refs": [{"shape": "controller", "position": [0, 0, 5]}]}})
        for ws in (pc, tablet):
            scene = frame_of(ws, "playground.state")
            assert scene["refs"][0]["shape"] == "controller"
            assert scene["refs"][0]["position"] == [0.0, 0.0, 5.0]
        assert client.get("/api/playground").json()["scene"]["refs"][0]["shape"] == "controller"

        pc.send_json({"type": "playground.set", "data": {"refs": [{"shape": "torus"}]}})
        error = frame_of(pc, "error")
        assert error["for"] == "playground.set" and "torus" in error["message"]

        client.delete("/api/playground")
        assert frame_of(tablet, "playground.state")["refs"] == []


def test_terminal_log(client):
    with client.websocket_connect("/api/ws") as ws:
        recv(ws)
        ws.send_json({"type": "terminal", "on": True})
        time.sleep(0.1)
        client.post("/api/printer/gcode", json={"lines": ["M117 hello"]})
        assert frame_of(ws, "printer.log", lambda d: d["line"] == "M117 hello")["dir"] == "tx"
        assert frame_of(ws, "printer.log", lambda d: d["dir"] == "rx")["line"] == "ok"
        ws.send_json({"type": "terminal", "on": False})


def test_job_events_are_streamed(client, tmp_path):
    path = tmp_path / "small.gcode"
    path.write_text("G28\n" + "".join(f"G1 X{i} Y{i} E0.1 F3000\n" for i in range(30)))
    with client.websocket_connect("/api/ws") as ws:
        recv(ws)
        job = client.post("/api/jobs", json={"gcode_id": str(path)}).json()
        assert frame_of(ws, "job.update")["id"] == job["id"]
        finished = frame_of(ws, "job.finished")
        assert finished["state"] == "done" and finished["id"] == job["id"]
        assert frame_of(ws, "printer.state", lambda d: d["state"] == "idle" and d["job"] is None)
