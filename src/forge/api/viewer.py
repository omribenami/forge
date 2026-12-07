"""The shared 3D view (mounted under /api): state, commands, connected displays."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from ..app import services

router = APIRouter(tags=["viewer"])


class ViewerCommandBody(BaseModel):
    cmd: str
    args: dict[str, Any] = Field(default_factory=dict)
    target: str = "all"


@router.get("/viewer/state")
async def viewer_state(request: Request) -> dict[str, Any]:
    return services(request).viewer.snapshot()


@router.post("/viewer/command")
async def viewer_command(request: Request, body: ViewerCommandBody) -> dict[str, Any]:
    return await services(request).viewer.command(body.model_dump())


@router.get("/viewer/displays")
async def viewer_displays(request: Request) -> list[dict[str, Any]]:
    return services(request).viewer.displays()
