"""The model library: every model Forge knows, its versions and the derived viewer files.

Layout per model (`<data>/models/<id>/`):
  meta.json        the Model record (contract shape + internal fields)
  v<N>.stl|.3mf|.obj   version N (v0 = the original file); v<N>.forma|.scad when N is a script
  current.glb      viewer mesh of the current version, one node per part (node name = part id)
  current.stl      cached STL export of the current version (slicing, /stl)
  thumb.png        hologram-style render of the current version

Heavy work (mesh ops, renders, GLB export) runs in worker threads; events are published from the
event loop: `model.updated` with the Model after every change, `model.parts` after an explanation.
"""
from __future__ import annotations

import asyncio
import logging
import re
import shutil
import tempfile
import time
from pathlib import Path

import numpy as np

from ..store import new_id, read_json, write_json
from . import generate as gen
from . import mesh as meshmod
from . import parts as partsmod
from .errors import Conflict, InvalidRequest, NotFound, Unavailable
from .mesh import Body
from .render import render, to_jpeg
from .sources import Sources, unpack

log = logging.getLogger(__name__)

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
SOURCE_LABELS = {"printables": "Printables", "thingiverse": "Thingiverse", "myminifactory": "MyMiniFactory",
                 "makerworld": "MakerWorld", "nasa": "NASA 3D Resources", "smithsonian": "Smithsonian 3D",
                 "url": "a URL", "upload": "an upload", "generated": "a prompt"}
MAX_OPS = 25


def _title_from(name: str) -> str:
    stem = Path(name or "model").stem
    stem = re.sub(r"[_]+", " ", stem).strip()
    return stem[:1].upper() + stem[1:] if stem else "Model"


def _kind(name: str) -> str:
    ext = Path(name).suffix.lower().lstrip(".")
    return {"stl": "stl", "3mf": "3mf", "obj": "obj", "step": "step", "stp": "step", "scad": "scad",
            "forma": "forma"}.get(ext, ext)


class ModelLibrary:
    def __init__(self, config, bus=None, services=None, sources: Sources | None = None):
        self.config = config
        self.bus = bus
        self.services = services
        self.root = config.data / "models"
        self.root.mkdir(parents=True, exist_ok=True)
        self.tmp = config.data / "tmp"
        self.tmp.mkdir(parents=True, exist_ok=True)
        self.sources = sources or Sources(config)
        self._locks: dict[str, asyncio.Lock] = {}
        self._gen_sem: asyncio.Semaphore | None = None
        self._tasks: set[asyncio.Task] = set()
        self._ai = None

    # ---- lifecycle -------------------------------------------------------------------------------
    async def start(self) -> None:
        for p in self.tmp.glob("forge-*"):
            shutil.rmtree(p, ignore_errors=True)

    async def stop(self) -> None:
        for t in list(self._tasks):
            t.cancel()
        await self.sources.aclose()

    @property
    def ai(self):
        ai = getattr(self.services, "ai", None) if self.services is not None else None
        if ai is None:
            if self._ai is None:
                from ..ai import AI
                self._ai = AI(self.config)
            ai = self._ai
        return ai

    @property
    def bed(self) -> tuple[float, float, float]:
        b = self.config.printer.bed
        return (float(b.x), float(b.y), float(b.z))

    def _publish(self, type: str, data) -> None:
        if self.bus is not None:
            self.bus.publish(type, data)

    def _lock(self, model_id: str) -> asyncio.Lock:
        return self._locks.setdefault(model_id, asyncio.Lock())

    def spawn(self, coro) -> asyncio.Task:
        """Run a coroutine in the background, keeping a reference and logging failures."""
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)

        def done(t: asyncio.Task) -> None:
            self._tasks.discard(t)
            if not t.cancelled() and t.exception() is not None:
                log.warning("background model task failed: %s", t.exception())
        task.add_done_callback(done)
        return task

    def workdir(self) -> tempfile.TemporaryDirectory:
        return tempfile.TemporaryDirectory(prefix="forge-", dir=self.tmp)

    # ---- reading ---------------------------------------------------------------------------------
    def dir(self, model_id: str) -> Path:
        if not isinstance(model_id, str) or not _ID_RE.match(model_id):
            raise NotFound(f"model {model_id} not found")
        d = self.root / model_id
        if not (d / "meta.json").exists():
            raise NotFound(f"model {model_id} not found")
        return d

    def get(self, model_id: str) -> dict:
        meta = read_json(self.dir(model_id) / "meta.json")
        if not meta:
            raise NotFound(f"model {model_id} not found")
        return meta

    def exists(self, model_id: str) -> bool:
        try:
            self.dir(model_id)
            return True
        except NotFound:
            return False

    def list(self) -> list[dict]:
        out = []
        for d in self.root.iterdir() if self.root.exists() else []:
            meta = read_json(d / "meta.json")
            if meta:
                out.append(meta)
        out.sort(key=lambda m: m.get("created_at") or 0, reverse=True)
        return out

    def current_file(self, model_id: str) -> Path:
        meta = self.get(model_id)
        return self.dir(model_id) / meta["versions"][-1]["file"]

    def load_bodies(self, model_id: str) -> list[Body]:
        meta = self.get(model_id)
        return self._load_version(self.dir(model_id), meta, meta["versions"][-1])

    @staticmethod
    def _load_version(d: Path, meta: dict, version: dict) -> list[Body]:
        bodies = meshmod.load(d / version["file"], version["file"])
        if len(bodies) == 1 and not version["file"].endswith(".3mf"):  # STL/OBJ: name it after the model
            bodies[0].name = Path(meta.get("original_name") or "").stem or meta.get("title") or "model"
        return bodies

    def glb_path(self, model_id: str) -> Path:
        d = self.dir(model_id)
        p = d / "current.glb"
        if not p.exists():
            self._rebuild_derived(model_id)
        return p

    def thumb_path(self, model_id: str) -> Path:
        d = self.dir(model_id)
        p = d / "thumb.png"
        if not p.exists():
            self._rebuild_derived(model_id)
        return p

    def stl_path(self, model_id: str) -> Path:
        """STL of the current version (cached; rebuilt after every version change)."""
        d = self.dir(model_id)
        p = d / "current.stl"
        if not p.exists():
            cur = self.current_file(model_id)
            if cur.suffix.lower() == ".stl":
                shutil.copyfile(cur, p)
            else:
                meshmod.export_stl(self.load_bodies(model_id), p)
        return p

    def plate_bodies(self, model_id: str, part_ids: list[str] | None = None) -> list[Body]:
        """Bodies of the current version arranged for printing (see `plate`); only these parts, when given."""
        bodies = self.load_bodies(model_id)
        if part_ids is not None:
            bodies = pick_parts(bodies, self.get(model_id).get("parts") or [], part_ids)
        return plate(bodies, self.bed)

    # ---- derived files -----------------------------------------------------------------------------
    def _derive(self, d: Path, bodies: list[Body], meta: dict, previous_parts: list[dict] | None) -> dict:
        pieces = partsmod.split(bodies)
        parts = partsmod.describe(pieces, previous_parts)
        partsmod.export_glb(pieces, parts, d / "current.glb")
        partsmod.thumbnail(pieces, d / "thumb.png")
        (d / "current.stl").unlink(missing_ok=True)
        meta["parts"] = parts
        meta["analysis"] = meshmod.analyze(bodies, self.bed)
        n = meta["version"]
        meta["thumbnail_url"] = f"/api/models/{meta['id']}/thumb.png?v={n}"
        meta["glb_url"] = f"/api/models/{meta['id']}/glb?v={n}"
        meta["files"] = self._files(d, meta)
        cur = meta["versions"][-1]
        meta["params"] = gen.parse_params(cur.get("script_kind") or "", (d / cur["script"]).read_text()) \
            if cur.get("script") and (d / cur["script"]).exists() else []
        meta["engine"] = gen.KIND_ENGINE.get(cur.get("script_kind") or "") if cur.get("script") else None
        meta["updated_at"] = time.time()
        return meta

    def _files(self, d: Path, meta: dict) -> list[dict]:
        names = []
        for v in meta["versions"]:
            for key in ("file", "script"):
                if v.get(key) and v[key] not in names:
                    names.append(v[key])
        names += [n for n in meta.get("extra_files", []) if n not in names]
        return [{"name": n, "kind": _kind(n)} for n in names if (d / n).exists()]

    def _rebuild_derived(self, model_id: str) -> dict:
        d = self.dir(model_id)
        meta = self.get(model_id)
        meta = self._derive(d, self.load_bodies(model_id), meta, meta.get("parts"))
        write_json(d / "meta.json", meta)
        return meta

    # ---- creating ----------------------------------------------------------------------------------
    def _new_model(self, record: dict, bodies: list[Body], original: Path | None, original_name: str,
                   script: tuple[str, str] | None = None) -> dict:
        """Create the model directory with v0 and its derived files (sync, worker thread)."""
        model_id = new_id("m")
        d = self.root / model_id
        d.mkdir(parents=True)
        try:
            if original is not None:
                ext = Path(original_name).suffix.lower()
                if ext not in meshmod.MODEL_EXTS:
                    ext = "." + (meshmod.detect_format(original, original_name) or "stl")
                v0 = d / f"v0{ext}"
                shutil.copyfile(original, v0)
            else:
                v0 = meshmod.save(bodies, d / "v0")
            version = {"n": 0, "op_summary": record.pop("op_summary"), "created_at": time.time(), "file": v0.name}
            if script:
                kind, text = script
                (d / f"v0.{kind}").write_text(text)
                version.update(script=f"v0.{kind}", script_kind=kind)
            now = time.time()
            meta = {
                "id": model_id, "title": "", "source": "upload", "source_url": "", "author": "", "license": "",
                "description": "", "created_at": now, "version": 0, "versions": [version], "files": [],
                "analysis": None, "parts": [], "thumbnail_url": "", "glb_url": "", **record,
            }
            meta = self._derive(d, bodies, meta, None)
            version["parts"] = meta["parts"]
            write_json(d / "meta.json", meta)
            return meta
        except BaseException:
            shutil.rmtree(d, ignore_errors=True)
            raise

    async def import_file(self, path: Path, filename: str, *, source: str = "upload", info: dict | None = None,
                          file_index: int | None = None) -> dict:
        """Import a local STL/3MF/OBJ (or a zip of them) as a new model."""
        info = dict(info or {})
        with self.workdir() as tmp:
            path, filename, others = await asyncio.to_thread(unpack, Path(path), filename, Path(tmp) / "unzipped",
                                                             file_index)
            bodies = await asyncio.to_thread(meshmod.load, path, filename)
            label = SOURCE_LABELS.get(source, source)
            record = {
                "title": (info.get("title") or _title_from(filename))[:200], "source": source,
                "source_url": info.get("source_url", ""), "source_id": info.get("source_id"),
                "author": info.get("author", ""), "license": info.get("license", ""),
                "description": info.get("description", ""), "original_name": filename,
                "op_summary": f"imported {filename} from {label}",
            }
            if others:
                record["other_files"] = others[:200]
            meta = await asyncio.to_thread(self._new_model, record, bodies, path, filename)
        self._publish("model.updated", meta)
        return meta

    async def import_source(self, source: str, source_id: str, file_index: int | None = None) -> dict:
        if file_index is None:
            return await self._import_whole(source, str(source_id))
        with self.workdir() as tmp:
            fetched = await self.sources.fetch(source, str(source_id), file_index, Path(tmp))
            info = {**fetched.info}
            meta = await self.import_file(fetched.path, fetched.filename, source=source, info=info)
        if fetched.others and not meta.get("other_files"):
            meta = await self._update_meta(meta["id"], {"other_files": fetched.others[:200]})
        return meta

    async def _import_whole(self, source: str, source_id: str) -> dict:
        """The complete design: all its files as one model, each file a part."""
        with self.workdir() as tmp:
            files, info, left, missing = await self.sources.fetch_all(source, source_id, Path(tmp))
            if len(files) == 1:
                meta = await self.import_file(*files[0], source=source, info=info)
            else:
                bodies, fits, bad = await asyncio.to_thread(assemble_files, files, self.bed)
                missing += bad
                names = [n for _, n in files if n not in bad]
                record = {
                    "title": (info.get("title") or names[0])[:200], "source": source,
                    "source_url": info.get("source_url", ""), "source_id": info.get("source_id"),
                    "author": info.get("author", ""), "license": info.get("license", ""),
                    "description": info.get("description", ""), "original_name": names[0],
                    "op_summary": f"imported {len(names)} files from {SOURCE_LABELS.get(source, source)}",
                    "kit": {"files": names, "arranged": "as designed" if fits else "side by side"},
                }
                meta = await asyncio.to_thread(self._new_model, record, bodies, None, "")
                self._publish("model.updated", meta)
        extra = {"complete": not missing}
        if missing:
            extra["missing_files"] = missing[:200]
        if left or missing:
            extra["other_files"] = (missing + left)[:200]
        return await self._update_meta(meta["id"], extra)

    async def import_url(self, url: str, file_index: int | None = None) -> dict:
        url = (url or "").strip()
        page = self.sources.page_source(url)
        if page:
            return await self.import_source(page[0], page[1], file_index)
        with self.workdir() as tmp:
            fetched = await self.sources.fetch_url(url, Path(tmp), file_index)
            meta = await self.import_file(fetched.path, fetched.filename, source="url", info=fetched.info)
        if fetched.others:
            meta = await self._update_meta(meta["id"], {"other_files": fetched.others[:200]})
        return meta

    async def _update_meta(self, model_id: str, fields: dict) -> dict:
        async with self._lock(model_id):
            d = self.dir(model_id)
            meta = self.get(model_id)
            meta.update(fields)
            write_json(d / "meta.json", meta)
        self._publish("model.updated", meta)
        return meta

    # ---- generation ----------------------------------------------------------------------------------
    def _sem(self) -> asyncio.Semaphore:
        if self._gen_sem is None:
            self._gen_sem = asyncio.Semaphore(2)
        return self._gen_sem

    def _preview_images(self, res: gen.EvalResult) -> list[bytes]:
        bodies = meshmod.load(res.mesh, res.mesh.name)
        meshes = [b.mesh for b in bodies]
        return [to_jpeg(render(meshes, size=(512, 384), view=v, grid=False)) for v in ("iso", "front")]

    async def _run_script(self, engine, script: str, workdir: Path, *, request: str = "", use_ai: bool,
                          check: bool) -> tuple[gen.BuildResult, list[Body]]:
        res = await gen.build(engine, script, workdir, ai=self.ai if use_ai else None, request=request,
                              bed=self.bed, max_fix=gen.MAX_FIX_ROUNDS if use_ai else 0, check=check,
                              preview_images=self._preview_images)
        bodies = await asyncio.to_thread(meshmod.load, res.result.mesh, res.result.mesh.name)
        lo, _ = meshmod.bounds(bodies)
        if abs(lo[2]) > 1e-6:  # rest generated models on the bed
            bodies = meshmod._translate(bodies, [0.0, 0.0, -lo[2]])
        return res, bodies

    async def generate(self, prompt: str | None = None, *, engine: str | None = None, script: str | None = None,
                       title: str | None = None) -> dict:
        """Text -> model with Forma (default when installed) or OpenSCAD. With `script` the caller's
        own Forma-Pipe/OpenSCAD source is evaluated directly (no LLM)."""
        prompt = (prompt or "").strip()
        if not prompt and not script:
            raise InvalidRequest("give a prompt or a script")
        eng = gen.engine_for(engine)
        use_ai = script is None
        if use_ai and not self.ai.available:
            raise Unavailable("no AI is configured; pass a script to evaluate instead")
        async with self._sem():
            with self.workdir() as tmp:
                work = Path(tmp)
                desc = ""
                if script is None:
                    gtitle, desc, script = await gen.write_script(self.ai, eng, prompt, self.bed)
                    title = title or gtitle
                res, bodies = await self._run_script(eng, script, work, request=prompt, use_ai=use_ai, check=use_ai)
                record = {
                    "title": (title or (prompt[:60] if prompt else f"{eng.name.capitalize()} model")).strip(),
                    "source": "generated", "description": desc or prompt, "prompt": prompt, "author": "Forge",
                    "generation": {"engine": eng.name, "rounds": res.rounds, "findings": res.notes[:20]},
                    "op_summary": f"generated with {eng.name}" + (f": {prompt[:80]}" if prompt else " from a script"),
                }
                meta = await asyncio.to_thread(self._new_model, record, bodies, None, "", (eng.kind, res.script))
        self._publish("model.updated", meta)
        return meta

    # ---- editing -------------------------------------------------------------------------------------
    async def transform(self, model_id: str, ops: list[dict]) -> dict:
        """Apply ops in order as ONE new version."""
        if not isinstance(ops, list) or not ops:
            raise InvalidRequest("ops must be a non-empty list")
        if len(ops) > MAX_OPS:
            raise InvalidRequest(f"at most {MAX_OPS} ops per request")
        async with self._lock(model_id):
            d = self.dir(model_id)
            meta = self.get(model_id)
            cur = meta["versions"][-1]
            bodies = await asyncio.to_thread(self.load_bodies, model_id)
            kind = cur.get("script_kind") if cur.get("script") else None
            script = (d / cur["script"]).read_text() if kind else None
            summaries, notes = [], []
            for op in ops:
                name = op.get("op") if isinstance(op, dict) else None
                if name in ("set_param", "edit"):
                    if script is None:
                        raise InvalidRequest(f"{name} needs a generated model whose current version is its script "
                                             "(undo the mesh edits first)")
                    eng = gen.engine_for(gen.KIND_ENGINE[kind])
                    with self.workdir() as tmp:
                        if name == "set_param":
                            pname = str(op.get("name") or "")
                            script, old, new = gen.set_param(kind, script, pname, op.get("value"))
                            res, bodies = await self._run_script(eng, script, Path(tmp), use_ai=False, check=False)
                            summaries.append(f"set {pname} {old} → {new}")
                        else:
                            instruction = str(op.get("instruction") or "").strip()
                            if not instruction:
                                raise InvalidRequest("edit needs an instruction")
                            if not self.ai.available:
                                raise Unavailable("no AI is configured for edits")
                            edited = await gen.edit_script(self.ai, eng, script, instruction, self.bed)
                            res, bodies = await self._run_script(eng, edited, Path(tmp), request=instruction,
                                                                 use_ai=True, check=False)
                            script = res.script
                            summaries.append(f"edit: {instruction[:80]}")
                        notes += res.notes
                else:
                    bodies, summary = await asyncio.to_thread(meshmod.apply_op, bodies, op, self.bed)
                    summaries.append(summary)
                    script = None
            meta = await asyncio.to_thread(self._commit, model_id, meta, bodies, "; ".join(summaries),
                                           (kind, script) if script is not None else None, notes)
        self._publish("model.updated", meta)
        return meta

    def _commit(self, model_id: str, meta: dict, bodies: list[Body], summary: str,
                script: tuple[str, str] | None, notes: list[str]) -> dict:
        d = self.dir(model_id)
        n = meta["versions"][-1]["n"] + 1
        for old in d.glob(f"v{n}.*"):  # leftovers of an undone version with the same number
            old.unlink()
        path = meshmod.save(bodies, d / f"v{n}")
        version = {"n": n, "op_summary": summary, "created_at": time.time(), "file": path.name}
        if script:
            kind, text = script
            (d / f"v{n}.{kind}").write_text(text)
            version.update(script=f"v{n}.{kind}", script_kind=kind)
        if notes:
            version["notes"] = notes[:20]
        meta["versions"].append(version)
        meta["version"] = n
        meta = self._derive(d, bodies, meta, meta.get("parts"))
        version["parts"] = meta["parts"]
        write_json(d / "meta.json", meta)
        return meta

    async def undo(self, model_id: str) -> dict:
        async with self._lock(model_id):
            d = self.dir(model_id)
            meta = self.get(model_id)
            if len(meta["versions"]) <= 1:
                raise Conflict("nothing to undo (this is the original)")

            def work() -> dict:
                last = meta["versions"].pop()
                for key in ("file", "script"):
                    if last.get(key):
                        (d / last[key]).unlink(missing_ok=True)
                prev = meta["versions"][-1]
                meta["version"] = prev["n"]
                bodies = self._load_version(d, meta, prev)
                out = self._derive(d, bodies, meta, prev.get("parts"))
                write_json(d / "meta.json", out)
                return out

            meta = await asyncio.to_thread(work)
        self._publish("model.updated", meta)
        return meta

    async def delete(self, model_id: str) -> None:
        async with self._lock(model_id):
            d = self.dir(model_id)
            await asyncio.to_thread(shutil.rmtree, d)
        self._locks.pop(model_id, None)

    async def analysis(self, model_id: str) -> dict:
        meta = self.get(model_id)
        if meta.get("analysis"):
            return meta["analysis"]
        async with self._lock(model_id):
            meta = await asyncio.to_thread(self._rebuild_derived, model_id)
        return meta["analysis"]

    async def explain_parts(self, model_id: str) -> list[dict]:
        """Name and explain the parts (vision model; generic text without AI). Publishes
        `model.parts` and `model.updated`."""
        meta = self.get(model_id)
        version = meta["version"]
        bodies = await asyncio.to_thread(self.load_bodies, model_id)
        pieces = await asyncio.to_thread(partsmod.split, bodies)
        parts = meta.get("parts") or []
        if len(parts) != len(pieces):
            parts = partsmod.describe(pieces, None)
        explained = await partsmod.explain(self.ai, meta, pieces, parts)
        async with self._lock(model_id):
            meta = self.get(model_id)
            if meta["version"] == version:  # a newer version re-derives its own parts
                meta["parts"] = explained
                meta["versions"][-1]["parts"] = explained
                write_json(self.dir(model_id) / "meta.json", meta)
        self._publish("model.parts", {"model_id": model_id, "parts": explained})
        self._publish("model.updated", meta)
        return explained


def pick_parts(bodies: list[Body], parts: list[dict], ids: list[str]) -> list[Body]:
    """The bodies of these part ids. Parts are matched by their box, as equal parts may come out of
    the file in another order than they were listed in."""
    left = partsmod.split(bodies)
    kept: list[Body] = []
    for part in parts:
        box = np.array([part["bbox_mm"]["min"], part["bbox_mm"]["max"]])
        off = [float(np.abs(m.bounds - box).max()) for _, m in left]
        if not off or min(off) > 0.05:
            raise InvalidRequest(f"part {part['id']} is not in the model's file any more: slice the whole model")
        name, mesh = left.pop(off.index(min(off)))
        if part["id"] in ids:
            kept.append(Body(name or part["name"], mesh))
    if len(bodies) == 1 and len(kept) > 1:      # one file laid out by its designer: keep that layout
        return [Body(bodies[0].name, meshmod.combined(kept))]
    return kept


def plate(bodies: list[Body], bed=(235.0, 235.0, 270.0), gap: float = meshmod.GAP_MM) -> list[Body]:
    """Lay a model out for printing: bodies that touch or overlap form one printed object; every
    object is dropped onto the bed; when there are several, they are placed in rows. A single
    object keeps its XY position (the slicer centres it)."""
    if len(bodies) <= 1:
        return meshmod._rest_at(bodies, 0.0) if bodies else bodies
    groups = _contact_groups(bodies)
    objs = []
    for g in groups:
        objs.append(meshmod._rest_at([bodies[i] for i in g], 0.0))
    if len(objs) == 1:
        return objs[0]
    # shelf packing in rows along +X, rows stacked along +Y, biggest footprint first
    objs.sort(key=lambda o: -float(np.prod((meshmod.bounds(o)[1] - meshmod.bounds(o)[0])[:2])))
    placed: list[Body] = []
    x = y = row_h = 0.0
    width = max(bed[0], max(float(meshmod.bounds(o)[1][0] - meshmod.bounds(o)[0][0]) for o in objs))
    for o in objs:
        lo, hi = meshmod.bounds(o)
        w, h = float(hi[0] - lo[0]), float(hi[1] - lo[1])
        if x > 0 and x + w > width:
            x, y, row_h = 0.0, y + row_h + gap, 0.0
        placed += meshmod._translate(o, [x - lo[0], y - lo[1], 0.0])
        x += w + gap
        row_h = max(row_h, h)
    return placed


def assemble_files(files: list[tuple[Path, str]], bed) -> tuple[list[Body], bool, list[str]]:
    """All files of a design as the bodies of one model: -> (bodies, whether they fit together as they are,
    names that could not be read). Files that share the designer's coordinates stay where they are; files
    that lie on top of each other were each saved for printing and are laid out side by side."""
    groups, bad, error = [], [], None
    for path, name in files:
        try:
            groups.append((Path(name).stem, meshmod.load(path, name)))
        except InvalidRequest as exc:
            bad.append(name)
            error = exc
    if not groups:
        raise error
    if sum(len(b.mesh.faces) for _, g in groups for b in g) > meshmod.MAX_FACES:
        raise InvalidRequest("the files have too many triangles together; import them one by one")
    # Loose or jointed pieces inside a file stay pieces, as when it is imported alone.
    split = [[Body(stem if len(p) == 1 else f"{stem} {k + 1}", m) for k, (_, m) in enumerate(p)]
             for stem, g in groups for p in [partsmod.split(g)]]
    if sum(map(len, split)) > partsmod.MAX_PARTS:
        split = [[Body(stem, meshmod.combined(g))] for stem, g in groups]
    fits = _fit_as_they_are(split)
    if not fits:
        split = _rows([meshmod._rest_at(g, 0.0) for g in split], bed[0])
    return [b for g in split for b in g], fits, bad


def _fit_as_they_are(groups: list[list[Body]]) -> bool:
    boxes = [meshmod.bounds(g) for g in groups]
    solids: dict[int, object] = {}

    def solid(i: int):
        if i not in solids:
            try:
                mf = meshmod.manifold(meshmod.combined(groups[i]))      # not repaired, which takes seconds a file
                solids[i] = mf if mf.status() == meshmod.m3.Error.NoError and mf.volume() > 0 else None
            except Exception:  # noqa: BLE001 - an open mesh is an error or a status, by manifold3d version
                solids[i] = None                                         # it is judged by its box
        return solids[i]

    # A shell inside a shell is part of a large design; files saved for printing all lie on top of each other.
    near, deep = {0}, 0
    for i, (alo, ahi) in enumerate(boxes):
        for j in range(i + 1, len(boxes)):
            blo, bhi = boxes[j]
            common = np.minimum(ahi, bhi) - np.maximum(alo, blo)
            if (common <= 0).any():
                continue
            a, b = solid(i), solid(j)
            if a is None or b is None:
                deep += bool(np.prod(common) > 0.5 * min(np.prod(ahi - alo), np.prod(bhi - blo)))
            else:
                deep += bool((a ^ b).volume() > 0.03 * min(a.volume(), b.volume()))
            if deep > len(boxes) // 8:
                return False
    # In one design everything is next to something else.
    todo = [0]
    while todo:
        alo, ahi = boxes[todo.pop()]
        for j, (blo, bhi) in enumerate(boxes):
            room = max(5.0, 0.15 * float(max(np.max(ahi - alo), np.max(bhi - blo))))
            if j not in near and (np.maximum(alo, blo) - np.minimum(ahi, bhi) < room).all():
                near.add(j)
                todo.append(j)
    return len(near) == len(boxes)


def _rows(objs: list[list[Body]], width: float, gap: float = meshmod.GAP_MM) -> list[list[Body]]:
    """Shelf packing in rows along +X, rows stacked along +Y, biggest footprint first; about square at least."""
    size = [meshmod.bounds(o)[1] - meshmod.bounds(o)[0] for o in objs]
    order = sorted(range(len(objs)), key=lambda i: -float(size[i][0] * size[i][1]))
    width = max(width, max(float(s[0]) for s in size), 1.2 * float(sum((s[0] + gap) * (s[1] + gap) for s in size)) ** 0.5)
    placed: list[list[Body]] = []
    x = y = row_h = 0.0
    for i in order:
        lo, _ = meshmod.bounds(objs[i])
        w, h = float(size[i][0]), float(size[i][1])
        if x > 0 and x + w > width:
            x, y, row_h = 0.0, y + row_h + gap, 0.0
        placed.append(meshmod._translate(objs[i], [x - lo[0], y - lo[1], 0.0]))
        x += w + gap
        row_h = max(row_h, h)
    return placed


def _contact_groups(bodies: list[Body], tol: float = 0.05) -> list[list[int]]:
    """Indices of bodies grouped by contact (bounding boxes within `tol`, then a mesh gap test)."""
    n = len(bodies)
    parent = list(range(n))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    boxes = [b.mesh.bounds for b in bodies]
    manifolds: dict[int, object] = {}

    def mf(i: int):
        if i not in manifolds:
            try:
                manifolds[i] = meshmod.to_manifold(bodies[i].mesh)
            except Exception:  # noqa: BLE001 - open meshes: fall back to the bounding boxes
                manifolds[i] = None
        return manifolds[i]

    for i in range(n):
        for j in range(i + 1, n):
            (alo, ahi), (blo, bhi) = boxes[i], boxes[j]
            if (alo > bhi + tol).any() or (blo > ahi + tol).any():
                continue
            a, b = mf(i), mf(j)
            touching = True
            if a is not None and b is not None:
                try:
                    touching = a.min_gap(b, tol * 2) <= tol
                except Exception:  # noqa: BLE001
                    touching = True
            if touching:
                parent[find(i)] = find(j)
    groups: dict[int, list[int]] = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)
    return list(groups.values())


def create(config, bus, services) -> ModelLibrary:
    return ModelLibrary(config, bus, services)
