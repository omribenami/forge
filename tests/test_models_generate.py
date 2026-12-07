"""Text -> model: Forma (primary) and OpenSCAD (fallback) with mocked subprocesses, the LLM
repair loop, parameters, and one real Forma run when the binary is installed."""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path

import numpy as np
import pytest
import trimesh

from forge.config import Config
from forge.events import EventBus
from forge.models import generate as gen
from forge.models import library as L
from forge.models import threemf
from forge.models.errors import InvalidRequest, Unavailable

FORMA_SCRIPT = '''units("mm")
# a peg board
width = 40  # [20:80] base width
pegs = 2  # [1:6] number of pegs
base = box(width, 30, 6, z0=0)
peg = cyl(4, 20, segs=48, at=(0, 0, 0), z0=6)
'''


def box_mesh(sx, sy, sz, at=(0, 0, 0)):
    b = trimesh.creation.box((sx, sy, sz))
    b.apply_translation(np.array(at, float) + [0, 0, sz / 2])
    return b


class FakeForma:
    """Stands in for `forma`: evaluates nothing, writes a two-part 3MF whose base width follows
    the script's `width` parameter, and reports errors/findings driven by markers in the script."""

    def __init__(self):
        self.evals: list[str] = []

    async def __call__(self, cmd, timeout, cwd=None):
        if cmd[1] == "spec":
            return 0, "Forma-Pipe (Z-up, watertight): name = expr | op ..."
        if cmd[1] == "--help":
            return 0, "Usage: openscad [options] file.scad\n  --backend arg"
        script = Path(cmd[-1]).read_text()
        self.evals.append(script)
        if "SYNTAX_ERROR" in script:
            return 1, json.dumps({"ok": False, "error": "line 3: expected ')', got end of input"})
        out = Path(cmd[cmd.index("--out") + 1])
        width = float(re.search(r"^width = ([\d.]+)", script, re.M).group(1)) if "width =" in script else 40
        threemf.write_3mf([("base", *_vf(box_mesh(width, 30, 6, at=(0, 0, -3)))),
                           ("peg", *_vf(box_mesh(8, 8, 20, at=(0, 0, 3))))], out)
        if "--render" in cmd:
            Path(cmd[cmd.index("--render") + 1]).write_bytes(b"\x89PNG\r\n\x1a\nfake")
        findings = [{"code": "THIN_WALL", "message": "paper-thin geometry", "part": "base", "severity": "warn"}] \
            if "THIN" in script else []
        return 0, json.dumps({"ok": True, "parts": {"base": {}, "peg": {}},
                              "lint": {"clean": not findings, "findings": findings}, "warnings": []})


def _vf(m):
    return m.vertices, m.faces


class ScriptedAI:
    available = True

    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    async def complete(self, system, user, **kw):
        self.calls.append({"system": system, "user": user, **kw})
        return self.replies.pop(0)


def reply(script: str, title="Peg board") -> str:
    return f"TITLE: {title}\nDESCRIPTION: A base with a peg.\n```forma\n{script}```\n"


@pytest.fixture
def fake_forma(monkeypatch):
    fake = FakeForma()
    monkeypatch.setattr(gen, "_run", fake)
    monkeypatch.setattr(gen.FormaEngine, "binary", staticmethod(lambda: "/opt/fake/forma"))
    monkeypatch.setattr(gen.FormaEngine, "_spec", None)
    return fake


class Services:
    pass


def make_library(tmp_path, ai):
    cfg = Config(data_dir=str(tmp_path / "data"))
    svc = Services()
    svc.config, svc.bus, svc.ai = cfg, EventBus(), ai
    svc.library = L.ModelLibrary(cfg, svc.bus, svc)
    return svc.library


def test_params_parse_and_set():
    params = gen.parse_params("forma", FORMA_SCRIPT)
    assert params == [
        {"name": "width", "value": 40, "min": 20.0, "max": 80.0, "description": "base width"},
        {"name": "pegs", "value": 2, "min": 1.0, "max": 6.0, "description": "number of pegs"}]
    new, old, text = gen.set_param("forma", FORMA_SCRIPT, "width", 55.5)
    assert old == 40 and text == "55.5" and "width = 55.5  # [20:80] base width" in new
    assert gen.parse_params("forma", new)[0]["value"] == 55.5
    with pytest.raises(InvalidRequest):
        gen.set_param("forma", FORMA_SCRIPT, "height", 3)
    scad = ('wall = 2; // [1:0.5:5] wall thickness\nlabel = "Hi"; // text\nround = true; // [true, false]\n'
            'module m() { inner = 3; cube(wall); }\nlate = 1;\nm();\n')
    p = gen.parse_params("scad", scad)
    assert [x["name"] for x in p] == ["wall", "label", "round"]
    assert p[0]["step"] == 0.5 and p[0]["max"] == 5 and p[2]["choices"] == ["true", "false"]
    assert 'label = "Hey \\"you\\""; // text' in gen.set_param("scad", scad, "label", 'Hey "you"')[0]
    with pytest.raises(InvalidRequest):
        gen.set_param("scad", scad, "round", "maybe")


def test_reply_parsing():
    title, desc, script = gen.parse_reply(reply(FORMA_SCRIPT))
    assert title == "Peg board" and desc == "A base with a peg." and script == FORMA_SCRIPT


async def test_engine_selection(monkeypatch):
    monkeypatch.setattr(gen.FormaEngine, "binary", staticmethod(lambda: None))
    monkeypatch.setattr(gen.ScadEngine, "binary", staticmethod(lambda: "/opt/fake/openscad"))
    assert gen.engine_for().name == "openscad"
    with pytest.raises(Unavailable):
        gen.engine_for("forma")
    with pytest.raises(InvalidRequest):
        gen.engine_for("blender")
    monkeypatch.setattr(gen.ScadEngine, "binary", staticmethod(lambda: None))
    with pytest.raises(Unavailable):
        gen.engine_for()


async def test_forma_eval_flags_and_errors(fake_forma, tmp_path, monkeypatch):
    seen = []

    async def spy(cmd, timeout, cwd=None):
        seen.append(cmd)
        return await fake_forma(cmd, timeout, cwd)

    monkeypatch.setattr(gen, "_run", spy)
    eng = gen.FormaEngine()
    res = await eng.evaluate(FORMA_SCRIPT, tmp_path / "w", preview=True)
    assert res.ok and res.mesh.name == "model.3mf" and res.preview is not None
    cmd = seen[-1]
    for flag in ("eval", "--strict", "--critique", "--scene", "--no-fs", "--json"):
        assert flag in cmd
    assert cmd[cmd.index("--render") + 1].endswith("preview.png")
    bad = await eng.evaluate("SYNTAX_ERROR\n", tmp_path / "w2")
    assert not bad.ok and "expected ')'" in bad.error
    with pytest.raises(gen.ScriptError):
        await gen.build(eng, "SYNTAX_ERROR\n", tmp_path / "w3")


async def test_build_loop_fixes_errors_and_findings(fake_forma, tmp_path):
    ai = ScriptedAI([reply("SYNTAX_ERROR\nTHIN\n"), reply(FORMA_SCRIPT + "# THIN\n"), reply(FORMA_SCRIPT)])
    res = await gen.build(gen.FormaEngine(), "SYNTAX_ERROR\n", tmp_path, ai=ai, request="a peg board")
    assert res.script == FORMA_SCRIPT and res.result.ok and res.result.findings == []
    assert res.rounds == 4 and len(ai.calls) == 3
    assert "expected ')'" in ai.calls[0]["user"] and "THIN_WALL" in ai.calls[2]["user"]
    # out of rounds: the best evaluating script wins even with findings
    ai = ScriptedAI([reply(FORMA_SCRIPT + "# THIN again\n")] * 3)
    res = await gen.build(gen.FormaEngine(), FORMA_SCRIPT + "# THIN\n", tmp_path / "b", ai=ai, request="x")
    assert res.result.ok and res.result.findings and res.notes


async def test_generate_with_prompt_vision_check_set_param_and_edit(fake_forma, tmp_path):
    ai = ScriptedAI([reply(FORMA_SCRIPT), {"matches": True, "problems": []}])
    lib = make_library(tmp_path, ai)
    m = await lib.generate("a 40 mm base with a peg")
    assert m["source"] == "generated" and m["engine"] == "forma" and m["title"] == "Peg board"
    assert m["files"] == [{"name": "v0.3mf", "kind": "3mf"}, {"name": "v0.forma", "kind": "forma"}]
    assert [p["name"] for p in m["parts"]] == ["Base", "Peg"]
    assert m["params"][0]["name"] == "width" and m["analysis"]["bounds"]["min"][2] == pytest.approx(0)
    assert ai.calls[0]["system"].startswith("You are Forge's CAD engineer") and "Forma-Pipe" in ai.calls[0]["system"]
    assert ai.calls[1]["image_mime"] == "image/png" and ai.calls[1]["json_schema"]
    assert (lib.dir(m["id"]) / "v0.forma").read_text() == FORMA_SCRIPT

    m1 = await lib.transform(m["id"], [{"op": "set_param", "name": "width", "value": 60}])
    assert m1["version"] == 1 and m1["versions"][-1]["op_summary"] == "set width 40 → 60"
    assert m1["analysis"]["bbox_mm"]["x"] == 60.0 and m1["params"][0]["value"] == 60
    assert m1["versions"][-1]["script"] == "v1.forma"

    ai.replies += [reply(FORMA_SCRIPT.replace("width = 40", "width = 70"))]
    m2 = await lib.transform(m["id"], [{"op": "edit", "instruction": "make the base 70 mm wide"}])
    assert m2["analysis"]["bbox_mm"]["x"] == 70.0 and "edit: make the base" in m2["versions"][-1]["op_summary"]
    assert "width = 60" in ai.calls[-1]["user"]  # the LLM edits the current script

    m3 = await lib.transform(m["id"], [{"op": "scale", "factor": 0.5}])
    assert m3["params"] == [] and "script" not in m3["versions"][-1]
    with pytest.raises(InvalidRequest):
        await lib.transform(m["id"], [{"op": "set_param", "name": "width", "value": 50}])
    await lib.undo(m["id"])
    m4 = await lib.transform(m["id"], [{"op": "set_param", "name": "width", "value": 50}])
    assert m4["analysis"]["bbox_mm"]["x"] == 50.0


async def test_generate_from_a_callers_script_needs_no_ai(fake_forma, tmp_path):
    class NoAI:
        available = False

    lib = make_library(tmp_path, NoAI())
    m = await lib.generate(script=FORMA_SCRIPT, title="Omarchy's board")
    assert m["title"] == "Omarchy's board" and m["generation"]["engine"] == "forma"
    with pytest.raises(InvalidRequest):  # the engine's error goes back to the caller
        await lib.generate(script="SYNTAX_ERROR\n")
    with pytest.raises(Unavailable):
        await lib.generate("a cube")  # a prompt needs the LLM
    with pytest.raises(InvalidRequest):
        await lib.generate()


async def test_openscad_fallback(monkeypatch, tmp_path):
    stl = trimesh.creation.box((10, 10, 10))
    seen = []

    async def fake_run(cmd, timeout, cwd=None):
        seen.append(cmd)
        if "--help" in cmd:
            return 0, "Usage: openscad\n  -o arg"
        script = Path(cmd[-1]).read_text()
        if "oops" in script:
            return 1, "ERROR: Parser error in file model.scad, line 1: syntax error"
        stl.export(cmd[cmd.index("-o") + 1])
        if "warn" in script:
            return 0, "Geometries in cache: 1\nWARNING: Object may not be a valid 2-manifold"
        return 0, "Done."

    monkeypatch.setattr(gen, "_run", fake_run)
    monkeypatch.setattr(gen.FormaEngine, "binary", staticmethod(lambda: None))
    monkeypatch.setattr(gen.ScadEngine, "binary", staticmethod(lambda: "/opt/fake/openscad"))
    monkeypatch.setattr(gen.ScadEngine, "_manifold_backend", None)
    eng = gen.engine_for()
    res = await eng.evaluate("cube(10);", tmp_path / "a")
    assert res.ok and res.mesh.suffix == ".stl" and "--backend=manifold" not in seen[-1]
    bad = await eng.evaluate("oops", tmp_path / "b")
    assert not bad.ok and "Parser error" in bad.error
    warn = await eng.evaluate("cube(10); // warn", tmp_path / "c")
    assert warn.ok and warn.findings == ["WARNING: Object may not be a valid 2-manifold"]
    ai = ScriptedAI(["TITLE: Cube\nDESCRIPTION: A cube.\n```scad\nsize = 10; // [5:50] edge\ncube(size);\n```",
                     {"matches": True}])
    lib = make_library(tmp_path, ai)
    m = await lib.generate("a cube", engine="openscad")
    assert m["engine"] == "openscad" and m["files"][-1] == {"name": "v0.scad", "kind": "scad"}
    assert m["params"][0]["name"] == "size" and ai.calls[1]["image_mime"] == "image/jpeg"


@pytest.mark.skipif(shutil.which("forma") is None, reason="forma is not installed")
async def test_real_forma_two_parts(tmp_path, monkeypatch):
    monkeypatch.setattr(gen.FormaEngine, "_spec", None)
    eng = gen.FormaEngine()
    assert "Forma-Pipe" in await eng.spec()
    script = ('units("mm")\nwidth = 40  # [20:80] base width\nbase = box(width, 30, 6, z0=0)\n'
              'knob = cyl(5, 12, segs=32, at=(0, 0, 0), z0=6)\n')
    res = await eng.evaluate(script, tmp_path / "w", preview=True)
    assert res.ok, res.error
    assert set(res.parts) == {"base", "knob"} and res.preview and res.preview.stat().st_size > 1000
    bodies = threemf.read_3mf(res.mesh)
    assert [b[0] for b in bodies] == ["base", "knob"]

    class NoAI:
        available = False

    lib = make_library(tmp_path, NoAI())
    m = await lib.generate(script=script, engine="forma", title="Knob plate")
    assert [p["name"] for p in m["parts"]] == ["Base", "Knob"]
    assert m["analysis"]["bbox_mm"] == {"x": 40.0, "y": 30.0, "z": 18.0}
    m1 = await lib.transform(m["id"], [{"op": "set_param", "name": "width", "value": 64}])
    assert m1["analysis"]["bbox_mm"]["x"] == 64.0
    bad = await eng.evaluate('units("mm")\nbase = boxx(1, 2, 3)\n', tmp_path / "bad")
    assert not bad.ok and "boxx" in bad.error
