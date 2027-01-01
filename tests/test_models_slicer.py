"""Slicer: profiles, CLI flags, progress/done events and failures, with a stand-in prusa-slicer
executable (a small script) so the real subprocess handling is exercised."""
from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path

import numpy as np
import pytest
import trimesh

from forge.config import Config
from forge.events import EventBus
from forge.models import gcode as G
from forge.models import library as L
from forge.models import slicer as S
from forge.models.errors import InvalidRequest, NotFound, Unavailable

FIX = Path(__file__).parent / "fixtures"
REPO_PROFILES = Path(__file__).resolve().parents[1] / "profiles"

FAKE = """#!{python}
import json, shutil, sys, time
args = sys.argv[1:]
open({log!r}, "a").write(json.dumps(args) + "\\n")
if {fail!r}:
    print("Error: The model is empty", flush=True)
    sys.exit(1)
for pct, msg in ((10, "Processing triangulated mesh"), (45, "Making infill"), (90, "Exporting G-code")):
    print(f"{{pct}} => {{msg}}", flush=True)
    time.sleep(0.05)
shutil.copyfile({gcode!r}, args[args.index("--output") + 1])
print("Slicing result exported", flush=True)
"""


def fake_slicer(tmp_path: Path, fail: bool = False) -> tuple[Path, Path]:
    log = tmp_path / "argv.jsonl"
    exe = tmp_path / ("fake-prusa-fail" if fail else "fake-prusa")
    exe.write_text(FAKE.format(python=sys.executable, log=str(log), fail=fail, gcode=str(FIX / "prusa_small.gcode")))
    exe.chmod(exe.stat().st_mode | stat.S_IEXEC)
    return exe, log


class Services:
    pass


def setup(tmp_path, binary: str):
    cfg = Config(data_dir=str(tmp_path / "data"))
    cfg.slicer.binary = binary
    cfg.slicer.profiles_dir = str(REPO_PROFILES)
    svc = Services()
    svc.config, svc.bus = cfg, EventBus()

    class NoAI:
        available = False

    svc.ai = NoAI()
    svc.library = L.ModelLibrary(cfg, svc.bus, svc)
    svc.gcode = G.GcodeStore(cfg, svc.bus, svc)
    svc.slicer = S.Slicer(cfg, svc.bus, svc)
    return svc, svc.bus.subscribe()


async def add_model(svc, tmp_path, *meshes):
    p = tmp_path / "plate.stl"
    trimesh.util.concatenate(list(meshes)).export(p)
    return await svc.library.import_file(p, "Test plate.stl")


def box(sx, sy, sz, at=(0, 0, 0)):
    b = trimesh.creation.box((sx, sy, sz))
    b.apply_translation(np.array(at, float) + [0, 0, sz / 2])
    return b


def drain(q) -> list[dict]:
    out = []
    while not q.empty():
        out.append(q.get_nowait())
    return out


def test_profiles_and_command(tmp_path):
    svc, _ = setup(tmp_path, "prusa-slicer")
    profiles = svc.slicer.profiles()
    assert profiles[0] == {"id": "biqu-b1", "name": "0.20 mm NORMAL (0.4 mm nozzle) Biqu B1",
                           "printer": "Biqu B1 Matrix Extruder", "kind": "bundle", "default": True,
                           "layer_height": 0.2, "nozzle_diameter": 0.4, "filament_type": "PLA"}
    pid, path = svc.slicer.profile_path(None)
    cmd, settings = svc.slicer.build_command(Path("/w/in.stl"), Path("/w/out.gcode"), path,
                                             {"layer_height": 0.28, "infill_percent": 15, "supports": True,
                                              "brim": True, "nozzle_temp": 210, "bed_temp": 60})
    assert cmd[1:4] == ["--export-gcode", "--load", str(path)]
    joined = " ".join(cmd)
    for part in ("--layer-height 0.28", "--fill-density 15%", "--support-material --support-material-auto",
                 "--brim-width 5", "--temperature 210 --first-layer-temperature 210",
                 "--bed-temperature 60 --first-layer-bed-temperature 60",
                 "--center 122.5,117.5", "--output /w/out.gcode /w/in.stl"):
        assert part in joined, part
    assert settings == {"layer_height": 0.28, "infill": 15, "supports": True, "brim": True, "nozzle_temp": 210,
                        "bed_temp": 60}
    off, _ = S.override_args({"supports": False, "brim": False})
    assert off == ["--no-support-material", "--brim-width", "0"]
    with pytest.raises(InvalidRequest):
        S.override_args({"infill_percent": 150})
    with pytest.raises(InvalidRequest):
        S.override_args({"speed": 10})
    with pytest.raises(NotFound):
        svc.slicer.profile_path("nope")
    assert S.bed_center({"bed_shape": "0x0,220x0,220x220,0x220"}, (1, 1)) == (110, 110)
    assert S.bed_center({}, (117.5, 117.5)) == (117.5, 117.5)


async def test_slice_publishes_progress_and_done(tmp_path):
    exe, log = fake_slicer(tmp_path)
    svc, q = setup(tmp_path, str(exe))
    m = await add_model(svc, tmp_path, box(20, 20, 20), box(10, 10, 10, at=(40, 0, 50)))
    drain(q)
    g = await svc.slicer.slice(m["id"], None, {"infill_percent": 25, "supports": False})
    assert g["model_id"] == m["id"] and g["name"] == "Test plate.gcode" and g["profile"] == "biqu-b1"
    assert g["layer_count"] == 3 and g["settings"]["infill"] == 25 and g["settings"]["supports"] is False
    assert g["settings"]["profile"] == "biqu-b1" and g["slicer"] == "PrusaSlicer 2.9.7"
    assert svc.gcode.get(g["id"]) == g and svc.gcode.layers(g["id"])[0]["line_start"] == 0
    evs = drain(q)
    prog = [e["data"] for e in evs if e["type"] == "slice.progress"]
    assert [p["message"] for p in prog if "=>" not in p["message"]][:2] == ["preparing the model", "slicing"]
    assert "Making infill" in [p["message"] for p in prog]
    assert all(a["progress"] <= b["progress"] for a, b in zip(prog, prog[1:]))
    assert prog[-1]["progress"] == 1.0 and prog[-1]["gcode_id"] == g["id"]
    assert evs[-1] == {"type": "slice.done", "data": g, "ts": evs[-1]["ts"]}
    argv = json.loads(log.read_text().splitlines()[-1])
    assert "--fill-density" in argv and argv[argv.index("--fill-density") + 1] == "25%"
    assert "--no-support-material" in argv
    # the plate STL handed to the slicer: both bodies on the bed
    assert not list((svc.config.data / "tmp").glob("forge-slice-*"))


async def test_plate_drops_floating_bodies(tmp_path):
    exe, log = fake_slicer(tmp_path)
    svc, _ = setup(tmp_path, str(exe))
    p = tmp_path / "kit.3mf"
    from forge.models import mesh as M
    M.save([M.Body("base", box(30, 30, 5)), M.Body("lid", box(30, 30, 2, at=(0, 0, 40)))], p.with_suffix(""))
    m = await svc.library.import_file(p, "kit.3mf")
    bodies = svc.library.plate_bodies(m["id"])
    assert all(b.mesh.bounds[0][2] == pytest.approx(0) for b in bodies)


async def test_slice_only_some_parts(tmp_path, monkeypatch):
    """2027-01-01: parts thrown away in the workshop were printed anyway."""
    exe, _ = fake_slicer(tmp_path)
    svc, _ = setup(tmp_path, str(exe))
    m = await add_model(svc, tmp_path, box(30, 30, 30), box(12, 12, 3, at=(60, 0, 0)), box(12, 12, 3, at=(0, 60, 0)))
    ids = {tuple(p["centroid"][:2]): p["id"] for p in m["parts"]}
    plates, export = [], S.meshmod.export_stl
    monkeypatch.setattr(S.meshmod, "export_stl", lambda bodies, path: (plates.append(S.meshmod.bounds(bodies)),
                                                                       export(bodies, path)))
    g = await svc.slicer.slice(m["id"], parts=[ids[(0, 0)]])
    assert g["settings"]["parts"] == ["p0"]
    assert (plates[-1][1] - plates[-1][0]).tolist() == pytest.approx([30, 30, 30])
    # equal parts are told apart by where they are, and the designer's layout stays
    await svc.slicer.slice(m["id"], parts=[ids[(0, 60)], "p0"])
    assert (plates[-1][1] - plates[-1][0]).tolist() == pytest.approx([30, 81, 30])
    g = await svc.slicer.slice(m["id"], parts=["p2", "p1", "p0"])
    assert "parts" not in g["settings"]
    assert (plates[-1][1] - plates[-1][0]).tolist() == pytest.approx([81, 81, 30])
    for bad in ([], ["p9"]):
        with pytest.raises(InvalidRequest, match="parts"):
            await svc.slicer.slice(m["id"], parts=bad)


async def test_slice_some_parts_of_a_kit(tmp_path):
    exe, _ = fake_slicer(tmp_path)
    svc, _ = setup(tmp_path, str(exe))
    from forge.models import mesh as M
    p = tmp_path / "kit.3mf"
    M.save([M.Body("base", box(30, 30, 5)), M.Body("lid", box(30, 30, 2, at=(0, 0, 40)))], p.with_suffix(""))
    m = await svc.library.import_file(p, "kit.3mf")
    lid = next(q["id"] for q in m["parts"] if q.get("source_name") == "lid")
    (body,) = svc.library.plate_bodies(m["id"], [lid])
    assert body.name == "lid" and body.mesh.bounds[:, 2].tolist() == pytest.approx([0, 2])


async def test_slice_failure_and_missing_binary(tmp_path):
    exe, _ = fake_slicer(tmp_path, fail=True)
    svc, q = setup(tmp_path, str(exe))
    m = await add_model(svc, tmp_path, box(10, 10, 10))
    drain(q)
    with pytest.raises(S.SlicerError, match="The model is empty"):
        await svc.slicer.slice(m["id"])
    evs = drain(q)
    assert evs[-1]["type"] == "notice" and evs[-1]["data"]["level"] == "error"
    assert evs[-2]["type"] == "slice.progress" and "error" in evs[-2]["data"]
    assert svc.gcode.list() == []
    svc2, _ = setup(tmp_path / "b", str(tmp_path / "no-such-binary"))
    m2 = await add_model(svc2, tmp_path, box(10, 10, 10))
    with pytest.raises(Unavailable):
        await svc2.slicer.slice(m2["id"])
    with pytest.raises(NotFound):
        await svc.slicer.slice("m_missing")


async def test_background_slice(tmp_path):
    exe, _ = fake_slicer(tmp_path)
    svc, q = setup(tmp_path, str(exe))
    m = await add_model(svc, tmp_path, box(10, 10, 10))
    task = svc.slicer.start_slice(m["id"])
    g = await task
    assert svc.gcode.get(g["id"])["model_id"] == m["id"]
    assert os.path.exists(svc.gcode.toolpath_path(g["id"]))


async def test_scale_is_for_the_print_only(tmp_path):
    exe, log = fake_slicer(tmp_path)
    svc, _ = setup(tmp_path, str(exe))
    m = await add_model(svc, tmp_path, box(40, 20, 10))
    size = svc.library.get(m["id"])["analysis"]
    bed = svc.config.printer.bed
    for scale, brim, want in ((1.5, False, 1.5), ("fit", False, int((min(bed.x, bed.y * 2) - 10) / 40 * 1000) / 1000), ("fit", True, None)):
        g = await svc.slicer.slice(m["id"], None, {"scale": scale, "brim": brim})
        args = json.loads(log.read_text().splitlines()[-1])
        used = float(args[args.index("--scale") + 1])
        assert used == g["settings"]["scale"] and args.index("--scale") < args.index("--center")
        assert want is None or used == pytest.approx(want, abs=2e-3)
        assert 40 * used <= bed.x - (20 if brim else 10 if scale == "fit" else 0) + .01
    assert svc.library.get(m["id"])["analysis"] == size and svc.library.get(m["id"])["version"] == m["version"]
    for bad in (0, -1, "huge"):
        with pytest.raises(InvalidRequest):
            await svc.slicer.slice(m["id"], None, {"scale": bad})
