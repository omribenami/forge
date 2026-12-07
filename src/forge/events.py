"""In-process event bus. Every component publishes here; the WebSocket endpoint and any other
subscriber (watchdog, notifiers) read from it. Frames: {"type", "data", "ts"}."""
from __future__ import annotations

import asyncio
import collections
import logging
import time
from typing import Any, Callable

log = logging.getLogger(__name__)


class EventBus:
    def __init__(self, history: int = 200):
        self._queues: set[asyncio.Queue] = set()
        self._listeners: list[Callable[[dict], Any]] = []
        self.recent: collections.deque[dict] = collections.deque(maxlen=history)

    def publish(self, type: str, data: Any = None) -> dict:
        """Thread-safe enough for asyncio code; from other threads use publish_threadsafe."""
        frame = {"type": type, "data": data if data is not None else {}, "ts": time.time()}
        if type not in ("printer.state", "printer.log"):
            self.recent.append(frame)
        for q in list(self._queues):
            try:
                q.put_nowait(frame)
            except asyncio.QueueFull:
                # slow client: drop its oldest frame rather than block the printer loop
                try:
                    q.get_nowait()
                    q.put_nowait(frame)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass
        for fn in list(self._listeners):
            try:
                result = fn(frame)
                if asyncio.iscoroutine(result):
                    asyncio.ensure_future(result)
            except Exception:  # noqa: BLE001
                log.exception("event listener failed for %s", type)
        return frame

    def publish_threadsafe(self, loop: asyncio.AbstractEventLoop, type: str, data: Any = None) -> None:
        loop.call_soon_threadsafe(self.publish, type, data)

    def subscribe(self, maxsize: int = 500) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=maxsize)
        self._queues.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._queues.discard(q)

    def listen(self, fn: Callable[[dict], Any]) -> Callable[[], None]:
        """Call fn(frame) for every event (sync or async fn). Returns an unsubscribe function."""
        self._listeners.append(fn)
        return lambda: self._listeners.remove(fn) if fn in self._listeners else None
