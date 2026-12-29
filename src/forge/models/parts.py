"""Parts: split a model into parts, export the viewer GLB, and explain parts with the AI.

Parts are the bodies of a multi-object model (3MF objects, Forma parts, cut pieces), else the
connected components of a single mesh. Ids p0..pN go by volume, largest first; the GLB has one
node per part named by its id (mm, Z up as on the printer; the viewer converts to Y up).
"""
from __future__ import annotations

import asyncio
import logging
import re
from pathlib import Path

import manifold3d as m3
import numpy as np
import trimesh
from trimesh.visual import TextureVisuals
from trimesh.visual.material import PBRMaterial

from .mesh import Body, from_manifold, manifold
from .render import render, to_jpeg

log = logging.getLogger(__name__)

PALETTE = ["#22d3ee", "#f472b6", "#a3e635", "#fbbf24", "#a78bfa", "#fb923c", "#34d399", "#60a5fa",
           "#f87171", "#e879f9", "#facc15", "#2dd4bf", "#c084fc", "#4ade80", "#fda4af", "#93c5fd"]
MAX_PARTS = 32
# The viewer GLB only: files, slicing, analysis and fit checks keep every triangle.
DISPLAY_FACES = 300_000
DISPLAY_STEPS_MM = (0.01, 0.03, 0.08)
TEXT_FIELDS = ("name", "description", "function", "print_notes")


def pretty(name: str) -> str:
    """'hinge_pin' -> 'Hinge pin', 'post_0' -> 'Post 1'."""
    name = (name or "").strip()
    m = re.fullmatch(r"(.*?)[_ -](\d+)", name)
    if m and m.group(1):
        name = f"{m.group(1)} {int(m.group(2)) + 1}"
    name = re.sub(r"[_]+", " ", name).strip()
    return name[:1].upper() + name[1:] if name else ""


def _volume(m: trimesh.Trimesh) -> float:
    return abs(float(m.volume)) if m.is_watertight else float(np.prod(m.extents)) * 0.5


def split(bodies: list[Body]) -> list[tuple[str, trimesh.Trimesh]]:
    """(source name, mesh) per part, largest first, at most MAX_PARTS (the smallest extra pieces
    are merged into their nearest kept part)."""
    if len(bodies) > 1:
        pieces = [(b.name, b.mesh) for b in bodies]
    else:
        mesh = bodies[0].mesh
        comps = mesh.split(only_watertight=False) if len(mesh.faces) else []
        if len(comps) <= 1:
            pieces = [(bodies[0].name, mesh)]
        else:
            total = sum(_volume(c) for c in comps) or 1.0
            pieces = [("", c) for c in comps]
            # dust (< 0.1 % of the volume) joins its nearest real piece
            big = [p for p in pieces if _volume(p[1]) >= total * 1e-3] or pieces
            dust = [p for p in pieces if _volume(p[1]) < total * 1e-3] if len(big) < len(pieces) else []
            pieces = _merge_into(big, dust)
    pieces.sort(key=lambda p: -_volume(p[1]))
    if len(pieces) > MAX_PARTS:
        pieces = _merge_into(pieces[:MAX_PARTS], pieces[MAX_PARTS:])
        pieces.sort(key=lambda p: -_volume(p[1]))
    return pieces


def _merge_into(keep: list[tuple[str, trimesh.Trimesh]], extra: list[tuple[str, trimesh.Trimesh]]):
    if not extra:
        return list(keep)
    groups = [[m] for _, m in keep]
    centres = np.array([m.bounds.mean(axis=0) for _, m in keep])
    for _, m in extra:
        k = int(np.argmin(((centres - m.bounds.mean(axis=0)) ** 2).sum(axis=1)))
        groups[k].append(m)
    return [(keep[k][0], trimesh.util.concatenate(g) if len(g) > 1 else g[0]) for k, g in enumerate(groups)]


def describe(pieces: list[tuple[str, trimesh.Trimesh]], previous: list[dict] | None = None) -> list[dict]:
    """Part records (contract shape). AI explanations carry over from `previous` when the part
    count is unchanged (a scale or rotate keeps the parts)."""
    all_v = np.concatenate([m.vertices for _, m in pieces])
    lo, hi = all_v.min(axis=0), all_v.max(axis=0)
    centre = (lo + hi) / 2
    diag = float(np.linalg.norm(hi - lo)) or 1.0
    keep_text = previous is not None and len(previous) == len(pieces)
    parts = []
    n = len(pieces)
    for i, (src, m) in enumerate(pieces):
        c = m.bounds.mean(axis=0)
        d = c - centre
        if np.linalg.norm(d) > 1e-3 * diag:
            explode = d / np.linalg.norm(d)
        elif n == 1 or i == 0:
            explode = np.array([0.0, 0.0, 1.0])
        else:  # coincident centres: fan out radially
            a = 2 * np.pi * (i - 1) / max(n - 1, 1)
            explode = np.array([np.cos(a), np.sin(a), 0.3])
            explode /= np.linalg.norm(explode)
        part = {
            "id": f"p{i}",
            "name": pretty(src) or (f"Part {i + 1}" if n > 1 else "Model"),
            "description": "", "function": "", "print_notes": "",
            "color": PALETTE[i % len(PALETTE)],
            "bbox_mm": {"min": [round(float(v), 3) for v in m.bounds[0]],
                        "max": [round(float(v), 3) for v in m.bounds[1]]},
            "centroid": [round(float(v), 3) for v in c],
            "volume_cm3": round(_volume(m) / 1000, 3),
            "explode": [round(float(v), 4) for v in explode],
            "triangles": int(len(m.faces)),
        }
        if src:
            part["source_name"] = src
        if keep_text and previous[i].get("explained"):  # AI text survives; generated names do not
            for f in TEXT_FIELDS:
                if previous[i].get(f):
                    part[f] = previous[i][f]
            part["explained"] = True
        parts.append(part)
    return parts


def lighten(meshes: list[trimesh.Trimesh]) -> list[trimesh.Trimesh]:
    """Meshes for display with fewer triangles, once a model has more than displays draw smoothly. The coarser steps
    are taken only when a finer one leaves too many. A part that is no closed solid stays as it is."""
    out = meshes
    for tolerance in DISPLAY_STEPS_MM:
        if sum(len(m.faces) for m in out) <= DISPLAY_FACES:
            break
        out = [_simpler(m, tolerance) for m in meshes]
    return out


def _simpler(mesh: trimesh.Trimesh, tolerance: float) -> trimesh.Trimesh:
    mf = manifold(mesh)
    if mf.status() != m3.Error.NoError:
        return mesh
    less = from_manifold(mf.simplify(tolerance))
    return less if less is not None and len(less.faces) < len(mesh.faces) else mesh


def _creased(mesh: trimesh.Trimesh, angle: float = np.pi / 6) -> trimesh.Trimesh:
    """With normals of its own that stay sharp at edges: long triangles would smear a smooth shading over flat faces."""
    groups = trimesh.graph.connected_component_labels(mesh.face_adjacency[mesh.face_adjacency_angles <= angle],
                                                      node_count=len(mesh.faces))
    corners = np.stack([mesh.faces.ravel(), np.repeat(groups, 3)], axis=1)
    keys, index = np.unique(corners[:, 0].astype(np.int64) * len(mesh.faces) + corners[:, 1], return_inverse=True)
    # Every face counts with its area and its angle there, so a sliver beside a large face does not tilt it.
    weight = mesh.face_angles.ravel() * np.repeat(mesh.area_faces, 3)
    normals = np.stack([np.bincount(index, weight * np.repeat(mesh.face_normals[:, k], 3)) for k in range(3)], axis=1)
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)
    return trimesh.Trimesh(mesh.vertices[keys // len(mesh.faces)], index.reshape(-1, 3), vertex_normals=normals,
                           process=False)


def export_glb(pieces: list[tuple[str, trimesh.Trimesh]], parts: list[dict], path: Path) -> None:
    scene = trimesh.Scene()
    for (_, full), m, p in zip(pieces, lighten([m for _, m in pieces]), parts):
        mesh = trimesh.Trimesh(m.vertices, m.faces, process=False) if m is full else _creased(m)
        c = p["color"].lstrip("#")
        rgba = [int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16), 255]
        mesh.visual = TextureVisuals(material=PBRMaterial(name=p["id"], baseColorFactor=rgba,
                                                          metallicFactor=0.1, roughnessFactor=0.55))
        scene.add_geometry(mesh, node_name=p["id"], geom_name=p["id"])
    data = scene.export(file_type="glb")
    tmp = path.with_suffix(".glb.tmp")
    tmp.write_bytes(data)
    tmp.replace(path)


def thumbnail(pieces: list[tuple[str, trimesh.Trimesh]], path: Path, size=(512, 384)) -> None:
    img = render([m for _, m in pieces], size=size, view="iso")
    tmp = path.with_suffix(".png.tmp")
    img.save(tmp, "PNG", optimize=True)
    tmp.replace(path)


# ---------------------------------------------------------------------------------- explain

SYSTEM = (
    "You are a mechanical design expert explaining a 3D-printable model to its owner. You get "
    "renders of the model (each part in its own colour, labelled with its id) and the geometry of "
    "every part. For each part give: a short specific name (2-4 words), a one-sentence description "
    "of what it looks like, its function in the assembly, and practical FDM print notes "
    "(orientation, supports, infill/strength, tolerances). Be concrete; no filler."
)

SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "parts": {"type": "array", "items": {
            "type": "object",
            "properties": {"id": {"type": "string"}, "name": {"type": "string"},
                           "description": {"type": "string"}, "function": {"type": "string"},
                           "print_notes": {"type": "string"}},
            "required": ["id", "name", "description", "function", "print_notes"]}},
    },
    "required": ["parts"],
}


def _geometry_line(p: dict) -> str:
    lo, hi = np.array(p["bbox_mm"]["min"]), np.array(p["bbox_mm"]["max"])
    s = hi - lo
    return (f"- {p['id']} ({p['color']}{', named ' + repr(p['source_name']) if p.get('source_name') else ''}): "
            f"{s[0]:.1f}×{s[1]:.1f}×{s[2]:.1f} mm, {p['volume_cm3']:.2f} cm³, centre "
            f"({p['centroid'][0]:.1f}, {p['centroid'][1]:.1f}, {p['centroid'][2]:.1f}), {p['triangles']} triangles")


def generic(parts: list[dict]) -> list[dict]:
    """Geometric descriptions when no AI is available."""
    out = []
    n = len(parts)
    for i, p in enumerate(parts):
        lo, hi = np.array(p["bbox_mm"]["min"]), np.array(p["bbox_mm"]["max"])
        s = hi - lo
        rank = "largest" if i == 0 and n > 1 else ("smallest" if i == n - 1 and n > 1 else "")
        who = f"The {rank} part" if rank else (f"Part {i + 1}" if n > 1 else "The model")
        q = dict(p)
        q.setdefault("name", f"Part {i + 1}")
        if not q.get("description"):
            q["description"] = f"{who}: {s[0]:.1f} × {s[1]:.1f} × {s[2]:.1f} mm, {p['volume_cm3']:.2f} cm³."
        out.append(q)
    return out


def views(pieces, parts, size=(640, 480)) -> list[bytes]:
    meshes = [m for _, m in pieces]
    colors = [p["color"] for p in parts]
    labels = [(p["id"], np.array(p["centroid"])) for p in parts]
    return [to_jpeg(render(meshes, colors, size=size, view=v, labels=labels, grid=False, ssaa=1))
            for v in ("iso", "front", "top", "iso_back")]


async def explain(ai, model: dict, pieces, parts: list[dict]) -> list[dict]:
    """Name and explain every part with the vision model; generic text without AI."""
    if ai is None or not getattr(ai, "available", False):
        return generic(parts)
    images = await asyncio.to_thread(views, pieces, parts)
    desc = re.sub(r"\s+", " ", str(model.get("description") or ""))[:1500]
    user = (f"Model: {model.get('title') or 'untitled'}\n"
            f"Source: {model.get('source') or '?'}; description: {desc or '(none)'}\n"
            f"Parts ({len(parts)}), largest first:\n" + "\n".join(_geometry_line(p) for p in parts) +
            "\n\nThe images show iso, front, top and rear-iso views with each part labelled by id.")
    try:
        data = await ai.complete(SYSTEM, user, images=images, json_schema=SCHEMA, max_tokens=3000)
    except Exception as exc:  # noqa: BLE001 - AI failures degrade to generic text
        log.warning("part explanation failed: %s", exc)
        return generic(parts)
    by_id = {str(p.get("id")): p for p in (data or {}).get("parts", []) if isinstance(p, dict)}
    out = []
    for p in parts:
        got = by_id.get(p["id"], {})
        q = dict(p)
        for f in TEXT_FIELDS:
            v = got.get(f)
            if isinstance(v, str) and v.strip():
                q[f] = v.strip()[:600]
        q["explained"] = bool(got)
        out.append(q)
    return generic(out)
