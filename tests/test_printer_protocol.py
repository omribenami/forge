"""Marlin host protocol: framing, report parsing, resend/timeout/error handling, port and baud
detection. No hardware: a scripted fake port or the simulator stands in for the printer."""
from __future__ import annotations

import asyncio
import queue
import threading
import time
from typing import Callable

import pytest

from forge.config import Config
from forge.printer import marlin
from forge.printer.base import PrinterError
from forge.printer.gcode import (MotionState, checksum, clean, code, fmt, frame, params, parse_capability,
                                 parse_firmware_info, parse_position, parse_temps)
from forge.printer.marlin import MarlinBackend, candidate_ports, classify_error, describe_error
from forge.printer.simulator import SimulatedMarlin, SimulatorBackend


class ScriptedSerial:
    """A fake port whose firmware is a function: each line written goes to `respond(line)` and the
    lines it returns are read back."""

    def __init__(self, respond: Callable[[str], list[str] | None]):
        self.respond = respond
        self.written: list[str] = []
        self._out: queue.Queue[bytes] = queue.Queue()
        self._rx = b""
        self._lock = threading.Lock()

    def push(self, *lines: str) -> None:
        for line in lines:
            self._out.put(line.encode() + b"\n")

    def readline(self) -> bytes:
        try:
            return self._out.get(timeout=0.05)
        except queue.Empty:
            return b""

    def write(self, data: bytes) -> int:
        with self._lock:
            self._rx += data
            *lines, self._rx = self._rx.split(b"\n")
        for raw in lines:
            line = raw.decode().strip()
            self.written.append(line)
            self.push(*(self.respond(line) or []))
        return len(data)

    def close(self) -> None:
        pass


class Firmware:
    """Minimal Marlin replies; `special(cmd, n)` may answer a command differently (None = default)."""

    def __init__(self, special: Callable[[str, int | None], list[str] | None] | None = None):
        self.special = special
        self.commands: list[str] = []

    def __call__(self, line: str) -> list[str]:
        n = int(line[1:line.index(" ")]) if line.startswith("N") else None
        cmd = clean(line)
        self.commands.append(cmd)
        if self.special:
            out = self.special(cmd, n)
            if out is not None:
                return out
        if cmd == "M115":
            return ["FIRMWARE_NAME:Marlin 2.1.2.5 (Test) SOURCE_CODE_URL:github.com/MarlinFirmware/Marlin "
                    "PROTOCOL_VERSION:1.0 MACHINE_TYPE:BIQU B1 EXTRUDER_COUNT:1 UUID:x",
                    "Cap:AUTOREPORT_TEMP:1", "Cap:EMERGENCY_PARSER:1", "ok"]
        if cmd == "M105":
            return ["ok T:21.5 /0.0 B:20.9 /0.0 @:0 B@:0"]
        if cmd == "M114":
            return ["X:0.00 Y:0.00 Z:0.00 E:0.00 Count X:0 Y:0 Z:0", "ok"]
        return ["ok"]


def config(port: str = "test", baud: int | str = 115200) -> Config:
    cfg = Config()
    cfg.printer.backend = "marlin"
    cfg.printer.port = port
    cfg.printer.baud = baud
    return cfg


async def connected(firmware: Firmware, **attrs) -> tuple[MarlinBackend, ScriptedSerial]:
    port = ScriptedSerial(firmware)
    backend = MarlinBackend(config(), transport_factory=lambda _p, _b: port)
    for key, value in attrs.items():
        setattr(backend, key, value)
    await backend.connect()
    return backend, port


async def until(condition: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("condition not reached in time")
        await asyncio.sleep(0.01)


# ---------------------------------------------------------------------------------- pure helpers
def test_checksum_and_line_framing():
    assert frame(0, "M110 N0") == b"N0 M110 N0*125\n"
    assert checksum(b"N1 M115") == 0x4E ^ 0x31 ^ 0x20 ^ 0x4D ^ 0x31 ^ 0x31 ^ 0x35
    line = frame(57, "G1 X10.5 Y-3 E0.12 F1800").decode().strip()
    payload, cs = line.rsplit("*", 1)
    assert payload == "N57 G1 X10.5 Y-3 E0.12 F1800" and int(cs) == checksum(payload.encode())


def test_clean_code_and_params():
    assert clean("G1 X10 Y20 ; move") == "G1 X10 Y20"
    assert clean("  ; only a comment") == ""
    assert clean("N12 G28 X*91") == "G28 X"
    assert clean("M117 Hello world") == "M117 Hello world"
    assert code("g01 x1") == "G1" and code("M104 S200") == "M104" and code("T0") == "T0"
    assert code("SET_GCODE_OFFSET Z_ADJUST=0.1") == "SET_GCODE_OFFSET"
    assert params("G1 X10.5 Y-3 E.5 F1800") == {"X": 10.5, "Y": -3.0, "E": 0.5, "F": 1800.0}
    assert params("G28 X Y") == {"X": None, "Y": None}
    assert fmt(5.0) == "5" and fmt(0.25) == "0.25" and fmt(-0.0) == "0" and fmt(1.23456, 5) == "1.23456"
    assert fmt(120.0, 0) == "120" and fmt(100, 0) == "100" and fmt(250.0) == "250" and fmt(-0.4, 0) == "0"


@pytest.mark.parametrize("line,expected", [
    ("ok T:210.0 /210.0 B:60.0 /60.0 @:127 B@:0", {"hotend": (210.0, 210.0), "bed": (60.0, 60.0)}),
    (" T:205.31 /210.00 B:59.80 /60.00 @:127 B@:0", {"hotend": (205.31, 210.0), "bed": (59.8, 60.0)}),
    ("T:205.3 E:0 W:?", {"hotend": (205.3, None)}),
    ("T:200.1 /200.0 B:60.0 /60.0 T0:200.1 /200.0 T1:25.0 /0.0 @:0 B@:0 @0:0 @1:0",
     {"hotend": (200.1, 200.0), "bed": (60.0, 60.0)}),
    ("ok T0:180.0/185.0 B:40/50 C:30.5 /35", {"hotend": (180.0, 185.0), "bed": (40.0, 50.0), "chamber": (30.5, 35.0)}),
    ("ok", {}),
    ("echo:Active Extruder: 0", {}),
    ("Cap:AUTOREPORT_TEMP:1", {}),
    ("X:10.00 Y:20.00 Z:0.30 E:5.00 Count X:800 Y:1600 Z:120", {}),
])
def test_temperature_parsing(line, expected):
    assert parse_temps(line) == expected


def test_position_firmware_and_capability_parsing():
    assert parse_position("X:10.00 Y:20.50 Z:0.30 E:5.25 Count X:800 Y:1640 Z:120") == \
        {"x": 10.0, "y": 20.5, "z": 0.3, "e": 5.25}
    assert parse_position("T:20 /0 B:20 /0") is None
    info = parse_firmware_info("FIRMWARE_NAME:Marlin 2.1.2.5 (Sep 30 2024 12:00:00) SOURCE_CODE_URL:github.com/"
                               "MarlinFirmware/Marlin PROTOCOL_VERSION:1.0 MACHINE_TYPE:BIQU B1 EXTRUDER_COUNT:1")
    assert info["FIRMWARE_NAME"] == "Marlin 2.1.2.5 (Sep 30 2024 12:00:00)"
    assert info["MACHINE_TYPE"] == "BIQU B1" and info["EXTRUDER_COUNT"] == "1"
    assert parse_capability("Cap:AUTOREPORT_TEMP:1") == ("AUTOREPORT_TEMP", True)
    assert parse_capability("Cap:EMERGENCY_PARSER:0") == ("EMERGENCY_PARSER", False)
    assert parse_capability("echo:Cap") is None


def test_motion_state_follows_modes():
    m = MotionState()
    for cmd in ("G28", "G90", "M83", "G1 X10 Y20 Z0.2 F1800", "G1 X20 E1.5", "G1 E-0.8", "G1 E0.8"):
        m.apply(cmd)
    assert (m.x, m.y, m.z, m.feedrate, m.e_absolute) == (20.0, 20.0, 0.2, 1800.0, False)
    assert m.extruded == pytest.approx(1.5) and m.e == pytest.approx(1.5)
    m.apply("G91")                                  # Marlin: relative XYZ and E
    m.apply("G1 Z5")
    assert m.z == pytest.approx(5.2) and not m.e_absolute
    m.apply("G90")
    assert m.absolute and m.e_absolute              # and G90 makes E absolute again
    m.apply("G92 E0")
    m.apply("G1 E2")
    assert m.e == 2.0 and m.extruded == pytest.approx(3.5)
    for cmd, check in (("M104 S215", lambda: m.hotend_target == 215), ("M190 S60", lambda: m.bed_target == 60),
                       ("M106 S128", lambda: m.fan == 128), ("M106", lambda: m.fan == 255),
                       ("M107", lambda: m.fan == 0), ("M220 S150", lambda: m.speed_factor == 150),
                       ("M104 T1 S100", lambda: m.hotend_target == 215)):
        m.apply(cmd)
        assert check(), cmd


def test_error_classification():
    assert classify_error("Line Number is not Last Line Number+1, Last Line: 4") == "comm"
    assert classify_error("checksum mismatch, Last Line: 9") == "comm"
    assert classify_error("No Checksum with line number, Last Line: 9") == "comm"
    for text in ("Thermal Runaway, system stopped! Heater_ID: 0", "MINTEMP triggered, system stopped! Heater_ID: bed",
                 "Printer halted. kill() called!", "Heating failed, system stopped! Heater_ID: 0"):
        assert classify_error(text) == "fatal", text
    assert classify_error("Hotend too cold") == "warn"
    assert describe_error("Thermal Runaway, system stopped! Heater_ID: 0").startswith("Thermal runaway on the hotend")
    assert "bed" in describe_error("MINTEMP triggered, system stopped! Heater_ID: bed")


# ---------------------------------------------------------------------------------- port detection
def test_candidate_ports_prefer_by_id_and_skip_radio_sticks(monkeypatch):
    by_id = {"/dev/serial/by-id/usb-marlinfw.org_Marlin_USB_Device_X-if00": "/dev/ttyACM0",
             "/dev/serial/by-id/usb-ITead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_Y-if00-port0": "/dev/ttyUSB0"}
    globs = {"/dev/serial/by-id/*": list(by_id), "/dev/ttyUSB*": ["/dev/ttyUSB0", "/dev/ttyUSB1"],
             "/dev/ttyACM*": ["/dev/ttyACM0"]}
    monkeypatch.setattr(marlin.glob, "glob", lambda pattern: globs.get(pattern, []))
    monkeypatch.setattr(marlin.os.path, "realpath", lambda p: by_id.get(p, p))
    assert candidate_ports() == ["/dev/serial/by-id/usb-marlinfw.org_Marlin_USB_Device_X-if00", "/dev/ttyUSB1"]


async def test_auto_baud_tries_115200_then_250000(monkeypatch):
    monkeypatch.setattr(marlin, "candidate_ports", lambda: ["/dev/ttyFAKE0"])
    opened: list[tuple[str, int]] = []

    def factory(port: str, baud: int) -> ScriptedSerial:
        opened.append((port, baud))
        return ScriptedSerial(Firmware() if baud == 250000 else (lambda line: ["\x8f\x13garbage"]))

    backend = MarlinBackend(config(port="auto", baud="auto"), transport_factory=factory)
    backend.handshake_timeout = 0.4
    try:
        await backend.connect()
        assert opened == [("/dev/ttyFAKE0", 115200), ("/dev/ttyFAKE0", 250000)]
        assert backend.status.connected and backend.status.baud == 250000
        assert backend.status.firmware.startswith("Marlin 2.1.2.5")
    finally:
        await backend.disconnect()


async def test_no_answer_on_any_port_is_an_error(monkeypatch):
    monkeypatch.setattr(marlin, "candidate_ports", lambda: [])
    backend = MarlinBackend(config(port="auto"))
    with pytest.raises(PrinterError) as err:
        await backend.connect()
    assert err.value.status == 503 and backend.status.state == "offline"


# ---------------------------------------------------------------------------------- the protocol
async def test_handshake_reads_capabilities_and_sends_numbered_lines():
    fw = Firmware()
    backend, port = await connected(fw)
    try:
        assert port.written[0] == "N0 M110 N0*125"
        assert backend.status.capabilities["AUTOREPORT_TEMP"] and backend.status.capabilities["EMERGENCY_PARSER"]
        assert fw.commands[:6] == ["M110 N0", "M115", "M155 S2", "M105", "M114", "M27"]
        assert backend.status.temps["hotend"].actual == 21.5
        assert backend.status.position == {"x": 0.0, "y": 0.0, "z": 0.0, "e": 0.0}
        reply = await backend.send("M105")
        assert reply == ["ok T:21.5 /0.0 B:20.9 /0.0 @:0 B@:0"]
        numbered = [w for w in port.written if w.startswith("N")]
        assert [int(w[1:w.index(" ")]) for w in numbered] == list(range(len(numbered)))
        for w in numbered:
            payload, cs = w.rsplit("*", 1)
            assert int(cs) == checksum(payload.encode())
    finally:
        await backend.disconnect()
    assert port.written[-1].endswith("M155 S0*" + port.written[-1].rsplit("*", 1)[1])   # autoreport off on the way out
    assert backend.status.state == "offline"


async def test_handshake_retries_m110_mangled_by_line_noise():
    """Seen on the real BIQU B1: a stray byte left on the port turns the first M110 into an unknown
    command, and its ok must not count as the line-numbering reset."""
    attempts: list[str] = []

    def special(cmd: str, n: int | None) -> list[str] | None:
        if cmd == "M110 N0":
            attempts.append(cmd)
            if len(attempts) == 1:
                return ['echo:Unknown command: "\x8f"', "ok"]
        return None

    backend, port = await connected(Firmware(special))
    try:
        assert len(attempts) == 2 and port.written[:2] == ["N0 M110 N0*125"] * 2
        assert backend.status.state == "idle"
    finally:
        await backend.disconnect()


async def test_marlin_resend_request_repeats_the_line():
    damaged: set[int] = set()

    def special(cmd: str, n: int | None) -> list[str] | None:
        if cmd == "G1 X10" and n not in damaged:
            damaged.add(n)
            return [f"Error:checksum mismatch, Last Line: {n - 1}", f"Resend: {n}", "ok"]
        return None

    fw = Firmware(special)
    backend, port = await connected(fw)
    try:
        await backend.send("G1 X10")
        await backend.send("G1 X20")
        sent = [w for w in port.written if "G1 X" in w]
        assert len(sent) == 3 and sent[0] == sent[1]       # the damaged line went out again, same number
        assert fw.commands.count("G1 X10") == 2 and fw.commands[-1] == "G1 X20"
        assert backend.status.state == "idle"
    finally:
        await backend.disconnect()


async def test_rs_style_resend_without_ok():
    asked: set[int] = set()

    def special(cmd: str, n: int | None) -> list[str] | None:
        if cmd == "G1 Y5" and n not in asked:
            asked.add(n)
            return [f"rs {n}"]                              # RepRap style: no ok follows
        return None

    backend, port = await connected(Firmware(special))
    try:
        await asyncio.wait_for(backend.send("G1 Y5"), 2)
        assert len([w for w in port.written if "G1 Y5" in w]) == 2
    finally:
        await backend.disconnect()


async def test_lost_ok_is_recovered_with_m105():
    def special(cmd: str, n: int | None) -> list[str] | None:
        return [] if cmd == "G1 X5" else None              # the move runs but its ok is lost

    backend, port = await connected(Firmware(special), ok_timeout=0.3)
    try:
        started = time.monotonic()
        await asyncio.wait_for(backend.send("G1 X5"), 3)
        assert "M105" in port.written                        # plain, unnumbered provocation
        assert 0.3 <= time.monotonic() - started < 2.5
        await backend.send("G1 X6")                          # and the stream goes on
    finally:
        await backend.disconnect()


async def test_silent_heat_wait_is_a_lost_printer():
    quiet = {"on": False}

    def special(cmd: str, n: int | None) -> list[str] | None:
        quiet["on"] = quiet["on"] or cmd == "M109 S215"    # the heat wait starts and the link goes quiet
        return [] if quiet["on"] else None

    backend, port = await connected(Firmware(special), heat_silent_timeout=0.3, max_timeouts=1)
    try:
        started = time.monotonic()
        with pytest.raises(PrinterError):
            await asyncio.wait_for(backend.send("M109 S215"), 5)
        assert time.monotonic() - started < 3
        assert backend.status.state == "error" and backend.comms_lost
    finally:
        await backend.disconnect()


async def test_busy_keepalive_holds_off_the_timeout():
    fw_port: list[ScriptedSerial] = []

    def special(cmd: str, n: int | None) -> list[str] | None:
        if cmd == "G1 X100 F60":
            def slow() -> None:
                for _ in range(5):
                    time.sleep(0.15)
                    fw_port[0].push("echo:busy: processing")
                fw_port[0].push("ok")
            threading.Thread(target=slow, daemon=True).start()
            return []
        return None

    port = ScriptedSerial(Firmware(special))
    fw_port.append(port)
    backend = MarlinBackend(config(), transport_factory=lambda _p, _b: port)
    backend.ok_timeout = 0.4
    await backend.connect()
    try:
        await asyncio.wait_for(backend.send("G1 X100 F60"), 3)
        assert "M105" not in port.written
    finally:
        await backend.disconnect()


async def test_thermal_runaway_stops_the_backend():
    def special(cmd: str, n: int | None) -> list[str] | None:
        if cmd == "M104 S200":
            return ["Error:Thermal Runaway, system stopped! Heater_ID: 0", "Error:Printer halted. kill() called!"]
        return None

    backend, port = await connected(Firmware(special))
    errors: list[tuple[str, bool]] = []
    backend.on_error = lambda text, fatal: errors.append((text, fatal))
    try:
        with pytest.raises(PrinterError, match="Thermal runaway on the hotend"):
            await backend.send("M104 S200")
        assert backend.status.state == "error"
        assert errors == [("Thermal runaway on the hotend: the printer stopped", True)]
        with pytest.raises(PrinterError):
            await backend.send("G28")                          # refuses everything until reconnected
        assert not any("G28" in w for w in port.written)
    finally:
        await backend.disconnect()


async def test_warning_errors_do_not_stop_the_printer():
    def special(cmd: str, n: int | None) -> list[str] | None:
        return ["Error:Hotend too cold", "ok"] if cmd == "G1 E5" else None

    backend, _ = await connected(Firmware(special))
    errors: list[tuple[str, bool]] = []
    backend.on_error = lambda text, fatal: errors.append((text, fatal))
    try:
        await backend.send("G1 E5")
        assert errors == [("Hotend too cold", False)] and backend.status.state == "idle"
    finally:
        await backend.disconnect()


async def test_firmware_restart_fails_pending_commands():
    holder: list[ScriptedSerial] = []

    def special(cmd: str, n: int | None) -> list[str] | None:
        if cmd == "G4 S60":
            threading.Timer(0.1, lambda: holder[0].push("start", "echo:Marlin 2.1.2.5")).start()
            return []
        return None

    port = ScriptedSerial(Firmware(special))
    holder.append(port)
    backend = MarlinBackend(config(), transport_factory=lambda _p, _b: port)
    errors: list[tuple[str, bool]] = []
    backend.on_error = lambda text, fatal: errors.append((text, fatal))
    await backend.connect()
    try:
        with pytest.raises(PrinterError, match="restarted"):
            await asyncio.wait_for(backend.send("G4 S60"), 2)
        assert errors and errors[0][0] == "The printer restarted"
        assert backend.status.connected and backend.status.state == "idle"
    finally:
        await backend.disconnect()


async def test_host_action_commands_reach_the_manager():
    holder: list[ScriptedSerial] = []
    port = ScriptedSerial(Firmware())
    holder.append(port)
    backend = MarlinBackend(config(), transport_factory=lambda _p, _b: port)
    actions: list[str] = []
    backend.on_action = actions.append
    await backend.connect()
    try:
        port.push("//action:pause", "//action:resume", "//action:cancel", "//action:out_of_filament T0")
        await until(lambda: len(actions) == 4)
        assert actions == ["pause", "resume", "cancel", "filament"]
    finally:
        await backend.disconnect()


# ---------------------------------------------------------------------------------- simulator end
async def test_simulator_backend_speaks_the_same_protocol():
    cfg = Config()
    cfg.printer.simulator_speed = 1000
    backend = SimulatorBackend(cfg)
    try:
        await backend.connect()
        assert backend.status.firmware == SimulatedMarlin.FIRMWARE and backend.status.state == "idle"
        backend.sim.corrupt_next(2)
        for i in range(20):
            await backend.send(f"G1 X{i} Y{i} F6000")
        assert [c for c in backend.sim.executed if c.startswith("G1")] == [f"G1 X{i} Y{i} F6000" for i in range(20)]
        received = [line for line in backend.sim.received if "G1 X0 Y0" in line]
        assert len(received) == 3                            # corrupted twice, accepted the third time
        await backend.send("M109 S200")
        assert backend.status.temps["hotend"].actual >= 199 and backend.status.temps["hotend"].target == 200
        await backend.emergency_stop()
        assert backend.status.state == "error"
        await until(lambda: backend.sim.halted)
        await backend.connect()                              # reconnecting resets the board
        assert backend.status.state == "idle" and not backend.sim.halted
    finally:
        await backend.disconnect()


async def test_manager_reconnects_after_the_printer_went_silent(monkeypatch):
    from forge.events import EventBus
    from forge.printer import manager as manager_mod

    silent = {"on": False}

    def special(cmd: str, n: int | None) -> list[str] | None:
        return [] if silent["on"] else None              # a silent link: no ok, nothing

    port = ScriptedSerial(Firmware(special))
    backend = MarlinBackend(config(), transport_factory=lambda _p, _b: port)
    backend.ok_timeout, backend.max_timeouts = 0.2, 1
    monkeypatch.setattr(manager_mod, "RECONNECT_INTERVAL_S", 0.1)
    services = type("S", (), {"jobs": None, "attention": None})()
    mgr = manager_mod.PrinterManager(config(), EventBus(), services, backend=backend)
    await mgr.start()
    try:
        await until(lambda: backend.status.state == "idle")
        silent["on"] = True
        with pytest.raises(PrinterError):
            await asyncio.wait_for(backend.send("G1 X5"), 5)
        assert backend.status.state == "error" and backend.comms_lost
        silent["on"] = False                               # the link is back (USB hiccup over)
        await until(lambda: backend.status.connected and backend.status.state == "idle", 5)
        assert not backend.comms_lost
    finally:
        await mgr.stop()


async def test_manager_leaves_a_firmware_halt_alone(monkeypatch):
    from forge.events import EventBus
    from forge.printer import manager as manager_mod

    def special(cmd: str, n: int | None) -> list[str] | None:
        if cmd == "M104 S200":
            return ["Error:Thermal Runaway, system stopped! Heater_ID: 0", "Error:Printer halted. kill() called!"]
        return None

    port = ScriptedSerial(Firmware(special))
    backend = MarlinBackend(config(), transport_factory=lambda _p, _b: port)
    monkeypatch.setattr(manager_mod, "RECONNECT_INTERVAL_S", 0.05)
    services = type("S", (), {"jobs": None, "attention": None})()
    mgr = manager_mod.PrinterManager(config(), EventBus(), services, backend=backend)
    await mgr.start()
    try:
        await until(lambda: backend.status.state == "idle")
        with pytest.raises(PrinterError):
            await backend.send("M104 S200")
        await asyncio.sleep(0.4)                            # several reconnect rounds
        assert backend.status.state == "error" and not backend.comms_lost
    finally:
        await mgr.stop()


@pytest.mark.parametrize(("flavor", "ok"), [("marlin2", True), ("marlin", True), (None, True), ("klipper", False)])
def test_marlin_refuses_klipper_gcode(flavor, ok):
    backend = marlin.MarlinBackend(Config())
    if ok:
        backend.check_gcode_flavor(flavor)
    else:
        with pytest.raises(PrinterError, match="sliced for Klipper"):
            backend.check_gcode_flavor(flavor)
