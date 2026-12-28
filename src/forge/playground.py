"""PlaygroundHub: a library model composed with reference objects (a controller, a magnet, a surface,
… ) so a fit can be previewed on every display before anything is printed.

The scene is one printed part (`model_id`) plus a list of reference objects. Each reference is a
primitive from the catalog (surface, box, cylinder, sphere, a controller proxy) or another library
model used as context. Transforms live in the model's own content space — printer millimetres, Z up —
so a reference at `[0, 0, 0]` sits at the model's origin and the HUD can drop the whole group into the
same normalisation the model gets. The hub validates a scene, keeps it, and rebroadcasts it as
`playground.state`; it is stored in `<data>/state/playground.json` and survives a restart. The REST API sets/clears it for assistants and the HUD edits it the same way.
"""
from __future__ import annotations

import copy
import inspect
import logging
import math
from typing import Any

from .config import Config
from .events import EventBus
from .store import new_id, read_json, write_json

log = logging.getLogger(__name__)

# shape -> label + default dimensions (millimetres). The catalog is served to assistants so they can
# compose a scene without guessing field names.
SHAPES: dict[str, dict[str, Any]] = {
    "surface": {"label": "flat surface (wall, desk, plate)", "size": [200.0, 200.0, 2.0]},
    "box": {"label": "box", "size": [40.0, 40.0, 40.0]},
    "cylinder": {"label": "cylinder (magnet, boss, hole gauge)", "radius": 10.0, "height": 5.0},
    "sphere": {"label": "sphere (magnet, knob)", "radius": 10.0},
    "controller": {"label": "game controller (fit proxy)"},
    "model": {"label": "library model used as context"},
}
MAX_REFS = 12
# What a part is made of in the physics check. The HUD holds the properties (web/src/physics/sim.ts).
MATERIALS = ("pla", "petg", "abs", "tpu", "rubber", "wood", "steel", "ferrite", "n35", "n42", "n52")


class PlaygroundError(ValueError):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


def _finite(value: Any, key: str) -> float:
    if isinstance(value, bool):
        raise PlaygroundError(f"{key} must be a number")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise PlaygroundError(f"{key} must be a number") from None
    if not math.isfinite(number):
        raise PlaygroundError(f"{key} must be a finite number")
    return number


def _positive(value: Any, key: str, default: float | None = None) -> float:
    if value is None:
        if default is None:
            raise PlaygroundError(f"{key} is required")
        return default
    number = _finite(value, key)
    if number <= 0:
        raise PlaygroundError(f"{key} must be greater than 0")
    return number


def _vec3(value: Any, key: str, default: tuple[float, float, float] = (0.0, 0.0, 0.0)) -> list[float]:
    if value is None:
        return list(default)
    if not isinstance(value, (list, tuple)) or len(value) < 3:
        raise PlaygroundError(f"{key} must be [x, y, z]")
    return [round(_finite(value[i], f"{key}[{i}]"), 3) for i in range(3)]


def _flag(value: Any, key: str = "visible") -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    if isinstance(value, str) and value.lower() in ("true", "false", "on", "off", "yes", "no", "1", "0"):
        return value.lower() in ("true", "on", "yes", "1")
    raise PlaygroundError(f"{key} must be true or false")


def _text(value: Any, key: str, limit: int = 120) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text[:limit] if text else None


def _color(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip().lower()
    if text.startswith("#"):
        text = text[1:]
    if len(text) == 6 and all(c in "0123456789abcdef" for c in text):
        return f"#{text}"
    raise PlaygroundError("color must be a hex string like '#ff8800'")


async def _maybe(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


def _initial_state() -> dict[str, Any]:
    return {"model_id": None, "name": None, "refs": []}


class PlaygroundHub:
    def __init__(self, config: Config, bus: EventBus, services: Any):
        self.config = config
        self.bus = bus
        self.services = services
        self._state = _initial_state()
        self.path = config.data / "state" / "playground.json"

    async def start(self) -> None:
        """The scene from before the restart, without models that are gone since."""
        saved = read_json(self.path, None)
        if not isinstance(saved, dict):
            return
        gone = set()
        for ident in {saved.get("model_id"), *(r.get("model_id") for r in saved.get("refs") or [])} - {None}:
            try:
                await self._existing(ident)
            except PlaygroundError:
                gone.add(ident)
        saved["refs"] = [r for r in saved.get("refs") or [] if r.get("model_id") not in gone]
        if saved.get("model_id") in gone:
            saved["model_id"] = None
        try:
            await self.set_scene(saved)
        except PlaygroundError as exc:
            log.warning("the stored playground scene could not be used: %s", exc.message)

    @property
    def state(self) -> dict[str, Any]:
        return self.snapshot()

    def snapshot(self) -> dict[str, Any]:
        return copy.deepcopy(self._state)

    def catalog(self) -> list[dict[str, Any]]:
        return [{"shape": shape, **{k: copy.deepcopy(v) for k, v in defn.items()}}
                for shape, defn in SHAPES.items()]

    async def set_scene(self, data: Any) -> dict[str, Any]:
        """Merge-update the scene from {model_id?, name?, refs?} (only present keys change); returns it."""
        if not isinstance(data, dict):
            raise PlaygroundError("a scene is an object {model_id, name, refs}")
        before = copy.deepcopy(self._state)
        candidate = copy.deepcopy(before)
        if "model_id" in data:
            candidate["model_id"] = await self._model_id(data.get("model_id"))
        if "name" in data:
            candidate["name"] = _text(data.get("name"), "name")
        if "refs" in data:
            candidate["refs"] = await self._refs(data.get("refs"))
        if "model_transform" in data:
            raw = data["model_transform"]
            if raw is None:
                raw = {}
            if not isinstance(raw, dict):
                raise PlaygroundError("model_transform must be an object")
            candidate["model_transform"] = {
                "position": _vec3(raw.get("position"), "model_transform.position"),
                "rotation": _vec3(raw.get("rotation"), "model_transform.rotation"),
                "scale": _positive(raw.get("scale", 1), "model_transform.scale"),
                "visible": _flag(raw.get("visible", True)),
            }
        if data.get("physics") is not None:
            candidate["physics"] = self._physics(data["physics"])
        if "physics" in candidate:
            # Settings follow their part: a removed one takes its own along and frees what was glued to it.
            ids = {"base", *(r["id"] for r in candidate["refs"])}
            candidate["physics"] = {
                key: {k: v for k, v in part.items() if k != "glued_to" or v in ids}
                for key, part in candidate["physics"].items() if key in ids}
        self._state = candidate
        if self._state != before:
            self._publish_state()
        return self.snapshot()

    async def clear(self) -> dict[str, Any]:
        before = copy.deepcopy(self._state)
        self._state = _initial_state()
        if self._state != before:
            self._publish_state()
        return self.snapshot()

    # ------------------------------------------------------------------ validation
    async def _model_id(self, value: Any) -> str | None:
        if value in (None, ""):
            return None
        ident = str(value).strip()
        if not ident:
            return None
        return await self._existing(ident)

    async def _existing(self, ident: str) -> str:
        getter = getattr(getattr(self.services, "library", None), "get", None)
        if not callable(getter):
            return ident
        try:
            found = await _maybe(getter(ident))
        except (LookupError, FileNotFoundError):
            found = None
        except Exception:  # noqa: BLE001 - a broken store must not block the playground
            return ident
        if not found:
            raise PlaygroundError(f"no model {ident!r}", 404)
        return ident

    async def _refs(self, value: Any) -> list[dict[str, Any]]:
        if value is None:
            return []
        if not isinstance(value, list):
            raise PlaygroundError("refs must be a list of reference objects")
        if len(value) > MAX_REFS:
            raise PlaygroundError(f"at most {MAX_REFS} reference objects")
        refs = [await self._ref(raw, i) for i, raw in enumerate(value)]
        ids = {r["id"] for r in refs}
        if len(ids) != len(refs) or "base" in ids or any(len(i) > 100 for i in ids):
            raise PlaygroundError("Reference IDs must be unique, at most 100 characters and cannot be base")
        return refs

    async def _ref(self, raw: Any, index: int) -> dict[str, Any]:
        if not isinstance(raw, dict):
            raise PlaygroundError(f"refs[{index}] must be an object")
        shape = str(raw.get("shape") or "").strip().lower()
        if shape not in SHAPES:
            raise PlaygroundError(
                f"refs[{index}].shape {raw.get('shape')!r} must be one of: {', '.join(SHAPES)}")
        ref: dict[str, Any] = {
            "id": str(raw.get("id") or "").strip() or new_id("r"),
            "shape": shape,
            "label": _text(raw.get("label"), "label"),
            "color": _color(raw.get("color")),
            "visible": _flag(raw.get("visible", True)),
            "position": _vec3(raw.get("position"), f"refs[{index}].position"),
            "rotation": _vec3(raw.get("rotation"), f"refs[{index}].rotation"),
            "scale": _positive(raw.get("scale", 1.0), "scale", 1.0),
        }
        defaults = SHAPES[shape]
        if "size" in defaults:
            ref["size"] = _vec3(raw.get("size"), f"refs[{index}].size", tuple(defaults["size"]))
            if min(ref["size"]) <= 0:
                raise PlaygroundError("Size must be positive")
        if "radius" in defaults:
            ref["radius"] = _positive(raw.get("radius", defaults["radius"]), "radius", defaults["radius"])
        if "height" in defaults:
            ref["height"] = _positive(raw.get("height", defaults["height"]), "height", defaults["height"])
        if shape == "model":
            ident = raw.get("model_id")
            if ident in (None, ""):
                raise PlaygroundError(f"refs[{index}] is a model reference; give model_id")
            ref["model_id"] = await self._existing(str(ident).strip())
        return ref

    @staticmethod
    def _physics(value: Any) -> dict[str, dict[str, Any]]:
        """{scene id or "base": {material?, held?, glued_to?, flip?}}; only given fields are kept."""
        if not isinstance(value, dict) or not all(isinstance(p, dict) for p in value.values()):
            raise PlaygroundError("physics must be an object of part settings by scene id")
        out: dict[str, dict[str, Any]] = {}
        for key, raw in value.items():
            part: dict[str, Any] = {}
            if raw.get("material") is not None:
                part["material"] = str(raw["material"]).strip().lower()
                if part["material"] not in MATERIALS:
                    raise PlaygroundError(f"material must be one of: {', '.join(MATERIALS)}")
            for flag in ("held", "flip"):
                if raw.get(flag) is not None:
                    part[flag] = _flag(raw[flag], flag)
            if raw.get("glued_to"):
                part["glued_to"] = str(raw["glued_to"])
                if part["glued_to"] == key:
                    raise PlaygroundError("A part cannot be glued to itself")
            out[str(key)] = part
        return out

    def _publish_state(self) -> None:
        try:
            write_json(self.path, self._state)
        except OSError as exc:
            log.warning("the playground scene could not be stored: %s", exc)
        self.bus.publish("playground.state", self.snapshot())


def create(config: Config, bus: EventBus, services: Any) -> PlaygroundHub:
    return PlaygroundHub(config, bus, services)