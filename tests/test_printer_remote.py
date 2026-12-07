"""OctoPrint and Moonraker backends against fake hosts (httpx.MockTransport, no network)."""
from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

import httpx
import pytest

from forge.config import Config
from forge.events import EventBus
from forge.printer import jobs as jobs_module
from forge.printer.base import PrinterError
from forge.printer.jobs import JobManager
from forge.printer.manager import PrinterManager
from forge.printer.moonraker import MoonrakerBackend
from forge.printer.octoprint import OctoPrintBackend


def reply(data: Any = None, status: int = 200) -> httpx.Response:
    return httpx.Response(status, json=data) if data is not None else httpx.Response(status)


async def until(condition: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("condition not reached in time")
        await asyncio.sleep(0.01)


def gcode_file(tmp_path: Path) -> Path:
    path = tmp_path / "cube.gcode"
    lines = ["G28", "G1 Z0.2"] + [f"G1 X{i} E0.1" for i in range(50)] + ["G1 Z0.4"] + [f"G1 Y{i} E0.1" for i in range(50)]
    path.write_text("\n".join(lines) + "\n")
    return path


# ---------------------------------------------------------------------------------- OctoPrint
class FakeOctoPrint:
    def __init__(self, key: str):
        self.key = key
        self.connection = "Closed"
        self.flags = {"operational": False, "printing": False, "paused": False, "pausing": False,
                      "cancelling": False, "error": False, "ready": False}
        self.text = "Offline"
        self.progress: dict[str, Any] = {"completion": None, "filepos": None, "printTime": None, "printTimeLeft": None}
        self.file: str | None = None
        self.calls: list[tuple[str, str, Any]] = []
        self.upload: bytes = b""

    def set(self, text: str, **flags: bool) -> None:
        self.text = text
        self.flags = {k: False for k in self.flags} | {"operational": True, "ready": True} | flags

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.headers.get("X-Api-Key") != self.key:
            return reply({"error": "invalid key"}, 403)
        path, method = request.url.path, request.method
        body = json.loads(request.content) if request.headers.get("content-type") == "application/json" else None
        self.calls.append((method, path, body))
        if path == "/api/version":
            return reply({"api": "0.1", "server": "1.10.2", "text": "OctoPrint 1.10.2"})
        if path == "/api/connection" and method == "GET":
            return reply({"current": {"state": self.connection, "port": "/dev/ttyACM0", "baudrate": 115200}})
        if path == "/api/connection":
            assert body["command"] == "connect"
            self.connection = "Operational"
            self.set("Operational")
            return reply(status=204)
        if path == "/api/printer":
            if not self.flags["operational"]:
                return reply({"error": "Printer is not operational"}, 409)
            return reply({"temperature": {"tool0": {"actual": 201.3, "target": 205.0, "offset": 0},
                                          "bed": {"actual": 59.1, "target": 60.0, "offset": 0}},
                          "state": {"text": self.text, "flags": self.flags}})
        if path == "/api/job" and method == "GET":
            return reply({"job": {"file": {"name": self.file}}, "progress": self.progress, "state": self.text})
        if path == "/api/job":
            if body["command"] == "pause":
                self.set("Paused" if body["action"] == "pause" else "Printing",
                         paused=body["action"] == "pause", printing=body["action"] != "pause")
            elif body["command"] == "cancel":
                self.set("Operational")
            return reply(status=204)
        if path == "/api/printer/command":
            return reply(status=204)
        if path == "/api/files/local":
            self.upload = request.content
            self.file = "cube.gcode"
            self.set("Printing", printing=True)
            self.progress = {"completion": 10.0, "filepos": 300, "printTime": 12, "printTimeLeft": 600}
            return reply({"done": True, "files": {"local": {"name": "cube.gcode"}}}, 201)
        return reply({"error": "not found"}, 404)


@pytest.fixture
def octoprint_config(tmp_path) -> Config:
    key_file = tmp_path / "octoprint.key"
    key_file.write_text("k-" + "x" * 12)
    cfg = Config(data_dir=str(tmp_path / "data"))
    cfg.printer.backend = "octoprint"
    cfg.printer.octoprint_url = "http://octopi.test"
    cfg.printer.octoprint_api_key_file = str(key_file)
    return cfg


async def test_octoprint_connect_poll_and_commands(octoprint_config, tmp_path):
    host = FakeOctoPrint("k-" + "x" * 12)
    backend = OctoPrintBackend(octoprint_config, transport=httpx.MockTransport(host))
    try:
        await backend.connect()
        assert ("POST", "/api/connection", {"command": "connect"}) in host.calls
        st = backend.status
        assert st.connected and st.state == "idle" and st.firmware == "OctoPrint 1.10.2"
        assert (st.temps["hotend"].actual, st.temps["hotend"].target) == (201.3, 205.0)
        assert st.temps["bed"].to_dict() == {"actual": 59.1, "target": 60.0}
        assert await backend.send("M106 S255 ; fan") == []
        assert host.calls[-1] == ("POST", "/api/printer/command", {"commands": ["M106 S255"]})

        await backend.start_print(gcode_file(tmp_path), "cube")
        assert b'filename="cube.gcode"' in host.upload and b'name="print"' in host.upload
        assert b'name="select"' in host.upload and b"G1 X49 E0.1" in host.upload
        await backend.poll()
        assert st.state == "printing" and st.remote_job.progress == pytest.approx(0.1)
        assert st.remote_job.file_position == 300 and st.remote_job.remaining_s == 600

        await backend.pause_print()
        assert host.calls[-1] == ("POST", "/api/job", {"command": "pause", "action": "pause"})
        await backend.poll()
        assert st.state == "paused"
        await backend.resume_print()
        assert host.calls[-1] == ("POST", "/api/job", {"command": "pause", "action": "resume"})
        await backend.cancel_print()
        assert host.calls[-1] == ("POST", "/api/job", {"command": "cancel"})
        await backend.poll()
        assert st.state == "idle" and st.remote_job.state == "cancelled"   # left printing before 100 %

        host.flags = {k: False for k in host.flags}
        await backend.poll()
        assert not st.connected and st.state == "offline" and "not connected" in st.message
    finally:
        await backend.disconnect()


async def test_octoprint_rejects_a_wrong_key(octoprint_config):
    backend = OctoPrintBackend(octoprint_config, transport=httpx.MockTransport(FakeOctoPrint("another-key")))
    with pytest.raises(PrinterError, match="invalid key"):
        await backend.connect()
    assert not backend.status.connected


async def test_octoprint_unreachable():
    cfg = Config()
    cfg.printer.octoprint_url = "http://octopi.test"

    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    backend = OctoPrintBackend(cfg, transport=httpx.MockTransport(refuse))
    with pytest.raises(PrinterError) as err:
        await backend.connect()
    assert err.value.status == 503 and backend.status.state == "offline"


# ---------------------------------------------------------------------------------- Moonraker
class FakeMoonraker:
    def __init__(self):
        self.klippy = "ready"
        self.print_state = "standby"
        self.filename = ""
        self.progress = 0.0
        self.file_position = 0
        self.layer: int | None = None
        self.scripts: list[str] = []
        self.calls: list[tuple[str, str, Any]] = []
        self.upload: bytes = b""

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path, method = request.url.path, request.method
        body = json.loads(request.content) if request.headers.get("content-type") == "application/json" else None
        self.calls.append((method, path, body))
        if path == "/server/info":
            return reply({"result": {"klippy_connected": True, "klippy_state": self.klippy,
                                     "moonraker_version": "v0.9.3"}})
        if path == "/printer/objects/query":
            assert {"extruder", "heater_bed", "print_stats", "virtual_sdcard"} <= set(body["objects"])
            return reply({"result": {"eventtime": 1.0, "status": {
                "extruder": {"temperature": 214.6, "target": 215.0},
                "heater_bed": {"temperature": 64.9, "target": 65.0},
                "print_stats": {"state": self.print_state, "filename": self.filename, "print_duration": 42.0,
                                "filament_used": 123.4, "message": "",
                                "info": {"current_layer": self.layer, "total_layer": 2}},
                "virtual_sdcard": {"progress": self.progress, "file_position": self.file_position},
                "toolhead": {"position": [1.0, 2.0, 3.0, 4.0]},
                "gcode_move": {"gcode_position": [10.0, 20.0, 0.4, 5.0], "speed_factor": 1.2, "extrude_factor": 0.95},
                "fan": {"speed": 0.5},
                "webhooks": {"state": self.klippy, "state_message": "Printer is ready" if self.klippy == "ready"
                             else "MCU 'mcu' shutdown: Thermal runaway"}}}})
        if path == "/printer/gcode/script":
            self.scripts.append(body["script"])
            if body["script"].startswith("G1 X999"):
                return reply({"error": {"code": 400, "message": "Move out of range: 999.000 0.000 0.000 [0.000]"}}, 400)
            return reply({"result": "ok"})
        if path == "/server/files/upload":
            self.upload = request.content
            return reply({"item": {"path": "cube.gcode", "root": "gcodes"}, "action": "create_file"}, 201)
        if path == "/printer/print/start":
            self.print_state, self.filename = "printing", body["filename"]
            return reply({"result": "ok"})
        if path in ("/printer/print/pause", "/printer/print/resume", "/printer/print/cancel"):
            self.print_state = {"pause": "paused", "resume": "printing", "cancel": "cancelled"}[path.rsplit("/", 1)[1]]
            return reply({"result": "ok"})
        if path == "/printer/emergency_stop":
            self.klippy = "shutdown"
            return reply({"result": "ok"})
        return reply({"error": {"code": 404, "message": "Not Found"}}, 404)


def moonraker_config(tmp_path: Path) -> Config:
    cfg = Config(data_dir=str(tmp_path / "data"))
    cfg.printer.backend = "moonraker"
    cfg.printer.moonraker_url = "http://klipper.test:7125/"
    return cfg


async def test_moonraker_connect_poll_and_commands(tmp_path):
    host = FakeMoonraker()
    backend = MoonrakerBackend(moonraker_config(tmp_path), transport=httpx.MockTransport(host))
    try:
        await backend.connect()
        st = backend.status
        assert st.connected and st.state == "idle" and "Moonraker" in st.firmware
        assert st.temps["hotend"].to_dict() == {"actual": 214.6, "target": 215.0}
        assert st.position == {"x": 10.0, "y": 20.0, "z": 0.4, "e": 5.0}
        assert (st.fan_percent, st.speed_percent, st.flow_percent) == (50.0, 120.0, 95.0)
        await backend.send("G28")
        assert host.scripts == ["G28"]
        with pytest.raises(PrinterError, match="Move out of range"):
            await backend.send("G1 X999")
        assert backend.babystep_command(-0.05) == "SET_GCODE_OFFSET Z_ADJUST=-0.05 MOVE=1"

        await backend.start_print(gcode_file(tmp_path), "cube.gcode")
        assert b'name="root"' in host.upload and b"gcodes" in host.upload and b'filename="cube.gcode"' in host.upload
        assert host.calls[-1] == ("POST", "/printer/print/start", {"filename": "cube.gcode"})
        host.layer, host.progress = 2, 0.5
        await backend.poll()
        assert st.state == "printing" and st.remote_job.layer == 1 and st.remote_job.progress == 0.5
        await backend.pause_print()
        await backend.poll()
        assert st.state == "paused"
        await backend.emergency_stop()
        assert host.calls[-1][1] == "/printer/emergency_stop" and st.state == "error"
        await backend.poll()
        assert st.state == "error" and "Thermal runaway" in st.message
    finally:
        await backend.disconnect()


async def test_moonraker_klippy_not_ready(tmp_path):
    host = FakeMoonraker()
    host.klippy = "shutdown"
    backend = MoonrakerBackend(moonraker_config(tmp_path), transport=httpx.MockTransport(host))
    with pytest.raises(PrinterError, match="not ready"):
        await backend.connect()


async def test_remote_job_follows_the_host(tmp_path, monkeypatch):
    """A whole job on Moonraker through the JobManager: upload, start, progress, pause, done."""
    monkeypatch.setattr(jobs_module, "REMOTE_POLL_S", 0.02)
    host = FakeMoonraker()
    cfg = moonraker_config(tmp_path)
    bus = EventBus()
    frames: list[dict] = []
    bus.listen(frames.append)
    svc = SimpleNamespace(config=cfg, bus=bus, gcode=None, attention=None)
    backend = MoonrakerBackend(cfg, transport=httpx.MockTransport(host))
    backend.poll_interval = 0.02
    svc.printer = PrinterManager(cfg, bus, svc, backend=backend)
    svc.jobs = JobManager(cfg, bus, svc)
    await svc.jobs.start()
    await svc.printer.connect()
    path = gcode_file(tmp_path)
    try:
        job = await svc.jobs.start_job(str(path))
        assert job["layer_count"] == 2
        await until(lambda: svc.jobs.current() and svc.jobs.current()["state"] == "printing")
        size = path.stat().st_size
        host.layer, host.progress, host.file_position = 2, 0.6, int(size * 0.6)
        await until(lambda: svc.jobs.current()["layer"] == 1)
        current = svc.jobs.current()
        assert current["progress"] == pytest.approx(0.6, abs=0.01) and current["filament_used_mm"] == 123.4
        assert 0 < current["line"] < current["line_count"]
        assert svc.printer.state()["state"] == "printing"
        paused = await svc.jobs.pause("look at it")
        assert paused["state"] == "pausing" and host.print_state == "paused"
        await until(lambda: svc.jobs.current()["state"] == "paused")
        await svc.jobs.resume()
        await until(lambda: svc.jobs.current()["state"] == "printing")
        host.print_state, host.progress, host.file_position = "complete", 1.0, size
        await until(lambda: any(f["type"] == "job.finished" for f in frames))
        finished = [f["data"] for f in frames if f["type"] == "job.finished"][0]
        assert finished["state"] == "done" and finished["progress"] == 1.0
    finally:
        await svc.jobs.stop()
        await svc.printer.stop()
