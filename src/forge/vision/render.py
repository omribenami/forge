"""Toolpath rendering: the judge's EXPECTED-shape reference and the simulator camera's frames.

The toolpath file is little-endian float32, 7 floats per extrusion segment: x0,y0,z0,x1,y1,z1,type
(1 outer wall, 2 inner wall, 3 infill, 4 solid infill, 5 top solid, 6 support, 7 skirt/brim,
8 bridge, 9 other). Segments are projected orthographically and splatted into an incremental
z-buffer, so a growing print costs only its newly printed segments. Inner walls and infill are
kept for the top two layers only: everything below is covered by the layers above.
"""
from __future__ import annotations

import bisect
import io
import math
import threading
import time
import zlib
from collections import OrderedDict
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SEG_FLOATS = 7
TYPE_SUPPORT = 6
_HIDDEN_TYPES = (2, 3, 4)              # inner walls, infill, solid infill: covered by later layers
_PART_TYPES = (1, 2, 3, 4, 5, 6, 8)    # types that bound the part (not skirt/brim/purge lines)
_CHUNK = 400_000                       # samples per splat pass: bounds peak memory
_MAX_SAMPLES = 2048                    # per segment
_DEPTH_LEVELS = (1 << 24) - 1
_Z_LEVELS = 4095

# Camera angle (azimuth from the plate's front toward +X, elevation) per camera `view` hint. The
# default is a high oblique view from the front-left, where bed cameras usually sit.
VIEWS: dict[str, tuple[float, float]] = {
    "top": (-15.0, 62.0),
    "front": (0.0, 18.0),
    "iso": (-45.0, 35.0),
    "": (-20.0, 55.0),
}


def view_angles(view: str | None) -> tuple[float, float]:
    return VIEWS.get(view or "", VIEWS[""])


def font(size: int) -> ImageFont.ImageFont:
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Pillow < 10.1 only has a fixed bitmap font
        return ImageFont.load_default()


def encode_jpeg(img: Image.Image, quality: int = 88) -> bytes:
    out = io.BytesIO()
    img.convert("RGB").save(out, "JPEG", quality=quality)
    return out.getvalue()


# ---------------------------------------------------------------------------------------------
# toolpath data

def load_toolpath(path: Path) -> np.ndarray | None:
    """(N, 7) float32 segments, or None when the file is missing or empty."""
    try:
        flat = np.fromfile(path, dtype="<f4")
    except (OSError, ValueError):
        return None
    n = flat.size // SEG_FLOATS
    if n == 0:
        return None
    return flat[: n * SEG_FLOATS].reshape(n, SEG_FLOATS)


class ToolpathCache:
    """Small LRU of loaded toolpaths keyed by path + mtime + size."""

    def __init__(self, size: int = 2):
        self.size = size
        self._items: OrderedDict[tuple, np.ndarray] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, path: Path | None) -> np.ndarray | None:
        if path is None:
            return None
        try:
            st = path.stat()
        except OSError:
            return None
        key = (str(path), st.st_mtime_ns, st.st_size)
        with self._lock:
            if key in self._items:
                self._items.move_to_end(key)
                return self._items[key]
        segs = load_toolpath(path)
        if segs is not None:
            with self._lock:
                self._items[key] = segs
                while len(self._items) > self.size:
                    self._items.popitem(last=False)
        return segs


def print_position(layers: list[dict] | None, n_segs: int, job: dict) -> tuple[int, int]:
    """(layer index, segments printed so far) for a JobState: from its current line when the layer
    table is known (exact, also mid-layer), else from its layer index, else from its progress."""
    if not layers:
        prog = min(1.0, max(0.0, float(job.get("progress") or 0.0)))
        return int(job.get("layer") or 0), int(round(prog * n_segs))
    line = job.get("line")
    if isinstance(line, (int, float)) and line > 0:
        starts = [int(layer.get("line_start", 0)) for layer in layers]
        i = max(0, bisect.bisect_right(starts, line) - 1)
        cur = layers[i]
        start = int(cur.get("line_start", 0))
        span = max(1, int(cur.get("line_end", start + 1)) - start)
        frac = min(1.0, max(0.0, (line - start) / span))
        end = int(cur.get("seg_start", 0)) + int(round(frac * int(cur.get("seg_count", 0))))
    else:
        i = min(len(layers) - 1, max(0, int(job.get("layer") or 0)))
        end = int(layers[i].get("seg_start", 0)) + int(layers[i].get("seg_count", 0))
    return i, max(0, min(end, n_segs))


def part_box(segs: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Bounding box of the part (skirt, brim and purge lines left out), from z=0, padded 3 mm."""
    sel = np.isin(segs[:, 6].astype(np.int64), _PART_TYPES)
    s = segs[sel] if sel.any() else segs
    lo = np.minimum(s[:, 0:3].min(0), s[:, 3:6].min(0)).astype(np.float64)
    hi = np.maximum(s[:, 0:3].max(0), s[:, 3:6].max(0)).astype(np.float64)
    lo[:2] -= 3.0
    hi[:2] += 3.0
    lo[2] = 0.0
    hi[2] = max(hi[2], 0.2)
    return lo, hi


def layer_height(layers: list[dict] | None, meta: dict | None = None) -> float:
    if layers and len(layers) > 2:
        d = np.diff(np.array([float(layer.get("z", 0.0)) for layer in layers]))
        d = d[d > 0.01]
        if d.size:
            return float(np.median(d))
    try:
        return float(((meta or {}).get("settings") or {}).get("layer_height") or 0.2)
    except (TypeError, ValueError):
        return 0.2


def box_toolpath(center: tuple[float, float], size: tuple[float, float, float],
                 layer_h: float = 0.3) -> tuple[np.ndarray, list[dict]]:
    """A synthetic box toolpath (two perimeters + diagonal infill per layer) and its layer table,
    100 G-code lines per layer. The simulator's placeholder part; also used by tests."""
    cx, cy = center
    sx, sy, sz = size
    segs: list[list[float]] = []
    layers: list[dict] = []
    for li in range(max(1, int(round(sz / layer_h)))):
        z = (li + 1) * layer_h
        start = len(segs)
        for inset, kind in ((0.0, 1.0), (0.45, 2.0)):
            x0, x1 = cx - sx / 2 + inset, cx + sx / 2 - inset
            y0, y1 = cy - sy / 2 + inset, cy + sy / 2 - inset
            pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]
            segs += [[ax, ay, z, bx, by, z, kind] for (ax, ay), (bx, by) in zip(pts, pts[1:])]
        x0, x1 = cx - sx / 2 + 0.9, cx + sx / 2 - 0.9
        y0, y1 = cy - sy / 2 + 0.9, cy + sy / 2 - 0.9
        d = -(y1 - y0)
        while d < x1 - x0:
            ax, ay = x0 + max(d, 0.0), y0 + max(-d, 0.0)
            run = min(x1 - ax, y1 - ay)
            if run > 0.5:
                if li % 2:
                    segs.append([ax, ay, z, ax + run, ay + run, z, 3.0])
                else:
                    segs.append([x0 + x1 - ax, ay, z, x0 + x1 - ax - run, ay + run, z, 3.0])
            d += 4.0
        layers.append({"z": round(z, 4), "line_start": li * 100 + 10, "line_end": li * 100 + 110,
                       "seg_start": start, "seg_count": len(segs) - start})
    return np.asarray(segs, dtype=np.float32), layers


# ---------------------------------------------------------------------------------------------
# projection + z-buffer

def view_matrix(az_deg: float, el_deg: float) -> np.ndarray:
    """3x3 matrix M: point @ M -> (screen x to the right, screen y up, depth toward the camera)."""
    az, el = math.radians(az_deg), math.radians(el_deg)
    right = (math.cos(az), math.sin(az), 0.0)
    up = (-math.sin(az) * math.sin(el), math.cos(az) * math.sin(el), math.cos(el))
    toward = (math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el))
    return np.array([right, up, toward], dtype=np.float64).T


def _corners(lo: np.ndarray, hi: np.ndarray) -> np.ndarray:
    return np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])


class Raster:
    """Orthographic z-buffer of toolpath segments for one camera angle, filled incrementally.

    Each pixel keeps its nearest sample as one int64: depth << 16 | height << 4 | segment type.
    The canvas is rendered at no more than `max_px_per_mm` (so layers stay solid) and scaled up
    to `size` when composed.
    """

    def __init__(self, segs: np.ndarray, *, size: tuple[int, int], view: tuple[float, float],
                 box: tuple[np.ndarray, np.ndarray], margin: float = 0.08, max_px_per_mm: float = 4.0):
        self.segs = segs
        self.size = (int(size[0]), int(size[1]))
        self.M = view_matrix(*view)
        lo, hi = np.asarray(box[0], np.float64), np.asarray(box[1], np.float64)
        proj = _corners(lo, hi) @ self.M
        smin, smax = proj.min(0), proj.max(0)
        w, h = self.size
        span = np.maximum(smax[:2] - smin[:2], 1e-3)
        scale = min(w * (1 - 2 * margin) / span[0], h * (1 - 2 * margin) / span[1])  # output px/mm
        self.k = min(1.0, max_px_per_mm / scale)
        self.cw, self.ch = max(8, int(round(w * self.k))), max(8, int(round(h * self.k)))
        self.s = scale * self.k
        cx, cy = (smin[0] + smax[0]) / 2, (smin[1] + smax[1]) / 2
        self.ox = self.cw / 2 - cx * self.s
        self.oy = self.ch / 2 + cy * self.s
        self.dmin, self.dspan = float(smin[2]), float(max(smax[2] - smin[2], 1e-3))
        self.zmax = float(max(hi[2], 1e-3))
        self.key = np.full(self.cw * self.ch, -1, dtype=np.int64)
        self.done = 0
        hidden = np.isin(segs[:, 6].astype(np.int64), _HIDDEN_TYPES) if len(segs) else np.zeros(0, bool)
        # a toolpath without (or with only) hidden types is unclassified: draw all of it
        self._shown = ~hidden if hidden.any() and not hidden.all() else np.ones(len(segs), bool)
        self._ghost: np.ndarray | None = None

    def project(self, pts: Any) -> np.ndarray:
        """mm points (N, 3) -> canvas (x px, y px, depth)."""
        p = np.atleast_2d(np.asarray(pts, dtype=np.float64)) @ self.M
        return np.stack([self.ox + p[:, 0] * self.s, self.oy - p[:, 1] * self.s, p[:, 2]], axis=1)

    def to_output(self, pts: Any) -> list[tuple[float, float]]:
        """mm points -> output image pixel coordinates."""
        c = self.project(pts)
        return [(float(x) / self.k, float(y) / self.k) for x, y in c[:, :2]]

    def advance(self, seg_end: int) -> None:
        """Make the z-buffer hold the visible part of segments [0, seg_end)."""
        seg_end = max(0, min(int(seg_end), len(self.segs)))
        if seg_end < self.done:
            self.key.fill(-1)
            self.done = 0
        if seg_end > self.done:
            sl = slice(self.done, seg_end)
            self._splat(self.segs[sl][self._shown[sl]], self.key)
            self.done = seg_end

    def ghost(self) -> np.ndarray:
        """Occupancy mask of the finished part."""
        if self._ghost is None:
            mask = np.zeros(self.cw * self.ch, dtype=bool)
            self._splat(self.segs[self._shown], mask)
            self._ghost = mask
        return self._ghost

    def planes(self, top_start: int | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """(valid, depth 0..1 with 1 nearest, height mm, type) of the canvas. Segments from
        `top_start` on (the top layers) are drawn completely, infill included."""
        key = self.key
        if top_start is not None and top_start < self.done:
            sl = slice(max(0, int(top_start)), self.done)
            extra = self.segs[sl][~self._shown[sl]]
            if len(extra):
                key = key.copy()
                self._splat(extra, key)
        key = key.reshape(self.ch, self.cw)
        valid = key >= 0
        depth = (key >> 16).astype(np.float32) / _DEPTH_LEVELS
        zmm = ((key >> 4) & _Z_LEVELS).astype(np.float32) * (self.zmax / _Z_LEVELS)
        return valid, depth, zmm, key & 15

    def _splat(self, segs: np.ndarray, target: np.ndarray) -> None:
        if len(segs) == 0:
            return
        m = self.M.astype(np.float32)
        a = segs[:, 0:3] @ m
        b = segs[:, 3:6] @ m
        s = np.float32(self.s)
        x0 = a[:, 0] * s + np.float32(self.ox)
        y0 = np.float32(self.oy) - a[:, 1] * s
        dx = (b[:, 0] - a[:, 0]) * s
        dy = (a[:, 1] - b[:, 1]) * s
        dscale = np.float32(_DEPTH_LEVELS / self.dspan)
        d0 = (a[:, 2] - np.float32(self.dmin)) * dscale
        dd = (b[:, 2] - a[:, 2]) * dscale
        zq = np.clip(np.maximum(segs[:, 2], segs[:, 5]) * (_Z_LEVELS / self.zmax), 0, _Z_LEVELS).astype(np.int64)
        low = (zq << 4) | (segs[:, 6].astype(np.int64) & 15)
        n = np.ceil(np.maximum(np.abs(dx), np.abs(dy))).astype(np.int64) + 1
        np.clip(n, 1, _MAX_SAMPLES, out=n)
        ends = np.cumsum(n)
        start, total = 0, len(segs)
        while start < total:
            base = int(ends[start - 1]) if start else 0
            stop = max(start + 1, int(np.searchsorted(ends, base + _CHUNK, side="right")))
            sl = slice(start, stop)
            self._splat_range(x0[sl], y0[sl], dx[sl], dy[sl], d0[sl], dd[sl], low[sl], n[sl], target)
            start = stop

    def _splat_range(self, x0, y0, dx, dy, d0, dd, low, n, target) -> None:
        rel = np.repeat(np.arange(len(n), dtype=np.int32), n)
        t = np.arange(int(n.sum()), dtype=np.float32)
        t -= np.repeat((np.cumsum(n) - n).astype(np.float32), n)
        t /= np.repeat(np.maximum(n - 1, 1).astype(np.float32), n)
        xf = dx[rel]
        xf *= t
        xf += x0[rel]
        yf = dy[rel]
        yf *= t
        yf += y0[rel]
        ok = (xf >= -0.5) & (xf < self.cw - 0.5) & (yf >= -0.5) & (yf < self.ch - 0.5)
        if not ok.any():
            return
        pix = (yf[ok] + 0.5).astype(np.int64) * self.cw + (xf[ok] + 0.5).astype(np.int64)
        if target.dtype == bool:
            target[pix] = True
            return
        rel = rel[ok]
        d = dd[rel] * t[ok] + d0[rel]
        np.clip(d, 0, _DEPTH_LEVELS, out=d)
        np.maximum.at(target, pix, (d.astype(np.int64) << 16) | low[rel])


def _paste_canvas(img: Image.Image, rgba: np.ndarray) -> None:
    layer = Image.fromarray(rgba, "RGBA")
    if layer.size != img.size:
        layer = layer.resize(img.size, Image.Resampling.BILINEAR)
    img.paste(layer, (0, 0), layer)


def _grid(draw: ImageDraw.ImageDraw, raster: Raster, lo: tuple[float, float], hi: tuple[float, float],
          step: float, color: tuple[int, int, int]) -> None:
    x = math.floor(lo[0] / step) * step
    while x <= hi[0] + 1e-6:
        draw.line(raster.to_output([[x, lo[1], 0.0], [x, hi[1], 0.0]]), fill=color, width=1)
        x += step
    y = math.floor(lo[1] / step) * step
    while y <= hi[1] + 1e-6:
        draw.line(raster.to_output([[lo[0], y, 0.0], [hi[0], y, 0.0]]), fill=color, width=1)
        y += step


def _top_start(layers: list[dict] | None, idx: int, done: int) -> int:
    """First segment of the layer below the current one (the top two layers draw in full)."""
    if layers:
        return int(layers[max(0, idx - 1)].get("seg_start", 0))
    return max(0, done - 4000)


# ---------------------------------------------------------------------------------------------
# EXPECTED-shape reference for the judge

class ExpectedRenderer:
    """'What should be on the plate now', rendered from a job's toolpath: the printed part solid
    (shaded by height, current layer orange) over a faint ghost of the finished part, on a grid
    of the plate. One incremental raster is cached per G-code and camera view."""

    def __init__(self, size: tuple[int, int] = (448, 448)):
        self.size = size
        self._toolpaths = ToolpathCache(2)
        self._rasters: OrderedDict[tuple, Raster] = OrderedDict()
        self._lock = threading.Lock()

    def render(self, toolpath: Path, layers: list[dict] | None, job: dict, *, view: str = "",
               meta: dict | None = None) -> tuple[bytes | None, dict]:
        """(JPEG, info); info: layer (1-based), layer_count, z, max_z, size_mm, center_mm."""
        segs = self._toolpaths.get(toolpath)
        if segs is None:
            return None, {}
        with self._lock:
            key = (str(toolpath), id(segs), view)
            raster = self._rasters.get(key)
            if raster is None:
                raster = Raster(segs, size=self.size, view=view_angles(view), box=part_box(segs))
                self._rasters[key] = raster
                while len(self._rasters) > 2:
                    self._rasters.popitem(last=False)
            self._rasters.move_to_end(key)
            idx, seg_end = print_position(layers, len(segs), job)
            raster.advance(seg_end)
            lh = layer_height(layers, meta)
            if layers:
                cur_z = float(layers[idx].get("z", 0.0)) if seg_end else 0.0
                count = len(layers)
            else:
                cur_z = float(segs[seg_end - 1, 5]) if seg_end else 0.0
                count = int(job.get("layer_count") or 0)
            lo, hi = part_box(segs)
            info = {"layer": idx + 1, "layer_count": count, "z": round(cur_z, 2), "max_z": round(float(hi[2]), 2),
                    "size_mm": [round(float(hi[0] - lo[0]) - 6, 1), round(float(hi[1] - lo[1]) - 6, 1),
                                round(float(hi[2]), 1)],
                    "center_mm": [round(float(lo[0] + hi[0]) / 2, 1), round(float(lo[1] + hi[1]) / 2, 1)]}
            planes = raster.planes(_top_start(layers, idx, raster.done))
            img = self._compose(raster, planes, cur_z if seg_end else None, lh, lo, hi, info)
        return encode_jpeg(img, 90), info

    @staticmethod
    def _compose(raster: Raster, planes, cur_z: float | None, lh: float, lo: np.ndarray, hi: np.ndarray,
                 info: dict) -> Image.Image:
        img = Image.new("RGB", raster.size, (246, 246, 248))
        draw = ImageDraw.Draw(img)
        extent = float(max(hi[0] - lo[0], hi[1] - lo[1]))
        step = next((s for s in (5, 10, 20, 50, 100) if extent / s <= 10), 100)
        _grid(draw, raster, (lo[0] - step, lo[1] - step), (hi[0] + step, hi[1] + step), step, (218, 220, 226))
        valid, depth, zmm, typ = planes
        rgba = np.zeros((raster.ch, raster.cw, 4), np.uint8)
        ghost = raster.ghost().reshape(raster.ch, raster.cw) & ~valid
        rgba[ghost] = (196, 200, 210, 255)
        if valid.any():
            hfrac = np.clip(zmm / max(float(hi[2]), 1e-3), 0, 1)[..., None]
            shade = (0.72 + 0.28 * depth)[..., None]
            col = (np.array([30, 62, 132.0]) + np.array([92, 112, 108.0]) * hfrac) * shade
            if cur_z is not None:
                band = valid & (zmm >= cur_z - 1.5 * max(lh, 0.05))
                col[band] = np.array([240, 118, 34.0]) * shade[band]
            sup = valid & (typ == TYPE_SUPPORT)
            col[sup] = np.array([40, 150, 120.0]) * shade[sup]   # green: grey would read as "not printed yet"
            rgba[valid, :3] = np.clip(col[valid], 0, 255).astype(np.uint8)
            rgba[valid, 3] = 255
        _paste_canvas(img, rgba)
        f = font(13)
        head = f"EXPECTED NOW  layer {info['layer']}/{info['layer_count'] or '?'}  z {info['z']:.1f} of {info['max_z']:.1f} mm"
        draw.text((8, 6), head, fill=(30, 30, 36), font=f)
        x, y = 8, raster.size[1] - 20
        for color, text in (((34, 70, 140), "printed"), ((240, 118, 34), "current layer"), ((36, 136, 108), "supports"),
                            ((196, 200, 210), "not printed yet")):
            draw.rectangle([x, y + 3, x + 10, y + 13], fill=color)
            draw.text((x + 14, y), text, fill=(40, 40, 48), font=f)
            x += 22 + int(draw.textlength(text, font=f))
        return img


# ---------------------------------------------------------------------------------------------
# simulator camera

class SimulatorScene:
    """Synthetic camera frames for the simulator backend and demos: a gold PEI plate seen from a
    high front-left camera, the part printed so far in blue, the hotend, and optional spaghetti
    (`failure` 0..1) to demo the watchdog. Without a toolpath a placeholder box grows with the
    job's progress."""

    FILAMENT = np.array([46.0, 92.0, 205.0])

    def __init__(self, bed: tuple[float, float, float] = (235.0, 235.0, 270.0),
                 size: tuple[int, int] = (800, 600), view: str = "top"):
        self.bed = bed
        self.size = size
        self.view = view
        self._toolpaths = ToolpathCache(1)
        self._raster: Raster | None = None
        self._raster_key: tuple | None = None
        self._placeholder: np.ndarray | None = None
        self._backdrop: tuple[Image.Image, np.ndarray, list[np.ndarray]] | None = None
        self._lock = threading.Lock()

    def render(self, job: dict | None, layers: list[dict] | None, toolpath: Path | None,
               failure: float = 0.0, now: float | None = None) -> bytes:
        with self._lock:
            return encode_jpeg(self._render(job, layers, toolpath, failure, now or time.time()), 85)

    def _render(self, job, layers, toolpath, failure, now) -> Image.Image:
        bx, by, _ = self.bed
        segs = self._toolpaths.get(toolpath) if (job and toolpath) else None
        if segs is None and job:
            if self._placeholder is None:
                self._placeholder = box_toolpath((bx / 2, by / 2), (30.0, 30.0, 24.0))[0]
            segs, layers = self._placeholder, None  # placeholder: grows with job progress
        top = max(60.0, float(segs[:, 5].max()) if segs is not None else 0.0)
        key = (id(segs), top)
        if self._raster is None or self._raster_key != key:
            empty = np.zeros((0, SEG_FLOATS), np.float32)
            self._raster = Raster(segs if segs is not None else empty, size=self.size, view=view_angles(self.view),
                                  box=(np.zeros(3), np.array([bx, by, top])), margin=0.04)
            self._raster_key = key
        raster = self._raster
        nozzle, idx = None, 0
        if segs is not None and job:
            idx, seg_end = print_position(layers, len(segs), job)
            raster.advance(seg_end)
            nozzle = segs[seg_end - 1, 3:6] if seg_end else segs[0, 0:3]
        else:
            raster.advance(0)

        backdrop, vignette, noise = self._static(raster)
        img = backdrop.copy()
        draw = ImageDraw.Draw(img)
        valid, depth, zmm, _ = raster.planes(_top_start(layers, idx, raster.done))
        if valid.any():
            banding = 1.0 + 0.05 * ((zmm / 0.3).astype(np.int64) % 2 * 2 - 1)
            shade = (0.55 + 0.25 * np.clip(zmm / top, 0, 1) + 0.2 * depth) * banding
            rgba = np.zeros((raster.ch, raster.cw, 4), np.uint8)
            rgba[valid, :3] = np.clip(self.FILAMENT * shade[valid][:, None], 0, 255).astype(np.uint8)
            rgba[valid, 3] = 255
            _paste_canvas(img, rgba)
        if failure > 0 and segs is not None and job:
            self._spaghetti(draw, raster, segs[: max(raster.done, 1)], nozzle, failure, str(job.get("id") or ""))
        if nozzle is not None:
            self._hotend(draw, raster, nozzle)
        arr = np.asarray(img, dtype=np.float32)
        arr += noise[int(now * 3) % len(noise)]
        arr *= vignette
        img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB").filter(ImageFilter.GaussianBlur(0.6))
        ImageDraw.Draw(img).text((12, 10), "SIM CAM  " + time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now)),
                                 fill=(235, 235, 235), font=font(16))
        return img

    def _static(self, raster: Raster) -> tuple[Image.Image, np.ndarray, list[np.ndarray]]:
        """Desk + plate backdrop, vignette and sensor noise frames (they never change)."""
        if self._backdrop is None:
            w, h = self.size
            bx, by, _ = self.bed
            rng = np.random.default_rng(7)
            yy = np.linspace(0, 1, h, dtype=np.float32)[:, None, None]
            desk = np.broadcast_to(np.array([92, 94, 100.0], np.float32) * (1 - 0.35 * yy), (h, w, 3))
            img = Image.fromarray(np.clip(desk, 0, 255).astype(np.uint8), "RGB")
            draw = ImageDraw.Draw(img)
            draw.polygon(raster.to_output([[-8, -8, -4], [bx + 8, -8, -4], [bx + 8, by + 8, -4], [-8, by + 8, -4]]),
                         fill=(24, 24, 28))
            mask = Image.new("L", self.size, 0)
            ImageDraw.Draw(mask).polygon(raster.to_output([[0, 0, 0], [bx, 0, 0], [bx, by, 0], [0, by, 0]]), fill=255)
            gold = np.clip(np.array([176, 142, 66.0]) + rng.normal(0, 18, (h, w, 1)), 0, 255).astype(np.uint8)
            img.paste(Image.fromarray(gold, "RGB"), (0, 0), mask)
            cy, cx = np.mgrid[0:h, 0:w].astype(np.float32)
            r2 = ((cx - w / 2) / (w / 2)) ** 2 + ((cy - h / 2) / (h / 2)) ** 2
            vignette = (1.0 - 0.22 * np.clip(r2, 0, 1.6))[..., None]
            noise = [rng.normal(0, 4.0, (h, w, 3)).astype(np.float32) for _ in range(3)]
            self._backdrop = (img, vignette, noise)
        return self._backdrop

    @staticmethod
    def _hotend(draw: ImageDraw.ImageDraw, raster: Raster, tip: np.ndarray) -> None:
        x, y, z = (float(v) for v in tip)
        draw.polygon(raster.to_output([[x, y, z], [x - 3, y, z + 5], [x + 3, y, z + 5]]), fill=(196, 150, 60))
        draw.polygon(raster.to_output([[x - 8, y - 5, z + 5], [x + 8, y - 5, z + 5], [x + 8, y + 5, z + 14],
                                       [x - 8, y + 5, z + 14]]), fill=(170, 172, 178))

    def _spaghetti(self, draw: ImageDraw.ImageDraw, raster: Raster, printed: np.ndarray,
                   nozzle: np.ndarray | None, level: float, seed: str) -> None:
        """Tangled loose strands around the top of the part and across the plate."""
        rng = np.random.default_rng(zlib.crc32(seed.encode()))
        anchor = np.asarray(nozzle if nozzle is not None else printed[-1, 3:6], dtype=np.float64)
        span = float(max(np.ptp(printed[:, [0, 3]]), np.ptp(printed[:, [1, 4]]), 10.0))
        for i in range(int(14 + 70 * min(1.0, level))):
            p = anchor + np.array([rng.normal(0, span * 0.35), rng.normal(0, span * 0.35), rng.uniform(-2, 4)])
            heading = rng.uniform(0, 2 * math.pi)
            pts = []
            for _ in range(int(rng.integers(25, 90))):
                heading += rng.normal(0, 0.55)
                step = rng.uniform(0.8, 2.2)
                p = p + np.array([math.cos(heading) * step, math.sin(heading) * step, rng.normal(-0.08, 0.5)])
                p[2] = max(0.2, p[2])
                pts.append(p.copy())
            col = tuple(int(c) for c in np.clip(self.FILAMENT * rng.uniform(0.75, 1.25), 0, 255))
            draw.line(raster.to_output(np.array(pts)), fill=col, width=2 if i % 3 else 3, joint="curve")
