"""A Klipper printer behind Moonraker (printer.moonraker_url).

Klipper's filament sensors (`filament_switch_sensor <name>`, `filament_motion_sensor <name>`) are
found when connecting and polled with the rest; when one reports no filament while Klipper has
paused the print, the job is reported as paused for filament (Forge then asks the user to load
new filament and resume). Deploy: deploy/compose.yaml, profile "klipper" (docs/KLIPPER.md).
"""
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


_SENSOR_KINDS = ("filament_switch_sensor ", "filament_motion_sensor ")


class MoonrakerBackend(RemoteHostBackend):
    name = "moonraker"
    label = "Moonraker"

    action_timeout = 1800.0                 # a pause queued behind a long PRINT_START (heat + mesh)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.has_motion_report = False
        self.sensors: list[str] = []        # Klipper object names of the filament sensors
        self._actions: set[asyncio.Task] = set()

    @property
    def base_url(self) -> str:
        return self.config.printer.moonraker_url

    async def _open(self, port: str | None, baud: int | str | None) -> None:
        info = (await self.request("GET", "/server/info")).json().get("result") or {}
        self.status.firmware = f"Klipper via Moonraker {info.get('moonraker_version', '')}".strip()
        if info.get("klippy_state") not in (None, "ready"):
            raise PrinterError(f"Klipper is not ready ({info.get('klippy_state')})", 503)
        listed = (await self.request("GET", "/printer/objects/list")).json().get("result") or {}
        self.has_motion_report = "motion_report" in (listed.get("objects") or [])
        self.sensors = [name for name in listed.get("objects") or [] if name.startswith(_SENSOR_KINDS)]
        self.status.capabilities["runout_sensor"] = bool(self.sensors)

    def _poll_delay(self) -> float:
        # Only accelerate healthy prints. Keep the normal retry window on errors.
        if self.status.state == "printing" and not self._failures:
            return min(self.poll_interval, 0.1)
        return self.poll_interval

    async def poll(self) -> None:
        objects = OBJECTS | {name: None for name in self.sensors}
        if self.has_motion_report:
            objects["motion_report"] = ["live_position"]
        r = await self.request("POST", "/printer/objects/query", json={"objects": objects})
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
            # Planned endpoints can be seconds ahead. Convert live XY to the
            # file's coordinates, keeping logical layer Z and extrusion E.
            live = (status.get("motion_report") or {}).get("live_position")
            planned = move.get("position")
            if ((status.get("print_stats") or {}).get("state") == "printing"
                    and move.get("gcode_position") and isinstance(planned, list) and len(planned) >= 2
                    and isinstance(live, list) and len(live) >= 2):
                for i, axis in enumerate("xy"):
                    st.position[axis] = round(live[i] + position[i] - planned[i], 3)
        st.fan_percent = round((as_float((status.get("fan") or {}).get("speed")) or 0.0) * 100, 1)
        st.speed_percent = round((as_float(move.get("speed_factor")) or 1.0) * 100, 1)
        st.flow_percent = round((as_float(move.get("extrude_factor")) or 1.0) * 100, 1)
        hooks = status.get("webhooks") or {}
        stats = status.get("print_stats") or {}
        sdcard = status.get("virtual_sdcard") or {}
        layers = stats.get("info") or {}
        current_layer = layers.get("current_layer")
        job_state = _JOB_STATES.get(stats.get("state"), "idle")
        # an enabled sensor that sees no filament: Klipper's runout pause (pause_on_runout)
        runout = any(isinstance(sensor, dict) and sensor.get("enabled", True)
                     and sensor.get("filament_detected") is False
                     for sensor in (status.get(name) for name in self.sensors))
        st.remote_job = RemoteJob(
            state=job_state, filename=stats.get("filename") or None, progress=as_float(sdcard.get("progress")),
            file_position=sdcard.get("file_position"), elapsed_s=as_float(stats.get("print_duration")),
            filament_used_mm=as_float(stats.get("filament_used")),
            layer=current_layer - 1 if isinstance(current_layer, int) and current_layer > 0 else None,
            layer_count=layers.get("total_layer"), message=stats.get("message") or "",
            filament_runout=runout and job_state == "paused")
        if hooks.get("state") in ("shutdown", "error"):
            self._set(connected=True, state="error", message=hooks.get("state_message") or f"Klipper {hooks['state']}")
        elif hooks.get("state") == "startup":
            self._set(connected=False, state="connecting", message="Klipper is starting")
        else:
            state = job_state if job_state in ("printing", "paused") else "idle"
            self._set(connected=True, state=state, message=stats.get("message") or "")

    async def _command(self, text: str) -> list[str]:
        """Run the script; Klipper's replies to it (QUERY_ENDSTOPS, M105, errors) come from
        Moonraker's G-code store: the responses logged after the last entry seen before it ran."""
        before = await self._store_tail(1)
        since = (as_float(before[-1].get("time")) or 0.0) if before else 0.0
        await self.request("POST", "/printer/gcode/script", json={"script": text}, timeout=600.0)
        return [str(e.get("message", "")) for e in await self._store_tail(100)
                if e.get("type") == "response" and (as_float(e.get("time")) or 0.0) > since]

    async def _store_tail(self, count: int) -> list[dict]:
        try:
            r = await self.request("GET", "/server/gcode_store", params={"count": count})
            store = (r.json().get("result") or {}).get("gcode_store") or []
        except (PrinterError, ValueError):
            return []                           # replies are a convenience: the command still ran
        return [e for e in store if isinstance(e, dict)]

    def check_gcode_flavor(self, flavor: str | None) -> None:
        if flavor and flavor != "klipper":
            raise PrinterError(f"This G-code was sliced for {flavor}, not Klipper: Klipper would skip "
                               "its bed levelling and start commands. Slice it again with a Klipper "
                               "profile (e.g. biqu-b1-klipper)", 409)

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

    # Moonraker answers pause/resume/cancel only once Klipper has run the macro, and Klipper runs it
    # after the command in progress: during PRINT_START's heat-up or bed mesh that is minutes. The
    # request is sent and left running; the status poll shows when Klipper has paused (the job is
    # "pausing" until then), and a refusal comes back as an error notice.
    async def pause_print(self) -> None:
        self._print_action("pause")

    async def resume_print(self) -> None:
        self._print_action("resume")

    async def cancel_print(self) -> None:
        self._print_action("cancel")

    def _print_action(self, action: str) -> None:
        if self._client is None:
            raise PrinterError(f"{self.label} is not connected", 409)
        task = asyncio.create_task(self._run_action(action), name=f"moonraker-{action}")
        self._actions.add(task)
        task.add_done_callback(self._actions.discard)

    async def _run_action(self, action: str) -> None:
        try:
            await self.request("POST", f"/printer/print/{action}", timeout=self.action_timeout)
        except PrinterError as exc:
            self.on_error(f"Klipper could not {action} the print: {exc.message}", False)

    async def _stop(self) -> None:
        actions, self._actions = list(self._actions), set()
        for task in actions:
            task.cancel()
        await asyncio.gather(*actions, return_exceptions=True)
        await super()._stop()
