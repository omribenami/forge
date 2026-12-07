"""Shared stubs for the vision tests (no tests here). Imported by the other test_vision_* files."""
from __future__ import annotations

import io
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import numpy as np
from PIL import Image, ImageDraw

from forge.config import CameraConfig, Config, NotifierConfig, VisionConfig
from forge.events import EventBus


def jpeg(seed: int = 0, size: tuple[int, int] = (320, 240), brightness: float = 1.0, uniform: bool = False) -> bytes:
    """A textured test frame (passes the judge's dark/uniform checks unless asked otherwise)."""
    w, h = size
    if uniform:
        arr = np.full((h, w, 3), 128, np.uint8)
    else:
        rng = np.random.default_rng(seed)
        arr = rng.integers(40, 220, (h // 8, w // 8, 3)).astype(np.uint8).repeat(8, 0).repeat(8, 1)
        arr = (arr * brightness).clip(0, 255).astype(np.uint8)
    img = Image.fromarray(arr, "RGB")
    if not uniform:
        ImageDraw.Draw(img).ellipse([w // 3, h // 3, w // 2, h // 2], fill=(int(250 * brightness), 30, 30))
    out = io.BytesIO()
    img.save(out, "JPEG", quality=85)
    return out.getvalue()


def make_config(tmp_path: Path, *, cameras: list[CameraConfig] | None = None, notify: list[NotifierConfig] | None = None,
                public_url: str = "http://forge.test:8484", backend: str = "marlin", **vision: Any) -> Config:
    cfg = Config(data_dir=str(tmp_path / "data"), public_url=public_url)
    cfg.printer.backend = backend
    cfg.vision = VisionConfig(cameras=cameras if cameras is not None else
                              [CameraConfig(id="cam", name="Bed cam", kind="http", url="http://cam.test/snap.jpg")],
                              **vision)
    cfg.notify = notify or []
    return cfg


class StubJobs:
    def __init__(self, job: dict | None = None):
        self.job = job
        self.calls: list[tuple] = []

    def current(self) -> dict | None:
        return dict(self.job) if self.job else None

    async def pause(self, reason: str = "") -> None:
        self.calls.append(("pause", reason))
        self.job["state"] = "paused"

    async def resume(self) -> None:
        self.calls.append(("resume",))
        self.job["state"] = "printing"

    async def cancel(self, reason: str = "") -> None:
        self.calls.append(("cancel", reason))
        self.job["state"] = "cancelled"

    def names(self) -> list[str]:
        return [c[0] for c in self.calls]


class StubAI:
    """Replies in order (the last one repeats); an Exception reply is raised."""

    def __init__(self, *replies: Any, available: bool = True):
        self.replies = list(replies) or [{"verdict": "ok", "confidence": 0.9, "issues": [], "summary": "fine",
                                          "image_quality": "good", "observations": "a part"}]
        self.available = available
        self.calls: list[dict] = []

    async def complete(self, system: str, user: str, **kw: Any) -> Any:
        self.calls.append({"system": system, "user": user, **kw})
        reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if isinstance(reply, Exception):
            raise reply
        return reply


def failure(conf: float, kind: str = "spaghetti", text: str = "tangled strands over the part") -> dict:
    return {"verdict": "failure", "confidence": conf, "issues": [{"kind": kind, "text": text}],
            "summary": f"{kind} detected", "image_quality": "good", "plate_visible": True, "observations": "..."}


class StubGcode:
    def __init__(self, layers: list[dict] | None = None, meta: dict | None = None):
        self._layers = layers
        self.meta = meta

    def get(self, gcode_id: str) -> dict:
        if self.meta is None:
            raise KeyError(gcode_id)
        return self.meta

    def layers(self, gcode_id: str) -> list[dict]:
        if self._layers is None:
            raise KeyError(gcode_id)
        return self._layers


class Recorder:
    """Collects bus frames."""

    def __init__(self, bus: EventBus):
        self.frames: list[dict] = []
        bus.listen(self.frames.append)

    def types(self) -> list[str]:
        return [f["type"] for f in self.frames]

    def of(self, type: str) -> list[dict]:
        return [f["data"] for f in self.frames if f["type"] == type]


def camera_transport(frames: dict[str, bytes] | None = None, default: bytes | None = None) -> httpx.MockTransport:
    """Serves a JPEG for any url (or per path)."""
    frame = default or jpeg(1)

    def handler(request: httpx.Request) -> httpx.Response:
        body = (frames or {}).get(request.url.path, frame)
        return httpx.Response(200, content=body, headers={"content-type": "image/jpeg"})

    return httpx.MockTransport(handler)


def services(config: Config, bus: EventBus, **kw: Any) -> SimpleNamespace:
    ns = SimpleNamespace(config=config, bus=bus, ai=None, jobs=StubJobs(), gcode=StubGcode(), printer=None,
                         vision=None, attention=None)
    for k, v in kw.items():
        setattr(ns, k, v)
    return ns


def printing_job(**kw: Any) -> dict:
    job = {"id": "j_test1", "gcode_id": "g_test1", "name": "benchy", "state": "printing", "progress": 0.3,
           "line": 0, "line_count": 1000, "layer": 10, "layer_count": 100, "z": 2.2, "elapsed_s": 900,
           "remaining_s": 2400, "started_at": 0, "finished_at": None, "paused_reason": None}
    job.update(kw)
    return job
