"""Thingiverse REST API (bearer app token from config.sources.thingiverse_token_file)."""
from __future__ import annotations

from urllib.parse import quote

import httpx

from ..errors import NotFound, Unavailable
from .base import Recent, SourceError, html_to_text, hit, is_model_name, pick

API = "https://api.thingiverse.com"


def _license(v) -> str:
    return v if isinstance(v, str) else ""


class Thingiverse:
    name = "thingiverse"

    def __init__(self, config, client: httpx.AsyncClient):
        self.config = config
        self.client = client
        self._recent = Recent()

    @property
    def token(self) -> str:
        return self.config.secret(self.config.sources.thingiverse_token_file)

    @property
    def available(self) -> bool:
        return bool(self.token)

    def _headers(self) -> dict:
        token = self.token
        if not token:
            raise Unavailable("Thingiverse is not configured (sources.thingiverse_token_file)")
        return {"authorization": f"Bearer {token}", "accept": "application/json"}

    async def _get(self, path: str, params: dict | None = None):
        try:
            r = await self.client.get(API + path, params=params, headers=self._headers())
        except httpx.HTTPError as exc:
            raise SourceError(f"Thingiverse unreachable: {type(exc).__name__}") from exc
        if r.status_code == 404:
            raise NotFound("Thingiverse: not found")
        if r.status_code in (401, 403):
            raise SourceError("Thingiverse rejected the token")
        if r.status_code >= 400:
            raise SourceError(f"Thingiverse HTTP {r.status_code}")
        try:
            return r.json()
        except ValueError as exc:
            raise SourceError("Thingiverse returned invalid JSON") from exc

    def _hit(self, t: dict) -> dict:
        return hit("thingiverse", t.get("id"), t.get("name"), (t.get("creator") or {}).get("name"),
                   t.get("preview_image") or t.get("thumbnail"),
                   t.get("public_url") or f"https://www.thingiverse.com/thing:{t.get('id')}",
                   t.get("like_count"), t.get("download_count"), _license(t.get("license")),
                   html_to_text(t.get("description"), 400))

    async def search(self, q: str, limit: int = 20) -> list[dict]:
        data = await self._get(f"/search/{quote(q, safe='')}",
                               {"type": "things", "per_page": max(1, min(limit, 100)), "page": 1, "sort": "relevant"})
        items = data.get("hits", []) if isinstance(data, dict) else data
        return [self._hit(t) for t in items or [] if isinstance(t, dict) and t.get("id")]

    async def detail(self, id: str) -> dict:
        t = await self._get(f"/things/{int(id)}")
        files = await self._get(f"/things/{int(id)}/files")
        d = self._hit(t)
        d["description"] = html_to_text(t.get("description_html") or t.get("description"))
        try:
            imgs = await self._get(f"/things/{int(id)}/images")
        except SourceError:
            imgs = []
        d["images"] = []
        for im in imgs if isinstance(imgs, list) else []:
            sizes = {(s.get("type"), s.get("size")): s.get("url") for s in im.get("sizes") or []}
            url = sizes.get(("display", "large")) or sizes.get(("preview", "featured")) or im.get("url")
            if url:
                d["images"].append(url)
        d["files"] = [{"index": k, "name": f.get("name") or f"file-{k}", "size": f.get("size"),
                       "supported": is_model_name(f.get("name") or ""), "_id": f.get("id"),
                       "_url": f.get("download_url")}
                      for k, f in enumerate(files if isinstance(files, list) else [])]
        return d

    async def file_link(self, id: str, file_index: int | None) -> tuple[str, str, dict, list[str]]:
        d = await self._recent.get(str(id), self.detail)
        names = [f["name"] for f in d["files"]]
        k = pick(names, file_index)
        f = d["files"][k]
        url = f.get("_url") or f"{API}/files/{f['_id']}/download"
        info = {"title": d["title"] or names[k], "author": d["author"], "license": d["license"],
                "description": d["description"][:2000], "source_url": d["url"], "source_id": str(id)}
        return url, names[k], info, names

    def download_headers(self) -> dict:
        return {"authorization": f"Bearer {self.token}"}
