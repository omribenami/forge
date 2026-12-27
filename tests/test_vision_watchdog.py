"""Watchdog policy: a confident failure asks the user (photo, reason, stop / cancel / false alarm) and
never pauses by itself; a false alarm suppresses an issue kind; every alert and decision goes into
the dataset; scheduling, settings, history, timelapse and the finished photo."""
from __future__ import annotations

import asyncio
import json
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


def gone(conf: float = 0.95, kind: str = "bed_empty", area: str = "clear") -> dict:
    return {**failure(conf, kind), "part_area": area}


async def wait_for(predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition not reached"
        await asyncio.sleep(0.02)


async def test_confident_failure_asks_and_keeps_printing(tmp_path):
    r = build(tmp_path, failure(0.96), failure(0.96))
    assert (await r.wd.check_now())["action_taken"] == "none"             # one picture is never enough
    check = await r.wd.check_now()
    assert (check["verdict"], check["action_taken"]) == ("failure", "asked")
    assert r.jobs.names() == [] and r.jobs.job["state"] == "printing"     # never paused by the camera
    [att] = r.board.list("open")
    assert att["kind"] == "print_failure" and att["job_id"] == "j_test1"
    assert [(o["action"], o["label"]) for o in att["options"]] == [("pause", "Stop"), ("cancel", "Cancel print"),
                                                                    ("false_alarm", "False alarm")]
    assert att["title"] == "Possible print problem: spaghetti" and "still going" in att["message"]
    assert att["snapshot_url"] == check["snapshot_url"] and r.wd.snapshots.read_url(att["snapshot_url"])
    sample = r.wd.dataset.root / time.strftime("%Y%m%d") / check["id"]
    assert (sample / "frame.jpg").read_bytes() and (sample / "sample.json").is_file()
    assert not (sample / "decision.json").exists()
    types = r.rec.types()
    second_check = len(types) - 1 - types[::-1].index("vision.check")
    assert types.index("vision.check") < types.index("attention.new") < second_check
    assert any(n["level"] == "error" for n in r.rec.of("notice"))
    await r.board.drain()


async def test_a_part_hidden_by_the_toolhead_is_not_missing(tmp_path):
    # 41 of the first 43 alerts were false, nearly all of them the toolhead standing in front of the part
    r = build(tmp_path, *[gone(0.95, k, a) for k in ("detached", "bed_empty", "no_extrusion")
                          for a in ("hidden", "partly_hidden")])
    for _ in range(6):
        check = await r.wd.check_now()
        assert (check["verdict"], check["action_taken"]) == ("unknown", "none")
    assert check["part_area"] == "partly_hidden" and r.board.list() == []


async def test_a_missing_part_needs_three_plain_views_in_a_row(tmp_path):
    hidden = gone(area="hidden")
    r = build(tmp_path, gone(), gone(), OK, gone(), gone(), hidden, gone(), gone(0.95, "detached"), gone())
    actions = []
    for _ in range(9):
        actions.append((await r.wd.check_now())["action_taken"])
        if len(actions) == 1:
            assert 0 < r.wd._next_due - time.monotonic() <= 20.5
    assert actions == ["none"] * 8 + ["asked"]
    assert any("not confirmed" in n["text"] for n in r.rec.of("notice"))
    await r.board.drain()


async def test_a_look_that_cannot_tell_keeps_a_seen_problem_alive(tmp_path):
    r = build(tmp_path, failure(0.9), gone(area="hidden"), failure(0.9))
    assert [(await r.wd.check_now())["action_taken"] for _ in range(3)] == ["none", "none", "asked"]
    await r.board.drain()


def broken(verdict: str, conf: float) -> dict:
    return {**failure(conf, "broken_off", "loose white chunks beside the part"), "verdict": verdict}


async def test_a_seen_problem_is_asked_about_on_two_looks_in_a_row(tmp_path):
    # 2026-12-13: pieces broke off the part; the judge said warning 0.55, then 0.45
    r = build(tmp_path, broken("warning", 0.55), broken("warning", 0.45))
    first = await r.wd.check_now()
    assert first["action_taken"] == "none" and r.board.list() == []
    assert 0 < r.wd._next_due - time.monotonic() <= 20.5      # the next look comes sooner
    second = await r.wd.check_now()
    assert second["action_taken"] == "asked"
    [att] = r.board.list("open")
    assert att["title"] == "Possible print problem: pieces broke off the part" and att["snapshot_url"]
    assert r.jobs.names() == [] and r.jobs.job["state"] == "printing"     # still never paused by the camera
    await r.board.drain()


async def test_a_sighting_not_repeated_is_dropped(tmp_path):
    r = build(tmp_path, broken("warning", 0.55), OK, broken("warning", 0.5), failure(0.9, "bed_empty"))
    for _ in range(4):
        assert (await r.wd.check_now())["action_taken"] == "none"
    assert r.board.list() == []


async def test_stop_pauses_and_labels_the_sample(tmp_path):
    r = build(tmp_path, failure(0.97), failure(0.97))
    await r.wd.check_now()
    check = await r.wd.check_now()
    [att] = r.board.list("open")
    await r.board.answer(att["id"], "pause", by="phone")
    assert r.jobs.names() == ["pause"] and r.jobs.job["state"] == "paused"
    sample = r.wd.dataset.root / time.strftime("%Y%m%d") / check["id"]
    decision = json.loads((sample / "decision.json").read_text())
    assert (decision["action"], decision["label"], decision["by"]) == ("pause", "failure", "phone")
    [line] = (r.wd.dataset.root / "labels.jsonl").read_text().splitlines()
    assert json.loads(line)["label"] == "failure" and json.loads(line)["confidence"] == 0.97
    await r.board.drain()


async def test_low_confidence_failure_and_warning_only_notify(tmp_path):
    r = build(tmp_path, failure(0.3), WARN, WARN)
    for _ in range(3):
        assert (await r.wd.check_now())["action_taken"] == "none"
    assert r.jobs.names() == [] and r.board.list() == []
    notices = [n["text"] for n in r.rec.of("notice")]
    assert sum("stringing" in t.lower() for t in notices) == 1    # repeated warnings are not re-announced


async def test_false_alarm_keeps_printing_suppresses_and_labels(tmp_path):
    r = build(tmp_path, *[failure(0.95)] * 3, *[failure(0.95, "blob")] * 2)
    await r.wd.check_now()
    first = await r.wd.check_now()
    [att] = r.board.list("open")
    answered = await r.board.answer(att["id"], "false_alarm", by="phone")
    assert answered["status"] == "answered" and answered["answer"]["action"] == "false_alarm"
    assert r.jobs.names() == [] and r.jobs.job["state"] == "printing"
    assert 590 < r.wd.status()["suppressed"]["spaghetti"] - time.time() <= 601
    decision = json.loads((r.wd.dataset.root / time.strftime("%Y%m%d") / first["id"] / "decision.json").read_text())
    assert decision["label"] == "ok"
    again = await r.wd.check_now()
    assert again["action_taken"] == "none" and "false alarm" in again["summary"]
    other = await r.wd.check_now()   # a different problem is not covered
    assert other["action_taken"] == "asked"
    await r.board.drain()


async def test_suppression_expires(tmp_path):
    r = build(tmp_path, failure(0.95), failure(0.95))
    r.wd.suppress(["spaghetti"], seconds=-1)
    await r.wd.check_now()
    assert (await r.wd.check_now())["action_taken"] == "asked"
    await r.board.drain()


async def test_a_false_alarm_about_a_missing_part_covers_every_wording_of_it(tmp_path):
    r = build(tmp_path)
    r.wd.suppress(["detached"])
    assert set(r.wd.status()["suppressed"]) == {"detached", "bed_empty", "no_extrusion"}


async def test_the_watchdog_never_pauses_or_cancels(tmp_path):
    replies = [failure(1.0), failure(1.0, "detached"), failure(1.0, "blob"), failure(0.99, "bed_empty")]
    r = build(tmp_path, *replies)
    for _ in replies:
        await r.wd.check_now()
        for att in r.board.list("open"):
            await r.board.answer(att["id"], "false_alarm")
    assert r.jobs.names() == []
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
    r = build(tmp_path, OK, job=printing_job(state="paused"))
    att = r.board.open(kind="print_failure", title="Print paused", message="m", job_id="j_test1",
                       options=["resume", "cancel", "retry_check"])
    await r.board.answer(att["id"], "retry_check", by="hud")
    await r.board.drain()
    [follow] = r.board.list("open")
    assert follow["kind"] == "needs_input" and follow["title"] == "Re-check: the print looks OK"
    assert [o["action"] for o in follow["options"]] == ["resume", "cancel", "retry_check"]
    assert r.jobs.names() == [] and r.jobs.job["state"] == "paused"

    r.ai.replies = [failure(0.9)]
    await r.board.answer(follow["id"], "retry_check")
    await r.board.drain()
    [still] = r.board.list("open")
    assert still["kind"] == "print_failure" and still["title"].startswith("Still looks wrong")
    assert r.jobs.names() == []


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
