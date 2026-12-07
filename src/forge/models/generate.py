"""Text -> model. Engines run as external programs:

* Forma (https://github.com/wrong-nebula/forma, GPLv3) is the primary engine. It is only ever
  invoked as a separate binary (`forma eval ...`); none of its code is part of Forge.
  Each top-level `name = expr` mesh in a Forma-Pipe script is a named part; the 3MF it exports
  keeps those names, so Forge parts get meaningful names for free.
* OpenSCAD is the fallback.

Loop: the LLM writes a script -> evaluate (strict, critique) -> errors or findings go back to the
LLM (up to 3 rounds; the best clean result wins) -> optionally one vision check of a preview
render against the request. Scripts are kept as version files so `set_param` (top-level scalar
assignments are the parameters) and `edit` (the LLM edits the script) re-render them.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path

from .errors import InvalidRequest, Unavailable, UpstreamError

log = logging.getLogger(__name__)

MAX_FIX_ROUNDS = 3


class ScriptError(InvalidRequest):
    """The script does not evaluate (the message is the engine's error)."""


@dataclass
class EvalResult:
    ok: bool
    mesh: Path | None = None
    error: str = ""
    findings: list[str] = field(default_factory=list)
    parts: dict = field(default_factory=dict)
    preview: Path | None = None
    output: str = ""


@dataclass
class BuildResult:
    script: str
    result: EvalResult
    rounds: int
    notes: list[str] = field(default_factory=list)


async def _run(cmd: list[str], timeout: float, cwd: Path | None = None) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(*cmd, cwd=str(cwd) if cwd else None,
                                                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise ScriptError(f"{Path(cmd[0]).name} timed out after {timeout:.0f}s") from None
    return proc.returncode, out.decode("utf-8", "replace")


def _tail(text: str, n: int = 1800) -> str:
    text = text.strip()
    return text if len(text) <= n else "…" + text[-n:]


# ------------------------------------------------------------------------------------ engines

class FormaEngine:
    name = "forma"
    kind = "forma"
    ext = ".forma"
    comment = "#"
    _spec: str | None = None

    @staticmethod
    def binary() -> str | None:
        return shutil.which("forma")

    def available(self) -> bool:
        return self.binary() is not None

    async def spec(self) -> str:
        """`forma spec` (the language reference), read once per process."""
        if FormaEngine._spec is None:
            rc, out = await _run([self._exe(), "spec"], 30)
            if rc != 0:
                raise UpstreamError(f"forma spec failed: {_tail(out, 300)}")
            FormaEngine._spec = out.strip()
        return FormaEngine._spec

    def _exe(self) -> str:
        exe = self.binary()
        if not exe:
            raise Unavailable("forma is not installed")
        return exe

    async def evaluate(self, script: str, workdir: Path, *, preview: bool = False, timeout: float = 180) -> EvalResult:
        workdir.mkdir(parents=True, exist_ok=True)
        src, out, png = workdir / "model.forma", workdir / "model.3mf", workdir / "preview.png"
        src.write_text(script)
        cmd = [self._exe(), "eval", "--strict", "--critique", "--scene", "--no-fs", "--json", "--out", str(out)]
        if preview:
            cmd += ["--render", str(png), "--size", "512"]
        rc, text = await _run(cmd + [str(src)], timeout, cwd=workdir)
        try:
            data = json.loads(text[text.index("{"):]) if "{" in text else {}
        except ValueError:
            data = {}
        if rc != 0 or not data.get("ok"):
            error = str(data.get("error") or _tail(text) or f"forma exited with {rc}")
            return EvalResult(False, error=error, output=text)
        findings = [f"{f.get('severity', 'warn')}: {f.get('part', '')}: {f.get('code', '')}: {f.get('message', '')}"
                    for f in (data.get("lint") or {}).get("findings") or []]
        findings += [str(w) for w in data.get("warnings") or []]
        if not out.exists() or out.stat().st_size == 0:
            return EvalResult(False, error="forma produced no mesh (no named parts?)", output=text)
        return EvalResult(True, mesh=out, findings=findings, parts=data.get("parts") or {},
                          preview=png if preview and png.exists() else None, output=text)


class ScadEngine:
    name = "openscad"
    kind = "scad"
    ext = ".scad"
    comment = "//"
    _manifold_backend: bool | None = None

    @staticmethod
    def binary() -> str | None:
        return shutil.which("openscad")

    def available(self) -> bool:
        return self.binary() is not None

    async def spec(self) -> str:
        return ""

    async def evaluate(self, script: str, workdir: Path, *, preview: bool = False, timeout: float = 300) -> EvalResult:
        exe = self.binary()
        if not exe:
            raise Unavailable("openscad is not installed")
        workdir.mkdir(parents=True, exist_ok=True)
        src, out = workdir / "model.scad", workdir / "model.stl"
        src.write_text(script)
        if ScadEngine._manifold_backend is None:
            _, help_text = await _run([exe, "--help"], 30)
            ScadEngine._manifold_backend = "--backend" in help_text
        cmd = [exe, "-o", str(out)] + (["--backend=manifold"] if ScadEngine._manifold_backend else []) + [str(src)]
        rc, text = await _run(cmd, timeout, cwd=workdir)
        errors = [ln for ln in text.splitlines() if ln.startswith("ERROR") or "Parser error" in ln]
        if rc != 0 or errors or not out.exists() or out.stat().st_size < 84:
            error = _tail("\n".join(errors) or text or f"openscad exited with {rc}")
            return EvalResult(False, error=error, output=text)
        findings = [ln for ln in text.splitlines() if ln.startswith("WARNING")][:20]
        return EvalResult(True, mesh=out, findings=findings, output=text)


ENGINES = {"forma": FormaEngine, "openscad": ScadEngine, "scad": ScadEngine}
KIND_ENGINE = {"forma": "forma", "scad": "openscad"}


def engine_for(name: str | None = None):
    """The named engine (must be installed), else Forma when installed, else OpenSCAD."""
    if name:
        cls = ENGINES.get(str(name).lower())
        if cls is None:
            raise InvalidRequest("engine must be 'forma' or 'openscad'")
        eng = cls()
        if not eng.available():
            raise Unavailable(f"{eng.name} is not installed")
        return eng
    for cls in (FormaEngine, ScadEngine):
        eng = cls()
        if eng.available():
            return eng
    raise Unavailable("no modelling engine installed (forma or openscad)")


def capabilities() -> dict:
    return {"forma": FormaEngine.binary() is not None, "openscad": ScadEngine.binary() is not None}


# --------------------------------------------------------------------------------- parameters

_NUM = r"-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"
_LIT = rf"(?:{_NUM}|true|false|\"(?:[^\"\\]|\\.)*\")"
_PARAM = {
    "forma": re.compile(rf"^(?P<name>[A-Za-z]\w*)\s*=\s*(?P<value>{_LIT})\s*(?:#\s*(?P<comment>.*))?$"),
    "scad": re.compile(rf"^(?P<name>\$?[A-Za-z_]\w*)\s*=\s*(?P<value>{_LIT})\s*;\s*(?://\s*(?P<comment>.*))?$"),
}
_RANGE = re.compile(rf"^\[\s*(?P<a>{_NUM})\s*:\s*(?P<b>{_NUM})\s*(?::\s*(?P<c>{_NUM})\s*)?\]\s*(?P<rest>.*)$")
_CHOICES = re.compile(r"^\[(?P<items>[^\]:]*)\]\s*(?P<rest>.*)$")


def _literal(text: str):
    if text in ("true", "false"):
        return text == "true"
    if text.startswith('"'):
        return json.loads(text)
    v = float(text)
    return int(v) if re.fullmatch(r"-?\d+", text) else v


def _top_level_lines(kind: str, script: str):
    """(index, line) of the top-level statements where parameters may live."""
    depth = 0
    for i, line in enumerate(script.splitlines()):
        stripped = line.strip()
        if kind == "scad":
            if depth == 0 and re.match(r"(module|function)\b", stripped):
                return
            code = line.split("//", 1)[0]
            if depth == 0:
                yield i, stripped
            depth += code.count("{") - code.count("}")
        else:
            if not stripped.startswith("|"):  # pipe continuation lines belong to the line above
                yield i, stripped


def parse_params(kind: str, script: str) -> list[dict]:
    """Top-level literal assignments: [{name, value, min, max, step?, choices?, description}]."""
    rx = _PARAM.get(kind)
    if rx is None or not script:
        return []
    out, seen = [], set()
    for _, line in _top_level_lines(kind, script):
        m = rx.match(line)
        if not m or m.group("name").startswith("_") or m.group("name") in seen:
            continue
        seen.add(m.group("name"))
        p = {"name": m.group("name"), "value": _literal(m.group("value")), "min": None, "max": None,
             "description": ""}
        comment = (m.group("comment") or "").strip()
        r = _RANGE.match(comment)
        c = _CHOICES.match(comment) if not r else None
        if r:
            a, b, cc = r.group("a"), r.group("b"), r.group("c")
            if cc is None:
                p["min"], p["max"] = float(a), float(b)
            else:
                p["min"], p["step"], p["max"] = float(a), float(b), float(cc)
            p["description"] = r.group("rest").strip()
        elif c:
            p["choices"] = [x.strip().strip('"') for x in c.group("items").split(",") if x.strip()]
            p["description"] = c.group("rest").strip()
        else:
            p["description"] = comment
        out.append(p)
    return out


def _format_value(old, value) -> str:
    if isinstance(old, bool) or isinstance(value, bool):
        if isinstance(value, str) and value.lower() in ("true", "false"):
            value = value.lower() == "true"
        if not isinstance(value, bool):
            raise InvalidRequest("this parameter is true/false")
        return "true" if value else "false"
    if isinstance(old, str):
        return json.dumps(str(value))
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise InvalidRequest("this parameter is a number") from None
    return str(int(v)) if v.is_integer() and abs(v) < 1e15 else repr(v)


def set_param(kind: str, script: str, name: str, value) -> tuple[str, object, object]:
    """New script with parameter `name` set. Returns (script, old value, new literal text)."""
    params = {p["name"]: p for p in parse_params(kind, script)}
    if name not in params:
        raise InvalidRequest(f"unknown parameter {name!r}; parameters: {', '.join(params) or 'none'}")
    old = params[name]["value"]
    text = _format_value(old, value)
    rx = _PARAM[kind]
    lines = script.splitlines()
    for i, line in _top_level_lines(kind, script):
        m = rx.match(line)
        if m and m.group("name") == name:
            raw = lines[i]
            start = raw.index(m.group("value"), raw.index("="))
            lines[i] = raw[:start] + text + raw[start + len(m.group("value")):]
            break
    return "\n".join(lines) + ("\n" if script.endswith("\n") else ""), old, text


# ------------------------------------------------------------------------------------- the LLM

_RULES = """Rules:
- Units are millimetres; Z is up; the model rests on z=0 and is centred on x=0, y=0.
- Printer: FDM, 0.4 mm nozzle, PLA, bed {bx:.0f} x {by:.0f} x {bz:.0f} mm. Design for printing: flat
  bottoms, overhangs no steeper than 45 degrees, walls at least 1.2 mm, 0.2-0.4 mm clearance
  between parts that fit together, no paper-thin features.
- Put the customisable parameters first, one per line, as plain literals with a range comment:
  {param_example}
"""

_FORMA_RULES = """- The first line is units("mm").
- Every top-level `name = ...` mesh is a named PART of the model (shown separately in an exploded
  view): use short snake_case names that say what the part is (base, lid, hinge_pin). Prefix helper
  meshes with _ so they stay local.
- Parts that belong to one printed object must touch or overlap slightly; separate printed parts
  must not touch (Forge lays them out on the bed separately).
- Strict mode: every part must be a closed watertight solid (no open sheets).
- Comments start with #. The script must not load files.
"""

_SCAD_RULES = """- Core OpenSCAD only (no include/use/import). Keep it fast to render: avoid minkowski() and
  large hull() chains on high-$fn shapes; set $fn for smooth curves.
"""

_REPLY = """Reply in exactly this format:
TITLE: <short name>
DESCRIPTION: <one or two sentences>
```{lang}
<the complete script>
```"""


def _system(engine, spec: str, bed) -> str:
    example = ("width = 40  # [20:80] base width in mm" if engine.kind == "forma"
               else "width = 40; // [20:80] base width in mm")
    head = ("You are Forge's CAD engineer. You write Forma-Pipe scripts (reference below) for objects "
            "that will be 3D printed." if engine.kind == "forma"
            else "You are Forge's CAD engineer. You write OpenSCAD files for objects that will be 3D printed.")
    text = head + "\n" + _RULES.format(bx=bed[0], by=bed[1], bz=bed[2], param_example=example)
    text += _FORMA_RULES if engine.kind == "forma" else _SCAD_RULES
    text += "\n" + _REPLY.format(lang=engine.kind)
    if spec:
        text += "\n\nForma-Pipe reference:\n" + spec
    return text


def parse_reply(text: str) -> tuple[str, str, str]:
    """(title, description, script) from a TITLE/DESCRIPTION/fenced-code reply."""
    title = re.search(r"(?im)^\s*TITLE:\s*(.+)$", text)
    desc = re.search(r"(?im)^\s*DESCRIPTION:\s*(.+)$", text)
    code = re.search(r"```[\w+-]*[ \t]*\n(.*?)```", text, re.S)
    script = code.group(1) if code else re.sub(r"(?im)^\s*(TITLE|DESCRIPTION):.*$", "", text)
    script = script.strip("\n") + "\n"
    if not script.strip():
        raise UpstreamError("the AI returned no script")
    return ((title.group(1).strip().strip('"')[:80] if title else ""),
            (desc.group(1).strip()[:500] if desc else ""), script)


async def write_script(ai, engine, prompt: str, bed) -> tuple[str, str, str]:
    reply = await ai.complete(_system(engine, await engine.spec(), bed), f"Make this: {prompt}", max_tokens=6000)
    return parse_reply(reply)


async def fix_script(ai, engine, request: str, script: str, problems: str, bed) -> str:
    user = (f"The request was: {request}\n\nThis script has problems:\n```{engine.kind}\n{script}```\n\n"
            f"Problems reported by {engine.name}:\n{_tail(problems, 3000)}\n\n"
            "Fix them and return the complete corrected script (keep the title and description).")
    reply = await ai.complete(_system(engine, await engine.spec(), bed), user, max_tokens=6000)
    return parse_reply(reply)[2]


async def edit_script(ai, engine, script: str, instruction: str, bed) -> str:
    user = (f"Here is the current script:\n```{engine.kind}\n{script}```\n\nChange it as follows: {instruction}\n"
            "Keep everything else (part names, parameters) unless the change needs otherwise. "
            "Return the complete modified script.")
    reply = await ai.complete(_system(engine, await engine.spec(), bed), user, max_tokens=6000)
    return parse_reply(reply)[2]


_CHECK_SCHEMA = {"type": "object", "properties": {"matches": {"type": "boolean"},
                                                 "problems": {"type": "array", "items": {"type": "string"}}},
                 "required": ["matches"]}


async def check_preview(ai, request: str, images: list[bytes], mime: str) -> tuple[bool, list[str]]:
    system = ("You review renders of a generated 3D-printable model against the request. Answer whether it "
              "plausibly matches (shape, main features, proportions). Only list problems that matter.")
    try:
        data = await ai.complete(system, f"Request: {request}", images=images, image_mime=mime,
                                 json_schema=_CHECK_SCHEMA, max_tokens=800)
    except Exception as exc:  # noqa: BLE001 - the check is optional
        log.info("preview check skipped: %s", exc)
        return True, []
    return bool(data.get("matches", True)), [str(p) for p in data.get("problems") or []][:8]


def _score(res: EvalResult) -> int:
    return sum(3 if f.startswith("error") else 1 for f in res.findings)


async def build(engine, script: str, workdir: Path, *, ai=None, request: str = "", bed=(235, 235, 270),
                max_fix: int = MAX_FIX_ROUNDS, check: bool = False, preview_images=None) -> BuildResult:
    """Evaluate `script`; with an AI, feed errors/findings back up to `max_fix` times and keep the
    best evaluating version. Without an AI the first error is raised as ScriptError."""
    best: tuple[str, EvalResult] | None = None
    last_error = ""
    rounds = 0
    use_ai = ai is not None and getattr(ai, "available", False)
    for rounds in range(max_fix + 1):
        res = await engine.evaluate(script, workdir / f"round{rounds}", preview=check)
        if res.ok:
            if best is None or _score(res) <= _score(best[1]):
                best = (script, res)
            if not res.findings:
                break
        else:
            last_error = res.error
        if not use_ai or rounds == max_fix:
            break
        try:
            script = await fix_script(ai, engine, request, script, res.error or "\n".join(res.findings), bed)
        except Exception as exc:  # noqa: BLE001 - keep what we have
            log.warning("script fix round failed: %s", exc)
            break
    if best is None:
        raise ScriptError(f"{engine.name} could not build the model: {_tail(last_error, 1200)}")
    script, res = best
    notes = list(res.findings)
    if check and use_ai:
        if res.preview:
            images, mime = [res.preview.read_bytes()], "image/png"
        else:
            images = await asyncio.to_thread(preview_images, res) if preview_images else []
            mime = "image/jpeg"
        if images:
            ok, problems = await check_preview(ai, request, images, mime)
            if not ok and problems:
                try:
                    revised = await fix_script(ai, engine, request, script,
                                               "The rendered model does not match the request:\n- " +
                                               "\n- ".join(problems), bed)
                    res2 = await engine.evaluate(revised, workdir / "revised")
                    if res2.ok and _score(res2) <= _score(res) + 1:
                        script, res = revised, res2
                        notes = list(res.findings)
                    else:
                        notes.append("vision check: " + "; ".join(problems))
                except Exception as exc:  # noqa: BLE001
                    log.warning("revision after the vision check failed: %s", exc)
                    notes.append("vision check: " + "; ".join(problems))
    return BuildResult(script=script, result=res, rounds=rounds + 1, notes=notes)
