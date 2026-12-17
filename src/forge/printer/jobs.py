"""JobManager: one print at a time, from a file of the G-code store.

For printers Forge streams to (Marlin over USB, the simulator) it feeds the file line by line
through the backend and owns pause/resume/cancel:
  pause  = finish the line in progress and the moves (M400), retract 1 mm, lift Z 5 mm (bounded by
           the build height), park at (min X, max Y - 10); temperatures stay on
  resume = reheat if needed, go back over the print, lower Z, prime, restore the E position, the
           absolute/relative modes, feedrate and fan, then continue
  cancel = stop streaming, heaters and fan off, lift Z 10 mm (bounded), home X/Y, motors off (M84)
M600 in the file pauses for a filament change (Attention kind "filament"); M0/M1/M25/M226/M601
pause until someone resumes (kind "needs_input"). OctoPrint/Moonraker print an uploaded copy and
run their own pause/resume/cancel scripts.

JobState `line` counts the file lines consumed so far; `layer` is the 0-based index into the
file's layer table (/gcode/{id}/layers, whose `line_start` is a 0-based file line).
"""
from __future__ import annotations

import asyncio
import bisect
import contextlib
import inspect
import logging
import time
from array import array
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator

from ..config import BedSize, Config
from ..events import EventBus
from ..models.gcode import read_gcode_flavor
from ..store import new_id, read_json, write_json
from .base import PrinterBackend, PrinterError, RemoteJob, Temp
from .gcode import MotionState, clean, code, fmt, params

log = logging.getLogger(__name__)

ACTIVE = frozenset({"starting", "printing", "pausing", "paused", "resuming", "cancelling"})
TERMINAL = frozenset({"done", "cancelled", "failed"})
HOST_ACTIVE = frozenset({"printing", "pausing", "paused", "cancelling"})
FILAMENT_CHANGE = frozenset({"M600"})
PAUSE_REQUESTS = frozenset({"M0", "M1", "M25", "M226", "M601"})
RETRACT_MM = 1.0
LIFT_MM = 5.0
CANCEL_LIFT_MM = 10.0
PARK_Y_MARGIN_MM = 10.0
MIN_EXTRUDE_C = 170.0           # Marlin refuses E moves below this anyway
REHEAT_MARGIN_C = 3.0
PUBLISH_INTERVAL_S = 1.0
REMOTE_POLL_S = 1.0
REMOTE_START_TIMEOUT_S = 90.0
REMOTE_LOST_TIMEOUT_S = 180.0
HISTORY_LIMIT = 200


# ---------------------------------------------------------------------------------- G-code sequences
def park_sequence(saved: MotionState, bed: BedSize, hotend_c: float) -> tuple[list[str], bool]:
    """Lines that park the head for a pause, and whether they retract (only with a hot nozzle)."""
    lines: list[str] = []
    retract = hotend_c >= MIN_EXTRUDE_C
    if retract:
        lines += ["M83", f"G1 E-{fmt(RETRACT_MM)} F2400"]
    if saved.z is not None:
        lift = max(0.0, min(LIFT_MM, bed.z - saved.z))
        if lift > 0:
            lines += ["G91", f"G1 Z{fmt(lift)} F600"]
        if saved.x is not None and saved.y is not None:
            lines += ["G90", f"G1 X0 Y{fmt(bed.y - PARK_Y_MARGIN_MM)} F6000"]
        elif lift > 0:
            lines.append("G90")
    return lines, retract


def resume_sequence(saved: MotionState, temps: dict[str, Temp], retracted: bool) -> list[str]:
    """Lines that undo park_sequence and restore the modal state the print had."""
    lines: list[str] = []
    hotend, bed = saved.hotend_target, saved.bed_target
    if bed > 0:
        lines.append(f"M140 S{fmt(bed)}")
    if hotend > 0:
        lines.append(f"M104 S{fmt(hotend)}")
    if bed > 0 and temps.get("bed", Temp()).actual < bed - REHEAT_MARGIN_C:
        lines.append(f"M190 S{fmt(bed)}")
    if hotend > 0 and temps.get("hotend", Temp()).actual < hotend - REHEAT_MARGIN_C:
        lines.append(f"M109 S{fmt(hotend)}")
    if saved.x is not None and saved.y is not None and saved.z is not None:
        lines += ["G90", f"G1 X{fmt(saved.x)} Y{fmt(saved.y)} F6000", f"G1 Z{fmt(saved.z)} F600"]
    if retracted:
        lines += ["M83", f"G1 E{fmt(RETRACT_MM)} F2400"]
    lines.append(f"G92 E{fmt(saved.e, 5)}")
    lines.append("G90" if saved.absolute else "G91")
    lines.append("M82" if saved.e_absolute else "M83")
    if saved.feedrate:
        lines.append(f"G1 F{fmt(saved.feedrate)}")
    lines.append(f"M106 S{saved.fan}" if saved.fan else "M107")
    return lines


def cancel_sequence(motion: MotionState, bed: BedSize) -> list[str]:
    lines = ["M104 S0", "M140 S0", "M107"]
    lift = CANCEL_LIFT_MM if motion.z is None else max(0.0, min(CANCEL_LIFT_MM, bed.z - motion.z))
    if lift > 0:
        lines += ["G91", f"G1 Z{fmt(lift)} F600", "G90"]
    return lines + ["G28 X Y", "M84"]


# ---------------------------------------------------------------------------------- file helpers
def scan_layers(path: Path) -> list[dict]:
    """Layer table from the file itself (slicer layer markers, else rises of Z), for G-code that
    came without one."""
    markers: list[dict] = []
    rises: list[dict] = []
    top: float | None = None
    with open(path, "rb") as f:
        for index, raw in enumerate(f):
            line = raw.decode("utf-8", "replace").strip()
            if line.startswith((";LAYER_CHANGE", ";LAYER:")):
                markers.append({"z": None, "line_start": index})
                continue
            if line.startswith(";Z:") and markers and markers[-1]["z"] is None:
                with contextlib.suppress(ValueError):
                    markers[-1]["z"] = float(line[3:])
                continue
            cmd = clean(line)
            if code(cmd) in ("G0", "G1"):
                z = params(cmd).get("Z")
                if z is None:
                    continue
                if markers and markers[-1]["z"] is None:
                    markers[-1]["z"] = z
                if top is None or z > top + 1e-6:
                    rises.append({"z": z, "line_start": index})
                    top = z
    layers = markers or rises
    last = 0.0
    for layer in layers:
        if layer["z"] is None:
            layer["z"] = last
        last = layer["z"]
    return layers


def line_offsets(path: Path) -> array:
    """Byte offset at which each line starts (turns a host's file position into a line count)."""
    offsets = array("q")
    pos = 0
    with open(path, "rb") as f:
        for raw in f:
            offsets.append(pos)
            pos += len(raw)
    return offsets


def count_lines(path: Path) -> int:
    count, last = 0, b""
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            count += chunk.count(b"\n")
            last = chunk
    return count + (1 if last and not last.endswith(b"\n") else 0)


async def _read_lines(path: Path, chunk_size: int = 1 << 18) -> AsyncIterator[bytes]:
    f = await asyncio.to_thread(open, path, "rb")
    try:
        tail = b""
        while chunk := await asyncio.to_thread(f.read, chunk_size):
            *lines, tail = (tail + chunk).split(b"\n")
            for line in lines:
                yield line + b"\n"
        if tail:
            yield tail
    finally:
        f.close()


async def _maybe(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


def _plain(value: Any) -> Any:
    return value.model_dump() if hasattr(value, "model_dump") else value


def _float(value: Any) -> float | None:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------------- jobs
@dataclass
class Job:
    id: str
    gcode_id: str
    name: str
    path: str
    state: str = "starting"
    line: int = 0
    line_count: int = 0
    layer: int = 0
    layer_count: int = 0
    z: float = 0.0
    size_bytes: int = 0
    bytes_done: int = 0
    est_seconds: float | None = None
    remaining_hint_s: float | None = None      # M73 R in the file, or the host's estimate
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    paused_reason: str | None = None
    filament_used_mm: float = 0.0
    message: str | None = None                 # why it failed or was cancelled

    @property
    def progress(self) -> float:
        if self.state == "done":
            return 1.0
        if self.size_bytes:
            return min(1.0, self.bytes_done / self.size_bytes)
        return min(1.0, self.line / self.line_count) if self.line_count else 0.0

    def to_dict(self) -> dict[str, Any]:
        """JobState."""
        progress = self.progress
        remaining: float | None = None
        if self.state in ACTIVE:
            if self.remaining_hint_s is not None:
                remaining = self.remaining_hint_s
            elif self.est_seconds:
                remaining = self.est_seconds * (1.0 - progress)
        elif self.state == "done":
            remaining = 0.0
        return {
            "id": self.id, "gcode_id": self.gcode_id, "name": self.name, "state": self.state,
            "progress": round(progress, 4), "line": self.line, "line_count": self.line_count,
            "layer": self.layer, "layer_count": self.layer_count, "z": round(self.z, 3),
            "elapsed_s": round((self.finished_at or time.time()) - self.started_at, 1),
            "remaining_s": round(remaining) if remaining is not None else None,
            "started_at": self.started_at, "finished_at": self.finished_at,
            "paused_reason": self.paused_reason, "filament_used_mm": round(self.filament_used_mm, 1),
            "message": self.message,
        }


class JobManager:
    def __init__(self, config: Config, bus: EventBus, services: Any):
        self.config = config
        self.bus = bus
        self.services = services
        self._job: Job | None = None
        self._task: asyncio.Task | None = None
        self._history_path = config.data / "state" / "jobs.json"
        self._history: list[dict] = self._load_history()
        self._layers: list[dict] = []
        self._layer_starts: list[int] = []
        self._pause_requested = False
        self._pause_attention: str | None = None
        self._remote_question: str | None = None   # an Attention kind to open after the host paused
        self._cancel_requested = False
        self._abort_reason: str | None = None
        self._resume_event: asyncio.Event | None = None
        self._lock: asyncio.Lock | None = None
        self._last_publish = 0.0

    # ------------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        self._lock = asyncio.Lock()

    async def stop(self) -> None:
        task = self._task
        if task is None or task.done():
            return
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        backend = self._backend()
        if backend is not None and backend.host_streaming and backend.connected:
            # nobody streams the rest of the print: do not leave the heaters on
            for line in ("M104 S0", "M140 S0", "M107"):
                try:
                    await asyncio.wait_for(backend.send(line), 2)
                except Exception:  # noqa: BLE001 - best effort on the way out
                    break

    # ------------------------------------------------------------------ queries
    @property
    def active(self) -> bool:
        return self._job is not None and self._job.state in ACTIVE

    @property
    def phase(self) -> str | None:
        """State of the active job, None when nothing is printing."""
        return self._job.state if self.active else None

    def current(self) -> dict[str, Any] | None:
        """JobState of the active (running or paused) job, else None."""
        return self._job.to_dict() if self.active else None

    def history(self, limit: int = 50) -> list[dict[str, Any]]:
        """Jobs, newest first (the active one included)."""
        return [dict(item) for item in reversed(self._history[-limit:])] if limit > 0 else []

    # ------------------------------------------------------------------ control
    async def start_job(self, gcode_id: str) -> dict[str, Any]:
        if self._lock is None:
            self._lock = asyncio.Lock()
        async with self._lock:
            if self.active:
                raise PrinterError("A print is already running", 409)
            printer = self.services.printer
            backend: PrinterBackend = printer.backend
            state = printer.state()
            if not state["connected"]:
                raise PrinterError("The printer is not connected", 409)
            if state["state"] not in ("idle", "heating"):
                raise PrinterError(f"The printer is {state['state']}; a print starts only when it is idle", 409)
            for name, temp in state["temps"].items():
                if not -15 <= temp["actual"] <= 450:
                    raise PrinterError(f"The {name} reads {temp['actual']}°C; check its thermistor", 409)
            path, meta, layers = await self._resolve(gcode_id)
            flavor = (meta.get("settings") or {}).get("gcode_flavor") \
                or await asyncio.to_thread(read_gcode_flavor, path)
            backend.check_gcode_flavor(flavor)
            if backend.host_streaming:
                await backend.send("M27", quiet=True)       # an SD print may have been started on the LCD
                if backend.status.sd_printing:
                    raise PrinterError("The printer is printing from its SD card", 409)
            line_count = int(meta.get("line_count") or 0) or await asyncio.to_thread(count_lines, path)
            job = Job(id=new_id("j"), gcode_id=str(meta.get("id") or gcode_id), name=str(meta.get("name") or path.name),
                      path=str(path), size_bytes=path.stat().st_size, line_count=line_count,
                      layer_count=int(meta.get("layer_count") or len(layers)), est_seconds=_float(meta.get("est_seconds")))
            self._layers = layers
            self._layer_starts = [int(layer.get("line_start") or 0) for layer in layers]
            self._pause_requested = self._cancel_requested = False
            self._pause_attention = self._abort_reason = self._remote_question = None
            self._resume_event = asyncio.Event()
            self._job = job
            self._record(job)
            self._publish(job, force=True)
            self._task = asyncio.create_task(self._run(job, backend), name=f"job-{job.id}")
            log.info("print %s started: %s", job.id, job.name)
            return job.to_dict()

    async def pause(self, reason: str | None = None, *, attention: str | None = None) -> dict[str, Any]:
        """Pause the print. `attention` ("filament"/"needs_input") also asks the user to act."""
        job = self._require_job()
        if job.state in ("pausing", "paused"):
            return job.to_dict()
        if job.state not in ("starting", "printing", "resuming"):
            raise PrinterError(f"The print is {job.state}", 409)
        backend = self._backend()
        if backend.host_streaming:
            self._request_pause(job, reason or "Paused", attention)
            await backend.interrupt_wait()
        else:
            await backend.pause_print()
            job.paused_reason = reason or "Paused"
            job.state = "pausing"
            self._publish(job, force=True)
            if attention:
                await self._ask(job, attention)
        return job.to_dict()

    async def resume(self) -> dict[str, Any]:
        job = self._require_job()
        if job.state in ("starting", "printing", "resuming"):
            return job.to_dict()
        if job.state not in ("paused", "pausing"):
            raise PrinterError(f"The print is {job.state}, not paused", 409)
        backend = self._backend()
        if not backend.status.connected or backend.status.state == "error":
            raise PrinterError("The printer is not ready to resume", 409)
        if not backend.host_streaming:
            await backend.resume_print()
            job.state = "resuming"
        elif job.state == "pausing" and self._pause_requested:
            # the stream has not reached the pause point yet: simply do not pause
            self._pause_requested = False
            self._pause_attention = None
            job.paused_reason = None
            job.state = "printing"
        else:                                   # paused, or parking right now: come back once parked
            job.state = "resuming"
            self._resume_event.set()
        self._publish(job, force=True)
        return job.to_dict()

    async def cancel(self, reason: str | None = None) -> dict[str, Any]:
        job = self._require_job()
        if job.state == "cancelling":
            return job.to_dict()
        backend = self._backend()
        if backend.host_streaming:
            job.message = reason or "Cancelled"
            self._cancel_requested = True
            job.state = "cancelling"
            self._resume_event.set()
            self._publish(job, force=True)
            await backend.interrupt_wait()
        else:
            await backend.cancel_print()
            job.message = reason or "Cancelled"
            job.state = "cancelling"
            self._publish(job, force=True)
        return job.to_dict()

    async def abort(self, reason: str) -> None:
        """End the job at once without sending anything (after an emergency stop)."""
        job, task = self._job, self._task
        if job is None or job.state in TERMINAL:
            return
        self._abort_reason = reason
        if task is not None and not task.done() and task is not asyncio.current_task():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self._finish(job, "cancelled", reason)

    # ------------------------------------------------------------------ running
    async def _run(self, job: Job, backend: PrinterBackend) -> None:
        try:
            if backend.host_streaming:
                await self._stream(job, backend)
            else:
                await self._follow_host(job, backend)
        except asyncio.CancelledError:
            if self._abort_reason is not None:
                self._finish(job, "cancelled", self._abort_reason)
                return
            self._finish(job, "failed", "Forge stopped during the print")
            raise
        except PrinterError as exc:
            self._finish(job, "cancelled" if self._cancel_requested else "failed", exc.message)
        except Exception as exc:  # noqa: BLE001
            log.exception("print %s failed", job.id)
            self._finish(job, "failed", f"Internal error: {exc}")

    async def _stream(self, job: Job, backend: PrinterBackend) -> None:
        motion = backend.motion
        start_extruded = motion.extruded
        if job.state == "starting":
            job.state = "printing"
        self._publish(job, force=True)
        index = -1
        async with contextlib.aclosing(_read_lines(Path(job.path))) as lines:
            async for raw in lines:
                index += 1
                job.line = index + 1
                job.bytes_done += len(raw)
                if self._cancel_requested:
                    break
                if self._pause_requested and not await self._pause_point(job, backend):
                    break
                cmd = clean(raw.decode("utf-8", "replace"))
                if not cmd or cmd.startswith("@"):
                    continue
                word = code(cmd)
                if word in FILAMENT_CHANGE or word in PAUSE_REQUESTS:
                    filament = word in FILAMENT_CHANGE
                    self._request_pause(job, "Filament change" if filament else f"Paused by the G-code ({word})",
                                        "filament" if filament else "needs_input")
                    if not await self._pause_point(job, backend):
                        break
                    continue
                if word == "M73" and params(cmd).get("R") is not None:
                    job.remaining_hint_s = params(cmd)["R"] * 60.0
                await backend.send(cmd)
                job.filament_used_mm = max(0.0, motion.extruded - start_extruded)
                self._locate(job, index, motion)
                self._publish(job)
            else:
                await backend.send("M400")          # done means the last move has finished
                self._finish(job, "done")
                return
        await self._cancel_moves(backend)
        self._finish(job, "cancelled", job.message or "Cancelled")

    def _request_pause(self, job: Job, reason: str, attention: str | None) -> None:
        self._pause_requested = True
        self._pause_attention = attention
        self._resume_event.clear()
        job.paused_reason = reason
        if job.state in ("starting", "printing", "resuming"):
            job.state = "pausing"
        self._publish(job, force=True)

    async def _pause_point(self, job: Job, backend: PrinterBackend) -> bool:
        """Park, wait for resume or cancel, restore. False when the job was cancelled meanwhile."""
        self._pause_requested = False
        attention, self._pause_attention = self._pause_attention, None
        await backend.send("M400")
        await backend.send("M114")              # park and restore from the exact position
        saved = backend.motion.copy()
        hotend = backend.status.temps.get("hotend")
        lines, retracted = park_sequence(saved, self.config.printer.bed, hotend.actual if hotend else 0.0)
        for line in lines:
            await backend.send(line)
        if self._cancel_requested:
            return False
        if not self._resume_event.is_set():     # a resume may have come in while parking
            job.state = "paused"
            self._publish(job, force=True)
            log.info("print %s paused: %s", job.id, job.paused_reason)
            if attention:
                await self._ask(job, attention)
            await self._resume_event.wait()
        if self._cancel_requested:
            return False
        job.state = "resuming"
        self._publish(job, force=True)
        for line in resume_sequence(saved, backend.status.temps, retracted):
            await backend.send(line)
        job.paused_reason = None
        job.state = "pausing" if self._pause_requested else "printing"
        self._publish(job, force=True)
        log.info("print %s resumed", job.id)
        return True

    async def _cancel_moves(self, backend: PrinterBackend) -> None:
        for line in cancel_sequence(backend.motion, self.config.printer.bed):
            try:
                await backend.send(line)
            except PrinterError as exc:
                log.warning("cancel sequence stopped at %s: %s", line, exc.message)
                return

    async def _follow_host(self, job: Job, backend: PrinterBackend) -> None:
        """Upload the file to the print host, start it, and mirror its progress until it ends."""
        await backend.start_print(Path(job.path), job.name)
        offsets = await asyncio.to_thread(line_offsets, Path(job.path))
        if job.state == "starting":
            job.state = "printing"
        self._publish(job, force=True)
        began = time.monotonic()
        seen = False
        lost_since: float | None = None
        while True:
            await asyncio.sleep(REMOTE_POLL_S)
            status = backend.status
            if not status.connected:
                lost_since = lost_since or time.monotonic()
                if time.monotonic() - lost_since > REMOTE_LOST_TIMEOUT_S:
                    raise PrinterError(f"Lost contact with {backend.name} during the print", 502)
                continue
            lost_since = None
            remote = status.remote_job
            if remote is not None and remote.state in HOST_ACTIVE:
                seen = True
            if not seen:
                if time.monotonic() - began > REMOTE_START_TIMEOUT_S:
                    raise PrinterError(f"{backend.name} did not start the print", 502)
                continue
            if remote is None:
                continue
            self._mirror(job, remote, offsets)
            question, self._remote_question = self._remote_question, None
            if question:
                await self._ask(job, question)
            if remote.state in TERMINAL:
                self._finish(job, remote.state, remote.message or None)
                return
            self._publish(job)

    def _mirror(self, job: Job, remote: RemoteJob, offsets: array) -> None:
        if remote.file_position is not None:
            job.bytes_done = int(remote.file_position)
            job.line = bisect.bisect_right(offsets, job.bytes_done)
        elif remote.progress is not None:
            job.bytes_done = int(remote.progress * job.size_bytes)
        if remote.filament_used_mm is not None:
            job.filament_used_mm = remote.filament_used_mm
        if remote.remaining_s is not None:
            job.remaining_hint_s = remote.remaining_s
        if remote.layer is not None:
            job.layer = remote.layer
        elif self._layer_starts and job.line:
            job.layer = max(0, bisect.bisect_right(self._layer_starts, job.line - 1) - 1)
        if 0 <= job.layer < len(self._layers):
            job.z = float(self._layers[job.layer].get("z") or job.z)
        if remote.state in HOST_ACTIVE:
            state = remote.state
            if (job.state == "resuming" and state == "paused") or job.state == "cancelling" \
                    or (job.state == "pausing" and state == "printing"):
                state = job.state               # the host has not caught up with our request yet
            if state == "paused" and not job.paused_reason:
                if remote.filament_runout:
                    job.paused_reason = "Out of filament"
                    self._remote_question = "filament"
                else:
                    job.paused_reason = "Paused on the printer"
            if state != job.state:
                job.state = state
                if state == "printing":
                    job.paused_reason = None
                self._publish(job, force=True)

    def _locate(self, job: Job, index: int, motion: MotionState) -> None:
        if self._layer_starts:
            i = bisect.bisect_right(self._layer_starts, index) - 1
            if i >= 0:
                job.layer = i
                z = self._layers[i].get("z")
                job.z = float(z) if z is not None else (motion.z if motion.z is not None else job.z)
                return
        if motion.z is not None:
            job.z = motion.z

    async def _ask(self, job: Job, kind: str) -> None:
        layer = f"layer {job.layer + 1}" if job.layer_count else "this point"
        if kind == "filament":
            title = "Filament change"
            why = "ran out of filament" if job.paused_reason == "Out of filament" else "is paused for a filament change"
            message = f"{job.name} {why} at {layer}. Load the new filament, then resume."
        else:
            title = "Print paused"
            message = f"{job.name} paused itself at {layer} (its G-code asks for a pause). Resume when ready."
        board = getattr(self.services, "attention", None)
        opener = getattr(board, "open", None)
        if not callable(opener):
            self.bus.publish("notice", {"level": "warn", "text": message})
            return
        try:
            await _maybe(opener(kind=kind, title=title, message=message, job_id=job.id,
                                options=[{"action": "resume", "label": "Resume"},
                                         {"action": "cancel", "label": "Cancel print"}]))
        except Exception:  # noqa: BLE001 - the pause stands even if the question cannot be shown
            log.exception("could not open the %s attention", kind)

    # ------------------------------------------------------------------ helpers
    def _backend(self) -> PrinterBackend | None:
        printer = getattr(self.services, "printer", None)
        return printer.backend if printer is not None else None

    def _require_job(self) -> Job:
        if not self.active:
            raise PrinterError("No print is running", 409)
        return self._job

    async def _resolve(self, gcode_id: str) -> tuple[Path, dict, list[dict]]:
        store = getattr(self.services, "gcode", None)
        if store is None:                       # no G-code store (tests, minimal setups): a file path
            path = Path(gcode_id)
            if not path.is_absolute() or not path.is_file():
                raise PrinterError(f"Unknown G-code {gcode_id!r}", 404)
            meta: dict = {"id": gcode_id, "name": path.name}
            layers: list[dict] = []
        else:
            try:
                meta = _plain(await _maybe(store.get(gcode_id)))
                path = Path(await _maybe(store.path(gcode_id)))
            except (LookupError, FileNotFoundError, ValueError) as exc:
                raise PrinterError(f"Unknown G-code {gcode_id!r}", 404) from exc
            if not meta or not path.is_file():
                raise PrinterError(f"Unknown G-code {gcode_id!r}", 404)
            try:
                layers = [_plain(layer) for layer in (await _maybe(store.layers(gcode_id)) or [])]
            except Exception:  # noqa: BLE001 - fall back to reading the file
                log.warning("no layer table for %s", gcode_id, exc_info=True)
                layers = []
        if not layers:
            layers = await asyncio.to_thread(scan_layers, path)
        return path, dict(meta), layers

    def _finish(self, job: Job, state: str, message: str | None = None) -> None:
        if job.state in TERMINAL:
            return
        job.state = state
        job.finished_at = time.time()
        job.paused_reason = None
        if message:
            job.message = message
        if state == "done":
            job.bytes_done = job.size_bytes
            job.line = max(job.line, job.line_count)
        self._record(job)
        snapshot = job.to_dict()
        self.bus.publish("job.update", snapshot)
        self.bus.publish("job.finished", snapshot)
        self._notify_printer()
        log.info("print %s %s%s", job.id, state, f": {message}" if message else "")

    def _publish(self, job: Job, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._last_publish < PUBLISH_INTERVAL_S:
            return
        self._last_publish = now
        self.bus.publish("job.update", job.to_dict())
        self._notify_printer()

    def _notify_printer(self) -> None:
        printer = getattr(self.services, "printer", None)
        if printer is not None:
            printer.notify()

    def _load_history(self) -> list[dict]:
        data = read_json(self._history_path, [])
        items = [item for item in data if isinstance(item, dict)] if isinstance(data, list) else []
        interrupted = False
        for item in items:
            if item.get("state") in ACTIVE:     # Forge stopped while it ran
                item.update(state="failed", finished_at=item.get("finished_at") or time.time(),
                            message=item.get("message") or "Interrupted: Forge stopped during the print")
                interrupted = True
        if interrupted:
            write_json(self._history_path, items)
        return items

    def _record(self, job: Job) -> None:
        snapshot = job.to_dict()
        for i in range(len(self._history) - 1, -1, -1):
            if self._history[i].get("id") == job.id:
                self._history[i] = snapshot
                break
        else:
            self._history.append(snapshot)
        del self._history[:-HISTORY_LIMIT]
        try:
            write_json(self._history_path, self._history)
        except OSError:
            log.exception("could not save the job history")


def create(config: Config, bus: EventBus, services: Any) -> JobManager:
    return JobManager(config, bus, services)
