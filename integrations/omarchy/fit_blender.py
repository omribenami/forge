"""Background Blender worker. All inputs and outputs live in a temporary directory."""
import json
import math
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree


def load(name, pose):
    bpy.ops.wm.stl_import(filepath=str(Path(name + ".stl").resolve()))
    obj = bpy.context.active_object
    if obj is None or obj.type != "MESH" or not obj.data.polygons:
        raise ValueError("Empty STL")
    obj.name = name
    center = sum((Vector(v) for v in obj.bound_box), Vector()) / 8 if name == "ref" else Vector()
    # Match Three.js intrinsic XYZ and bake the scale before measuring volume.
    matrix = Matrix.Translation(Vector(pose.get("position", [0]*3)))
    for axis, degrees in zip("XYZ", pose.get("rotation", [0]*3)):
        matrix @= Matrix.Rotation(math.radians(degrees), 4, axis)
    obj.data.transform(matrix @ Matrix.Scale(pose.get("scale", 1), 4) @ Matrix.Translation(-center))
    obj.data.update()
    return obj


def solid_volume(mesh):
    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        if not bm.faces:
            return 0.0
        if any(not e.is_manifold or not e.is_contiguous for e in bm.edges):
            return None
        volume = bm.calc_volume(signed=True)
        return volume if volume > 0 else None
    finally:
        bm.free()


def sample(source, target):
    vertices = source.data.vertices
    tree = BVHTree.FromObject(target, bpy.context.evaluated_depsgraph_get())
    return min(tree.find_nearest(vertices[i].co)[3]
               for i in range(0, len(vertices), max(1, math.ceil(len(vertices)/5000))))


def measure(base, ref):
    bpy.context.view_layer.update()
    result = {"sampled_surface_distance_mm": min(sample(base, ref), sample(ref, base)),
              "intersection_mm3": None,
              "limits": "Static pose only. Vertex samples can miss closest points. No clearance, insertion or tolerance guarantee."}
    volumes = [solid_volume(o.data) for o in (base, ref)]
    if not all(volumes):
        result["unreliable_inputs"] = [o.name for o, v in zip((base, ref), volumes) if not v]
        return result
    modifier = base.modifiers.new("Overlap", "BOOLEAN")
    modifier.operation = "INTERSECT"
    modifier.solver = "MANIFOLD"
    modifier.object = ref
    bpy.context.view_layer.objects.active = base
    if bpy.ops.object.modifier_apply(modifier=modifier.name) != {'FINISHED'}:
        raise ValueError("Boolean failed")
    volume = solid_volume(base.data)
    if volume is None or volume > min(volumes) + 1e-4:
        result["warning"] = "Inconsistent intersection mesh"
    else:
        result["intersection_mm3"] = volume
    return result


bpy.ops.wm.read_factory_settings(use_empty=True)
poses = json.loads(Path("pose.json").read_text())
report = measure(load("base", poses[0]), load("ref", poses[1]))
Path("report.json").write_text(json.dumps(report, allow_nan=False))
