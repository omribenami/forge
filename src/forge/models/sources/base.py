"""Shared pieces of the model sources: hit/detail shapes, HTML to text, safe downloads and safe
zip extraction."""
from __future__ import annotations

import asyncio
import html
import posixpath
import re
import stat
import time
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import unquote, urlparse

import httpx

from ..errors import InvalidRequest, UpstreamError

MODEL_EXTS = (".stl", ".3mf", ".obj")
MAX_DOWNLOAD = 256 * 1024 * 1024        # one downloaded file
MAX_ZIP_TOTAL = 768 * 1024 * 1024       # everything extracted from one archive
MAX_ZIP_MEMBERS = 4000
MAX_WAIT = 120.0                        # seconds, when a site says there were too many requests
USER_AGENT = "Forge/0.1 (3D printing server)"


class SourceError(UpstreamError):
    pass


@dataclass
class Fetched:
    path: Path                           # local model file (stl/3mf/obj or a zip)
    filename: str
    info: dict = field(default_factory=dict)   # title, author, license, description, source_url, source_id
    others: list[str] = field(default_factory=list)  # other model files that were available


def hit(source: str, id, title="", author="", thumbnail="", url="", likes=None, downloads=None,
        license="", summary="") -> dict:
    return {"source": source, "id": str(id), "title": title or "", "author": author or "",
            "thumbnail": thumbnail or "", "url": url or "", "likes": likes, "downloads": downloads,
            "license": license or "", "summary": (summary or "")[:400]}


def html_to_text(text: str | None, limit: int = 4000) -> str:
    if not text:
        return ""
    text = re.sub(r"(?is)<(script|style).*?</\1>", " ", text)
    text = re.sub(r"(?i)<br\s*/?>|</p>|</h\d>|</li>", "\n", text)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html.unescape(text).replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[ \t\f\v\xa0]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()[:limit]


def words(text: str) -> set[str]:
    """Lower-case words without a plural s: for sources whose own search matches too loosely."""
    return {w[:-1] if len(w) > 3 and w.endswith("s") else w for w in re.findall(r"[a-z0-9]+", text.lower())}


def is_model_name(name: str) -> bool:
    return name.lower().endswith(MODEL_EXTS)


def _filename_from(resp: httpx.Response, url: str) -> str:
    cd = resp.headers.get("content-disposition", "")
    m = re.search(r"filename\*\s*=\s*[^']*''([^;]+)", cd, re.I) or re.search(r'filename\s*=\s*"?([^";]+)"?', cd, re.I)
    name = unquote(m.group(1)) if m else unquote(posixpath.basename(urlparse(str(resp.url) or url).path))
    name = Path(name.replace("\\", "/")).name.strip()
    return re.sub(r"[\x00-\x1f]", "", name)[:150] or "download"


class _Busy(Exception):
    def __init__(self, wait: str | None):
        self.wait = float(wait) if (wait or "").isdigit() else None


async def download(client: httpx.AsyncClient, url: str, dest_dir: Path, *, headers: dict | None = None,
                   max_bytes: int = MAX_DOWNLOAD) -> tuple[Path, str]:
    """`_download`, asking again after a pause when the site says there were too many requests."""
    for pause in (2.0, 5.0, 12.0, None):
        try:
            return await _download(client, url, dest_dir, headers=headers, max_bytes=max_bytes)
        except _Busy as exc:
            # The site knows when it opens again: giving up earlier would leave pieces of a design out.
            if pause is None or (exc.wait or 0) > MAX_WAIT:
                raise SourceError("the site asks to slow down (HTTP 429); try again in a few minutes") from None
            await asyncio.sleep(pause if exc.wait is None else exc.wait + 0.5)


async def _download(client: httpx.AsyncClient, url: str, dest_dir: Path, *, headers: dict | None = None,
                   max_bytes: int = MAX_DOWNLOAD) -> tuple[Path, str]:
    """Stream `url` into dest_dir with a size cap. Returns (path, server file name)."""
    if urlparse(url).scheme not in ("http", "https"):
        raise InvalidRequest("only http(s) URLs can be imported")
    dest_dir.mkdir(parents=True, exist_ok=True)
    try:
        async with client.stream("GET", url, headers=headers or {}) as r:
            if r.status_code == 429:
                raise _Busy(r.headers.get("retry-after"))
            if r.status_code >= 400:
                raise SourceError(f"download failed: HTTP {r.status_code}")
            length = int(r.headers.get("content-length") or 0)
            if length > max_bytes:
                raise InvalidRequest(f"file too large ({length / 1e6:.0f} MB; limit {max_bytes / 1e6:.0f} MB)")
            name = _filename_from(r, url)
            path = dest_dir / "download.bin"
            total = 0
            with open(path, "wb") as f:
                async for chunk in r.aiter_bytes(1 << 16):
                    total += len(chunk)
                    if total > max_bytes:
                        raise InvalidRequest(f"file too large (over {max_bytes / 1e6:.0f} MB)")
                    f.write(chunk)
    except httpx.HTTPError as exc:
        raise SourceError(f"download failed: {type(exc).__name__}") from exc
    if total == 0:
        raise SourceError("download was empty")
    return path, name


def safe_member_name(name: str) -> str | None:
    """Flattened file name for a zip member, or None when it is unsafe (absolute, traversal)."""
    n = name.replace("\\", "/")
    if n.startswith("/") or re.match(r"^[A-Za-z]:", n) or "\x00" in n:
        return None
    parts = [p for p in n.split("/") if p not in ("", ".")]
    if not parts or ".." in parts:
        return None
    base = re.sub(r"[\x00-\x1f]", "", parts[-1]).strip()
    return base[:150] or None


def extract_models(zip_path: Path, dest_dir: Path, *, max_total: int = MAX_ZIP_TOTAL,
                   max_file: int = MAX_DOWNLOAD, max_members: int = MAX_ZIP_MEMBERS) -> list[Path]:
    """Extract only STL/3MF/OBJ members, flattened into dest_dir. Rejects traversal, symlinks,
    encrypted members and archives whose real (not declared) size exceeds the limits."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    out: list[Path] = []
    total = 0
    try:
        zf = zipfile.ZipFile(zip_path)
    except zipfile.BadZipFile as exc:
        raise InvalidRequest("not a valid zip archive") from exc
    with zf:
        infos = zf.infolist()
        if len(infos) > max_members:
            raise InvalidRequest(f"archive has too many entries ({len(infos)})")
        for info in infos:
            if info.is_dir() or not is_model_name(info.filename):
                continue
            if stat.S_ISLNK(info.external_attr >> 16) or info.flag_bits & 0x1:
                continue
            base = safe_member_name(info.filename)
            if base is None or posixpath.basename(info.filename.replace("\\", "/")).startswith("._"):
                continue
            if info.file_size > max_file:
                raise InvalidRequest(f"{base} is too large ({info.file_size / 1e6:.0f} MB)")
            target = dest_dir / base
            k = 1
            while target.exists():
                target = dest_dir / f"{Path(base).stem}-{k}{Path(base).suffix}"
                k += 1
            written = 0
            with zf.open(info) as src, open(target, "wb") as dst:
                while True:
                    chunk = src.read(1 << 16)
                    if not chunk:
                        break
                    written += len(chunk)
                    total += len(chunk)
                    if written > max_file or total > max_total:
                        dst.close()
                        target.unlink(missing_ok=True)
                        raise InvalidRequest("archive expands beyond the size limit")
                    dst.write(chunk)
            out.append(target)
    return out


def pick(files: list[str], file_index: int | None) -> int:
    """Index of the file to import: the requested one, else the first 3MF, else the first model."""
    if file_index is not None:
        if not 0 <= file_index < len(files):
            raise InvalidRequest(f"file_index must be between 0 and {len(files) - 1}")
        name = files[file_index]
        if not (is_model_name(name) or name.lower().endswith(".zip")):
            raise InvalidRequest(f"{name} is not an STL, 3MF or OBJ file")
        return file_index
    for i, n in enumerate(files):
        if n.lower().endswith(".3mf"):
            return i
    for i, n in enumerate(files):
        if is_model_name(n):
            return i
    raise InvalidRequest("no STL, 3MF or OBJ file to import")


# Words that tell versions of one file apart, not parts of a design.
_VERSION = re.compile(r"^(v\d+|mk(\d+|[ivx]+)|rev[a-z\d]?|nologo|logo|old|oldversion|new|newversion|final|fixed|updated|copy)$")
_ALL_IN_ONE = re.compile(r"(?<![a-z])(assembl(y|ed)|complete|full|whole|all[ _-]?(in[ _-]?one|parts)|merged|combined)(?![a-z])", re.I)


def _same(name: str) -> str:
    stem = re.sub(r"(?i)(?<![a-z])v(\d+)[._]\d+", r"v\1", name.rsplit(".", 1)[0])
    words = [w for w in re.split(r"[\W_]+", stem.lower()) if w and not _VERSION.match(w)]
    return " ".join(w for i, w in enumerate(words) if i == 0 or w != words[i - 1]) or stem.lower()


def pick_all(files: list[str], project: bool = True) -> list[int]:
    """Indices of the files that make up the whole design: the one that holds everything when there is one
    (the only 3MF, a project; or a file called assembled/complete), else every model file, one of each version.
    `project=False`: that 3MF turned out to be just one of the parts."""
    models = [i for i, n in enumerate(files) if is_model_name(n)]
    if not models:
        return [pick(files, None)]
    projects = [i for i in models if files[i].lower().endswith(".3mf")]
    if project and len(projects) == 1:
        return projects
    if whole := [i for i in models if _ALL_IN_ONE.search(files[i].rsplit(".", 1)[0])]:
        return whole[:1]
    best: dict[str, int] = {}
    natural = lambda n: ("old" not in n.lower(), [(0, int(t), "") if t.isdigit() else (1, 0, t)  # noqa: E731
                                                  for t in re.split(r"(\d+)", n.lower()) if t])
    for i in models:
        key = _same(files[i])
        if key not in best or natural(files[i]) > natural(files[best[key]]):
            best[key] = i
    return sorted(best.values())


class Recent:
    """What a site said about a model a moment ago: fetching all its files must not ask again for each."""

    def __init__(self, seconds: float = 60.0):
        self.seconds = seconds
        self._kept: dict[str, tuple[float, dict]] = {}

    async def get(self, key: str, ask) -> dict:
        at, value = self._kept.get(key, (0.0, None))
        if value is None or time.monotonic() - at > self.seconds:
            value = await ask(key)
            self._kept = {key: (time.monotonic(), value)}
        return value
