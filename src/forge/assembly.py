"""Rigid assembly contact in printer mm. The primary retains its source origin."""
from __future__ import annotations

import math

import fcl
import manifold3d as m3
import numpy as np
from scipy.spatial.transform import Rotation

from .models.mesh import bounds, combined
from .playground import PlaygroundError

AXES = {"left": (-1, 0, 0), "right": (1, 0, 0), "front": (0, -1, 0),
        "back": (0, 1, 0), "up": (0, 0, 1), "down": (0, 0, -1)}
CONTACT_MM = 0.005


def _controller():
    """Approximate the HUD's generic controller, including grips, sticks and buttons."""
    def cube(size):
        return m3.Manifold.cube(size, center=True)

    ball = m3.Manifold.sphere(1, 32)
    parts = [ball.scale((74, 40, 21)).translate((0, 8, 0)),
             cube((24, 8, 4)).translate((-30, -16, 21)),
             cube((8, 24, 4)).translate((-30, -16, 21)),
             m3.Manifold.cylinder(3, 3, center=True).translate((0, 22, 21))]
    for sign in (-1, 1):
        parts.append(ball.scale((24, 46, 21)).rotate((0, 0, -sign * math.degrees(.35)))
                     .translate((sign * 46, -30, -4)))
        parts.append(cube((52, 10, 12)).rotate((0, 0, -sign * math.degrees(.18)))
                     .translate((sign * 32, 44, 8)))
    for x, y in [(-30, 12), (26, -16)]:
        parts.append(m3.Manifold.cylinder(12, 7, 6, 16, True).translate((x, y, 20)))
        parts.append(m3.Manifold.cylinder(4, 8.5, 9.5, 18, True).translate((x, y, 27)))
    for x, y in [(30, 16), (38, 8), (22, 8), (30, 0)]:
        parts.append(m3.Manifold.cylinder(4, 4.2, center=True).translate((x, y, 22)))
    return m3.Manifold.batch_boolean(parts, m3.OpType.Add)


def _geometry(part, library):
    """Build one triangle hierarchy per part. Volume requires a closed solid."""
    shape = part["shape"]
    rotation = Rotation.from_euler("XYZ", part.get("rotation", [0, 0, 0]), degrees=True).as_matrix()
    linear = rotation * part.get("scale", 1)
    offset = np.array(part.get("position", [0, 0, 0]), dtype=float)
    if shape == "model":
        if library is None:
            raise PlaygroundError("Model library unavailable", 503)
        bodies = library.load_bodies(part["model_id"])
        if part["id"] != "base":
            lo, hi = bounds(bodies)
            offset -= linear @ ((lo + hi) / 2)
        solids = []
        for body in bodies:
            mesh = body.mesh
            if not mesh.is_volume:
                break
            solid = m3.Manifold(m3.Mesh64(vert_properties=np.asarray(mesh.vertices),
                                         tri_verts=np.asarray(mesh.faces, dtype=np.uint64)))
            if solid.status() != m3.Error.NoError or solid.is_empty():
                break
            solids.append(solid)
        obj = m3.Manifold.batch_boolean(solids, m3.OpType.Add) if len(solids) == len(bodies) else None
    elif shape == "controller":
        obj = _controller()
    elif shape == "sphere":
        obj = m3.Manifold.sphere(part["radius"], 64)
    elif shape == "cylinder":
        obj = m3.Manifold.cylinder(part["height"], part["radius"], circular_segments=48, center=True)
    else:
        obj = m3.Manifold.cube(part["size"], center=True)
    if obj is not None:
        obj = obj.transform(np.column_stack((linear, offset)))
        if obj.status() != m3.Error.NoError or obj.is_empty():
            raise PlaygroundError(f"Invalid solid for {part['id']}", 422)
        mesh = obj.to_mesh64()
        vertices, faces = mesh.vert_properties[:, :3], mesh.tri_verts
    else:
        mesh = combined(bodies)
        vertices, faces = mesh.vertices @ linear.T + offset, mesh.faces
    if not len(faces) or not np.isfinite(vertices).all():
        raise PlaygroundError(f"Invalid geometry for {part['id']}", 422)
    tree = fcl.BVHModel()
    tree.beginModel(len(faces), len(vertices))
    tree.addSubModel(vertices, faces)
    tree.endModel()
    box = np.array([vertices.min(axis=0), vertices.max(axis=0)])
    return fcl.CollisionObject(tree), obj, box


def _measure(moving, fixed, shift):
    a, solid_a, box_a = moving
    b, solid_b, box_b = fixed
    gap = fcl.distance(a, b, fcl.DistanceRequest(), fcl.DistanceResult())
    if gap < 0 and fcl.collide(a, b, fcl.CollisionRequest(), fcl.CollisionResult()):
        gap = 0.0
    if not math.isfinite(gap) or gap < 0:
        raise PlaygroundError("Could not measure the surface distance", 422)
    volume = None
    if solid_a is not None and solid_b is not None:
        volume = 0.0
        if np.all(box_a[0] + shift <= box_b[1]) and np.all(box_a[1] + shift >= box_b[0]):
            intersection = solid_a.translate(shift) ^ solid_b
            volume = intersection.volume()
            if intersection.status() != m3.Error.NoError or not math.isfinite(volume):
                raise PlaygroundError("Solid intersection failed", 422)
            volume = max(0., volume)
    overlap = volume is not None and volume > 1e-8
    return {"gap_mm": 0.0 if overlap else gap, "intersection_mm3": volume,
            "state": "overlap" if overlap else "contact" if gap <= CONTACT_MM else "separated"}


def contact(scene, library, ref_id, direction=None):
    """Conservative advancement. A translation shorter than the closest surface
    distance cannot cross a wall, even if the wall is thinner than a step."""
    if not scene.get("model_id"):
        raise PlaygroundError("Bind a primary model first", 422)
    base = {"id": "base", "shape": "model", "model_id": scene["model_id"], **scene.get("model_transform", {})}
    parts = {p["id"]: p for p in [base, *scene["refs"]] if p.get("visible", True)}
    if ref_id not in parts or len(parts) < 2:
        raise PlaygroundError("Choose a visible part and show at least one other part", 422)
    source = parts[ref_id]
    moving = _geometry(source, library)
    fixed = {key: _geometry(p, library) for key, p in parts.items() if key != ref_id}
    before = np.array(source.get("position", [0, 0, 0]), dtype=float)
    axis = np.array(AXES[direction]) if direction else np.zeros(3)
    travel = 0.0
    for _ in range(128):
        shift = axis * travel
        moving[0].setTranslation(shift)
        pairs = [{"id": key, **_measure(moving, obj, shift)} for key, obj in fixed.items()]
        gap = min(p["gap_mm"] for p in pairs)
        if not direction or gap <= CONTACT_MM:
            break
        # Stop when every obstacle is behind us or outside the swept box.
        a = moving[2] + shift
        a[0, axis < 0], a[1, axis > 0] = -np.inf, np.inf
        if not any(np.all(a[0] <= box[1]) and np.all(a[1] >= box[0]) for _, _, box in fixed.values()):
            raise PlaygroundError("No surface in that direction. Align the parts first", 422)
        travel += math.floor(gap * 1000) / 1000
    else:
        raise PlaygroundError("Contact search limit reached. Move closer and retry", 422)
    if direction and any(p["state"] == "overlap" for p in pairs):
        raise PlaygroundError("Parts overlap. Separate them before sliding to contact", 422)
    return {"ref_id": ref_id, "before_mm": before.tolist(), "position": (before + axis * travel).round(3).tolist(),
            "travel_mm": round(travel, 3), "pairs": pairs, "contact_mm": CONTACT_MM,
            "proxies": [key for key, p in parts.items() if p["shape"] == "controller"]}
