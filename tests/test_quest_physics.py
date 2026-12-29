"""Physics for the headset: a program of its own, one per headset, with nothing of Forge's secrets."""
import json
import sys

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from forge.api import physics
from forge.app import create_app
from forge.config import Config

ECHO = """
import json, os, sys
print(json.dumps({"ready": True, "secret": "FORGE_API_TOKEN" in os.environ}), flush=True)
while piece := sys.stdin.buffer.read1(100):
    if piece == b"end": sys.exit(3)
    print(json.dumps({"got": len(piece)}), flush=True)
"""


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setenv("FORGE_API_TOKEN", "fixture")
    program = tmp_path / "bench.py"
    program.write_text(ECHO)
    monkeypatch.setattr(physics, "PROGRAM", program)
    monkeypatch.setattr(physics.shutil, "which", lambda name: sys.executable)
    return create_app(Config(data_dir=str(tmp_path)), optional_components=False)


def test_orders_and_news(app):
    path = "/api/quest/physics?token=fixture"
    with TestClient(app) as client:
        with pytest.raises(WebSocketDisconnect), client.websocket_connect("/api/quest/physics"):
            pass
        with client.websocket_connect(path) as headset:
            assert json.loads(headset.receive_text()) == {"ready": True, "secret": False}
            headset.send_bytes(b"12345")
            assert json.loads(headset.receive_text()) == {"got": 5}
            assert app.state.physics_running == 1
            headset.send_bytes(b"end")
            with pytest.raises(WebSocketDisconnect):
                headset.receive_text()
        with client.websocket_connect(path) as headset:
            headset.receive_text()
        app.state.physics_running = physics.MOST
        with pytest.raises(WebSocketDisconnect), client.websocket_connect(path):
            pass


def test_without_the_program_the_headset_is_told_at_once(app, monkeypatch, tmp_path):
    monkeypatch.setattr(physics, "PROGRAM", tmp_path / "missing.mjs")
    with TestClient(app) as client, pytest.raises(WebSocketDisconnect), client.websocket_connect("/api/quest/physics?token=fixture"):
        pass
