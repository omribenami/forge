"""Vision HTTP API through a small FastAPI app with stub services."""
from __future__ import annotations

import json

import httpx
import pytest
from fastapi import FastAPI

from forge.api.vision import get_services, router
from forge.events import EventBus
from forge.vision.attention import AttentionBoard
from forge.vision.cameras import BOUNDARY, CameraRegistry, MjpegParser
from forge.vision.notify import Notifier
from forge.vision.watchdog import Watchdog

try:
    from test_vision_stubs import StubAI, StubJobs, camera_transport, failure, jpeg, make_config, printing_job, services
except ImportError:  # tests/ collected as a package
    from tests.test_vision_stubs import (StubAI, StubJobs, camera_transport, failure, jpeg, make_config, printing_job,
                                         services)


@pytest.fixture
async def api(tmp_path):
    cfg = make_config(tmp_path)
    bus = EventBus()
    svc = services(cfg, bus, ai=StubAI(failure(0.95)), jobs=StubJobs(printing_job()))
    svc.vision = Watchdog(cfg, bus, svc, cameras=CameraRegistry(cfg, svc, transport=camera_transport(default=jpeg(3))))
    svc.attention = AttentionBoard(cfg, bus, svc, notifier=Notifier(cfg))
    app = FastAPI()
    app.include_router(router, prefix="/api")
    app.dependency_overrides[get_services] = lambda: svc
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://forge.test") as client:
        client.svc = svc
        yield client
    await svc.attention.drain()
    await svc.vision.cameras.close()


async def test_cameras_snapshot_and_stream(api):
    r = await api.get("/api/vision/cameras")
    assert r.json() == [{"id": "cam", "name": "Bed cam", "kind": "http", "view": ""}]
    r = await api.get("/api/vision/cameras/cam/snapshot.jpg")
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg" and r.content == jpeg(3)
    assert (await api.get("/api/vision/cameras/nope/snapshot.jpg")).status_code == 404
    r = await api.get("/api/vision/cameras/cam/stream", params={"frames": 2})
    assert r.headers["content-type"] == f"multipart/x-mixed-replace; boundary={BOUNDARY}"
    assert MjpegParser().feed(r.content) == [jpeg(3), jpeg(3)]


async def test_status_and_settings(api):
    status = (await api.get("/api/vision/status")).json()
    assert {"enabled", "camera_id", "interval_s", "pause_threshold", "warn_threshold", "last"} <= status.keys()
    r = await api.put("/api/vision/settings", json={"interval_s": 45, "warn_threshold": 0.4})
    assert r.status_code == 200 and r.json()["interval_s"] == 45 and r.json()["warn_threshold"] == 0.4
    r = await api.put("/api/vision/settings", json={"pause_threshold": 0.2})
    assert r.status_code == 400 and "warn_threshold" in r.json()["detail"]
    assert (await api.put("/api/vision/settings", json={"camera_id": "ghost"})).status_code == 400


async def test_check_pause_attention_and_answer(api):
    first = (await api.post("/api/vision/check")).json()
    assert first["verdict"] == "failure" and first["action_taken"] == "none"
    check = (await api.post("/api/vision/check")).json()   # the second look confirms it
    assert check["verdict"] == "failure" and check["action_taken"] == "asked"
    assert {"id", "at", "job_id", "camera_id", "snapshot_url", "confidence", "issues", "summary"} <= check.keys()
    history = (await api.get("/api/vision/checks", params={"job_id": "j_test1"})).json()
    assert [c["id"] for c in history] == [first["id"], check["id"]]
    snap = await api.get(check["snapshot_url"])
    assert snap.status_code == 200 and snap.content == jpeg(3)
    [att] = (await api.get("/api/attention", params={"status": "open"})).json()
    assert (await api.get(f"/api/attention/{att['id']}")).json() == att
    r = await api.post(f"/api/attention/{att['id']}/answer", params={"key": "forged"}, json={"action": "pause"})
    assert r.status_code == 403
    r = await api.post(f"/api/attention/{att['id']}/answer", json={"action": "launch"})
    assert r.status_code == 400
    r = await api.post(f"/api/attention/{att['id']}/answer", json={"action": "pause", "by": "test"})
    assert r.status_code == 200 and r.json()["status"] == "answered"
    assert api.svc.jobs.names() == ["pause"]
    assert (await api.post(f"/api/attention/{att['id']}/answer", json={"action": "pause"})).status_code == 409
    assert (await api.post("/api/attention/a_nothing/answer", json={"action": "resume"})).status_code == 404


async def test_answer_with_the_notification_key(api):
    att = api.svc.attention.open(kind="filament", title="t", message="m", job_id="j_test1", snapshot=jpeg())
    key = json.loads((api.svc.config.data / "state" / "attention.json").read_text())["items"][-1]["key"]
    r = await api.post(f"/api/attention/{att['id']}/answer", params={"key": key}, json={"action": "cancel", "by": "ntfy"})
    assert r.status_code == 200 and api.svc.jobs.calls[-1] == ("cancel", "attention: cancelled by ntfy")


async def test_snapshot_paths_are_confined(api):
    for path in ("/api/snapshots/../state/attention.json", "/api/snapshots/20261207/..%2F..%2Fx.jpg",
                 "/api/snapshots/missing.jpg"):
        assert (await api.get(path)).status_code == 404


async def test_timelapse_download(api):
    assert (await api.get("/api/timelapse/j_test1.mp4")).status_code == 404
    path = api.svc.vision.timelapse.video_path("j_test1")
    path.parent.mkdir(parents=True)
    path.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)
    r = await api.get("/api/timelapse/j_test1.mp4")
    assert r.status_code == 200 and r.headers["content-type"] == "video/mp4" and r.content.startswith(b"\x00\x00\x00\x18ftyp")
    assert (await api.get("/api/timelapse/..%2Fsecret.mp4")).status_code == 404
