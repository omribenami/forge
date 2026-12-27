"""The AI print watchdog.

While a job prints (from layer `first_check_after_layers` on), it looks through the active camera
every `interval_s` (and on demand) and lets the judge compare the frame with the EXPECTED shape.
Policy for a "failure" verdict (the camera judge misreads often enough that it never stops a print itself):
- one picture never raises an alert: the model is as confident when it is wrong as when it is right, and
  the toolhead hides the part in most frames. A suspicion brings the next look forward to RECHECK_S;
- a problem the camera can see on the plate (spaghetti, pieces broken off, a blob, a layer shift) needs
  SEEN_LOOKS checks in a row (from SEEN_SUSPECT_CONFIDENCE, warnings included);
- anything else, above all a part that seems to be missing, needs ABSENT_LOOKS failures in a row, each with
  confidence >= pause_threshold (or the judge's cap for such claims). The bed and the toolhead have moved by then;
- a look that cannot tell ("unknown": the part is hidden) ends a streak of "missing", which needs plain views,
  but only skips a turn for a problem that was seen; any other look ends both;
- then it opens a print_failure attention request with the photo and the reason and lets the user decide:
  stop (pause), cancel, or false alarm. The print keeps going meanwhile;
- an issue kind the user called a false alarm (or ignored) is not raised again for 10 minutes; the kinds
  that mean "the part is missing" count as one.
"warning" verdicts become `notice` events. The watchdog never pauses or cancels a job by itself.
Each alert, with its pictures, and the user's decision go into the dataset (vision/dataset.py).

It also grabs a timelapse frame per layer change, assembles the video when the job ends, and
opens a "done" attention request with a photo of the finished (or failed) print.
Settings persist in data/state/vision.json, checks in data/state/vision_checks.jsonl.
"""
from __future__ import annotations

import asyncio
import collections
import contextlib
import json
import logging
import os
import time
from typing import Any, Callable

from pydantic import BaseModel, Field, ValidationError, model_validator

from ..ai import AI
from ..config import Config
from ..events import EventBus
from ..store import new_id, read_json, write_json
from .cameras import Camera, CameraRegistry, SnapshotStore
from .context import current_job, gcode_layers, gcode_meta, toolpath_path
from .dataset import Dataset
from .judge import ABSENCE, ABSENCE_CAP, ISSUE_KINDS, KIND_LABELS, FrameStats, FrameTracker, Judge, frame_stats, result
from .render import ExpectedRenderer
from .timelapse import Timelapse

log = logging.getLogger(__name__)

CAMERA_TIMEOUT_S = 20.0
NOTICE_REPEAT_S = 900.0
SNAPSHOT_KEEP_DAYS = 30
HISTORY_KEEP = 300
HISTORY_MAX_BYTES = 5 * 1024 * 1024
SEEN_KINDS = frozenset({"spaghetti", "broken_off", "blob", "layer_shift"})
SEEN_SUSPECT_CONFIDENCE = 0.4
SEEN_LOOKS = 2
ABSENT_LOOKS = 3
RECHECK_S = 20.0


class VisionSettings(BaseModel):
    enabled: bool = True
    camera_id: str = ""
    interval_s: float = Field(60.0, ge=10, le=3600)
    pause_threshold: float = Field(0.95, ge=0, le=1)
    warn_threshold: float = Field(0.5, ge=0, le=1)
    first_check_after_layers: int = Field(2, ge=0, le=100000)
    timelapse: bool = True
    simulate_failure: bool = False       # simulator camera draws spaghetti (demos); not persisted

    @model_validator(mode="after")
    def _thresholds(self) -> VisionSettings:
        if self.warn_threshold > self.pause_threshold:
            raise ValueError("warn_threshold must not be above pause_threshold")
        return self


_PERSISTED = ("enabled", "camera_id", "interval_s", "pause_threshold", "warn_threshold",
              "first_check_after_layers", "timelapse")


def _labels(kinds: Any) -> str:
    return ", ".join(KIND_LABELS.get(k, k) for k in sorted(kinds)) or "problem"


def _duration(seconds: Any) -> str:
    m = int(round(float(seconds or 0) / 60))
    return f"{m // 60} h {m % 60} min" if m >= 60 else f"{m} min"


class Watchdog:
    def __init__(self, config: Config, bus: EventBus, services: Any, *, cameras: CameraRegistry | None = None,
                 judge: Judge | None = None):
        self.config = config
        self.bus = bus
        self.services = services
        self.cameras = cameras or CameraRegistry(config, services)
        self.snapshots = SnapshotStore(config.data / "snapshots")
        self.timelapse = Timelapse(config.data)
        self.renderer = ExpectedRenderer()
        self.judge = judge or Judge(self._ai)
        self.dataset = Dataset(config.data / "dataset" / "vision", model=str(getattr(config.ai, "vision_model", "") or ""))
        state = config.data / "state"
        self._settings_path = state / "vision.json"
        self._history_path = state / "vision_checks.jsonl"
        self.settings = self._load_settings()
        self._history: collections.deque[dict] = collections.deque(maxlen=HISTORY_KEEP)
        self._load_history()
        self._last: dict | None = self._history[-1] if self._history else None
        self._suppressed: dict[str, float] = {}
        self._notices: dict[str, float] = {}
        self._check_lock = asyncio.Lock()
        self._checking = False
        self._wake = asyncio.Event()
        self._tasks: set[asyncio.Task] = set()
        self._loop_task: asyncio.Task | None = None
        self._unlisten: Callable[[], None] | None = None
        self._fallback_ai: AI | None = None
        self._begin_job(None)

    # ---- lifecycle ----------------------------------------------------------------------------
    async def start(self) -> None:
        self._unlisten = self.bus.listen(self._on_event)
        self._loop_task = asyncio.create_task(self._run(), name="vision-watchdog")
        self._spawn(asyncio.to_thread(self.snapshots.prune, SNAPSHOT_KEEP_DAYS))

    async def stop(self) -> None:
        if self._unlisten:
            self._unlisten()
            self._unlisten = None
        if self._loop_task:
            self._loop_task.cancel()
            with contextlib.suppress(BaseException):
                await self._loop_task
            self._loop_task = None
        if self._tasks:   # let a running timelapse encode finish briefly, then stop it
            await asyncio.wait(list(self._tasks), timeout=10.0)
            for task in list(self._tasks):
                task.cancel()
        await self.cameras.close()

    # ---- public API ---------------------------------------------------------------------------
    def active_camera(self) -> Camera | None:
        return self.cameras.default(self.settings.camera_id)

    def status(self) -> dict:
        """VisionStatus."""
        s = self.settings
        cam = self.active_camera()
        now = time.time()
        ai = self._ai()
        return {"enabled": s.enabled, "camera_id": cam.id if cam else (s.camera_id or None),
                "interval_s": s.interval_s, "pause_threshold": s.pause_threshold, "warn_threshold": s.warn_threshold,
                "last": self._last,
                "first_check_after_layers": s.first_check_after_layers, "timelapse": s.timelapse,
                "simulate_failure": s.simulate_failure, "camera_view": cam.view if cam else "",
                "ai_available": bool(ai is not None and getattr(ai, "available", False)),
                "checking": self._checking,
                "suppressed": {k: round(t) for k, t in self._suppressed.items() if t > now}}

    def update_settings(self, patch: dict) -> dict:
        """Apply a partial settings update; raises ValueError when invalid. Returns VisionStatus."""
        unknown = set(patch) - set(VisionSettings.model_fields)
        if unknown:
            raise ValueError(f"unknown settings: {', '.join(sorted(unknown))}")
        cam_id = patch.get("camera_id")
        if cam_id and self.cameras.get(cam_id) is None:
            raise ValueError(f"no camera {cam_id!r}")
        try:
            new = VisionSettings.model_validate(self.settings.model_dump() | patch)
        except ValidationError as exc:
            raise ValueError("; ".join(e["msg"] for e in exc.errors())) from None
        old, self.settings = self.settings, new
        self.cameras.simulate_failure = new.simulate_failure
        try:
            write_json(self._settings_path, {k: getattr(new, k) for k in _PERSISTED})
        except OSError:
            log.exception("could not save vision settings")
        if new.interval_s != old.interval_s and self._next_due is not None:
            self._next_due = min(self._next_due, time.monotonic() + new.interval_s)
        self._wake.set()
        return self.status()

    def suppress(self, kinds: Any, seconds: float = 600.0) -> None:
        """Do not act on these issue kinds for a while (the user answered "ignore")."""
        until = time.time() + seconds
        kinds = set(kinds)
        if kinds & ABSENCE:
            kinds |= ABSENCE
        for kind in kinds:
            if kind in ISSUE_KINDS:
                self._suppressed[kind] = max(self._suppressed.get(kind, 0.0), until)

    def checks(self, job_id: str | None = None, limit: int = 100) -> list[dict]:
        """Recent VisionChecks, oldest first; with job_id, that job's checks from the history file."""
        limit = max(1, min(int(limit), 1000))
        if job_id is None:
            return list(self._history)[-limit:]
        out: list[dict] = []
        for path in (self._history_path.with_name(self._history_path.name + ".1"), self._history_path):
            try:
                with open(path) as f:
                    for line in f:
                        if job_id in line:
                            with contextlib.suppress(ValueError):
                                rec = json.loads(line)
                                if rec.get("job_id") == job_id:
                                    out.append(rec)
            except OSError:
                continue
        return out[-limit:]

    async def check_now(self, *, act: bool = True, reason: str = "manual") -> dict:
        """Look now; with act=True the pause policy applies when a job is printing."""
        async with self._check_lock:
            self._checking = True
            try:
                return await self._check(act=act, reason=reason)
            finally:
                self._checking = False

    async def recheck(self, attention: dict) -> dict:
        """The "retry_check" answer: look again. A paused job stays paused; the result comes back
        as a new attention request so a human decides whether to resume."""
        job = await current_job(self.services)
        ours = job is not None and attention.get("job_id") in (None, job.get("id"))
        printing = ours and job.get("state") == "printing"
        check = await self.check_now(act=printing, reason="retry_check")
        board = getattr(self.services, "attention", None)
        if printing or not ours or job.get("state") not in ("paused", "pausing") or board is None:
            return check
        s = self.settings
        kinds = sorted({i["kind"] for i in check["issues"]}) or ["other"]
        if check["verdict"] == "failure" and check["confidence"] >= s.warn_threshold:
            board.open(kind="print_failure", title=f"Still looks wrong: {_labels(kinds)}",
                       message=f"{check['summary']} (confidence {check['confidence']:.0%}). The print stays paused.",
                       job_id=job["id"], snapshot_url=check["snapshot_url"],
                       meta={"issue_kinds": kinds, "check_id": check["id"]})
        else:
            looks = "inconclusive" if check["verdict"] == "unknown" else "the print looks OK"
            board.open(kind="needs_input", title=f"Re-check: {looks}",
                       message=f"{check['summary']} The print is still paused: resume it or cancel it.",
                       job_id=job["id"], snapshot_url=check["snapshot_url"],
                       options=["resume", "cancel", "retry_check"], meta={"check_id": check["id"]})
        return check

    # ---- the check ----------------------------------------------------------------------------
    async def _check(self, *, act: bool, reason: str) -> dict:
        s = self.settings
        job = await current_job(self.services)
        if job is not None:
            self._observe(job)
        cam = self.active_camera()
        check = {"id": new_id("v"), "at": time.time(), "job_id": job.get("id") if job else None,
                 "camera_id": cam.id if cam else (s.camera_id or None), "snapshot_url": None,
                 **result("unknown"), "action_taken": "none",
                 "layer": job.get("layer") if job else None, "reason": reason}
        if cam is None:
            check["summary"] = "No camera is configured."
            return self._finish(check)
        try:
            frame = await asyncio.wait_for(cam.snapshot(max_age=1.0), CAMERA_TIMEOUT_S)
        except Exception as exc:  # noqa: BLE001
            text = f"Camera {cam.name} is unreachable ({exc if str(exc) else type(exc).__name__})."
            check.update(issues=[{"kind": "other", "text": text}], summary=text)
            self._notice_once(f"camera:{cam.id}", "warn", f"Vision: {text}")
            self._schedule(s.interval_s)
            return self._finish(check)
        try:
            check["snapshot_url"] = SnapshotStore.url(await asyncio.to_thread(self.snapshots.save, frame, cam.id))
        except OSError:
            log.exception("could not store the vision snapshot")
        try:
            stats: FrameStats | None = await asyncio.to_thread(frame_stats, frame)
        except Exception:  # noqa: BLE001
            stats = None
        track = self._tracker.update(stats, layer=check["layer"], now=time.time()) if stats else {}
        context, expected = await self._context(job, cam)
        verdict = await self.judge.assess(frame, context=context, previous=self._prev_frame, expected=expected,
                                          stats=stats, track=track)
        check.update({k: verdict[k] for k in ("verdict", "confidence", "issues", "summary", "source", "observations", "part_area")})
        if track.get("frozen"):
            self._notice_once(f"frozen:{cam.id}", "warn", "Vision: the camera picture stopped changing; the feed may be frozen.")
        printing = job is not None and job.get("state") == "printing"
        if act and printing:
            check["action_taken"] = await self._apply_policy(check, frame, job, expected, context)
        else:
            self._schedule(s.interval_s)
        self._prev_frame = frame
        self._prev_check = check
        return self._finish(check)

    async def _context(self, job: dict | None, cam: Camera) -> tuple[dict, bytes | None]:
        bed = self.config.printer.bed
        ctx: dict[str, Any] = {"printer": self.config.printer.name, "camera_name": cam.name, "view": cam.view,
                               "bed_mm": [bed.x, bed.y, bed.z], "plate_crop": getattr(cam.cfg, "plate_crop", None)}
        prev = self._prev_check
        if prev is not None:
            # not what that check concluded: a wrong verdict would talk the judge into repeating it
            ctx.update(prev_age_s=time.time() - prev["at"])
        if job is None:
            return ctx, None
        ctx.update(printing=job.get("state") == "printing", state=job.get("state"), name=job.get("name"),
                   layer=job.get("layer"), layer_count=job.get("layer_count"), z=job.get("z"),
                   progress=job.get("progress"), elapsed_s=job.get("elapsed_s"), remaining_s=job.get("remaining_s"))
        expected = None
        gid = job.get("gcode_id")
        path = toolpath_path(self.config, gid)
        if path is not None and path.is_file():
            layers = await gcode_layers(self.services, self.config, gid)
            meta = await gcode_meta(self.services, gid)
            try:
                expected, info = await asyncio.to_thread(self.renderer.render, path, layers, job, view=cam.view, meta=meta)
                ctx.update({k: v for k, v in info.items() if k != "z"})   # job.z is the live height
                if not isinstance(ctx.get("z"), (int, float)):
                    ctx["z"] = info.get("z")
            except Exception:  # noqa: BLE001
                log.exception("expected-shape render failed for %s", gid)
        return ctx, expected

    async def _apply_policy(self, check: dict, frame: bytes, job: dict, expected: bytes | None = None,
                            context: dict | None = None) -> str:
        s = self.settings
        verdict, conf = check["verdict"], check["confidence"]
        kinds = {i["kind"] for i in check["issues"]} or {"other"}
        seen = kinds & SEEN_KINDS if verdict in ("warning", "failure") and conf >= SEEN_SUSPECT_CONFIDENCE else set()
        absent = not seen and verdict == "failure" and conf >= min(s.pause_threshold, ABSENCE_CAP)
        self._absent_strikes = self._absent_strikes + 1 if absent else 0
        if verdict != "unknown":
            self._strikes = self._strikes + 1 if seen else 0
        if (seen and self._strikes >= SEEN_LOOKS) or (absent and self._absent_strikes >= ABSENT_LOOKS):
            active = {k for k in kinds if self._suppressed.get(k, 0.0) <= time.time()}
            if not active:
                check["summary"] = (check["summary"] + " (not acted on: called a false alarm recently)").strip()
                self._schedule(s.interval_s)
                return "none"
            return await self._ask(check, frame, job, active, expected, context)
        if verdict in ("warning", "failure"):
            self._notice_once("warn:" + ",".join(sorted(kinds)), "warn",
                              f"Vision: {check['summary']} ({conf:.0%}; not confirmed by another look yet)")
        self._schedule(min(RECHECK_S, s.interval_s) if seen or absent else s.interval_s)
        return "none"

    async def _ask(self, check: dict, frame: bytes, job: dict, kinds: set[str], expected: bytes | None,
                   context: dict | None) -> str:
        """Show the user the photo and the reason and let them decide; the print keeps going."""
        current = await current_job(self.services)
        if not current or current.get("id") != job.get("id") or current.get("state") != "printing":
            self._schedule(self.settings.interval_s)
            return "none"   # the job moved on while we were looking
        board = getattr(self.services, "attention", None)
        if board is not None and any(a.get("job_id") == job["id"] and a.get("kind") == "print_failure"
                                     for a in board.list("open")):
            self._schedule(self.settings.interval_s)
            return "none"   # already asking about this job
        sample = await asyncio.to_thread(self.dataset.record_alert, check, frame, expected, context, job)
        label = _labels(kinds)
        layer = f", layer {job['layer']}/{job.get('layer_count') or '?'}" if job.get("layer") is not None else ""
        title = f"Possible print problem: {label}"
        message = (f"{check['summary']} (confidence {check['confidence']:.0%}{layer}). "
                   "The print is still going: stop it, or say it is a false alarm.")
        asked = False
        if board is not None:
            try:
                board.open(kind="print_failure", title=title, message=message, job_id=job["id"],
                           snapshot=None if check["snapshot_url"] else frame, snapshot_url=check["snapshot_url"],
                           options=["pause", "cancel", "false_alarm"],
                           meta={"issue_kinds": sorted(kinds), "check_id": check["id"], "sample": sample})
                asked = True
            except Exception:  # noqa: BLE001
                log.exception("could not open the print_failure attention request")
        self._notice("error", f"Vision: {title}")
        self._schedule(self.settings.interval_s)
        return "asked" if asked else "none"

    def _finish(self, check: dict) -> dict:
        self._history.append(check)
        self._last = check
        try:
            if self._history_path.exists() and self._history_path.stat().st_size > HISTORY_MAX_BYTES:
                os.replace(self._history_path, self._history_path.with_name(self._history_path.name + ".1"))
            self._history_path.parent.mkdir(parents=True, exist_ok=True)
            with open(self._history_path, "a") as f:
                f.write(json.dumps(check, separators=(",", ":"), default=str) + "\n")
        except OSError:
            log.exception("could not append to the vision check history")
        self.bus.publish("vision.check", check)
        return check

    # ---- scheduling ---------------------------------------------------------------------------
    def _begin_job(self, job: dict | None) -> None:
        self._job_id = job.get("id") if job else None
        self._job_state = None
        self._tracker = FrameTracker()
        self._prev_frame: bytes | None = None
        self._prev_check: dict | None = None
        self._strikes = self._absent_strikes = 0
        self._next_due: float | None = None
        self._tl_layer: Any = None
        self._tl_busy = False

    def _observe(self, job: dict) -> None:
        """Follow the job's lifecycle (from events or polling)."""
        if job.get("id") != self._job_id:
            self._begin_job(job)
        prev, state = self._job_state, job.get("state")
        if state != prev:
            self._job_state = state
            if state == "printing" and prev in ("paused", "pausing", "resuming"):
                # resumed: start the strike count over and give it a full interval
                self._strikes = self._absent_strikes = 0
                self._next_due = time.monotonic() + self.settings.interval_s

    def _schedule(self, seconds: float) -> None:
        self._next_due = time.monotonic() + seconds

    def _due(self, job: dict | None) -> bool:
        s = self.settings
        if not (s.enabled and job and job.get("state") == "printing") or self._checking or not self.active_camera():
            return False
        layer = job.get("layer")
        if isinstance(layer, (int, float)) and layer < s.first_check_after_layers:
            return False
        now = time.monotonic()
        if self._next_due is None:
            self._next_due = now
        return now >= self._next_due

    def _sleep_s(self) -> float:
        if self._next_due is not None and self._job_state == "printing":
            return min(30.0, max(0.05, self._next_due - time.monotonic()))
        return 15.0

    async def _run(self) -> None:
        while True:
            try:
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(self._wake.wait(), self._sleep_s())
                self._wake.clear()
                job = await current_job(self.services)
                if job is not None:
                    self._observe(job)
                if self._due(job):
                    await self.check_now(reason="scheduled")
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("vision watchdog loop")
                await asyncio.sleep(5)

    # ---- events: timelapse + finished prints --------------------------------------------------
    def _on_event(self, frame: dict) -> None:
        kind, job = frame.get("type"), frame.get("data") or {}
        if kind == "job.update" and job.get("id"):
            self._observe(job)
            layer = job.get("layer")
            if (self.settings.timelapse and job.get("state") == "printing" and layer is not None
                    and layer != self._tl_layer and not self._tl_busy):
                self._tl_layer, self._tl_busy = layer, True
                self._spawn(self._timelapse_frame(job["id"]))
            self._wake.set()
        elif kind == "job.finished" and job.get("id"):
            self._spawn(self._job_finished(job))
            self._wake.set()

    async def _timelapse_frame(self, job_id: str) -> None:
        try:
            cam = self.active_camera()
            if cam is not None:
                frame = await asyncio.wait_for(cam.snapshot(max_age=0.5), CAMERA_TIMEOUT_S)
                if self._job_id == job_id:
                    await asyncio.to_thread(self.timelapse.add, job_id, frame)
        except Exception as exc:  # noqa: BLE001
            log.debug("timelapse frame skipped: %s", exc)
        finally:
            self._tl_busy = False

    async def _job_finished(self, job: dict) -> None:
        jid, state = job["id"], job.get("state")
        for _ in range(int(CAMERA_TIMEOUT_S * 20)):   # let an in-flight timelapse frame land
            if not self._tl_busy:
                break
            await asyncio.sleep(0.05)
        photo = None
        cam = self.active_camera()
        if cam is not None:
            try:
                photo = await asyncio.wait_for(cam.snapshot(max_age=0.5), CAMERA_TIMEOUT_S)
            except Exception as exc:  # noqa: BLE001
                log.info("no photo of the finished print: %s", exc)
        if photo and self.timelapse.frame_count(jid):
            await asyncio.to_thread(self.timelapse.add, jid, photo)
        if state in ("done", "failed"):
            self._open_done(job, photo)
        if jid == self._job_id:
            self._begin_job(None)
        if self.timelapse.frame_count(jid) >= 2:
            await self.timelapse.assemble(jid)

    def _open_done(self, job: dict, photo: bytes | None) -> None:
        board = getattr(self.services, "attention", None)
        if board is None:
            return
        name = job.get("name") or "print"
        if job.get("state") == "done":
            title = f"Print finished: {name}"
            message = f"Finished in {_duration(job.get('elapsed_s'))}. Take it off the plate before the next print."
        else:
            title = f"Print failed: {name}"
            where = f" at layer {job['layer']}/{job.get('layer_count') or '?'}" if job.get("layer") is not None else ""
            printer = getattr(self.services, "printer", None)
            why = ""
            with contextlib.suppress(Exception):
                why = str((printer.state() or {}).get("message") or "") if printer is not None else ""
            message = f"Stopped{where} after {_duration(job.get('elapsed_s'))}." + (f" Printer: {why}" if why else "")
        try:
            board.open(kind="done", title=title, message=message, job_id=job.get("id"), snapshot=photo,
                       options=[{"action": "custom", "label": "OK"}])
        except Exception:  # noqa: BLE001
            log.exception("could not open the done attention request")

    # ---- plumbing -----------------------------------------------------------------------------
    def _ai(self) -> Any:
        ai = getattr(self.services, "ai", None)
        if ai is None:
            if self._fallback_ai is None:
                self._fallback_ai = AI(self.config)
            ai = self._fallback_ai
        return ai

    def _notice(self, level: str, text: str) -> None:
        self.bus.publish("notice", {"level": level, "text": text})

    def _notice_once(self, key: str, level: str, text: str) -> None:
        now = time.monotonic()
        if now - self._notices.get(key, -1e18) >= NOTICE_REPEAT_S:
            self._notices[key] = now
            self._notice(level, text)

    def _spawn(self, aw: Any) -> asyncio.Task:
        task = asyncio.ensure_future(aw)
        self._tasks.add(task)
        task.add_done_callback(self._task_done)
        return task

    def _task_done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            log.error("vision background task failed", exc_info=task.exception())

    def _load_settings(self) -> VisionSettings:
        v = self.config.vision
        pause = min(1.0, max(0.0, v.pause_threshold))
        base = {"enabled": v.enabled, "camera_id": v.camera_id, "interval_s": min(3600.0, max(10.0, v.interval_s)),
                "pause_threshold": pause, "warn_threshold": min(pause, max(0.0, v.warn_threshold)),
                "first_check_after_layers": max(0, v.first_check_after_layers), "timelapse": v.timelapse}
        saved = read_json(self._settings_path, {})
        if isinstance(saved, dict):
            try:
                return VisionSettings.model_validate(base | {k: saved[k] for k in _PERSISTED if k in saved})
            except ValidationError:
                log.warning("ignoring invalid saved vision settings")
        return VisionSettings.model_validate(base)

    def _load_history(self) -> None:
        try:
            with open(self._history_path) as f:
                lines = collections.deque(f, maxlen=HISTORY_KEEP)
        except OSError:
            return
        for line in lines:
            with contextlib.suppress(ValueError):
                self._history.append(json.loads(line))


def create(config: Config, bus: EventBus, services: Any) -> Watchdog:
    return Watchdog(config, bus, services)
