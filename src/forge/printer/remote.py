"""Shared plumbing for printers behind a print host reached over HTTP (OctoPrint, Moonraker):
one client, a status poll loop, and HTTP failures turned into PrinterError.

The host streams the G-code itself: a job is an uploaded file the host prints, and pause/resume/
cancel run the host's own scripts (OctoPrint's GCODE scripts, Klipper's PAUSE/RESUME/CANCEL_PRINT
macros), which are where parking and restoring happen for these printers.
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx

from ..config import Config
from .base import PrinterBackend, PrinterError
from .gcode import clean

log = logging.getLogger(__name__)


class RemoteHostBackend(PrinterBackend):
    host_streaming = False
    label = "print host"
    poll_interval = 2.0
    max_failures = 3            # failed polls in a row before the host counts as unreachable

    def __init__(self, config: Config, *, transport: httpx.AsyncBaseTransport | None = None):
        super().__init__(config)
        self._transport = transport
        self._client: httpx.AsyncClient | None = None
        self._poll_task: asyncio.Task | None = None
        self._failures = 0

    # ------------------------------------------------------------------ for subclasses
    @property
    def base_url(self) -> str:
        raise NotImplementedError

    def headers(self) -> dict[str, str]:
        return {}

    async def _open(self, port: str | None, baud: int | str | None) -> None:
        """Check the host and make sure it is connected to its printer."""

    async def poll(self) -> None:
        """Refresh self.status from the host."""
        raise NotImplementedError

    async def _command(self, text: str) -> list[str] | None:
        """Run one command on the host; returns the printer's replies when the host relays them."""
        raise NotImplementedError

    # ------------------------------------------------------------------ PrinterBackend
    async def connect(self, port: str | None = None, baud: int | str | None = None) -> None:
        await self._stop()
        url = (self.base_url or "").rstrip("/")
        if not url:
            raise PrinterError(f"printer.{self.name}_url is not set in the config", 503)
        self._set(connected=False, state="connecting", message=f"Connecting to {self.label}")
        self._client = httpx.AsyncClient(base_url=url, headers=self.headers(), timeout=15.0,
                                         transport=self._transport)
        try:
            await self._open(port, baud)
            await self.poll()
        except PrinterError as exc:
            await self._stop()
            self._set(connected=False, state="offline", message=exc.message)
            raise
        self._failures = 0
        self._poll_task = asyncio.create_task(self._poll_loop(), name=f"{self.name}-poll")

    async def disconnect(self) -> None:
        await self._stop()
        self._set(connected=False, state="offline", message="Disconnected", remote_job=None, heating=False)

    async def send(self, line: str, *, quiet: bool = False) -> list[str]:
        text = clean(line)
        if not text:
            return []
        if not self.status.connected:
            raise PrinterError("The printer is not connected", 409)
        if not quiet:
            self.on_log("tx", text)
        replies = list(await self._command(text) or [])
        if not quiet:
            for reply in replies:
                self.on_log("rx", reply)
        return replies

    # ------------------------------------------------------------------ helpers
    async def request(self, method: str, path: str, *, allow: tuple[int, ...] = (), **kwargs: Any) -> httpx.Response:
        client = self._client
        if client is None:
            raise PrinterError(f"{self.label} is not connected", 409)
        try:
            response = await client.request(method, path, **kwargs)
        except httpx.HTTPError as exc:
            raise PrinterError(f"{self.label} is unreachable ({type(exc).__name__})", 503) from exc
        if response.is_error and response.status_code not in allow:
            raise PrinterError(f"{self.label}: {self._error_text(response)}",
                               409 if response.status_code in (400, 409) else 502)
        return response

    @staticmethod
    def _error_text(response: httpx.Response) -> str:
        try:
            body = response.json()
        except ValueError:
            return response.text[:200] or f"HTTP {response.status_code}"
        if isinstance(body, dict):
            err = body.get("error")
            if isinstance(err, dict):
                return str(err.get("message") or err)[:200]
            if err:
                return str(err)[:200]
        return f"HTTP {response.status_code}"

    def _poll_delay(self) -> float:
        return self.poll_interval

    async def _poll_loop(self) -> None:
        while True:
            await asyncio.sleep(self._poll_delay())
            try:
                await self.poll()
            except (PrinterError, ValueError, KeyError, TypeError) as exc:
                self._failures += 1
                log.debug("%s poll failed: %s", self.label, exc)
                if self._failures == self.max_failures:
                    log.warning("%s is unreachable: %s", self.label, exc)
                    self._set(connected=False, state="offline", message=f"{self.label} is unreachable")
                continue
            if self._failures >= self.max_failures:
                log.info("%s is reachable again", self.label)
            self._failures = 0

    async def _stop(self) -> None:
        task, self._poll_task = self._poll_task, None
        if task is not None and task is not asyncio.current_task():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        client, self._client = self._client, None
        if client is not None:
            await client.aclose()

    def _set(self, **fields: Any) -> None:
        for key, value in fields.items():
            setattr(self.status, key, value)
        self._changed()


def as_float(value: Any) -> float | None:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None
