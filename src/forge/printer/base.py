"""Printer backend interface and the state types the backends share.

A backend talks to one printer. Host-streaming backends (Marlin over USB, the simulator) take
G-code one line at a time and the JobManager feeds them the file; host-managed backends
(OctoPrint, Moonraker) get the whole file uploaded and stream it themselves.

Backends report through four callbacks the PrinterManager sets:
  on_change()              status fields changed (temperatures, position, state, ...)
  on_log(direction, line)  a line went to ("tx") or came from ("rx") the printer
  on_error(text, fatal)    firmware/connection error; fatal means the printer stopped
  on_action(name)          the printer asked the host to "pause", "resume", "cancel" or "filament"
"""
from __future__ import annotations

import abc
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, ClassVar

from ..config import Config
from .gcode import MotionState, fmt


class PrinterError(Exception):
    """A printer operation that cannot be done now; `status` is the HTTP code the API answers with."""

    def __init__(self, message: str, status: int = 409):
        super().__init__(message)
        self.message = message
        self.status = status


@dataclass
class Temp:
    actual: float = 0.0
    target: float = 0.0

    def to_dict(self) -> dict[str, float]:
        return {"actual": round(self.actual, 1), "target": round(self.target, 1)}


@dataclass
class RemoteJob:
    """A print run by the printer host itself (OctoPrint, Klipper), as last polled."""
    state: str                          # idle|printing|pausing|paused|cancelling|done|cancelled|failed
    filename: str | None = None
    progress: float | None = None       # 0..1
    file_position: int | None = None    # bytes
    elapsed_s: float | None = None
    remaining_s: float | None = None
    filament_used_mm: float | None = None
    layer: int | None = None            # 0-based, when the host knows it
    layer_count: int | None = None
    message: str = ""
    filament_runout: bool = False       # a runout sensor reports no filament (the host paused for it)


@dataclass
class BackendStatus:
    connected: bool = False
    state: str = "offline"              # offline|connecting|idle|printing|pausing|paused|cancelling|error
    message: str = ""
    temps: dict[str, Temp] = field(default_factory=lambda: {"hotend": Temp(), "bed": Temp()})
    position: dict[str, float] | None = None
    fan_percent: float = 0.0
    speed_percent: float = 100.0
    flow_percent: float = 100.0
    heating: bool = False               # a blocking heat-up (M109/M190) is running
    sd_printing: bool = False           # the firmware is printing from its own SD card
    firmware: str = ""
    capabilities: dict[str, bool] = field(default_factory=dict)
    port: str = ""
    baud: int | None = None
    remote_job: RemoteJob | None = None


def _noop(*_args) -> None:
    return None


class PrinterBackend(abc.ABC):
    name: ClassVar[str] = ""
    host_streaming: ClassVar[bool] = True

    def __init__(self, config: Config):
        self.config = config
        self.status = BackendStatus()
        # modal state tracked from the G-code sent (host-streaming backends only)
        self.motion: MotionState | None = None
        self.on_change: Callable[[], None] = _noop
        self.on_log: Callable[[str, str], None] = _noop
        self.on_error: Callable[[str, bool], None] = _noop
        self.on_action: Callable[[str], None] = _noop

    @property
    def connected(self) -> bool:
        return self.status.connected

    @abc.abstractmethod
    async def connect(self, port: str | None = None, baud: int | None = None) -> None:
        """Connect (port/baud override the config). Raises PrinterError when no printer answers."""

    @abc.abstractmethod
    async def disconnect(self) -> None:
        """Close the connection; safe to call when not connected."""

    @abc.abstractmethod
    async def send(self, line: str, *, quiet: bool = False) -> list[str]:
        """Send one command and wait until the printer accepted it. Returns the reply lines
        (empty for hosts that do not relay them). `quiet` keeps it out of the terminal log."""

    async def emergency_stop(self) -> None:
        await self.send("M112")

    async def interrupt_wait(self) -> None:
        """Break a blocking heat-up wait so a pause/cancel does not wait for it (best effort)."""

    def babystep_command(self, z_mm: float) -> str:
        return f"M290 Z{fmt(z_mm)}"

    def check_gcode_flavor(self, flavor: str | None) -> None:
        """Refuse a file sliced for other firmware (`flavor` from the slicer's settings, lower case;
        None when the file does not say). Raises PrinterError; the default accepts everything."""

    # host-managed printing (host_streaming = False)
    async def start_print(self, path: Path, name: str) -> None:
        raise PrinterError(f"{self.name} does not print uploaded files", 501)

    async def pause_print(self) -> None:
        raise PrinterError(f"{self.name} does not manage prints", 501)

    async def resume_print(self) -> None:
        raise PrinterError(f"{self.name} does not manage prints", 501)

    async def cancel_print(self) -> None:
        raise PrinterError(f"{self.name} does not manage prints", 501)

    def _changed(self) -> None:
        self.on_change()
