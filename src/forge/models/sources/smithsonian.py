"""Smithsonian 3D (public API, no key): scans of museum objects.

A model is one package; its printable downloads are STL files and zips with an OBJ."""
from __future__ import annotations

import asyncio
import posixpath
import re
from urllib.parse import urlparse

import httpx

from ..errors import NotFound
from .base import MAX_DOWNLOAD, SourceError, hit, pick, words

API = "https://3d-api.si.edu/api/v1.0/content/file/search"
SITE = "https://3d.si.edu/object/3d/"
_PACKAGE = re.compile(r"^3d_package:([0-9a-f-]{36})$")
_ORDER = {"water_tight": 0, "medium_resolution": 1, "low_resolution": 2, "full_resolution": 3}


def _printable(content: dict) -> bool:
    kind, model = str(content.get("file_type") or "").lower(), str(content.get("model_type") or "").lower()
    if (content.get("file_size") or 0) > MAX_DOWNLOAD:
        return False
    return kind == "stl" or (kind == "zip" and model in ("obj", "stl"))


class Smithsonian:
    name = "smithsonian"
    one_object = True
    patience_s = 3.0  # its search takes 3-10 s (measured 2026-12-26)

    def __init__(self, config, client: httpx.AsyncClient):
        self.config = config
        self.client = client

    @property
    def available(self) -> bool:
        return True

    async def _packages(self, params: dict) -> dict[str, dict]:
        """{package id: {title, files, thumbnail}} of the packages with something to print."""
        try:
            r = await self.client.get(API, params=params, headers={"accept": "application/json"})
        except httpx.HTTPError as exc:
            raise SourceError(f"Smithsonian unreachable: {type(exc).__name__}") from exc
        if r.status_code >= 400:
            raise SourceError(f"Smithsonian HTTP {r.status_code}")
        try:
            rows = r.json().get("rows") or []
        except (ValueError, AttributeError) as exc:
            raise SourceError("Smithsonian returned invalid JSON") from exc
        found: dict[str, dict] = {}
        for row in rows:
            content = row.get("content") if isinstance(row, dict) else None
            m = _PACKAGE.match(str(content.get("model_url") or "")) if isinstance(content, dict) else None
            if not m:
                continue
            package = found.setdefault(m.group(1), {"title": row.get("title") or "", "files": [], "thumbnail": ""})
            if _printable(content):
                package["files"].append(content)
            elif content.get("file_type") == "jpg" and content.get("quality") in ("Thumb", "Low"):
                package["thumbnail"] = package["thumbnail"] or content.get("uri") or ""
        for package in found.values():
            package["files"].sort(key=lambda c: _ORDER.get(str(c.get("quality") or "").lower(), 2))
        return {k: v for k, v in found.items() if v["files"]}

    def _hit(self, id: str, package: dict) -> dict:
        return hit("smithsonian", id, package["title"], "Smithsonian Institution", package["thumbnail"], SITE + id,
                   license="See the object's page", summary="3D scan of a museum object")

    async def search(self, q: str, limit: int = 20) -> list[dict]:
        found: dict[str, dict] = {}
        wanted = words(q)
        # Its search answers "wall mount" with a plow: every word of a phrase must be in the title.
        # One word is left to it: its mammoth is titled "Mammuthus primigenius".
        for packages in await asyncio.gather(*(self._packages({"q": q, "file_type": kind, "rows": 60})
                                               for kind in ("stl", "zip"))):
            for id, package in packages.items():
                if len(wanted) == 1 or wanted <= words(package["title"]):
                    found.setdefault(id, package)
        return [self._hit(id, package) for id, package in list(found.items())[:limit]]

    async def _package(self, id: str) -> dict:
        if not _PACKAGE.match(f"3d_package:{id}"):
            raise NotFound("Smithsonian: not found")
        package = (await self._packages({"model_url": f"3d_package:{id}", "rows": 100})).get(id)
        if not package:
            raise NotFound("Smithsonian: nothing to print there")
        return package

    @staticmethod
    def _name(content: dict) -> str:
        return posixpath.basename(urlparse(str(content.get("uri") or "")).path)

    async def detail(self, id: str) -> dict:
        package = await self._package(id)
        d = self._hit(id, package)
        d["description"] = d["summary"]
        d["images"] = [d["thumbnail"]] if d["thumbnail"] else []
        d["files"] = [{"index": k, "name": self._name(c), "size": c.get("file_size"), "supported": True}
                      for k, c in enumerate(package["files"])]
        return d

    async def file_link(self, id: str, file_index: int | None) -> tuple[str, str, dict, list[str]]:
        package = await self._package(id)
        names = [self._name(c) for c in package["files"]]
        k = pick(names, 0 if file_index is None else file_index)
        d = self._hit(id, package)
        info = {"title": d["title"] or names[k], "author": d["author"], "license": d["license"],
                "description": d["summary"], "source_url": d["url"], "source_id": id}
        return package["files"][k]["uri"], names[k], info, names

    def download_headers(self) -> dict:
        return {}
