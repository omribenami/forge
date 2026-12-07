"""A Klipper printer behind Moonraker (printer.moonraker_url)."""
from __future__ import annotations

import asyncio
from pathlib import Path

from .base import PrinterError, RemoteJob, Temp
from .gcode import fmt
from .remote import RemoteHostBackend, as_float

OBJECTS = {name: None for name in ("extruder", "heater_bed", "print_stats", "virtual_sdcard", "toolhead", "fan",
                                    "gcode_move", "webhooks")}
_JOB_STATES = {"printing": "printing", "paused": "paused", "complete": "done", "cancelled": "cancelled",
               "error": "failed"}


class MoonrakerBackend(RemoteHostBackend):
    name = "moonraker"
    label = "Moonraker"

    @property
    def base_url(self) -> str:
        return self.config.printer.moonraker_url

    async def _open(self, port: str | None, baud: int | str | None) -> None:
        info = (await self.request("GET", "/server/info")).json().get("result") or {}
        self.status.firmware = f"Klipper via Moonraker {info.get('moonraker_version', '')}".strip()
        if info.get("klippy_state") not in (None, "ready"):
            raise PrinterError(f"Klipper is not ready ({info.get('klippy_state')})", 503)

    async def poll(self) -> None:
        r = await self.request("POST", "/printer/objects/query", json={"objects": OBJECTS})
        status = (r.json().get("result") or {}).get("status") or {}
        st = self.status
        for key, name in (("extruder", "hotend"), ("heater_bed", "bed")):
            heater = status.get(key)
            if isinstance(heater, dict):
                st.temps[name] = Temp(as_float(heater.get("temperature")) or 0.0, as_float(heater.get("target")) or 0.0)
        move = status.get("gcode_move") or {}
        position = move.get("gcode_position") or (status.get("toolhead") or {}).get("position")
        if isinstance(position, list) and len(position) >= 3:
            st.position = {axis: round(float(v), 3) for axis, v in zip("xyze", position)}
        st.fan_percent = round((as_float((status.get("fan") or {}).get("speed")) or 0.0) * 100, 1)
        st.speed_percent = round((as_float(move.get("speed_factor")) or 1.0) * 100, 1)
        st.flow_percent = round((as_float(move.get("extrude_factor")) or 1.0) * 100, 1)
        hooks = status.get("webhooks") or {}
        stats = status.get("print_stats") or {}
        sdcard = status.get("virtual_sdcard") or {}
        layers = stats.get("info") or {}
        current_layer = layers.get("current_layer")
        job_state = _JOB_STATES.get(stats.get("state"), "idle")
        st.remote_job = RemoteJob(
            state=job_state, filename=stats.get("filename") or None, progress=as_float(sdcard.get("progress")),
            file_position=sdcard.get("file_position"), elapsed_s=as_float(stats.get("print_duration")),
            filament_used_mm=as_float(stats.get("filament_used")),
            layer=current_layer - 1 if isinstance(current_layer, int) and current_layer > 0 else None,
            layer_count=layers.get("total_layer"), message=stats.get("message") or "")
        if hooks.get("state") in ("shutdown", "error"):
            self._set(connected=True, state="error", message=hooks.get("state_message") or f"Klipper {hooks['state']}")
        elif hooks.get("state") == "startup":
            self._set(connected=False, state="connecting", message="Klipper is starting")
        else:
            state = job_state if job_state in ("printing", "paused") else "idle"
            self._set(connected=True, state=state, message=stats.get("message") or "")

    async def _command(self, text: str) -> None:
        await self.request("POST", "/printer/gcode/script", json={"script": text}, timeout=600.0)

    def babystep_command(self, z_mm: float) -> str:
        return f"SET_GCODE_OFFSET Z_ADJUST={fmt(z_mm)} MOVE=1"

    async def emergency_stop(self) -> None:
        await self.request("POST", "/printer/emergency_stop")
        self._set(state="error", message="Emergency stop: restart the firmware, then reconnect")

    async def start_print(self, path: Path, name: str) -> None:
        if not name.lower().endswith((".gcode", ".gco", ".g")):
            name += ".gcode"
        data = await asyncio.to_thread(Path(path).read_bytes)
        r = await self.request("POST", "/server/files/upload", data={"root": "gcodes"},
                               files={"file": (name, data, "application/octet-stream")}, timeout=300.0)
        stored = ((r.json() or {}).get("item") or {}).get("path") or name
        await self.request("POST", "/printer/print/start", json={"filename": stored})

    async def pause_print(self) -> None:
        await self.request("POST", "/printer/print/pause")

    async def resume_print(self) -> None:
        await self.request("POST", "/printer/print/resume")

    async def cancel_print(self) -> None:
        await self.request("POST", "/printer/print/cancel")
