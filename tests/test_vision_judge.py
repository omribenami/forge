"""The vision judge: local pre-checks, the model call, and the conservative post-processing."""
from __future__ import annotations

import io

import numpy as np
import pytest
from PIL import Image

from forge.ai import AIError
from forge.vision.judge import (FROZEN_AFTER_S, RESPONSE_SCHEMA, SYSTEM_PROMPT, FrameTracker, Judge,
                                frame_difference, frame_stats, local_assessment, normalize)

try:
    from test_vision_stubs import StubAI, failure, jpeg
except ImportError:  # tests/ collected as a package
    from tests.test_vision_stubs import StubAI, failure, jpeg

CTX = {"printing": True, "state": "printing", "name": "benchy", "layer": 31, "layer_count": 120, "z": 6.2,
       "max_z": 48.0, "progress": 0.31, "elapsed_s": 2520, "remaining_s": 5580, "size_mm": [60, 31, 48],
       "center_mm": [117, 117], "bed_mm": [235, 235, 270], "camera_name": "Bed cam", "view": "top",
       "printer": "BIQU B1", "prev_age_s": 60, "prev_verdict": "ok",
       "prev_summary": "Looks normal."}


async def test_dark_frame_is_unknown_without_calling_the_model():
    ai = StubAI()
    out = await Judge(lambda: ai).assess(jpeg(brightness=0.05), context=CTX)
    assert out["verdict"] == "unknown" and "dark" in out["summary"] and ai.calls == []


async def test_uniform_frame_is_an_obstruction():
    out = await Judge(lambda: StubAI()).assess(jpeg(uniform=True), context=CTX)
    assert out["verdict"] == "unknown" and out["issues"][0]["kind"] == "obstruction"


async def test_without_ai_only_local_checks_run():
    out = await Judge(lambda: StubAI(available=False)).assess(jpeg(), context=CTX)
    assert out["verdict"] == "unknown" and out["source"] == "local"
    out = await Judge(lambda: None).assess(jpeg(), context=CTX)
    assert out["verdict"] == "unknown"


async def test_model_errors_are_unknown_not_failures():
    out = await Judge(lambda: StubAI(AIError("AI HTTP 500"))).assess(jpeg(), context=CTX)
    assert out["verdict"] == "unknown" and out["source"] == "error"


async def test_undecodable_frame():
    out = await Judge(lambda: StubAI()).assess(b"\xff\xd8garbage", context=CTX)
    assert out["verdict"] == "unknown"


async def test_prompt_carries_images_context_and_schema():
    ai = StubAI(failure(0.9))
    big = jpeg(5, (2000, 1500))
    out = await Judge(lambda: ai).assess(big, context=CTX, previous=jpeg(6), expected=jpeg(7, (448, 448)))
    assert out["verdict"] == "failure" and out["issues"][0]["kind"] == "spaghetti"
    call = ai.calls[0]
    assert call["system"] == SYSTEM_PROMPT and call["json_schema"] == RESPONSE_SCHEMA
    assert call["temperature"] == 0.0
    images = call["images"]
    assert len(images) == 3
    assert max(Image.open(io.BytesIO(images[0])).size) == 1280   # downscaled for the model
    user = call["user"]
    for text in ("1 CURRENT", "2 EXPECTED (layer 31 of 120)", "3 PREVIOUS (60 s ago)", 'Job "benchy"',
                 "layer 31 of 120", "z 6.20 mm", "finished height 48.0 mm", "60 x 31 mm footprint",
                 "near the centre of the plate", "looking down at the plate", "BIQU B1"):
        assert text in user, text


async def test_the_previous_verdict_is_not_repeated_to_the_judge():
    # 2026-12-26: one wrong "failure" was handed on from check to check and "confirmed" for hours
    ai = StubAI(failure(0.9))
    ctx = {**CTX, "prev_verdict": "failure", "prev_summary": "The plate is empty."}
    await Judge(lambda: ai).assess(jpeg(5), context=ctx, previous=jpeg(6))
    assert "PREVIOUS (60 s ago)" in ai.calls[0]["user"] and "The plate is empty" not in ai.calls[0]["user"]


async def test_idle_prompt_says_no_job():
    ai = StubAI()
    await Judge(lambda: ai).assess(jpeg(), context={"camera_name": "cam", "view": ""})
    assert "No print job is running" in ai.calls[0]["user"]
    assert len(ai.calls[0]["images"]) == 1


def test_system_prompt_is_conservative_and_view_aware():
    for text in ("Ignore everything off the plate", "stringing", "brim", "supports", '"unknown"',
                 "bed-slinger", "fisheye", "above 0.8 only when it is unmistakable"):
        assert text in SYSTEM_PROMPT


@pytest.mark.parametrize("raw, verdict, conf, kinds", [
    (failure(0.9), "failure", 0.9, ["spaghetti"]),
    (failure(0.9, "stringing"), "warning", 0.9, ["stringing"]),          # mild alone never pauses
    (failure(0.9, "obstruction"), "unknown", 0.9, ["obstruction"]),
    ({**failure(0.95), "image_quality": "poor"}, "failure", 0.7, ["spaghetti"]),
    ({**failure(0.95), "image_quality": "unusable"}, "unknown", 0.95, ["spaghetti"]),
    ({**failure(0.95), "plate_visible": False}, "unknown", 0.95, ["spaghetti"]),
    ({**failure(0.95, "bed_empty"), "part_area": "clear"}, "failure", 0.9, ["bed_empty"]),   # never certain
    ({**failure(0.95, "bed_empty")}, "unknown", 0.0, ["obstruction"]),
    ({**failure(0.95, "detached"), "part_area": "partly_hidden"}, "unknown", 0.0, ["obstruction"]),
    ({**failure(0.95, "no_extrusion"), "part_area": "hidden"}, "unknown", 0.0, ["obstruction"]),
    ({**failure(0.95), "part_area": "partly_hidden"}, "failure", 0.95, ["spaghetti"]),   # seen, not inferred
    ({"verdict": "failure", "confidence": 0.9, "issues": [], "summary": "melted"}, "failure", 0.9, ["other"]),
    ({"verdict": "failure", "confidence": "high", "issues": [{"kind": "lava", "text": "x"}]}, "failure", 0.0, ["other"]),
    ({"verdict": "explode", "confidence": 7}, "unknown", 1.0, []),
    ({"verdict": "ok", "confidence": -2, "issues": ["just a note"]}, "ok", 0.0, ["other"]),
])
def test_normalize(raw, verdict, conf, kinds):
    out = normalize(raw, {"z": 5.0})
    assert out["verdict"] == verdict
    assert out["confidence"] == pytest.approx(conf)
    assert [i["kind"] for i in out["issues"]] == kinds
    assert out["summary"]


def test_early_bed_empty_is_capped_below_an_instant_pause():
    assert normalize({**failure(0.95, "bed_empty"), "part_area": "clear"}, {"z": 0.4})["confidence"] == 0.6
    assert normalize("not json", {})["verdict"] == "unknown"


def test_frame_difference():
    a = frame_stats(jpeg(1))
    assert frame_difference(a, frame_stats(jpeg(1))) == 0.0
    assert frame_difference(a, frame_stats(jpeg(2))) > 10
    assert frame_difference(a, frame_stats(jpeg(1, (160, 120)))) is None


def grown(seed: int, box: int) -> bytes:
    """The same scene with a small part that grew: what a wide, high camera sees between checks."""
    img = Image.open(io.BytesIO(jpeg(seed, (640, 480)))).convert("RGB")
    img.paste((235, 235, 230), (300, 220, 300 + box, 220 + box))
    out = io.BytesIO()
    img.save(out, "JPEG", quality=85)
    return out.getvalue()


def test_a_live_static_scene_is_never_frozen():
    tracker = FrameTracker()
    for i in range(8):   # 40 min, 16 layers, only a 12-20 px part growing in a 640x480 frame
        out = tracker.update(frame_stats(grown(3, 12 + i)), layer=10 + 2 * i, now=1000.0 + i * 300)
    assert not out["frozen"] and out["difference"] > 0


def test_frozen_camera_is_detected():
    stats = frame_stats(jpeg(3))
    tracker = FrameTracker()
    t0 = 1000.0
    assert tracker.update(stats, layer=10, now=t0)["difference"] is None
    tracker.update(stats, layer=11, now=t0 + 60)
    out = tracker.update(stats, layer=11, now=t0 + 120)
    assert not out["frozen"]                                    # not long enough yet
    out = tracker.update(stats, layer=14, now=t0 + FROZEN_AFTER_S + 5)
    assert out["frozen"] and out["static_layers"] == 4
    verdict = local_assessment(stats, out)
    assert verdict["verdict"] == "unknown" and "frozen" in verdict["summary"]
    assert not tracker.update(frame_stats(jpeg(4)), layer=15, now=t0 + 400)["frozen"]   # it moved again


def test_frozen_needs_the_job_to_advance():
    stats = frame_stats(jpeg(3))
    tracker = FrameTracker()
    for i in range(6):
        out = tracker.update(stats, layer=10, now=1000.0 + i * 120)
    assert not out["frozen"]   # a paused printer looks static too


def test_local_checks_pass_a_normal_frame():
    assert local_assessment(frame_stats(jpeg(9))) is None
    arr = np.zeros((240, 320, 3), np.uint8)
    arr[(np.arange(240) // 16) % 2 == 0] = 255   # coarse stripes: high contrast survives the 1/4 decode
    img = io.BytesIO()
    Image.fromarray(arr).save(img, "JPEG")
    assert local_assessment(frame_stats(img.getvalue())) is None


async def test_plate_crop_adds_a_close_up_after_current():
    ai = StubAI()
    await Judge(lambda: ai).assess(jpeg(5, (1920, 1080)), context={**CTX, "plate_crop": [0.25, 0.0, 0.6, 0.6]},
                                   previous=jpeg(6))
    call = ai.calls[0]
    assert len(call["images"]) == 3
    assert Image.open(io.BytesIO(call["images"][1])).size == (672, 648)
    assert "2 CLOSE-UP of the plate" in call["user"] and "3 PREVIOUS" in call["user"]


async def test_invalid_plate_crop_is_ignored():
    for crop in ([0.5, 0.5, 0.2, 0.9], [0, 0, 1, 1], ["x"], [0.1, 0.1]):
        ai = StubAI()
        await Judge(lambda: ai).assess(jpeg(5), context={**CTX, "plate_crop": crop})
        assert len(ai.calls[0]["images"]) == 1, crop


def test_broken_off_pieces_are_a_severe_failure():
    out = normalize(failure(0.9, "broken_off"), {"z": 17.0})
    assert out["verdict"] == "failure" and out["confidence"] == 0.9
    assert "broken_off" in SYSTEM_PROMPT and "CLOSE-UP" in SYSTEM_PROMPT
