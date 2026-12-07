"""Software renderer for thumbnails and part views (no GPU).

A vectorised numpy z-buffer rasteriser (triangles bucketed by screen size, nearest hit per pixel
via `np.minimum.at` on a packed depth|triangle key), flat shading with a cyan rim light, edge
glow and scanlines on a dark background: the Forge "hologram" look.
"""
from __future__ import annotations

import functools
import io
import math

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HOLO = (40, 220, 255)
BG_TOP = (2, 7, 16)
BG_BOTTOM = (6, 20, 36)
GRID = (20, 70, 100)

_INF = np.uint64(np.iinfo(np.uint64).max)
_BUCKETS = np.array([1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024,
                     1536, 2048, 3072, 4096, 8192])

VIEWS = {  # name -> (yaw, pitch) degrees; yaw is measured from +X, camera at -Y for "front"
    "iso": (-55.0, 28.0), "front": (-90.0, 0.0), "back": (90.0, 0.0), "left": (180.0, 0.0),
    "right": (0.0, 0.0), "top": (-90.0, 90.0), "bottom": (-90.0, -90.0), "iso_back": (125.0, 28.0),
}


def view_basis(yaw: float, pitch: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(right, up, forward) unit vectors for a camera orbiting the target (Z up)."""
    y, p = math.radians(yaw), math.radians(pitch)
    d = np.array([math.cos(p) * math.cos(y), math.cos(p) * math.sin(y), math.sin(p)])  # target -> camera
    f = -d
    if abs(f[2]) > 0.999:
        r = np.array([1.0, 0.0, 0.0])
        u = np.array([0.0, 1.0, 0.0]) if f[2] < 0 else np.array([0.0, -1.0, 0.0])
        return r, u, f
    r = np.cross(f, [0.0, 0.0, 1.0])
    r /= np.linalg.norm(r)
    u = np.cross(r, f)
    return r, u, f


def rasterize(sx: np.ndarray, sy: np.ndarray, sd: np.ndarray, w: int, h: int,
              budget: int = 600_000) -> tuple[np.ndarray, np.ndarray]:
    """sx/sy/sd: (n, 3) screen x, y (pixels, origin top-left) and depth of each triangle's
    vertices. Returns (triangle index per pixel or -1, quantised depth per pixel), both (h*w,)."""
    zbuf = np.full(w * h, _INF, dtype=np.uint64)
    n = len(sx)
    if n == 0:
        return np.full(w * h, -1, np.int64), np.zeros(w * h, np.uint64)
    dmin = float(sd.min())
    q = (sd - dmin) * ((2 ** 31 - 2) / max(float(sd.max()) - dmin, 1e-12))
    x0 = np.ceil(sx.min(1) - 0.5).astype(np.int64)
    x1 = np.floor(sx.max(1) - 0.5).astype(np.int64)
    y0 = np.ceil(sy.min(1) - 0.5).astype(np.int64)
    y1 = np.floor(sy.max(1) - 0.5).astype(np.int64)
    area = (sx[:, 1] - sx[:, 0]) * (sy[:, 2] - sy[:, 0]) - (sy[:, 1] - sy[:, 0]) * (sx[:, 2] - sx[:, 0])
    ok = (x1 >= x0) & (y1 >= y0) & (x1 >= 0) & (y1 >= 0) & (x0 < w) & (y0 < h) & (np.abs(area) > 1e-12)
    np.clip(x0, 0, w - 1, out=x0)
    np.clip(x1, 0, w - 1, out=x1)
    np.clip(y0, 0, h - 1, out=y0)
    np.clip(y1, 0, h - 1, out=y1)
    idx = np.nonzero(ok)[0]
    if not len(idx):
        return np.full(w * h, -1, np.int64), np.zeros(w * h, np.uint64)
    size = np.maximum(x1[idx] - x0[idx], y1[idx] - y0[idx]) + 1
    bucket = np.searchsorted(_BUCKETS, size)
    inv_area = 1.0 / np.where(ok, area, 1.0)
    def batches():
        """(triangle indices, x offsets, y offsets): small triangles share an s*s sample grid,
        big ones (rare) get their exact bounding box."""
        for b in np.unique(bucket):
            tris = idx[bucket == b]
            s = int(_BUCKETS[b]) if b < len(_BUCKETS) else 1 << 30
            if s <= 64:
                oy, ox = np.divmod(np.arange(s * s, dtype=np.int64), s)
                step = max(1, budget // (s * s))
                for k in range(0, len(tris), step):
                    yield tris[k:k + step], ox, oy
                continue
            for t in tris:
                tw, th = int(x1[t] - x0[t] + 1), int(y1[t] - y0[t] + 1)
                rows = max(1, budget // tw)
                for r0 in range(0, th, rows):
                    oy, ox = np.divmod(np.arange(min(rows, th - r0) * tw, dtype=np.int64), tw)
                    yield np.array([t]), ox, oy + r0

    for t, ox, oy in batches():
        X = x0[t, None] + ox[None, :]
        Y = y0[t, None] + oy[None, :]
        inb = (x1[t, None] >= X) & (y1[t, None] >= Y)
        px = X + 0.5
        py = Y + 0.5
        ax, ay = sx[t, 0, None], sy[t, 0, None]
        bx, by = sx[t, 1, None], sy[t, 1, None]
        cx, cy = sx[t, 2, None], sy[t, 2, None]
        ia = inv_area[t, None]
        l0 = ((cx - bx) * (py - by) - (cy - by) * (px - bx)) * ia
        l1 = ((ax - cx) * (py - cy) - (ay - cy) * (px - cx)) * ia
        l2 = 1.0 - l0 - l1
        inside = inb & (l0 >= -1e-7) & (l1 >= -1e-7) & (l2 >= -1e-7)
        r, c = np.nonzero(inside)
        if not len(r):
            continue
        tt = t[r]
        depth = l0[r, c] * q[tt, 0] + l1[r, c] * q[tt, 1] + l2[r, c] * q[tt, 2]
        key = (np.clip(depth, 0, 2 ** 31 - 1).astype(np.uint64) << np.uint64(32)) | tt.astype(np.uint64)
        np.minimum.at(zbuf, Y[r, c] * w + X[r, c], key)
    hit = zbuf != _INF
    tri = np.where(hit, (zbuf & np.uint64(0xFFFFFFFF)).astype(np.int64), -1)
    return tri, np.where(hit, zbuf >> np.uint64(32), 0)


def _font(size: int):
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # very old Pillow
        return ImageFont.load_default()


def _hex(color) -> tuple[int, int, int]:
    if isinstance(color, str):
        c = color.lstrip("#")
        return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)
    return tuple(int(v) for v in color[:3])


@functools.lru_cache(maxsize=8)
def _background(w: int, h: int, grid: bool) -> np.ndarray:
    img = _make_background(w, h, grid)
    img.flags.writeable = False
    return img


def background(w: int, h: int, grid: bool = True) -> np.ndarray:
    return _background(w, h, grid).copy()


def _make_background(w: int, h: int, grid: bool = True) -> np.ndarray:
    t = np.linspace(0.0, 1.0, h)[:, None, None]
    img = (np.array(BG_TOP) * (1 - t) + np.array(BG_BOTTOM) * t) * np.ones((1, w, 1))
    yy, xx = np.mgrid[0:h, 0:w]
    vign = 1.0 - 0.45 * (((xx - w / 2) / (w / 2)) ** 2 + ((yy - h / 2) / (h / 2)) ** 2) / 2
    img *= vign[..., None]
    if grid:
        step = max(16, w // 24)
        lines = ((xx % step) == 0) | ((yy % step) == 0)
        img[lines] = img[lines] * 0.4 + np.array(GRID) * 0.6 * vign[lines][:, None]
    return img


def render(meshes, colors=None, size: tuple[int, int] = (512, 384), view: str | tuple[float, float] = "iso",
           labels: list[tuple[str, np.ndarray]] | None = None, ssaa: int = 2, grid: bool = True,
           margin: float = 0.1) -> Image.Image:
    """Render trimesh meshes (one color each, default cyan) to an RGB image."""
    w, h = size[0] * ssaa, size[1] * ssaa
    yaw, pitch = VIEWS[view] if isinstance(view, str) else view
    r, u, f = view_basis(yaw, pitch)
    d = -f
    meshes = [m for m in meshes if m is not None and len(m.faces)]
    cols = [_hex(c) for c in (colors or [HOLO] * len(meshes))]
    bg = background(w, h, grid)
    if not meshes:
        return Image.fromarray(bg.clip(0, 255).astype(np.uint8)).resize(size, Image.LANCZOS)

    tris = np.concatenate([m.vertices[m.faces] for m in meshes]).astype(np.float64)
    normals = np.concatenate([m.face_normals for m in meshes]).astype(np.float64)
    owner = np.concatenate([np.full(len(m.faces), i, np.int32) for i, m in enumerate(meshes)])
    closed = all(m.is_watertight for m in meshes)
    if closed:  # back faces of closed meshes are never visible
        keep = normals @ d > -1e-6
        tris, normals, owner = tris[keep], normals[keep], owner[keep]

    px, py, pd = tris @ r, tris @ u, tris @ f
    allv = np.concatenate([m.vertices for m in meshes])
    vx, vy = allv @ r, allv @ u
    cx, cy = (vx.min() + vx.max()) / 2, (vy.min() + vy.max()) / 2
    span_x, span_y = max(vx.max() - vx.min(), 1e-6), max(vy.max() - vy.min(), 1e-6)
    scale = min(w * (1 - 2 * margin) / span_x, h * (1 - 2 * margin) / span_y)
    sx = (px - cx) * scale + w / 2
    sy = h / 2 - (py - cy) * scale

    tri, _ = rasterize(sx, sy, pd, w, h)
    tri = tri.reshape(h, w)
    hit = tri >= 0
    img = bg.copy()
    emissive = np.zeros_like(img)
    if hit.any():
        t = tri[hit]
        n = normals[t]
        if not closed:  # two-sided lighting
            n = np.where((n @ d < 0)[:, None], -n, n)
        light = d + 0.6 * u - 0.35 * r
        light /= np.linalg.norm(light)
        half = light + d
        half /= np.linalg.norm(half)
        ndl = np.clip(n @ light, 0.0, 1.0)
        ndv = np.clip(n @ d, 0.0, 1.0)
        rim = (1.0 - ndv) ** 2.2
        spec = np.clip(n @ half, 0.0, 1.0) ** 28
        base = np.array(cols, dtype=np.float64)[owner[t]]
        shade = base * (0.16 + 0.62 * ndl)[:, None] + (base * 0.5 + 127) * (0.85 * rim)[:, None] \
            + 255 * (0.30 * spec)[:, None]
        img[hit] = shade
        emissive[hit] = base * (0.35 * rim)[:, None]

        # silhouettes, part boundaries and creases -> bright lines
        own = np.full((h, w), -1, np.int64)
        own[hit] = owner[t]
        nimg = np.zeros((h, w, 3))
        nimg[hit] = n
        edge = np.zeros((h, w), bool)
        for a, b in (((slice(None), slice(1, None)), (slice(None), slice(None, -1))),
                     ((slice(1, None), slice(None)), (slice(None, -1), slice(None)))):
            oa, ob = own[a], own[b]
            crease = (nimg[a] * nimg[b]).sum(-1) < 0.82
            e = (oa != ob) | ((oa >= 0) & (ob >= 0) & crease)
            edge[a] |= e
            edge[b] |= e
        edge &= hit
        if edge.any():
            ecol = np.zeros((h, w, 3))
            ecol[hit] = base * 0.55 + 110
            img[edge] = img[edge] * 0.35 + ecol[edge] * 0.9
            emissive[edge] += ecol[edge] * 0.6

    out = Image.fromarray(img.clip(0, 255).astype(np.uint8))
    glow = Image.fromarray(emissive.clip(0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(3 * ssaa))
    arr = np.asarray(out, dtype=np.float64) + np.asarray(glow, dtype=np.float64) * 0.9
    out = Image.fromarray(arr.clip(0, 255).astype(np.uint8)).resize(size, Image.LANCZOS)
    arr = np.asarray(out, dtype=np.float64).copy()
    arr[::3] *= 0.86  # scanlines
    out = Image.fromarray(arr.clip(0, 255).astype(np.uint8))

    if labels:
        draw = ImageDraw.Draw(out)
        font = _font(max(12, size[1] // 22))
        for text, pos in labels:
            p = np.asarray(pos, dtype=np.float64)
            lx = ((p @ r - cx) * scale + w / 2) / ssaa
            ly = (h / 2 - (p @ u - cy) * scale) / ssaa
            draw.text((lx, ly), text, font=font, fill=(255, 255, 255), anchor="mm",
                      stroke_width=3, stroke_fill=(0, 0, 0))
    return out


def to_png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


def to_jpeg(img: Image.Image, quality: int = 85) -> bytes:
    buf = io.BytesIO()
    img.convert("RGB").save(buf, "JPEG", quality=quality)
    return buf.getvalue()
