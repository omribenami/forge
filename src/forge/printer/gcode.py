"""G-code text helpers shared by the backends, the simulator and the job streamer: cleaning lines,
framing them for the Marlin host protocol (line number + checksum), parsing firmware reports, and a
tracker for the modal state a print depends on (position, absolute/relative modes, feedrate, fan,
heater targets) so a pause can be undone exactly.
"""
from __future__ import annotations

import dataclasses
import math
import re
from dataclasses import dataclass

_CODE = re.compile(r"([GMT])(\d+)(?:\.(\d+))?", re.I)
_PARAM = re.compile(r"([A-Za-z])\s*([-+]?(?:\d+\.?\d*|\.\d+))?")
_LINE_NUMBER = re.compile(r"^N\d+\s*")
_CHECKSUM = re.compile(r"\*\d+\s*$")
# T: T0: B: C: followed by "actual [/ target]"; the lookbehind keeps "B@:" (heater power) out
_TEMP = re.compile(r"(?<![A-Za-z@_])(T\d*|B|C)\s*:\s*(-?\d+(?:\.\d+)?)(?:\s*/\s*(-?\d+(?:\.\d+)?))?")
_NUM = r"(-?\d+(?:\.\d+)?)"
_POSITION = re.compile(rf"^(?:ok\s+)?X:\s*{_NUM}\s*Y:\s*{_NUM}\s*Z:\s*{_NUM}(?:\s*E:\s*{_NUM})?", re.I)
_FW_FIELD = re.compile(r"([A-Z_]+):(.*?)(?=\s+[A-Z_]+:|$)")


def clean(line: str) -> str:
    """The command as the firmware should see it: no comment, no existing line number/checksum."""
    text = line.split(";", 1)[0].strip()
    if text[:1] in ("N", "n") and _LINE_NUMBER.match(text):
        text = _CHECKSUM.sub("", _LINE_NUMBER.sub("", text, count=1))
    return text.strip()


def code(cmd: str) -> str:
    """Normalized command word: "G1", "M104", "T0", "G29.1"; other words (Klipper macros) upper-cased."""
    m = _CODE.match(cmd)
    if m:
        word = f"{m.group(1).upper()}{int(m.group(2))}"
        return f"{word}.{m.group(3)}" if m.group(3) is not None else word
    return cmd.split(None, 1)[0].upper() if cmd.strip() else ""


def params(cmd: str) -> dict[str, float | None]:
    """Letter parameters after the command word; a bare letter ("G28 X") maps to None."""
    m = _CODE.match(cmd)
    rest = cmd[m.end():] if m else ""
    out: dict[str, float | None] = {}
    for letter, value in _PARAM.findall(rest):
        out[letter.upper()] = float(value) if value else None
    return out


def checksum(data: bytes) -> int:
    cs = 0
    for b in data:
        cs ^= b
    return cs


def frame(n: int, cmd: str) -> bytes:
    """`N<n> <cmd>*<checksum>\\n`, the checksum being the XOR of every byte before `*`."""
    payload = f"N{n} {cmd}".encode("ascii", "replace")
    return payload + b"*%d\n" % checksum(payload)


def parse_temps(line: str) -> dict[str, tuple[float, float | None]]:
    """Temperatures in an M105 reply, an auto-report or an M109/M190 wait line.
    Returns {"hotend"|"bed"|"chamber": (actual, target or None)}."""
    found: dict[str, tuple[float, float | None]] = {}
    for key, actual, target in _TEMP.findall(line):
        found.setdefault(key.upper(), (float(actual), float(target) if target else None))
    out: dict[str, tuple[float, float | None]] = {}
    hotend = found.get("T") or found.get("T0")
    if hotend:
        out["hotend"] = hotend
    if "B" in found:
        out["bed"] = found["B"]
    if "C" in found:
        out["chamber"] = found["C"]
    return out


def parse_position(line: str) -> dict[str, float] | None:
    """The logical position in an M114 reply (the part before "Count")."""
    m = _POSITION.match(line.strip())
    if not m:
        return None
    x, y, z, e = m.groups()
    pos = {"x": float(x), "y": float(y), "z": float(z)}
    if e is not None:
        pos["e"] = float(e)
    return pos


def parse_firmware_info(line: str) -> dict[str, str]:
    """M115: FIRMWARE_NAME:Marlin 2.1.2 (...) SOURCE_CODE_URL:... MACHINE_TYPE:... EXTRUDER_COUNT:1"""
    start = line.find("FIRMWARE_NAME:")
    return {k: v.strip() for k, v in _FW_FIELD.findall(line[max(start, 0):])}


def parse_capability(line: str) -> tuple[str, bool] | None:
    """M115 capability line: `Cap:AUTOREPORT_TEMP:1`."""
    parts = line.strip().split(":")
    if len(parts) != 3 or parts[0].lower() != "cap":
        return None
    return parts[1].strip().upper(), parts[2].strip() == "1"


def fmt(value: float, digits: int = 3) -> str:
    """Compact G-code number: 5 -> "5", 0.25 -> "0.25", 120 -> "120", -0.0 -> "0"."""
    text = f"{value:.{digits}f}"
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


@dataclass
class MotionState:
    """What the firmware's modal state is after the commands seen so far (logical coordinates, mm).

    Follows Marlin semantics: G90/G91 also switch the extruder mode, M82/M83 switch only E;
    G28 puts the homed axes at 0 (callers re-read the real position with M114 afterwards).
    """
    x: float | None = None
    y: float | None = None
    z: float | None = None
    e: float = 0.0
    absolute: bool = True
    e_absolute: bool = True
    feedrate: float | None = None       # mm/min
    inches: bool = False
    fan: int = 0                        # part cooling fan PWM 0..255
    hotend_target: float = 0.0
    bed_target: float = 0.0
    chamber_target: float = 0.0
    speed_factor: float = 100.0         # M220 %
    flow_factor: float = 100.0          # M221 %
    extruded: float = 0.0               # net filament pushed (mm), survives G92 E resets

    def copy(self) -> MotionState:
        return dataclasses.replace(self)

    @property
    def position(self) -> dict[str, float] | None:
        if self.x is None or self.y is None or self.z is None:
            return None
        return {"x": round(self.x, 3), "y": round(self.y, 3), "z": round(self.z, 3), "e": round(self.e, 3)}

    @property
    def fan_percent(self) -> float:
        return round(self.fan / 255 * 100, 1)

    def apply(self, cmd: str) -> float:
        """Update the state for one command. Returns the distance moved (mm; E-only moves count |E|)."""
        word = code(cmd)
        if word in ("G0", "G1", "G2", "G3"):
            return self._move(params(cmd))
        p = params(cmd) if word[:1] in ("G", "M") else {}
        if word == "G28":
            axes = [a for a in "XYZ" if a in p] or list("XYZ")
            for axis in axes:
                setattr(self, axis.lower(), 0.0)
        elif word == "G90":
            self.absolute = self.e_absolute = True
        elif word == "G91":
            self.absolute = self.e_absolute = False
        elif word == "M82":
            self.e_absolute = True
        elif word == "M83":
            self.e_absolute = False
        elif word == "G92":
            scale = 25.4 if self.inches else 1.0
            for axis in "XYZE":
                if p.get(axis) is not None:
                    setattr(self, axis.lower(), p[axis] * scale)
        elif word == "G20":
            self.inches = True
        elif word == "G21":
            self.inches = False
        elif word in ("M104", "M109"):
            if not p.get("T"):
                value = p.get("S") if p.get("S") is not None else p.get("R")
                if value is not None:
                    self.hotend_target = value
        elif word in ("M140", "M190"):
            value = p.get("S") if p.get("S") is not None else p.get("R")
            if value is not None:
                self.bed_target = value
        elif word in ("M141", "M191"):
            value = p.get("S") if p.get("S") is not None else p.get("R")
            if value is not None:
                self.chamber_target = value
        elif word == "M106":
            if not p.get("P"):
                s = p.get("S")
                self.fan = int(max(0, min(255, round(s if s is not None else 255))))
        elif word == "M107":
            if not p.get("P"):
                self.fan = 0
        elif word == "M220":
            if p.get("S") is not None:
                self.speed_factor = p["S"]
        elif word == "M221":
            if p.get("S") is not None:
                self.flow_factor = p["S"]
        return 0.0

    def _move(self, p: dict[str, float | None]) -> float:
        scale = 25.4 if self.inches else 1.0
        squared = 0.0
        for axis in "XYZ":
            value = p.get(axis)
            if value is None:
                continue
            current = getattr(self, axis.lower())
            if self.absolute:
                new = value * scale
            elif current is None:
                continue                        # relative move from an unknown position stays unknown
            else:
                new = current + value * scale
            if current is not None:
                squared += (new - current) ** 2
            setattr(self, axis.lower(), new)
        e_move = 0.0
        if p.get("E") is not None:
            value = p["E"] * scale
            e_move = value - self.e if self.e_absolute else value
            self.e += e_move
            self.extruded += e_move
        if p.get("F"):
            self.feedrate = p["F"] * scale
        return math.sqrt(squared) if squared else abs(e_move)
