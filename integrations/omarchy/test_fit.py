"""Offline Blender integration tests. Run with Forge's Python and Blender on PATH."""
import runpy
import shutil
import unittest
from pathlib import Path

import trimesh

tool = runpy.run_path(str(Path(__file__).with_name("run")))


@unittest.skipUnless(shutil.which("blender"), "Blender required")
class FitTests(unittest.TestCase):
    def get(self, path, **kwargs):
        if path == "/playground":
            return {"scene": self.scene}
        return self.files[path]

    def setUp(self):
        base = trimesh.creation.box([10, 10, 10])
        ref = trimesh.creation.box([4, 2, 2])
        ref.apply_translation([50, 20, 10])
        self.files = {"/models/a/stl": base.export(file_type="stl"),
                      "/models/b/stl": ref.export(file_type="stl")}
        self.ref = {"shape": "model", "model_id": "b", "id": "r", "scale": 2,
                    "rotation": [0, 0, 90], "position": [16, 0, 0]}
        self.scene = {"model_id": "a", "model_transform": {"position": [10, 0, 0]}, "refs": [self.ref]}

    def measure(self):
        return tool["check_fit"](self, {"ref_id": "r", "check_fit": True})

    def test_transformed_overlap(self):
        self.assertAlmostEqual(self.measure()["intersection_mm3"], 32, places=3)

    def test_gap(self):
        self.ref["position"][0] = 20
        report = self.measure()
        self.assertEqual(report["intersection_mm3"], 0)
        self.assertAlmostEqual(report["sampled_surface_distance_mm"], 3, places=3)

    def test_open_mesh(self):
        mesh = trimesh.creation.box()
        mesh.update_faces([0, 1])
        self.files["/models/b/stl"] = mesh.export(file_type="stl")
        self.assertIsNone(self.measure()["intersection_mm3"])


if __name__ == "__main__":
    unittest.main()
