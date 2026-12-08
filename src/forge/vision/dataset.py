"""The vision dataset: every print-problem alert and the user's decision about it, kept to train or
evaluate a print-failure model later.

    data/dataset/vision/<YYYYMMDD>/<check id>/
        frame.jpg       the camera frame the judge saw
        expected.png    the EXPECTED-shape rendering it compared with (when there was one)
        sample.json     the judge's verdict, confidence, issues, summary and observations; the job, layer,
                        camera and model
        decision.json   the user's answer: {action, label, by, note, at}; absent while unanswered
    data/dataset/vision/labels.jsonl   one line per decision: {sample, label, action, confidence, issues, at}

`label` is "failure" when the user stopped or cancelled the print and "ok" when they called it a false
alarm. Writing is best effort: a full disk never breaks the watchdog.
"""
from __future__ import annotations

import json
import logging
import re
import time
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

LABELS = {"false_alarm": "ok", "resume": "ok", "ignore": "ok", "pause": "failure", "cancel": "failure"}
_SAMPLE = re.compile(r"^\d{8}/[A-Za-z0-9_-]{1,40}$")


def _image_name(data: bytes) -> str:
    if data.startswith(b"\x89PNG"):
        return "expected.png"
    if data.startswith(b"\xff\xd8\xff"):
        return "expected.jpg"
    return "expected.bin"


class Dataset:
    def __init__(self, root: Path, model: str = ""):
        self.root = Path(root)
        self.model = model

    def record_alert(self, check: dict, frame: bytes, expected: bytes | None, context: dict | None,
                     job: dict | None) -> str | None:
        """Keep the pictures and the verdict of an alert; returns the sample id ("YYYYMMDD/<check id>")."""
        sample = f"{time.strftime('%Y%m%d', time.localtime(check.get('at') or time.time()))}/{check['id']}"
        folder = self.root / sample
        try:
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "frame.jpg").write_bytes(frame)
            if expected:
                (folder / _image_name(expected)).write_bytes(expected)
            info = {
                "sample": sample,
                "check": {k: check.get(k) for k in ("id", "at", "verdict", "confidence", "issues", "summary",
                                                    "observations", "source", "layer", "camera_id", "snapshot_url")},
                "job": {k: (job or {}).get(k) for k in ("id", "gcode_id", "name", "layer", "layer_count", "z",
                                                        "progress", "elapsed_s")},
                "context": context or {},
                "model": self.model,
            }
            (folder / "sample.json").write_text(json.dumps(info, indent=1, default=str))
        except OSError:
            log.exception("could not keep the vision sample %s", sample)
            return None
        return sample

    def record_decision(self, sample: str, action: str, by: str = "", note: str = "") -> bool:
        """Label a sample with the user's answer."""
        if not _SAMPLE.match(str(sample or "")) or action not in LABELS:
            return False
        folder = self.root / sample
        if not folder.is_dir():
            return False
        decision = {"action": action, "label": LABELS[action], "by": by, "note": note, "at": time.time()}
        try:
            (folder / "decision.json").write_text(json.dumps(decision, indent=1))
            info: dict[str, Any] = {}
            try:
                info = json.loads((folder / "sample.json").read_text()).get("check") or {}
            except (OSError, ValueError):
                pass
            line = {"sample": sample, "label": decision["label"], "action": action,
                    "confidence": info.get("confidence"), "issues": [i.get("kind") for i in info.get("issues") or []
                                                                     if isinstance(i, dict)],
                    "at": decision["at"]}
            with (self.root / "labels.jsonl").open("a") as out:
                out.write(json.dumps(line) + "\n")
        except OSError:
            log.exception("could not label the vision sample %s", sample)
            return False
        return True
