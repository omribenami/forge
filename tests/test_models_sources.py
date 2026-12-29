"""Model sources against recorded-shape responses (httpx.MockTransport), downloads and zip safety."""
from __future__ import annotations

import asyncio
import io
import json
import stat
import zipfile

import httpx
import pytest

from forge.config import Config
from forge.models.errors import InvalidRequest, NotFound, Unavailable
from forge.models.sources import SourceError, Sources, base
from forge.models.sources.printables import thumb

# shapes recorded from api.printables.com/graphql/ (trimmed)
PR_SEARCH = {"data": {"searchPrints2": {"totalCount": 3918, "items": [
    {"id": "3161", "name": "3D BENCHY", "slug": "3d-benchy", "likesCount": 23077, "downloadCount": 610101,
     "image": {"filePath": "media/prints/3161/images/20206_70fd/benchy.jpg"},
     "user": {"publicUsername": "Prusa Research"}, "license": {"name": "Creative Commons — Public Domain"},
     "summary": "Author: CreativeTools\r\n3DBenchy is a 3D model for testing 3D printers."},
    {"id": "1192178", "name": "All Terrain Assault Benchy", "slug": "all-terrain-assault-benchy",
     "likesCount": 2459, "downloadCount": 8658, "image": {"filePath": "media/prints/1192178/images/896/img_1899.jpeg"},
     "user": {"publicUsername": "soozafone"}, "license": {"name": "Creative Commons — Attribution"},
     "summary": "Blasting into public domain!"}]}}}
PR_DETAIL = {"data": {"print": {
    "id": "3161", "name": "3D BENCHY", "slug": "3d-benchy", "summary": "Author: CreativeTools",
    "description": "<h3>Update</h3><p>3DBenchy is a <b>3D model</b> for benchmarking.</p>", "likesCount": 23077,
    "downloadCount": 610101, "datePublished": "2025-02-14T09:26:10+00:00", "user": {"publicUsername": "Prusa Research"},
    "license": {"name": "Creative Commons — Public Domain"}, "tags": [{"name": "boat"}, {"name": "benchy"}],
    "images": [{"filePath": "media/prints/3161/images/20206_70fd/benchy.jpg"}],
    "stls": [{"id": "49068", "name": "3dbenchy.stl", "fileSize": 684},
             {"id": "49069", "name": "benchy.step", "fileSize": 9}]}}}
PR_LINK = {"data": {"getDownloadLink": {"ok": True, "errors": None, "output": {
    "link": "https://files.printables.com/media/prints/3161/stls/123914_1f1d/3dbenchy.stl"}}}}

CUBE_STL = (b"solid cube\n" + b"".join(
    b"facet normal 0 0 0\n outer loop\n" + b"".join(b"  vertex %d %d %d\n" % v for v in tri) + b" endloop\nendfacet\n"
    for tri in [((0, 0, 0), (1, 1, 0), (1, 0, 0)), ((0, 0, 0), (0, 1, 0), (1, 1, 0)),
                ((0, 0, 1), (1, 0, 1), (1, 1, 1)), ((0, 0, 1), (1, 1, 1), (0, 1, 1)),
                ((0, 0, 0), (1, 0, 0), (1, 0, 1)), ((0, 0, 0), (1, 0, 1), (0, 0, 1)),
                ((0, 1, 0), (1, 1, 1), (1, 1, 0)), ((0, 1, 0), (0, 1, 1), (1, 1, 1)),
                ((0, 0, 0), (0, 0, 1), (0, 1, 1)), ((0, 0, 0), (0, 1, 1), (0, 1, 0)),
                ((1, 0, 0), (1, 1, 0), (1, 1, 1)), ((1, 0, 0), (1, 1, 1), (1, 0, 1))]) + b"endsolid cube\n")

TV_SEARCH = {"total": 1, "hits": [{"id": 763622, "name": "Tiny Benchy", "public_url": "https://www.thingiverse.com/thing:763622",
                                   "thumbnail": "https://cdn.thingiverse.com/t.jpg", "creator": {"name": "maker"},
                                   "like_count": 12, "license": "Creative Commons - Attribution"}]}
MMF_SEARCH = {"total_count": 1, "items": [{"id": 4242, "name": "Dragon Benchy", "url": "https://www.myminifactory.com/object/dragon-benchy-4242",
                                           "images": [{"thumbnail": {"url": "https://cdn.mmf/t.jpg"}}],
                                           "designer": {"username": "dragonist"}, "likes": 7,
                                           "licenses": [{"type": "creative-commons", "value": "CC BY"}]}]}


def config(tmp_path, thingiverse=False, mmf=False, makerworld=False, mw_token=False) -> Config:
    cfg = Config(data_dir=str(tmp_path / "data"))
    if thingiverse:
        (tmp_path / "tv.key").write_text("tv-token-for-tests\n")
        cfg.sources.thingiverse_token_file = str(tmp_path / "tv.key")
    if mmf:
        (tmp_path / "mmf.key").write_text("mmf-key-for-tests\n")
        cfg.sources.myminifactory_key_file = str(tmp_path / "mmf.key")
    if makerworld:
        (tmp_path / "mw.pw").write_text("mw-password-for-tests\n")
        cfg.sources.makerworld_email = "member@example.test"
        cfg.sources.makerworld_password_file = str(tmp_path / "mw.pw")
    if mw_token:
        (tmp_path / "mw.token").write_text("mw-access-token-for-tests\n")
        cfg.sources.makerworld_token_file = str(tmp_path / "mw.token")
    return cfg


def router(calls: list, tv_status=200, slow_mmf: float = 0.0):
    async def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        host = request.url.host
        if host == "api.printables.com":
            body = json.loads(request.content)
            if "searchPrints2" in body["query"]:
                assert body["variables"]["q"] == "benchy"
                return httpx.Response(200, json=PR_SEARCH)
            if "getDownloadLink" in body["query"]:
                assert body["variables"] == {"id": "49068", "printId": "3161"}
                return httpx.Response(200, json=PR_LINK)
            if body["variables"].get("id") == "404":
                return httpx.Response(200, json={"data": {"print": None}})
            return httpx.Response(200, json=PR_DETAIL)
        if host == "files.printables.com":
            return httpx.Response(200, content=CUBE_STL)
        if host == "api.thingiverse.com":
            assert request.headers["authorization"] == "Bearer tv-token-for-tests"
            if tv_status != 200:
                return httpx.Response(tv_status, text="boom")
            return httpx.Response(200, json=TV_SEARCH)
        if host == "www.myminifactory.com":
            assert request.url.params["key"] == "mmf-key-for-tests"
            if slow_mmf:
                await asyncio.sleep(slow_mmf)
            return httpx.Response(200, json=MMF_SEARCH)
        return httpx.Response(404)
    return handler


async def test_printables_search_detail_and_download(tmp_path):
    calls: list = []
    src = Sources(config(tmp_path), transport=httpx.MockTransport(router(calls)))
    hits = await src.search("benchy", "printables", 5)
    assert hits[0] == {
        "source": "printables", "id": "3161", "title": "3D BENCHY", "author": "Prusa Research",
        "thumbnail": "https://media.printables.com/media/prints/3161/images/20206_70fd/thumbs/inside/320x240/jpg/benchy.webp",
        "url": "https://www.printables.com/model/3161-3d-benchy", "likes": 23077, "downloads": 610101,
        "license": "Creative Commons — Public Domain",
        "summary": "Author: CreativeTools\n3DBenchy is a 3D model for testing 3D printers."}
    d = await src.detail("printables", "3161")
    assert d["description"].startswith("Update\n3DBenchy is a 3D model")
    assert d["files"] == [{"index": 0, "name": "3dbenchy.stl", "size": 684, "supported": True},
                          {"index": 1, "name": "benchy.step", "size": 9, "supported": False}]
    assert d["images"][0].endswith("/thumbs/inside/1280x960/jpg/benchy.webp") and d["tags"] == ["boat", "benchy"]
    fetched = await src.fetch("printables", "3161", None, tmp_path / "dl")
    assert fetched.filename == "3dbenchy.stl" and fetched.path.read_bytes() == CUBE_STL
    assert fetched.info["title"] == "3D BENCHY" and fetched.info["source_url"].endswith("/model/3161-3d-benchy")
    assert fetched.others == ["benchy.step"]
    with pytest.raises(InvalidRequest):
        await src.fetch("printables", "3161", 1, tmp_path / "dl2")  # a STEP file cannot be imported
    with pytest.raises(NotFound):
        await src.detail("printables", "404")
    await src.aclose()


async def test_search_all_merges_and_survives_failures(tmp_path):
    calls: list = []
    src = Sources(config(tmp_path, thingiverse=True, mmf=True), transport=httpx.MockTransport(router(calls)))
    hits = await src.search("benchy", "all", 10)
    assert [(h["source"], h["id"]) for h in hits] == [("printables", "3161"), ("thingiverse", "763622"),
                                                       ("myminifactory", "4242"), ("printables", "1192178")]
    assert hits[2]["license"] == "CC BY" and hits[2]["author"] == "dragonist"
    # thingiverse down + myminifactory too slow: printables still answers
    src = Sources(config(tmp_path, thingiverse=True, mmf=True), timeout_s=0.3,
                  transport=httpx.MockTransport(router([], tv_status=500, slow_mmf=2.0)))
    hits = await src.search("benchy", "all", 10)
    assert {h["source"] for h in hits} == {"printables"}
    with pytest.raises(base.SourceError):
        await src.search("benchy", "thingiverse", 10)


async def test_unconfigured_sources_are_skipped(tmp_path):
    calls: list = []
    src = Sources(config(tmp_path), transport=httpx.MockTransport(router(calls)))
    assert src.available() == {"printables": True, "thingiverse": False, "myminifactory": False,
                               "makerworld": True, "nasa": True, "smithsonian": True}
    hits = await src.search("benchy")
    assert {h["source"] for h in hits} == {"printables"}
    assert not {"api.thingiverse.com", "www.myminifactory.com"} & {c.url.host for c in calls}
    with pytest.raises(Unavailable):
        await src.search("benchy", "thingiverse")
    with pytest.raises(InvalidRequest):
        await src.search("benchy", "nowhere")
    with pytest.raises(InvalidRequest):
        await src.search("   ")


async def test_page_urls_route_to_their_source(tmp_path):
    calls: list = []
    src = Sources(config(tmp_path), transport=httpx.MockTransport(router(calls)))
    assert src.page_source("https://www.printables.com/model/3161-3d-benchy") == ("printables", "3161")
    assert src.page_source("https://www.printables.com/de/model/3161") == ("printables", "3161")
    assert src.page_source("https://www.thingiverse.com/thing:763622") == ("thingiverse", "763622")
    assert src.page_source("https://example.com/model/1") is None
    fetched = await src.fetch_url("https://www.printables.com/model/3161-3d-benchy", tmp_path / "dl")
    assert fetched.info["source"] == "printables" and fetched.filename == "3dbenchy.stl"


async def test_download_limits(tmp_path):
    def handler(request):
        if request.url.path == "/big-header":
            return httpx.Response(200, headers={"content-length": str(10_000)}, content=b"x" * 10_000)
        return httpx.Response(200, content=b"y" * 5000)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(InvalidRequest):
            await base.download(client, "https://h/big-header", tmp_path, max_bytes=1000)
        with pytest.raises(InvalidRequest):
            await base.download(client, "https://h/stream", tmp_path, max_bytes=1000)
        with pytest.raises(InvalidRequest):
            await base.download(client, "ftp://h/x.stl", tmp_path)
        path, name = await base.download(client, "https://h/files/model%20one.stl?x=1", tmp_path)
        assert name == "model one.stl" and path.stat().st_size == 5000


def make_zip(entries) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data, attr in entries:
            info = zipfile.ZipInfo(name)
            if attr:
                info.external_attr = attr << 16
            zf.writestr(info, data)
    return buf.getvalue()


def test_zip_extraction_is_safe(tmp_path):
    z = tmp_path / "a.zip"
    z.write_bytes(make_zip([
        ("../../outside.stl", CUBE_STL, 0),
        ("/abs/root.stl", CUBE_STL, 0),
        ("C:/win/drive.stl", CUBE_STL, 0),
        ("dir/link.stl", b"/etc/passwd", stat.S_IFLNK | 0o777),
        ("__MACOSX/._junk.stl", b"junk", 0),
        ("dir/good.stl", CUBE_STL, 0),
        ("other/good.stl", CUBE_STL, 0),
        ("notes.txt", b"hello", 0),
    ]))
    out = base.extract_models(z, tmp_path / "x")
    assert sorted(p.name for p in out) == ["good-1.stl", "good.stl"]
    assert all(p.parent == tmp_path / "x" for p in out)
    assert not (tmp_path / "outside.stl").exists()
    # declared and real sizes are both capped
    with pytest.raises(InvalidRequest):
        base.extract_models(z, tmp_path / "y", max_file=100)
    big = tmp_path / "bomb.zip"
    big.write_bytes(make_zip([("a.stl", b"0" * 200_000, 0), ("b.stl", b"0" * 200_000, 0)]))
    with pytest.raises(InvalidRequest):
        base.extract_models(big, tmp_path / "z", max_total=300_000)
    many = tmp_path / "many.zip"
    many.write_bytes(make_zip([(f"f{i}.stl", b"x", 0) for i in range(30)]))
    with pytest.raises(InvalidRequest):
        base.extract_models(many, tmp_path / "w", max_members=10)


def test_pick_and_thumbs():
    assert base.pick(["a.stl", "b.3mf", "c.stl"], None) == 1
    assert base.pick(["a.step", "b.stl"], None) == 1
    assert base.pick(["a.stl", "b.stl"], 1) == 1
    with pytest.raises(InvalidRequest):
        base.pick(["a.stl"], 3)
    with pytest.raises(InvalidRequest):
        base.pick(["a.step"], None)
    assert thumb("media/prints/1/images/2/photo.PNG") == \
        "https://media.printables.com/media/prints/1/images/2/thumbs/inside/320x240/png/photo.webp"
    assert base.safe_member_name("a/../b.stl") is None and base.safe_member_name("./x/y.stl") == "y.stl"


PACKAGE = "341c96cd-f967-4540-8ed1-d3fc56d31f12"


MW_DESIGN = {"id": 660899, "modelId": "USabc123", "title": "Cable holder", "designCreator": {"name": "maker"},
             "likeCount": 5, "downloadCount": 9, "license": "BY-NC", "cover": "https://cdn.example.test/c.jpg",
             "summary": "<p>Holds it</p>"}
MW_PROFILE = {"id": 111, "profileId": 222, "title": "0.2mm", "extention": {"modelInfo": {"f3mf": {"size": 7}}}}


def open_sites(request: httpx.Request) -> httpx.Response:
    host, path = request.url.host, request.url.path
    if host == "makerworld.com":
        if path.endswith("/design2"):
            return httpx.Response(200, json={"hits": [MW_DESIGN, {"id": 2, "title": "x", "nsfw": True}]})
        return httpx.Response(200, json={**MW_DESIGN, "instances": [MW_PROFILE]})
    if host == "api.bambulab.com":
        if path == "/v1/user-service/user/login":
            assert json.loads(request.content) == {"account": "member@example.test", "password": "mw-password-for-tests"}
            return httpx.Response(200, json={"accessToken": "mw-access-token-for-tests", "refreshToken": "mw-refresh-for-tests"})
        if path == "/v1/iot-service/api/user/profile/222":
            assert request.headers["authorization"] == "Bearer mw-access-token-for-tests"
            assert request.url.params["model_id"] == "USabc123"
            return httpx.Response(200, json={"url": "https://cdn.example.test/0.2mm.3mf", "name": "0.2mm.3mf"})
    if host == "cdn.example.test":
        return httpx.Response(200, content=CUBE_STL)
    if host == "api.github.com":
        paths = ("3D Printing/Moon Rovers/rover.stl", "3D Printing/Moon Rovers/rover.png", "README.md")
        return httpx.Response(200, json={"tree": [{"path": p, "size": 684} for p in paths]})
    if host == "raw.githubusercontent.com":
        assert request.url.raw_path.endswith(b"/3D%20Printing/Moon%20Rovers/rover.stl")
        return httpx.Response(200, content=CUBE_STL)
    if host == "3d-api.si.edu" and path.endswith("/search"):
        def row(title, package, kind, model, quality, name, size=684):
            return {"title": title, "content": {"model_url": f"3d_package:{package}", "file_type": kind, "model_type": model,
                                                "quality": quality, "file_size": size, "uri": f"https://3d-api.si.edu/{name}"}}
        return httpx.Response(200, json={"rows": [
            row("Woolly mammoth", PACKAGE, "zip", "obj", "Full_resolution", "big.zip", 646029560),
            row("Woolly mammoth", PACKAGE, "stl", "stl", "Water_tight", "mammoth.stl"),
            row("Woolly mammoth", PACKAGE, "glb", "glb", "Thumb", "thumb.glb"),
            row("Plow", PACKAGE[:-1] + "3", "stl", "stl", "Water_tight", "plow.stl")]})
    if host == "3d-api.si.edu":
        return httpx.Response(200, content=CUBE_STL)
    return httpx.Response(404)


async def test_the_open_sites_need_no_key(tmp_path):
    src = Sources(config(tmp_path), transport=httpx.MockTransport(open_sites))
    [found] = await src.search("cable holder", "makerworld")
    assert (found["id"], found["url"]) == ("660899", "https://makerworld.com/en/models/660899")
    assert (await src.detail("makerworld", "660899"))["files"][0]["name"] == "0.2mm.3mf"
    with pytest.raises(SourceError, match="signed-in members"):
        await src.fetch_url("https://makerworld.com/en/models/660899-cable-holder", tmp_path / "mw")

    [rover] = await src.search("moon rover", "nasa")
    assert rover["title"] == "Moon Rovers" and rover["thumbnail"].endswith("rover.png")
    assert await src.search("cable holder", "nasa") == []
    got = await src.fetch_url(f"nasa:{rover['id']}", tmp_path / "nasa")
    assert got.path.read_bytes() == CUBE_STL and got.info["source"] == "nasa"

    [mammoth] = await src.search("woolly mammoths", "smithsonian")  # not the plow
    assert [f["name"] for f in (await src.detail("smithsonian", PACKAGE))["files"]] == ["mammoth.stl"]
    got = await src.fetch("smithsonian", mammoth["id"], None, tmp_path / "si")
    assert got.filename == "mammoth.stl" and got.info["title"] == "Woolly mammoth"
    with pytest.raises(NotFound):
        await src.detail("smithsonian", "nothing")
    await src.aclose()


async def test_makerworld_downloads_with_a_bambu_account(tmp_path):
    src = Sources(config(tmp_path, makerworld=True), transport=httpx.MockTransport(open_sites))
    assert src.sources["makerworld"].downloads and src.available()["makerworld"]
    got = await src.fetch("makerworld", "660899", None, tmp_path / "mw")
    assert got.path.read_bytes() == CUBE_STL and got.filename == "0.2mm.3mf"
    assert got.info["title"] == "Cable holder" and got.info["source_id"] == "660899"
    assert got.info["source_url"] == "https://makerworld.com/en/models/660899"
    # the session is kept, so the next download does not sign in again
    session = json.loads((tmp_path / "data" / "makerworld-session.json").read_text())
    assert session["access"] == "mw-access-token-for-tests" and session["refresh"] == "mw-refresh-for-tests"
    got = await src.fetch("makerworld", "660899", None, tmp_path / "mw2")
    assert got.path.read_bytes() == CUBE_STL
    await src.aclose()


async def test_makerworld_token_file_skips_signing_in(tmp_path):
    src = Sources(config(tmp_path, mw_token=True), transport=httpx.MockTransport(open_sites))
    assert src.sources["makerworld"].downloads
    got = await src.fetch("makerworld", "660899", None, tmp_path / "mw")
    assert got.path.read_bytes() == CUBE_STL
    await src.aclose()


async def test_makerworld_refreshes_an_expired_token(tmp_path):
    seen = {"login": 0, "refresh": 0, "profile": 0}

    def sites(request: httpx.Request) -> httpx.Response:
        host, path = request.url.host, request.url.path
        if host == "makerworld.com":
            return httpx.Response(200, json={**MW_DESIGN, "instances": [MW_PROFILE]})
        if host == "api.bambulab.com":
            if path == "/v1/user-service/user/login":
                seen["login"] += 1
                return httpx.Response(200, json={"accessToken": "mw-access-token-for-tests", "refreshToken": "mw-refresh-for-tests"})
            if path == "/v1/user-service/user/refreshtoken":
                seen["refresh"] += 1
                assert json.loads(request.content)["refreshToken"] == "mw-refresh-for-tests"
                return httpx.Response(200, json={"accessToken": "mw-fresh-token", "refreshToken": "mw-refresh-for-tests"})
            if path == "/v1/iot-service/api/user/profile/222":
                seen["profile"] += 1
                if request.headers["authorization"] == "Bearer mw-access-token-for-tests":
                    return httpx.Response(401, json={"error": "token expired"})
                assert request.headers["authorization"] == "Bearer mw-fresh-token"
                return httpx.Response(200, json={"url": "https://cdn.example.test/0.2mm.3mf"})
        if host == "cdn.example.test":
            return httpx.Response(200, content=CUBE_STL)
        return httpx.Response(404)

    src = Sources(config(tmp_path, makerworld=True), transport=httpx.MockTransport(sites))
    got = await src.fetch("makerworld", "660899", None, tmp_path / "mw")
    assert got.path.read_bytes() == CUBE_STL
    assert seen == {"login": 1, "refresh": 1, "profile": 2}
    # the refreshed session is what the next import uses
    got = await src.fetch("makerworld", "660899", None, tmp_path / "mw2")
    assert got.path.read_bytes() == CUBE_STL and seen["login"] == 1 and seen["refresh"] == 1
    await src.aclose()


def test_pick_all_takes_every_part_and_one_of_each_version():
    def names(files, **kw):
        return [files[i] for i in base.pick_all(files, **kw)]
    glove = ["glove_1.stl", "glove_2.stl", "wrist.STL", "photo.jpg", "finger_ring.STL"]
    assert names(glove) == ["glove_1.stl", "glove_2.stl", "wrist.STL", "finger_ring.STL"]
    assert names(["hanger-noLogo-mkIII.STEP", "hanger-mkII.STL", "hanger-mkIII.STL"]) == ["hanger-mkIII.STL"]
    assert names(["s_v2.0_A.stl", "s_v2.0_B.stl", "s_v4_A.stl", "s_v4_B.stl"]) == ["s_v4_A.stl", "s_v4_B.stl"]
    assert names(["arm.stl", "Robot_assembled.stl", "leg.stl"]) == ["Robot_assembled.stl"]
    assert names(["a.stl", "plate.3mf", "b.stl"]) == ["plate.3mf"]
    assert names(["a.stl", "plate.3mf", "b.stl"], project=False) == ["a.stl", "plate.3mf", "b.stl"]
    assert names(["left.3mf", "right.3mf"]) == ["left.3mf", "right.3mf"]
    with pytest.raises(InvalidRequest):
        names(["readme.pdf"])
