"""Print projects: one model page with several files (parts, versions, sizes) printed over days.

A project lists the files to print as items, each its own Model in the library, with a quantity
and a status that follows the event bus:

  slice.done for the item's model            -> gcode_id set, status "sliced"
  job.update: a job starts with that G-code  -> status "printing" (+ the job id)
  job.finished done                          -> done_count + 1; "done" once done_count >= quantity
                                                (else back to "sliced" for the next copy)
  job.finished failed / cancelled            -> status "failed" (the G-code is kept)

A model or G-code may belong to several projects: every matching item is updated. People can
correct anything by hand (PATCH an item: "I already printed the tail"). Changes are published as
`project.updated` with the whole project (or `{id, deleted: true}`).

Stored in `<data>/state/projects.json` (atomic writes). Imports from a source run in the
background, one file after the other (imports are slow on a small print server); an item whose
file is still being imported has `importing: true` and no model yet.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from pathlib import Path
from typing import Any

from .models.errors import InvalidRequest, NotFound
from .models.sources.base import is_model_name
from .store import new_id, read_json, write_json

log = logging.getLogger(__name__)

STATUSES = ("pending", "sliced", "printing", "done", "failed", "skipped")
NEXT_STATUSES = ("pending", "sliced")
STARTABLE = ("pending", "sliced", "failed")       # an item a newly started job may belong to
ACTIVE_JOB = frozenset({"starting", "printing", "pausing", "paused", "resuming", "cancelling"})
MAX_ITEMS = 100
_EXTS = (".stl", ".3mf", ".obj", ".zip", ".step", ".stp", ".scad")


def label_for(name: str) -> str:
    """Readable item name from a file name: extension off, underscores to spaces, version
    letters and numbers kept ("Shark_v2.0_A.stl" -> "Shark v2.0 A")."""
    base = Path(str(name or "")).name
    if base.lower().endswith(_EXTS):
        base = base[: base.rfind(".")]
    base = re.sub(r"[_\s]+", " ", base).strip()
    return base or str(name or "part")


def _int(value: Any, what: str, low: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise InvalidRequest(f"{what} must be a whole number") from None
    if isinstance(value, float) and value != number:
        raise InvalidRequest(f"{what} must be a whole number")
    if number < low:
        raise InvalidRequest(f"{what} must be at least {low}")
    return number


def _item(n: int, name: str, model_id: str | None, quantity: int = 1, **extra) -> dict:
    return {"n": n, "name": name, "label": label_for(name), "model_id": model_id, "quantity": quantity,
            "done_count": 0, "status": "pending", "gcode_id": None, "job_ids": [], "note": "",
            "est_seconds": None, "filament_g": None, **extra}


class ProjectStore:
    def __init__(self, config, bus=None, services=None):
        self.config = config
        self.bus = bus
        self.services = services
        self.path = config.data / "state" / "projects.json"
        data = read_json(self.path, [])
        self._projects: list[dict] = [p for p in data if isinstance(p, dict) and p.get("id")] \
            if isinstance(data, list) else []
        self._unlisten = None
        self._tasks: set[asyncio.Task] = set()

    # ---- lifecycle -----------------------------------------------------------------------------
    async def start(self) -> None:
        if self.bus is not None and self._unlisten is None:
            self._unlisten = self.bus.listen(self.on_event)
        self._reconcile()
        for p in self._projects:             # imports a restart interrupted
            if any(it.get("importing") for it in p["items"]):
                self._spawn_imports(p["id"], p.get("title") or "", len(p["items"]) > 1)

    def _spawn_imports(self, project_id: str, base_title: str, several: bool) -> asyncio.Task:
        task = asyncio.ensure_future(self._import_all(project_id, base_title=base_title, several=several))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def stop(self) -> None:
        if self._unlisten is not None:
            self._unlisten()
            self._unlisten = None
        for task in list(self._tasks):
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)

    @property
    def library(self):
        lib = getattr(self.services, "library", None)
        if lib is None:
            raise NotFound("the model library is not available")
        return lib

    # ---- reading -------------------------------------------------------------------------------
    def _find(self, project_id: str) -> dict:
        for p in self._projects:
            if p["id"] == project_id:
                return p
        raise NotFound(f"project {project_id} not found")

    def _item_of(self, project: dict, n: Any) -> dict:
        k = _int(n, "item number", 1)
        for it in project["items"]:
            if it["n"] == k:
                return it
        raise NotFound(f"project {project['id']} has no item {k} (it has {len(project['items'])})")

    def list(self) -> list[dict]:
        return [self.view(p) for p in sorted(self._projects, key=lambda p: p.get("updated_at") or 0, reverse=True)]

    def get(self, project_id: str) -> dict:
        return self.view(self._find(project_id))

    def _model(self, model_id: str | None) -> dict | None:
        lib = getattr(self.services, "library", None)
        if not model_id or lib is None:
            return None
        try:
            return lib.get(model_id)
        except Exception:  # noqa: BLE001 - a deleted model leaves the item without an estimate
            return None

    def view(self, project: dict) -> dict:
        """The project with derived fields: per-item estimates, progress, next item, totals."""
        items, total_s, total_g, left_s, left_g, estimated = [], 0.0, 0.0, 0.0, 0.0, False
        done_q = total_q = items_done = counted = 0
        for it in project["items"]:
            out = dict(it)
            seconds, grams, est = it.get("est_seconds"), it.get("filament_g"), False
            model = self._model(it.get("model_id"))
            if model is not None:
                out["title"] = model.get("title")
                out["thumbnail_url"] = model.get("thumbnail_url")
            if seconds is None and grams is None:
                a = (model or {}).get("analysis") or {}
                minutes = a.get("est_print_minutes")
                seconds = float(minutes) * 60 if minutes else None
                grams = a.get("est_filament_g")
                est = seconds is not None or grams is not None
            out.update(est_seconds=seconds, filament_g=grams, est=est)
            items.append(out)
            if it["status"] == "skipped":
                continue
            counted += 1
            q, done = it["quantity"], min(it["done_count"], it["quantity"])
            total_q += q
            done_q += done
            items_done += it["status"] == "done"
            estimated = estimated or est
            total_s += (seconds or 0) * q
            total_g += (grams or 0) * q
            if it["status"] != "done":
                left_s += (seconds or 0) * (q - done)
                left_g += (grams or 0) * (q - done)
        nxt = next((it["n"] for it in project["items"] if it["status"] in NEXT_STATUSES), None)
        if nxt is None:
            nxt = next((it["n"] for it in project["items"] if it["status"] == "failed"), None)
        return {**project, "items": items,
                "progress": {"done": done_q, "total": total_q, "fraction": round(done_q / total_q, 4) if total_q else 0.0,
                             "items_done": items_done, "items_total": counted},
                "next_item": nxt,
                "importing": sum(1 for it in project["items"] if it.get("importing")),
                "totals": {"est_seconds": round(total_s) if total_s else None,
                           "filament_g": round(total_g, 1) if total_g else None,
                           "remaining_seconds": round(left_s) if left_s else None,
                           "remaining_g": round(left_g, 1) if left_g else None,
                           "estimated": estimated}}

    # ---- writing -------------------------------------------------------------------------------
    def _save(self) -> None:
        try:
            write_json(self.path, self._projects)
        except OSError:
            log.exception("could not save the projects")

    def _changed(self, projects: list[dict]) -> None:
        now = time.time()
        for p in projects:
            p["updated_at"] = now
        self._save()
        if self.bus is not None:
            for p in projects:
                self.bus.publish("project.updated", self.view(p))

    def _adopt_slice(self, item: dict) -> None:
        """A model sliced before it joined the project: its newest G-code makes the item sliced."""
        store = getattr(self.services, "gcode", None)
        if store is None or not item.get("model_id") or item.get("gcode_id"):
            return
        try:
            mine = [g for g in store.list() if g.get("model_id") == item["model_id"]]
        except Exception:  # noqa: BLE001
            return
        if mine:
            g = max(mine, key=lambda g: g.get("created_at") or 0)
            item.update(gcode_id=g.get("id"), est_seconds=g.get("est_seconds"), filament_g=g.get("filament_g"))
            if item["status"] == "pending":
                item["status"] = "sliced"

    def _new(self, title: str, source: str, source_id: str | None, source_url: str, items: list[dict],
             notes: str = "", description: str = "") -> dict:
        for it in items:
            self._adopt_slice(it)
        now = time.time()
        project = {"id": new_id("p"), "title": (title or "Project").strip()[:200], "source": source,
                   "source_id": source_id, "source_url": source_url or "", "created_at": now, "updated_at": now,
                   "notes": str(notes or "")[:2000], "description": str(description or "")[:2000], "items": items}
        self._projects.append(project)
        self._changed([project])
        return project

    async def create_from_library(self, model_ids: list, title: str | None = None, notes: str = "",
                                  quantity: dict | None = None) -> dict:
        if not isinstance(model_ids, list) or not model_ids:
            raise InvalidRequest("model_ids must be a non-empty list")
        if len(model_ids) > MAX_ITEMS:
            raise InvalidRequest(f"at most {MAX_ITEMS} items per project")
        items = []
        for k, mid in enumerate(model_ids, 1):
            m = self.library.get(str(mid))       # NotFound -> 404
            name = m.get("original_name") or m.get("title") or str(mid)
            items.append(_item(k, name, m["id"], self._quantity(quantity, name, label_for(name), k)))
        first = self.library.get(str(model_ids[0]))
        return self.view(self._new(title or first.get("title") or "Project", "library", None, "", items, notes))

    @staticmethod
    def _quantity(quantity: dict | None, name: str, label: str, n: int) -> int:
        if not isinstance(quantity, dict):
            return 1
        for key in (name, label, str(n)):
            if key in quantity:
                return _int(quantity[key], f"quantity of {name}", 1)
        lowered = {str(k).casefold(): v for k, v in quantity.items()}
        for key in (name.casefold(), label.casefold(), Path(name).stem.casefold()):
            if key in lowered:
                return _int(lowered[key], f"quantity of {name}", 1)
        return 1

    @staticmethod
    def _choose(files: list[dict], wanted: Any) -> list[dict]:
        """The source files to print: all model files, or the ones named / numbered (detail indexes)."""
        usable = [f for f in files if is_model_name(f.get("name") or "") or str(f.get("name") or "").lower().endswith(".zip")]
        if wanted in (None, "", "all"):
            if not usable:
                raise InvalidRequest("this model has no STL, 3MF or OBJ files")
            return usable
        if not isinstance(wanted, list) or not wanted:
            raise InvalidRequest('files must be "all" or a list of file indexes or names')
        chosen: list[dict] = []
        for w in wanted:
            match = None
            if isinstance(w, int) or (isinstance(w, str) and w.strip().isdigit()):
                match = next((f for f in files if f.get("index") == int(w)), None)
            if match is None and isinstance(w, str):
                key = w.strip().casefold()
                match = next((f for f in files if str(f.get("name") or "").casefold() == key), None) or \
                    next((f for f in files if label_for(f.get("name") or "").casefold() == key
                          or Path(str(f.get("name") or "")).stem.casefold() == key), None)
            if match is None:
                raise InvalidRequest(f"no file {w!r} in this model; files: "
                                     + ", ".join(f"{f.get('index')}: {f.get('name')}" for f in files)[:600])
            if match not in usable:
                raise InvalidRequest(f"{match.get('name')} is not an STL, 3MF or OBJ file")
            if match not in chosen:
                chosen.append(match)
        return chosen

    def _known(self, source: str, source_id: str) -> dict[str, str]:
        """Already imported files of this source model: {file name: model id} (newest wins)."""
        out: dict[str, tuple[float, str]] = {}
        try:
            models = self.library.list()
        except Exception:  # noqa: BLE001
            return {}
        for m in models:
            if m.get("source") != source or str(m.get("source_id")) != str(source_id):
                continue
            for name in {m.get("source_file"), m.get("original_name")} - {None, ""}:
                at = float(m.get("created_at") or 0)
                if name not in out or at > out[name][0]:
                    out[name] = (at, m["id"])
        return {k: v[1] for k, v in out.items()}

    async def create_from_source(self, source: str, source_id: str, files: Any = None, quantity: dict | None = None,
                                 title: str | None = None, notes: str = "", wait: bool = False) -> dict:
        source, source_id = str(source or "").lower(), str(source_id or "").strip()
        if not source or not source_id:
            raise InvalidRequest("give source and id")
        detail = await self.library.sources.detail(source, source_id)
        chosen = self._choose([f for f in detail.get("files") or [] if isinstance(f, dict)], files)
        if len(chosen) > MAX_ITEMS:
            raise InvalidRequest(f"at most {MAX_ITEMS} files per project; pick the ones to print")
        known = self._known(source, source_id)
        items = []
        for k, f in enumerate(chosen, 1):
            name = str(f.get("name") or f"file-{f.get('index')}")
            mid = known.get(name)
            extra = {"file_index": f.get("index")}
            if mid is None:
                extra["importing"] = True
            items.append(_item(k, name, mid, self._quantity(quantity, name, label_for(name), k), **extra))
        project = self._new(title or detail.get("title") or f"{source} {source_id}", source, source_id,
                            detail.get("url") or "", items, notes,
                            detail.get("summary") or detail.get("description") or "")
        if any(it.get("importing") for it in items):
            task = self._spawn_imports(project["id"], detail.get("title") or "", len(items) > 1)
            if wait:
                await asyncio.shield(task)
        return self.view(project)

    async def _import_all(self, project_id: str, base_title: str, several: bool) -> None:
        """Import the project's missing files one by one; each finished one is published."""
        lib = self.library
        while True:
            try:
                project = self._find(project_id)
            except NotFound:
                return                                   # deleted meanwhile
            item = next((it for it in project["items"] if it.get("importing")), None)
            if item is None:
                return
            name = item["name"]
            try:
                known = self._known(project["source"], project["source_id"]).get(name)
                if known:
                    meta = {"id": known}
                else:
                    meta = await lib.import_source(project["source"], project["source_id"], item.get("file_index"))
                    fields = {"source_file": name}
                    if several and base_title:
                        fields["title"] = f"{base_title} · {item['label']}"[:200]
                    try:
                        meta = await lib._update_meta(meta["id"], fields)
                    except Exception:  # noqa: BLE001 - only the title and the reuse hint are lost
                        log.warning("could not label model %s of project %s", meta.get("id"), project_id)
                item.update(model_id=meta["id"], importing=False)
                item.pop("error", None)
                self._adopt_slice(item)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - one bad file must not stop the others
                log.warning("project %s: importing %s failed: %s", project_id, name, exc)
                item.update(importing=False, error=f"import failed: {str(exc)[:300] or type(exc).__name__}")
            self._changed([project])

    def update_item(self, project_id: str, n: Any, fields: dict) -> dict:
        """Manual tracking: {status?, quantity?, note?, done_count?}."""
        project = self._find(project_id)
        item = self._item_of(project, n)
        unknown = sorted(set(fields) - {"status", "quantity", "note", "done_count"})
        if unknown:
            raise InvalidRequest(f"unknown fields {unknown}; use status, quantity, note, done_count")
        status = fields.get("status")
        if status is not None and status not in STATUSES:
            raise InvalidRequest(f"status must be one of: {', '.join(STATUSES)}")
        if fields.get("quantity") is not None:
            item["quantity"] = _int(fields["quantity"], "quantity", 1)
        if fields.get("done_count") is not None:
            item["done_count"] = _int(fields["done_count"], "done_count", 0)
        if fields.get("note") is not None:
            item["note"] = str(fields["note"])[:500]
        if status is not None:
            item["status"] = status
            if status == "done":
                item["done_count"] = max(item["done_count"], item["quantity"])
        elif item["status"] not in ("printing", "skipped", "failed") and \
                (fields.get("done_count") is not None or fields.get("quantity") is not None):
            item["status"] = "done" if item["done_count"] >= item["quantity"] else \
                ("sliced" if item.get("gcode_id") else "pending")
        self._changed([project])
        return self.view(project)

    def delete(self, project_id: str) -> None:
        project = self._find(project_id)
        self._projects.remove(project)
        self._save()
        if self.bus is not None:
            self.bus.publish("project.updated", {"id": project_id, "deleted": True})

    # ---- automatic tracking ----------------------------------------------------------------------
    def on_event(self, frame: dict) -> None:
        kind, data = frame.get("type"), frame.get("data")
        if not isinstance(data, dict):
            return
        try:
            if kind == "slice.done":
                self._sliced(data)
            elif kind == "job.update" and data.get("state") in ACTIVE_JOB:
                self._job_started(data)
            elif kind == "job.finished":
                self._job_finished(data)
        except Exception:  # noqa: BLE001 - tracking must never break the publisher
            log.exception("project tracking failed for %s", kind)

    def _items(self, match) -> list[tuple[dict, dict]]:
        return [(p, it) for p in self._projects for it in p["items"] if match(it)]

    def _sliced(self, g: dict) -> None:
        model_id, gid = g.get("model_id"), g.get("id")
        if not model_id or not gid:
            return
        changed = []
        for p, it in self._items(lambda it: it.get("model_id") == model_id):
            if it["status"] == "printing":
                continue                     # the running job keeps its file; the new one is for next time
            it.update(gcode_id=gid, est_seconds=g.get("est_seconds"), filament_g=g.get("filament_g"))
            if it["status"] in ("pending", "failed", "sliced"):
                it["status"] = "sliced"
            changed.append(p)
        if changed:
            self._changed(_unique(changed))

    def _gcode_model(self, gcode_id: str) -> str | None:
        store = getattr(self.services, "gcode", None)
        if store is None or not gcode_id:
            return None
        try:
            return (store.get(gcode_id) or {}).get("model_id")
        except Exception:  # noqa: BLE001
            return None

    def _job_started(self, job: dict) -> None:
        jid, gid = job.get("id"), job.get("gcode_id")
        if not jid or not gid or self._items(lambda it: jid in it.get("job_ids", ())):
            return                                         # not a job, or already tracked
        hits = self._items(lambda it: it.get("gcode_id") == gid and it["status"] in STARTABLE)
        if not hits:                                       # an older slice of the item's model
            model_id = self._gcode_model(gid)
            if model_id:
                hits = self._items(lambda it: it.get("model_id") == model_id and it["status"] in STARTABLE)
        for _, it in hits:
            it["status"] = "printing"
            it["gcode_id"] = gid
            it.setdefault("job_ids", []).append(jid)
        if hits:
            self._changed(_unique(p for p, _ in hits))

    def _job_finished(self, job: dict) -> None:
        jid, state = job.get("id"), job.get("state")
        if not jid:
            return
        hits = self._items(lambda it: jid in it.get("job_ids", ()) and it["status"] == "printing")
        if not hits and job.get("gcode_id"):               # finished a job tracking never saw start
            gid = job["gcode_id"]
            hits = self._items(lambda it: it.get("gcode_id") == gid and it["status"] in ("sliced", "printing"))
            for _, it in hits:
                it.setdefault("job_ids", []).append(jid)
        for _, it in hits:
            self._apply_result(it, state)
        if hits:
            self._changed(_unique(p for p, _ in hits))

    @staticmethod
    def _apply_result(item: dict, state: str | None) -> None:
        if state == "done":
            item["done_count"] += 1
            item["status"] = "done" if item["done_count"] >= item["quantity"] else "sliced"
        elif state in ("failed", "cancelled"):
            item["status"] = "failed"

    def _reconcile(self) -> None:
        """Items left "printing" by a restart: settle them from the job history."""
        jobs = getattr(self.services, "jobs", None)
        if jobs is None:
            return
        try:
            history = {j.get("id"): j for j in jobs.history(200)}
        except Exception:  # noqa: BLE001
            return
        changed = []
        for p, it in self._items(lambda it: it["status"] == "printing" and it.get("job_ids")):
            j = history.get(it["job_ids"][-1])
            if j and j.get("state") in ("done", "failed", "cancelled"):
                self._apply_result(it, j["state"])
                changed.append(p)
        if changed:
            self._changed(_unique(changed))


def _unique(projects) -> list[dict]:
    out: list[dict] = []
    for p in projects:
        if not any(p is q for q in out):
            out.append(p)
    return out


def create(config, bus, services) -> ProjectStore:
    return ProjectStore(config, bus, services)
