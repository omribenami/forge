"""LLM access over an OpenAI-compatible chat completions API (default: the Vercel AI Gateway).

    ai = AI(config)
    text = await ai.complete("system", "user")
    data = await ai.complete("system", "user", images=[jpeg_bytes], json_schema={...})  # -> dict

`ai.available` is False when no key is configured; callers degrade gracefully.
The key is read from config.ai.api_key_file / $FORGE_AI_API_KEY at call time and never logged.
"""
from __future__ import annotations

import base64
import json
import logging
import re
from typing import Any

import httpx

from .config import Config

log = logging.getLogger(__name__)


class AIError(RuntimeError):
    pass


class AI:
    def __init__(self, config: Config):
        self.config = config

    @property
    def _key(self) -> str:
        return self.config.secret(self.config.ai.api_key_file, self.config.ai.api_key_env)

    @property
    def available(self) -> bool:
        return bool(self._key)

    async def complete(
        self,
        system: str,
        user: str,
        *,
        images: list[bytes] | None = None,
        image_mime: str = "image/jpeg",
        json_schema: dict | None = None,
        model: str | None = None,
        max_tokens: int = 4000,
        temperature: float = 0.2,
        think: bool = True,
    ) -> Any:
        key = self._key
        if not key:
            raise AIError("no AI key configured")
        cfg = self.config.ai
        model = model or (cfg.vision_model if images else cfg.text_model)
        content: Any = user
        if images:
            content = [{"type": "text", "text": user}] + [
                {"type": "image_url",
                 "image_url": {"url": f"data:{image_mime};base64,{base64.b64encode(img).decode()}"}}
                for img in images
            ]
        sys_text = system
        if json_schema is not None:
            sys_text += ("\n\nReply with ONLY one JSON object (no prose, no code fence) matching this JSON schema:\n"
                         + json.dumps(json_schema))
        body = {
            "model": model,
            "messages": [{"role": "system", "content": sys_text}, {"role": "user", "content": content}],
            "max_tokens": max_tokens,
            "temperature": temperature,
        }
        if not think:               # someone is waiting: a reasoning model takes ten times as long
            body["reasoning"] = {"enabled": False}
        try:
            async with httpx.AsyncClient(timeout=cfg.timeout_s) as client:
                r = await client.post(cfg.base_url.rstrip("/") + "/chat/completions", json=body,
                                      headers={"Authorization": f"Bearer {key}"})
        except httpx.HTTPError as exc:
            raise AIError(f"AI request failed: {type(exc).__name__}") from exc
        if r.status_code >= 400:
            raise AIError(f"AI HTTP {r.status_code}: {r.text[:300]}")
        try:
            text = r.json()["choices"][0]["message"]["content"] or ""
        except (ValueError, KeyError, IndexError) as exc:
            raise AIError("AI reply had no content") from exc
        if json_schema is None:
            return text
        return parse_json(text)


def parse_json(text: str) -> dict:
    text = text.strip()
    m = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
    if m:
        text = m.group(1).strip()
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end < start:
        raise AIError("AI reply was not JSON")
    try:
        return json.loads(text[start:end + 1])
    except ValueError as exc:
        raise AIError("AI reply was not valid JSON") from exc
