"""Mesh I/O, every transform op, repair and analysis (on generated primitives)."""
from __future__ import annotations

import io
import math
import zipfile

import numpy as np
import pytest
import trimesh

from forge.models import mesh as M
from forge.models import threemf

BED = (235.0, 235.0, 270.0)


def box(sx, sy, sz, at=(0, 0, 0)) -> trimesh.Trimesh:
    b = trimesh.creation.box((sx, sy, sz))
    b.apply_translation(np.array(at, float) + [0, 0, sz / 2])
    return b


def block() -> list[M.Body]:
    return [M.Body("block", box(40, 30, 20))]


def op(bodies, **kw):
    return M.apply_op(bodies, kw, BED)


def vol(bodies) -> float:
    return sum(abs(b.mesh.volume) for b in bodies)


def test_scale_factor_and_target_size():
    out, s = op(block(), op="scale", factor=2)
    lo, hi = M.bounds(out)
    assert (hi - lo).tolist() == pytest.approx([80, 60, 40]) and lo[2] == pytest.approx(0)
    assert s == "scale ×2"
    out, _ = op(block(), op="scale", size_mm={"x": 100})
    assert (M.bounds(out)[1] - M.bounds(out)[0]).tolist() == pytest.approx([100, 75, 50])
    out, _ = op(block(), op="scale", size_mm={"x": 100, "z": 10}, uniform=False)
    assert (M.bounds(out)[1] - M.bounds(out)[0]).tolist() == pytest.approx([100, 30, 10])
    with pytest.raises(M.MeshError):
        op(block(), op="scale")
    with pytest.raises(M.MeshError):
        op(block(), op="scale", factor=0)


def test_rotate_keeps_resting_level_and_mirror_keeps_volume():
    out, s = op(block(), op="rotate", axis="x", degrees=90)
    lo, hi = M.bounds(out)
    assert (hi - lo).tolist() == pytest.approx([40, 20, 30]) and lo[2] == pytest.approx(0)
    assert "90" in s
    b = [M.Body("w", trimesh.creation.cone(radius=5, height=10))]
    out, _ = op(b, op="mirror", axis="z")
    assert out[0].mesh.volume > 0 and out[0].mesh.is_watertight
    assert M.bounds(out)[0][2] == pytest.approx(0) and M.bounds(out)[1][2] == pytest.approx(10)
    assert out[0].mesh.vertices[out[0].mesh.vertices[:, 2].argmin(), :2].tolist() == pytest.approx([0, 0])
    with pytest.raises(M.MeshError):
        op(block(), op="rotate", axis="w", degrees=10)


def test_lay_flat_puts_the_largest_face_down():
    tilted, _ = op([M.Body("plate", box(40, 30, 5))], op="rotate", axis="y", degrees=70)
    out, s = op(tilted, op="lay_flat")
    size = M.bounds(out)[1] - M.bounds(out)[0]
    assert size[2] == pytest.approx(5, abs=1e-6)
    assert M.bounds(out)[0][2] == pytest.approx(0)
    assert "12.0 cm²" in s


def test_center_on_bed():
    out, _ = op([M.Body("b", box(10, 10, 10, at=(500, -40, 30)))], op="center")
    lo, hi = M.bounds(out)
    assert ((lo + hi) / 2)[:2].tolist() == pytest.approx([117.5, 117.5]) and lo[2] == pytest.approx(0)


def test_cut_keeps_below_above_and_both():
    below, _ = op(block(), op="cut", axis="z", at_mm=5, keep="below")
    assert vol(below) == pytest.approx(40 * 30 * 5)
    above, _ = op(block(), op="cut", axis="z", at_mm=5, keep="above")
    assert vol(above) == pytest.approx(40 * 30 * 15) and M.bounds(above)[0][2] == pytest.approx(0)
    both, s = op(block(), op="cut", axis="z", at_mm=5, keep="both")
    assert len(both) == 2 and all(b.mesh.is_watertight for b in both)
    assert vol(both) == pytest.approx(40 * 30 * 20)
    assert all(b.mesh.bounds[0][2] == pytest.approx(0) for b in both)  # top half flipped onto the bed
    assert both[1].mesh.bounds[0][0] >= both[0].mesh.bounds[1][0] + M.GAP_MM - 1e-6
    assert "flipped" in s
    side, _ = op(block(), op="cut", axis="x", at_mm=10, keep="both")
    assert [round(vol([b])) for b in side] == [6000, 18000]
    with pytest.raises(M.MeshError):
        op(block(), op="cut", axis="z", at_mm=25)


def test_repair_fills_holes_and_fixes_normals():
    s = trimesh.creation.icosphere(subdivisions=3, radius=10)
    s.apply_translation([0, 0, 10])
    holey = s.copy()
    holey.update_faces(holey.triangles_center[:, 2] < 18.0)
    holey.remove_unreferenced_vertices()
    flipped = holey.copy()
    flipped.invert()
    assert not flipped.is_watertight
    out, summary = op([M.Body("s", flipped)], op="repair")
    m = out[0].mesh
    assert m.is_watertight and m.is_winding_consistent and m.volume > 0
    assert m.volume == pytest.approx(s.volume, rel=0.03)
    assert "filled 1 hole" in summary


def test_hollow_wall_thickness_and_drain():
    out, s = op(block(), op="hollow", wall_mm=2)
    cavity = 40 * 30 * 20 - vol(out)
    assert cavity == pytest.approx(36 * 26 * 16, rel=0.03)
    assert out[0].mesh.is_watertight
    drained, s2 = op(block(), op="hollow", wall_mm=2, drain_hole_mm=4)
    assert vol(drained) < vol(out) and "drain" in s2
    with pytest.raises(M.MeshError):
        op([M.Body("thin", box(10, 10, 2))], op="hollow", wall_mm=2)


def test_drill_along_each_axis():
    for axis, at, expect in (("z", None, math.pi * 2.5 ** 2 * 20), ("x", [10, 10], math.pi * 2.5 ** 2 * 40),
                             ("y", [5, 5], math.pi * 2.5 ** 2 * 30)):
        out, s = op(block(), op="drill", diameter_mm=5, axis=axis, at=at)
        assert 24000 - vol(out) == pytest.approx(expect, rel=0.03), axis
        assert out[0].mesh.is_watertight
    _, s = op(block(), op="drill", diameter_mm=5, axis="z")
    assert "(20.0, 15.0)" in s
    with pytest.raises(M.MeshError):
        op(block(), op="drill", diameter_mm=5, axis="z", at=[100, 100])


def test_emboss_and_engrave_text():
    up, s = op(block(), op="emboss_text", text="Forge", face="top", depth_mm=1, size_mm=8)
    assert vol(up) > 24000 and M.bounds(up)[1][2] == pytest.approx(21)
    assert up[0].mesh.is_watertight and "emboss" in s
    down, _ = op(block(), op="emboss_text", text="Forge", face="front", depth_mm=1, size_mm=8, mode="engrave")
    assert vol(down) < 24000 and M.bounds(down)[0][1] == pytest.approx(-15)
    big, s = op(block(), op="emboss_text", text="WIDE TEXT HERE", face="top", depth_mm=1, size_mm=30)
    assert "shrunk" in s and (M.bounds(big)[1] - M.bounds(big)[0])[0] == pytest.approx(40)
    cs = M.text_section("Hi", 10)
    x0, y0, x1, y1 = cs.bounds()
    assert y1 - y0 == pytest.approx(10, rel=0.02) and cs.area() > 0
    with pytest.raises(M.MeshError):
        op(block(), op="emboss_text", text="", face="top")


def test_unknown_op_and_bad_args():
    with pytest.raises(M.MeshError):
        op(block(), op="explode")
    with pytest.raises(M.MeshError):
        M.apply_op(block(), "scale", BED)


def test_analysis_fields_and_issues():
    a = M.analyze(block(), BED)
    assert a["bbox_mm"] == {"x": 40.0, "y": 30.0, "z": 20.0}
    assert a["volume_cm3"] == pytest.approx(24.0) and a["surface_area_cm2"] == pytest.approx(52.0)
    assert a["watertight"] is True and a["fits_bed"] is True and a["triangles"] == 12
    assert 5 < a["est_filament_g"] < 24 * 1.24
    assert a["est_print_minutes"] > 0
    assert a["overhang_ratio"] == 0 and a["issues"] == []
    big = M.analyze([M.Body("big", box(300, 100, 10))], BED)
    assert big["fits_bed"] is False
    assert any(i["level"] == "error" and "scale by" in i["text"] for i in big["issues"])
    # a T: the bar's underside overhangs
    t = [M.Body("t", trimesh.util.concatenate([box(10, 10, 30), box(60, 10, 5, at=(0, 0, 30))]))]
    assert M.analyze(t, BED)["overhang_ratio"] > 0.1
    thin = M.analyze([M.Body("sheet", box(50, 50, 0.4))], BED)
    assert any("Thin walls" in i["text"] for i in thin["issues"])
    open_mesh = box(10, 10, 10)
    open_mesh.update_faces(np.arange(len(open_mesh.faces)) != 0)
    a = M.analyze([M.Body("open", open_mesh)], BED)
    assert a["watertight"] is False and any("not closed" in i["text"] for i in a["issues"])


def test_load_save_stl_obj_3mf(tmp_path):
    stl = tmp_path / "a.stl"
    box(10, 20, 30).export(stl)
    bodies = M.load(stl)
    assert len(bodies) == 1 and bodies[0].name == "a" and bodies[0].mesh.is_watertight
    obj = tmp_path / "b.obj"
    box(5, 5, 5).export(obj)
    assert M.load(obj)[0].mesh.volume == pytest.approx(125)
    renamed = tmp_path / "noext"
    renamed.write_bytes(stl.read_bytes())
    assert M.detect_format(renamed) == "stl"
    two = [M.Body("left", box(10, 10, 10)), M.Body("right & co", box(5, 5, 5, at=(20, 0, 0)))]
    path = M.save(two, tmp_path / "v1")
    assert path.suffix == ".3mf" and M.detect_format(path) == "3mf"
    back = M.load(path)
    assert [b.name for b in back] == ["left", "right & co"]
    assert back[1].mesh.volume == pytest.approx(125)
    single = M.save([two[0]], tmp_path / "v2")
    assert single.suffix == ".stl"
    with pytest.raises(M.MeshError):
        bad = tmp_path / "bad.stl"
        bad.write_text("not a mesh at all")
        M.load(bad)


def test_3mf_components_transforms_and_production_paths():
    """A Bambu/Orca-style 3MF: the build item references an object whose mesh lives in another
    model file (p:path) through a component with a transform; units in cm."""
    v = "".join(f'<vertex x="{x}" y="{y}" z="{z}"/>' for x, y, z in trimesh.creation.box((1, 1, 1)).vertices.tolist())
    t = "".join(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in trimesh.creation.box((1, 1, 1)).faces.tolist())
    obj = (f'<?xml version="1.0"?><model unit="centimeter" xmlns="{threemf.CORE_NS}"><resources>'
           f'<object id="1" type="model"><mesh><vertices>{v}</vertices><triangles>{t}</triangles></mesh></object>'
           f'</resources><build/></model>')
    root = (f'<?xml version="1.0"?><model unit="centimeter" xmlns="{threemf.CORE_NS}" xmlns:p="{threemf.PROD_NS}">'
            f'<resources><object id="2" name="Cube part" type="model"><components>'
            f'<component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/>'
            f'</components></object></resources>'
            f'<build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 1"/></build></model>')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("_rels/.rels", '<Relationships><Relationship Target="/3D/3dmodel.model" Id="r" '
                                   'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
        zf.writestr("3D/3dmodel.model", root)
        zf.writestr("3D/Objects/object_1.model", obj)
    bodies = threemf.read_3mf(buf.getvalue())
    assert len(bodies) == 1
    name, verts, faces = bodies[0]
    assert name == "Cube part" and faces.shape == (12, 3)
    # unit cube (cm) moved by 2 cm in x and 1 cm in z -> mm
    assert verts.min(axis=0).tolist() == pytest.approx([15, -5, 5])
    assert verts.max(axis=0).tolist() == pytest.approx([25, 5, 15])
