"""Marlin (and RepRap-style) firmware over USB serial, streamed by the host.

Every command goes out as `N<n> <cmd>*<checksum>` and exactly one waits for its `ok` at a time,
the safest window. `Resend: n` / `rs n` rewinds to that line from a short history (the `ok` Marlin
sends after a resend request belongs to the request, not to a line). `busy:` keepalives and the
temperature lines of a blocking M109/M190 show that a long command is still running. When no `ok`
comes for `ok_timeout` seconds a plain `M105` provokes one: its `ok` releases the stalled line,
and if that line had been lost, the line numbering makes the firmware ask for it again.
`Error:` lines other than transmission errors (MINTEMP, thermal runaway, "Printer halted") put the
backend in the error state; it then refuses commands until the printer restarts or is reconnected.

Serial I/O never blocks the event loop: a reader thread turns bytes into lines and hands them to
the loop, and writes go through a single-thread executor so they stay in order.
"""
from __future__ import annotations

import asyncio
import collections
import glob
import logging
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable, Coroutine, Protocol

from ..config import Config
from .base import PrinterBackend, PrinterError, Temp
from .gcode import (MotionState, clean, code, frame, parse_capability, parse_firmware_info,
                    parse_position, parse_temps)

log = logging.getLogger(__name__)

BAUDRATES = (115200, 250000)
PORT_PATTERNS = ("/dev/serial/by-id/*", "/dev/ttyUSB*", "/dev/ttyACM*")
# by-id names of USB serial devices that are certainly not printers (radio sticks, GPS)
NOT_PRINTERS = ("zigbee", "z-wave", "zwave", "conbee", "raspbee", "skyconnect", "zbt-1", "zbdongle",
                "sonoff", "ezsp", "deconz", "slzb", "tubeszb", "cc2652", "cc2531", "aeotec", "zooz",
                "nortek", "husbzb", "rfxcom", "enocean", "u-blox", "ublox", "gps", "home_assistant_connect")
# commands that may legitimately run for minutes without an ok
LONG_RUNNING = frozenset({"G4", "G28", "G29", "G30", "G32", "G33", "G34", "G35", "G76", "M0", "M1", "M48",
                          "M109", "M190", "M191", "M226", "M303", "M400", "M600", "M601", "M1001"})
HEAT_WAIT = frozenset({"M109", "M190", "M191"})
# after these the firmware's position changed in ways the host cannot follow: read it back
REREAD_POSITION = frozenset({"G28", "G29", "G30", "G33", "G34", "G35", "G80"})
# a resend request further back than this means the firmware lost track (e.g. it restarted)
MAX_RESEND_DEPTH = 16

_COMM_ERRORS = ("line number", "checksum", "format error", "expected line")
_FATAL_ERRORS = ("halted", "kill", "stopped", "thermal runaway", "mintemp", "maxtemp", "heating failed",
                 "probing failed", "shutdown", "emergency")
_RESEND = re.compile(r"^(?:resend|rs)[:\s]\s*N?:?\s*(\d+)", re.I)
_OK = re.compile(r"^ok\b", re.I)
_HEATER = re.compile(r"heater_id:\s*(-?\w+)", re.I)
_SD = re.compile(r"sd printing byte\s+(\d+)\s*/\s*(\d+)", re.I)


class Transport(Protocol):
    def readline(self) -> bytes:
        """One line, or b"" (or a partial line) after the read timeout."""

    def write(self, data: bytes) -> Any: ...

    def close(self) -> None: ...


class SerialTransport:
    """A pyserial port, opened exclusively so two hosts never drive one printer."""

    def __init__(self, port: str, baud: int):
        import serial

        self._serial = serial.Serial(port=port, baudrate=baud, timeout=0.25, write_timeout=5, exclusive=True)

    def readline(self) -> bytes:
        return self._serial.readline()

    def write(self, data: bytes) -> Any:
        return self._serial.write(data)

    def close(self) -> None:
        self._serial.close()


def candidate_ports() -> list[str]:
    """Serial devices that may be a printer: /dev/serial/by-id first (stable names), then the
    ttyUSB*/ttyACM* devices not listed there. Known radio and GPS sticks are skipped."""
    ports: list[str] = []
    seen: set[str] = set()
    for pattern in PORT_PATTERNS:
        for path in sorted(glob.glob(pattern)):
            real = os.path.realpath(path)
            if real in seen:
                continue
            seen.add(real)
            if not any(word in os.path.basename(path).lower() for word in NOT_PRINTERS):
                ports.append(path)
    return ports


def classify_error(text: str) -> str:
    """"comm" (a transmission error the firmware recovers from with a resend request), "fatal"
    (the firmware stopped) or "warn"."""
    low = text.lower()
    if any(word in low for word in _COMM_ERRORS):
        return "comm"
    if any(word in low for word in _FATAL_ERRORS):
        return "fatal"
    return "warn"


def describe_error(text: str) -> str:
    low = text.lower()
    heater = "printer"
    m = _HEATER.search(text)
    if m:
        ident = m.group(1).lower()
        heater = "bed" if ident in ("bed", "-1") else "chamber" if ident in ("chamber", "-2") else "hotend"
    for key, label in (("thermal runaway", "Thermal runaway"), ("heating failed", "Heating failed"),
                       ("mintemp", "MINTEMP (temperature reading too low)"),
                       ("maxtemp", "MAXTEMP (temperature too high)")):
        if key in low:
            return f"{label} on the {heater}: the printer stopped"
    return f"Printer error: {text}"


def _consume(fut: asyncio.Future) -> None:
    """Done-callback for fire-and-forget commands: retrieve the outcome so it is not reported."""
    if not fut.cancelled():
        fut.exception()


def _shutdown(transport: Transport, reader: threading.Thread | None) -> None:
    if reader is not None:
        reader.join(timeout=1.0)
    try:
        transport.close()
    except Exception:  # noqa: BLE001
        log.debug("closing the serial port failed", exc_info=True)
    if reader is not None and reader.is_alive():
        reader.join(timeout=1.0)


@dataclass(eq=False)
class _Command:
    text: str
    code: str
    future: asyncio.Future
    quiet: bool = False
    responses: list[str] = field(default_factory=list)
    acked: asyncio.Event = field(default_factory=asyncio.Event)
    ok: bool = False
    n: int = 0
    sent_at: float = 0.0


class MarlinBackend(PrinterBackend):
    name = "marlin"
    host_streaming = True

    ok_timeout = 10.0           # no ok and no busy for this long: provoke one with a plain M105
    silent_timeout = 300.0      # the same for commands that may block for minutes (nothing heard at all)
    heat_silent_timeout = 30.0  # heat waits report temperatures every second: this much silence is a fault
    max_timeouts = 5            # provocations in a row without an ok: the printer is gone
    handshake_timeout = 8.0     # per port/baud attempt
    poll_interval = 2.0         # M105 polling when the firmware cannot auto-report temperatures
    history_size = 512          # sent lines kept for resend requests

    def __init__(self, config: Config, *, transport_factory: Callable[[str, int], Transport] | None = None):
        super().__init__(config)
        self.motion = MotionState()
        self.firmware_info: dict[str, str] = {}
        self._transport_factory = transport_factory or SerialTransport
        self._transport: Transport | None = None
        self._reader: threading.Thread | None = None
        self._reader_stop = threading.Event()
        self._tx: ThreadPoolExecutor | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._generation = 0
        self._ready = False             # port open and the firmware answered the handshake
        self._halted = False            # the firmware stopped: refuse commands until restart/reconnect
        self.comms_lost = False         # halted because the link went silent, not by a firmware error
        self._closing = False
        self._handshaking = False
        self._handshake_ok: asyncio.Event | None = None
        self._handshake_rejected = False
        self._pending: collections.deque[_Command] = collections.deque()
        self._wakeup: asyncio.Event | None = None
        self._inflight: _Command | None = None
        self._next_n = 1
        self._history: dict[int, bytes] = {}
        self._resend: collections.deque[int] = collections.deque()
        self._resend_ok_pending = False
        self._autoreport = False
        self._poll_busy = False
        self._last_progress = self._last_rx = self._last_temp = self._last_provoke = 0.0
        self._timeouts = 0
        self._tasks: list[asyncio.Task] = []
        self._background: set[asyncio.Task] = set()
        self._lock: asyncio.Lock | None = None

    # ------------------------------------------------------------------ public interface
    async def connect(self, port: str | None = None, baud: int | str | None = None) -> None:
        async with self._get_lock():
            await self._close(None, polite=True)
            self._set_state(connected=False, state="connecting", message="Connecting")
            attempts = self._attempts(port or self.config.printer.port, baud or self.config.printer.baud)
            if not attempts:
                self._set_state(state="offline", message="No serial port found")
                raise PrinterError("No printer serial port found", 503)
            for p, b in attempts:
                try:
                    await self._open(p, b)
                    await self._handshake()
                except Exception as exc:  # noqa: BLE001 - try the next port/baud
                    log.info("no printer on %s @ %s baud: %s", p, b, exc)
                    await self._close(None, polite=False)
                    continue
                firmware = self.status.firmware or "unknown firmware"
                log.info("printer connected on %s @ %s baud: %s", p, b, firmware)
                try:
                    await self._initialize()
                except PrinterError as exc:
                    log.warning("printer setup after connecting failed: %s", exc)
                self.status.connected = True
                if self.status.state == "connecting":   # not stopped by an error meanwhile
                    self._set_state(state="idle", message=f"Connected: {firmware}")
                else:
                    self._changed()
                return
            tried = ", ".join(dict.fromkeys(p for p, _ in attempts))
            self._set_state(connected=False, state="offline", message=f"No printer answered on {tried}")
            raise PrinterError(self.status.message, 503)

    async def disconnect(self) -> None:
        async with self._get_lock():
            await self._close("Disconnected", polite=True)

    async def send(self, line: str, *, quiet: bool = False) -> list[str]:
        text = clean(line)
        if not text:
            return []
        word = code(text)
        if word == "M112":
            await self.emergency_stop()
            return []
        if not self._ready:
            raise PrinterError("The printer is not connected", 409)
        if self._halted and word != "M999":
            raise PrinterError(self.status.message or "The printer stopped; reconnect it", 409)
        return await self._enqueue(text, quiet=quiet)

    def check_gcode_flavor(self, flavor: str | None) -> None:
        if flavor == "klipper":
            raise PrinterError("This G-code was sliced for Klipper (PRINT_START macros Marlin does not "
                               "have): slice it again with a Marlin profile", 409)

    async def emergency_stop(self) -> None:
        if self._transport is None:
            raise PrinterError("The printer is not connected", 409)
        self.on_log("tx", "M112")
        await self._write(b"M112\n")    # unnumbered: emergency parsers act on it at once
        message = "Emergency stop: reset the printer, then reconnect"
        self._halted = True
        self._set_state(state="error", message=message, heating=False)
        self._fail_all(PrinterError(message))

    async def interrupt_wait(self) -> None:
        cmd = self._inflight
        if cmd is None or cmd.code not in HEAT_WAIT or not self.status.capabilities.get("EMERGENCY_PARSER"):
            return
        self.on_log("tx", "M108")
        await self._write(b"M108\n")

    # ------------------------------------------------------------------ connection
    def _attempts(self, port: str, baud: int | str) -> list[tuple[str, int]]:
        ports = candidate_ports() if str(port or "auto").lower() == "auto" else [str(port)]
        bauds = BAUDRATES if str(baud or "auto").lower() == "auto" else (int(baud),)
        return [(p, b) for p in ports for b in bauds]

    async def _open(self, port: str, baud: int) -> None:
        self._loop = asyncio.get_running_loop()
        self._generation += 1
        self._tx = ThreadPoolExecutor(max_workers=1, thread_name_prefix="forge-serial-tx")
        self._transport = await self._loop.run_in_executor(self._tx, self._transport_factory, port, baud)
        self._reset_protocol()
        self._halted = False
        self.comms_lost = False
        self.motion = MotionState()
        self.firmware_info = {}
        st = self.status
        st.port, st.baud, st.firmware, st.capabilities = port, baud, "", {}
        st.sd_printing = st.heating = False
        st.position = None
        self._reader_stop = threading.Event()
        self._reader = threading.Thread(target=self._read_loop, name="forge-serial-rx", daemon=True,
                                        args=(self._transport, self._reader_stop, self._generation))
        self._reader.start()

    def _reset_protocol(self) -> None:
        self._inflight = None
        self._next_n = 1
        self._history.clear()
        self._resend.clear()
        self._resend_ok_pending = False
        self._autoreport = False
        self._poll_busy = False
        self._timeouts = 0
        self._wakeup = asyncio.Event()
        self._last_progress = self._last_rx = time.monotonic()
        self._last_temp = self._last_provoke = 0.0

    async def _handshake(self) -> None:
        """Reset the line numbering until the firmware acknowledges it (a board that resets when its
        port opens needs a moment to boot), then read its name and capabilities with M115."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.handshake_timeout
        self._handshake_ok = asyncio.Event()
        self._handshaking = True
        try:
            while True:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise PrinterError("no answer to M110", 503)
                self._handshake_ok.clear()
                self._handshake_rejected = False
                self.on_log("tx", "M110 N0")
                await self._write(frame(0, "M110 N0"))
                try:
                    await asyncio.wait_for(self._handshake_ok.wait(), min(1.0, remaining))
                except TimeoutError:
                    continue
                if not self._handshake_rejected:
                    break
            await asyncio.sleep(0.3)    # an ok for an earlier attempt may still be on its way
        finally:
            self._handshaking = False
        self._next_n = 1
        self._ready = True
        self._start_tasks()
        await asyncio.wait_for(self.send("M115"), 5)

    async def _initialize(self) -> None:
        if self.status.capabilities.get("AUTOREPORT_TEMP"):
            await self.send("M155 S2", quiet=True)
            self._autoreport = True
        await self.send("M105", quiet=True)
        await self.send("M114", quiet=True)
        await self.send("M27", quiet=True)      # refuse to start a job over an SD print

    def _start_tasks(self) -> None:
        self._tasks = [asyncio.create_task(self._sender(), name="marlin-sender"),
                       asyncio.create_task(self._watchdog(), name="marlin-watchdog"),
                       asyncio.create_task(self._poller(), name="marlin-poller")]

    async def _close(self, message: str | None, *, polite: bool) -> None:
        if polite and self._ready and self._autoreport and not self._halted:
            try:
                await asyncio.wait_for(self.send("M155 S0", quiet=True), 2)
            except Exception:  # noqa: BLE001 - best effort on the way out
                pass
        self._ready = False
        self._closing = True
        try:
            tasks, self._tasks = self._tasks, []
            current = asyncio.current_task()
            for task in tasks:
                if task is not current:
                    task.cancel()
            await asyncio.gather(*(t for t in tasks if t is not current), return_exceptions=True)
            self._fail_all(PrinterError("The printer was disconnected"))
            self._generation += 1       # drop lines the old reader may still deliver
            transport, reader, tx = self._transport, self._reader, self._tx
            self._transport = self._reader = self._tx = None
            self._reader_stop.set()
            if transport is not None:
                await asyncio.get_running_loop().run_in_executor(None, _shutdown, transport, reader)
            if tx is not None:
                tx.shutdown(wait=False)
        finally:
            self._closing = False
            self._handshaking = False
        if message is not None:
            self._set_state(connected=False, state="offline", message=message, heating=False)

    def _transport_lost(self, gen: int, reason: str) -> None:
        if gen != self._generation or self._closing or not self._ready:
            return
        message = f"Lost the connection to the printer ({reason})"
        log.warning(message)
        self._ready = False
        self._fail_all(PrinterError(message))
        self.on_error(message, True)
        self._spawn(self._drop(gen, message))

    async def _drop(self, gen: int, message: str) -> None:
        async with self._get_lock():
            if gen == self._generation:
                await self._close(message, polite=False)

    # ------------------------------------------------------------------ sending
    def _enqueue(self, text: str, *, quiet: bool = False, front: bool = False) -> asyncio.Future:
        fut = asyncio.get_running_loop().create_future()
        cmd = _Command(text=text, code=code(text), future=fut, quiet=quiet)
        if front:
            self._pending.appendleft(cmd)
        else:
            self._pending.append(cmd)
        if self._wakeup is not None:
            self._wakeup.set()
        return fut

    async def _sender(self) -> None:
        while True:
            if not self._pending:
                self._wakeup.clear()
                await self._wakeup.wait()
                continue
            cmd = self._pending.popleft()
            if cmd.future.done():
                continue                # the caller gave up before it went out
            if self._halted and cmd.code != "M999":
                cmd.future.set_exception(PrinterError(self.status.message or "The printer stopped"))
                continue
            n = self._next_n
            self._next_n += 1
            data = frame(n, cmd.text)
            self._history[n] = data
            self._history.pop(n - self.history_size, None)
            cmd.n = n
            cmd.sent_at = self._last_progress = time.monotonic()
            self._inflight = cmd
            self._track(cmd)
            if not cmd.quiet:
                self.on_log("tx", cmd.text)
            try:
                await self._write(data)
            except Exception as exc:  # noqa: BLE001 - the port is gone
                self._transport_lost(self._generation, f"write failed: {exc}")
                return
            await cmd.acked.wait()
            if cmd.ok:
                self._after(cmd)

    async def _write(self, data: bytes) -> None:
        transport, tx = self._transport, self._tx
        if transport is None or tx is None:
            raise PrinterError("The printer is not connected", 409)
        await asyncio.get_running_loop().run_in_executor(tx, transport.write, data)

    def _spawn_write(self, data: bytes) -> None:
        transport, tx, loop = self._transport, self._tx, self._loop
        if transport is None or tx is None or loop is None:
            return
        gen = self._generation
        fut = loop.run_in_executor(tx, transport.write, data)
        fut.add_done_callback(lambda f: self._write_done(gen, f))

    def _write_done(self, gen: int, fut: asyncio.Future) -> None:
        if not fut.cancelled() and fut.exception() is not None:
            self._transport_lost(gen, f"write failed: {fut.exception()}")

    def _track(self, cmd: _Command) -> None:
        """Follow the modal state the command sets, before the firmware runs it."""
        m = self.motion
        m.apply(cmd.text)
        st = self.status
        word = cmd.code
        if word in ("M104", "M109"):
            st.temps["hotend"].target = m.hotend_target
        elif word in ("M140", "M190"):
            st.temps["bed"].target = m.bed_target
        elif word in ("M141", "M191"):
            st.temps.setdefault("chamber", Temp()).target = m.chamber_target
        st.heating = word in HEAT_WAIT
        st.fan_percent = m.fan_percent
        st.speed_percent = m.speed_factor
        st.flow_percent = m.flow_factor
        st.position = m.position
        self._changed()

    def _after(self, cmd: _Command) -> None:
        if cmd.code in HEAT_WAIT and self.status.heating:
            self.status.heating = False
            self._changed()
        if cmd.code in REREAD_POSITION and not self._halted:
            self._enqueue("M114", quiet=True, front=True).add_done_callback(_consume)
        if cmd.code == "M999" and self._halted:
            self._halted = False
            self._set_state(state="idle", message="Firmware restarted (M999)")

    def _finish(self, cmd: _Command) -> None:
        cmd.ok = True
        cmd.acked.set()
        if not cmd.future.done():
            cmd.future.set_result(cmd.responses)

    def _fail_all(self, exc: Exception) -> None:
        waiting = [self._inflight] if self._inflight is not None else []
        waiting += list(self._pending)
        self._inflight = None
        self._pending.clear()
        self._resend.clear()
        self._resend_ok_pending = False
        for cmd in waiting:
            cmd.acked.set()
            if not cmd.future.done():
                cmd.future.set_exception(exc)

    # ------------------------------------------------------------------ receiving
    def _read_loop(self, transport: Transport, stop: threading.Event, gen: int) -> None:
        loop = self._loop
        pending = b""
        while not stop.is_set():
            try:
                chunk = transport.readline()
            except Exception as exc:  # noqa: BLE001 - the port is gone
                if not stop.is_set():
                    self._post(loop, self._transport_lost, gen, str(exc) or type(exc).__name__)
                return
            if not chunk:
                continue
            pending += chunk
            if not pending.endswith(b"\n") and len(pending) < 4096:
                continue                # partial line after a read timeout
            line = pending.decode("utf-8", "replace").strip()
            pending = b""
            if line:
                self._post(loop, self._handle_line, gen, line)

    @staticmethod
    def _post(loop: asyncio.AbstractEventLoop, fn: Callable, *args: Any) -> None:
        try:
            loop.call_soon_threadsafe(fn, *args)
        except RuntimeError:            # the loop closed during shutdown
            pass

    def _handle_line(self, gen: int, line: str) -> None:
        if gen != self._generation:
            return
        now = time.monotonic()
        self._last_rx = now
        low = line.lower()
        is_ok = bool(_OK.match(line))
        inflight = self._inflight
        temps = parse_temps(line)
        if temps:
            self._update_temps(temps, now)
        busy = low.startswith(("echo:busy", "busy:"))
        if not (busy or (temps and not is_ok) or (is_ok and inflight is not None and inflight.quiet)):
            self.on_log("rx", line)
        if is_ok:
            self._on_ok(now, line)
            return
        if inflight is not None:
            inflight.responses.append(line)
        m = _RESEND.match(line)
        if m:
            self._on_resend(int(m.group(1)), expects_ok=low.startswith("resend"))
        elif low.startswith("error") or line.startswith("!!"):
            self._on_error_line(line)
        elif busy:
            self._last_progress = now
            if "paused for" in low:
                self._set_message("Waiting for input on the printer")
        elif low == "wait":
            self._on_wait(now)
        elif low == "start":
            self._on_restart()
        elif line.startswith("//action:"):
            self._on_host_action(line[len("//action:"):].strip())
        elif "FIRMWARE_NAME:" in line:
            self.firmware_info = parse_firmware_info(line)
            self.status.firmware = self.firmware_info.get("FIRMWARE_NAME", "")
            self._changed()
        elif (cap := parse_capability(line)) is not None:
            self.status.capabilities[cap[0]] = cap[1]
        elif (position := parse_position(line)) is not None:
            self._update_position(position)
        elif (sd := _SD.search(line)) is not None or "not sd printing" in low:
            printing = sd is not None and int(sd.group(1)) < int(sd.group(2))
            if printing != self.status.sd_printing:
                self.status.sd_printing = printing
                self._changed()
        elif low.startswith("echo:") and not temps:
            if self._handshaking and "unknown command" in low and "m110" not in low:
                self._handshake_rejected = True     # noise left on the port mangled our M110: send it again
            text = line[5:].strip()
            if text and not text.startswith((";", "G", "M")):   # skip M503-style settings dumps
                self._set_message(text)

    def _on_ok(self, now: float, line: str = "ok") -> None:
        self._last_progress = now
        self._timeouts = 0
        if self._handshaking:
            if self._handshake_ok is not None:
                self._handshake_ok.set()
            return
        if self._resend_ok_pending:     # the ok after "Resend:" belongs to the request
            self._resend_ok_pending = False
            if self._resend:
                self._retransmit()
            return
        if self._resend:
            self._retransmit()
            return
        cmd = self._inflight
        if cmd is not None:
            if len(line) > 2:           # "ok T:..." carries the answer itself
                cmd.responses.append(line)
            self._inflight = None
            self._finish(cmd)

    def _on_resend(self, n: int, *, expects_ok: bool) -> None:
        self._last_progress = time.monotonic()
        if self._handshaking:
            self._handshake_rejected = True
            return
        last = self._next_n - 1
        if n == last + 1:
            return                      # the firmware has every line we sent; the next ok is ordinary
        cmd = self._inflight
        if n > last + 1:
            # the firmware counts further than we do: renumber the waiting line to what it expects
            if cmd is None:
                self._next_n = n
                return
            cmd.n = n
            self._history[n] = frame(n, cmd.text)
            self._next_n = n + 1
            self._resend = collections.deque([n])
        elif n not in self._history or last - n >= MAX_RESEND_DEPTH:
            self._fatal(f"The printer asked to repeat line {n}, which is no longer available; reconnect it")
            return
        else:
            self._resend = collections.deque(range(n, last + 1))
        log.info("printer asked to resend from line %d", n)
        if expects_ok:
            self._resend_ok_pending = True
        else:
            self._retransmit()

    def _retransmit(self) -> None:
        n = self._resend.popleft()
        data = self._history.get(n)
        if data is None:
            self._fatal(f"The printer asked to repeat line {n}, which is no longer available; reconnect it")
            return
        self._last_progress = time.monotonic()
        self.on_log("tx", f"{clean(data.decode('ascii', 'replace'))} (resend)")
        self._spawn_write(data)

    def _on_error_line(self, line: str) -> None:
        if line.lower().startswith("error"):
            text = line.split(":", 1)[1].strip() if ":" in line else line[5:].strip()
        else:
            text = line.lstrip("!").strip()
        kind = classify_error(text)
        if kind == "comm":
            if self._handshaking:
                self._handshake_rejected = True
            log.debug("transmission error reported: %s", text)
        elif kind == "fatal":
            self._fatal(describe_error(text))
        else:
            log.warning("printer error: %s", text)
            self._set_message(text)
            self.on_error(text, False)

    def _fatal(self, message: str) -> None:
        if self._halted:
            log.warning("printer: %s", message)
            return
        log.error("printer stopped: %s", message)
        self._halted = True
        self._set_state(state="error", message=message, heating=False)
        self._fail_all(PrinterError(message))
        self.on_error(message, True)

    def _on_wait(self, now: float) -> None:
        """Firmwares that say `wait` when their queue is empty: a line still waiting for its ok
        was lost or its ok was, so do not sit out the whole timeout."""
        cmd = self._inflight
        if (cmd is not None and cmd.code not in LONG_RUNNING and now - cmd.sent_at > 1.0
                and now - self._last_provoke > 1.0):
            self._provoke(now, "the printer is idle while a line waits for its ok")

    def _on_restart(self) -> None:
        if self._handshaking or not self._ready:
            return
        message = "The printer restarted"
        log.warning(message)
        self._fail_all(PrinterError(message))
        self._next_n = 1
        self._history.clear()
        self._autoreport = False
        self._halted = False
        self.motion = MotionState()
        st = self.status
        st.position = None
        st.heating = st.sd_printing = False
        for temp in st.temps.values():
            temp.target = 0.0
        self._set_state(state="idle", message=message)
        self.on_error(message, True)
        self._spawn(self._initialize_after_restart())

    async def _initialize_after_restart(self) -> None:
        await asyncio.sleep(2.0)        # let the firmware finish booting
        try:
            await self._initialize()
        except PrinterError as exc:
            log.warning("printer setup after its restart failed: %s", exc)

    def _on_host_action(self, action: str) -> None:
        word, _, rest = action.partition(" ")
        word = word.lower()
        if word == "pause":
            self.on_action("pause")
        elif word == "resume":
            self.on_action("resume")
        elif word == "cancel":
            self.on_action("cancel")
        elif word == "out_of_filament":
            self.on_action("filament")
        elif word in ("paused", "resumed", "notification"):
            self._set_message(rest.strip() or f"Printer {word}")
        elif word == "disconnect":
            self._spawn(self.disconnect())

    def _update_temps(self, temps: dict[str, tuple[float, float | None]], now: float) -> None:
        for key, (actual, target) in temps.items():
            temp = self.status.temps.setdefault(key, Temp())
            temp.actual = actual
            if target is not None:
                temp.target = target
        self._last_temp = now
        self._changed()

    def _update_position(self, pos: dict[str, float]) -> None:
        m = self.motion
        m.x, m.y, m.z = pos["x"], pos["y"], pos["z"]
        if "e" in pos:
            m.e = pos["e"]
        self.status.position = m.position
        self._changed()

    # ------------------------------------------------------------------ background tasks
    async def _watchdog(self) -> None:
        while True:
            await asyncio.sleep(0.5)
            cmd = self._inflight
            if cmd is None or self._halted:
                continue
            now = time.monotonic()
            if cmd.code in LONG_RUNNING:
                limit = self.heat_silent_timeout if cmd.code in HEAT_WAIT else self.silent_timeout
                if now - max(self._last_rx, self._last_provoke) > limit:
                    self._provoke(now, f"nothing heard from the printer for {limit:g}s")
            elif now - self._last_progress > self.ok_timeout:
                self._provoke(now, f"no ok from the printer for {self.ok_timeout:g}s")

    def _provoke(self, now: float, why: str) -> None:
        self._timeouts += 1
        if self._timeouts > self.max_timeouts:
            self.comms_lost = True   # the manager reconnects by itself when no print is running
            self._fatal("The printer stopped responding")
            return
        log.warning("%s; sending M105", why)
        self._last_provoke = self._last_progress = now
        self.on_log("tx", "M105")
        self._spawn_write(b"M105\n")

    async def _poller(self) -> None:
        while True:
            await asyncio.sleep(self.poll_interval)
            if self._halted or not self.status.connected or self._poll_busy:
                continue
            cmd = self._inflight
            if cmd is not None and cmd.code in LONG_RUNNING:
                continue
            if not self._autoreport and time.monotonic() - self._last_temp >= self.poll_interval * 0.9:
                self._poll("M105")
            elif self.status.sd_printing:
                self._poll("M27")

    def _poll(self, text: str) -> None:
        self._poll_busy = True
        self._enqueue(text, quiet=True).add_done_callback(self._poll_done)

    def _poll_done(self, fut: asyncio.Future) -> None:
        self._poll_busy = False
        _consume(fut)

    # ------------------------------------------------------------------ helpers
    def _get_lock(self) -> asyncio.Lock:
        if self._lock is None:
            self._lock = asyncio.Lock()
        return self._lock

    def _spawn(self, coro: Coroutine) -> None:
        task = asyncio.get_running_loop().create_task(coro)
        self._background.add(task)
        task.add_done_callback(self._background_done)

    def _background_done(self, task: asyncio.Task) -> None:
        self._background.discard(task)
        if not task.cancelled() and task.exception() is not None:
            log.error("printer background task failed", exc_info=task.exception())

    def _set_state(self, **fields: Any) -> None:
        for key, value in fields.items():
            setattr(self.status, key, value)
        self._changed()

    def _set_message(self, text: str) -> None:
        if text and self.status.state != "error":
            self.status.message = text[:300]
            self._changed()
