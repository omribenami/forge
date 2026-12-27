"""MakerWorld (Bambu Lab): its public search and model pages. The files themselves are given only to
someone signed in on the site ("Please log in to download models"), so an import is refused with
that reason and the person downloads the file in a browser."""
from __future__ import annotations

import httpx

from ..errors import NotFound
from .base import SourceError, html_to_text, hit

API = "https://makerworld.com/api/v1"
SITE = "https://makerworld.com/en/models"


class MakerWorld:
    name = "makerworld"
    downloads = False            # only for someone signed in there

    def __init__(self, config, client: httpx.AsyncClient):
        self.config = config
        self.client = client

    @property
    def available(self) -> bool:
        return True

    async def _get(self, path: str, params: dict | None = None) -> dict:
        try:
            r = await self.client.get(API + path, params=params, headers={"accept": "application/json"})
        except httpx.HTTPError as exc:
            raise SourceError(f"MakerWorld unreachable: {type(exc).__name__}") from exc
        if r.status_code == 404:
            raise NotFound("MakerWorld: not found")
        if r.status_code >= 400:
            raise SourceError(f"MakerWorld HTTP {r.status_code}")
        try:
            data = r.json()
        except ValueError as exc:
            raise SourceError("MakerWorld returned invalid JSON") from exc
        return data if isinstance(data, dict) else {}

    def _hit(self, d: dict) -> dict:
        return hit("makerworld", d.get("id"), d.get("title"), (d.get("designCreator") or {}).get("name"),
                   d.get("cover") or d.get("coverUrl"), f"{SITE}/{d.get('id')}", d.get("likeCount"),
                   d.get("downloadCount"), d.get("license"), html_to_text(d.get("summary"), 400))

    async def search(self, q: str, limit: int = 20) -> list[dict]:
        data = await self._get("/search-service/select/design2", {"keyword": q, "limit": max(1, min(limit, 50))})
        return [self._hit(d) for d in data.get("hits") or [] if isinstance(d, dict) and d.get("id") and not d.get("nsfw")]

    async def detail(self, id: str) -> dict:
        d = await self._get(f"/design-service/design/{int(id)}")
        if not d.get("id"):
            raise NotFound("MakerWorld: not found")
        out = self._hit(d)
        out["description"] = html_to_text(d.get("summary"))
        pictures = (d.get("designExtension") or {}).get("design_pictures") or []
        out["images"] = [p["url"] for p in pictures if isinstance(p, dict) and p.get("url")]
        out["tags"] = [t for t in d.get("tags") or [] if isinstance(t, str)]
        out["files"] = []
        for k, i in enumerate(i for i in d.get("instances") or [] if isinstance(i, dict)):
            f3mf = (((i.get("extention") or {}).get("modelInfo") or {}).get("f3mf")) or {}
            out["files"].append({"index": k, "name": f"{i.get('title') or 'profile'}.3mf", "size": f3mf.get("size"),
                                 "supported": True})
        return out

    async def file_link(self, id: str, file_index: int | None) -> tuple[str, str, dict, list[str]]:
        raise SourceError(f"MakerWorld refused the download: it gives files only to someone signed in there. "
                          f"Download it in a browser from {SITE}/{int(id)} and upload the file")

    def download_headers(self) -> dict:
        return {}
