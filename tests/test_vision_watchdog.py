"""Watchdog policy: pause on a confident failure, two strikes on a probable one, ignore suppresses
an issue kind, never cancel; scheduling, settings, history, timelapse and the finished photo."""
from __future__ import annotations

import asyncio
import shutil
import time
from types import SimpleNamespace

import pytest

from forge.events import EventBus
from forge.vision.attention import AttentionBoard
from forge.vision.cameras import CameraRegistry
from forge.vision.notify import Notifier
from forge.vision.watchdog import Watchdog

try:
    from test_vision_stubs import (Recorder, StubAI, StubJobs, camera_transport, failure, make_config,
                                   printing_job, services)
except ImportError:  # tests/ collected as a package
    from tests.test_vision_stubs import (Recorder, StubAI, StubJobs, camera_transport, failure, make_config,
                                         printing_job, services)

OK = {"verdict": "ok", "confidence": 0.9, "issues": [], "summary": "Looks normal.", "image_quality": "good"}
WARN = {"verdict": "warning", "confidence": 0.7, "issues": [{"kind": "stringing", "text": "strings"}],
        "summary": "Some stringing between the towers.", "image_quality": "good"}


def build(tmp_path, *replies, job=None, **vision):
    cfg = make_config(tmp_path, **vision)
    bus = EventBus()
    rec = Recorder(bus)
    ai = StubAI(*replies)
    svc = services(cfg, bus, ai=ai, jobs=StubJobs(printing_job() if job is None else job))
    wd = Watchdog(cfg, bus, svc, cameras=CameraRegistry(cfg, svc, transport=camera_transport()))
    board = AttentionBoard(cfg, bus, svc, notifier=Notifier(cfg))
    svc.vision, svc.attention = wd, board
    return SimpleNamespace(cfg=cfg, bus=bus, rec=rec, ai=ai, svc=svc, wd=wd, board=board, jobs=svc.jobs)


async def wait_for(predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition not reached"
        await asyncio.sleep(0.02)


async def test_confident_failure_pauses_and_asks(tmp_path):
    r = build(tmp_path, failure(0.95))
    check = await r.wd.check_now()
    assert (check["verdict"], check["action_taken"]) == ("failure", "paused")
    assert r.jobs.names() == ["pause"] and r.jobs.calls[0][1].startswith("vision: ")
    [att] = r.board.list("open")
    assert att["kind"] == "print_failure" and att["job_id"] == "j_test1"
    assert [o["action"] for o in att["options"]] == ["resume", "cancel", "ignore", "retry_check"]
    assert att["title"] == "Print paused: spaghetti"
    assert att["snapshot_url"] == check["snapshot_url"] and r.wd.snapshots.read_url(att["snapshot_url"])
    types = r.rec.types()
    assert types.index("attention.new") < types.index("vision.check")
    assert r.rec.of("vision.check")[0]["action_taken"] == "paused"
    assert any(n["level"] == "error" for n in r.rec.of("notice"))
    await r.board.drain()


async def test_probable_failure_needs_two_in_a_row(tmp_path):
    r = build(tmp_path, failure(0.6), failure(0.65))
    first = await r.wd.check_now()
    assert first["action_taken"] == "none" and r.jobs.names() == []
    assert 15 < r.wd._next_due - time.monotonic() <= 20          # re-check after interval / 3
    assert "checking again" in r.rec.of("notice")[-1]["text"]
    second = await r.wd.check_now()
    assert second["action_taken"] == "paused" and r.jobs.names() == ["pause"]
    await r.board.drain()


async def test_one_misread_frame_does_not_pause(tmp_path):
    # 2026-12-08: a night IR frame with the toolhead over the part read as "plate empty" at 0.8
    r = build(tmp_path, OK, failure(0.8, "detached"), OK)
    for _ in range(3):
        assert (await r.wd.check_now())["action_taken"] == "none"
    assert r.jobs.names() == [] and r.board.list() == []


async def test_an_ok_check_resets_the_strikes(tmp_path):
    r = build(tmp_path, failure(0.6), OK, failure(0.6), {"verdict": "unknown", "confidence": 0, "issues": []},
              failure(0.6))
    for _ in range(4):
        await r.wd.check_now()
    assert r.jobs.names() == []
    assert (await r.wd.check_now())["action_taken"] == "paused"   # unknown neither clears nor adds a strike
    await r.board.drain()


async def test_low_confidence_failure_and_warning_only_notify(tmp_path):
    r = build(tmp_path, failure(0.3), WARN, WARN)
    for _ in range(3):
        assert (await r.wd.check_now())["action_taken"] == "none"
    assert r.jobs.names() == [] and r.board.list() == []
    notices = [n["text"] for n in r.rec.of("notice")]
    assert sum("stringing" in t.lower() for t in notices) == 1    # repeated warnings are not re-announced


async def test_ignore_resumes_and_suppresses_that_kind_for_ten_minutes(tmp_path):
    r = build(tmp_path, failure(0.95), failure(0.95), failure(0.95, "detached"))
    await r.wd.check_now()
    [att] = r.board.list("open")
    answered = await r.board.answer(att["id"], "ignore", by="phone")
    assert answered["status"] == "answered" and answered["answer"]["action"] == "ignore"
    assert r.jobs.names() == ["pause", "resume"]
    assert 590 < r.wd.status()["suppressed"]["spaghetti"] - time.time() <= 601   # whole seconds in status
    again = await r.wd.check_now()
    assert again["action_taken"] == "none" and "ignored" in again["summary"]
    assert r.jobs.names() == ["pause", "resume"]
    other = await r.wd.check_now()   # a different problem is not covered by the ignore
    assert other["action_taken"] == "paused" and r.jobs.names() == ["pause", "resume", "pause"]
    await r.board.drain()


async def test_suppression_expires(tmp_path):
    r = build(tmp_path, failure(0.95))
    r.wd.suppress(["spaghetti"], seconds=-1)
    assert (await r.wd.check_now())["action_taken"] == "paused"
    await r.board.drain()


async def test_the_watchdog_never_cancels(tmp_path):
    replies = [failure(1.0), failure(1.0, "detached"), failure(1.0, "blob"), failure(0.99, "bed_empty")]
    r = build(tmp_path, *replies)
    for _ in replies:
        await r.wd.check_now()
        for att in r.board.list("open"):
            await r.board.answer(att["id"], "resume")
    assert "cancel" not in r.jobs.names() and r.jobs.names().count("pause") == len(replies)
    await r.board.drain()


async def test_failed_pause_still_asks(tmp_path):
    r = build(tmp_path, failure(0.95))

    async def refuse(reason=""):
        raise RuntimeError("printer busy")

    r.jobs.pause = refuse
    check = await r.wd.check_now()
    assert check["action_taken"] == "asked"
    [att] = r.board.list("open")
    assert "still running" in att["message"] and att["title"].startswith("Print problem")
    await r.board.drain()


async def test_no_action_unless_the_job_is_printing(tmp_path):
    r = build(tmp_path, failure(0.95), job=printing_job(state="paused"))
    check = await r.wd.check_now()
    assert check["verdict"] == "failure" and check["action_taken"] == "none" and r.jobs.names() == []
    r.jobs.job = None
    idle = await r.wd.check_now()
    assert idle["job_id"] is None and "No print job is running" in r.ai.calls[-1]["user"]


async def test_no_camera_and_unreachable_camera(tmp_path):
    r = build(tmp_path, cameras=[])
    check = await r.wd.check_now()
    assert check["verdict"] == "unknown" and check["camera_id"] is None and "No camera" in check["summary"]

    from forge.config import CameraConfig
    import httpx
    cfg = make_config(tmp_path, cameras=[CameraConfig(id="c", kind="http", url="http://cam.test/x")])
    bus = EventBus()
    rec = Recorder(bus)
    svc = services(cfg, bus, ai=StubAI(), jobs=StubJobs(printing_job()))
    wd = Watchdog(cfg, bus, svc, cameras=CameraRegistry(cfg, svc, transport=httpx.MockTransport(lambda q: httpx.Response(500))))
    for _ in range(2):
        check = await wd.check_now()
        assert check["verdict"] == "unknown" and "unreachable" in check["summary"]
    assert len(rec.of("notice")) == 1   # announced once, not on every check


async def test_settings_validate_and_persist(tmp_path):
    r = build(tmp_path)
    status = r.wd.update_settings({"interval_s": 30, "pause_threshold": 0.9, "timelapse": False})
    assert (status["interval_s"], status["pause_threshold"], status["timelapse"]) == (30, 0.9, False)
    for bad in ({"warn_threshold": 0.95}, {"interval_s": 1}, {"camera_id": "nope"}, {"color": "red"}):
        with pytest.raises(ValueError):
            r.wd.update_settings(bad)
    r.wd.update_settings({"simulate_failure": True})
    assert r.wd.cameras.simulate_failure
    again = Watchdog(r.cfg, EventBus(), r.svc, cameras=r.wd.cameras)
    assert again.settings.interval_s == 30 and not again.settings.simulate_failure   # demo switch not persisted
    for key in ("enabled", "camera_id", "interval_s", "pause_threshold", "warn_threshold", "last"):
        assert key in again.status()


async def test_history_and_filtering(tmp_path):
    r = build(tmp_path, OK)
    await r.wd.check_now()
    await r.wd.check_now()
    r.jobs.job = printing_job(id="j_other")
    await r.wd.check_now()
    assert len(r.wd.checks(job_id="j_test1")) == 2 and len(r.wd.checks(job_id="j_other")) == 1
    assert len(r.wd.checks()) == 3
    reloaded = Watchdog(r.cfg, EventBus(), r.svc, cameras=r.wd.cameras)
    assert reloaded.status()["last"]["job_id"] == "j_other"


async def test_scheduler_waits_for_the_first_layers_then_checks(tmp_path):
    r = build(tmp_path, OK, job=printing_job(layer=0), first_check_after_layers=2)
    r.wd.settings = r.wd.settings.model_copy(update={"interval_s": 0.2})
    await r.wd.start()
    try:
        r.bus.publish("job.update", r.jobs.current())
        await asyncio.sleep(0.3)
        assert r.rec.of("vision.check") == []
        r.jobs.job["layer"] = 2
        r.bus.publish("job.update", r.jobs.current())
        await wait_for(lambda: len(r.rec.of("vision.check")) >= 2)
        assert all(c["reason"] == "scheduled" for c in r.rec.of("vision.check"))
        r.jobs.job["state"] = "paused"
        r.bus.publish("job.update", r.jobs.current())
        await asyncio.sleep(0.1)
        count = len(r.rec.of("vision.check"))
        await asyncio.sleep(0.5)
        assert len(r.rec.of("vision.check")) == count   # no checks while paused
    finally:
        await r.wd.stop()


async def test_retry_check_asks_again_and_keeps_the_job_paused(tmp_path):
    r = build(tmp_path, failure(0.95), OK)
    await r.wd.check_now()
    [att] = r.board.list("open")
    await r.board.answer(att["id"], "retry_check", by="hud")
    await r.board.drain()
    [follow] = r.board.list("open")
    assert follow["kind"] == "needs_input" and follow["title"] == "Re-check: the print looks OK"
    assert [o["action"] for o in follow["options"]] == ["resume", "cancel", "retry_check"]
    assert r.jobs.names() == ["pause"] and r.jobs.job["state"] == "paused"

    r.ai.replies = [failure(0.9)]
    await r.board.answer(follow["id"], "retry_check")
    await r.board.drain()
    [still] = r.board.list("open")
    assert still["kind"] == "print_failure" and still["title"].startswith("Still looks wrong")
    assert r.jobs.names() == ["pause"]


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
async def test_timelapse_frames_video_and_done_photo(tmp_path):
    r = build(tmp_path, OK)
    r.wd.settings = r.wd.settings.model_copy(update={"enabled": False})
    await r.wd.start()
    await r.board.start()
    try:
        for layer in range(6):
            r.jobs.job["layer"] = layer
            r.bus.publish("job.update", r.jobs.current())
            await wait_for(lambda n=layer + 1: r.wd.timelapse.frame_count("j_test1") == n)
        r.bus.publish("job.finished", {**r.jobs.current(), "state": "done", "elapsed_s": 3720})
        video = r.wd.timelapse.video_path("j_test1")
        await wait_for(video.is_file, timeout=30)
        assert video.stat().st_size > 1000 and not r.wd.timelapse.frames_dir("j_test1").exists()
        await r.board.drain()
        [done] = r.board.list("open")
        assert done["kind"] == "done" and done["title"] == "Print finished: benchy"
        assert "1 h 2 min" in done["message"] and done["snapshot_url"]
    finally:
        await r.wd.stop()
        await r.board.stop()


async def test_failed_job_gets_a_done_request_and_new_job_expires_it(tmp_path):
    r = build(tmp_path)
    await r.wd.start()
    await r.board.start()
    try:
        r.bus.publish("job.update", r.jobs.current())
        r.bus.publish("job.finished", {**r.jobs.current(), "state": "failed", "layer": 50})
        await wait_for(lambda: r.board.list("open"))
        [done] = r.board.list("open")
        assert done["title"] == "Print failed: benchy" and "layer 50/100" in done["message"]
        r.bus.publish("job.finished", {**r.jobs.current(), "id": "j_cancelled", "state": "cancelled"})
        await asyncio.sleep(0.1)
        assert len(r.board.list()) == 1                  # cancelled prints are not announced
        r.bus.publish("job.update", printing_job(id="j_next", state="starting"))
        assert r.board.list("open") == [] and r.board.get(done["id"])["status"] == "expired"
    finally:
        await r.wd.stop()
        await r.board.stop()
