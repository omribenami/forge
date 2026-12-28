"""The playground (mounted under /api): compose a library model with reference objects and preview the
fit. `GET` reads the scene + the reference catalog; `PUT` merge-updates the scene; `DELETE` clears it.
Every change is broadcast to the displays as `playground.state`."""
from __future__ import annotations

import asyncio
import secrets
import time
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from ..app import services

router = APIRouter(tags=["playground"])


class SceneBody(BaseModel):
    model_id: str | None = None
    name: str | None = None
    model_transform: dict[str, Any] | None = None
    refs: list[dict[str, Any]] = Field(default_factory=list)
    physics: dict[str, dict[str, Any]] | None = None


@router.get("/playground")
async def playground_get(request: Request) -> dict[str, Any]:
    hub = services(request).playground
    return {"scene": hub.snapshot(), "catalog": hub.catalog(), "focus": recent_focus(hub)}


@router.put("/playground")
async def playground_put(request: Request, body: SceneBody) -> dict[str, Any]:
    return await services(request).playground.set_scene(body.model_dump(exclude_unset=True))


@router.delete("/playground")
async def playground_delete(request: Request) -> dict[str, Any]:
    return await services(request).playground.clear()

# A capture belongs to one waiting caller. No pixels go into websocket history.
Display = Literal["pc", "tablet", "phone", "projector"]


class Pick(BaseModel):
    part: str = Field(max_length=100)
    point_mm: tuple[float, float, float]
    normal: tuple[float, float, float]


class Focus(BaseModel):
    display: Display
    model_id: str = Field(max_length=100)
    selected: str = Field(max_length=100)
    picks: list[Pick] = Field(default_factory=list, max_length=2)


class Capture(BaseModel):
    display: Display | None = None
    views: bool = True


class Reply(Focus):
    jpeg: str = Field(min_length=4, max_length=1800000, pattern="^/9j/")


@router.post("/playground/focus")
async def set_focus(request: Request, body: Focus):
    hub = services(request).playground
    hub.focus = (time.monotonic(), hub.snapshot(), body.model_dump())
    return {"ok": True}


def recent_focus(hub):
    stamp, scene, focus = getattr(hub, "focus", (0, None, None))
    if time.monotonic() - stamp < 300 and scene == hub.snapshot():
        return focus
    return None


@router.post("/playground/capture")
async def capture(request: Request, body: Capture):
    hub = services(request).playground
    scene = hub.snapshot()
    display = body.display or (recent_focus(hub) or {}).get("display")
    pending = vars(hub).setdefault("captures", {})
    if len(pending) >= 4:
        raise HTTPException(429, "Too many pending captures")
    key = secrets.token_hex(16)
    future = asyncio.get_running_loop().create_future()
    pending[key] = (future, display)
    try:
        hub.bus.publish("playground.capture", {"key": key, "display": display, "views": body.views})
        reply = await asyncio.wait_for(future, 8)
        if scene != hub.snapshot() or scene.get("model_id") not in (None, reply.model_id):
            raise HTTPException(409, "Scene changed or display shows another model")
        return {"scene": scene, **reply.model_dump()}
    except asyncio.TimeoutError:
        raise HTTPException(408, "No visible Playground answered. Open or reload the requested workspace.") from None
    finally:
        pending.pop(key, None)


@router.post("/playground/capture/{key}")
async def respond(request: Request, key: str, body: Reply):
    hub = services(request).playground
    future, display = getattr(hub, "captures", {}).get(key, (None, None))
    if future is None or future.done() or display not in (None, body.display):
        return {"accepted": False}
    future.set_result(body)
    return {"accepted": True}


class Mate(BaseModel):
    ref_id: str = Field(max_length=100)
    picks: list[Pick] = Field(min_length=2, max_length=2)


@router.post("/playground/mate")
async def mate(request: Request, body: Mate):
    """Move only the named reference. Two point normals do not constrain twist."""
    import numpy as np
    from scipy.spatial.transform import Rotation

    hub = services(request).playground
    focus = recent_focus(hub)
    scene = hub.snapshot()
    if not focus or focus["model_id"] != scene["model_id"] or focus["picks"] != body.model_dump()["picks"]:
        raise HTTPException(409, "Points changed. Read the scene or pick the faces again")
    moving = [p for p in body.picks if p.part == body.ref_id]
    refs = [r for r in scene["refs"] if r["id"] == body.ref_id]
    if len(moving) != 1 or len(refs) != 1 or body.ref_id == "base":
        raise HTTPException(422, "Choose points on different parts and one moving reference")
    source = moving[0]
    fixed = next(p for p in body.picks if p.part != body.ref_id)
    ref = refs[0]
    if any(abs(np.linalg.norm(p.normal) - 1) > 0.001 for p in body.picks):
        raise HTTPException(422, "Invalid surface normal")
    delta, _ = Rotation.align_vectors([-np.array(fixed.normal)], [source.normal])
    old = Rotation.from_euler("XYZ", ref["rotation"], degrees=True)
    ref["rotation"] = (delta * old).as_euler("XYZ", degrees=True).tolist()
    ref["position"] = (fixed.point_mm + delta.apply(np.array(ref["position"]) - source.point_mm)).tolist()
    return await hub.set_scene({"refs": scene["refs"]})


class Part(BaseModel):
    ref_id: str = Field(min_length=1, max_length=100)


@router.post("/playground/remove")
async def remove(request: Request, body: Part):
    hub = services(request).playground
    refs = hub.snapshot()["refs"]
    if not any(r["id"] == body.ref_id for r in refs):
        raise HTTPException(404, "Choose an existing reference ID. The primary can be hidden")
    return await hub.set_scene({"refs": [r for r in refs if r["id"] != body.ref_id]})


class Contact(Part):
    direction: Literal["left", "right", "front", "back", "up", "down"] | None = None


@router.post("/playground/contact")
async def contact(request: Request, body: Contact):
    """Measure visible solids or slide the selected part to first contact."""
    from ..assembly import contact as solve
    from .models import errors

    hub = services(request).playground
    scene = hub.snapshot()
    with errors():
        report = await asyncio.to_thread(solve, scene, hub.services.library, body.ref_id, body.direction)
    if hub.snapshot() != scene:
        raise HTTPException(409, "Assembly changed during measurement. Check again")
    if body.direction and report["travel_mm"]:
        if body.ref_id == "base":
            scene = await hub.set_scene({"model_transform": {**scene.get("model_transform", {}),
                                                             "position": report["position"]}})
        else:
            ref = next(r for r in scene["refs"] if r["id"] == body.ref_id)
            ref["position"] = report["position"]
            scene = await hub.set_scene({"refs": scene["refs"]})
    return {**report, "scene": scene}
