"""PrinterManager: owns the configured backend, turns its status into PrinterState, publishes
`printer.state` (up to 10 Hz during printing, otherwise 2 Hz, and at once when `state` changes) and applies the safety
rules for manual control: nothing goes to a disconnected or stopped printer, only live adjustments
while a print runs, and an emergency stop always goes through.
"""
from __future__ import annotations

import asyncio
import inspect
import logging
import time
from typing import Any, Coroutine

from ..config import Config
from ..events import EventBus
from .base import PrinterBackend, PrinterError
from .gcode import clean, code, fmt

log = logging.getLogger(__name__)

# what may be sent while a print runs: temperatures, fan, speed and flow factors, babystepping
LIVE_TUNE = frozenset({"M104", "M140", "M106", "M107", "M220", "M221", "M290"})
RUNNING = frozenset({"starting", "printing", "pausing", "resuming", "cancelling"})
HOST_PRINTING = frozenset({"printing", "pausing", "paused", "cancelling"})
MAX_HOTEND_C = 300.0
MAX_BED_C = 130.0
PUBLISH_INTERVAL_S = 0.5
PRINT_INTERVAL_S = 0.1
RECONNECT_INTERVAL_S = 30.0
LOG_LINES_PER_S = 20


def make_backend(config: Config) -> PrinterBackend:
    kind = config.printer.backend
    if kind == "marlin":
        from .marlin import MarlinBackend
        return MarlinBackend(config)
    if kind == "simulator":
        from .simulator import SimulatorBackend
        return SimulatorBackend(config)
    if kind == "octoprint":
        from .octoprint import OctoPrintBackend
        return OctoPrintBackend(config)
    if kind == "moonraker":
        from .moonraker import MoonrakerBackend
        return MoonrakerBackend(config)
    raise ValueError(f"unknown printer backend {kind!r}")


def _check(name: str, value: float, low: float, high: float) -> float:
    value = float(value)
    if not low <= value <= high:
        raise PrinterError(f"{name} must be between {fmt(low)} and {fmt(high)}", 400)
    return value


class PrinterManager:
    def __init__(self, config: Config, bus: EventBus, services: Any, backend: PrinterBackend | None = None):
        self.config = config
        self.bus = bus
        self.services = services
        self.backend = backend or make_backend(config)
        self.backend.on_change = self._changed
        self.backend.on_log = self._log
        self.backend.on_error = self._on_error
        self.backend.on_action = self._on_action
        self._dirty = False
        self._published_state: str | None = None
        self._auto_connect = True
        self._retrying = False
        self._terminals = 0
        self._log_window = 0.0
        self._log_count = 0
        self._log_dropped = 0
        self._tasks: list[asyncio.Task] = []
        self._background: set[asyncio.Task] = set()

    # ------------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        self._tasks = [asyncio.create_task(self._publisher(), name="printer-publisher"),
                       asyncio.create_task(self._keep_connected(), name="printer-connect")]

    async def stop(self) -> None:
        self._auto_connect = False
        tasks = self._tasks + list(self._background)
        self._tasks = []
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        try:
            await self.backend.disconnect()
        except Exception:  # noqa: BLE001 - shutting down anyway
            log.exception("printer disconnect failed")

    # ------------------------------------------------------------------ state
    def state(self) -> dict[str, Any]:
        """PrinterState."""
        st = self.backend.status
        jobs = getattr(self.services, "jobs", None)
        bed = self.config.printer.bed
        return {
            "connected": st.connected,
            "backend": self.backend.name,
            "state": self._derive(),
            "message": st.message,
            "temps": {name: t.to_dict() for name, t in st.temps.items()},
            "position": st.position,
            "fan_percent": round(st.fan_percent, 1),
            "speed_percent": round(st.speed_percent, 1),
            "flow_percent": round(st.flow_percent, 1),
            "bed": {"x": bed.x, "y": bed.y, "z": bed.z},
            "job": jobs.current() if jobs is not None else None,
            "name": self.config.printer.name,
            "firmware": st.firmware,
        }

    @property
    def connected(self) -> bool:
        return self.backend.status.connected

    def notify(self) -> None:
        """Something PrinterState depends on changed (the JobManager calls this)."""
        self._changed()

    def _job_phase(self) -> str | None:
        jobs = getattr(self.services, "jobs", None)
        return jobs.phase if jobs is not None else None

    def _derive(self) -> str:
        st = self.backend.status
        if st.state == "connecting":
            return "connecting"
        if not st.connected:
            return "offline"
        if st.state == "error":
            return "error"
        phase = self._job_phase()
        if phase in ("pausing", "paused", "cancelling"):
            return phase
        if phase is not None:
            return "heating" if st.heating else "printing"
        if st.sd_printing:
            return "printing"
        if st.state in HOST_PRINTING:
            return st.state
        if st.heating or any(t.target > 0 and t.actual < t.target - 3 for t in st.temps.values()):
            return "heating"
        return "idle"

    def _changed(self) -> None:
        self._dirty = True
        if self._derive() != self._published_state:
            self._publish()

    def _publish(self) -> None:
        snapshot = self.state()
        self._published_state = snapshot["state"]
        self._dirty = False
        self.bus.publish("printer.state", snapshot)

    async def _publisher(self) -> None:
        while True:
            await asyncio.sleep(PRINT_INTERVAL_S if self._published_state == "printing" else PUBLISH_INTERVAL_S)
            if self._dirty:
                self._publish()

    async def _keep_connected(self) -> None:
        """Connect at startup and again after the connection is lost (not after a user disconnect)."""
        while True:
            st = self.backend.status
            jobs = getattr(self.services, "jobs", None)
            idle = (jobs.current() if jobs is not None else None) is None
            if (self._auto_connect and st.connected and st.state == "error" and idle
                    and getattr(self.backend, "comms_lost", False)):
                # The link went silent (a USB hiccup, the printer power-cycled): reconnect rather than stay
                # in error and refuse every print. A firmware halt (thermal, kill) is left for the user.
                log.warning("the printer stopped responding; reconnecting")
                try:
                    await self.backend.disconnect()
                except Exception:  # noqa: BLE001
                    log.exception("disconnect before reconnecting failed")
                st = self.backend.status
            if self._auto_connect and not st.connected and st.state != "connecting":
                try:
                    await self.backend.connect()
                    self._retrying = False
                except PrinterError as exc:
                    log.log(logging.DEBUG if self._retrying else logging.INFO, "printer not connected: %s", exc)
                    self._retrying = True
                except Exception:  # noqa: BLE001 - keep trying later
                    log.exception("printer connect failed")
            await asyncio.sleep(RECONNECT_INTERVAL_S)

    # ------------------------------------------------------------------ backend callbacks
    def _log(self, direction: str, line: str) -> None:
        if self._terminals <= 0:
            return
        now = time.monotonic()
        if now - self._log_window >= 1.0:
            if self._log_dropped:
                self.bus.publish("printer.log", {"dir": "rx", "line": f"[{self._log_dropped} lines not shown]"})
            self._log_window, self._log_count, self._log_dropped = now, 0, 0
        if self._log_count >= LOG_LINES_PER_S:
            self._log_dropped += 1
            return
        self._log_count += 1
        self.bus.publish("printer.log", {"dir": direction, "line": line})

    def set_terminal(self, on: bool) -> None:
        """A client opened (on=True) or closed a terminal: `printer.log` is published while any is open."""
        self._terminals = max(0, self._terminals + (1 if on else -1))

    def _on_error(self, message: str, fatal: bool) -> None:
        jobs = getattr(self.services, "jobs", None)
        job = jobs.current() if jobs is not None else None
        serious = fatal and (job is not None or self.backend.status.state == "error")
        self.bus.publish("notice", {"level": "error" if serious else "warn", "text": message})
        if serious:
            board = getattr(self.services, "attention", None)
            opener = getattr(board, "open", None)
            if callable(opener):
                self._call(opener, kind="print_failure" if job else "needs_input", title="Printer error",
                           message=message, job_id=job["id"] if job else None,
                           options=[{"action": "custom", "label": "OK"}])
        self._changed()

    def _on_action(self, action: str) -> None:
        """The printer (its LCD, a runout sensor) asked the host to pause/resume/cancel the print."""
        jobs = getattr(self.services, "jobs", None)
        if jobs is None or not jobs.active:
            return
        if action == "pause":
            self._call(jobs.pause, reason="Paused on the printer")
        elif action == "filament":
            self._call(jobs.pause, reason="Out of filament", attention="filament")
        elif action == "resume":
            self._call(jobs.resume)
        elif action == "cancel":
            self._call(jobs.cancel, reason="Cancelled on the printer")

    def _call(self, fn: Any, *args: Any, **kwargs: Any) -> None:
        """Call fn from a sync callback; a coroutine runs as a task whose failure is logged."""
        try:
            result = fn(*args, **kwargs)
        except Exception:  # noqa: BLE001
            log.exception("printer callback %s failed", getattr(fn, "__name__", fn))
            return
        if inspect.isawaitable(result):
            self._spawn(result)

    def _spawn(self, coro: Coroutine) -> None:
        task = asyncio.ensure_future(coro)
        self._background.add(task)
        task.add_done_callback(self._task_done)

    def _task_done(self, task: asyncio.Task) -> None:
        self._background.discard(task)
        if not task.cancelled() and task.exception() is not None:
            exc = task.exception()
            if isinstance(exc, PrinterError):
                log.warning("printer action refused: %s", exc.message)
            else:
                log.error("printer action failed", exc_info=exc)

    # ------------------------------------------------------------------ control
    def _jobs_active(self) -> bool:
        jobs = getattr(self.services, "jobs", None)
        return bool(jobs is not None and jobs.active)

    def _printing(self) -> bool:
        st = self.backend.status
        phase = self._job_phase()
        return phase in RUNNING or (phase is None and (st.sd_printing or st.state in HOST_PRINTING))

    def _require_ready(self) -> None:
        st = self.backend.status
        if not st.connected:
            raise PrinterError("The printer is not connected", 409)
        if st.state == "error":
            raise PrinterError(f"The printer is stopped: {st.message}", 409)

    def _require_manual(self, *, allow_paused: bool) -> None:
        self._require_ready()
        if self._printing() or (self._job_phase() == "paused" and not allow_paused):
            raise PrinterError(f"The printer is {self._derive()}: manual moves wait until the print is over", 409)

    async def connect(self, port: str | None = None, baud: int | str | None = None) -> dict[str, Any]:
        if self._jobs_active():
            raise PrinterError("A print is running; cancel it before reconnecting", 409)
        self._auto_connect = True
        await self.backend.connect(port, baud)
        self._changed()
        return self.state()

    async def disconnect(self) -> dict[str, Any]:
        if self._jobs_active():
            raise PrinterError("A print is running; cancel it before disconnecting", 409)
        self._auto_connect = False
        await self.backend.disconnect()
        self._changed()
        return self.state()

    async def send_gcode(self, lines: list[str]) -> list[dict[str, Any]]:
        commands = [c for c in (clean(str(line)) for line in lines) if c]
        if any(code(c) == "M112" for c in commands):
            await self.emergency_stop()
            return [{"line": "M112", "response": []}]
        st = self.backend.status
        if not st.connected:
            raise PrinterError("The printer is not connected", 409)
        if st.state == "error" and any(code(c) != "M999" for c in commands):
            raise PrinterError(f"The printer is stopped: {st.message}", 409)
        if self._printing():
            refused = [c for c in commands if code(c) not in LIVE_TUNE]
            if refused:
                raise PrinterError(f"A print is running: only {', '.join(sorted(LIVE_TUNE))} may be sent now "
                                   f"(refused {refused[0]!r})", 409)
        return [{"line": c, "response": await self.backend.send(c)} for c in commands]

    async def home(self, axes: str = "XYZ") -> None:
        self._require_manual(allow_paused=False)
        letters = [a for a in "XYZ" if a in (axes or "").upper()]
        if not letters:
            raise PrinterError("axes must name X, Y and/or Z", 400)
        await self.backend.send("G28" if len(letters) == 3 else "G28 " + " ".join(letters))

    async def jog(self, x: float | None = None, y: float | None = None, z: float | None = None,
                  feed: float | None = None) -> None:
        """Relative move; allowed while idle or paused. The motion mode is restored afterwards."""
        self._require_manual(allow_paused=True)
        bed = self.config.printer.bed
        moves = {axis: _check(f"{axis} jog", value, -limit, limit)
                 for axis, value, limit in (("X", x, bed.x), ("Y", y, bed.y), ("Z", z, bed.z)) if value}
        if not moves:
            return
        feed = _check("feed", feed, 1, 20000) if feed else (600.0 if set(moves) == {"Z"} else 3000.0)
        motion = self.backend.motion
        lines = ["G91", "G1 " + " ".join(f"{a}{fmt(v)}" for a, v in moves.items()) + f" F{fmt(feed)}"]
        if motion is None or motion.absolute:
            lines.append("G90")
        if motion is not None:
            lines.append("M82" if motion.e_absolute else "M83")    # G90/G91 also switch E on Marlin
        for line in lines:
            await self.backend.send(line)

    async def set_temperature(self, hotend: float | None = None, bed: float | None = None) -> None:
        self._require_ready()
        if hotend is not None:
            await self.backend.send(f"M104 S{fmt(_check('hotend', hotend, 0, MAX_HOTEND_C))}")
        if bed is not None:
            await self.backend.send(f"M140 S{fmt(_check('bed', bed, 0, MAX_BED_C))}")

    async def set_fan(self, percent: float) -> None:
        self._require_ready()
        percent = _check("fan percent", percent, 0, 100)
        await self.backend.send(f"M106 S{round(percent * 2.55)}" if percent > 0 else "M107")

    async def set_speed(self, percent: float) -> None:
        self._require_ready()
        await self.backend.send(f"M220 S{fmt(_check('speed percent', percent, 10, 500), 0)}")

    async def set_flow(self, percent: float) -> None:
        self._require_ready()
        await self.backend.send(f"M221 S{fmt(_check('flow percent', percent, 25, 300), 0)}")

    async def babystep(self, z_mm: float) -> None:
        self._require_ready()
        await self.backend.send(self.backend.babystep_command(_check("babystep", z_mm, -1, 1)))

    async def emergency_stop(self) -> None:
        await self.backend.emergency_stop()
        jobs = getattr(self.services, "jobs", None)
        if jobs is not None and jobs.active:
            await jobs.abort("Emergency stop")
        self.bus.publish("notice", {"level": "error",
                                    "text": "Emergency stop: the printer halted. Reset it, then reconnect."})
        self._changed()


def create(config: Config, bus: EventBus, services: Any) -> PrinterManager:
    return PrinterManager(config, bus, services)
