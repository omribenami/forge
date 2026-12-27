"""NASA 3D Resources (public GitHub repository, no key): printable spacecraft, landing sites, tools.

The file list is read once a day from GitHub's tree API and searched here."""
from __future__ import annotations

import hashlib
import posixpath
import time
from urllib.parse import quote

import httpx

from ..errors import NotFound
from .base import SourceError, hit, is_model_name, pick, words

TREE = "https://api.github.com/repos/nasa/NASA-3D-Resources/git/trees/master?recursive=1"
RAW = "https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/"
SITE = "https://github.com/nasa/NASA-3D-Resources/tree/master/"
KEEP_S = 24 * 3600.0


def folder_id(folder: str) -> str:
    return hashlib.sha256(folder.encode()).hexdigest()[:12]


class Nasa:
    """A model is one folder of the repository; its id is a hash of the folder's path."""
    name = "nasa"

    def __init__(self, config, client: httpx.AsyncClient):
        self.config = config
        self.client = client
        self._folders: dict[str, list[dict]] = {}
        self._read_at = float("-inf")

    @property
    def available(self) -> bool:
        return True

    async def _models(self) -> dict[str, list[dict]]:
        if self._folders and time.monotonic() - self._read_at < KEEP_S:
            return self._folders
        try:
            r = await self.client.get(TREE, headers={"accept": "application/vnd.github+json"})
        except httpx.HTTPError as exc:
            raise SourceError(f"NASA 3D Resources unreachable: {type(exc).__name__}") from exc
        if r.status_code >= 400:
            raise SourceError(f"NASA 3D Resources HTTP {r.status_code}")
        folders: dict[str, list[dict]] = {}
        pictures: dict[str, str] = {}
        for item in r.json().get("tree") or []:
            path = str(item.get("path") or "")
            folder = posixpath.dirname(path)
            if is_model_name(path) and folder:
                folders.setdefault(folder, []).append({"path": path, "size": item.get("size")})
            elif path.lower().endswith((".png", ".jpg", ".jpeg")):
                pictures.setdefault(folder, path)
        for folder, files in folders.items():
            files[0]["picture"] = pictures.get(folder, "")
        self._folders, self._read_at = folders, time.monotonic()
        return folders

    def _hit(self, folder: str, files: list[dict]) -> dict:
        picture = files[0].get("picture")
        return hit("nasa", folder_id(folder), posixpath.basename(folder), "NASA", RAW + quote(picture) if picture else "",
                   SITE + quote(folder), license="NASA media, free to use",
                   summary=f"{len(files)} model file(s), {posixpath.dirname(folder) or 'NASA 3D Resources'}")

    async def search(self, q: str, limit: int = 20) -> list[dict]:
        wanted = words(q)
        if not wanted:
            return []
        found = [(folder, files) for folder, files in (await self._models()).items()
                 if wanted <= words(posixpath.basename(folder) + " " + " ".join(
                     posixpath.basename(f["path"]) for f in files) + " nasa")]
        return [self._hit(folder, files) for folder, files in found[:limit]]

    async def _folder(self, id: str) -> tuple[str, list[dict]]:
        for folder, files in (await self._models()).items():
            if folder_id(folder) == str(id):
                return folder, files
        raise NotFound("NASA 3D Resources: not found")

    async def detail(self, id: str) -> dict:
        folder, files = await self._folder(id)
        d = self._hit(folder, files)
        d["description"] = d["summary"]
        d["images"] = [d["thumbnail"]] if d["thumbnail"] else []
        d["files"] = [{"index": k, "name": posixpath.basename(f["path"]), "size": f["size"], "supported": True}
                      for k, f in enumerate(files)]
        return d

    async def file_link(self, id: str, file_index: int | None) -> tuple[str, str, dict, list[str]]:
        folder, files = await self._folder(id)
        names = [posixpath.basename(f["path"]) for f in files]
        k = pick(names, file_index)
        d = self._hit(folder, files)
        info = {"title": d["title"], "author": d["author"], "license": d["license"], "description": d["summary"],
                "source_url": d["url"], "source_id": folder_id(folder)}
        return RAW + quote(files[k]["path"]), names[k], info, names

    def download_headers(self) -> dict:
        return {}
