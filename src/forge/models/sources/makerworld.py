"""MakerWorld (Bambu Lab): public search and model pages; the files come from Bambu Cloud.

MakerWorld hands model files only to signed-in members and guards its pages with a browser
check, so an import without an account is refused. With the member's own Bambu account in the
config (sources.makerworld_email + makerworld_password_file, or a ready access token in
makerworld_token_file) Forge signs in through Bambu's open API, keeps the token in the data dir,
refreshes it when it expires and downloads the signed file URLs itself: no human needed."""
from __future__ import annotations

import json
from pathlib import Path

import httpx

from ..errors import NotFound
from .base import SourceError, html_to_text, hit, pick

API = "https://makerworld.com/api/v1"
CLOUD = "https://api.bambulab.com/v1"
SITE = "https://makerworld.com/en/models"


class MakerWorld:
    name = "makerworld"

    def __init__(self, config, client: httpx.AsyncClient):
        self.config = config
        self.client = client
        self._access = ""                    # access token, once signed in
        self._refresh = ""                   # refresh token of the stored session

    @property
    def available(self) -> bool:
        return True                          # search and pages are open to everyone

    @property
    def downloads(self) -> bool:
        """Only when an account is configured: the files themselves are for members."""
        s = self.config.sources
        return bool(s.makerworld_token_file or (s.makerworld_email and s.makerworld_password_file))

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
        out["model_id"] = d.get("modelId") or ""       # the design's alphanumeric id, for Bambu Cloud
        out["files"] = []
        for k, i in enumerate(i for i in d.get("instances") or [] if isinstance(i, dict)):
            f3mf = (((i.get("extention") or {}).get("modelInfo") or {}).get("f3mf")) or {}
            out["files"].append({"index": k, "name": f"{i.get('title') or 'profile'}.3mf", "size": f3mf.get("size"),
                                 "supported": True, "_profile_id": i.get("profileId") or i.get("id"),
                                 "_instance_id": i.get("id")})
        return out

    # ------------------------------------------------------------- signing in

    @property
    def _session_file(self) -> Path:
        return self.config.data / "makerworld-session.json"

    def _read_session(self) -> dict:
        """The stored session: either what _save_session wrote or a Bambu login answer as-is."""
        try:
            data = json.loads(self._session_file.read_text())
        except (OSError, ValueError):
            return {}
        if not isinstance(data, dict):
            return {}
        return {"access": data.get("access") or data.get("accessToken") or "",
                "refresh": data.get("refresh") or data.get("refreshToken") or ""}

    def _save_session(self, access: str, refresh: str = "") -> None:
        self._access, self._refresh = access, refresh
        try:
            self._session_file.write_text(json.dumps({"access": access, "refresh": refresh}))
            self._session_file.chmod(0o600)
        except OSError:
            pass                                       # the session lives on in memory anyway

    async def _login(self) -> str:
        email = self.config.sources.makerworld_email
        password = self.config.secret(self.config.sources.makerworld_password_file)
        try:
            r = await self.client.post(CLOUD + "/user-service/user/login",
                                       json={"account": email, "password": password})
        except httpx.HTTPError as exc:
            raise SourceError(f"Bambu Cloud unreachable: {type(exc).__name__}") from exc
        try:
            data = r.json()
        except ValueError as exc:
            raise SourceError("Bambu Cloud returned invalid JSON") from exc
        if not isinstance(data, dict):
            raise SourceError("Bambu Cloud returned an unexpected answer")
        if data.get("accessToken"):
            self._save_session(data["accessToken"], data.get("refreshToken") or "")
            return self._access
        step = data.get("loginType")
        if step in ("verifyCode", "tfa"):
            raise SourceError(f"Bambu asks for a {step} code on this account; put an access token in "
                              f"sources.makerworld_token_file instead")
        raise SourceError(f"Bambu sign-in failed: {data.get('error') or data.get('message') or r.status_code}")

    async def _refresh_session(self) -> str:
        refresh = self._refresh or self._read_session().get("refresh") or ""
        if not refresh:
            return ""
        try:
            r = await self.client.post(CLOUD + "/user-service/user/refreshtoken", json={"refreshToken": refresh})
            data = r.json()
        except (httpx.HTTPError, ValueError):
            return ""
        access = data.get("accessToken") if isinstance(data, dict) else ""
        if access:
            self._save_session(access, data.get("refreshToken") or refresh)
            return access
        return ""

    async def _access_token(self) -> str:
        token = self.config.secret(self.config.sources.makerworld_token_file)
        if token:
            return token
        if self._access:
            return self._access
        session = self._read_session()
        if session.get("access"):
            self._access, self._refresh = session["access"], session.get("refresh") or ""
            return self._access
        if not (self.config.sources.makerworld_email and self.config.secret(self.config.sources.makerworld_password_file)):
            raise SourceError("MakerWorld gives its files only to signed-in members: set "
                              "sources.makerworld_email and makerworld_password_file (or makerworld_token_file)")
        return await self._login()

    async def _auth_get(self, url: str, params: dict | None = None) -> httpx.Response:
        """GET with the account token; once refreshed and retried when it has expired."""
        for attempt in (1, 2):
            try:
                r = await self.client.get(url, params=params,
                                          headers={"authorization": f"Bearer {await self._access_token()}",
                                                   "accept": "application/json"})
            except httpx.HTTPError as exc:
                raise SourceError(f"MakerWorld download host unreachable: {type(exc).__name__}") from exc
            if r.status_code == 401 and attempt == 1 and await self._refresh_session():
                continue
            return r
        raise SourceError("MakerWorld rejected the sign-in")     # pragma: no cover - loop always returns

    # ------------------------------------------------------------- downloads

    async def file_link(self, id: str, file_index: int | None) -> tuple[str, str, dict, list[str]]:
        d = await self.detail(id)
        names = [f["name"] for f in d["files"]]
        if not names:
            raise SourceError("MakerWorld: this design exposes no files")
        k = pick(names, file_index)
        f = d["files"][k]
        # Bambu Cloud mints a signed URL for the print profile; the makerworld.com gateway is the
        # fallback for designs the cloud path does not cover.
        r = await self._auth_get(f"{CLOUD}/iot-service/api/user/profile/{f['_profile_id']}",
                                 {"model_id": d.get("model_id") or ""})
        if r.status_code == 200:
            try:
                data = r.json()
            except ValueError:
                data = {}
            url = (data.get("url") if isinstance(data, dict) else "") or ""
            if url:
                info = {"title": d["title"] or names[k], "author": d["author"], "license": d["license"],
                        "description": d["description"][:2000], "source_url": d["url"], "source_id": str(id)}
                return url, names[k], info, names
        r = await self._auth_get(f"{API}/design-service/instance/{f['_instance_id']}/f3mf", {"type": "download"})
        if r.status_code == 403:
            raise SourceError("MakerWorld refused the download: the account may not have this file")
        if r.status_code >= 400:
            raise SourceError(f"MakerWorld refused the download: HTTP {r.status_code}")
        try:
            data = r.json()
        except ValueError as exc:
            raise SourceError("MakerWorld returned invalid JSON") from exc
        url = (data.get("url") if isinstance(data, dict) else "") or ""
        if not url:
            raise SourceError("MakerWorld gave no download URL for this file")
        info = {"title": d["title"] or names[k], "author": d["author"], "license": d["license"],
                "description": d["description"][:2000], "source_url": d["url"], "source_id": str(id)}
        return url, names[k], info, names

    def download_headers(self) -> dict:
        return {}                          # the signed URL carries the credential; no headers to add
