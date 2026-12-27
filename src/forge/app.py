"""The Forge server: builds the services, mounts every `forge.api.<x>.router` under /api, the event
WebSocket at /api/ws and the HUD (src/forge/static) at / with a fallback to index.html for the
HUD's own routes.

    forge --config forge.yaml                  or   uvicorn --factory forge.app:create_app

Components are built in the contract's order (printer, jobs, library, gcode, slicer, vision,
attention, viewer, playground, projects) with `<module>.create(config, bus, services)` and started in
that order (stopped in reverse). The models and vision components are optional: one that is missing or
fails to load is logged and left None, and the server runs without it (so are print projects).
"""
from __future__ import annotations

import asyncio
import contextlib
import hmac
import importlib
import inspect
import json
import logging
import pkgutil
import re
import time
from pathlib import Path
from typing import Any, AsyncIterator, Callable
from urllib.parse import parse_qs

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from starlette.datastructures import Headers
from starlette.requests import HTTPConnection
from starlette.types import ASGIApp, Receive, Scope, Send
from starlette.websockets import WebSocketDisconnect

from . import __version__
from . import playground as playground_component
from . import viewer as viewer_component
from .ai import AI
from .config import Config, load
from .events import EventBus
from .printer import jobs as jobs_component
from .printer import manager as printer_component
from .printer.base import PrinterError
from .playground import PlaygroundError
from .viewer import ViewerCommandError

log = logging.getLogger("forge")

STATIC_DIR = Path(__file__).parent / "static"
ORDER = ("printer", "jobs", "library", "gcode", "slicer", "vision", "attention", "viewer", "playground", "projects")
OPTIONAL = {"library": "forge.models.library", "gcode": "forge.models.gcode", "slicer": "forge.models.slicer",
            "vision": "forge.vision.watchdog", "attention": "forge.vision.attention", "projects": "forge.projects"}
_ANSWER_PATH = re.compile(r"/api/attention/[^/]+/answer")
_PLACEHOLDER = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Forge</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family: system-ui, sans-serif; margin: 2rem; background: #0b1016; color: #d8e6f0">
<h1>Forge is running</h1><p>The HUD has not been built yet (<code>web/</code>: <code>npm run build</code>).
The API is under /api (docs: <a style="color:#7cc4ff" href="/docs">/docs</a>).</p></body></html>"""


class Services:
    """Every component; routes reach it as `forge.app.services(request)`."""

    def __init__(self, config: Config):
        self.config = config
        self.bus = EventBus()
        self.ai = AI(config)
        self.api_token = config.api_token
        self.printer: Any = None
        self.jobs: Any = None
        self.library: Any = None
        self.gcode: Any = None
        self.slicer: Any = None
        self.vision: Any = None
        self.attention: Any = None
        self.viewer: Any = None
        self.playground: Any = None
        self.projects: Any = None

    async def start(self) -> None:
        for name in ORDER:
            await self._call(name, "start")

    async def stop(self) -> None:
        for name in reversed(ORDER):
            await self._call(name, "stop")

    async def _call(self, name: str, method: str) -> None:
        fn = getattr(getattr(self, name), method, None)
        if not callable(fn):
            return
        try:
            result = fn()
            if inspect.isawaitable(result):
                await result
        except Exception:  # noqa: BLE001 - one broken component must not take the server down
            log.exception("%s.%s() failed", name, method)


def services(conn: HTTPConnection) -> Services:
    return conn.app.state.services


def load_config(path: str | None = None) -> Config:
    """config.load(); when the config file does not exist, relative paths (data_dir) resolve
    against the working directory rather than the missing file's folder."""
    config = load(path)
    if config.path and not Path(config.path).exists():
        config.path = ""
    return config


def build_services(config: Config, *, optional_components: bool = True) -> Services:
    svc = Services(config)
    own: dict[str, Callable[..., Any]] = {"printer": printer_component.create, "jobs": jobs_component.create,
                                           "viewer": viewer_component.create,
                                           "playground": playground_component.create}
    for name in ORDER:
        if name in own:
            setattr(svc, name, own[name](config, svc.bus, svc))
        elif optional_components:
            setattr(svc, name, _create_optional(name, config, svc))
    return svc


def _create_optional(name: str, config: Config, svc: Services) -> Any:
    module_name = OPTIONAL[name]
    try:
        module = importlib.import_module(module_name)
    except ImportError as exc:
        log.warning("%s is not available (%s): running without it", name, exc)
        return None
    except Exception:  # noqa: BLE001
        log.exception("%s failed to load: running without it", module_name)
        return None
    factory = getattr(module, "create", None)
    if not callable(factory):
        log.warning("%s has no create(): running without %s", module_name, name)
        return None
    try:
        return factory(config, svc.bus, svc)
    except Exception:  # noqa: BLE001
        log.exception("%s failed to start: running without it", name)
        return None


# ---------------------------------------------------------------------------------- auth
class TokenAuth:
    """With an API token configured, /api requests need `Authorization: Bearer <token>` or
    `?token=<token>` (browsers' WebSockets use the latter); see _protected for the exceptions."""

    def __init__(self, app: ASGIApp, token: str):
        self.app = app
        self.token = token.encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if not self.token or scope["type"] not in ("http", "websocket") or not _protected(scope) \
                or self._authorized(scope):
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008, "reason": "unauthorized"})
            return
        response = JSONResponse({"detail": "Unauthorized: send Authorization: Bearer <token> or ?token=<token>"},
                                status_code=401, headers={"WWW-Authenticate": "Bearer"})
        await response(scope, receive, send)

    def _authorized(self, scope: Scope) -> bool:
        scheme, _, value = Headers(scope=scope).get("authorization", "").partition(" ")
        if scheme.lower() == "bearer" and hmac.compare_digest(value.strip().encode(), self.token):
            return True
        query = parse_qs(scope.get("query_string", b"").decode("latin-1"))
        return any(hmac.compare_digest(value.encode(), self.token) for value in query.get("token", []))


def _protected(scope: Scope) -> bool:
    """Whether a request needs the API token. Open: everything outside /api (the HUD shell),
    GET /api/health, GET /api/snapshots/... (photos linked from notifications; the names cannot be
    guessed), POST /api/attention/{id}/answer carrying its request's own ?key= (notification
    buttons; the vision router checks that key) and POST /api/quest/join (a headset trading its
    one-time code; the quest router checks it)."""
    path = scope.get("path", "")
    if path != "/api" and not path.startswith("/api/"):
        return False
    if ".." in path.split("/"):
        return True
    method = scope.get("method")
    if method in ("GET", "HEAD") and (path == "/api/health" or path.startswith("/api/snapshots/")):
        return False
    if method == "POST" and path == "/api/quest/join":
        return False
    if method == "POST" and _ANSWER_PATH.fullmatch(path):
        return not parse_qs(scope.get("query_string", b"").decode("latin-1")).get("key")
    return True


# ---------------------------------------------------------------------------------- events
async def _websocket(websocket: WebSocket) -> None:
    """Server -> client: `hello` with a snapshot, then every bus event. Client -> server:
    {"type":"hello","display":"tablet"} registers a display (answered with a `display` frame
    carrying its id), {"type":"viewer.command","data":{...}} drives the viewer (a bad command is
    answered with an `error` frame), {"type":"playground.set","data":{...}} replaces the playground
    scene, {"type":"terminal","on":true} turns on `printer.log`."""
    svc = services(websocket)
    queue = svc.bus.subscribe()
    display: dict | None = None
    terminal = False
    pump: asyncio.Task | None = None
    try:
        await websocket.accept()
        await websocket.send_text(json.dumps(_frame("hello", await _snapshot(svc)), default=str))
        pump = asyncio.create_task(_pump(websocket, queue))
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                break
            data = _parse(message)
            kind = data.get("type")
            if kind == "hello" and svc.viewer is not None:
                name = data.get("display")
                if isinstance(name, str) and name.strip():
                    if display is not None:
                        svc.viewer.unregister_display(display["id"])
                    display = svc.viewer.register_display(name)
                    _direct(queue, "display", display)
            elif kind == "viewer.command" and svc.viewer is not None:
                try:
                    await svc.viewer.command(data.get("data"))
                except ViewerCommandError as exc:
                    _direct(queue, "error", {"for": "viewer.command", "message": exc.message})
            elif kind == "playground.set" and svc.playground is not None:
                try:
                    await svc.playground.set_scene(data.get("data"))
                except PlaygroundError as exc:
                    _direct(queue, "error", {"for": "playground.set", "message": exc.message})
            elif kind == "terminal" and svc.printer is not None:
                on = bool(data.get("on"))
                if on != terminal:
                    terminal = on
                    svc.printer.set_terminal(on)
    except WebSocketDisconnect:
        pass
    finally:
        # synchronous cleanup first: when the connection is cancelled, every await here is too
        svc.bus.unsubscribe(queue)
        if display is not None and svc.viewer is not None:
            svc.viewer.unregister_display(display["id"])
        if terminal and svc.printer is not None:
            svc.printer.set_terminal(False)
        if pump is not None:
            pump.cancel()
            await asyncio.gather(pump, return_exceptions=True)


async def _pump(websocket: WebSocket, queue: asyncio.Queue) -> None:
    while True:
        frame = await queue.get()
        await websocket.send_text(json.dumps(frame, default=str))


def _frame(kind: str, data: Any) -> dict:
    return {"type": kind, "data": data, "ts": time.time()}


def _direct(queue: asyncio.Queue, kind: str, data: Any) -> None:
    """A frame for this connection only; it goes through the same queue so frames stay in order."""
    with contextlib.suppress(asyncio.QueueFull):
        queue.put_nowait(_frame(kind, data))


def _parse(message: dict) -> dict:
    raw = message.get("text")
    if raw is None and message.get("bytes") is not None:
        raw = message["bytes"].decode("utf-8", "replace")
    try:
        data = json.loads(raw or "")
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


async def _snapshot(svc: Services) -> dict[str, Any]:
    vision_default = {"enabled": False, "camera_id": svc.config.vision.camera_id or None,
                      "interval_s": svc.config.vision.interval_s, "pause_threshold": svc.config.vision.pause_threshold,
                      "warn_threshold": svc.config.vision.warn_threshold, "last": None}
    return {
        "printer": await _safe(lambda: svc.printer.state(), None),
        "job": await _safe(lambda: svc.jobs.current(), None),
        "viewer": await _safe(lambda: svc.viewer.snapshot(), None),
        "playground": await _safe(lambda: svc.playground.snapshot(), None),
        "vision": await _safe(lambda: svc.vision.status(), vision_default) if svc.vision is not None else vision_default,
        "attention": await _safe(lambda: svc.attention.list("open"), []) if svc.attention is not None else [],
    }


async def _safe(fn: Callable[[], Any], default: Any) -> Any:
    try:
        result = fn()
        return await result if inspect.isawaitable(result) else result
    except Exception:  # noqa: BLE001 - a broken component must not break the hello
        log.exception("snapshot part failed")
        return default


# ---------------------------------------------------------------------------------- HUD
async def _hud(path: str) -> Response:
    if path == "api" or path.startswith("api/"):
        raise HTTPException(404, "Not Found")
    root = STATIC_DIR.resolve()
    if path:
        candidate = (root / path).resolve()
        if candidate.is_relative_to(root) and candidate.is_file():
            return FileResponse(candidate)
        if "." in path.rsplit("/", 1)[-1]:      # a missing asset, not a HUD route
            raise HTTPException(404, "Not Found")
    index = root / "index.html"
    if index.is_file():
        return FileResponse(index, headers={"Cache-Control": "no-cache"})
    return HTMLResponse(_PLACEHOLDER)


async def _status_error(request: Request, exc: Exception) -> JSONResponse:
    return JSONResponse({"detail": getattr(exc, "message", str(exc))}, status_code=getattr(exc, "status", 400))


@contextlib.asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    svc: Services = app.state.services
    await svc.start()
    try:
        yield
    finally:
        await svc.stop()


def create_app(config: Config | None = None, *, optional_components: bool = True) -> FastAPI:
    """The ASGI app. `optional_components=False` builds only the printer, jobs, viewer and playground."""
    config = config or load_config()
    svc = build_services(config, optional_components=optional_components)
    app = FastAPI(title="Forge", version=__version__, lifespan=_lifespan)
    app.state.services = svc
    app.add_middleware(TokenAuth, token=svc.api_token)
    app.add_exception_handler(PrinterError, _status_error)
    app.add_exception_handler(ViewerCommandError, _status_error)
    app.add_exception_handler(PlaygroundError, _status_error)
    import forge.api as api_package
    for info in sorted(pkgutil.iter_modules(api_package.__path__), key=lambda m: m.name):
        module_name = f"forge.api.{info.name}"
        try:
            module = importlib.import_module(module_name)
        except Exception:  # noqa: BLE001 - serve the rest of the API
            log.exception("%s failed to load: its endpoints are missing", module_name)
            continue
        router = getattr(module, "router", None)
        if router is not None:
            app.include_router(router, prefix="/api")
    app.add_api_websocket_route("/api/ws", _websocket)
    app.add_api_route("/{path:path}", _hud, methods=["GET"], include_in_schema=False)
    return app
