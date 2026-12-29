"""Forge settings: forge.yaml (path from $FORGE_CONFIG, else ./forge.yaml) over defaults.

Secrets are never stored in the yaml itself: each one is a `*_file` path read on demand
(`Config.secret(path)`), so the config can be printed or logged safely.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, Field


class BedSize(BaseModel):
    x: float = 235
    y: float = 235
    z: float = 270


class PrinterConfig(BaseModel):
    backend: Literal["marlin", "octoprint", "moonraker", "simulator"] = "simulator"
    name: str = "BIQU B1"
    port: str = "auto"                  # serial device, or "auto" to scan /dev/serial/by-id, ttyUSB*, ttyACM*
    baud: int | Literal["auto"] = "auto"  # tries 115200, 250000
    bed: BedSize = Field(default_factory=BedSize)
    octoprint_url: str = ""
    octoprint_api_key_file: str = ""
    moonraker_url: str = ""
    simulator_speed: float = 50.0       # simulator time multiplier


class SlicerConfig(BaseModel):
    binary: str = "prusa-slicer"
    profiles_dir: str = "profiles"
    default_profile: str = "biqu-b1"


class AIConfig(BaseModel):
    base_url: str = "https://ai-gateway.vercel.sh/v1"
    api_key_file: str = ""
    api_key_env: str = "FORGE_AI_API_KEY"
    text_model: str = "anthropic/claude-sonnet-5.5"
    vision_model: str = "alibaba/qwen3.7-flash"
    look_model: str = ""                # describes the Quest workshop during a call; empty: vision_model
    timeout_s: float = 90


class CameraConfig(BaseModel):
    id: str
    name: str = ""
    kind: Literal["http", "mjpeg", "rtsp", "frigate", "v4l2", "simulator"] = "http"
    url: str = ""                       # http/mjpeg/rtsp url, frigate base url, or /dev/videoN
    frigate_camera: str = ""
    rotate: int = 0                     # 0/90/180/270
    view: str = ""                      # "top" / "front" / "iso" angle hint for the vision judge; others ignored
    plate_crop: list[float] = []        # [x0, y0, x1, y1] fractions of the frame around the plate: the judge also gets this close-up
    auth_file: str = ""                 # optional "user:password" file


class VisionConfig(BaseModel):
    enabled: bool = True
    camera_id: str = ""
    interval_s: float = 60
    pause_threshold: float = 0.95
    warn_threshold: float = 0.5
    first_check_after_layers: int = 2
    timelapse: bool = True
    cameras: list[CameraConfig] = Field(default_factory=list)


class NotifierConfig(BaseModel):
    kind: Literal["webhook", "ntfy", "homeassistant"]
    url: str = ""
    topic: str = ""
    service: str = ""                   # homeassistant notify service, e.g. notify.mobile_app_x
    token_file: str = ""


class SourcesConfig(BaseModel):
    thingiverse_token_file: str = ""
    myminifactory_key_file: str = ""
    makerworld_email: str = ""             # Bambu/MakerWorld account; Forge signs in to download its files
    makerworld_password_file: str = ""     # file holding that account's password
    makerworld_token_file: str = ""        # or a ready Bambu access token instead of signing in


class Config(BaseModel):
    host: str = "0.0.0.0"
    port: int = 8484
    public_url: str = ""                # how phones/tablets reach Forge (links in notifications)
    data_dir: str = "data"
    api_token_file: str = ""
    omarchy_url: str = ""
    omarchy_ca_file: str = ""
    printer: PrinterConfig = Field(default_factory=PrinterConfig)
    slicer: SlicerConfig = Field(default_factory=SlicerConfig)
    ai: AIConfig = Field(default_factory=AIConfig)
    vision: VisionConfig = Field(default_factory=VisionConfig)
    notify: list[NotifierConfig] = Field(default_factory=list)
    sources: SourcesConfig = Field(default_factory=SourcesConfig)

    path: str = ""                      # where this config was loaded from (relative paths resolve against it)

    def resolve(self, p: str) -> Path:
        path = Path(os.path.expanduser(p))
        if not path.is_absolute() and self.path:
            path = Path(self.path).parent / path
        return path

    @property
    def data(self) -> Path:
        d = self.resolve(self.data_dir)
        d.mkdir(parents=True, exist_ok=True)
        return d

    def secret(self, file: str, env: str = "") -> str:
        if env and os.environ.get(env):
            return os.environ[env].strip()
        if not file:
            return ""
        try:
            return self.resolve(file).read_text().strip()
        except OSError:
            return ""

    @property
    def api_token(self) -> str:
        return self.secret(self.api_token_file, "FORGE_API_TOKEN")

    def summary(self) -> dict[str, Any]:
        """Safe to show: no secret values."""
        return {
            "printer": {"backend": self.printer.backend, "name": self.printer.name, "port": self.printer.port,
                        "bed": self.printer.bed.model_dump()},
            "slicer": self.slicer.model_dump(),
            "ai": {"base_url": self.ai.base_url, "text_model": self.ai.text_model,
                   "vision_model": self.ai.vision_model},
            "vision": {"enabled": self.vision.enabled, "camera_id": self.vision.camera_id,
                       "cameras": [c.id for c in self.vision.cameras]},
            "notify": [n.kind for n in self.notify],
            "auth": bool(self.api_token),
        }


def load(path: str | os.PathLike | None = None) -> Config:
    path = Path(path or os.environ.get("FORGE_CONFIG") or "forge.yaml")
    raw: dict = {}
    if path.exists():
        raw = yaml.safe_load(path.read_text()) or {}
    cfg = Config.model_validate(raw)
    cfg.path = str(path.resolve())
    return cfg
