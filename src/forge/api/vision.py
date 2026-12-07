"""Vision API (mounted under /api): cameras and live streams, watchdog status/settings/checks,
stored snapshots, attention requests and timelapse videos."""
from __future__ import annotations

import asyncio
import contextlib
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

from ..vision.attention import AttentionError
from ..vision.cameras import BOUNDARY, CameraError

router = APIRouter()

FIRST_FRAME_TIMEOUT_S = 20.0


def get_services(request: Request) -> Any:
    from ..app import services   # imported late: app.py imports this module

    return services(request)


Services = Annotated[Any, Depends(get_services)]


def _vision(svc: Any) -> Any:
    vision = getattr(svc, "vision", None)
    if vision is None:
        raise HTTPException(503, "vision is not running")
    return vision


def _board(svc: Any) -> Any:
    board = getattr(svc, "attention", None)
    if board is None:
        raise HTTPException(503, "attention requests are not available")
    return board


def _camera(svc: Any, camera_id: str) -> Any:
    cam = _vision(svc).cameras.get(camera_id)
    if cam is None:
        raise HTTPException(404, f"no camera {camera_id!r}")
    return cam


class SettingsIn(BaseModel):
    enabled: bool | None = None
    camera_id: str | None = None
    interval_s: float | None = None
    pause_threshold: float | None = None
    warn_threshold: float | None = None
    first_check_after_layers: int | None = None
    timelapse: bool | None = None
    simulate_failure: bool | None = None


class AnswerIn(BaseModel):
    action: str
    note: str = ""
    by: str = ""


@router.get("/vision/cameras")
async def list_cameras(svc: Services) -> list[dict]:
    return _vision(svc).cameras.list()


@router.get("/vision/cameras/{camera_id}/snapshot.jpg")
async def camera_snapshot(camera_id: str, svc: Services) -> Response:
    cam = _camera(svc, camera_id)
    try:
        frame = await cam.snapshot()
    except CameraError as exc:
        raise HTTPException(502, f"camera {camera_id}: {exc}") from None
    return Response(frame, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@router.get("/vision/cameras/{camera_id}/stream")
async def camera_stream(camera_id: str, svc: Services,
                        frames: Annotated[int | None, Query(ge=1, le=1_000_000)] = None) -> StreamingResponse:
    """Live MJPEG; `frames` ends the stream after that many frames."""
    cam = _camera(svc, camera_id)
    parts = cam.mjpeg(max_frames=frames)
    try:
        first = await asyncio.wait_for(parts.__anext__(), FIRST_FRAME_TIMEOUT_S)
    except (CameraError, asyncio.TimeoutError, StopAsyncIteration) as exc:
        await parts.aclose()
        raise HTTPException(502, f"camera {camera_id}: {str(exc) or 'no frame'}") from None

    async def body():
        async with contextlib.aclosing(parts):
            yield first
            async for part in parts:
                yield part

    return StreamingResponse(body(), media_type=f"multipart/x-mixed-replace; boundary={BOUNDARY}",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@router.get("/vision/status")
async def vision_status(svc: Services) -> dict:
    return _vision(svc).status()


@router.put("/vision/settings")
async def vision_settings(body: SettingsIn, svc: Services) -> dict:
    try:
        return _vision(svc).update_settings(body.model_dump(exclude_none=True))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


@router.post("/vision/check")
async def vision_check(svc: Services) -> dict:
    return await _vision(svc).check_now(reason="manual")


@router.get("/vision/checks")
async def vision_checks(svc: Services, job_id: str | None = None,
                        limit: Annotated[int, Query(ge=1, le=1000)] = 100) -> list[dict]:
    return await asyncio.to_thread(_vision(svc).checks, job_id, limit)


@router.get("/snapshots/{path:path}")
async def snapshot_file(path: str, svc: Services) -> FileResponse:
    file = _vision(svc).snapshots.resolve(path)
    if file is None:
        raise HTTPException(404, "no such snapshot")
    return FileResponse(file, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})


@router.get("/attention")
async def list_attention(svc: Services, status: str | None = None) -> list[dict]:
    return _board(svc).list(status)


@router.get("/attention/{attention_id}")
async def get_attention(attention_id: str, svc: Services) -> dict:
    att = _board(svc).get(attention_id)
    if att is None:
        raise HTTPException(404, "no such attention request")
    return att


@router.post("/attention/{attention_id}/answer")
async def answer_attention(attention_id: str, body: AnswerIn, svc: Services, key: str | None = None) -> dict:
    """`key` (from a notification's answer url) authorizes answering just this request."""
    try:
        return await _board(svc).answer(attention_id, body.action, body.note, body.by, key=key)
    except AttentionError as exc:
        raise HTTPException(exc.status, exc.detail) from None


@router.get("/timelapse/{job_id}.mp4")
async def timelapse_video(job_id: str, svc: Services) -> FileResponse:
    path = _vision(svc).timelapse.video_path(job_id)
    if path is None or not path.is_file():
        raise HTTPException(404, "no timelapse for this job")
    return FileResponse(path, media_type="video/mp4", filename=f"{job_id}.mp4")
