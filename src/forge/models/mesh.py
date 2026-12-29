"""Mesh I/O, transforms, repair and analysis.

A model version is a list of `Body`s: named meshes, one per 3MF build item or one for an STL/OBJ.
Every op maps bodies -> bodies. Booleans (cut, hollow, drill, emboss_text) run on manifold3d;
everything else on trimesh. Units are millimetres, Z up, as on the printer bed.

Positions in ops (`cut.at_mm`, `drill.at`) are measured from the model's bounding-box minimum,
so they do not depend on where the file happened to place the model.
"""
from __future__ import annotations

import logging
import math
import re
import zipfile
from dataclasses import dataclass
from pathlib import Path

import manifold3d as m3
import numpy as np
import trimesh
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage
from scipy.spatial import cKDTree

from . import threemf
from .errors import InvalidRequest

log = logging.getLogger(__name__)

MODEL_EXTS = (".stl", ".3mf", ".obj")
PLA_DENSITY = 1.24          # g/cm3
MAX_FACES = 12_000_000
AXES = {"x": 0, "y": 1, "z": 2}
GAP_MM = 5.0                # spacing between pieces that an op lays out side by side


class MeshError(InvalidRequest):
    pass


@dataclass
class Body:
    name: str
    mesh: trimesh.Trimesh

    def copy(self) -> Body:
        return Body(self.name, self.mesh.copy())


# ------------------------------------------------------------------------------------- I/O

def detect_format(path: Path, name: str = "") -> str | None:
    """'stl' | '3mf' | 'obj' | 'zip' | None, from the extension, else from the content."""
    ext = Path(name or path.name).suffix.lower()
    with open(path, "rb") as f:
        head = f.read(4096)
    if head[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(path) as zf:
                if any(n.lower().lstrip("/").startswith("3d/") and n.lower().endswith(".model") for n in zf.namelist()):
                    return "3mf"
        except zipfile.BadZipFile:
            return None
        return "zip"
    if ext in (".stl", ".obj"):
        return ext[1:]
    size = path.stat().st_size
    if size >= 84:
        count = int.from_bytes(head[80:84], "little")
        if 84 + 50 * count == size:
            return "stl"
    text = head.lstrip().lower()
    if text.startswith(b"solid") and b"facet" in head:
        return "stl"
    if re.search(rb"(?m)^\s*v\s+-?[\d.]", head) and re.search(rb"(?m)^\s*f\s+\d", head + b"\n"):
        return "obj"
    if re.search(rb"(?m)^\s*v\s+-?[\d.]", head):
        return "obj"
    return None


def _make(vertices, faces) -> trimesh.Trimesh:
    v = np.asarray(vertices, dtype=np.float64)
    f = np.asarray(faces, dtype=np.int64)
    if not len(f):
        raise MeshError("the file contains no triangles")
    if len(f) > MAX_FACES:
        raise MeshError(f"too many triangles ({len(f):,}; limit {MAX_FACES:,})")
    if not np.isfinite(v).all():
        raise MeshError("the mesh has invalid (NaN/inf) coordinates")
    return trimesh.Trimesh(v, f, process=True)


def load(path: str | Path, name: str = "", kind: str | None = None) -> list[Body]:
    """Load STL / 3MF / OBJ into bodies."""
    path = Path(path)
    kind = kind or detect_format(path, name)
    stem = Path(name or path.name).stem or "model"
    try:
        if kind == "3mf":
            return [Body(n, _make(v, f)) for n, v, f in threemf.read_3mf(path)]
        if kind in ("stl", "obj"):
            mesh = trimesh.load(path, file_type=kind, force="mesh", process=True)
            if not isinstance(mesh, trimesh.Trimesh) or not len(mesh.faces):
                raise MeshError(f"no triangles found in {Path(name or path.name).name}")
            return [Body(stem, _make(mesh.vertices, mesh.faces))]
    except MeshError:
        raise
    except threemf.ThreeMFError as exc:
        raise MeshError(str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - parser errors of any kind mean "bad file"
        raise MeshError(f"could not read {Path(name or path.name).name}: {exc}") from exc
    if kind == "zip":
        raise MeshError("zip archives must be extracted first")
    raise MeshError(f"unsupported file type: {Path(name or path.name).name} (use STL, 3MF or OBJ)")


def save(bodies: list[Body], base: Path) -> Path:
    """Write `base`.stl (one body) or `base`.3mf (several, names kept). Returns the path."""
    if len(bodies) == 1:
        path = base.with_suffix(".stl")
        bodies[0].mesh.export(path, file_type="stl")
    else:
        path = base.with_suffix(".3mf")
        threemf.write_3mf([(b.name, b.mesh.vertices, b.mesh.faces) for b in bodies], path)
    return path


def combined(bodies: list[Body]) -> trimesh.Trimesh:
    if len(bodies) == 1:
        return bodies[0].mesh
    return trimesh.util.concatenate([b.mesh for b in bodies])


def bounds(bodies: list[Body]) -> tuple[np.ndarray, np.ndarray]:
    lo = np.min([b.mesh.bounds[0] for b in bodies], axis=0)
    hi = np.max([b.mesh.bounds[1] for b in bodies], axis=0)
    return lo, hi


def export_stl(bodies: list[Body], path: Path) -> Path:
    combined(bodies).export(path, file_type="stl")
    return path


# ------------------------------------------------------------------------------- manifold

def manifold(mesh: trimesh.Trimesh) -> m3.Manifold:
    mm = m3.Mesh64(vert_properties=np.ascontiguousarray(mesh.vertices, dtype=np.float64),
                   tri_verts=np.ascontiguousarray(mesh.faces, dtype=np.uint64))
    mm.merge()
    return m3.Manifold(mm)


def to_manifold(mesh: trimesh.Trimesh) -> m3.Manifold:
    """Closed solid for booleans; repairs the mesh once if needed."""
    mf = manifold(mesh)
    if mf.status() == m3.Error.NoError and not mf.is_empty():
        return mf
    fixed, _ = repair_mesh(mesh)
    mf = manifold(fixed)
    if mf.status() == m3.Error.NoError and not mf.is_empty():
        return mf
    raise MeshError("the mesh is not a closed solid even after repair (open or non-manifold edges); "
                    "cut, hollow, drill and text need a closed mesh")


def from_manifold(mf: m3.Manifold) -> trimesh.Trimesh | None:
    if mf.is_empty():
        return None
    out = mf.to_mesh64()
    v = np.array(out.vert_properties, dtype=np.float64)[:, :3]
    f = np.array(out.tri_verts, dtype=np.int64)
    mesh = trimesh.Trimesh(v, f, process=True)
    return mesh if len(mesh.faces) else None


# ------------------------------------------------------------------------------------ repair

def _boundary_loops(mesh: trimesh.Trimesh) -> list[list[int]]:
    """Open-edge loops, each directed as the faces that own its edges."""
    es = mesh.edges_sorted
    _, inverse, counts = np.unique(es, axis=0, return_inverse=True, return_counts=True)
    boundary = mesh.edges[counts[inverse.ravel()] == 1]
    nxt: dict[int, list[int]] = {}
    for a, b in boundary.tolist():
        nxt.setdefault(a, []).append(b)
    loops = []
    for start in list(nxt):
        while nxt.get(start):
            loop, cur = [start], start
            while True:
                outs = nxt.get(cur)
                if not outs:
                    loop = []
                    break
                cur = outs.pop()
                if cur == start:
                    break
                loop.append(cur)
                if len(loop) > len(boundary):
                    loop = []
                    break
            if len(loop) >= 3:
                loops.append(loop)
    return loops


def _fill_holes(mesh: trimesh.Trimesh) -> tuple[trimesh.Trimesh, int]:
    loops = _boundary_loops(mesh)
    if not loops:
        return mesh, 0
    verts = [mesh.vertices]
    nv = len(mesh.vertices)
    new_faces = []
    for loop in loops:
        idx = np.array(loop)
        pts = mesh.vertices[idx]
        c = pts.mean(axis=0)
        tris = None
        try:
            _, _, vt = np.linalg.svd(pts - c, full_matrices=False)
            p2 = (pts - c) @ vt[:2].T
            area = 0.5 * np.sum(p2[:, 0] * np.roll(p2[:, 1], -1) - np.roll(p2[:, 0], -1) * p2[:, 1])
            order = np.arange(len(idx)) if area > 0 else np.arange(len(idx))[::-1]
            t = np.asarray(m3.triangulate([np.ascontiguousarray(p2[order])]), dtype=np.int64)
            if len(t) == len(idx) - 2:
                tris = order[t]
                # new faces must run against the loop direction to match their neighbours
                a, b, cc = p2[tris[:, 0]], p2[tris[:, 1]], p2[tris[:, 2]]
                s = (b[:, 0] - a[:, 0]) * (cc[:, 1] - a[:, 1]) - (b[:, 1] - a[:, 1]) * (cc[:, 0] - a[:, 0])
                flip = np.sign(s) == np.sign(area)
                tris[flip] = tris[flip][:, ::-1]
                new_faces.append(idx[tris])
        except Exception:  # noqa: BLE001 - fall back to a fan
            tris = None
        if tris is None:  # fan around the centroid (non-planar holes)
            verts.append(c[None])
            ci = nv
            nv += 1
            new_faces.append(np.array([[ci, idx[(k + 1) % len(idx)], idx[k]] for k in range(len(idx))]))
    faces = np.vstack([mesh.faces] + new_faces)
    out = trimesh.Trimesh(np.vstack(verts), faces, process=True)
    return out, len(loops)


def repair_mesh(mesh: trimesh.Trimesh) -> tuple[trimesh.Trimesh, list[str]]:
    """Merge vertices, drop degenerate/duplicate faces, fill holes, fix winding and normals."""
    m = mesh.copy()
    notes = []
    nv = len(m.vertices)
    m.merge_vertices()
    if len(m.vertices) < nv:
        notes.append(f"merged {nv - len(m.vertices)} duplicate vertices")
    nf = len(m.faces)
    m.update_faces(m.nondegenerate_faces())
    m.update_faces(m.unique_faces())
    m.remove_unreferenced_vertices()
    if len(m.faces) < nf:
        notes.append(f"removed {nf - len(m.faces)} degenerate/duplicate faces")
    if not m.is_watertight:
        m, holes = _fill_holes(m)
        if holes:
            notes.append(f"filled {holes} hole{'s' * (holes != 1)}")
    trimesh.repair.fix_normals(m, multibody=True)
    if m.is_watertight and m.volume < 0:
        m.invert()
    if not m.is_watertight:
        notes.append(f"{_edge_stats(m)[0]} open edges remain")
    return m, notes


def _edge_stats(mesh: trimesh.Trimesh) -> tuple[int, int]:
    """(open edges, non-manifold edges)."""
    # One number per edge: np.unique over rows holds the interpreter, and with it all of Forge, for as long as it sorts.
    e = np.sort(mesh.edges, axis=1).astype(np.int64)
    keys = np.sort(e[:, 0] * len(mesh.vertices) + e[:, 1])
    counts = np.diff(np.flatnonzero(np.r_[True, keys[1:] != keys[:-1], True]))
    return int((counts == 1).sum()), int((counts > 2).sum())


# ----------------------------------------------------------------------------------- ops

def _num(op: dict, key: str, default=None, lo: float | None = None, hi: float | None = None) -> float:
    v = op.get(key, default)
    if v is None:
        raise MeshError(f"{op.get('op')}: '{key}' is required")
    try:
        v = float(v)
    except (TypeError, ValueError):
        raise MeshError(f"{op.get('op')}: '{key}' must be a number") from None
    if not math.isfinite(v) or (lo is not None and v < lo) or (hi is not None and v > hi):
        raise MeshError(f"{op.get('op')}: '{key}' must be between {lo:g} and {hi:g}")
    return v


def _axis(op: dict, default: str | None = None) -> int:
    a = str(op.get("axis", default) or "").lower()
    if a not in AXES:
        raise MeshError(f"{op.get('op')}: 'axis' must be x, y or z")
    return AXES[a]


def _apply(bodies: list[Body], matrix: np.ndarray) -> list[Body]:
    out = []
    for b in bodies:
        m = b.mesh.copy()
        m.apply_transform(matrix)
        out.append(Body(b.name, m))
    return out


def _translate(bodies: list[Body], t) -> list[Body]:
    return _apply(bodies, trimesh.transformations.translation_matrix(t))


def _rest_at(bodies: list[Body], z: float) -> list[Body]:
    lo, _ = bounds(bodies)
    return _translate(bodies, [0, 0, z - lo[2]]) if abs(lo[2] - z) > 1e-9 else bodies


def op_scale(bodies, op, bed):
    lo, hi = bounds(bodies)
    size = hi - lo
    uniform = op.get("uniform", True) is not False
    if op.get("factor") is not None:
        f = op["factor"]
        if isinstance(f, (list, tuple)):
            if len(f) != 3:
                raise MeshError("scale: 'factor' is a number or [x, y, z]")
            fac = np.array([_num({"op": "scale", "f": v}, "f", lo=1e-3, hi=1000) for v in f])
        else:
            fac = np.full(3, _num(op, "factor", lo=1e-3, hi=1000))
        summary = f"scale ×{fac[0]:g}" if np.allclose(fac, fac[0]) else "scale ×" + "/".join(f"{v:g}" for v in fac)
    elif isinstance(op.get("size_mm"), dict):
        ratios = {}
        for i, a in enumerate("xyz"):
            if op["size_mm"].get(a) is None:
                continue
            target = _num(op["size_mm"], a, lo=0.01, hi=10000)
            if size[i] < 1e-6:
                raise MeshError(f"scale: the model has no extent along {a}")
            ratios[i] = target / size[i]
        if not ratios:
            raise MeshError("scale: size_mm needs at least one of x, y, z")
        if uniform:
            fac = np.full(3, min(ratios.values()))
        else:
            fac = np.array([ratios.get(i, 1.0) for i in range(3)])
        new = size * fac
        summary = f"scale to {new[0]:.1f}×{new[1]:.1f}×{new[2]:.1f} mm"
    else:
        raise MeshError("scale needs 'factor' or 'size_mm'")
    pivot = np.array([(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]])
    m = trimesh.transformations.translation_matrix(pivot) @ np.diag([*fac, 1.0]) \
        @ trimesh.transformations.translation_matrix(-pivot)
    return _apply(bodies, m), summary


def op_rotate(bodies, op, bed):
    i = _axis(op)
    deg = _num(op, "degrees", lo=-3600, hi=3600)
    lo, hi = bounds(bodies)
    axis = np.eye(3)[i]
    m = trimesh.transformations.rotation_matrix(math.radians(deg), axis, point=(lo + hi) / 2)
    return _rest_at(_apply(bodies, m), lo[2]), f"rotate {deg:g}° about {'XYZ'[i]}"


def op_mirror(bodies, op, bed):
    i = _axis(op)
    lo, hi = bounds(bodies)
    m = np.eye(4)
    m[i, i] = -1
    m[i, 3] = lo[i] + hi[i]
    return _apply(bodies, m), f"mirror along {'XYZ'[i]}"


def _point_in_facet(hull: trimesh.Trimesh, faces: np.ndarray, p: np.ndarray, margin: float) -> bool:
    tri = hull.triangles[faces]
    bary = trimesh.triangles.points_to_barycentric(tri, np.repeat(p[None], len(tri), axis=0))
    return bool((bary.min(axis=1) >= -margin).any())


def op_lay_flat(bodies, op, bed):
    """Put the largest stable convex-hull facet on the bed (centre of mass above it)."""
    mesh = combined(bodies)
    hull = mesh.convex_hull
    groups = [np.asarray(f) for f in hull.facets]
    in_facet = np.zeros(len(hull.faces), bool)
    for g in groups:
        in_facet[g] = True
    cands = [(float(hull.facets_area[k]), hull.facets_normal[k], g) for k, g in enumerate(groups)]
    cands += [(float(hull.area_faces[i]), hull.face_normals[i], np.array([i])) for i in np.nonzero(~in_facet)[0]]
    cands.sort(key=lambda c: -c[0])
    com = mesh.center_mass if mesh.is_volume else mesh.centroid
    chosen = cands[0]
    for area, normal, faces in cands[:40]:
        v0 = hull.vertices[hull.faces[faces[0]][0]]
        p = com - np.dot(com - v0, normal) * normal
        if _point_in_facet(hull, faces, p, 1e-6):
            chosen = (area, normal, faces)
            break
    normal = chosen[1]
    rot = trimesh.geometry.align_vectors(normal, [0.0, 0.0, -1.0])
    lo, hi = bounds(bodies)
    c = (lo + hi) / 2
    m = trimesh.transformations.translation_matrix(c) @ rot @ trimesh.transformations.translation_matrix(-c)
    out = _apply(bodies, m)
    return _rest_at(out, 0.0), f"lay flat ({chosen[0] / 100:.1f} cm² face down)"


def op_center(bodies, op, bed):
    lo, hi = bounds(bodies)
    c = (lo + hi) / 2
    return _translate(bodies, [bed[0] / 2 - c[0], bed[1] / 2 - c[1], -lo[2]]), "centre on bed"


def op_cut(bodies, op, bed):
    i = _axis(op)
    lo, hi = bounds(bodies)
    size = hi - lo
    at = _num(op, "at_mm", lo=0, hi=float(size[i]))
    if at <= 1e-6 or at >= size[i] - 1e-6:
        raise MeshError(f"cut: at_mm must be inside the model (0 to {size[i]:.1f} mm from its {'xyz'[i]} minimum)")
    keep = str(op.get("keep", "both")).lower()
    if keep not in ("below", "above", "both"):
        raise MeshError("cut: keep must be below, above or both")
    normal = np.eye(3)[i]
    plane = float(lo[i] + at)
    upper, lower = [], []
    for b in bodies:
        mf = to_manifold(b.mesh)
        up, down = mf.split_by_plane(normal.tolist(), plane)
        mu, md = from_manifold(up), from_manifold(down)
        if mu is not None:
            upper.append(Body(f"{b.name} (upper)" if md is not None else b.name, mu))
        if md is not None:
            lower.append(Body(f"{b.name} (lower)" if mu is not None else b.name, md))
    axis = "xyz"[i]
    label = f"cut at {axis}={at:g} mm"
    if keep == "below":
        if not lower:
            raise MeshError("cut: nothing below the plane")
        return lower, f"{label}, kept below"
    if keep == "above":
        if not upper:
            raise MeshError("cut: nothing above the plane")
        return _rest_at(upper, lo[2]), f"{label}, kept above"
    if not upper or not lower:
        raise MeshError("cut: the plane does not split the model")
    if i == 2:  # flip the top half onto its cut face and park it beside the bottom half
        ulo, uhi = bounds(upper)
        uc = (ulo + uhi) / 2
        flip = trimesh.transformations.rotation_matrix(math.pi, [1, 0, 0], point=uc)
        upper = _apply(upper, flip)
        ulo, uhi = bounds(upper)
        llo, lhi = bounds(lower)
        upper = _translate(upper, [lhi[0] + GAP_MM - ulo[0], (llo[1] + lhi[1]) / 2 - (ulo[1] + uhi[1]) / 2,
                                   lo[2] - ulo[2]])
        return lower + upper, f"{label}, kept both (top flipped beside)"
    shift = np.zeros(3)
    shift[i] = GAP_MM
    return lower + _translate(upper, shift), f"{label}, kept both ({GAP_MM:g} mm apart)"


def op_repair(bodies, op, bed):
    out, notes = [], []
    for b in bodies:
        m, n = repair_mesh(b.mesh)
        out.append(Body(b.name, m))
        notes += n
    return out, "repair" + (f" ({'; '.join(dict.fromkeys(notes))})" if notes else " (nothing to fix)")


def _occupancy(mf: m3.Manifold, origin: np.ndarray, pitch: float, shape: tuple[int, int, int]) -> np.ndarray:
    """Solid voxel grid sampled exactly at voxel centres: each Z slice of the manifold is
    scan-converted with the even-odd rule (crossing toggles + cumulative parity per row)."""
    nx, ny, nz = shape
    occ = np.zeros(shape, bool)
    ys = origin[1] + np.arange(ny) * pitch
    for k in range(nz):
        cs = mf.slice(float(origin[2] + k * pitch))
        if cs.is_empty():
            continue
        polys = [np.asarray(p, dtype=np.float64) for p in cs.to_polygons() if len(p) >= 3]
        if not polys:
            continue
        a = np.concatenate(polys)
        b = np.concatenate([np.roll(p, -1, axis=0) for p in polys])
        ylo, yhi = np.minimum(a[:, 1], b[:, 1]), np.maximum(a[:, 1], b[:, 1])
        e, j = np.nonzero((ylo[:, None] <= ys[None, :]) & (yhi[:, None] > ys[None, :]))
        if not len(e):
            continue
        x = a[e, 0] + (ys[j] - a[e, 1]) / (b[e, 1] - a[e, 1]) * (b[e, 0] - a[e, 0])
        i = np.clip(np.ceil((x - origin[0]) / pitch), 0, nx).astype(np.int64)
        toggles = np.zeros((ny, nx + 1), np.int32)
        np.add.at(toggles, (j, i), 1)
        occ[:, :, k] = (np.cumsum(toggles, axis=1)[:, :nx] % 2 == 1).T
    return occ


def _inner_offset(mf: m3.Manifold, wall: float) -> tuple[m3.Manifold, np.ndarray | None]:
    """Solid inset by `wall` (signed-distance grid + level set) and the lowest cavity point."""
    xmin, ymin, zmin, xmax, ymax, zmax = mf.bounding_box()
    ext = np.array([xmax - xmin, ymax - ymin, zmax - zmin])
    pitch = max(float(ext.max()) / 72, wall / 3, 0.2)
    pad = 2
    shape = tuple(int(math.ceil(e / pitch)) + 2 * pad for e in ext)
    origin = np.array([xmin, ymin, zmin]) - pad * pitch + pitch / 2
    occ = _occupancy(mf, origin, pitch, shape)
    if not occ.any():
        return m3.Manifold(), None
    sdf = np.where(occ, ndimage.distance_transform_edt(occ) * pitch - pitch / 2,
                   -(ndimage.distance_transform_edt(~occ) * pitch - pitch / 2))
    sdf = ndimage.gaussian_filter(sdf, 0.5) - wall
    cav = sdf > 0
    if not cav.any():
        return m3.Manifold(), None
    nx, ny, nz = shape
    g = sdf.ravel().tolist()
    sx, sy = ny * nz, nz
    ox, oy, oz = origin.tolist()
    inv = 1.0 / pitch

    def f(x: float, y: float, z: float) -> float:
        fx, fy, fz = (x - ox) * inv, (y - oy) * inv, (z - oz) * inv
        i, j, k = int(fx), int(fy), int(fz)
        if i < 0 or j < 0 or k < 0 or i >= nx - 1 or j >= ny - 1 or k >= nz - 1 or fx < 0 or fy < 0 or fz < 0:
            return -1e3
        dx, dy, dz = fx - i, fy - j, fz - k
        b = i * sx + j * sy + k
        c00 = g[b] + (g[b + sx] - g[b]) * dx
        c10 = g[b + sy] + (g[b + sx + sy] - g[b + sy]) * dx
        c01 = g[b + 1] + (g[b + sx + 1] - g[b + 1]) * dx
        c11 = g[b + sy + 1] + (g[b + sx + sy + 1] - g[b + sy + 1]) * dx
        c0 = c00 + (c10 - c00) * dy
        c1 = c01 + (c11 - c01) * dy
        return c0 + (c1 - c0) * dz

    idx = np.argwhere(cav)
    lo = origin + idx.min(axis=0) * pitch - pitch
    hi = origin + idx.max(axis=0) * pitch + pitch
    cavity = m3.Manifold.level_set(f, [*lo.tolist(), *hi.tolist()], pitch)
    # lowest cavity voxel nearest the cavity's footprint centre: where a drain hole should go
    kmin = idx[:, 2].min()
    low = idx[idx[:, 2] == kmin]
    centre = low[:, :2].mean(axis=0)
    best = low[np.argmin(((low[:, :2] - centre) ** 2).sum(axis=1))]
    return cavity.simplify(pitch * 0.05), origin + best * pitch


def op_hollow(bodies, op, bed):
    wall = _num(op, "wall_mm", lo=0.4, hi=100)
    drain = _num(op, "drain_hole_mm", default=0, lo=0, hi=100)
    out, done = [], 0
    for b in bodies:
        mf = to_manifold(b.mesh)
        cavity, low = _inner_offset(mf, wall)
        if cavity.is_empty() or cavity.volume() < 1e-3:
            out.append(b)
            continue
        res = mf - cavity
        if drain > 0 and low is not None:
            blo = mf.bounding_box()[2]
            hole = m3.Manifold.cylinder(float(low[2] - blo) + 2 * wall + 2, drain / 2, drain / 2,
                                        max(24, min(96, int(drain * 8))))
            res = res - hole.translate([float(low[0]), float(low[1]), blo - 1])
        mesh = from_manifold(res)
        if mesh is None:
            out.append(b)
            continue
        out.append(Body(b.name, mesh))
        done += 1
    if not done:
        raise MeshError(f"hollow: the walls ({wall:g} mm) would fill the whole model; use thinner walls")
    return out, f"hollow, {wall:g} mm walls" + (f", {drain:g} mm drain hole" if drain > 0 else "")


def op_drill(bodies, op, bed):
    d = _num(op, "diameter_mm", lo=0.2, hi=1000)
    i = _axis(op, "z")
    lo, hi = bounds(bodies)
    others = [k for k in range(3) if k != i]
    at = op.get("at")
    if at is None:
        pos = (lo[others] + hi[others]) / 2
    else:
        if not isinstance(at, (list, tuple)) or len(at) != 2:
            raise MeshError("drill: 'at' is [a, b] in mm from the model's minimum corner, in the plane across the axis")
        pos = lo[others] + np.array([_num({"op": "drill", "v": v}, "v", lo=-10000, hi=10000) for v in at])
    length = float(hi[i] - lo[i]) + 4
    cyl = m3.Manifold.cylinder(length, d / 2, d / 2, max(24, min(128, int(d * 8))))
    if i == 0:
        cyl = cyl.rotate([0, 90, 0])
    elif i == 1:
        cyl = cyl.rotate([-90, 0, 0])
    start = np.zeros(3)
    start[i] = lo[i] - 2
    start[others] = pos
    cyl = cyl.translate(start.tolist())
    out, removed = [], 0.0
    for b in bodies:
        mf = to_manifold(b.mesh)
        res = mf - cyl
        removed += mf.volume() - res.volume()
        mesh = from_manifold(res)
        if mesh is not None:
            out.append(Body(b.name, mesh))
    if removed < 1e-6 or not out:
        raise MeshError("drill: the hole misses the model")
    rel = pos - lo[others]
    return out, f"drill Ø{d:g} mm along {'XYZ'[i]} at ({rel[0]:.1f}, {rel[1]:.1f})"


# text emboss --------------------------------------------------------------------------------

_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/noto/NotoSans-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
)

# face -> (outward normal, text right, text up); right x up == normal
FACES = {
    "top": ((0, 0, 1), (1, 0, 0), (0, 1, 0)),
    "bottom": ((0, 0, -1), (-1, 0, 0), (0, 1, 0)),
    "front": ((0, -1, 0), (1, 0, 0), (0, 0, 1)),
    "back": ((0, 1, 0), (-1, 0, 0), (0, 0, 1)),
    "left": ((-1, 0, 0), (0, -1, 0), (0, 0, 1)),
    "right": ((1, 0, 0), (0, 1, 0), (0, 0, 1)),
}


def _font(px: int):
    for path in _FONT_CANDIDATES:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, px)
            except OSError:
                continue
    return ImageFont.load_default(size=px)


def text_section(text: str, height_mm: float) -> m3.CrossSection:
    """Text outline as a CrossSection centred on the origin, `height_mm` tall (ink extent)."""
    font = _font(160)
    left, top, right, bottom = font.getbbox(text)
    if right <= left or bottom <= top:
        raise MeshError("emboss_text: nothing to draw")
    pad = 4
    img = Image.new("L", (right - left + 2 * pad, bottom - top + 2 * pad), 0)
    ImageDraw.Draw(img).text((pad - left, pad - top), text, font=font, fill=255)
    a = np.asarray(img) > 127
    if not a.any():
        raise MeshError("emboss_text: the font has no glyphs for this text")
    rows, cols = np.nonzero(a)
    a = a[rows.min():rows.max() + 1, cols.min():cols.max() + 1]
    h, w = a.shape
    edges = np.diff(np.concatenate([np.zeros((h, 1), bool), a, np.zeros((h, 1), bool)], axis=1).astype(np.int8), axis=1)
    r0, starts = np.nonzero(edges == 1)
    _, ends = np.nonzero(edges == -1)
    ys = (h - r0).astype(np.float64)  # image rows grow downwards
    rects = [np.array([[s, y - 1], [e, y - 1], [e, y], [s, y]], dtype=np.float64)
             for s, e, y in zip(starts.tolist(), ends.tolist(), ys.tolist())]
    cs = m3.CrossSection(rects, m3.FillRule.Positive).simplify(0.25)
    s = height_mm / h
    return cs.translate([-w / 2, -h / 2]).scale([s, s])


def op_emboss_text(bodies, op, bed):
    text = str(op.get("text") or "").strip()
    if not text or len(text) > 64:
        raise MeshError("emboss_text: 'text' must be 1-64 characters")
    face = str(op.get("face", "top")).lower()
    if face not in FACES:
        raise MeshError(f"emboss_text: face must be one of {', '.join(FACES)}")
    depth = _num(op, "depth_mm", default=1.0, lo=0.1, hi=50)
    size = _num(op, "size_mm", default=10.0, lo=1.0, hi=1000)
    mode = str(op.get("mode", "emboss")).lower()
    if mode not in ("emboss", "engrave"):
        raise MeshError("emboss_text: mode must be emboss or engrave")
    n, ru, up = (np.array(v, dtype=np.float64) for v in FACES[face])
    lo, hi = bounds(bodies)
    c = (lo + hi) / 2
    width_avail = float(np.abs(ru) @ (hi - lo))
    height_avail = float(np.abs(up) @ (hi - lo))
    cs = text_section(text, size)
    x0, y0, x1, y1 = cs.bounds()
    tw, th = x1 - x0, y1 - y0
    fit = min(1.0, 0.9 * width_avail / tw if tw else 1.0, 0.9 * height_avail / th if th else 1.0)
    if fit < 0.999:
        cs = cs.scale([fit, fit])
    k = int(np.argmax(np.abs(n)))
    extent = float(hi[k] - lo[k])
    face_level = hi[k] if n[k] > 0 else lo[k]
    origin = c.copy()
    origin[k] = face_level
    band = max(2 * depth, min(0.5 * extent, 10.0))
    m = np.column_stack([ru, up, n, origin])  # local (right, up, out) -> world
    prism = m3.Manifold.extrude(cs, band + depth).translate([0, 0, -band]).transform(m.tolist())
    out = []
    for b in bodies:
        mf = to_manifold(b.mesh)
        if mode == "emboss":  # a skin `depth` thick over the surfaces facing out, clipped to the letters
            res = mf + (prism ^ (mf.translate((n * depth).tolist()) - mf))
        else:
            res = mf - (prism ^ (mf - mf.translate((-n * depth).tolist())))
        mesh = from_manifold(res)
        out.append(Body(b.name, mesh) if mesh is not None else b)
    shrunk = f", shrunk to {fit * size:.1f} mm to fit" if fit < 0.999 else ""
    return out, f"{mode} \"{text}\" on {face}, {depth:g} mm deep{shrunk}"


OPS = {
    "scale": op_scale, "rotate": op_rotate, "mirror": op_mirror, "lay_flat": op_lay_flat,
    "center": op_center, "centre": op_center, "cut": op_cut, "repair": op_repair, "hollow": op_hollow,
    "drill": op_drill, "emboss_text": op_emboss_text,
}


def apply_op(bodies: list[Body], op: dict, bed=(235.0, 235.0, 270.0)) -> tuple[list[Body], str]:
    """Apply one geometric op; returns (new bodies, human summary)."""
    if not isinstance(op, dict):
        raise MeshError("each op must be an object")
    fn = OPS.get(str(op.get("op", "")))
    if fn is None:
        raise MeshError(f"unknown op {op.get('op')!r}")
    out, summary = fn(bodies, op, bed)
    out = [b for b in out if b.mesh is not None and len(b.mesh.faces)]
    if not out:
        raise MeshError(f"{op.get('op')}: nothing would be left of the model")
    return out, summary


# ---------------------------------------------------------------------------------- analysis

def _thin_ratio(mesh: trimesh.Trimesh, threshold: float = 0.8) -> float:
    """Share of the surface that sits in walls thinner than `threshold` mm: sampled surface
    points with an opposite-facing surface less than `threshold` behind them."""
    area = float(mesh.area)
    if area <= 0 or not mesh.is_watertight:
        return 0.0
    n = int(min(40_000, max(2_000, area * 2)))
    pts, fidx = trimesh.sample.sample_surface(mesh, n, seed=7)
    normals = mesh.face_normals[fidx]
    pairs = cKDTree(pts).query_pairs(threshold * 1.5, output_type="ndarray")
    if not len(pairs):
        return 0.0
    a, b = pairs[:, 0], pairs[:, 1]
    opposite = (normals[a] * normals[b]).sum(axis=1) < -0.7
    sep = ((pts[a] - pts[b]) * normals[a]).sum(axis=1)
    thin = opposite & (sep > 0.01) & (sep < threshold)
    marked = np.zeros(len(pts), bool)
    marked[a[thin]] = True
    marked[b[thin]] = True
    return float(marked.mean())


def analyze(bodies: list[Body], bed=(235.0, 235.0, 270.0), layer_height: float = 0.2) -> dict:
    mesh = combined(bodies)
    lo, hi = mesh.bounds
    size = hi - lo
    area = float(mesh.area)
    volume = float(sum(abs(b.mesh.volume) for b in bodies))
    watertight = all(b.mesh.is_watertight and b.mesh.is_winding_consistent for b in bodies)
    open_edges, nonmanifold = _edge_stats(mesh)

    # filament: ~0.85 mm of shell (2 perimeters / 4 top-bottom layers) plus 18 % infill inside
    shell = min(volume, area * 0.85)
    material = shell + max(volume - shell, 0.0) * 0.18           # mm3
    grams = material / 1000 * PLA_DENSITY
    layers = max(1, int(math.ceil(size[2] / layer_height)))
    minutes = material / 2.2 / 60 + layers * 2 / 60              # ~2.2 mm3/s effective flow

    fn = mesh.face_normals
    centers_z = mesh.triangles_center[:, 2]
    down = (fn[:, 2] < -math.cos(math.radians(45))) & (centers_z > lo[2] + 0.3)
    overhang = float(mesh.area_faces[down].sum() / area) if area else 0.0

    fits = bool(size[0] <= bed[0] + 1e-6 and size[1] <= bed[1] + 1e-6 and size[2] <= bed[2] + 1e-6)
    issues: list[dict] = []
    if not fits:
        scale = min(bed[0] / size[0] if size[0] else 1, bed[1] / size[1] if size[1] else 1,
                    bed[2] / size[2] if size[2] else 1) * 0.97
        rotated = size[1] <= bed[0] and size[0] <= bed[1] and size[2] <= bed[2]
        if rotated:
            issues.append({"level": "warn", "text": f"Does not fit the bed as placed ({size[0]:.0f}×{size[1]:.0f} mm) "
                                                    "but fits rotated 90° about Z."})
        else:
            issues.append({"level": "error", "text": f"Too big for the {bed[0]:.0f}×{bed[1]:.0f}×{bed[2]:.0f} mm bed "
                                                     f"({size[0]:.0f}×{size[1]:.0f}×{size[2]:.0f} mm): scale by "
                                                     f"{scale:.2f} or cut it into pieces."})
    if open_edges:
        issues.append({"level": "warn", "text": f"Mesh is not closed ({open_edges} open edges); run repair before "
                                                "cut/hollow/drill/text (slicers usually cope)."})
    if nonmanifold:
        issues.append({"level": "warn", "text": f"{nonmanifold} non-manifold edges (more than two faces meet); "
                                                "run repair."})
    if size.max() < 2.0:
        issues.append({"level": "warn", "text": f"Very small ({size.max():.2f} mm): is it in inches or metres? "
                                                "Scale it up."})
    elif size.max() > 5000:
        issues.append({"level": "warn", "text": "Huge model: the file is probably in micrometres; scale it down."})
    thin = _thin_ratio(mesh) if len(mesh.faces) <= 2_000_000 else 0.0
    if thin > 0.02:
        issues.append({"level": "warn", "text": f"Thin walls: about {thin * 100:.0f}% of the surface is in features "
                                                "thinner than 0.8 mm (two nozzle widths); they may not print."})
    if overhang > 0.08:
        issues.append({"level": "info", "text": f"{overhang * 100:.0f}% of the surface overhangs more than 45°: "
                                                "enable supports or try lay_flat / rotate."})
    if len(mesh.faces) > 2_000_000:
        issues.append({"level": "info", "text": f"Dense mesh ({len(mesh.faces):,} triangles): edits will be slow."})

    return {
        "bbox_mm": {"x": round(float(size[0]), 2), "y": round(float(size[1]), 2), "z": round(float(size[2]), 2)},
        "bounds": {"min": [round(float(v), 3) for v in lo], "max": [round(float(v), 3) for v in hi]},
        "volume_cm3": round(volume / 1000, 3),
        "surface_area_cm2": round(area / 100, 2),
        "triangles": int(len(mesh.faces)),
        "watertight": bool(watertight),
        "est_filament_g": round(grams, 1),
        "est_print_minutes": round(minutes) if volume > 0 else None,
        "overhang_ratio": round(overhang, 3),
        "fits_bed": fits,
        "issues": issues,
    }
