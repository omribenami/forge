"""Run in Blender with --disable-autoexec -b assembly.blend -P blend_pose.py -- anchor-name base.stl reference.stl.
Two-body assembly only. Require the same oriented vertices, allowing STL recentering.
"""
import json
import sys

import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree


def center(points):
    return Vector([(min(axis)+max(axis))/2 for axis in zip(*points)])


def deviation(source, target):
    tree = KDTree(len(target))
    for i, v in enumerate(target):
        tree.insert(v, i)
    tree.balance()
    return max(tree.find(v)[2] for v in source)


def match(objects, path):
    source = [o.matrix_world @ v.co for o in objects for v in o.data.vertices]
    bpy.ops.wm.stl_import(filepath=path)
    obj = bpy.context.active_object
    actual = [obj.matrix_world @ v.co for v in obj.data.vertices]
    shift = center(source) - center(actual)
    shifted = [v + shift for v in actual]
    error = max(deviation(source, shifted), deviation(shifted, source))
    if error > 0.01:
        raise ValueError(f"Assembly vertices differ by {error:.4f} mm. Pose unavailable")
    return center(source), shift, error


anchor, base, ref = sys.argv[sys.argv.index("--")+1:]
meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
primary = next(o for o in meshes if o.name == anchor)
_, offset, e1 = match([primary], base)
origin, _, e2 = match([o for o in meshes if o != primary], ref)
print(json.dumps({"position": [round(x, 4) for x in origin-offset],
                  "rotation": [0,0,0], "scale": 1, "max_vertex_error_mm": max(e1,e2)}))
