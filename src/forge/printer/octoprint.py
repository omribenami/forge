"""A printer behind OctoPrint (REST API, `X-Api-Key` from printer.octoprint_api_key_file)."""
from __future__ import annotations

import asyncio
import time
from pathlib import Path

from .base import PrinterError, RemoteJob, Temp
from .remote import RemoteHostBackend, as_float

_ACTIVE = ("printing", "pausing", "paused", "cancelling")
_TERMINAL = ("done", "cancelled", "failed")


class OctoPrintBackend(RemoteHostBackend):
    name = "octoprint"
    label = "OctoPrint"
    connect_timeout = 30.0

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._last_completion = 0.0

    @property
    def base_url(self) -> str:
        return self.config.printer.octoprint_url

    def headers(self) -> dict[str, str]:
        key = self.config.secret(self.config.printer.octoprint_api_key_file)
        return {"X-Api-Key": key} if key else {}

    async def _open(self, port: str | None, baud: int | str | None) -> None:
        version = (await self.request("GET", "/api/version")).json()
        self.status.firmware = version.get("text") or f"OctoPrint {version.get('server', '')}".strip()
        current = (await self.request("GET", "/api/connection")).json().get("current") or {}
        if str(current.get("state") or "").lower().startswith(("closed", "offline", "error")):
            body: dict = {"command": "connect"}
            if port and str(port).lower() != "auto":
                body["port"] = port
            if baud and str(baud).lower() != "auto":
                body["baudrate"] = int(baud)
            await self.request("POST", "/api/connection", json=body)
            await self._wait_for_printer()

    async def _wait_for_printer(self) -> None:
        deadline = time.monotonic() + self.connect_timeout
        while True:
            current = (await self.request("GET", "/api/connection")).json().get("current") or {}
            state = str(current.get("state") or "")
            if state.lower().startswith(("operational", "printing", "paused", "pausing", "cancelling")):
                return
            if "error" in state.lower():
                raise PrinterError(f"OctoPrint could not connect to the printer: {state}", 503)
            if time.monotonic() > deadline:
                raise PrinterError(f"OctoPrint did not connect to the printer ({state or 'no state'})", 503)
            await asyncio.sleep(1.0)

    async def poll(self) -> None:
        r = await self.request("GET", "/api/printer", params={"exclude": "sd"}, allow=(409,))
        if r.status_code == 409:
            self._set(connected=False, state="offline", message="OctoPrint is not connected to the printer")
            return
        data = r.json()
        st = self.status
        for key, name in (("tool0", "hotend"), ("bed", "bed"), ("chamber", "chamber")):
            t = (data.get("temperature") or {}).get(key)
            if isinstance(t, dict) and t.get("actual") is not None:
                st.temps[name] = Temp(as_float(t.get("actual")) or 0.0, as_float(t.get("target")) or 0.0)
        info = data.get("state") or {}
        flags = info.get("flags") or {}
        if flags.get("error"):
            state = "error"
        elif flags.get("cancelling"):
            state = "cancelling"
        elif flags.get("pausing"):
            state = "pausing"
        elif flags.get("paused"):
            state = "paused"
        elif flags.get("printing"):
            state = "printing"
        elif flags.get("operational"):
            state = "idle"
        else:
            state = "offline"
        job = (await self.request("GET", "/api/job")).json()
        self.status.remote_job = self._remote_job(state, job, info.get("text") or "")
        self._set(connected=state != "offline", state=state, message=info.get("text") or "")

    def _remote_job(self, state: str, job: dict, text: str) -> RemoteJob | None:
        progress = job.get("progress") or {}
        completion = as_float(progress.get("completion"))
        name = ((job.get("job") or {}).get("file") or {}).get("name")
        previous = self.status.remote_job
        if state in _ACTIVE:
            self._last_completion = completion or 0.0
            return RemoteJob(state=state, filename=name,
                             progress=completion / 100 if completion is not None else None,
                             file_position=progress.get("filepos"), elapsed_s=as_float(progress.get("printTime")),
                             remaining_s=as_float(progress.get("printTimeLeft")))
        if previous is not None and previous.state in _ACTIVE:
            # the print just ended; OctoPrint does not say how, so judge by how far it got
            finished = max(completion or 0.0, self._last_completion) >= 99.9
            final = "failed" if state == "error" else "done" if finished else "cancelled"
            return RemoteJob(state=final, filename=previous.filename or name,
                             progress=1.0 if final == "done" else previous.progress,
                             file_position=previous.file_position, elapsed_s=previous.elapsed_s,
                             message=text if final == "failed" else "")
        if previous is not None and previous.state in _TERMINAL:
            return previous             # keep the outcome until the next print starts
        return None

    async def _command(self, text: str) -> None:
        await self.request("POST", "/api/printer/command", json={"commands": [text]})

    async def emergency_stop(self) -> None:
        await self._command("M112")
        self._set(state="error", message="Emergency stop: reset the printer, then reconnect")

    async def start_print(self, path: Path, name: str) -> None:
        if not name.lower().endswith((".gcode", ".gco", ".g")):
            name += ".gcode"
        data = await asyncio.to_thread(Path(path).read_bytes)
        await self.request("POST", "/api/files/local", files={"file": (name, data, "application/octet-stream")},
                           data={"select": "true", "print": "true"}, timeout=300.0)

    async def pause_print(self) -> None:
        await self.request("POST", "/api/job", json={"command": "pause", "action": "pause"})

    async def resume_print(self) -> None:
        await self.request("POST", "/api/job", json={"command": "pause", "action": "resume"})

    async def cancel_print(self) -> None:
        await self.request("POST", "/api/job", json={"command": "cancel"})
