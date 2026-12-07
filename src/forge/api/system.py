"""Health and what this installation can do (mounted under /api)."""
from __future__ import annotations

import shutil
from typing import Any

from fastapi import APIRouter, Request

from .. import __version__
from ..app import services

router = APIRouter(tags=["system"])


@router.get("/health")
async def health() -> dict[str, Any]:
    return {"ok": True, "version": __version__}


@router.get("/system")
async def system(request: Request) -> dict[str, Any]:
    svc = services(request)
    config = svc.config
    return {
        "version": __version__,
        "config_summary": config.summary(),
        "capabilities": {
            "slicer": _slicer_available(svc),
            "openscad": shutil.which("openscad") is not None,
            "ffmpeg": shutil.which("ffmpeg") is not None,
            "ai": svc.ai.available,
            "cameras": len(config.vision.cameras),
        },
    }


def _slicer_available(svc: Any) -> bool:
    slicer = svc.slicer
    if slicer is not None and hasattr(slicer, "available"):
        try:
            return bool(slicer.available)
        except Exception:  # noqa: BLE001 - fall back to looking for the binary
            pass
    binary = svc.config.slicer.binary
    if "/" in binary:
        return svc.config.resolve(binary).exists()
    return shutil.which(binary) is not None
