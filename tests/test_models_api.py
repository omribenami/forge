"""Models + G-code HTTP API through ASGITransport, with stub services (no app.py needed)."""
from __future__ import annotations

import asyncio
import json
import struct
import sys
from pathlib import Path

import httpx
import numpy as np
import pytest
import trimesh
from fastapi import FastAPI

from forge.api import gcode as gcode_api
from forge.api import models as models_api
from forge.config import Config
from forge.events import EventBus
from forge.models import gcode as G
from forge.models import generate as gen
from forge.models import library as L
from forge.models import slicer as S
from forge.models.sources import Sources

FIX = Path(__file__).parent / "fixtures"
REPO_PROFILES = Path(__file__).resolve().parents[1] / "profiles"


def stl_bytes(*meshes) -> bytes:
    return trimesh.exchange.stl.export_stl(trimesh.util.concatenate(list(meshes)))


def box(sx, sy, sz, at=(0, 0, 0)):
    b = trimesh.creation.box((sx, sy, sz))
    b.apply_translation(np.array(at, float) + [0, 0, sz / 2])
    return b


class Services:
    pass


@pytest.fixture
def svc(tmp_path):
    cfg = Config(data_dir=str(tmp_path / "data"))
    exe = tmp_path / "fake-prusa"
    exe.write_text(f"#!{sys.executable}\nimport shutil, sys\na = sys.argv[1:]\nprint('50 => Slicing', flush=True)\n"
                   f"shutil.copyfile({str(FIX / 'prusa_small.gcode')!r}, a[a.index('--output') + 1])\n")
    exe.chmod(0o755)
    cfg.slicer.binary = str(exe)
    cfg.slicer.profiles_dir = str(REPO_PROFILES)

    def upstream(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.printables.com":
            return httpx.Response(200, json={"data": {"searchPrints2": {"items": [
                {"id": "1", "name": "Cube", "slug": "cube", "likesCount": 1, "downloadCount": 2,
                 "image": None, "user": {"publicUsername": "me"}, "license": None, "summary": ""}]}}})
        if request.url.host == "files.example":
            return httpx.Response(200, content=stl_bytes(box(8, 8, 8)))
        return httpx.Response(404)

    s = Services()
    s.config, s.bus = cfg, EventBus()

    class NoAI:
        available = False

    s.ai = NoAI()
    s.library = L.ModelLibrary(cfg, s.bus, s, sources=Sources(cfg, transport=httpx.MockTransport(upstream)))
    s.gcode = G.GcodeStore(cfg, s.bus, s)
    s.slicer = S.Slicer(cfg, s.bus, s)
    return s


@pytest.fixture
async def client(svc):
    app = FastAPI()
    app.include_router(models_api.router, prefix="/api")
    app.include_router(gcode_api.router, prefix="/api")
    app.dependency_overrides[models_api.get_services] = lambda: svc
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://forge") as c:
        yield c


async def upload(client, data: bytes, name="part.stl") -> dict:
    r = await client.post("/api/models/upload", files={"file": (name, data, "application/octet-stream")})
    assert r.status_code == 200, r.text
    return r.json()


async def test_model_lifecycle(client, svc):
    m = await upload(client, stl_bytes(box(20, 20, 10), box(10, 10, 10, at=(40, 0, 0))), "pair.stl")
    mid = m["id"]
    assert (await client.get("/api/models")).json()[0]["id"] == mid
    assert (await client.get(f"/api/models/{mid}")).json()["title"] == "Pair"

    r = await client.get(f"/api/models/{mid}/glb")
    assert r.status_code == 200 and r.headers["content-type"] == "model/gltf-binary"
    n = struct.unpack("<I", r.content[12:16])[0]
    assert sorted(x["name"] for x in json.loads(r.content[20:20 + n])["nodes"]) == ["p0", "p1"]
    r = await client.get(f"/api/models/{mid}/thumb.png")
    assert r.status_code == 200 and r.content[:8] == b"\x89PNG\r\n\x1a\n"
    r = await client.get(f"/api/models/{mid}/stl")
    assert r.status_code == 200 and len(r.content) == 84 + 50 * 24

    r = await client.post(f"/api/models/{mid}/transform", json={"ops": [{"op": "rotate", "axis": "z", "degrees": 90}]})
    assert r.status_code == 200 and r.json()["version"] == 1
    assert (await client.get(f"/api/models/{mid}/analysis")).json()["bbox_mm"] == {"x": 20.0, "y": 55.0, "z": 10.0}
    r = await client.post(f"/api/models/{mid}/transform", json={"ops": [{"op": "warp"}]})
    assert r.status_code == 422 and "unknown op" in r.json()["detail"]
    r = await client.post(f"/api/models/{mid}/undo")
    assert r.status_code == 200 and r.json()["version"] == 0
    assert (await client.post(f"/api/models/{mid}/undo")).status_code == 409

    q = svc.bus.subscribe()
    r = await client.post(f"/api/models/{mid}/parts/explain")
    assert r.status_code == 202
    frame = await asyncio.wait_for(q.get(), 10)
    while frame["type"] != "model.parts":
        frame = await asyncio.wait_for(q.get(), 10)
    assert frame["data"]["model_id"] == mid and len(frame["data"]["parts"]) == 2

    assert (await client.delete(f"/api/models/{mid}")).json() == {"ok": True}
    assert (await client.get(f"/api/models/{mid}")).status_code == 404
    assert (await client.get("/api/models/..%2Fsecret")).status_code == 404


async def test_bad_upload_and_import(client):
    r = await client.post("/api/models/upload", files={"file": ("x.stl", b"garbage", "application/octet-stream")})
    assert r.status_code == 422
    r = await client.post("/api/models/upload", files={"file": ("x.stl", b"", "application/octet-stream")})
    assert r.status_code == 422
    assert (await client.post("/api/models/import", json={})).status_code == 422
    r = await client.post("/api/models/import", json={"url": "https://files.example/cube.stl"})
    assert r.status_code == 200 and r.json()["source"] == "url"
    r = await client.post("/api/models/import", json={"source": "thingiverse", "id": "1"})
    assert r.status_code == 503


async def test_search_and_profiles(client):
    r = await client.get("/api/models/search", params={"q": "cube"})
    assert r.status_code == 200 and r.json()[0]["title"] == "Cube" and r.json()[0]["source"] == "printables"
    assert (await client.get("/api/models/search", params={"q": "cube", "source": "nowhere"})).status_code == 422
    r = await client.get("/api/profiles")
    assert r.json()[0]["id"] == "biqu-b1" and r.json()[0]["kind"] == "bundle"


async def test_generate_with_a_script(client, monkeypatch, tmp_path):
    from forge.models import threemf

    async def fake_run(cmd, timeout, cwd=None):
        out = Path(cmd[cmd.index("--out") + 1])
        b = box(30, 20, 4)
        threemf.write_3mf([("plate", b.vertices, b.faces)], out)
        return 0, json.dumps({"ok": True, "parts": {"plate": {}}, "lint": {"findings": []}})

    monkeypatch.setattr(gen, "_run", fake_run)
    monkeypatch.setattr(gen.FormaEngine, "binary", staticmethod(lambda: "/opt/fake/forma"))
    r = await client.post("/api/models/generate", json={"script": 'units("mm")\nplate = box(30, 20, 4, z0=0)\n',
                                                         "title": "Plate"})
    assert r.status_code == 200, r.text
    m = r.json()
    assert m["engine"] == "forma" and m["parts"][0]["name"] == "Plate"
    assert {"name": "v0.forma", "kind": "forma"} in m["files"]
    r = await client.post("/api/models/generate", json={"prompt": "a plate"})
    assert r.status_code == 503  # no AI configured
    r = await client.post("/api/models/generate", json={"script": "x", "engine": "blender"})
    assert r.status_code == 422


async def test_slice_and_gcode_endpoints(client, svc):
    m = await upload(client, stl_bytes(box(20, 20, 20)))
    r = await client.post(f"/api/models/{m['id']}/slice?wait=1", json={"overrides": {"layer_height": 0.3}})
    assert r.status_code == 200, r.text
    g = r.json()
    assert g["model_id"] == m["id"] and g["settings"]["layer_height"] == 0.3
    assert (await client.post(f"/api/models/{m['id']}/slice", json={"overrides": {"speed": 3}})).status_code == 422
    assert (await client.post("/api/models/m_nope/slice", json={})).status_code == 404
    assert (await client.post(f"/api/models/{m['id']}/slice", json={"parts": ["p9"]})).status_code == 422

    q = svc.bus.subscribe()
    r = await client.post(f"/api/models/{m['id']}/slice")
    assert r.status_code == 202
    frame = await asyncio.wait_for(q.get(), 15)
    while frame["type"] != "slice.done":
        frame = await asyncio.wait_for(q.get(), 15)
    assert frame["data"]["model_id"] == m["id"]

    gid = g["id"]
    assert {x["id"] for x in (await client.get("/api/gcode")).json()} >= {gid, frame["data"]["id"]}
    assert (await client.get(f"/api/gcode/{gid}")).json()["layer_count"] == 3
    layers = (await client.get(f"/api/gcode/{gid}/layers")).json()
    assert [x["z"] for x in layers] == [0.2, 0.4, 0.6]
    r = await client.get(f"/api/gcode/{gid}/toolpath.bin")
    assert r.status_code == 200 and len(r.content) == g["segment_count"] * 7 * 4
    tp = np.frombuffer(r.content, dtype="<f4").reshape(-1, 7)
    assert set(np.unique(tp[:, 6]).astype(int)) <= set(range(1, 10))
    r = await client.get(f"/api/gcode/{gid}/file")
    assert r.status_code == 200 and r.content == (FIX / "prusa_small.gcode").read_bytes()
    assert (await client.delete(f"/api/gcode/{gid}")).json() == {"ok": True}
    assert (await client.get(f"/api/gcode/{gid}")).status_code == 404
    assert (await client.get(f"/api/gcode/{gid}/layers")).status_code == 404


async def test_gcode_upload(client):
    data = (FIX / "cura_small.gcode").read_bytes()
    r = await client.post("/api/gcode/upload", files={"file": ("cura.gcode", data, "text/plain")})
    assert r.status_code == 200, r.text
    g = r.json()
    assert g["name"] == "cura.gcode" and g["layer_count"] == 2 and g["slicer"] == "Cura 5.4.0"
    r = await client.post("/api/gcode/upload", files={"file": ("x.bgcode", b"GCDE\x01", "application/octet-stream")})
    assert r.status_code == 422
    r = await client.post("/api/gcode/upload", files={"file": ("x.txt", b"G1 X1", "text/plain")})
    assert r.status_code == 422
