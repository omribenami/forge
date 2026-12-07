"""Push notifications for attention requests, from `config.notify`:

- webhook: POST JSON {event, attention, snapshot_url, answer_url, snapshot_b64} (the photo as
  base64 JPEG, so the receiver needs no access to Forge to show it). Optional bearer token.
- ntfy: the photo as an attachment, plus up to three action buttons that POST the answer back.
- homeassistant: notify.<service> with the photo url and actionable buttons whose action ids are
  "FORGE:<attention id>:<action>" (an HA automation forwards them to the answer url). Answered
  or expired requests clear the phone notification.

Sending is best effort: failures are logged (without urls or secrets) and never raised.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import urllib.parse
from typing import Any

import httpx

from ..config import Config, NotifierConfig

log = logging.getLogger(__name__)

NTFY_PRIORITY = {"print_failure": 5, "filament": 4, "needs_input": 4, "done": 3}
NTFY_TAGS = {"print_failure": "warning", "filament": "thread", "needs_input": "bell", "done": "white_check_mark"}
URGENT = ("print_failure", "filament", "needs_input")


def _header(text: str) -> str:
    """One-line header value; RFC 2047 encoded when not ASCII (ntfy decodes it)."""
    text = " ".join(str(text).split())
    try:
        text.encode("ascii")
        return text
    except UnicodeEncodeError:
        return "=?UTF-8?B?" + base64.b64encode(text.encode()).decode() + "?="


def _why(exc: BaseException) -> str:
    if isinstance(exc, httpx.HTTPStatusError):
        return f"HTTP {exc.response.status_code}"
    return type(exc).__name__


class Notifier:
    def __init__(self, config: Config, *, transport: httpx.AsyncBaseTransport | None = None, timeout: float = 10.0):
        self.config = config
        self.transport = transport
        self.timeout = timeout

    @property
    def public(self) -> str:
        return (self.config.public_url or "").rstrip("/")

    def absolute(self, path: str | None) -> str | None:
        if not path:
            return None
        return path if "://" in path else self.public + path

    def answer_url(self, attention_id: str, key: str = "") -> str:
        path = f"/api/attention/{urllib.parse.quote(attention_id, safe='')}/answer"
        return self.absolute(path + (f"?key={urllib.parse.quote(key, safe='')}" if key else "")) or path

    async def attention_new(self, attention: dict, snapshot: bytes | None = None, key: str = "") -> None:
        await self._fan_out("attention.new", attention, snapshot, key)

    async def attention_closed(self, attention: dict) -> None:
        await self._fan_out("attention.answered", attention, None, "")

    async def _fan_out(self, event: str, att: dict, snapshot: bytes | None, key: str) -> None:
        targets = list(self.config.notify)
        if not targets:
            return
        async with httpx.AsyncClient(transport=self.transport, timeout=self.timeout) as client:
            sends = [self._one(client, n, event, att, snapshot, key) for n in targets]
            await asyncio.gather(*sends)

    async def _one(self, client: httpx.AsyncClient, n: NotifierConfig, event: str, att: dict,
                   snapshot: bytes | None, key: str) -> None:
        try:
            if n.kind == "webhook":
                await self._webhook(client, n, event, att, snapshot, key)
            elif n.kind == "ntfy" and event == "attention.new":
                await self._ntfy(client, n, att, snapshot, key)
            elif n.kind == "homeassistant":
                await self._homeassistant(client, n, event, att)
        except Exception as exc:  # noqa: BLE001
            log.warning("notify %s (%s) failed: %s", n.kind, event, _why(exc))

    async def _webhook(self, client, n: NotifierConfig, event: str, att: dict, snapshot: bytes | None, key: str) -> None:
        if not n.url:
            raise ValueError("webhook notifier without url")
        body = {
            "event": event,
            "attention": att,
            "snapshot_url": self.absolute(att.get("snapshot_url")),
            "answer_url": self.answer_url(att["id"], key) if event == "attention.new" and att.get("options") else None,
            "snapshot_b64": base64.b64encode(snapshot).decode() if snapshot else None,
        }
        token = self.config.secret(n.token_file)
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        r = await client.post(n.url, json=body, headers=headers)
        r.raise_for_status()

    async def _ntfy(self, client, n: NotifierConfig, att: dict, snapshot: bytes | None, key: str) -> None:
        if not n.url or not n.topic:
            raise ValueError("ntfy notifier needs url and topic")
        kind = att.get("kind", "")
        headers = {"Title": _header(att.get("title", "Forge")), "Priority": str(NTFY_PRIORITY.get(kind, 3)),
                   "Tags": NTFY_TAGS.get(kind, "bell")}
        if self.public:
            headers["Click"] = self.public + "/"
            url = self.answer_url(att["id"], key)
            actions = [{"action": "http", "label": o["label"], "url": url, "method": "POST",
                        "headers": {"Content-Type": "application/json"},
                        "body": json.dumps({"action": o["action"], "by": "ntfy"}), "clear": True}
                       for o in att.get("options", [])[:3]]   # ntfy shows at most three
            if actions:
                headers["Actions"] = json.dumps(actions)
        token = self.config.secret(n.token_file)
        if token:
            headers["Authorization"] = f"Bearer {token}"
        target = f"{n.url.rstrip('/')}/{urllib.parse.quote(n.topic, safe='')}"
        if snapshot:
            headers["Filename"] = f"{att['id']}.jpg"
            headers["Message"] = _header(att.get("message", ""))
            r = await client.put(target, content=snapshot, headers=headers)
        else:
            r = await client.post(target, content=str(att.get("message", "")).encode(), headers=headers)
        r.raise_for_status()

    async def _homeassistant(self, client, n: NotifierConfig, event: str, att: dict) -> None:
        token = self.config.secret(n.token_file)
        if not n.url or not n.service or not token:
            raise ValueError("homeassistant notifier needs url, service and token_file")
        service = n.service.removeprefix("notify.")
        target = f"{n.url.rstrip('/')}/api/services/notify/{urllib.parse.quote(service, safe='')}"
        tag = f"forge-{att['id']}"
        body: dict[str, Any]
        if event != "attention.new":
            body = {"message": "clear_notification", "data": {"tag": tag}}
        else:
            data: dict[str, Any] = {"tag": tag, "group": "forge"}
            if self.public:
                data["url"] = data["clickAction"] = self.public + "/"
                image = self.absolute(att.get("snapshot_url"))
                if image:
                    data["image"] = image
            actions = [{"action": f"FORGE:{att['id']}:{o['action']}", "title": o["label"]}
                       for o in att.get("options", [])[:3]]
            if actions:
                data["actions"] = actions
            if att.get("kind") in URGENT:
                data.update(priority="high", ttl=0, push={"interruption-level": "time-sensitive"})
            body = {"title": att.get("title", "Forge"), "message": att.get("message", ""), "data": data}
        r = await client.post(target, json=body, headers={"Authorization": f"Bearer {token}"})
        r.raise_for_status()
