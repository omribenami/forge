"""The vision judge: cheap local frame checks first, then one vision-model call that compares the
camera frame with an EXPECTED-shape rendering of the job and with the previous check's frame.

Pausing a good print is costly, so the judge is conservative: the prompt spells out what is
normal, and the answer is post-processed (mild issues alone never make a failure, poor images
and very early layers cap the confidence below an instant pause).
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import math
from dataclasses import dataclass
from typing import Any, Callable

import numpy as np
from PIL import Image

log = logging.getLogger(__name__)

VERDICTS = ("ok", "warning", "failure", "unknown")
ISSUE_KINDS = ("spaghetti", "detached", "broken_off", "layer_shift", "blob", "warping", "stringing", "under_extrusion",
               "no_extrusion", "bed_empty", "obstruction", "other")
SEVERE = frozenset({"spaghetti", "detached", "broken_off", "layer_shift", "blob", "no_extrusion", "bed_empty"})
ABSENCE = frozenset({"detached", "no_extrusion", "bed_empty"})   # claims that rest on not seeing the part
MILD = frozenset({"stringing", "warping", "under_extrusion"})
KIND_LABELS = {
    "spaghetti": "spaghetti", "detached": "part came loose", "broken_off": "pieces broke off the part",
    "layer_shift": "layer shift",
    "blob": "blob on the nozzle", "warping": "warping", "stringing": "stringing",
    "under_extrusion": "under-extrusion", "no_extrusion": "nothing extruding", "bed_empty": "nothing on the plate",
    "obstruction": "view blocked", "other": "problem",
}

ABSENCE_CAP = 0.9           # "the part is gone" is never certain from one picture
POOR_IMAGE_CAP = 0.7        # a failure seen in a poor image needs a second look before a pause
EARLY_BED_EMPTY_CAP = 0.6   # the first millimetre is often invisible from a distance
CURRENT_MAX_SIDE = 1280
PREVIOUS_MAX_SIDE = 640
IDENTICAL_DIFF = 0.01       # mean abs pixel difference below which two frames are the same picture
FROZEN_AFTER_S = 240.0
FROZEN_LAYERS = 2

VIEW_TEXT = {
    "top": ("mounted high, looking down at the plate (wide-angle, possibly fisheye). Heights are hard to "
            "see from here: judge mainly by the outline and footprint seen from above"),
    "front": ("in front of the printer at about plate height, looking across the plate. Heights and layer "
              "shifts are visible; the far side of the part is hidden"),
    "iso": "above and to the front-left of the plate, looking down at an angle",
    "": "position not specified",
}

SYSTEM_PROMPT = """You are the failure watchdog of an FDM 3D printer. A camera watches the build plate while a print runs, and you decide from its picture whether the print is going fine. Your verdict can pause the printer.

What you get:
- CURRENT: the camera frame taken just now. Only this image (and its CLOSE-UP) shows the real state.
- CLOSE-UP (when available): the plate area of CURRENT at full resolution, to see small details such as loose pieces or thin strands.
- EXPECTED (when available): a computer rendering of what should be on the plate at this moment, made from the G-code. Blue = printed so far (lighter is higher), orange = the layer being printed now, green = supports printed so far, light grey = not printed yet, thin grid lines = the plate around the part. It may be drawn from another side of the plate than the camera's (turned by up to half a turn), without lens distortion, zoomed in on the part, and its colours are not the filament's. Use it to know what shapes to look for (how many bodies, supports, skirt), never to conclude that something is missing because it is not where the drawing has it.
- PREVIOUS (when available): the frame of the previous check, to see change over time.

How to look:
- Only the build plate and what is on it matter. Ignore everything off the plate: the desk, tools, cables, spools, toys, loose filament scraps lying next to the printer, the printer frame, and their shadows. Anything lying ON the plate does matter.
- First find the toolhead (nozzle, heater block, big round fan duct, cables) and what it covers. While printing the nozzle is ON the part, so the toolhead usually hides the newest and tallest section, often the whole part, and its shadow darkens the plate around it. What you cannot see behind the toolhead is hidden, not missing.
- On bed-slinger printers the whole plate slides between frames and carries the part under the toolhead, behind the gantry or out of the picture. An empty stretch of plate next to the toolhead says nothing about the part.
- Moving parts, motion blur, glare, reflections and the plate's textured or speckled surface are normal.
- Wide-angle and fisheye lenses bend straight edges and stretch things near the frame border.
- From a camera high above the plate heights are hard to see: there, judge by the outline and footprint from above. Spaghetti then shows as tangled strands spreading over the plate or around the part; a detached part as one shifted, rotated or tipped over compared with EXPECTED, or stuck to the nozzle.

Report "failure" only when you clearly see one of these:
- spaghetti: loose, tangled strands or a nest of filament on the plate or around/above the part. You must make out separate thin loops or strands
- detached: you SEE the part itself lying tipped over, knocked away from its skirt or brim, or carried along on the nozzle
- broken_off: solid printed pieces lying loose on the plate apart from the part (chunks, angled bits, fragments of walls, pegs or supports, usually the filament's colour). Supports or features you cannot find are not "broken off": you must see the pieces. Pieces that were not there in PREVIOUS are a strong sign: the nozzle is knocking parts of the print over. Do not explain such pieces away as scraps, purge or debris. Solid chunks next to the part are a failure, not a warning; new ones since PREVIOUS that you can see clearly are unmistakable (confidence above 0.9). A tiny fleck that looks the same in every frame is not
- layer_shift: the upper part is offset sideways from the lower part (a clear step in the walls)
- blob: a large lump of plastic engulfing the nozzle or heater block
- no_extrusion: the spot where the part belongs is in plain view, uncovered, and the part there has clearly not grown for many layers
- bed_empty: the whole plate is in plain view, the toolhead covers none of the spot where the part belongs, and nothing is there although EXPECTED shows several millimetres printed

Early signs count: a curl or loop of thin filament lying on the plate away from the skirt, loops hanging off the print, or supports knocked over or leaning at random are at least a "warning" with kind "spaghetti" or "broken_off", also when PREVIOUS already showed them.
In black-and-white night pictures white plastic glows and loses its detail: a bright, lumpy or crumpled-looking mass standing inside its skirt is the part with its supports, not spaghetti, a blob or a wreck.

A part you do not see is not a failure by itself. "detached", "no_extrusion" and "bed_empty" must never rest on something being absent, smaller or incomplete while the toolhead, its shadow, glare or the picture's edge covers that spot: then answer "ok" when what you do see looks normal (a skirt line, a corner of the part or supports peeking out from behind the toolhead is normal), or "unknown" when you see nothing of the print. Seeing only some of the expected bodies is normal too.

These are normal and never failures: thin strings or wisps between features (stringing), a skirt, brim, purge or prime line near the plate edge (thin lines, there since the start), a raft, supports (thin walls, zig-zags, tree-like branches), infill visible through the open top of the part, first layers that are barely visible, small zits or blobs on the surface, a part that still looks small early in the print.

Use "warning" for things worth watching that need no pause: clear stringing, mild warping or a lifting corner, slight under-extrusion, a small blob, an unclear early sign.
Use "unknown" when the picture cannot be judged: too dark, overexposed, blurred, the plate out of view, or the part hidden by a hand, a door or the toolhead. Do not guess.
Answer "ok" when the picture is usable and nothing is wrong.
When no job is running there is nothing to pause: an empty plate or a finished part is "ok"; leftovers or debris on the plate are a "warning".

Pausing a good print ruins its surface and costs the user time, so be conservative. Confidence is how sure you are of your verdict: for "failure" go above 0.8 only when it is unmistakable, and use 0.5-0.8 when it is likely but could be a normal feature, a shadow or a camera artefact.
Fill "toolhead" first: where it is and what it covers. Then "part_area", the spot on the plate where the part belongs: "clear" only when nothing covers any of it, "partly_hidden", "hidden", or "out_of_view". Then "observations": what you see on the plate and how it compares with EXPECTED and PREVIOUS. Keep "summary" to one short sentence a user can act on, and each issue's text short."""

PART_AREAS = ("clear", "partly_hidden", "hidden", "out_of_view")

RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "toolhead": {"type": "string", "description": "Where the toolhead is and what it covers."},
        "part_area": {"type": "string", "enum": list(PART_AREAS)},
        "observations": {"type": "string", "description": "What is on the plate; comparison with EXPECTED and PREVIOUS."},
        "image_quality": {"type": "string", "enum": ["good", "poor", "unusable"]},
        "plate_visible": {"type": "boolean"},
        "verdict": {"type": "string", "enum": list(VERDICTS)},
        "confidence": {"type": "number", "minimum": 0, "maximum": 1},
        "issues": {"type": "array", "items": {
            "type": "object",
            "properties": {"kind": {"type": "string", "enum": list(ISSUE_KINDS)}, "text": {"type": "string"}},
            "required": ["kind", "text"]}},
        "summary": {"type": "string"},
    },
    "required": ["toolhead", "part_area", "observations", "image_quality", "verdict", "confidence", "issues", "summary"],
}


@dataclass
class FrameStats:
    mean: float          # luma 0..255
    std: float
    p05: float
    p95: float
    gray: np.ndarray     # quarter-size grayscale (uint8)
    digest: str          # hash of the encoded frame
    width: int
    height: int


def frame_stats(jpeg: bytes) -> FrameStats:
    with Image.open(io.BytesIO(jpeg)) as im:
        width, height = im.size
        im.draft("L", (max(1, width // 4), max(1, height // 4)))   # fast reduced JPEG decode
        gray = im.convert("L")
    a = np.asarray(gray, dtype=np.uint8)
    p05, p95 = np.percentile(a, [5, 95])
    return FrameStats(float(a.mean()), float(a.std()), float(p05), float(p95), a,
                      hashlib.blake2b(jpeg, digest_size=16).hexdigest(), width, height)


def frame_difference(a: FrameStats, b: FrameStats) -> float | None:
    """Mean absolute pixel difference of two frames (0 = the same picture), None if incomparable."""
    if a.gray.shape != b.gray.shape:
        return None
    return float(np.abs(a.gray.astype(np.int16) - b.gray.astype(np.int16)).mean())


class FrameTracker:
    """Per-job frozen-camera detector: the camera keeps serving the very same picture while the job
    advances. Only identical frames count: a live sensor always differs somewhere, so a static
    scene (a small part on a wide view, noise reduction) is never mistaken for a frozen feed."""

    def __init__(self) -> None:
        self.prev: FrameStats | None = None
        self.at: float | None = None
        self.layer: int | None = None
        self.static_since: float | None = None
        self.static_layer: int | None = None
        self.static_count = 0

    def update(self, stats: FrameStats, *, layer: int | None, now: float) -> dict:
        diff = None
        if self.prev is not None:
            diff = 0.0 if stats.digest == self.prev.digest else frame_difference(self.prev, stats)
        if diff is not None and diff < IDENTICAL_DIFF:
            if self.static_since is None:
                self.static_since, self.static_layer = self.at, self.layer
            self.static_count += 1
        else:
            self.static_since, self.static_layer, self.static_count = None, None, 0
        static_s = now - self.static_since if self.static_since is not None else 0.0
        advanced = (layer - self.static_layer) if (layer is not None and self.static_layer is not None) else 0
        frozen = self.static_count >= 2 and static_s >= FROZEN_AFTER_S and advanced >= FROZEN_LAYERS
        self.prev, self.at, self.layer = stats, now, layer
        return {"difference": diff, "static_s": static_s, "static_layers": advanced, "frozen": frozen}


def result(verdict: str, confidence: float = 0.0, issues: list[dict] | None = None, summary: str = "",
           source: str = "local", observations: str = "", part_area: str | None = None) -> dict:
    return {"verdict": verdict, "confidence": round(float(confidence), 3), "issues": issues or [],
            "summary": summary, "source": source, "observations": observations, "part_area": part_area}


def local_assessment(stats: FrameStats, track: dict | None = None) -> dict | None:
    """An "unknown" verdict when the frame cannot be judged, else None (go ask the model)."""
    if stats.mean < 25 and stats.p95 < 50:
        text = "The camera picture is too dark to judge (lights off?)."
        return result("unknown", 0.0, [{"kind": "other", "text": text}], text)
    if stats.mean > 240 and stats.p05 > 215:
        text = "The camera picture is washed out (overexposed)."
        return result("unknown", 0.0, [{"kind": "other", "text": text}], text)
    if stats.std < 4.0:
        text = "The camera picture is uniform: lens covered or camera fault."
        return result("unknown", 0.0, [{"kind": "obstruction", "text": text}], text)
    if track and track.get("frozen"):
        text = (f"The camera picture has not changed for {track['static_s'] / 60:.0f} min while the print advanced "
                f"{track['static_layers']} layers: the feed looks frozen.")
        return result("unknown", 0.0, [{"kind": "other", "text": text}], text)
    return None


def normalize(raw: Any, context: dict | None = None) -> dict:
    """Validate the model's answer and apply the conservative rules."""
    if not isinstance(raw, dict):
        return result("unknown", 0.0, [], "The vision model gave no usable answer.", "ai")
    ctx = context or {}
    verdict = raw.get("verdict") if raw.get("verdict") in VERDICTS else "unknown"
    try:
        conf = float(raw.get("confidence"))
    except (TypeError, ValueError):
        conf = 0.0
    conf = min(1.0, max(0.0, conf if math.isfinite(conf) else 0.0))
    issues: list[dict] = []
    for item in raw.get("issues") or []:
        if isinstance(item, dict):
            kind = item.get("kind") if item.get("kind") in ISSUE_KINDS else "other"
            text = str(item.get("text") or "").strip()
        elif isinstance(item, str):
            kind, text = "other", item.strip()
        else:
            continue
        issues.append({"kind": kind, "text": text[:240] or KIND_LABELS[kind]})
    issues = issues[:6]
    summary = str(raw.get("summary") or "").strip()[:400]
    quality = raw.get("image_quality")
    part_area = raw.get("part_area") if raw.get("part_area") in PART_AREAS else None
    if quality == "unusable" or raw.get("plate_visible") is False:
        verdict = "unknown"
    if verdict == "failure":
        kinds = {i["kind"] for i in issues}
        if not kinds:
            issues.append({"kind": "other", "text": summary[:240] or "Possible failure."})
            kinds = {"other"}
        if not kinds & SEVERE and kinds <= MILD | {"obstruction"}:
            # stringing, warping, under-extrusion or a blocked view alone never pause a print
            verdict = "unknown" if kinds == {"obstruction"} else "warning"
        elif kinds & SEVERE and kinds & SEVERE <= ABSENCE and part_area != "clear":
            # the toolhead stands on the part while it prints: "not seen" is no evidence of "gone"
            verdict, conf = "unknown", 0.0
            summary = "The toolhead hides the part, so this picture cannot tell whether it is all right."
            issues = [{"kind": "obstruction", "text": "The part is hidden from the camera."}]
        else:
            if kinds & SEVERE and kinds & SEVERE <= ABSENCE:
                conf = min(conf, ABSENCE_CAP)
            if quality == "poor":
                conf = min(conf, POOR_IMAGE_CAP)
            z = ctx.get("z")
            if kinds & SEVERE == {"bed_empty"} and isinstance(z, (int, float)) and z < 1.0:
                conf = min(conf, EARLY_BED_EMPTY_CAP)
    return result(verdict, conf, issues, summary or _default_summary(verdict), "ai",
                  str(raw.get("observations") or "").strip()[:800], part_area)


def _default_summary(verdict: str) -> str:
    return {"ok": "The print looks fine.", "warning": "Something is worth a look.",
            "failure": "The print looks like it failed.", "unknown": "The picture could not be judged."}[verdict]


def _fit_jpeg(data: bytes, max_side: int, quality: int = 85) -> bytes:
    with Image.open(io.BytesIO(data)) as im:
        if max(im.size) <= max_side and im.format == "JPEG":
            return data
        im.draft("RGB", (max_side, max_side))
        img = im.convert("RGB")
    img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=quality)
    return out.getvalue()


def _crop_box(crop: Any, width: int, height: int) -> tuple[int, int, int, int] | None:
    """Pixel box of a [x0, y0, x1, y1] fraction crop, None when it is missing, invalid or the whole frame."""
    try:
        x0, y0, x1, y1 = (float(v) for v in crop)
    except (TypeError, ValueError):
        return None
    if not (0.0 <= x0 < x1 <= 1.0 and 0.0 <= y0 < y1 <= 1.0) or (x1 - x0) * (y1 - y0) > 0.8:
        return None
    return round(x0 * width), round(y0 * height), round(x1 * width), round(y1 * height)


def _close_up(data: bytes, crop: Any, max_side: int) -> bytes | None:
    with Image.open(io.BytesIO(data)) as im:
        box = _crop_box(crop, *im.size)
        if box is None:
            return None
        img = im.convert("RGB").crop(box)
    img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=90)
    return out.getvalue()


def _duration(seconds: Any) -> str | None:
    if not isinstance(seconds, (int, float)) or seconds < 0:
        return None
    if seconds < 90:
        return f"{int(seconds)} s"
    m = int(round(seconds / 60))
    return f"{m // 60} h {m % 60} min" if m >= 60 else f"{m} min"


def _plate_spot(center: list | None, bed: list | None) -> str | None:
    if not center or not bed:
        return None
    fx, fy = center[0] / max(bed[0], 1), center[1] / max(bed[1], 1)
    side = "left" if fx < 0.38 else "right" if fx > 0.62 else ""
    depth = "front" if fy < 0.38 else "back" if fy > 0.62 else ""
    where = f"{depth}-{side}".strip("-")
    return "near the centre of the plate" if not where else f"toward the plate's {where} (low Y is the front)"


def build_user_prompt(ctx: dict, labels: list[str]) -> str:
    lines: list[str] = []
    if ctx.get("printer"):
        lines.append(f"Printer: {ctx['printer']}.")
    if ctx.get("printing") or ctx.get("state"):
        parts = [f'Job "{ctx.get("name") or "print"}" is {ctx.get("state") or "printing"}']
        if ctx.get("layer") is not None:
            parts.append(f"layer {ctx['layer']} of {ctx.get('layer_count') or '?'}")
        if isinstance(ctx.get("z"), (int, float)):
            total = f" (finished height {ctx['max_z']:.1f} mm)" if isinstance(ctx.get("max_z"), (int, float)) else ""
            parts.append(f"nozzle at z {ctx['z']:.2f} mm{total}")
        if isinstance(ctx.get("progress"), (int, float)):
            parts.append(f"{ctx['progress'] * 100:.0f}% of the G-code sent")
        if _duration(ctx.get("elapsed_s")):
            parts.append(f"printing for {_duration(ctx['elapsed_s'])}")
        if _duration(ctx.get("remaining_s")):
            parts.append(f"about {_duration(ctx['remaining_s'])} left")
        lines.append(", ".join(parts) + ".")
        size = ctx.get("size_mm")
        if size:
            spot = _plate_spot(ctx.get("center_mm"), ctx.get("bed_mm"))
            lines.append(f"Finished part: about {size[0]:.0f} x {size[1]:.0f} mm footprint, {size[2]:.0f} mm tall"
                         + (f", {spot}" if spot else "") + ".")
        if isinstance(ctx.get("z"), (int, float)) and ctx["z"] < 1.0:
            lines.append("The print has just started: only the first layer(s) exist and may be hard to see.")
    else:
        lines.append("No print job is running (the printer is idle).")
    lines.append(f'Camera "{ctx.get("camera_name") or "camera"}": {VIEW_TEXT.get(ctx.get("view") or "", VIEW_TEXT[""])}.')
    lines.append("Images, in order: " + "; ".join(f"{i + 1} {label}" for i, label in enumerate(labels)) + ".")
    lines.append("Is the print going fine?" if ctx.get("printing") else "What is on the plate?")
    return "\n".join(lines)


class Judge:
    """`ai` is a zero-argument callable returning the AI client (or None), resolved per call."""

    def __init__(self, ai: Callable[[], Any]):
        self._ai = ai

    async def assess(self, frame: bytes, *, context: dict, previous: bytes | None = None,
                     expected: bytes | None = None, stats: FrameStats | None = None,
                     track: dict | None = None) -> dict:
        try:
            if stats is None:
                stats = await asyncio.to_thread(frame_stats, frame)
        except Exception:  # noqa: BLE001
            return result("unknown", 0.0, [{"kind": "other", "text": "The camera frame could not be decoded."}],
                          "The camera frame could not be decoded.")
        local = local_assessment(stats, track)
        if local is not None:
            return local
        ai = self._ai()
        if ai is None or not getattr(ai, "available", False):
            return result("unknown", 0.0, [], "No AI model is configured: only the local image checks ran, and they passed.")
        images, labels = await asyncio.to_thread(self._images, frame, expected, previous, context)
        user = build_user_prompt(context, labels)
        try:
            raw = await ai.complete(SYSTEM_PROMPT, user, images=images, json_schema=RESPONSE_SCHEMA,
                                    max_tokens=2000, temperature=0.0)
        except Exception as exc:  # noqa: BLE001
            log.warning("vision model call failed: %s", exc)
            return result("unknown", 0.0, [], f"The vision model could not be reached ({type(exc).__name__}).", "error")
        return normalize(raw, context)

    @staticmethod
    def _images(frame: bytes, expected: bytes | None, previous: bytes | None, ctx: dict) -> tuple[list[bytes], list[str]]:
        images, labels = [_fit_jpeg(frame, CURRENT_MAX_SIDE)], ["CURRENT (just now)"]
        close = _close_up(frame, ctx.get("plate_crop"), CURRENT_MAX_SIDE) if ctx.get("plate_crop") else None
        if close:
            images.append(close)
            labels.append("CLOSE-UP of the plate in CURRENT")
        if expected:
            images.append(expected)
            labels.append(f"EXPECTED (layer {ctx.get('layer', '?')} of {ctx.get('layer_count') or '?'})")
        if previous:
            images.append(_fit_jpeg(previous, PREVIOUS_MAX_SIDE, 80))
            age = _duration(ctx.get("prev_age_s"))
            labels.append(f"PREVIOUS ({age + ' ago' if age else 'earlier'})")
        return images, labels
