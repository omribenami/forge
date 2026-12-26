"""Opt-in Gemini Live bridge. Audio travels over WebRTC. Keep workspace requests
and renders on the calling headset's private socket, outside bus history."""
from __future__ import annotations

import asyncio
import json
import secrets
import ssl
from typing import Literal

import httpx
from fastapi import APIRouter, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field

from ..app import Services, services

router = APIRouter(prefix="/quest", tags=["quest"])
COOKIE = "forge_quest"


def configured(svc: Services) -> bool:
    return bool(svc.api_token and svc.config.omarchy_url.startswith("https://"))


def bridge(svc: Services) -> httpx.AsyncClient:
    cert = svc.config.omarchy_ca_file
    context = ssl.create_default_context(cafile=str(svc.config.resolve(cert)) if cert else None)
    return httpx.AsyncClient(base_url=svc.config.omarchy_url, verify=context, trust_env=False, timeout=25)


class Pair(BaseModel):
    token: str = Field(pattern=r"^[a-zA-Z0-9_-]{12,128}$")


@router.get("/voice")
async def status(request: Request):
    return {"enabled": configured(services(request)), "paired": bool(request.cookies.get(COOKIE))}


@router.post("/pair")
async def pair(request: Request, body: Pair, response: Response):
    svc = services(request)
    if not configured(svc):
        raise HTTPException(503, "Configure Omarchy HTTPS and Forge authentication")
    try:
        async with bridge(svc) as client:
            result = await client.get("/pair", params={"token": body.token})
    except (OSError, httpx.HTTPError):
        raise HTTPException(502, "Check Omarchy address and TLS certificate") from None
    cookie = result.cookies.get("omarchy_session")
    if result.status_code != 302 or not cookie:
        raise HTTPException(403, "Use a fresh Omarchy phone pairing link")
    response.set_cookie(COOKIE, cookie, path="/api/quest", secure=True, httponly=True,
                        samesite="strict", max_age=30 * 86400)
    return {"paired": True}


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    action: Literal["status", "inspect", "model", "playground", "plate", "sliced", "live", "add",
                    "select", "isolate", "show_all", "move", "rotate", "scale", "explode",
                    "reset", "actual", "magnet_on", "magnet_off", "layer"]
    part_id: str = Field(default="", max_length=240)
    model_id: str = Field(default="", max_length=100)
    gcode_id: str = Field(default="", max_length=100)
    delta_mm: tuple[float, float, float] | None = None
    rotation: tuple[float, float, float] | None = None
    factor: float | None = Field(default=None, ge=.05, le=20)
    index: int | None = Field(default=None, ge=0)


@router.post("/command")
async def command(request: Request, body: Command):
    session = getattr(request.app.state, "quest", None)
    if not session:
        raise HTTPException(409, "Start an Omarchy call in the Quest workspace first")
    socket, pending = session
    if pending:
        raise HTTPException(409, "Quest is busy")
    key = secrets.token_hex(16)
    future = pending[key] = asyncio.get_running_loop().create_future()
    try:
        await socket.send_json({"key": key, **body.model_dump(exclude_none=True)})
        reply = await asyncio.wait_for(future, 15)
        if reply.get("error"):
            raise HTTPException(409, str(reply["error"])[:240])
        if body.action != "inspect":
            reply.pop("jpeg", None)
        return reply
    except (TimeoutError, WebSocketDisconnect, RuntimeError):
        raise HTTPException(504, "No Quest acknowledgement. Check status before retrying") from None
    finally:
        pending.pop(key, None)


@router.websocket("/call")
async def call(socket: WebSocket):
    svc = services(socket)
    cookie = socket.cookies.get(COOKIE)
    state = socket.app.state
    if not configured(svc) or not cookie or getattr(state, "quest_call", False):
        await socket.close()
        return
    # Reserve the single call before awaiting. Expose the command channel only
    # once the bridge has accepted the headset's own pairing credential.
    state.quest_call = True
    pending = {}
    try:
        await socket.accept()
        offer = await asyncio.wait_for(socket.receive_text(), 10)
        if len(offer) > 64000 or not offer.startswith("v=0"):
            await socket.close(code=1008)
            return
        async with bridge(svc) as client:
            client.cookies.set("omarchy_session", cookie)
            result = await client.post("/api/live/offer", json={"sdp": offer})
            if result.status_code == 403:
                await socket.send_json({"error": "Pair again from Quest setup"})
                await socket.close(code=1008)
                return
            result.raise_for_status()
            await socket.send_json({"sdp": result.json()["sdp"]})
        state.quest = (socket, pending)
        while True:
            raw = await socket.receive_text()
            if len(raw) > 1800000:
                await socket.close(code=1009)
                return
            reply = json.loads(raw)
            if isinstance(reply, dict):
                future = pending.get(str(reply.pop("key", "")))
                if future and not future.done():
                    future.set_result(reply)
    except WebSocketDisconnect:
        pass
    except (TimeoutError, OSError, httpx.HTTPError, ValueError, KeyError):
        await socket.send_json({"error": "Check Omarchy Live and TLS settings"})
        await socket.close(code=1011)
    finally:
        state.quest = None
        state.quest_call = False
        for future in pending.values():
            if not future.done():
                future.set_result({"error": "Quest disconnected. Verify the workspace before retrying"})
