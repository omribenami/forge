"""Printables (public GraphQL API, no key needed).

Query shapes verified against https://api.printables.com/graphql/ (introspection is disabled):
`searchPrints2(query, limit, offset, ordering)`, `print(id)` with `stls { id name fileSize }`,
and the `getDownloadLink(id, printId, fileType: stl, source: model_detail)` mutation.
"""
from __future__ import annotations

import posixpath

import httpx

from ..errors import NotFound
from .base import Recent, SourceError, html_to_text, hit, is_model_name, pick

API = "https://api.printables.com/graphql/"
MEDIA = "https://media.printables.com/"
SITE = "https://www.printables.com"

SEARCH = """query Search($q: String!, $limit: Int, $offset: Int) {
  searchPrints2(query: $q, limit: $limit, offset: $offset, ordering: best_match) {
    totalCount
    items { id name slug summary likesCount downloadCount
            image { filePath } user { publicUsername } license { name } }
  }
}"""

DETAIL = """query Model($id: ID!) {
  print(id: $id) {
    id name slug summary description likesCount downloadCount datePublished
    user { publicUsername } license { name } images { filePath } tags { name }
    stls { id name fileSize }
  }
}"""

LINK = """mutation Link($id: ID!, $printId: ID!) {
  getDownloadLink(id: $id, printId: $printId, fileType: stl, source: model_detail) {
    ok errors { field messages } output { link }
  }
}"""


def thumb(file_path: str | None, size: str = "320x240") -> str:
    """Resized webp thumbnail URL of a Printables image path."""
    if not file_path:
        return ""
    d, name = posixpath.split(file_path)
    stem, ext = posixpath.splitext(name)
    ext = ext.lstrip(".").lower() or "jpg"
    return f"{MEDIA}{d}/thumbs/inside/{size}/{ext}/{stem}.webp"


def model_url(id, slug: str | None) -> str:
    return f"{SITE}/model/{id}-{slug}" if slug else f"{SITE}/model/{id}"


class Printables:
    name = "printables"

    def __init__(self, config, client: httpx.AsyncClient):
        self.config = config
        self.client = client
        self._recent = Recent()

    @property
    def available(self) -> bool:
        return True

    async def _gql(self, query: str, variables: dict) -> dict:
        try:
            r = await self.client.post(API, json={"query": query, "variables": variables},
                                       headers={"accept": "application/json"})
        except httpx.HTTPError as exc:
            raise SourceError(f"Printables unreachable: {type(exc).__name__}") from exc
        if r.status_code >= 400:
            raise SourceError(f"Printables HTTP {r.status_code}")
        try:
            body = r.json()
        except ValueError as exc:
            raise SourceError("Printables returned invalid JSON") from exc
        if body.get("errors") and not body.get("data"):
            raise SourceError("Printables: " + "; ".join(str(e.get("message")) for e in body["errors"])[:300])
        return body.get("data") or {}

    async def search(self, q: str, limit: int = 20) -> list[dict]:
        data = await self._gql(SEARCH, {"q": q, "limit": max(1, min(limit, 100)), "offset": 0})
        items = ((data.get("searchPrints2") or {}).get("items")) or []
        return [hit("printables", it["id"], it.get("name"), (it.get("user") or {}).get("publicUsername"),
                    thumb((it.get("image") or {}).get("filePath")), model_url(it["id"], it.get("slug")),
                    it.get("likesCount"), it.get("downloadCount"), (it.get("license") or {}).get("name"),
                    html_to_text(it.get("summary"), 400))
                for it in items if it and it.get("id")]

    async def _print(self, id: str) -> dict:
        data = await self._gql(DETAIL, {"id": str(id)})
        p = data.get("print")
        if not p:
            raise NotFound(f"Printables model {id} not found")
        return p

    async def detail(self, id: str) -> dict:
        p = await self._print(id)
        d = hit("printables", p["id"], p.get("name"), (p.get("user") or {}).get("publicUsername"),
                thumb(((p.get("images") or [{}])[0] or {}).get("filePath")), model_url(p["id"], p.get("slug")),
                p.get("likesCount"), p.get("downloadCount"), (p.get("license") or {}).get("name"),
                html_to_text(p.get("summary"), 400))
        d["description"] = html_to_text(p.get("description"))
        d["images"] = [thumb(i.get("filePath"), "1280x960") for i in (p.get("images") or []) if i and i.get("filePath")]
        d["tags"] = [t.get("name") for t in (p.get("tags") or []) if t and t.get("name")]
        d["files"] = [{"index": k, "name": f.get("name") or f"file-{k}", "size": f.get("fileSize"),
                       "supported": is_model_name(f.get("name") or "")}
                      for k, f in enumerate(p.get("stls") or [])]
        return d

    async def file_link(self, id: str, file_index: int | None) -> tuple[str, str, dict, list[str]]:
        """(download url, file name, model info, all file names)."""
        p = await self._recent.get(str(id), self._print)
        files = p.get("stls") or []
        names = [f.get("name") or "" for f in files]
        k = pick(names, file_index)
        data = await self._gql(LINK, {"id": str(files[k]["id"]), "printId": str(p["id"])})
        res = data.get("getDownloadLink") or {}
        link = (res.get("output") or {}).get("link")
        if not res.get("ok") or not link:
            msgs = "; ".join(m for e in (res.get("errors") or []) for m in (e.get("messages") or []))
            if "turnstile" in msgs:
                raise SourceError("Printables wants to see a person in a browser before it gives this file. "
                                  "Download it there and add the file to the library, or choose a model from another site")
            raise SourceError(f"Printables refused the download{': ' + msgs if msgs else ''}")
        info = {"title": p.get("name") or names[k], "author": (p.get("user") or {}).get("publicUsername") or "",
                "license": (p.get("license") or {}).get("name") or "",
                "description": html_to_text(p.get("summary") or p.get("description"), 2000),
                "source_url": model_url(p["id"], p.get("slug")), "source_id": str(p["id"])}
        return link, names[k], info, names

    def download_headers(self) -> dict:
        return {}
