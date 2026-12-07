"""Cameras: one-shot snapshots, a shared live frame feed per camera, and the snapshot store.

Kinds (`config.vision.cameras[].kind`): http (a single-JPEG url), mjpeg (multipart stream), rtsp
and v4l2 (through ffmpeg), frigate (`<url>/api/<camera>/latest.jpg?h=720`), simulator (synthetic
frames of the simulated job). `rotate` turns frames clockwise. `auth_file` holds "user:password"
(HTTP basic auth, or embedded in an rtsp url) or a bare token (sent as a bearer token).
Credentials never reach logs or error messages.

Each camera also carries a `view` hint ("top", "front", "iso" or "") describing where it looks
from; the judge renders its EXPECTED image from that angle and tells the model. It comes from the
camera's `view` key in forge.yaml.
"""
from __future__ import annotations

import asyncio
import contextlib
import io
import logging
import os
import re
import time
import urllib.parse
from pathlib import Path
from typing import Any, AsyncIterator

import httpx
import yaml
from PIL import Image

from ..config import CameraConfig, Config
from .context import current_job, gcode_layers, toolpath_path
from .render import SimulatorScene

log = logging.getLogger(__name__)

FFMPEG = os.environ.get("FORGE_FFMPEG", "ffmpeg")   # read at call time (tests point it elsewhere)
SNAPSHOT_TIMEOUT_S = 12.0
FFMPEG_TIMEOUT_S = 20.0
STREAM_FPS = 3.0              # live feed rate for sources without a native MJPEG stream
STREAM_IDLE_S = 3.0           # keep a live feed open this long after its last viewer leaves
STREAM_STALL_S = 30.0         # a viewer gives up after this long without a frame
BOUNDARY = "forgeframe"
VIEW_HINTS = ("top", "front", "iso")
_MAX_BUFFER = 16 * 1024 * 1024


class CameraError(RuntimeError):
    pass


def redact(text: str) -> str:
    """Strip credentials embedded in urls (scheme://user:pass@host)."""
    return re.sub(r"(//)[^/@\s]+@", r"\1***@", text)


def to_jpeg(data: bytes, rotate: int = 0, quality: int = 88) -> bytes:
    """Decode any image Pillow reads, turn it `rotate` degrees clockwise, encode as JPEG."""
    turn = {90: Image.Transpose.ROTATE_270, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_90}
    try:
        with Image.open(io.BytesIO(data)) as im:
            img = im.convert("RGB")
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise CameraError("not a decodable image") from exc
    step = int(round((int(rotate) % 360) / 90.0)) * 90 % 360
    if step:
        img = img.transpose(turn[step])
    out = io.BytesIO()
    img.save(out, "JPEG", quality=quality)
    return out.getvalue()


class MjpegParser:
    """Splits a multipart/x-mixed-replace byte stream into JPEG frames. Uses each part's
    Content-Length when present, else the JPEG start/end markers."""

    _LENGTH = re.compile(rb"content-length:\s*(\d+)", re.I)

    def __init__(self) -> None:
        self.buf = bytearray()

    def feed(self, data: bytes) -> list[bytes]:
        self.buf += data
        frames: list[bytes] = []
        while True:
            soi = self.buf.find(b"\xff\xd8")
            if soi < 0:
                del self.buf[: max(0, len(self.buf) - 4096)]   # keep a possible header tail
                break
            lengths = list(self._LENGTH.finditer(self.buf, max(0, soi - 1024), soi))
            m = lengths[-1] if lengths else None   # this part's header precedes its JPEG
            if m is not None:
                end = soi + int(m.group(1))
                if len(self.buf) < end:
                    break
            else:
                eoi = self.buf.find(b"\xff\xd9", soi + 2)
                if eoi < 0:
                    break
                end = eoi + 2
            frame = bytes(self.buf[soi:end])
            del self.buf[:end]
            if len(frame) > 64:
                frames.append(frame)
        if len(self.buf) > _MAX_BUFFER:   # garbage or a frame bigger than any camera sends
            self.buf.clear()
        return frames


class SnapshotStore:
    """Stored frames at data/snapshots/<yyyymmdd>/<hhmmss>-<ms>-<camera>.jpg, served at
    /api/snapshots/<yyyymmdd>/<file>."""

    PREFIX = "/api/snapshots/"
    _REL = re.compile(r"\d{8}/[A-Za-z0-9_.-]{1,120}\.jpg")

    def __init__(self, root: Path):
        self.root = root

    def save(self, jpeg: bytes, camera_id: str = "cam") -> str:
        """Write a frame; returns its relative path."""
        now = time.time()
        lt = time.localtime(now)
        day = time.strftime("%Y%m%d", lt)
        stem = f"{time.strftime('%H%M%S', lt)}-{int(now * 1000) % 1000:03d}-{re.sub(r'[^A-Za-z0-9_-]', '_', camera_id)[:40] or 'cam'}"
        folder = self.root / day
        folder.mkdir(parents=True, exist_ok=True)
        name, n = f"{stem}.jpg", 1
        while (folder / name).exists():
            name, n = f"{stem}-{n}.jpg", n + 1
        tmp = folder / f".{name}.tmp"
        tmp.write_bytes(jpeg)
        os.replace(tmp, folder / name)
        return f"{day}/{name}"

    @classmethod
    def url(cls, rel: str | None) -> str | None:
        return cls.PREFIX + rel if rel else None

    def resolve(self, rel: str) -> Path | None:
        """Path of a stored snapshot, or None (also for anything that is not a snapshot path)."""
        if not self._REL.fullmatch(rel or ""):
            return None
        p = self.root / rel
        return p if p.is_file() else None

    def read_url(self, url: str | None) -> bytes | None:
        if not url or not url.startswith(self.PREFIX):
            return None
        p = self.resolve(url[len(self.PREFIX):].split("?", 1)[0])
        try:
            return p.read_bytes() if p else None
        except OSError:
            return None

    def prune(self, keep_days: int = 30) -> int:
        """Delete day folders older than keep_days; returns how many were removed."""
        cutoff = time.strftime("%Y%m%d", time.localtime(time.time() - keep_days * 86400))
        removed = 0
        for d in self.root.glob("[0-9]" * 8):
            if d.is_dir() and d.name < cutoff:
                for f in d.iterdir():
                    with contextlib.suppress(OSError):
                        f.unlink()
                with contextlib.suppress(OSError):
                    d.rmdir()
                    removed += 1
        return removed


class Camera:
    def __init__(self, cfg: CameraConfig, registry: CameraRegistry, view: str = ""):
        self.cfg = cfg
        self.registry = registry
        self.view = view if view in VIEW_HINTS else ""
        self._lock = asyncio.Lock()              # one grab at a time (v4l2 devices are exclusive)
        self._cond: asyncio.Condition | None = None
        self._frame: bytes | None = None
        self._frame_at = 0.0
        self._seq = 0
        self._subs = 0
        self._idle_since = 0.0
        self._producer: asyncio.Task | None = None

    @property
    def id(self) -> str:
        return self.cfg.id

    @property
    def name(self) -> str:
        return self.cfg.name or self.cfg.id

    @property
    def kind(self) -> str:
        return self.cfg.kind

    def info(self) -> dict:
        return {"id": self.id, "name": self.name, "kind": self.kind, "view": self.view}

    # ---- snapshots ----------------------------------------------------------------------------
    async def snapshot(self, max_age: float = 1.0) -> bytes:
        """A current JPEG frame (rotated). Reuses the live feed's latest frame when it is fresh."""
        if self._frame is not None and time.monotonic() - self._frame_at <= max_age:
            return self._frame
        if self._producer is not None and not self._producer.done():
            with contextlib.suppress(CameraError):
                return await self._wait_frame(self._seq, SNAPSHOT_TIMEOUT_S)
        async with self._lock:
            frame = await self._finish(await self._grab())
        await self._publish(frame)
        return frame

    async def _grab(self) -> bytes:
        kind = self.kind
        if kind in ("http", "frigate"):
            return await self._grab_http()
        if kind == "mjpeg":
            gen = self._mjpeg_source()
            try:
                return await asyncio.wait_for(gen.__anext__(), SNAPSHOT_TIMEOUT_S)
            except StopAsyncIteration:
                raise CameraError("stream ended before the first frame") from None
            except asyncio.TimeoutError:
                raise CameraError("no frame within the timeout") from None
            finally:
                await gen.aclose()
        if kind in ("rtsp", "v4l2"):
            return await self._grab_ffmpeg()
        if kind == "simulator":
            return await self._grab_simulator()
        raise CameraError(f"unsupported camera kind {kind!r}")

    async def _finish(self, raw: bytes) -> bytes:
        if raw[:2] == b"\xff\xd8" and not int(self.cfg.rotate) % 360:
            return raw
        return await asyncio.to_thread(to_jpeg, raw, self.cfg.rotate)

    def _credentials(self) -> tuple[str, str] | str | None:
        if not self.cfg.auth_file:
            return None
        secret = self.registry.config.secret(self.cfg.auth_file)
        if not secret:
            return None
        if ":" in secret:
            user, _, password = secret.partition(":")
            return user, password
        return secret

    def _http_auth(self) -> dict[str, Any]:
        cred = self._credentials()
        if isinstance(cred, tuple):
            return {"auth": httpx.BasicAuth(*cred)}
        if isinstance(cred, str):
            return {"headers": {"Authorization": f"Bearer {cred}"}}
        return {}

    def snapshot_url(self) -> str:
        if self.kind == "frigate":
            name = urllib.parse.quote(self.cfg.frigate_camera or self.cfg.id, safe="")
            return f"{self.cfg.url.rstrip('/')}/api/{name}/latest.jpg?h=720"
        return self.cfg.url

    async def _grab_http(self) -> bytes:
        url = self.snapshot_url()
        if not url:
            raise CameraError("no url configured")
        try:
            async with self.registry.client(SNAPSHOT_TIMEOUT_S) as client:
                r = await client.get(url, **self._http_auth())
        except httpx.HTTPError as exc:
            raise CameraError(f"request failed ({type(exc).__name__})") from None
        if r.status_code != 200:
            raise CameraError(f"HTTP {r.status_code}")
        if not r.content:
            raise CameraError("empty response")
        return r.content

    async def _mjpeg_source(self) -> AsyncIterator[bytes]:
        if not self.cfg.url:
            raise CameraError("no url configured")
        parser = MjpegParser()
        try:
            async with self.registry.client(SNAPSHOT_TIMEOUT_S) as client:
                async with client.stream("GET", self.cfg.url, **self._http_auth()) as r:
                    if r.status_code != 200:
                        raise CameraError(f"HTTP {r.status_code}")
                    if r.headers.get("content-type", "").startswith("image/"):
                        yield await r.aread()   # a still-image url configured as mjpeg
                        return
                    async for chunk in r.aiter_bytes():
                        for frame in parser.feed(chunk):
                            yield frame
        except httpx.HTTPError as exc:
            raise CameraError(f"stream failed ({type(exc).__name__})") from None

    def _rtsp_url(self) -> str:
        url = self.cfg.url
        cred = self._credentials()
        if isinstance(cred, tuple):
            p = urllib.parse.urlsplit(url)
            host = p.hostname or ""
            host = f"[{host}]" if ":" in host else host
            q = urllib.parse.quote
            netloc = f"{q(cred[0], safe='')}:{q(cred[1], safe='')}@{host}" + (f":{p.port}" if p.port else "")
            url = urllib.parse.urlunsplit(p._replace(netloc=netloc))
        return url

    def _ffmpeg_input(self) -> list[str]:
        if self.kind == "rtsp":
            if not self.cfg.url:
                raise CameraError("no url configured")
            return ["-rtsp_transport", "tcp", "-i", self._rtsp_url()]
        return ["-f", "v4l2", "-i", self.cfg.url or "/dev/video0"]

    async def _grab_ffmpeg(self) -> bytes:
        args = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", *self._ffmpeg_input()]
        if self.kind == "v4l2":
            args += ["-vf", r"select=gte(n\,5)"]   # skip the first frames: exposure still settling
        args += ["-an", "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1"]
        try:
            proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.DEVNULL,
                                                        stdout=asyncio.subprocess.PIPE,
                                                        stderr=asyncio.subprocess.PIPE)
        except OSError as exc:
            raise CameraError(f"cannot run ffmpeg ({type(exc).__name__})") from None
        try:
            out, err = await asyncio.wait_for(proc.communicate(), FFMPEG_TIMEOUT_S)
        except asyncio.TimeoutError:
            raise CameraError("ffmpeg timed out") from None
        finally:
            if proc.returncode is None:
                proc.kill()
                with contextlib.suppress(Exception):
                    await proc.wait()
        if proc.returncode != 0 or out[:2] != b"\xff\xd8":
            last = (err.decode(errors="replace").strip().splitlines() or ["no frame"])[-1]
            raise CameraError(f"ffmpeg failed: {redact(last)[:200]}")
        return out

    async def _grab_simulator(self) -> bytes:
        reg = self.registry
        job = await current_job(reg.services)
        toolpath, layers = None, None
        if job and job.get("gcode_id"):
            toolpath = toolpath_path(reg.config, job["gcode_id"])
            layers = await gcode_layers(reg.services, reg.config, job["gcode_id"])
        return await asyncio.to_thread(reg.scene.render, job, layers, toolpath, reg.failure_level(), time.time())

    # ---- live feed ----------------------------------------------------------------------------
    def _condition(self) -> asyncio.Condition:
        if self._cond is None:
            self._cond = asyncio.Condition()
        return self._cond

    async def _publish(self, frame: bytes) -> None:
        cond = self._condition()
        async with cond:
            self._frame, self._frame_at = frame, time.monotonic()
            self._seq += 1
            cond.notify_all()

    async def _wait_frame(self, after: int, timeout: float) -> bytes:
        cond = self._condition()
        async with cond:
            try:
                await asyncio.wait_for(cond.wait_for(lambda: self._seq > after), timeout)
            except asyncio.TimeoutError:
                raise CameraError("no frame from the live feed") from None
            return self._frame  # type: ignore[return-value]

    async def frames(self) -> AsyncIterator[bytes]:
        """Live JPEG frames, shared by every viewer of this camera."""
        self._subs += 1
        if self._producer is None or self._producer.done():
            self._producer = asyncio.create_task(self._produce(), name=f"camera-{self.id}")
        seq = 0
        try:
            while True:
                frame = await self._wait_frame(seq, STREAM_STALL_S)
                seq = self._seq
                yield frame
        finally:
            self._subs -= 1
            self._idle_since = time.monotonic()

    async def mjpeg(self, max_frames: int | None = None) -> AsyncIterator[bytes]:
        """multipart/x-mixed-replace body parts (boundary BOUNDARY)."""
        sent = 0
        async with contextlib.aclosing(self.frames()) as frames:
            async for frame in frames:
                yield (b"--" + BOUNDARY.encode() + b"\r\nContent-Type: image/jpeg\r\nContent-Length: "
                       + str(len(frame)).encode() + b"\r\n\r\n" + frame + b"\r\n")
                sent += 1
                if max_frames and sent >= max_frames:
                    return

    def _idle(self) -> bool:
        return self._subs == 0 and time.monotonic() - self._idle_since >= STREAM_IDLE_S

    def _live_source(self) -> AsyncIterator[bytes]:
        if self.kind == "mjpeg":
            return self._mjpeg_source()     # native stream: frames pass through as they are
        if self.kind in ("rtsp", "v4l2"):
            return self._ffmpeg_source()
        return self._polled_source()

    async def _produce(self) -> None:
        backoff = 1.0
        while not self._idle():
            try:
                async with contextlib.aclosing(self._live_source()) as source:
                    async for raw in source:
                        await self._publish(await self._finish(raw))
                        backoff = 1.0
                        if self._idle():
                            return
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("camera %s live feed: %s", self.id, redact(str(exc)))
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 30.0)

    async def _polled_source(self) -> AsyncIterator[bytes]:
        period = 1.0 / STREAM_FPS
        while True:
            started = time.monotonic()
            async with self._lock:
                raw = await self._grab()
            yield raw
            await asyncio.sleep(max(0.0, period - (time.monotonic() - started)))

    async def _ffmpeg_source(self) -> AsyncIterator[bytes]:
        args = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", *self._ffmpeg_input(), "-an",
                "-vf", f"fps={STREAM_FPS:g}", "-c:v", "mjpeg", "-q:v", "5", "-f", "mpjpeg", "pipe:1"]
        async with self._lock:
            try:
                proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.DEVNULL,
                                                            stdout=asyncio.subprocess.PIPE,
                                                            stderr=asyncio.subprocess.DEVNULL)
            except OSError as exc:
                raise CameraError(f"cannot run ffmpeg ({type(exc).__name__})") from None
            parser = MjpegParser()
            try:
                while True:
                    try:
                        chunk = await asyncio.wait_for(proc.stdout.read(65536), FFMPEG_TIMEOUT_S)
                    except asyncio.TimeoutError:
                        raise CameraError("ffmpeg stream stalled") from None
                    if not chunk:
                        raise CameraError("ffmpeg stream ended")
                    for frame in parser.feed(chunk):
                        yield frame
            finally:
                if proc.returncode is None:
                    proc.kill()
                    with contextlib.suppress(Exception):
                        await proc.wait()

    async def close(self) -> None:
        task, self._producer = self._producer, None
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(BaseException):
                await task


def _yaml_view_hints(config: Config) -> dict[str, str]:
    """`view` per camera id straight from forge.yaml, for CameraConfig models without the field."""
    if not config.path:
        return {}
    try:
        raw = yaml.safe_load(Path(config.path).read_text()) or {}
        cams = (raw.get("vision") or {}).get("cameras") or []
    except (OSError, yaml.YAMLError, AttributeError):
        return {}
    return {str(c["id"]): c["view"] for c in cams
            if isinstance(c, dict) and c.get("id") and c.get("view") in VIEW_HINTS}


class CameraRegistry:
    """The configured cameras. With no cameras and the simulator printer backend, a simulated
    camera "sim" stands in so the HUD and the watchdog can be demoed end to end."""

    def __init__(self, config: Config, services: Any = None, *, transport: httpx.AsyncBaseTransport | None = None):
        self.config = config
        self.services = services
        self.transport = transport
        cams = list(config.vision.cameras)
        if not cams and config.printer.backend == "simulator":
            cams = [CameraConfig(id="sim", name="Simulated camera", kind="simulator")]
        hints = _yaml_view_hints(config)
        self._cams: dict[str, Camera] = {}
        for c in cams:
            if c.id in self._cams:
                log.warning("duplicate camera id %r ignored", c.id)
                continue
            view = getattr(c, "view", "") or hints.get(c.id, "") or ("top" if c.kind == "simulator" else "")
            self._cams[c.id] = Camera(c, self, view)
        self._failure_since: float | None = None
        self._scene: SimulatorScene | None = None

    def client(self, timeout: float | httpx.Timeout) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=self.transport, timeout=timeout, follow_redirects=True)

    def list(self) -> list[dict]:
        return [c.info() for c in self._cams.values()]

    def get(self, camera_id: str | None) -> Camera | None:
        return self._cams.get(camera_id or "")

    def default(self, preferred: str | None = None) -> Camera | None:
        return self.get(preferred) or next(iter(self._cams.values()), None)

    @property
    def scene(self) -> SimulatorScene:
        if self._scene is None:
            bed = self.config.printer.bed
            self._scene = SimulatorScene(bed=(bed.x, bed.y, bed.z))
        return self._scene

    @property
    def simulate_failure(self) -> bool:
        return self._failure_since is not None

    @simulate_failure.setter
    def simulate_failure(self, on: bool) -> None:
        if on and self._failure_since is None:
            self._failure_since = time.time()
        elif not on:
            self._failure_since = None

    def failure_level(self) -> float:
        """Simulated spaghetti amount: appears at once, grows over three minutes."""
        if self._failure_since is None:
            return 0.0
        return min(1.0, 0.35 + (time.time() - self._failure_since) / 180.0)

    async def close(self) -> None:
        for cam in self._cams.values():
            await cam.close()
