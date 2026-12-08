"""Attention requests: decisions only a human can make (a suspected print failure, a filament
change, a finished print to take off the plate).

Requests persist in data/state/attention.json, go out as `attention.new`, and are pushed through
the notifiers. Answering or expiring one publishes `attention.answered` (status "answered" or
"expired"). Questions about a job (resume/cancel...) expire when their situation is over: the job
finished or was resumed some other way. A new job retires every request about earlier jobs,
"done" photos and printer-error messages included.

`open()` is synchronous and safe from any thread; its return value can also be awaited, so the
printer may call it from sync or async code alike.
"""
from __future__ import annotations

import asyncio
import hmac
import logging
import secrets
import threading
import time
from typing import Any, Callable

from ..config import Config
from ..events import EventBus
from ..store import new_id, read_json, write_json
from .cameras import SnapshotStore
from .context import current_job
from .notify import Notifier

log = logging.getLogger(__name__)

KINDS = ("print_failure", "needs_input", "filament", "done")
ACTIONS = ("resume", "cancel", "ignore", "retry_check", "pause", "false_alarm", "custom")
LABELS = {"resume": "Resume", "cancel": "Cancel print", "ignore": "Ignore 10 min", "retry_check": "Check again",
          "pause": "Stop", "false_alarm": "False alarm", "custom": "OK"}
DEFAULT_OPTIONS = {"print_failure": ["resume", "cancel", "ignore", "retry_check"], "filament": ["resume", "cancel"],
                   "needs_input": ["custom"], "done": ["custom"]}
IGNORE_FOR_S = 600
KEEP = 200
PHOTO_TIMEOUT_S = 10.0
_PUBLIC = ("id", "created_at", "kind", "job_id", "title", "message", "snapshot_url", "options", "status", "answer")
_PAUSED = ("paused", "pausing")
_ENDED = ("done", "cancelled", "failed", "cancelling")
_JOB_ACTIONS = {"resume", "cancel", "ignore", "retry_check", "pause", "false_alarm"}


def _asks_about_job(rec: dict) -> bool:
    """A question about a live job (resume/cancel...), moot once that job moves on; an OK-only
    message (a printer error, a done photo) stays until someone acknowledges it."""
    return any(o.get("action") in _JOB_ACTIONS for o in rec.get("options") or [])


class AttentionError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


class _Opened(dict):
    """The new Attention; also awaitable (resolves to itself) for async callers."""

    def __await__(self):
        if False:  # pragma: no cover - makes this a generator, as __await__ must be
            yield
        return self


def _public(rec: dict) -> dict:
    return {k: rec.get(k) for k in _PUBLIC}


def _options(kind: str, options: Any) -> list[dict]:
    out = []
    for item in DEFAULT_OPTIONS[kind] if options is None else options:
        if isinstance(item, str):
            action, label = item, None
        elif isinstance(item, dict) and item.get("action"):
            action, label = item["action"], item.get("label")
        else:
            continue
        if action not in ACTIONS:   # an unknown action becomes a plain choice reported back as "custom"
            action, label = "custom", label or str(action)
        out.append({"action": action, "label": str(label or LABELS[action])[:60]})
    return out


class AttentionBoard:
    def __init__(self, config: Config, bus: EventBus, services: Any, *, notifier: Notifier | None = None,
                 snapshots: SnapshotStore | None = None):
        self.config = config
        self.bus = bus
        self.services = services
        self.notifier = notifier or Notifier(config)
        self.snapshots = snapshots or SnapshotStore(config.data / "snapshots")
        self._path = config.data / "state" / "attention.json"
        self._lock = threading.Lock()
        self._items: list[dict] = self._load()
        self._inflight: set[str] = set()
        self._tasks: set[asyncio.Task] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._unlisten: Callable[[], None] | None = None
        self._job_states: dict[str, str] = {}

    async def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._unlisten = self.bus.listen(self._on_event)

    async def stop(self) -> None:
        if self._unlisten:
            self._unlisten()
            self._unlisten = None
        await self.drain(timeout=10.0)
        for task in list(self._tasks):
            task.cancel()

    async def drain(self, timeout: float = 30.0) -> None:
        """Wait for background work (photos, notifications, re-checks) to finish."""
        deadline = time.monotonic() + timeout
        while self._tasks and time.monotonic() < deadline:
            await asyncio.wait(list(self._tasks), timeout=max(0.01, deadline - time.monotonic()))

    # ---- queries ------------------------------------------------------------------------------
    def get(self, id: str) -> dict | None:
        rec = self._find(id)
        return _public(rec) if rec else None

    def list(self, status: str | None = None) -> list[dict]:
        """Newest first; `status` filters (open, answered, expired)."""
        with self._lock:
            items = [r for r in self._items if status in (None, r.get("status"))]
        return [_public(r) for r in reversed(items)]

    # ---- open ---------------------------------------------------------------------------------
    def open(self, kind: str, title: str, message: str, job_id: str | None = None, snapshot: bytes | None = None,
             snapshot_url: str | None = None, options: list | None = None, *, meta: dict | None = None) -> dict:
        """Create a request, publish `attention.new` and notify. Without a snapshot the active
        camera is asked for one first (except for "done", whose caller brings the photo).
        `meta` is internal ({"issue_kinds": [...]} makes "ignore" suppress those issue kinds)."""
        if kind not in KINDS:
            raise ValueError(f"unknown attention kind {kind!r}")
        if snapshot and not snapshot_url:
            try:
                snapshot_url = SnapshotStore.url(self.snapshots.save(snapshot, "attention"))
            except OSError:
                log.exception("could not store the attention snapshot")
        rec = {"id": new_id("a"), "created_at": time.time(), "kind": kind, "job_id": job_id,
               "title": str(title)[:200], "message": str(message)[:2000], "snapshot_url": snapshot_url,
               "options": _options(kind, options), "status": "open", "answer": None,
               "key": secrets.token_urlsafe(16), "meta": dict(meta or {})}
        with self._lock:
            self._items.append(rec)
            self._trim()
            self._save()
        if snapshot is None and snapshot_url is None and kind != "done":
            self._soon(self._announce_with_photo, rec["id"])
        else:
            self._publish("attention.new", _public(rec))
            self._soon(self._notify_new, rec["id"], snapshot)
        return _Opened(_public(rec))

    async def _announce_with_photo(self, att_id: str) -> None:
        photo, cam_id = await self._camera_photo()
        rec = self._find(att_id)
        if rec is None or rec["status"] != "open":
            return
        if photo:
            try:
                url = SnapshotStore.url(self.snapshots.save(photo, cam_id))
                with self._lock:
                    rec["snapshot_url"] = url
                    self._save()
            except OSError:
                log.exception("could not store the attention snapshot")
        self.bus.publish("attention.new", _public(rec))
        await self._notify_new(att_id, photo)

    async def _notify_new(self, att_id: str, snapshot: bytes | None) -> None:
        rec = self._find(att_id)
        if rec is None:
            return
        if snapshot is None and rec.get("snapshot_url"):
            snapshot = await asyncio.to_thread(self.snapshots.read_url, rec["snapshot_url"])
        await self.notifier.attention_new(_public(rec), snapshot, rec.get("key", ""))

    async def _camera_photo(self) -> tuple[bytes | None, str]:
        vision = getattr(self.services, "vision", None)
        cam = None
        if vision is not None and hasattr(vision, "active_camera"):
            cam = vision.active_camera()
        if cam is None:
            return None, ""
        try:
            return await asyncio.wait_for(cam.snapshot(), PHOTO_TIMEOUT_S), cam.id
        except Exception as exc:  # noqa: BLE001
            log.info("no photo for the attention request: %s", type(exc).__name__)
            return None, ""

    # ---- answer -------------------------------------------------------------------------------
    async def answer(self, id: str, action: str, note: str = "", by: str = "", *, key: str | None = None) -> dict:
        """Carry out a human answer: resume / cancel the job, pause (stop a print that is still going),
        ignore or false_alarm (resume if paused, and do not raise this issue kind for 10 min),
        retry_check (look again now and ask anew), or custom (recorded). A vision alert's answer also
        labels its dataset sample."""
        rec = self._find(id)
        if rec is None:
            raise AttentionError(404, "no such attention request")
        if key is not None and not hmac.compare_digest(str(key), str(rec.get("key", ""))):
            raise AttentionError(403, "invalid answer key")
        if rec["status"] != "open":
            raise AttentionError(409, f"this request is already {rec['status']}")
        allowed = [o["action"] for o in rec["options"]] or list(ACTIONS)
        if action not in allowed:
            raise AttentionError(400, f"action must be one of: {', '.join(allowed)}")
        if id in self._inflight:
            raise AttentionError(409, "an answer is already being carried out")
        self._inflight.add(id)
        try:
            await self._execute(rec, action, note, by)
            with self._lock:
                rec["status"] = "answered"
                rec["answer"] = {"action": action, "note": str(note or "")[:500], "by": str(by or "")[:80],
                                 "at": time.time()}
                self._save()
        finally:
            self._inflight.discard(id)
        sample = (rec.get("meta") or {}).get("sample")
        vision = getattr(self.services, "vision", None)
        if sample and vision is not None and getattr(vision, "dataset", None) is not None:
            try:
                await asyncio.to_thread(vision.dataset.record_decision, sample, action, str(by or ""), str(note or ""))
            except Exception:  # noqa: BLE001 - the dataset never blocks an answer
                log.exception("could not record the decision for %s", sample)
        public = _public(rec)
        self.bus.publish("attention.answered", public)
        self._spawn(self.notifier.attention_closed(public))
        if action == "retry_check":
            self._spawn(self._retry_check(public))
        return public

    async def _execute(self, rec: dict, action: str, note: str, by: str) -> None:
        if action in ("custom", "retry_check"):
            return
        jobs = getattr(self.services, "jobs", None)
        job = await current_job(self.services)
        # act only on the job this request is about: a stale answer must not touch a newer print
        ours = job is not None and rec.get("job_id") in (None, job.get("id"))
        state = job.get("state") if job else None
        try:
            if action in ("ignore", "false_alarm"):
                kinds = rec.get("meta", {}).get("issue_kinds") or []
                vision = getattr(self.services, "vision", None)
                if kinds and vision is not None and hasattr(vision, "suppress"):
                    vision.suppress(kinds, IGNORE_FOR_S)
            if action in ("resume", "ignore", "false_alarm") and ours and state in _PAUSED:
                await jobs.resume()
            elif action == "pause" and ours and state not in _PAUSED and state not in _ENDED and state is not None:
                await jobs.pause(f"stopped by {by or 'user'} after a vision alert")
            elif action == "cancel" and ours and state not in _ENDED:
                who = by or "user"
                await jobs.cancel(f"attention: cancelled by {who}" + (f" ({note})" if note else ""))
        except Exception as exc:  # noqa: BLE001
            raise AttentionError(409, f"{action} failed: {exc}") from exc

    async def _retry_check(self, att: dict) -> None:
        vision = getattr(self.services, "vision", None)
        if vision is None or not hasattr(vision, "recheck"):
            return
        try:
            await vision.recheck(att)
        except Exception:  # noqa: BLE001
            log.exception("re-check for %s failed", att["id"])

    # ---- expiry -------------------------------------------------------------------------------
    def _on_event(self, frame: dict) -> None:
        kind, data = frame.get("type"), frame.get("data") or {}
        if kind == "job.update":
            jid, state = data.get("id"), data.get("state")
            if not jid:
                return
            prev = self._job_states.get(jid)
            self._job_states = {jid: state}
            if prev is None and state in ("starting", "printing"):
                # a new print: requests about earlier jobs (done photos included) are over
                self.expire(lambda r: r.get("job_id") not in (None, jid))
            elif state == "printing" and prev in ("paused", "resuming"):
                # resumed some other way (HUD, printer screen): its pause questions are over
                self.expire(lambda r: r.get("job_id") == jid and _asks_about_job(r))
        elif kind == "job.finished" and data.get("id"):
            jid = data["id"]
            self.expire(lambda r: r.get("job_id") == jid and _asks_about_job(r))

    def expire(self, match: Callable[[dict], bool]) -> list[dict]:
        """Expire the open requests that `match`; returns them."""
        changed = []
        with self._lock:
            for r in self._items:
                if r["status"] == "open" and r["id"] not in self._inflight and match(r):
                    r["status"] = "expired"
                    changed.append(r)
            if changed:
                self._save()
        out = [_public(r) for r in changed]
        for public in out:
            self._publish("attention.answered", public)
            self._soon(self.notifier.attention_closed, public)
        return out

    # ---- plumbing -----------------------------------------------------------------------------
    def _find(self, id: str) -> dict | None:
        with self._lock:
            return next((r for r in self._items if r.get("id") == id), None)

    def _load(self) -> list[dict]:
        data = read_json(self._path, {})
        items = data.get("items") if isinstance(data, dict) else None
        return [r for r in items if isinstance(r, dict) and r.get("id")] if isinstance(items, list) else []

    def _save(self) -> None:
        try:
            write_json(self._path, {"items": self._items})
        except OSError:
            log.exception("could not save attention requests")

    def _trim(self) -> None:
        """Keep at most KEEP requests by dropping the oldest closed ones; open ones always stay."""
        excess = len(self._items) - KEEP
        if excess > 0:
            drop = {r["id"] for r in [r for r in self._items if r["status"] != "open"][:excess]}
            self._items = [r for r in self._items if r["id"] not in drop]

    def _on_loop_thread(self) -> bool:
        try:
            return asyncio.get_running_loop() is not None
        except RuntimeError:
            return False

    def _publish(self, type: str, data: dict) -> None:
        if self._on_loop_thread() or self._loop is None or self._loop.is_closed():
            self.bus.publish(type, data)
        else:
            self._loop.call_soon_threadsafe(self.bus.publish, type, data)

    def _soon(self, fn: Callable[..., Any], *args: Any) -> None:
        """Run coroutine function fn(*args) on the event loop, from any thread."""
        if self._on_loop_thread():
            self._spawn(fn(*args))
        elif self._loop is not None and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(lambda: self._spawn(fn(*args)))
        else:
            log.warning("no event loop: %s skipped", getattr(fn, "__name__", fn))

    def _spawn(self, coro: Any) -> asyncio.Task:
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)
        task.add_done_callback(self._task_done)
        return task

    def _task_done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            log.error("attention background task failed", exc_info=task.exception())


def create(config: Config, bus: EventBus, services: Any) -> AttentionBoard:
    return AttentionBoard(config, bus, services)
