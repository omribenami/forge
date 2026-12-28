"""MyMiniFactory API v2 (API key from config.sources.myminifactory_key_file). Search and detail
work with the key; downloads only for files the API exposes a download URL for."""
from __future__ import annotations

import httpx

from ..errors import NotFound, Unavailable
from .base import Recent, SourceError, html_to_text, hit, is_model_name, pick

API = "https://www.myminifactory.com/api/v2"


def _image(item: dict) -> str:
    for im in item.get("images") or []:
        for key in ("thumbnail", "standard", "original"):
            url = (im.get(key) or {}).get("url") if isinstance(im.get(key), dict) else None
            if url:
                return url
    return ""


def _license(item: dict) -> str:
    lic = item.get("license") or item.get("licenses")
    if isinstance(lic, str):
        return lic
    if isinstance(lic, list) and lic:
        first = lic[0]
        if isinstance(first, dict):
            return first.get("value") or first.get("type") or ""
        return str(first)
    return ""


class MyMiniFactory:
    name = "myminifactory"

    def __init__(self, config, client: httpx.AsyncClient):
        self.config = config
        self.client = client
        self._recent = Recent()

    @property
    def key(self) -> str:
        return self.config.secret(self.config.sources.myminifactory_key_file)

    @property
    def available(self) -> bool:
        return bool(self.key)

    async def _get(self, path: str, params: dict | None = None) -> dict:
        key = self.key
        if not key:
            raise Unavailable("MyMiniFactory is not configured (sources.myminifactory_key_file)")
        try:
            r = await self.client.get(API + path, params={**(params or {}), "key": key},
                                      headers={"accept": "application/json"})
        except httpx.HTTPError as exc:
            raise SourceError(f"MyMiniFactory unreachable: {type(exc).__name__}") from exc
        if r.status_code == 404:
            raise NotFound("MyMiniFactory: not found")
        if r.status_code >= 400:
            raise SourceError(f"MyMiniFactory HTTP {r.status_code}")
        try:
            return r.json()
        except ValueError as exc:
            raise SourceError("MyMiniFactory returned invalid JSON") from exc

    def _hit(self, it: dict) -> dict:
        designer = it.get("designer") or {}
        return hit("myminifactory", it.get("id"), it.get("name"), designer.get("name") or designer.get("username"),
                   _image(it), it.get("url") or f"https://www.myminifactory.com/object/{it.get('id')}",
                   it.get("likes"), it.get("downloads") or it.get("download_count"), _license(it),
                   html_to_text(it.get("description"), 400))

    async def search(self, q: str, limit: int = 20) -> list[dict]:
        data = await self._get("/search", {"q": q, "per_page": max(1, min(limit, 100)), "page": 1})
        return [self._hit(it) for it in data.get("items") or [] if isinstance(it, dict) and it.get("id")]

    async def detail(self, id: str) -> dict:
        it = await self._get(f"/objects/{int(id)}")
        d = self._hit(it)
        d["description"] = html_to_text(it.get("description_html") or it.get("description"))
        d["images"] = [u for u in ((im.get("standard") or {}).get("url") for im in it.get("images") or []
                                   if isinstance(im.get("standard"), dict)) if u]
        files = (it.get("files") or {}).get("items") if isinstance(it.get("files"), dict) else it.get("files")
        d["files"] = [{"index": k, "name": f.get("filename") or f.get("name") or f"file-{k}", "size": f.get("size"),
                       "supported": is_model_name(f.get("filename") or f.get("name") or ""),
                       "_url": f.get("download_url")}
                      for k, f in enumerate(files or []) if isinstance(f, dict)]
        return d

    async def file_link(self, id: str, file_index: int | None) -> tuple[str, str, dict, list[str]]:
        d = await self._recent.get(str(id), self.detail)
        names = [f["name"] for f in d["files"]]
        k = pick(names, file_index)
        url = d["files"][k].get("_url")
        if not url:
            raise SourceError("MyMiniFactory does not offer this file through its API; download it from "
                              f"{d['url']} and upload it")
        info = {"title": d["title"] or names[k], "author": d["author"], "license": d["license"],
                "description": d["description"][:2000], "source_url": d["url"], "source_id": str(id)}
        return url, names[k], info, names

    def download_headers(self) -> dict:
        return {}
