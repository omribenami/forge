"""A virtual Marlin printer for tests, the HUD demo and development.

`SimulatedMarlin` runs a small firmware model in a thread: it checks line numbers and checksums
(answering `Error:` + `Resend:` + `ok` like Marlin), heats over time, blocks on M109/M190 while
reporting temperatures, tracks the position from G0/G1/G28/G92, auto-reports temperatures after
M155, sends `busy: processing` during long moves, and halts on M112 or an injected fault.
Time runs `speed` times faster than real (config `printer.simulator_speed`).

`FakeSerial` is its end of the cable, so `SimulatorBackend` is the real Marlin backend talking to
the virtual board: the same protocol code runs as with a printer on USB.
"""
from __future__ import annotations

import collections
import logging
import math
import queue
import re
import threading
import time

from ..config import Config
from .gcode import MotionState, checksum, clean, code, params
from .marlin import MarlinBackend

log = logging.getLogger(__name__)

_LINE_NUMBER = re.compile(r"N(\d+)\s*")
_TRACKED = frozenset({"G90", "G91", "G92", "G20", "G21", "M82", "M83", "M104", "M140", "M141",
                      "M106", "M107", "M220", "M221"})
_ACCEPTED = frozenset({"M17", "M18", "M84", "M73", "M75", "M76", "M77", "M31", "M108", "M110", "M201",
                       "M203", "M204", "M205", "M290", "M300", "M400", "M420", "M500", "M501", "M502",
                       "M503", "M851", "M900", "M907", "M999", "T0"})


def _approach(actual: float, target: float, ambient: float, dt: float, rate: float, tau: float) -> float:
    """Heat linearly at `rate` towards a higher target, else cool exponentially towards the target
    (or the room when the heater is off)."""
    if target > actual:
        return min(target, actual + rate * dt)
    floor = max(target, ambient)
    return floor + (actual - floor) * math.exp(-dt / tau)


class SimulatedMarlin:
    FIRMWARE = "Marlin 2.1.2.5 (Forge simulator)"
    hotend_rate = 3.0           # degrees per printer-second while heating
    bed_rate = 1.0
    hotend_tau = 90.0           # cooling time constants, printer-seconds
    bed_tau = 300.0
    home_seconds = 4.0
    probe_seconds = 25.0
    busy_interval = 2.0         # wall seconds between busy keepalives
    wait_report_interval = 1.0  # wall seconds between temperature lines while M109/M190 wait

    def __init__(self, *, speed: float = 50.0, bed: tuple[float, float, float] = (235.0, 235.0, 270.0),
                 ambient: float = 22.0, autoreport: bool = True, emergency_parser: bool = True):
        self.speed = max(float(speed), 0.01)
        self.bed_size = bed
        self.ambient = ambient
        self.capabilities = {"AUTOREPORT_TEMP": autoreport, "EMERGENCY_PARSER": emergency_parser,
                             "HOST_ACTION_COMMANDS": True, "AUTOREPORT_POS": False, "PROGRESS": False,
                             "PRINT_JOB": True, "SDCARD": False}
        self.hotend_c = self.bed_c = ambient
        self.received: collections.deque[str] = collections.deque(maxlen=100_000)  # raw lines in
        self.executed: collections.deque[str] = collections.deque(maxlen=100_000)  # commands run
        self.powered = False
        self._in: queue.Queue[str] = queue.Queue()
        self._out: queue.Queue[bytes] = queue.Queue()
        self._rx = b""
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._corrupt = 0
        self._drop_ok = 0
        self._kill: str | None = None
        self._break_wait = False
        self._boot_state()

    # ------------------------------------------------------------------ wire side
    def power_on(self) -> None:
        """Boot (or reboot) the board, as opening a real port resets most boards."""
        self.power_off()
        with self._lock:
            self._boot_state()
            self._rx = b""
            self._kill = None
            self._break_wait = False
        for q in (self._in, self._out):
            while not q.empty():
                q.get_nowait()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, args=(self._stop,), name="forge-simulator", daemon=True)
        self.powered = True
        for line in ("start", "echo:Marlin 2.1.2.5", "echo: Last Updated: 2024-09-30 | Author: (Forge simulator)",
                     "echo: Free Memory: 31503  PlannerBufferBytes: 1792"):
            self._emit(line)
        self._thread.start()

    def power_off(self) -> None:
        self.powered = False
        thread, self._thread = self._thread, None
        if thread is not None:
            self._stop.set()
            thread.join(timeout=2.0)

    def feed(self, data: bytes) -> None:
        """Bytes from the host. Like Marlin's emergency parser, M112 and M108 act at once."""
        if not self.powered:
            return
        with self._lock:
            self._rx += data
            *lines, self._rx = self._rx.split(b"\n")
        for raw in lines:
            line = raw.decode("latin-1").strip()
            if not line:
                continue
            if self.capabilities.get("EMERGENCY_PARSER"):
                word = code(clean(line))
                if word == "M112":
                    self._kill = ""
                elif word == "M108":
                    self._break_wait = True
            self._in.put(line)

    def read(self, timeout: float) -> bytes:
        try:
            return self._out.get(timeout=timeout)
        except queue.Empty:
            return b""

    # ------------------------------------------------------------------ test and demo hooks
    def corrupt_next(self, count: int = 1) -> None:
        """Treat the next `count` numbered lines as damaged in transit (checksum mismatch)."""
        with self._lock:
            self._corrupt += count

    def drop_next_ok(self, count: int = 1) -> None:
        """Run the next `count` commands but lose their `ok`."""
        with self._lock:
            self._drop_ok += count

    def thermal_runaway(self, heater: str = "0") -> None:
        self._kill = f"Thermal Runaway, system stopped! Heater_ID: {heater}"

    def mintemp(self, heater: str = "0") -> None:
        self._kill = f"MINTEMP triggered, system stopped! Heater_ID: {heater}"

    def host_action(self, action: str) -> None:
        """What the LCD sends: "pause", "resume", "cancel"."""
        self._emit(f"//action:{action}")

    @property
    def position(self) -> dict[str, float] | None:
        return self.motion.position

    # ------------------------------------------------------------------ firmware
    def _boot_state(self) -> None:
        self.motion = MotionState(x=0.0, y=0.0, z=0.0)
        self.last_n = 0
        self.halted = False
        self.autoreport_s = 0.0
        self.lcd = ""
        now = time.monotonic()
        self._last_tick = self._last_report = now
        self._debt = 0.0

    def _emit(self, line: str) -> None:
        self._out.put(line.encode() + b"\n")

    def _run(self, stop: threading.Event) -> None:
        while not stop.is_set():
            try:
                line = self._in.get(timeout=0.02)
            except queue.Empty:
                self._idle()
                continue
            self._idle()
            if self.halted:
                continue
            try:
                self._process(line)
            except Exception:  # noqa: BLE001 - a firmware model bug must not kill the thread
                log.exception("simulator failed on %r", line)
                self._emit("ok")

    def _idle(self) -> None:
        self._tick()
        if self._kill is not None and not self.halted:
            self._halt(self._kill)
        now = time.monotonic()
        if self.autoreport_s > 0 and not self.halted and now - self._last_report >= self.autoreport_s:
            self._last_report = now
            self._emit(" " + self._temps())

    def _tick(self) -> None:
        now = time.monotonic()
        dt = (now - self._last_tick) * self.speed
        self._last_tick = now
        m = self.motion
        self.hotend_c = _approach(self.hotend_c, m.hotend_target, self.ambient, dt, self.hotend_rate, self.hotend_tau)
        self.bed_c = _approach(self.bed_c, m.bed_target, self.ambient, dt, self.bed_rate, self.bed_tau)

    def _process(self, line: str) -> None:
        self.received.append(line)
        if line.startswith("N"):
            number = _LINE_NUMBER.match(line)
            star = line.rfind("*")
            if number is None or star < 0:
                self._line_error("No Checksum with line number" if number else "No Line Number with checksum")
                return
            payload = line[:star]
            with self._lock:
                damaged = self._corrupt > 0
                if damaged:
                    self._corrupt -= 1
            if damaged or not line[star + 1:].isdigit() or checksum(payload.encode("latin-1")) != int(line[star + 1:]):
                self._line_error("checksum mismatch")
                return
            n = int(number.group(1))
            cmd = payload[number.end():].strip()
            if code(cmd) == "M110":
                given = params(cmd).get("N")
                n = int(given) if given is not None else n
            elif n != self.last_n + 1:
                self._line_error("Line Number is not Last Line Number+1")
                return
            self.last_n = n
        elif "*" in line:
            self._line_error("No Line Number with checksum")
            return
        else:
            cmd = line
        cmd = clean(cmd)
        if not cmd:
            return
        self.executed.append(cmd)
        if self._execute(cmd) and not self.halted:
            with self._lock:
                drop = self._drop_ok > 0
                if drop:
                    self._drop_ok -= 1
            if not drop:
                self._emit("ok")

    def _line_error(self, message: str) -> None:
        self._emit(f"Error:{message}, Last Line: {self.last_n}")
        while not self._in.empty():     # Marlin flushes its receive buffer before asking again
            self._in.get_nowait()
        self._emit(f"Resend: {self.last_n + 1}")
        self._emit("ok")

    def _execute(self, cmd: str) -> bool:
        """Run one command; returns False when it already answered (or must not answer) itself."""
        word = code(cmd)
        p = params(cmd) if word[:1] in ("G", "M") else {}
        m = self.motion
        if word in ("G0", "G1", "G2", "G3"):
            distance = m.apply(cmd)
            feed = m.feedrate or 1500.0
            self._spend(distance / (feed / 60.0) * 100.0 / max(m.speed_factor, 1.0))
        elif word == "G4":
            self._spend((p.get("S") or 0.0) + (p.get("P") or 0.0) / 1000.0, busy=True)
        elif word == "G28":
            self._spend(self.home_seconds, busy=True)
            m.apply(cmd)
        elif word in ("G29", "G30", "G33", "G34", "G35"):
            self._spend(self.probe_seconds, busy=True)
        elif word in ("M109", "M190"):
            m.apply(cmd)
            self._wait_for_heater("hotend" if word == "M109" else "bed", either_way=p.get("R") is not None)
        elif word == "M105":
            self._emit("ok " + self._temps())
            return False
        elif word == "M112":
            self._halt("")
            return False
        elif word == "M114":
            x, y, z = (v or 0.0 for v in (m.x, m.y, m.z))
            self._emit(f"X:{x:.2f} Y:{y:.2f} Z:{z:.2f} E:{m.e:.2f} Count X:{round(x * 80)} Y:{round(y * 80)} "
                       f"Z:{round(z * 400)}")
        elif word == "M115":
            self._emit(f"FIRMWARE_NAME:{self.FIRMWARE} SOURCE_CODE_URL:github.com/MarlinFirmware/Marlin "
                       "PROTOCOL_VERSION:1.0 MACHINE_TYPE:Forge Simulator EXTRUDER_COUNT:1 "
                       "UUID:00000000-0000-4000-8000-000000000000")
            for name, on in self.capabilities.items():
                self._emit(f"Cap:{name}:{int(on)}")
        elif word == "M155" and self.capabilities.get("AUTOREPORT_TEMP"):
            self.autoreport_s = p.get("S") or 0.0
        elif word == "M220" and p.get("S") is None:
            self._emit(f"FR:{m.speed_factor:g}%")
        elif word == "M221" and p.get("S") is None:
            self._emit(f"echo:E0 Flow: {m.flow_factor:g}%")
        elif word == "M27":
            self._emit("Not SD printing")
        elif word == "M117":
            self.lcd = cmd[4:].strip()
        elif word == "M118":
            self._emit(cmd[4:].strip())
        elif word in _TRACKED:
            m.apply(cmd)
        elif word not in _ACCEPTED:
            self._emit(f'echo:Unknown command: "{cmd}"')
        return True

    def _spend(self, seconds: float, *, busy: bool = False) -> None:
        """Let printer time pass. Tiny moves are batched so a fast simulation does not sleep per line."""
        self._debt += max(0.0, seconds) / self.speed
        if self._debt < 0.002:
            return
        end = time.monotonic() + self._debt
        self._debt = 0.0
        last_busy = time.monotonic()
        while not self._stop.is_set():
            now = time.monotonic()
            if now >= end:
                return
            self._idle()
            if self.halted:
                return
            if busy and now - last_busy >= self.busy_interval:
                self._emit("echo:busy: processing")
                last_busy = now
            time.sleep(min(0.02, end - now))

    def _wait_for_heater(self, heater: str, *, either_way: bool) -> None:
        target = self.motion.hotend_target if heater == "hotend" else self.motion.bed_target
        if target <= 0:
            return
        self._break_wait = False
        last = time.monotonic()
        while not self._stop.is_set() and not self.halted:
            self._idle()
            actual = self.hotend_c if heater == "hotend" else self.bed_c
            if actual >= target - 1.0 and (not either_way or actual <= target + 1.0):
                self._emit(f" {self._temps()} W:0")
                return
            if self._break_wait:        # M108
                self._break_wait = False
                return
            now = time.monotonic()
            if now - last >= self.wait_report_interval:
                self._emit(f" {self._temps()} W:?")
                last = now
            time.sleep(0.005)

    def _temps(self) -> str:
        m = self.motion
        hot_pwm = 127 if m.hotend_target > self.hotend_c + 0.5 else 0
        bed_pwm = 127 if m.bed_target > self.bed_c + 0.5 else 0
        return (f"T:{self.hotend_c:.2f} /{m.hotend_target:.2f} B:{self.bed_c:.2f} /{m.bed_target:.2f} "
                f"@:{hot_pwm} B@:{bed_pwm}")

    def _halt(self, reason: str) -> None:
        if reason:
            self._emit(f"Error:{reason}")
        self._emit("Error:Printer halted. kill() called!")
        self.halted = True
        self._kill = None
        self.autoreport_s = 0.0
        self.motion.hotend_target = self.motion.bed_target = 0.0
        self.motion.fan = 0


class FakeSerial:
    """The simulator's end of the cable: the part of pyserial's Serial the Marlin backend uses.
    Opening it resets the simulated board, as opening a real port resets most boards."""

    def __init__(self, printer: SimulatedMarlin, timeout: float = 0.25):
        self.printer = printer
        self.timeout = timeout
        self.is_open = True
        printer.power_on()

    def readline(self) -> bytes:
        if not self.is_open:
            raise OSError("port closed")
        return self.printer.read(self.timeout)

    def write(self, data: bytes) -> int:
        if not self.is_open:
            raise OSError("port closed")
        self.printer.feed(bytes(data))
        return len(data)

    def close(self) -> None:
        if self.is_open:
            self.is_open = False
            self.printer.power_off()


class SimulatorBackend(MarlinBackend):
    """The Marlin backend wired to a SimulatedMarlin."""
    name = "simulator"

    def __init__(self, config: Config, sim: SimulatedMarlin | None = None):
        bed = config.printer.bed
        self.sim = sim or SimulatedMarlin(speed=config.printer.simulator_speed, bed=(bed.x, bed.y, bed.z))
        super().__init__(config, transport_factory=lambda _port, _baud: FakeSerial(self.sim))

    def _attempts(self, port: str, baud: int | str) -> list[tuple[str, int]]:
        return [("simulator", 115200)]
