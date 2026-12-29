"""Physics of the Quest workshop, run here instead of in the headset: a slow device can only show it in slow
motion. One Node process per headset; this passes its orders and news on (web/src/physics/bench-node.ts)."""
from __future__ import annotations

import asyncio
import logging
import shutil

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from ..app import STATIC_DIR

router = APIRouter(prefix="/quest", tags=["quest"])
log = logging.getLogger(__name__)
PROGRAM = STATIC_DIR / "physics" / "bench-node.mjs"
MOST = 3                                    # headsets at a time
LINE = 64 << 20                             # the longest single piece of news


async def _news(process: asyncio.subprocess.Process, socket: WebSocket) -> None:
    while line := await process.stdout.readline():
        await socket.send_text(line.decode())


async def _orders(process: asyncio.subprocess.Process, socket: WebSocket) -> None:
    try:
        while True:
            process.stdin.write(await socket.receive_bytes())
            await process.stdin.drain()
    except (WebSocketDisconnect, ConnectionError, KeyError):
        pass


@router.websocket("/physics")
async def physics(socket: WebSocket) -> None:
    """Closes at once where it cannot run; the headset then does its own physics."""
    state = socket.app.state
    node, running = shutil.which("node"), getattr(state, "physics_running", 0)
    if not node or not PROGRAM.is_file() or running >= MOST:
        await socket.close()
        return
    state.physics_running = running + 1
    process = None
    try:
        await socket.accept()
        process = await asyncio.create_subprocess_exec(      # nothing of Forge's own environment
            node, str(PROGRAM), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, env={}, limit=LINE)
        log.info("physics for a headset runs here")
        tasks = [asyncio.create_task(_news(process, socket)), asyncio.create_task(_orders(process, socket))]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                task.cancel()
            results = await asyncio.gather(*tasks, return_exceptions=True)
        if tasks[0] in done:                # the program ended by itself, or its news could not be sent
            log.warning("physics for a headset ended: %s", results[0] or f"exit {process.returncode}")
            try:
                await socket.close(code=1011)
            except RuntimeError:            # closed already
                pass
    finally:
        state.physics_running -= 1
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()
