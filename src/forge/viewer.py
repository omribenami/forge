"""ViewerHub: the 3D view every display (PC, wall tablet, projector, phone) follows.

Commands come from the HUD, the API and assistants. The hub validates them, applies the ones aimed
at all displays to the shared ViewerState (kept for displays that join later) and rebroadcasts
each as `viewer.command`, followed by `viewer.state` when the state changed. A command's `target`
is "all", a display id or a display kind ("tablet"); targeted commands are only forwarded and
leave the shared state alone.

Camera: `yaw` is degrees around the vertical axis (0 = seen from the front, positive turns the
camera counter-clockwise seen from above), `pitch` degrees above the horizon (90 = top view),
`distance` a multiple of the distance at which the object fits the view.
"""
from __future__ import annotations

import copy
import inspect
import math
import time
from typing import Any

from .config import Config
from .events import EventBus
from .store import new_id

MODES = ("hologram", "solid", "xray", "wireframe", "toolpath", "live")
PRESETS = {"front": (0.0, 0.0), "back": (180.0, 0.0), "left": (-90.0, 0.0), "right": (90.0, 0.0),
           "top": (0.0, 90.0), "bottom": (0.0, -90.0), "iso": (45.0, 35.264)}
DEFAULT_CAMERA = {"yaw": 45.0, "pitch": 35.264, "distance": 1.0}
MIN_DISTANCE, MAX_DISTANCE = 0.1, 10.0
COMMANDS = frozenset({"load_model", "load_gcode", "live", "rotate", "set_view", "zoom", "explode", "focus_part",
                      "isolate_part", "show_all", "highlight_part", "layer", "mode", "auto_rotate", "annotate",
                      "supports", "reset", "scan", "say", "project"})


class ViewerCommandError(ValueError):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


def _initial_state() -> dict[str, Any]:
    return {"model_id": None, "gcode_id": None, "mode": "hologram", "explode": 0.0, "focus_part": None,
            "isolated": False, "layer": None, "auto_rotate": False, "auto_rotate_speed": 10.0,
            "camera": dict(DEFAULT_CAMERA), "highlight_part": None, "annotate": False,
            "supports": True}


def _number(args: dict, key: str, default: float | None = None) -> float:
    value = args.get(key, default)
    if value is None:
        raise ViewerCommandError(f"{key} is required")
    if isinstance(value, bool):
        raise ViewerCommandError(f"{key} must be a number")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ViewerCommandError(f"{key} must be a number") from None
    if not math.isfinite(number):
        raise ViewerCommandError(f"{key} must be a finite number")
    return number


def _text(args: dict, key: str) -> str:
    value = args.get(key)
    if value is None or not str(value).strip():
        raise ViewerCommandError(f"{key} is required")
    return str(value).strip()[:200]


def _flag(args: dict, key: str) -> bool:
    value = args.get(key)
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    if isinstance(value, str) and value.lower() in ("true", "false", "on", "off", "yes", "no", "1", "0"):
        return value.lower() in ("true", "on", "yes", "1")
    raise ViewerCommandError(f"{key} must be true or false")


def _wrap(degrees: float) -> float:
    return round((degrees + 180.0) % 360.0 - 180.0, 3)


async def _maybe(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


class ViewerHub:
    def __init__(self, config: Config, bus: EventBus, services: Any):
        self.config = config
        self.bus = bus
        self.services = services
        self._state = _initial_state()
        self._displays: dict[str, dict[str, Any]] = {}

    @property
    def state(self) -> dict[str, Any]:
        return self.snapshot()

    def snapshot(self) -> dict[str, Any]:
        """ViewerState."""
        state = copy.deepcopy(self._state)
        state["displays"] = self.displays()
        return state

    def displays(self) -> list[dict[str, Any]]:
        return [dict(d) for d in self._displays.values()]

    def register_display(self, kind: str) -> dict[str, Any]:
        info = {"id": new_id("d"), "kind": str(kind or "").strip()[:40] or "display", "since": time.time()}
        self._displays[info["id"]] = info
        self._publish_state()
        return dict(info)

    def unregister_display(self, display_id: str) -> None:
        if self._displays.pop(display_id, None) is not None:
            self._publish_state()

    async def command(self, data: Any) -> dict[str, Any]:
        """Validate and broadcast one ViewerCommand {cmd, args, target}; returns the ViewerState."""
        if not isinstance(data, dict):
            raise ViewerCommandError("a viewer command is an object {cmd, args, target}")
        cmd = data.get("cmd")
        if cmd not in COMMANDS:
            raise ViewerCommandError(f"unknown viewer command {cmd!r}; one of: {', '.join(sorted(COMMANDS))}")
        args = data.get("args") or {}
        if not isinstance(args, dict):
            raise ViewerCommandError("args must be an object")
        target = data.get("target") or "all"
        if not isinstance(target, str):
            raise ViewerCommandError("target must be 'all', a display id or a display kind")
        if target != "all" and not any(target in (d["id"], d["kind"]) for d in self._displays.values()):
            raise ViewerCommandError(f"no display {target!r} is connected", 404)
        if cmd == "project" and target != "projector":
            raise ViewerCommandError("project requires target projector")
        args = await self._normalize(cmd, args)
        changed = target == "all" and self._apply(cmd, args)
        self.bus.publish("viewer.command", {"cmd": cmd, "args": args, "target": target})
        if changed:
            self._publish_state()
        return self.snapshot()

    async def _normalize(self, cmd: str, args: dict) -> dict[str, Any]:
        if cmd == "project":
            stage = _text(args, "stage")
            if stage in ("playground", "plate"):
                return {"stage": stage, **await self._normalize("load_model", args)}
            if stage == "sliced":
                return {"stage": stage, **await self._normalize("load_gcode", args)}
            if stage == "live":
                job = self.services.jobs.current()
                if job and job.get("gcode_id") and job["state"] not in ("done", "failed", "cancelled"):
                    return {"stage": stage, "job_id": job["id"], "gcode_id": job["gcode_id"]}
                raise ViewerCommandError("No active print")
            raise ViewerCommandError("Unknown projector view")
        if cmd == "load_model":
            return {"model_id": await self._existing("library", _text(args, "model_id"), "model")}
        if cmd == "load_gcode":
            return {"gcode_id": await self._existing("gcode", _text(args, "gcode_id"), "G-code")}
        if cmd == "live":
            jobs = getattr(self.services, "jobs", None)
            job = jobs.current() if jobs is not None else None
            return {"gcode_id": job.get("gcode_id") if job else None}
        if cmd == "rotate":
            return {axis: _number(args, axis, 0.0) for axis in ("yaw", "pitch", "roll")}
        if cmd == "set_view":
            if args.get("preset") not in PRESETS:
                raise ViewerCommandError(f"preset must be one of: {', '.join(PRESETS)}")
            return {"preset": args["preset"]}
        if cmd == "zoom":
            factor = _number(args, "factor")
            if factor <= 0:
                raise ViewerCommandError("zoom factor must be greater than 0")
            return {"factor": factor}
        if cmd == "explode":
            return {"amount": min(1.0, max(0.0, _number(args, "amount")))}
        if cmd in ("focus_part", "isolate_part"):
            return {"part_id": _text(args, "part_id")}
        if cmd == "highlight_part":
            part = args.get("part_id")
            return {"part_id": str(part).strip()[:200] if part not in (None, "") else None}
        if cmd == "layer":
            return await self._layer(args)
        if cmd == "mode":
            if args.get("mode") not in MODES:
                raise ViewerCommandError(f"mode must be one of: {', '.join(MODES)}")
            return {"mode": args["mode"]}
        if cmd == "auto_rotate":
            out: dict[str, Any] = {"on": _flag(args, "on")}
            if args.get("speed") is not None:
                out["speed"] = _number(args, "speed")
            return out
        if cmd == "supports":
            return {"on": _flag(args, "on")}
        if cmd == "annotate":
            return {"on": _flag(args, "on")}
        if cmd == "say":
            text = str(args.get("text") or "").strip()
            if not text:
                raise ViewerCommandError("say needs text")
            return {"text": text[:500]}
        return {}                               # show_all, reset, scan

    async def _layer(self, args: dict) -> dict[str, Any]:
        if args.get("index") is not None:
            index = int(_number(args, "index"))
            if index < 0:
                raise ViewerCommandError("layer index must be 0 or more")
            return {"index": index}
        if args.get("fraction") is not None:
            out: dict[str, Any] = {"fraction": min(1.0, max(0.0, _number(args, "fraction")))}
            count = await self._layer_count()
            if count:
                out["index"] = min(count - 1, int(round(out["fraction"] * (count - 1))))
            return out
        raise ViewerCommandError("layer needs index or fraction")

    async def _layer_count(self) -> int | None:
        gcode_id = self._state.get("gcode_id")
        getter = getattr(getattr(self.services, "gcode", None), "get", None)
        if not gcode_id or not callable(getter):
            return None
        try:
            meta = await _maybe(getter(gcode_id))
        except Exception:  # noqa: BLE001 - unknown count: displays get the fraction
            return None
        count = meta.get("layer_count") if isinstance(meta, dict) else getattr(meta, "layer_count", None)
        return int(count) if count else None

    async def _existing(self, service: str, ident: str, what: str) -> str:
        getter = getattr(getattr(self.services, service, None), "get", None)
        if not callable(getter):
            return ident
        try:
            found = await _maybe(getter(ident))
        except (LookupError, FileNotFoundError):
            found = None
        except Exception:  # noqa: BLE001 - a broken store must not block the viewer
            return ident
        if not found:
            raise ViewerCommandError(f"no {what} {ident!r}", 404)
        return ident

    def _apply(self, cmd: str, args: dict[str, Any]) -> bool:
        s = self._state
        before = copy.deepcopy(s)
        cam = s["camera"]
        if cmd == "load_model":
            s.update(model_id=args["model_id"], explode=0.0, focus_part=None, isolated=False,
                     highlight_part=None, layer=None)
            if s["mode"] in ("toolpath", "live"):
                s["mode"] = "hologram"
        elif cmd == "load_gcode":
            s.update(gcode_id=args["gcode_id"], mode="toolpath", layer=None)
        elif cmd == "live":
            s["mode"] = "live"
            if args["gcode_id"]:
                s["gcode_id"] = args["gcode_id"]
        elif cmd == "rotate":
            cam["yaw"] = _wrap(cam["yaw"] + args["yaw"])
            cam["pitch"] = round(min(90.0, max(-90.0, cam["pitch"] + args["pitch"])), 3)
        elif cmd == "set_view":
            cam["yaw"], cam["pitch"] = PRESETS[args["preset"]]
        elif cmd == "zoom":
            cam["distance"] = round(min(MAX_DISTANCE, max(MIN_DISTANCE, cam["distance"] / args["factor"])), 4)
        elif cmd == "explode":
            s["explode"] = args["amount"]
        elif cmd == "focus_part":
            s["focus_part"] = args["part_id"]
        elif cmd == "isolate_part":
            s.update(focus_part=args["part_id"], isolated=True)
        elif cmd == "highlight_part":
            s["highlight_part"] = args["part_id"]
        elif cmd == "show_all":
            s.update(focus_part=None, isolated=False, highlight_part=None)
        elif cmd == "layer":
            if "index" in args:
                s["layer"] = args["index"]
        elif cmd == "mode":
            s["mode"] = args["mode"]
        elif cmd == "auto_rotate":
            s["auto_rotate"] = args["on"]
            if "speed" in args:
                s["auto_rotate_speed"] = args["speed"]
        elif cmd == "annotate":
            s["annotate"] = args["on"]
        elif cmd == "supports":
            s["supports"] = args["on"]
        elif cmd == "reset":
            s.update(camera=dict(DEFAULT_CAMERA), explode=0.0, focus_part=None, isolated=False,
                     highlight_part=None, layer=None, auto_rotate=False)
        return s != before

    def _publish_state(self) -> None:
        self.bus.publish("viewer.state", self.snapshot())


def create(config: Config, bus: EventBus, services: Any) -> ViewerHub:
    return ViewerHub(config, bus, services)
