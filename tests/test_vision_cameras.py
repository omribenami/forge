"""Camera sources, the live feed, the simulator camera and the snapshot store."""
from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import os
import secrets
import shutil
import stat
import time

import httpx
import numpy as np
import pytest
import yaml
from PIL import Image

from forge.config import CameraConfig
from forge.events import EventBus
from forge.vision import cameras
from forge.vision.cameras import CameraError, CameraRegistry, MjpegParser, SnapshotStore
from forge.vision.render import box_toolpath

try:
    from test_vision_stubs import StubGcode, StubJobs, jpeg, make_config, printing_job, services
except ImportError:  # tests/ collected as a package
    from tests.test_vision_stubs import StubGcode, StubJobs, jpeg, make_config, printing_job, services

HAS_FFMPEG = shutil.which("ffmpeg") is not None


def size_of(data: bytes) -> tuple[int, int]:
    with Image.open(io.BytesIO(data)) as im:
        assert im.format == "JPEG"
        return im.size


def registry(tmp_path, cams, transport=None, svc=None, **kw):
    cfg = make_config(tmp_path, cameras=cams, **kw)
    return CameraRegistry(cfg, svc or services(cfg, EventBus()), transport=transport)


async def test_http_snapshot_basic_auth_and_rotation(tmp_path):
    user, password = "u" + secrets.token_hex(3), secrets.token_hex(8)   # generated: no literals
    (tmp_path / "cam.auth").write_text(f"{user}:{password}\n")
    seen = {}

    def handler(request):
        seen["auth"] = request.headers.get("authorization")
        return httpx.Response(200, content=jpeg(2, (320, 240)))

    reg = registry(tmp_path, [CameraConfig(id="c", kind="http", url="http://cam.test/s.jpg", rotate=90,
                                           auth_file=str(tmp_path / "cam.auth"))], httpx.MockTransport(handler))
    frame = await reg.get("c").snapshot()
    assert size_of(frame) == (240, 320)   # turned a quarter
    assert seen["auth"] == "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()


async def test_bare_token_is_sent_as_bearer(tmp_path):
    token = secrets.token_urlsafe(12)
    (tmp_path / "tok").write_text(token)
    seen = {}

    def handler(request):
        seen["auth"] = request.headers.get("authorization")
        return httpx.Response(200, content=jpeg())

    reg = registry(tmp_path, [CameraConfig(id="c", kind="http", url="http://cam.test/x", auth_file=str(tmp_path / "tok"))],
                   httpx.MockTransport(handler))
    await reg.get("c").snapshot()
    assert seen["auth"] == f"Bearer {token}"


async def test_frigate_latest_jpg_url(tmp_path):
    seen = {}

    def handler(request):
        seen["url"] = request.url
        return httpx.Response(200, content=jpeg())

    reg = registry(tmp_path, [CameraConfig(id="bed", kind="frigate", url="http://frigate.test:5000/",
                                           frigate_camera="printer cam")], httpx.MockTransport(handler))
    await reg.get("bed").snapshot()
    assert seen["url"].raw_path == b"/api/printer%20cam/latest.jpg?h=720"


async def test_png_is_converted_to_jpeg(tmp_path):
    png = io.BytesIO()
    Image.new("RGB", (64, 48), (10, 200, 10)).save(png, "PNG")
    reg = registry(tmp_path, [CameraConfig(id="c", kind="http", url="http://cam.test/p.png")],
                   httpx.MockTransport(lambda r: httpx.Response(200, content=png.getvalue())))
    assert size_of(await reg.get("c").snapshot()) == (64, 48)


async def test_http_errors_become_camera_errors(tmp_path):
    reg = registry(tmp_path, [CameraConfig(id="c", kind="http", url="http://cam.test/x")],
                   httpx.MockTransport(lambda r: httpx.Response(503)))
    with pytest.raises(CameraError, match="HTTP 503"):
        await reg.get("c").snapshot()

    def boom(request):
        raise httpx.ConnectError("refused", request=request)

    reg = registry(tmp_path, [CameraConfig(id="c", kind="http", url="http://cam.test/x")], httpx.MockTransport(boom))
    with pytest.raises(CameraError) as err:
        await reg.get("c").snapshot()
    assert "cam.test" not in str(err.value)


def multipart(frames: list[bytes], with_length: bool = True) -> bytes:
    out = b""
    for i, f in enumerate(frames):
        head = b"--frame\r\nContent-Type: image/jpeg\r\n"
        if with_length and i % 2 == 0:
            head += b"Content-Length: " + str(len(f)).encode() + b"\r\n"
        out += head + b"\r\n" + f + b"\r\n"
    return out


def test_mjpeg_parser_handles_lengths_markers_and_chunking():
    frames = [jpeg(i) for i in range(4)]
    data = b"preamble\r\n" + multipart(frames)
    parser = MjpegParser()
    got = []
    for i in range(0, len(data), 997):
        got += parser.feed(data[i:i + 997])
    assert got == frames


async def test_mjpeg_snapshot_and_shared_live_feed(tmp_path):
    frames = [jpeg(i) for i in range(6)]
    connections = []

    async def stream():
        for f in frames:
            yield multipart([f])
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.5)

    def handler(request):
        connections.append(request.url)
        return httpx.Response(200, headers={"content-type": "multipart/x-mixed-replace; boundary=frame"},
                              content=stream())

    reg = registry(tmp_path, [CameraConfig(id="m", kind="mjpeg", url="http://cam.test/stream")],
                   httpx.MockTransport(handler))
    cam = reg.get("m")
    assert await cam.snapshot() == frames[0]

    async def take(n):
        out = []
        async with contextlib.aclosing(cam.frames()) as feed:
            async for f in feed:
                out.append(f)
                if len(out) == n:
                    return out

    a, b = await asyncio.wait_for(asyncio.gather(take(3), take(3)), 5)
    assert set(a) <= set(frames) and set(b) <= set(frames)   # passed through unchanged
    assert len(connections) == 2   # the snapshot + one shared upstream for both viewers
    await reg.close()


def fake_ffmpeg(tmp_path, frame: bytes | None, stderr: str = "", code: int = 0):
    """A stand-in ffmpeg that records its arguments and prints a frame."""
    (tmp_path / "frame.jpg").write_bytes(frame or b"")
    script = tmp_path / "ffmpeg"
    script.write_text("#!/bin/sh\n"
                      f'printf "%s\\n" "$@" > "{tmp_path}/args.txt"\n'
                      f'cat "{tmp_path}/frame.jpg"\n'
                      + (f'echo "{stderr}" >&2\n' if stderr else "")
                      + f"exit {code}\n")
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    return script


async def test_rtsp_snapshot_runs_ffmpeg_over_tcp_with_credentials(tmp_path, monkeypatch):
    user, password = "u" + secrets.token_hex(3), secrets.token_hex(8)
    (tmp_path / "auth").write_text(f"{user}:{password}")
    monkeypatch.setattr(cameras, "FFMPEG", str(fake_ffmpeg(tmp_path, jpeg(3))))
    reg = registry(tmp_path, [CameraConfig(id="r", kind="rtsp", url="rtsp://cam.test:554/live",
                                           auth_file=str(tmp_path / "auth"))])
    frame = await reg.get("r").snapshot()
    assert frame == jpeg(3)
    args = (tmp_path / "args.txt").read_text().split("\n")
    assert args[args.index("-rtsp_transport") + 1] == "tcp"
    assert f"rtsp://{user}:{password}@cam.test:554/live" in args
    assert args[args.index("-frames:v") + 1] == "1"


async def test_ffmpeg_failure_is_redacted(tmp_path, monkeypatch):
    password = secrets.token_hex(8)
    (tmp_path / "auth").write_text(f"viewer:{password}")
    monkeypatch.setattr(cameras, "FFMPEG", str(fake_ffmpeg(
        tmp_path, None, stderr=f"rtsp://viewer:{password}@cam.test/live: Connection refused", code=1)))
    reg = registry(tmp_path, [CameraConfig(id="r", kind="rtsp", url="rtsp://cam.test/live",
                                           auth_file=str(tmp_path / "auth"))])
    with pytest.raises(CameraError) as err:
        await reg.get("r").snapshot()
    assert "Connection refused" in str(err.value) and password not in str(err.value)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
async def test_v4l2_snapshot_and_live_stream_with_real_ffmpeg(tmp_path, monkeypatch):
    test_source = ["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10"]
    monkeypatch.setattr(cameras.Camera, "_ffmpeg_input", lambda self: test_source)
    reg = registry(tmp_path, [CameraConfig(id="v", kind="v4l2", url="/dev/video0", rotate=180)])
    cam = reg.get("v")
    assert size_of(await cam.snapshot()) == (160, 120)
    body = b""
    async with contextlib.aclosing(cam.mjpeg(max_frames=3)) as parts:
        async for part in parts:
            body += part
    got = MjpegParser().feed(body)
    assert len(got) == 3 and all(size_of(f) == (160, 120) for f in got)
    assert body.startswith(b"--" + cameras.BOUNDARY.encode())
    await reg.close()


async def test_simulator_camera_draws_the_job_and_spaghetti(tmp_path):
    cfg = make_config(tmp_path, cameras=[], backend="simulator")
    segs, layers = box_toolpath((117.5, 117.5), (40.0, 30.0, 20.0), 0.25)
    (cfg.data / "gcode").mkdir(parents=True)
    segs.astype("<f4").tofile(cfg.data / "gcode" / "g_test1.toolpath.bin")
    job = printing_job(layer=40, line=layers[40]["line_start"] + 50)
    svc = services(cfg, EventBus(), jobs=StubJobs(job), gcode=StubGcode(layers))
    reg = CameraRegistry(cfg, svc)
    assert [c["id"] for c in reg.list()] == ["sim"]
    cam = reg.get("sim")
    assert cam.view == "top"
    good = Image.open(io.BytesIO(await cam.snapshot(max_age=0)))
    reg.simulate_failure = True
    bad = Image.open(io.BytesIO(await cam.snapshot(max_age=0)))
    assert good.size == bad.size == (800, 600)

    def blue(img):  # filament-coloured pixels
        a = np.asarray(img.convert("RGB")).astype(int)
        return int(((a[..., 2] > 120) & (a[..., 2] > a[..., 0] + 60)).sum())

    assert blue(good) > 500                 # the printed part is visible
    assert blue(bad) > blue(good) * 1.3     # plus strands of spaghetti
    svc.jobs.job = None
    reg.simulate_failure = False
    assert size_of(await cam.snapshot(max_age=0)) == (800, 600)   # idle: empty plate


def test_snapshot_store_paths_and_pruning(tmp_path):
    store = SnapshotStore(tmp_path / "snaps")
    rel = store.save(jpeg(), "bed/cam")
    day, name = rel.split("/")
    assert len(day) == 8 and name.endswith("-bed_cam.jpg")
    assert store.resolve(rel).read_bytes() == jpeg()
    assert store.read_url(SnapshotStore.url(rel)) == jpeg()
    for bad in ("../secret.jpg", f"{day}/../../x.jpg", "/etc/passwd", f"{day}/x.png"):
        assert store.resolve(bad) is None
    old = tmp_path / "snaps" / "20000101"
    old.mkdir()
    (old / "a.jpg").write_bytes(b"x")
    assert store.prune(keep_days=30) == 1
    assert not old.exists() and store.resolve(rel) is not None


def test_view_hint_comes_from_forge_yaml(tmp_path):
    cfg_path = tmp_path / "forge.yaml"
    cfg_path.write_text(yaml.safe_dump({"vision": {"cameras": [
        {"id": "nanit", "kind": "frigate", "url": "http://frigate.test:5000", "frigate_camera": "nanit", "view": "top"},
        {"id": "side", "kind": "http", "url": "http://cam.test/x", "view": "sideways"}]}}))
    from forge.config import load
    cfg = load(cfg_path)
    reg = CameraRegistry(cfg)
    assert reg.get("nanit").view == "top"
    assert reg.get("side").view == ""           # unknown hints are ignored
    assert reg.default().id == "nanit"


async def test_snapshot_reuses_a_fresh_frame(tmp_path):
    calls = []

    def handler(request):
        calls.append(time.monotonic())
        return httpx.Response(200, content=jpeg(len(calls)))

    reg = registry(tmp_path, [CameraConfig(id="c", kind="http", url="http://cam.test/x")], httpx.MockTransport(handler))
    cam = reg.get("c")
    first = await cam.snapshot()
    assert await cam.snapshot(max_age=5) == first and len(calls) == 1
    assert await cam.snapshot(max_age=0) != first and len(calls) == 2


def test_ffmpeg_binary_can_be_overridden():
    assert cameras.FFMPEG == os.environ.get("FORGE_FFMPEG", "ffmpeg")
