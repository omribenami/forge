"""Model sources: search Printables / Thingiverse / MyMiniFactory / MakerWorld / NASA /
Smithsonian and download from them (MakerWorld: with a Bambu account from the config) or from
any URL (direct STL/3MF/OBJ, or a zip of them).

`search()` queries the configured sources concurrently with a per-source timeout and never fails
as a whole because one source failed; sources without credentials are skipped.
"""
from __future__ import annotations

import asyncio
import logging
import re
import zipfile
from pathlib import Path

import httpx

from ..errors import InvalidRequest, Unavailable
from .base import (MAX_DOWNLOAD, MAX_ZIP_TOTAL, USER_AGENT, Fetched, SourceError, download, extract_models, is_model_name,
                   pick, pick_all)
from .makerworld import MakerWorld
from .myminifactory import MyMiniFactory
from .nasa import Nasa
from .printables import Printables
from .smithsonian import Smithsonian
from .thingiverse import Thingiverse

log = logging.getLogger(__name__)

NAMES = ("printables", "thingiverse", "myminifactory", "makerworld", "nasa", "smithsonian")
_PAGE_URLS = (
    ("printables", re.compile(r"^https?://(?:www\.)?printables\.com/(?:[a-z]{2}/)?model/(\d+)", re.I)),
    ("thingiverse", re.compile(r"^https?://(?:www\.)?thingiverse\.com/thing:(\d+)", re.I)),
    ("myminifactory", re.compile(r"^https?://(?:www\.)?myminifactory\.com/object/(?:[\w-]*-)?(\d+)", re.I)),
    ("makerworld", re.compile(r"^https?://(?:www\.)?makerworld\.com/(?:[a-z]{2}(?:-[a-z]{2})?/)?models/(\d+)", re.I)),
)
# "nasa:1a2b3c4d5e6f": a search result where only a URL is taken.
_REFERENCE = re.compile(rf"^({'|'.join(NAMES)}):([\w-]{{1,64}})$")

__all__ = ["Sources", "Fetched", "SourceError", "NAMES", "extract_models", "unpack"]


class Sources:
    def __init__(self, config, transport: httpx.AsyncBaseTransport | None = None, timeout_s: float = 15.0):
        self.config = config
        self.timeout_s = timeout_s
        self._transport = transport
        self._client: httpx.AsyncClient | None = None
        self._sources = None

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(60.0, connect=10.0), follow_redirects=True, max_redirects=8,
                headers={"user-agent": USER_AGENT}, transport=self._transport)
            self._sources = None
        return self._client

    @property
    def sources(self) -> dict:
        client = self.client
        if self._sources is None:
            self._sources = {s.name: s for s in (Printables(self.config, client), Thingiverse(self.config, client),
                                                 MyMiniFactory(self.config, client), MakerWorld(self.config, client),
                                                 Nasa(self.config, client), Smithsonian(self.config, client))}
        return self._sources

    def get(self, name: str):
        src = self.sources.get(str(name).lower())
        if src is None:
            raise InvalidRequest(f"unknown source {name!r} (one of {', '.join(NAMES)})")
        if not src.available:
            raise Unavailable(f"{name} is not configured")
        return src

    def available(self) -> dict[str, bool]:
        return {n: s.available for n, s in self.sources.items()}

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def search(self, q: str, source: str = "all", limit: int = 20) -> list[dict]:
        q = (q or "").strip()
        if not q:
            raise InvalidRequest("search query is empty")
        limit = max(1, min(int(limit or 20), 100))
        if source and source != "all":
            src = self.get(source)
            try:
                return (await asyncio.wait_for(src.search(q, limit), self.timeout_s))[:limit]
            except asyncio.TimeoutError as exc:
                raise SourceError(f"{source} search timed out") from exc
        active = [s for s in self.sources.values() if s.available]

        async def one(s):
            try:
                # A slow site named by itself gets the full time; here it must not hold up the others.
                return await asyncio.wait_for(s.search(q, limit), min(self.timeout_s, getattr(s, "patience_s", 60)))
            except Exception as exc:  # noqa: BLE001 - one source failing never fails the search
                log.warning("search on %s failed: %s", s.name, exc)
                return []

        results = await asyncio.gather(*(one(s) for s in active))
        merged, seen = [], set()
        for row in range(max((len(r) for r in results), default=0)):  # interleave the sources
            for r in results:
                if row < len(r) and (r[row]["source"], r[row]["id"]) not in seen:
                    seen.add((r[row]["source"], r[row]["id"]))
                    merged.append(r[row])
        return merged[:limit]

    async def detail(self, source: str, id: str) -> dict:
        d = await self.get(source).detail(str(id))
        d["files"] = [{k: v for k, v in f.items() if not k.startswith("_")} for f in d.get("files", [])]
        return d

    async def fetch(self, source: str, id: str, file_index: int | None, dest_dir: Path) -> Fetched:
        """Download one model file of a source model into dest_dir."""
        src = self.get(source)
        url, name, info, names = await src.file_link(str(id), file_index)
        if not is_model_name(name) and not name.lower().endswith(".zip"):
            raise InvalidRequest(f"{name} is not an STL, 3MF or OBJ file")
        path, _ = await download(self.client, url, dest_dir, headers=src.download_headers())
        path, picked, inner = unpack(path, name, dest_dir / "unzipped")
        return Fetched(path=path, filename=picked, info={**info, "source": source},
                       others=inner + [n for n in names if n != name])

    async def fetch_all(self, source: str, id: str, dest_dir: Path) -> tuple[list[tuple[Path, str]], dict, list[str], list[str]]:
        """Download every file that belongs to the design:
        -> (files with their names, model info, names left out, names that could not be had)."""
        src = self.get(source)
        _, first, info, names = await src.file_link(str(id), None)
        # Smithsonian packages are one object in several resolutions: there the source's own choice counts.
        wanted = [names.index(first)] if getattr(src, "one_object", False) else pick_all(names)
        gate, budget = asyncio.Semaphore(4), [MAX_ZIP_TOTAL]

        async def one(k: int):
            async with gate:
                url, name, _, _ = await src.file_link(str(id), k)
                folder = dest_dir / str(k)
                path, _ = await download(self.client, url, folder, headers=src.download_headers())
                budget[0] -= path.stat().st_size
                if budget[0] < 0:
                    raise InvalidRequest(f"the files are too large together (limit {MAX_ZIP_TOTAL / 1e6:.0f} MB)")
                return await asyncio.to_thread(unpack_all, path, name, folder / "unzipped")

        got = await asyncio.gather(*(one(k) for k in wanted), return_exceptions=True)
        if len(wanted) == 1 and names[wanted[0]].lower().endswith(".3mf") and len(every := pick_all(names, project=False)) > 1:
            # A project holds all the parts. With fewer pieces than there are files it is only one of them.
            held = 0 if isinstance(got[0], BaseException) else await asyncio.to_thread(_pieces, *got[0][0])
            if held < len(every):
                rest = [k for k in every if k != wanted[0]]
                got += await asyncio.gather(*(one(k) for k in rest), return_exceptions=True)
                wanted = wanted + rest
        files = [f for g in got if not isinstance(g, BaseException) for f in g]
        failed = [(k, g) for k, g in zip(wanted, got) if isinstance(g, BaseException)]
        if not files or budget[0] < 0:
            raise failed[0][1]
        for k, exc in failed:
            log.warning("%s %s: %s not downloaded: %s", source, id, names[k], exc)
        return files, {**info, "source": source}, [n for i, n in enumerate(names) if i not in wanted], [names[k] for k, _ in failed]

    def page_source(self, url: str) -> tuple[str, str] | None:
        if m := _REFERENCE.match(url.strip()):
            return m.group(1), m.group(2)
        for name, rx in _PAGE_URLS:
            m = rx.match(url.strip())
            if m:
                return name, m.group(1)
        return None

    async def fetch_url(self, url: str, dest_dir: Path, file_index: int | None = None) -> Fetched:
        """Download a model (or zip of models) from a URL. Model pages of the known sites are
        routed to their source."""
        page = self.page_source(url)
        if page:
            return await self.fetch(page[0], page[1], file_index, dest_dir)
        path, name = await download(self.client, url, dest_dir, max_bytes=MAX_DOWNLOAD)
        path, name, others = unpack(path, name, dest_dir / "unzipped", file_index)
        return Fetched(path=path, filename=name, info={"title": Path(name).stem, "source_url": url, "source": "url"},
                       others=others)


def _pieces(path: Path, name: str) -> int:
    from .. import mesh, parts      # not needed for searching
    try:
        return len(parts.split(mesh.load(path, name)))
    except InvalidRequest:
        return 0


def unpack_all(path: Path, name: str, dest_dir: Path) -> list[tuple[Path, str]]:
    """Like `unpack`, with every file of the design in the archive."""
    first, picked, others = unpack(path, name, dest_dir)
    if not others:
        return [(first, picked)]
    names = sorted([picked, *others], key=str.lower)
    return [(dest_dir / names[k], names[k]) for k in pick_all(names)]


def unpack(path: Path, name: str, dest_dir: Path, file_index: int | None = None) -> tuple[Path, str, list[str]]:
    """A plain zip (not a 3MF) is extracted safely and one model file picked from it:
    -> (model path, its name, the other model names). Other files pass through."""
    with open(path, "rb") as f:
        head = f.read(4)
    if head != b"PK\x03\x04":
        return path, name, []
    try:
        with zipfile.ZipFile(path) as zf:
            names = [n.lower().lstrip("/") for n in zf.namelist()]
        is_3mf = any(n.startswith("3d/") and n.endswith(".model") for n in names)
    except zipfile.BadZipFile as exc:
        raise InvalidRequest("the file is a damaged zip") from exc
    if is_3mf:
        return path, name if name.lower().endswith(".3mf") else Path(name).stem + ".3mf", []
    files = extract_models(path, dest_dir)
    if not files:
        raise InvalidRequest("the archive contains no STL, 3MF or OBJ files")
    files.sort(key=lambda p: p.name.lower())
    names = [p.name for p in files]
    k = pick(names, file_index)
    return files[k], names[k], [n for n in names if n != names[k]]
