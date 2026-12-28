"""ModelLibrary: import, versions with undo, derived files, events, plates, part explanations."""
from __future__ import annotations

import io
import zipfile

import httpx
import numpy as np
import pytest
import trimesh

from forge.config import Config
from forge.events import EventBus
from forge.models import library as L
from forge.models import mesh as M
from forge.models.errors import Conflict, InvalidRequest, NotFound
from forge.models.sources import Sources


def box(sx, sy, sz, at=(0, 0, 0)) -> trimesh.Trimesh:
    b = trimesh.creation.box((sx, sy, sz))
    b.apply_translation(np.array(at, float) + [0, 0, sz / 2])
    return b


class NoAI:
    available = False


class Services:
    pass


def make_library(tmp_path, handler=None):
    cfg = Config(data_dir=str(tmp_path / "data"))
    bus = EventBus()
    svc = Services()
    svc.config, svc.bus, svc.ai = cfg, bus, NoAI()
    sources = Sources(cfg, transport=httpx.MockTransport(handler)) if handler else None
    lib = L.ModelLibrary(cfg, bus, svc, sources=sources)
    svc.library = lib
    return lib, bus.subscribe()


def events(q) -> list[dict]:
    out = []
    while not q.empty():
        out.append(q.get_nowait())
    return out


def stl_file(tmp_path, mesh, name="part.stl"):
    p = tmp_path / name
    mesh.export(p)
    return p


async def test_import_versions_undo_delete(tmp_path):
    lib, q = make_library(tmp_path)
    pair = trimesh.util.concatenate([box(20, 20, 10), box(10, 10, 10, at=(40, 0, 0))])
    src = stl_file(tmp_path, pair, "two_blocks.stl")
    m = await lib.import_file(src, "two_blocks.stl")
    d = lib.dir(m["id"])
    assert m["title"] == "Two blocks" and m["source"] == "upload" and m["version"] == 0
    assert m["versions"][0]["op_summary"] == "imported two_blocks.stl from an upload"
    assert m["files"] == [{"name": "v0.stl", "kind": "stl"}]
    assert [p["id"] for p in m["parts"]] == ["p0", "p1"]
    assert m["analysis"]["bbox_mm"] == {"x": 55.0, "y": 20.0, "z": 10.0}
    assert m["thumbnail_url"] == f"/api/models/{m['id']}/thumb.png?v=0" and m["glb_url"].endswith("/glb?v=0")
    for name in ("meta.json", "v0.stl", "current.glb", "thumb.png"):
        assert (d / name).exists(), name
    assert [e["type"] for e in events(q)] == ["model.updated"]
    assert lib.get(m["id"]) == m and [x["id"] for x in lib.list()] == [m["id"]]

    m1 = await lib.transform(m["id"], [{"op": "scale", "factor": 2}, {"op": "center"}])
    assert m1["version"] == 1 and m1["versions"][-1]["op_summary"] == "scale ×2; centre on bed"
    assert m1["analysis"]["bbox_mm"] == {"x": 110.0, "y": 40.0, "z": 20.0}
    assert (d / "v1.stl").exists() and m1["thumbnail_url"].endswith("?v=1")
    assert events(q)[-1]["data"]["version"] == 1

    m2 = await lib.transform(m["id"], [{"op": "cut", "axis": "z", "at_mm": 5, "keep": "both"}])
    assert m2["versions"][-1]["file"] == "v2.3mf"
    assert [b.name for b in lib.load_bodies(m["id"])] == ["two_blocks (lower)", "two_blocks (upper)"]
    assert [p["name"] for p in m2["parts"]] == ["Two blocks (upper)", "Two blocks (lower)"]
    stl = M.load(lib.stl_path(m["id"]))
    assert len(stl) == 1 and stl[0].mesh.volume == pytest.approx(40 * 40 * 20 + 20 * 20 * 20, rel=1e-6)

    back = await lib.undo(m["id"])
    assert back["version"] == 1 and len(back["versions"]) == 2 and not (d / "v2.3mf").exists()
    assert back["analysis"]["bbox_mm"]["x"] == 110.0
    await lib.undo(m["id"])
    with pytest.raises(Conflict):
        await lib.undo(m["id"])
    m3 = await lib.transform(m["id"], [{"op": "rotate", "axis": "z", "degrees": 90}])
    assert m3["version"] == 1 and m3["versions"][-1]["file"] == "v1.stl"

    with pytest.raises(InvalidRequest):
        await lib.transform(m["id"], [])
    with pytest.raises(InvalidRequest):
        await lib.transform(m["id"], [{"op": "set_param", "name": "x", "value": 1}])
    await lib.delete(m["id"])
    with pytest.raises(NotFound):
        lib.get(m["id"])
    with pytest.raises(NotFound):
        lib.get("../etc")


async def test_bad_files_are_rejected_and_leave_nothing(tmp_path):
    lib, _ = make_library(tmp_path)
    bad = tmp_path / "broken.stl"
    bad.write_text("hello")
    with pytest.raises(InvalidRequest):
        await lib.import_file(bad, "broken.stl")
    assert lib.list() == [] and list(lib.root.iterdir()) == []


async def test_upload_zip_is_unpacked_safely(tmp_path):
    lib, _ = make_library(tmp_path)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("../../escape.stl", trimesh.exchange.stl.export_stl(box(5, 5, 5)))
        zf.writestr("parts/b_big.stl", trimesh.exchange.stl.export_stl(box(30, 10, 10)))
        zf.writestr("readme.txt", "not a model")
    z = tmp_path / "bundle.zip"
    z.write_bytes(buf.getvalue())
    m = await lib.import_file(z, "bundle.zip", file_index=0)
    assert m["original_name"] == "b_big.stl"
    assert "other_files" not in m  # the traversal entry was refused, not extracted
    assert not (tmp_path / "escape.stl").exists() and not list(tmp_path.parent.glob("escape.stl"))
    assert m["analysis"]["bbox_mm"]["x"] == 30.0


async def test_import_url_downloads_through_the_source_client(tmp_path):
    payload = trimesh.exchange.stl.export_stl(box(12, 12, 12))

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "files.example"
        return httpx.Response(200, content=payload, headers={"content-disposition": 'attachment; filename="cube.stl"'})

    lib, _ = make_library(tmp_path, handler)
    m = await lib.import_url("https://files.example/download?id=7")
    assert m["source"] == "url" and m["title"] == "cube" and m["source_url"].startswith("https://files.example/")
    with pytest.raises(InvalidRequest):
        await lib.import_url("file:///etc/passwd")


async def test_explain_parts_publishes_events(tmp_path):
    lib, q = make_library(tmp_path)
    src = stl_file(tmp_path, trimesh.util.concatenate([box(20, 20, 10), box(5, 5, 5, at=(30, 0, 0))]))
    m = await lib.import_file(src, "part.stl")
    events(q)
    parts = await lib.explain_parts(m["id"])
    assert len(parts) == 2 and all(p["description"] for p in parts)
    evs = events(q)
    assert [e["type"] for e in evs] == ["model.parts", "model.updated"]
    assert evs[0]["data"]["model_id"] == m["id"] and evs[0]["data"]["parts"] == parts
    assert lib.get(m["id"])["parts"] == parts


def test_plate_groups_touching_bodies_and_lays_out_the_rest():
    bodies = [M.Body("base", box(40, 30, 6)), M.Body("peg", box(8, 8, 20, at=(0, 0, 6))),
              M.Body("lid", box(20, 20, 3, at=(0, 80, 50))), M.Body("cap", box(10, 10, 4, at=(0, 0, 90)))]
    out = L.plate(bodies, (235, 235, 270))
    by = {b.name: b.mesh.bounds for b in out}
    assert all(b[0][2] == pytest.approx(0) for n, b in by.items() if n != "peg")
    assert by["peg"][0][2] == pytest.approx(6)  # stays on its base
    for a in ("base", "lid", "cap"):  # no two objects overlap on the bed
        for b in ("base", "lid", "cap"):
            if a < b:
                (alo, ahi), (blo, bhi) = by[a], by[b]
                assert (alo[:2] >= bhi[:2]).any() or (blo[:2] >= ahi[:2]).any()
    single = L.plate([M.Body("x", box(5, 5, 5, at=(3, 3, 7)))])
    assert single[0].mesh.bounds[0].tolist() == pytest.approx([0.5, 0.5, 0])


async def test_the_whole_design_is_imported(tmp_path):
    """Every file of a design comes along: assembled when the files share coordinates, else side by side."""
    def stl(size, at):
        m = trimesh.creation.box(extents=size)
        m.apply_translation(at)
        return m.export(file_type="stl")
    things = {
        "1": {"base.stl": stl([40, 40, 4], [100, 50, 2]), "post.stl": stl([6, 6, 30], [100, 50, 19]), "drawing.pdf": b"x"},
        "2": {"finger.stl": stl([20, 10, 10], [0, 0, 0]), "palm.stl": stl([40, 30, 10], [0, 0, 0]), "gone.stl": None},
    }
    asked = []

    async def handler(request):
        path = request.url.path
        asked.append(path)
        if request.url.host == "cdn.test":
            _, thing, name = path.split("/")
            data = things[thing][name]
            if name == "post.stl" and asked.count(path) == 1:
                return httpx.Response(429, headers={"retry-after": "0"})
            return httpx.Response(200, content=data) if data else httpx.Response(500)
        thing = path.split("/")[2]
        if path.endswith("/files"):
            return httpx.Response(200, json=[{"id": k, "name": n, "download_url": f"https://cdn.test/{thing}/{n}"}
                                             for k, n in enumerate(things[thing])])
        return httpx.Response(200, json=[] if path.endswith("/images") else {"id": int(thing), "name": "Thing " + thing})

    lib, _ = make_library(tmp_path, handler)
    (tmp_path / "tv.key").write_text("t")
    lib.sources.config.sources.thingiverse_token_file = str(tmp_path / "tv.key")

    m = await lib.import_source("thingiverse", "1")
    assert m["title"] == "Thing 1" and m["complete"] and m["kit"] == {"files": ["base.stl", "post.stl"], "arranged": "as designed"}
    assert {p["name"] for p in m["parts"]} == {"Base", "Post"} and m["other_files"] == ["drawing.pdf"]
    lo, hi = M.bounds(lib.load_bodies(m["id"]))
    assert np.allclose(hi - lo, [40, 40, 34]) and np.allclose(lo[:2], [80, 30])
    assert asked.count("/things/1/files") == 1, "one question about the design, not one for every file"

    # In a large design a shell may lie inside a shell.
    row = [L.Body(str(k), box(10, 10, 10, (10.5 * k, 0, 0))) for k in range(8)]
    assert L._fit_as_they_are([[b] for b in row + [L.Body("in", box(8, 8, 8, (0, 0, 1)))]])
    assert not L._fit_as_they_are([[b] for b in row[:2] + [L.Body("in", box(8, 8, 8, (0, 0, 1)))]])

    m = await lib.import_source("thingiverse", "2")
    assert m["kit"]["arranged"] == "side by side" and not m["complete"] and m["missing_files"] == ["gone.stl"]
    a, b = (x.mesh.bounds for x in lib.load_bodies(m["id"]))
    assert ((a[0] > b[1]) | (b[0] > a[1])).any() and a[0][2] == b[0][2] == 0

    one = await lib.import_source("thingiverse", "1", 1)
    assert "kit" not in one and one["original_name"] == "post.stl"
