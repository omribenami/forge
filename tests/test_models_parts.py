"""Parts: splitting, ids, colors, explode vectors, the viewer GLB, renders and AI explanations."""
from __future__ import annotations

import json
import struct

import numpy as np
import pytest
import trimesh
from PIL import Image

from forge.models import parts as P
from forge.models.mesh import Body
from forge.models.render import render


def box(sx, sy, sz, at=(0, 0, 0)) -> trimesh.Trimesh:
    b = trimesh.creation.box((sx, sy, sz))
    b.apply_translation(np.array(at, float) + [0, 0, sz / 2])
    return b


def glb_json(data: bytes) -> dict:
    assert data[:4] == b"glTF"
    n = struct.unpack("<I", data[12:16])[0]
    return json.loads(data[20:20 + n])


def test_connected_components_become_parts_sorted_by_volume():
    mesh = trimesh.util.concatenate([box(10, 10, 10, at=(40, 0, 0)), box(20, 20, 20)])
    pieces = P.split([Body("pair", mesh)])
    assert len(pieces) == 2
    parts = P.describe(pieces)
    assert [p["id"] for p in parts] == ["p0", "p1"]
    assert parts[0]["volume_cm3"] == pytest.approx(8.0) and parts[1]["volume_cm3"] == pytest.approx(1.0)
    assert parts[0]["color"] != parts[1]["color"]
    assert parts[1]["bbox_mm"] == {"min": [35.0, -5.0, 0.0], "max": [45.0, 5.0, 10.0]}
    # explode: unit vector from the model centre towards the part
    assert np.linalg.norm(parts[1]["explode"]) == pytest.approx(1, abs=1e-3)
    assert parts[1]["explode"][0] > 0.9 and parts[0]["explode"][0] < 0


def test_single_body_is_one_part_and_bodies_keep_names():
    one = P.describe(P.split([Body("bracket_left", box(10, 10, 10))]))
    assert len(one) == 1 and one[0]["name"] == "Bracket left" and one[0]["explode"] == [0, 0, 1]
    bodies = [Body("hinge_pin", box(2, 2, 20)), Body("base", box(40, 40, 5)),
              Body("post_0", box(3, 3, 3, at=(30, 0, 0)))]
    parts = P.describe(P.split(bodies))
    assert [p["name"] for p in parts] == ["Base", "Hinge pin", "Post 1"]
    assert parts[0]["source_name"] == "base"


def test_coincident_centres_fan_out():
    outer = box(20, 20, 20)
    inner = box(4, 4, 4, at=(0, 0, 8))
    parts = P.describe(P.split([Body("outer", outer), Body("inner", inner)]))
    for p in parts:
        assert np.linalg.norm(p["explode"]) == pytest.approx(1, abs=1e-3)


def test_too_many_pieces_are_merged():
    cubes = [box(1 + i * 0.01, 1, 1, at=(i * 3, 0, 0)) for i in range(P.MAX_PARTS + 8)]
    pieces = P.split([Body("many", trimesh.util.concatenate(cubes))])
    assert len(pieces) == P.MAX_PARTS
    assert sum(len(m.faces) for _, m in pieces) == 12 * (P.MAX_PARTS + 8)


def test_text_survives_when_the_part_count_is_unchanged():
    pieces = P.split([Body("a", box(10, 10, 10)), Body("b", box(5, 5, 5, at=(20, 0, 0)))])
    first = P.describe(pieces)
    first[0].update(description="the base", name="Base plate", explained=True)
    first[1].update(name="Renamed but not explained")
    again = P.describe(pieces, first)
    assert again[0]["description"] == "the base" and again[0]["name"] == "Base plate"
    assert again[1]["name"] == "B"
    fresh = P.describe(pieces[:1], first)
    assert fresh[0]["description"] == ""


def test_glb_has_one_named_node_per_part(tmp_path):
    pieces = P.split([Body("a", box(10, 10, 10)), Body("b", box(5, 5, 5, at=(20, 0, 0)))])
    parts = P.describe(pieces)
    path = tmp_path / "current.glb"
    P.export_glb(pieces, parts, path)
    js = glb_json(path.read_bytes())
    assert sorted(n["name"] for n in js["nodes"]) == ["p0", "p1"]
    # mm and Z up are kept: the second part's positions span z 0..5 (no Y-up conversion)
    node = next(n for n in js["nodes"] if n["name"] == "p1")
    pos = js["accessors"][js["meshes"][node["mesh"]]["primitives"][0]["attributes"]["POSITION"]]
    assert pos["min"] == pytest.approx([17.5, -2.5, 0]) and pos["max"] == pytest.approx([22.5, 2.5, 5])
    assert "matrix" not in node and "rotation" not in node
    mats = {m["name"]: m["pbrMetallicRoughness"]["baseColorFactor"] for m in js["materials"]}
    c = parts[0]["color"].lstrip("#")
    assert mats["p0"][:3] == pytest.approx([int(c[i:i + 2], 16) / 255 for i in (0, 2, 4)], abs=1e-3)


def test_render_draws_the_model_on_the_dark_background(tmp_path):
    img = render([box(20, 20, 20)], size=(160, 120))
    assert img.size == (160, 120)
    a = np.asarray(img).astype(int)
    centre, corner = a[50:70, 70:90].mean(axis=(0, 1)), a[:10, :10].mean(axis=(0, 1))
    assert centre.sum() > corner.sum() + 120  # lit model vs dark background
    assert centre[2] > centre[0]  # cyan-ish
    P.thumbnail(P.split([Body("b", box(5, 5, 5))]), tmp_path / "t.png", size=(64, 48))
    assert Image.open(tmp_path / "t.png").size == (64, 48)


class FakeAI:
    available = True

    def __init__(self, reply):
        self.reply = reply
        self.calls = []

    async def complete(self, system, user, **kw):
        self.calls.append((system, user, kw))
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


async def test_explain_with_ai_and_fallbacks():
    pieces = P.split([Body("base", box(40, 40, 5)), Body("knob", box(5, 5, 10, at=(0, 0, 5)))])
    parts = P.describe(pieces)
    ai = FakeAI({"parts": [{"id": "p0", "name": "Base plate", "description": "Flat square plate.",
                            "function": "Holds everything", "print_notes": "Print flat, 15% infill"}]})
    out = await P.explain(ai, {"title": "Knob board", "description": "<b>desc</b>"}, pieces, parts)
    assert out[0]["name"] == "Base plate" and out[0]["explained"] is True
    assert out[1]["explained"] is False and out[1]["description"]  # generic text filled in
    system, user, kw = ai.calls[0]
    assert len(kw["images"]) == 4 and kw["images"][0][:2] == b"\xff\xd8"
    assert kw["json_schema"]["required"] == ["parts"] and "p1" in user
    no_ai = await P.explain(None, {}, pieces, parts)
    assert [p["name"] for p in no_ai] == ["Base", "Knob"] and "40.0 × 40.0 × 5.0 mm" in no_ai[0]["description"]
    failing = await P.explain(FakeAI(RuntimeError("quota")), {}, pieces, parts)
    assert failing[0]["description"]


def test_pretty_names():
    assert P.pretty("hinge_pin") == "Hinge pin"
    assert P.pretty("post_0") == "Post 1"
    assert P.pretty("") == ""


def test_dense_models_get_a_lighter_glb_of_the_same_shape(tmp_path, monkeypatch):
    ball = trimesh.creation.icosphere(subdivisions=5, radius=20)
    monkeypatch.setattr(P, "DISPLAY_FACES", 9_000)
    light, = P.lighten([ball])
    assert len(light.faces) <= 9_000 < len(ball.faces) and light.is_watertight
    assert np.abs(np.linalg.norm(light.vertices, axis=1) - 20).max() < 0.1
    opened = trimesh.Trimesh(ball.vertices, ball.faces[5:], process=False)
    assert P.lighten([opened])[0] is opened      # no closed solid: left alone
    pieces = P.split([Body("ball", ball)])
    parts = P.describe(pieces)
    P.export_glb(pieces, parts, tmp_path / "current.glb")
    js = glb_json((tmp_path / "current.glb").read_bytes())
    assert js["accessors"][js["meshes"][0]["primitives"][0]["indices"]]["count"] // 3 == len(light.faces)
    assert parts[0]["triangles"] == len(ball.faces) == len(pieces[0][1].faces)
    assert "NORMAL" in js["meshes"][0]["primitives"][0]["attributes"]


def test_a_lighter_mesh_keeps_its_edges_sharp():
    cube = P._creased(box(10, 10, 10))
    assert len(cube.vertices) == 24 and len(cube.faces) == 12
    assert np.abs(cube.vertex_normals).max(axis=1) == pytest.approx(1)      # flat sides, no smooth corners
