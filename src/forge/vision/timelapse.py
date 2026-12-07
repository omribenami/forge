"""Timelapse: one frame per layer change while printing (data/timelapse/<job_id>/<n>.jpg),
assembled by ffmpeg into data/timelapse/<job_id>.mp4 when the job ends; the frames are then
removed."""
from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import shutil
from pathlib import Path

from PIL import Image

from . import cameras
from .context import safe_id

log = logging.getLogger(__name__)

VIDEO_SECONDS = 12.0          # target length; the frame rate adapts (5..30 fps)
ENCODE_TIMEOUT_S = 900.0


class Timelapse:
    def __init__(self, data_dir: Path):
        self.root = data_dir / "timelapse"
        self._next: dict[str, int] = {}

    def frames_dir(self, job_id: str) -> Path | None:
        jid = safe_id(job_id)
        return self.root / jid if jid else None

    def video_path(self, job_id: str) -> Path | None:
        jid = safe_id(job_id)
        return self.root / f"{jid}.mp4" if jid else None

    def frame_count(self, job_id: str) -> int:
        d = self.frames_dir(job_id)
        return len(list(d.glob("*.jpg"))) if d and d.is_dir() else 0

    def add(self, job_id: str, jpeg: bytes) -> Path | None:
        """Store the next frame (numbered without gaps, as ffmpeg's image sequence needs)."""
        d = self.frames_dir(job_id)
        if d is None:
            return None
        d.mkdir(parents=True, exist_ok=True)
        n = self._next.get(job_id)
        if n is None:
            n = self.frame_count(job_id)
        path = d / f"{n:05d}.jpg"
        tmp = d / f".{n:05d}.tmp"
        tmp.write_bytes(jpeg)
        os.replace(tmp, path)
        self._next[job_id] = n + 1
        return path

    async def assemble(self, job_id: str, *, keep_frames: bool = False) -> Path | None:
        """Encode the frames into an mp4 (H.264, falling back to MPEG-4 part 2)."""
        d, out = self.frames_dir(job_id), self.video_path(job_id)
        self._next.pop(job_id, None)
        if d is None or out is None:
            return None
        count = self.frame_count(job_id)
        if count < 2:
            return None
        try:
            with Image.open(d / "00000.jpg") as im:
                w, h = im.size
        except OSError:
            log.warning("timelapse %s: first frame unreadable", job_id)
            return None
        fps = min(30.0, max(5.0, count / VIDEO_SECONDS))
        tmp = out.with_name(f".{out.stem}.partial.mp4")
        codecs = (["-c:v", "libx264", "-preset", "veryfast", "-crf", "23"], ["-c:v", "mpeg4", "-q:v", "4"])
        for codec in codecs:
            args = [cameras.FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                    "-framerate", f"{fps:g}", "-i", str(d / "%05d.jpg"),
                    "-vf", f"scale={w - w % 2}:{h - h % 2},format=yuv420p", *codec,
                    "-movflags", "+faststart", "-f", "mp4", str(tmp)]
            if await self._run(args) and tmp.is_file() and tmp.stat().st_size > 0:
                os.replace(tmp, out)
                if not keep_frames:
                    shutil.rmtree(d, ignore_errors=True)
                log.info("timelapse %s: %d frames -> %s", job_id, count, out.name)
                return out
        with contextlib.suppress(OSError):
            tmp.unlink()
        return None

    @staticmethod
    async def _run(args: list[str]) -> bool:
        try:
            proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.DEVNULL,
                                                        stdout=asyncio.subprocess.DEVNULL,
                                                        stderr=asyncio.subprocess.PIPE)
        except OSError as exc:
            log.warning("timelapse: cannot run ffmpeg (%s)", type(exc).__name__)
            return False
        try:
            _, err = await asyncio.wait_for(proc.communicate(), ENCODE_TIMEOUT_S)
        except asyncio.TimeoutError:
            log.warning("timelapse: ffmpeg timed out")
            return False
        finally:
            if proc.returncode is None:
                proc.kill()
                with contextlib.suppress(Exception):
                    await proc.wait()
        if proc.returncode != 0:
            log.info("timelapse: ffmpeg: %s", (err.decode(errors="replace").strip().splitlines() or ["failed"])[-1][:200])
        return proc.returncode == 0
