"""PrusaSlicer CLI wrapper.

A model's current version is laid out for printing (touching bodies print as one object, the
rest are placed side by side on the bed), written as one STL and sliced with
`prusa-slicer --export-gcode --load <profile>.ini [overrides] --center X,Y -o out.gcode in.stl`.
Profiles are PrusaSlicer .ini files in `config.slicer.profiles_dir` (default `biqu-b1`).
Progress comes from PrusaSlicer's "NN => message" status lines, with a time-based estimate in
between; the result goes into the GcodeStore and is announced with `slice.done`.
"""
from __future__ import annotations

import asyncio
import logging
import re
import shutil
import tempfile
import time
from pathlib import Path

from . import mesh as meshmod
from .errors import InvalidRequest, NotFound, Unavailable, UpstreamError

log = logging.getLogger(__name__)

_STATUS = re.compile(r"^\s*(\d{1,3})\s*=>\s*(.+?)\s*$")
_PATH = re.compile(r"\s*(?:to\s+)?/\S+")
_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
TIMEOUT_S = 30 * 60
OVERRIDE_KEYS = {"layer_height", "infill_percent", "supports", "brim", "nozzle_temp", "bed_temp", "scale"}
MARGIN_MM = 5         # kept free around a model scaled to fill the bed, besides the brim
BRIM_MM = 5


class SlicerError(UpstreamError):
    pass


def read_ini(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in path.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith(("#", ";", "[")) or "=" not in line:
            continue
        k, _, v = line.partition("=")
        out[k.strip()] = v.strip()
    return out


def bed_center(ini: dict[str, str], fallback: tuple[float, float]) -> tuple[float, float]:
    """Centre of the profile's `bed_shape` (e.g. 5x0,240x0,240x235,5x235), else the fallback."""
    pts = re.findall(r"(-?[\d.]+)x(-?[\d.]+)", ini.get("bed_shape", ""))
    if len(pts) < 3:
        return fallback
    xs = [float(x) for x, _ in pts]
    ys = [float(y) for _, y in pts]
    return ((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2)


def override_args(overrides: dict | None) -> tuple[list[str], dict]:
    """CLI options for the contract's slice overrides -> (args, settings for the GcodeFile)."""
    o = {k: v for k, v in (overrides or {}).items() if v is not None}
    unknown = set(o) - OVERRIDE_KEYS
    if unknown:
        raise InvalidRequest(f"unknown slice overrides: {', '.join(sorted(unknown))} "
                             f"(allowed: {', '.join(sorted(OVERRIDE_KEYS))})")

    def num(key: str, lo: float, hi: float) -> float:
        try:
            v = float(o[key])
        except (TypeError, ValueError):
            raise InvalidRequest(f"{key} must be a number") from None
        if not lo <= v <= hi:
            raise InvalidRequest(f"{key} must be between {lo:g} and {hi:g}")
        return v

    args: list[str] = []
    settings: dict = {}
    if "layer_height" in o:
        v = num("layer_height", 0.04, 1.0)
        args += ["--layer-height", f"{v:g}"]
        settings["layer_height"] = v
    if "infill_percent" in o:
        v = num("infill_percent", 0, 100)
        args += ["--fill-density", f"{v:g}%"]
        settings["infill"] = v
    if "supports" in o:
        on = bool(o["supports"])
        args += ["--support-material", "--support-material-auto"] if on else ["--no-support-material"]
        settings["supports"] = on
    if "brim" in o:
        on = bool(o["brim"])
        args += ["--brim-width", str(BRIM_MM) if on else "0"]
        settings["brim"] = on
    if "nozzle_temp" in o:
        v = num("nozzle_temp", 150, 320)
        args += ["--temperature", f"{v:g}", "--first-layer-temperature", f"{v:g}"]
        settings["nozzle_temp"] = v
    if "scale" in o and o["scale"] != "fit":      # "fit" becomes a number once the size is known
        v = num("scale", 0.01, 100)
        args += ["--scale", f"{v:.5g}"]
        settings["scale"] = v
    if "bed_temp" in o:
        v = num("bed_temp", 0, 130)
        args += ["--bed-temperature", f"{v:g}", "--first-layer-bed-temperature", f"{v:g}"]
        settings["bed_temp"] = v
    return args, settings


class Slicer:
    def __init__(self, config, bus=None, services=None):
        self.config = config
        self.bus = bus
        self.services = services
        self._sem: asyncio.Semaphore | None = None
        self._tasks: set[asyncio.Task] = set()

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        for t in list(self._tasks):
            t.cancel()

    # ---- binary and profiles ---------------------------------------------------------------------
    @property
    def binary(self) -> str | None:
        b = self.config.slicer.binary
        if "/" in b:
            p = self.config.resolve(b)
            return str(p) if p.exists() else None
        return shutil.which(b)

    @property
    def available(self) -> bool:
        return self.binary is not None

    def profile_dirs(self) -> list[Path]:
        rel = self.config.slicer.profiles_dir
        cands = [self.config.resolve(rel), Path.cwd() / rel, Path(__file__).resolve().parents[3] / "profiles"]
        out = []
        for c in cands:
            if c.is_dir() and c.resolve() not in [o.resolve() for o in out]:
                out.append(c)
        return out

    def _profile_files(self) -> dict[str, Path]:
        files: dict[str, Path] = {}
        for d in self.profile_dirs():
            for p in sorted(d.glob("*.ini")):
                files.setdefault(p.stem, p)
        return files

    def profiles(self) -> list[dict]:
        out = []
        default = self.config.slicer.default_profile
        for pid, path in self._profile_files().items():
            ini = read_ini(path)
            has = {k for k, keys in (("printer", ("bed_shape", "printer_settings_id", "nozzle_diameter")),
                                     ("print", ("layer_height", "perimeters", "fill_density")),
                                     ("filament", ("temperature", "filament_type")))
                   if any(x in ini for x in keys)}
            kind = "bundle" if len(has) == 3 else (next(iter(has)) if len(has) == 1 else "partial")
            out.append({
                "id": pid,
                "name": (ini.get("print_settings_id") or pid).strip('"'),
                "printer": (ini.get("printer_settings_id") or ini.get("printer_model") or "").strip('"'),
                "kind": kind,
                "default": pid == default,
                "layer_height": _float(ini.get("layer_height")),
                "nozzle_diameter": _float(ini.get("nozzle_diameter")),
                "filament_type": (ini.get("filament_type") or "").strip('"') or None,
            })
        out.sort(key=lambda p: (not p["default"], p["id"]))
        return out

    def profile_path(self, profile: str | None) -> tuple[str, Path]:
        pid = profile or self.config.slicer.default_profile
        if not _ID_RE.match(pid or ""):
            raise InvalidRequest("bad profile id")
        path = self._profile_files().get(pid)
        if path is None:
            raise NotFound(f"slicer profile {pid!r} not found")
        return pid, path

    # ---- slicing -----------------------------------------------------------------------------------
    def build_command(self, stl: Path, out: Path, profile_path: Path, overrides: dict | None) -> tuple[list[str], dict]:
        ini = read_ini(profile_path)
        bed = self.config.printer.bed
        cx, cy = bed_center(ini, (bed.x / 2, bed.y / 2))
        args, settings = override_args(overrides)
        cmd = [self.binary or self.config.slicer.binary, "--export-gcode", "--load", str(profile_path),
               *args, "--center", f"{cx:g},{cy:g}", "--output", str(out), str(stl)]
        return cmd, settings

    def fill_scale(self, size: list[float], brim: bool) -> float:
        """How much larger (or smaller) a model of this size becomes when it fills the printer's volume as it lies."""
        bed, edge = self.config.printer.bed, 2 * (MARGIN_MM + (BRIM_MM if brim else 0))
        room = (bed.x - edge, bed.y - edge, bed.z - MARGIN_MM)
        return int(min(r / max(s, 1e-3) for r, s in zip(room, size)) * 1000) / 1000

    def _publish(self, type: str, data) -> None:
        if self.bus is not None:
            self.bus.publish(type, data)

    def _progress(self, model_id: str, progress: float, message: str, **extra) -> None:
        self._publish("slice.progress", {"model_id": model_id, "progress": round(max(0.0, min(progress, 1.0)), 3),
                                         "message": message, **extra})

    def check(self, model_id: str, profile: str | None = None, overrides: dict | None = None,
              parts: list[str] | None = None):
        """Validate a slice request (raises NotFound / InvalidRequest / Unavailable)."""
        library = getattr(self.services, "library", None)
        store = getattr(self.services, "gcode", None)
        if library is None or store is None:
            raise Unavailable("model library or G-code store missing")
        meta = library.get(model_id)
        pid, ppath = self.profile_path(profile)
        override_args(overrides)
        if parts is not None:
            known = [p["id"] for p in meta.get("parts") or []]
            if not parts or set(parts) - set(known):
                raise InvalidRequest(f"parts must name parts of the model ({', '.join(known)})")
        if not self.available:
            raise Unavailable(f"slicer not installed ({self.config.slicer.binary})")
        return library, store, meta, pid, ppath

    def start_slice(self, model_id: str, profile: str | None = None, overrides: dict | None = None,
                    parts: list[str] | None = None) -> asyncio.Task:
        """Slice in the background (the API's 202 path). Failures are published, not raised."""
        task = asyncio.ensure_future(self.slice(model_id, profile, overrides, parts))
        self._tasks.add(task)

        def done(t: asyncio.Task) -> None:
            self._tasks.discard(t)
            if not t.cancelled() and t.exception() is not None:
                log.warning("slice of %s failed: %s", model_id, t.exception())
        task.add_done_callback(done)
        return task

    async def slice(self, model_id: str, profile: str | None = None, overrides: dict | None = None,
                    parts: list[str] | None = None) -> dict:
        """Slice the model's current version, or only these parts of it; returns the GcodeFile (also
        published as slice.done)."""
        library, store, meta, pid, ppath = self.check(model_id, profile, overrides, parts)
        if parts is not None:
            parts = [p["id"] for p in meta["parts"] if p["id"] in parts]
            if len(parts) == len(meta["parts"]):
                parts = None
        if self._sem is None:
            self._sem = asyncio.Semaphore(1)
        if self._sem.locked():
            self._progress(model_id, 0.0, "waiting for the slicer")
        try:
            async with self._sem:
                return await self._slice(library, store, meta, pid, ppath, overrides, parts)
        except Exception as exc:
            msg = str(exc) or type(exc).__name__
            self._progress(model_id, 0.0, f"failed: {msg}", error=msg)
            title = meta.get("title") or model_id
            self._publish("notice", {"level": "error", "text": f"Slicing {title} failed: {msg}"})
            raise

    async def _slice(self, library, store, meta: dict, pid: str, ppath: Path, overrides: dict | None,
                     parts: list[str] | None) -> dict:
        model_id = meta["id"]
        self._progress(model_id, 0.02, "preparing the model")
        tmp_root = self.config.data / "tmp"
        tmp_root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="forge-slice-", dir=tmp_root) as tmp:
            stl = Path(tmp) / "model.stl"
            out = Path(tmp) / "out.gcode"
            bodies = await asyncio.to_thread(library.plate_bodies, model_id, parts)
            await asyncio.to_thread(meshmod.export_stl, bodies, stl)
            if (overrides or {}).get("scale") == "fit":
                size = [float(v) for v in (await asyncio.to_thread(meshmod.combined, bodies)).extents]
                overrides = {**overrides, "scale": self.fill_scale(size, bool(overrides.get("brim")))}
            cmd, settings = self.build_command(stl, out, ppath, overrides)
            if parts is not None:
                settings["parts"] = parts
            log.info("slicing %s (%s): %s", model_id, ", ".join(parts) if parts else "all parts", " ".join(cmd))
            self._progress(model_id, 0.05, "slicing")
            output = await self._run(cmd, model_id)
            if not out.exists() or out.stat().st_size == 0:
                raise SlicerError("PrusaSlicer produced no G-code: " + _tail(output))
            self._progress(model_id, 0.96, "reading the G-code")
            name = re.sub(r"[^\w .()-]+", "_", meta.get("title") or model_id).strip()[:80] or model_id
            gfile = await asyncio.to_thread(store.add_file, out, f"{name}.gcode", model_id,
                                            {"profile": pid, **settings}, move=True, profile=pid)
        self._progress(model_id, 1.0, "done", gcode_id=gfile["id"])
        self._publish("slice.done", gfile)
        return gfile

    async def _run(self, cmd: list[str], model_id: str) -> str:
        proc = await asyncio.create_subprocess_exec(*cmd, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.STDOUT)
        lines: list[str] = []
        state = {"progress": 0.05, "message": "slicing", "changed": time.monotonic()}
        started = time.monotonic()

        async def reader() -> None:
            assert proc.stdout is not None
            async for raw in proc.stdout:
                line = raw.decode("utf-8", "replace").rstrip()
                if not line:
                    continue
                lines.append(line)
                del lines[:-200]
                m = _STATUS.match(line)
                if m:
                    p = 0.05 + 0.9 * min(int(m.group(1)), 100) / 100
                    msg = _PATH.sub("", m.group(2)).strip()  # no server paths in events
                    if p >= state["progress"]:
                        state.update(progress=p, message=msg, changed=time.monotonic())
                        self._progress(model_id, p, msg)

        async def ticker() -> None:  # time-based estimate between status lines
            while True:
                await asyncio.sleep(2.0)
                if time.monotonic() - state["changed"] >= 2.0:
                    elapsed = time.monotonic() - started
                    est = 0.05 + 0.85 * (1 - 2.718281828 ** (-elapsed / 45))
                    if est > state["progress"]:
                        state["progress"] = est
                        self._progress(model_id, est, state["message"])

        tick = asyncio.ensure_future(ticker())
        try:
            await asyncio.wait_for(asyncio.gather(reader(), proc.wait()), TIMEOUT_S)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            raise SlicerError(f"PrusaSlicer timed out after {TIMEOUT_S // 60} minutes") from None
        except asyncio.CancelledError:
            proc.kill()
            await proc.wait()
            raise
        finally:
            tick.cancel()
        output = "\n".join(lines)
        if proc.returncode != 0:
            raise SlicerError(f"PrusaSlicer failed (exit {proc.returncode}): {_tail(output)}")
        return output


def _tail(text: str, n: int = 600) -> str:
    text = (text or "").strip()
    return text if len(text) <= n else "…" + text[-n:]


def _float(v: str | None) -> float | None:
    try:
        return float(str(v).split(",")[0].strip().rstrip("%")) if v not in (None, "") else None
    except ValueError:
        return None


def create(config, bus, services) -> Slicer:
    return Slicer(config, bus, services)
