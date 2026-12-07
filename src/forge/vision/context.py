"""Read job and G-code context from the other services.

The accessors tolerate sync or async implementations and never raise: the watchdog must keep
running when another component is missing or broken.
"""
from __future__ import annotations

import inspect
import logging
import re
from pathlib import Path
from typing import Any

from ..config import Config
from ..store import read_json

log = logging.getLogger(__name__)

_SAFE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")


def safe_id(value: Any) -> str | None:
    """The id when it is a short url-safe string (usable in a file name), else None."""
    s = str(value or "")
    return s if _SAFE_ID.fullmatch(s) else None


async def _resolve(value: Any) -> Any:
    if inspect.isawaitable(value):
        value = await value
    if hasattr(value, "model_dump"):
        value = value.model_dump()
    return value


async def current_job(services: Any) -> dict | None:
    """JobState dict of the current job, or None."""
    jobs = getattr(services, "jobs", None)
    if jobs is None:
        return None
    try:
        job = await _resolve(jobs.current())
    except Exception:  # noqa: BLE001
        log.debug("jobs.current() failed", exc_info=True)
        return None
    return dict(job) if isinstance(job, dict) else None


async def gcode_layers(services: Any, config: Config, gcode_id: str) -> list[dict] | None:
    """Layer table [{z, line_start, line_end, seg_start, seg_count}] from the G-code store, falling
    back to data/gcode/<id>.layers.json."""
    gid = safe_id(gcode_id)
    if gid is None:
        return None
    store = getattr(services, "gcode", None)
    if store is not None and hasattr(store, "layers"):
        try:
            layers = await _resolve(store.layers(gid))
            if isinstance(layers, list):
                return layers
        except Exception:  # noqa: BLE001
            log.debug("gcode.layers(%s) failed", gid, exc_info=True)
    layers = read_json(config.data / "gcode" / f"{gid}.layers.json")
    return layers if isinstance(layers, list) else None


async def gcode_meta(services: Any, gcode_id: str | None) -> dict | None:
    """GcodeFile dict, or None."""
    gid = safe_id(gcode_id)
    store = getattr(services, "gcode", None)
    if gid is None or store is None or not hasattr(store, "get"):
        return None
    try:
        meta = await _resolve(store.get(gid))
    except Exception:  # noqa: BLE001
        log.debug("gcode.get(%s) failed", gid, exc_info=True)
        return None
    return meta if isinstance(meta, dict) else None


def toolpath_path(config: Config, gcode_id: str | None) -> Path | None:
    gid = safe_id(gcode_id)
    return config.data / "gcode" / f"{gid}.toolpath.bin" if gid else None
