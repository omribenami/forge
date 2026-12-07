"""Printing through the JobManager and PrinterManager against the simulated Marlin printer:
whole prints, pause/resume/cancel G-code, M600, firmware errors, refusals, history."""
from __future__ import annotations

import asyncio
import re
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

import pytest

from forge.config import BedSize, Config
from forge.events import EventBus
from forge.printer.base import PrinterError, Temp
from forge.printer.gcode import MotionState
from forge.printer.jobs import (JobManager, cancel_sequence, park_sequence, resume_sequence, scan_layers)
from forge.printer.manager import PrinterManager
from forge.printer.simulator import SimulatorBackend
from forge.store import write_json


class Board:
    """Stands in for the AttentionBoard: records what was opened."""

    def __init__(self) -> None:
        self.opened: list[dict] = []

    def open(self, **kw: Any) -> dict:
        self.opened.append(kw)
        return kw


def make_gcode(path: Path, layers: int = 4, moves: int = 40, extra: dict[int, list[str]] | None = None) -> Path:
    lines = ["; generated for tests", "G90", "M83", "M140 S60", "M104 S200", "G28", "M190 S60", "M109 S200",
             "G92 E0", "M106 S128"]
    for layer in range(layers):
        z = round(0.2 + 0.2 * layer, 2)
        lines += [";LAYER_CHANGE", f";Z:{z}", f"G1 Z{z} F600"]
        lines += (extra or {}).get(layer, [])
        for i in range(moves):
            lines.append(f"G1 X{50 + (i % 10) * 5} Y{50 + (i // 10) * 5 + layer} E0.05 F1800 ; extrude")
    lines += ["M104 S0", "M140 S0", "M107", "G1 Z20 F600", "M84"]
    path.write_text("\n".join(lines) + "\n")
    return path


async def until(condition: Callable[[], bool], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("condition not reached in time")
        await asyncio.sleep(0.002)


@pytest.fixture
async def rig(tmp_path):
    """Printer + jobs on the simulator, with a recording bus and attention board."""
    cfg = Config(data_dir=str(tmp_path / "data"))
    cfg.printer.simulator_speed = 400
    bus = EventBus()
    frames: list[dict] = []
    bus.listen(frames.append)
    svc = SimpleNamespace(config=cfg, bus=bus, gcode=None, attention=Board())
    svc.printer = PrinterManager(cfg, bus, svc)
    svc.jobs = JobManager(cfg, bus, svc)
    svc.frames = frames
    await svc.jobs.start()
    await svc.printer.start()
    await until(lambda: svc.printer.state()["state"] == "idle")
    svc.sim = svc.printer.backend.sim
    yield svc
    await svc.jobs.stop()
    await svc.printer.stop()


def executed(svc) -> list[str]:
    return list(svc.sim.executed)


def is_subsequence(needles: list[str], haystack: list[str]) -> bool:
    it = iter(haystack)
    return all(any(n == h for h in it) for n in needles)


def file_commands(path: Path) -> list[str]:
    from forge.printer.gcode import clean
    return [c for c in (clean(line) for line in path.read_text().splitlines()) if c]


def events(svc, kind: str) -> list[dict]:
    return [f["data"] for f in svc.frames if f["type"] == kind]


# ---------------------------------------------------------------------------------- sequences
def test_park_resume_cancel_sequences():
    bed = BedSize(x=235, y=235, z=270)
    saved = MotionState(x=120.5, y=80.0, z=12.4, e=345.678912, absolute=True, e_absolute=False, feedrate=2400,
                        fan=200, hotend_target=210, bed_target=60)
    lines, retracted = park_sequence(saved, bed, hotend_c=209.0)
    assert retracted and lines == ["M83", "G1 E-1 F2400", "G91", "G1 Z5 F600", "G90", "G1 X0 Y225 F6000"]
    near_top = MotionState(x=10, y=10, z=267.5)
    assert park_sequence(near_top, bed, 25.0)[0] == ["G91", "G1 Z2.5 F600", "G90", "G1 X0 Y225 F6000"]
    assert park_sequence(MotionState(), bed, 25.0) == ([], False)       # position unknown: stay put

    cool = {"hotend": Temp(150, 0), "bed": Temp(58.5, 0)}
    assert resume_sequence(saved, cool, retracted=True) == [
        "M140 S60", "M104 S210", "M109 S210", "G90", "G1 X120.5 Y80 F6000", "G1 Z12.4 F600",
        "M83", "G1 E1 F2400", "G92 E345.67891", "G90", "M83", "G1 F2400", "M106 S200"]
    warm = {"hotend": Temp(209, 210), "bed": Temp(60, 60)}
    assert "M109 S210" not in resume_sequence(saved, warm, retracted=True)

    assert cancel_sequence(saved, bed) == ["M104 S0", "M140 S0", "M107", "G91", "G1 Z10 F600", "G90",
                                           "G28 X Y", "M84"]
    assert cancel_sequence(MotionState(z=265), bed)[3:5] == ["G91", "G1 Z5 F600"]
    assert cancel_sequence(MotionState(z=270), bed) == ["M104 S0", "M140 S0", "M107", "G28 X Y", "M84"]


def test_scan_layers_from_markers_and_z(tmp_path):
    marked = make_gcode(tmp_path / "a.gcode", layers=3, moves=2)
    layers = scan_layers(marked)
    assert [layer["z"] for layer in layers] == [0.2, 0.4, 0.6]
    text = marked.read_text().splitlines()
    assert all(text[layer["line_start"]] == ";LAYER_CHANGE" for layer in layers)
    plain = tmp_path / "b.gcode"
    plain.write_text("G28\nG1 Z0.3\nG1 X1 E1\nG1 Z0.6\nG1 X2 E1\n")
    assert scan_layers(plain) == [{"z": 0.3, "line_start": 1}, {"z": 0.6, "line_start": 3}]


# ---------------------------------------------------------------------------------- prints
async def test_whole_print_streams_every_line(rig, tmp_path):
    path = make_gcode(tmp_path / "cube.gcode", layers=3, moves=20)
    job = await rig.jobs.start_job(str(path))
    assert job["state"] in ("starting", "printing") and job["layer_count"] == 3
    await until(lambda: events(rig, "job.finished"))
    done = events(rig, "job.finished")[0]
    assert done["state"] == "done" and done["progress"] == 1.0 and done["remaining_s"] == 0
    assert done["line"] == done["line_count"] == len(path.read_text().splitlines())
    assert done["layer"] == 2 and done["z"] == 0.6
    assert done["filament_used_mm"] == pytest.approx(3 * 20 * 0.05, abs=0.01)
    assert is_subsequence(file_commands(path), executed(rig))
    assert executed(rig)[-1] == "M400"
    assert rig.jobs.current() is None and rig.printer.state()["state"] == "idle"
    history = rig.jobs.history()
    assert history[0]["id"] == done["id"] and history[0]["state"] == "done"
    assert (Path(rig.config.data_dir) / "state" / "jobs.json").exists()
    assert any(f["state"] == "printing" for f in events(rig, "job.update"))


async def test_pause_parks_and_resume_restores(rig, tmp_path):
    path = make_gcode(tmp_path / "pause.gcode", layers=6, moves=60)
    await rig.jobs.start_job(str(path))
    await until(lambda: rig.jobs.current() and rig.jobs.current()["layer"] >= 2)
    paused = await rig.jobs.pause("checking the first layers")
    assert paused["state"] == "pausing" and paused["paused_reason"] == "checking the first layers"
    await until(lambda: rig.jobs.current()["state"] == "paused")
    assert rig.printer.state()["state"] == "paused"
    log = executed(rig)
    last_move = max(i for i, c in enumerate(log) if c.endswith("E0.05 F1800"))
    x, y = re.match(r"G1 X(\S+) Y(\S+) ", log[last_move]).groups()
    assert log[last_move + 1:] == ["M400", "M114", "M83", "G1 E-1 F2400", "G91", "G1 Z5 F600", "G90",
                                   "G1 X0 Y225 F6000"]
    z_before = float([c for c in log[:last_move] if c.startswith("G1 Z")][-1][4:].split()[0])
    assert rig.sim.position["x"] == 0 and rig.sim.position["y"] == 225
    assert rig.sim.position["z"] == pytest.approx(z_before + 5)

    mark = len(executed(rig))
    resumed = await rig.jobs.resume()
    assert resumed["state"] == "resuming"
    await until(lambda: len(executed(rig)) > mark + 12)
    restore = executed(rig)[mark:mark + 11]
    assert restore[:5] == ["M140 S60", "M104 S200", "G90", f"G1 X{x} Y{y} F6000", f"G1 Z{z_before:g} F600"]
    assert restore[5:7] == ["M83", "G1 E1 F2400"]
    assert restore[7].startswith("G92 E")
    assert restore[8:] == ["G90", "M83", "G1 F1800"] and executed(rig)[mark + 11] == "M106 S128"
    await until(lambda: events(rig, "job.finished"), timeout=20)
    assert events(rig, "job.finished")[0]["state"] == "done"
    print_lines = file_commands(path)
    assert is_subsequence(print_lines, executed(rig))
    moves = [c for c in executed(rig) if c.endswith("E0.05 F1800")]
    assert len(moves) == 6 * 60                               # nothing lost or repeated across the pause
    states = [f["state"] for f in events(rig, "job.update")]
    assert is_subsequence(["printing", "pausing", "paused", "resuming", "printing", "done"], states)


async def test_cancel_turns_heaters_off_lifts_and_homes(rig, tmp_path):
    path = make_gcode(tmp_path / "cancel.gcode", layers=6, moves=60)
    await rig.jobs.start_job(str(path))
    await until(lambda: rig.jobs.current() and rig.jobs.current()["layer"] >= 1)
    state = await rig.jobs.cancel("wrong filament")
    assert state["state"] == "cancelling"
    await until(lambda: events(rig, "job.finished"))
    finished = events(rig, "job.finished")[0]
    assert finished["state"] == "cancelled" and finished["message"] == "wrong filament"
    tail = executed(rig)[-9:]
    assert tail == ["M104 S0", "M140 S0", "M107", "G91", "G1 Z10 F600", "G90", "G28 X Y", "M114", "M84"]
    assert rig.sim.motion.hotend_target == 0 and rig.sim.motion.bed_target == 0
    assert rig.jobs.current() is None


async def test_cancel_while_paused(rig, tmp_path):
    path = make_gcode(tmp_path / "pc.gcode", layers=5, moves=60)
    await rig.jobs.start_job(str(path))
    await until(lambda: rig.jobs.current() and rig.jobs.current()["layer"] >= 1)
    await rig.jobs.pause()
    await until(lambda: rig.jobs.current()["state"] == "paused")
    await rig.jobs.cancel()
    await until(lambda: events(rig, "job.finished"))
    assert events(rig, "job.finished")[0]["state"] == "cancelled"
    assert "G1 E1 F2400" not in executed(rig)                 # no un-park on the way out
    assert executed(rig)[-1] == "M84"


async def test_resume_while_still_parking_continues(rig, tmp_path):
    path = make_gcode(tmp_path / "quick.gcode", layers=4, moves=60)
    await rig.jobs.start_job(str(path))
    await until(lambda: rig.jobs.current() and rig.jobs.current()["layer"] >= 1)
    await rig.jobs.pause("vision: spaghetti?")
    state = await rig.jobs.resume()                            # answered before the head was parked
    assert state["state"] in ("printing", "resuming")
    await until(lambda: events(rig, "job.finished"), timeout=20)
    assert events(rig, "job.finished")[0]["state"] == "done"
    assert len([c for c in executed(rig) if c.endswith("E0.05 F1800")]) == 4 * 60


async def test_m600_pauses_for_a_filament_change(rig, tmp_path):
    path = make_gcode(tmp_path / "color.gcode", layers=4, moves=10, extra={2: ["M600"]})
    await rig.jobs.start_job(str(path))
    await until(lambda: rig.jobs.current() and rig.jobs.current()["state"] == "paused")
    job = rig.jobs.current()
    assert job["paused_reason"] == "Filament change" and job["layer"] == 2
    assert "M600" not in executed(rig)                         # Forge runs the change itself
    assert len(rig.attention.opened) == 1
    ask = rig.attention.opened[0]
    assert ask["kind"] == "filament" and ask["job_id"] == job["id"]
    assert [o["action"] for o in ask["options"]] == ["resume", "cancel"]
    await rig.jobs.resume()
    await until(lambda: events(rig, "job.finished"))
    assert events(rig, "job.finished")[0]["state"] == "done"


async def test_thermal_runaway_fails_the_job_and_raises_attention(rig, tmp_path):
    path = make_gcode(tmp_path / "hot.gcode", layers=6, moves=60)
    await rig.jobs.start_job(str(path))
    await until(lambda: rig.jobs.current() and rig.jobs.current()["layer"] >= 1)
    rig.sim.thermal_runaway()
    await until(lambda: events(rig, "job.finished"))
    finished = events(rig, "job.finished")[0]
    assert finished["state"] == "failed" and "Thermal runaway" in finished["message"]
    state = rig.printer.state()
    assert state["state"] == "error" and "Thermal runaway" in state["message"]
    assert any(n["level"] == "error" and "Thermal runaway" in n["text"] for n in events(rig, "notice"))
    assert rig.attention.opened[-1]["kind"] == "print_failure"
    assert rig.attention.opened[-1]["job_id"] == finished["id"]
    with pytest.raises(PrinterError):
        await rig.jobs.start_job(str(path))                    # never start over an error
    await rig.printer.connect()
    assert rig.printer.state()["state"] == "idle"


async def test_start_refusals(rig, tmp_path):
    path = make_gcode(tmp_path / "x.gcode", layers=2, moves=60)
    with pytest.raises(PrinterError) as err:
        await rig.jobs.start_job("relative/path.gcode")
    assert err.value.status == 404
    await rig.jobs.start_job(str(path))
    with pytest.raises(PrinterError) as err:
        await rig.jobs.start_job(str(path))
    assert err.value.status == 409
    await rig.jobs.cancel()
    await until(lambda: events(rig, "job.finished"))
    await rig.printer.disconnect()
    with pytest.raises(PrinterError, match="not connected"):
        await rig.jobs.start_job(str(path))
    with pytest.raises(PrinterError):
        await rig.jobs.pause()


async def test_uses_the_gcode_store_layer_table(rig, tmp_path):
    path = make_gcode(tmp_path / "store.gcode", layers=3, moves=5)
    lines = path.read_text().splitlines()
    starts = [i for i, line in enumerate(lines) if line == ";LAYER_CHANGE"]

    class Store:
        def get(self, gid):
            if gid != "g_abc":
                raise KeyError(gid)
            return {"id": "g_abc", "name": "store.gcode", "line_count": len(lines), "layer_count": 3,
                    "est_seconds": 600}

        def path(self, gid):
            return path

        async def layers(self, gid):
            return [{"z": 0.2 * (i + 1), "line_start": s, "line_end": s + 7, "seg_start": 0, "seg_count": 5}
                    for i, s in enumerate(starts)]

    rig.gcode = Store()
    with pytest.raises(PrinterError) as err:
        await rig.jobs.start_job("g_missing")
    assert err.value.status == 404
    job = await rig.jobs.start_job("g_abc")
    assert job["gcode_id"] == "g_abc" and job["remaining_s"] == 600 and job["layer_count"] == 3
    await until(lambda: events(rig, "job.finished"))
    assert events(rig, "job.finished")[0]["layer"] == 2


async def test_interrupted_job_is_marked_failed_on_startup(tmp_path):
    cfg = Config(data_dir=str(tmp_path / "data"))
    write_json(cfg.data / "state" / "jobs.json", [{"id": "j_old", "state": "printing", "name": "benchy"}])
    jobs = JobManager(cfg, EventBus(), SimpleNamespace())
    assert jobs.history()[0]["state"] == "failed" and "Interrupted" in jobs.history()[0]["message"]
    assert jobs.current() is None


# ---------------------------------------------------------------------------------- manual control
async def test_live_tune_only_while_printing(rig, tmp_path):
    path = make_gcode(tmp_path / "tune.gcode", layers=6, moves=60)
    await rig.jobs.start_job(str(path))
    await until(lambda: rig.jobs.current() and rig.jobs.current()["state"] == "printing" and
                rig.jobs.current()["layer"] >= 1)
    with pytest.raises(PrinterError, match="only M104"):
        await rig.printer.send_gcode(["G28"])
    with pytest.raises(PrinterError):
        await rig.printer.home()
    with pytest.raises(PrinterError):
        await rig.printer.jog(x=10)
    out = await rig.printer.send_gcode(["M106 S255", "M220 S110"])
    assert [r["line"] for r in out] == ["M106 S255", "M220 S110"]
    await rig.printer.set_temperature(hotend=205)
    await rig.printer.set_fan(50)
    await rig.printer.babystep(0.05)
    state = rig.printer.state()
    assert state["temps"]["hotend"]["target"] == 205 and state["fan_percent"] == pytest.approx(50, abs=0.5)
    assert state["speed_percent"] == 110
    assert "M290 Z0.05" in executed(rig)
    with pytest.raises(PrinterError) as err:
        await rig.printer.set_temperature(hotend=400)
    assert err.value.status == 400
    await rig.jobs.cancel()
    await until(lambda: events(rig, "job.finished"))


async def test_jog_keeps_the_motion_modes(rig):
    await rig.printer.send_gcode(["G28", "G90", "M83"])
    mark = len(executed(rig))
    await rig.printer.jog(x=10, z=2.5)
    assert executed(rig)[mark:] == ["G91", "G1 X10 Z2.5 F3000", "G90", "M83"]
    assert rig.printer.state()["position"]["x"] == 10
    await rig.printer.home("xy")
    await until(lambda: executed(rig)[-2:] == ["G28 X Y", "M114"])     # position re-read after homing


async def test_emergency_stop_aborts_the_job(rig, tmp_path):
    path = make_gcode(tmp_path / "estop.gcode", layers=6, moves=60)
    await rig.jobs.start_job(str(path))
    await until(lambda: rig.jobs.current() and rig.jobs.current()["layer"] >= 1)
    await rig.printer.emergency_stop()
    finished = events(rig, "job.finished")
    assert finished and finished[0]["state"] in ("cancelled", "failed")
    assert rig.printer.state()["state"] == "error"
    await until(lambda: rig.sim.halted)
    assert any("Emergency stop" in n["text"] for n in events(rig, "notice"))
    with pytest.raises(PrinterError):
        await rig.printer.send_gcode(["G28"])
    await rig.printer.connect()
    assert rig.printer.state()["state"] == "idle"


async def test_state_publishing_and_heating(rig):
    rig.frames.clear()
    await rig.printer.set_temperature(bed=60)
    states = [f["state"] for f in events(rig, "printer.state")]
    assert states and states[0] == "heating"                   # published at once on a state change
    await until(lambda: rig.printer.state()["state"] == "idle", timeout=10)
    started = time.monotonic()
    rig.frames.clear()
    await asyncio.sleep(1.6)
    published = events(rig, "printer.state")
    assert len(published) <= int((time.monotonic() - started) / 0.5) + 2   # at most 2 Hz
    state = rig.printer.state()
    assert state["backend"] == "simulator" and state["bed"] == {"x": 235.0, "y": 235.0, "z": 270.0}
    assert state["temps"]["bed"]["target"] == 60
