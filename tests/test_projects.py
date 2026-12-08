"""Print projects: import/reuse, automatic tracking from bus events, manual updates, persistence
and the HTTP API, with a stubbed library and G-code store (no downloads, no slicer, no printer)."""
from __future__ import annotations

import asyncio

import httpx
import pytest
from fastapi import FastAPI

from forge import projects as P
from forge.api import projects as projects_api
from forge.config import Config
from forge.events import EventBus
from forge.models.errors import InvalidRequest, NotFound

FILES = ["Shark_v2.0_A.stl", "Shark_v2.0_B.stl", "Shark-Shark_v4_A.stl", "assembly.pdf"]


class StubSources:
    def __init__(self):
        self.details = 0

    async def detail(self, source, id):
        self.details += 1
        if id != "178032":
            raise NotFound(f"{source} model {id} not found")
        return {"source": source, "id": id, "title": "Articulated Shark", "url": "https://example.test/model/178032",
                "summary": "Print in place, no supports.",
                "files": [{"index": k, "name": n, "size": 1000} for k, n in enumerate(FILES)]}


class StubLibrary:
    def __init__(self):
        self.sources = StubSources()
        self.models: dict[str, dict] = {}
        self.imports: list[int | None] = []
        self.counter = 0

    def add(self, **fields) -> dict:
        self.counter += 1
        m = {"id": f"m_{self.counter:04d}", "title": "Model", "created_at": float(self.counter),
             "analysis": {"est_print_minutes": 30, "est_filament_g": 10.0}, "thumbnail_url": "/t.png", **fields}
        self.models[m["id"]] = m
        return m

    def get(self, model_id):
        if model_id not in self.models:
            raise NotFound(f"model {model_id} not found")
        return self.models[model_id]

    def list(self):
        return list(self.models.values())

    async def import_source(self, source, source_id, file_index=None):
        await asyncio.sleep(0)
        self.imports.append(file_index)
        return self.add(title="Articulated Shark", source=source, source_id=source_id,
                        original_name=FILES[file_index or 0])

    async def _update_meta(self, model_id, fields):
        self.models[model_id].update(fields)
        return self.models[model_id]


class StubGcode:
    def __init__(self):
        self.files: dict[str, dict] = {}

    def get(self, gid):
        return self.files[gid]

    def list(self):
        return list(self.files.values())


class Services:
    pass


@pytest.fixture
def svc(tmp_path):
    s = Services()
    s.config = Config(data_dir=str(tmp_path / "data"))
    s.bus = EventBus()
    s.library = StubLibrary()
    s.gcode = StubGcode()
    s.jobs = None
    s.projects = P.create(s.config, s.bus, s)
    return s


def gfile(gid, model_id, seconds=1800, grams=12.5) -> dict:
    return {"id": gid, "name": f"{gid}.gcode", "model_id": model_id, "est_seconds": seconds, "filament_g": grams,
            "created_at": 1.0}


def job(jid, gid, state="starting") -> dict:
    return {"id": jid, "gcode_id": gid, "name": "x", "state": state, "progress": 0.0}


def events(bus) -> list[dict]:
    return [f for f in bus.recent if f["type"] == "project.updated"]


def test_labels_keep_versions():
    assert P.label_for("Shark_v2.0_A.stl") == "Shark v2.0 A"
    assert P.label_for("Shark-Shark_v4_D.3MF") == "Shark-Shark v4 D"
    assert P.label_for("tail.v1.2") == "tail.v1.2"


async def test_import_reuses_known_files(svc):
    lib = svc.library
    known = lib.add(title="Articulated Shark", source="printables", source_id="178032", original_name="Shark_v2.0_A.stl")
    await svc.projects.start()
    p = await svc.projects.create_from_source("printables", "178032", "all", {"Shark_v2.0_B.stl": 2}, wait=True)
    p = svc.projects.get(p["id"])
    assert [it["name"] for it in p["items"]] == FILES[:3]                  # the PDF is not a print
    assert [it["label"] for it in p["items"]] == ["Shark v2.0 A", "Shark v2.0 B", "Shark-Shark v4 A"]
    assert p["items"][0]["model_id"] == known["id"]
    assert lib.imports == [1, 2]                                            # only the new files were downloaded
    assert all(it["model_id"] and not it.get("importing") for it in p["items"])
    assert lib.get(p["items"][1]["model_id"])["title"] == "Articulated Shark · Shark v2.0 B"
    assert lib.get(p["items"][1]["model_id"])["source_file"] == "Shark_v2.0_B.stl"
    assert [it["quantity"] for it in p["items"]] == [1, 2, 1]
    assert p["title"] == "Articulated Shark" and p["source_id"] == "178032"
    assert p["progress"] == {"done": 0, "total": 4, "fraction": 0.0, "items_done": 0, "items_total": 3}
    assert p["next_item"] == 1
    assert p["totals"]["estimated"] is True and p["totals"]["est_seconds"] == 4 * 1800
    assert p["items"][0]["est"] is True and p["items"][0]["est_seconds"] == 1800

    # a second project of the same model imports nothing again
    again = await svc.projects.create_from_source("printables", "178032", [2, "shark v2.0 b"], wait=True)
    assert lib.imports == [1, 2]
    assert [it["model_id"] for it in again["items"]] == [p["items"][2]["model_id"], p["items"][1]["model_id"]]

    with pytest.raises(InvalidRequest):
        await svc.projects.create_from_source("printables", "178032", ["tail.stl"])
    with pytest.raises(InvalidRequest):
        await svc.projects.create_from_source("printables", "178032", [3])   # the PDF
    await svc.projects.stop()


async def test_background_import_publishes_progress(svc):
    await svc.projects.start()
    p = await svc.projects.create_from_source("printables", "178032", [0, 1])
    assert p["importing"] == 2 and p["items"][0]["model_id"] is None
    for _ in range(50):
        if not svc.projects.get(p["id"])["importing"]:
            break
        await asyncio.sleep(0.01)
    p = svc.projects.get(p["id"])
    assert p["importing"] == 0 and all(it["model_id"] for it in p["items"])
    assert len(events(svc.bus)) >= 3                                        # created + one per imported file
    await svc.projects.stop()


async def test_interrupted_import_resumes_on_start(svc):
    p = await svc.projects.create_from_source("printables", "178032", [0])
    await svc.projects.stop()                                               # Forge stops before the import ran
    assert svc.projects.get(p["id"])["importing"] == 1
    again = P.create(svc.config, svc.bus, svc)
    await again.start()
    for _ in range(50):
        if not again.get(p["id"])["importing"]:
            break
        await asyncio.sleep(0.01)
    assert again.get(p["id"])["items"][0]["model_id"] and svc.library.imports == [0]
    await again.stop()


async def test_automatic_status_from_events(svc):
    lib, bus = svc.library, svc.bus
    a, b = lib.add(original_name="body.stl"), lib.add(original_name="fin.stl")
    await svc.projects.start()
    p = await svc.projects.create_from_library([a["id"], b["id"]], "Shark", quantity={"fin": 2})
    other = await svc.projects.create_from_library([b["id"]], "Fins only")
    pid, oid = p["id"], other["id"]
    assert p["items"][1]["quantity"] == 2 and p["items"][1]["label"] == "fin"

    svc.gcode.files["g_fin"] = gfile("g_fin", b["id"])
    bus.publish("slice.done", svc.gcode.files["g_fin"])
    p = svc.projects.get(pid)
    fin = p["items"][1]
    assert fin["status"] == "sliced" and fin["gcode_id"] == "g_fin" and fin["est"] is False
    assert svc.projects.get(oid)["items"][0]["status"] == "sliced"          # the same model in another project
    assert p["next_item"] == 1                                              # body is still pending
    assert p["totals"]["est_seconds"] == 1800 + 2 * 1800 and p["totals"]["estimated"] is True

    bus.publish("job.update", job("j_1", "g_fin"))
    bus.publish("job.update", job("j_1", "g_fin", "printing"))
    fin = svc.projects.get(pid)["items"][1]
    assert fin["status"] == "printing" and fin["job_ids"] == ["j_1"]
    bus.publish("job.update", job("j_1", "g_fin", "done"))                  # the terminal update changes nothing
    bus.publish("job.finished", job("j_1", "g_fin", "done"))
    fin = svc.projects.get(pid)["items"][1]
    assert fin["status"] == "sliced" and fin["done_count"] == 1              # quantity 2: one more to go
    assert svc.projects.get(oid)["items"][0]["status"] == "done"            # quantity 1 there

    bus.publish("job.update", job("j_2", "g_fin"))
    bus.publish("job.finished", job("j_2", "g_fin", "cancelled"))
    fin = svc.projects.get(pid)["items"][1]
    assert fin["status"] == "failed" and fin["gcode_id"] == "g_fin" and fin["done_count"] == 1

    bus.publish("job.update", job("j_3", "g_fin"))
    bus.publish("job.finished", job("j_3", "g_fin", "done"))
    p = svc.projects.get(pid)
    assert p["items"][1]["status"] == "done" and p["items"][1]["done_count"] == 2
    assert p["progress"]["done"] == 2 and p["progress"]["total"] == 3 and p["next_item"] == 1

    # an older slice of the body: found through the G-code's model
    svc.gcode.files["g_body_old"] = gfile("g_body_old", a["id"])
    bus.publish("job.update", job("j_4", "g_body_old"))
    body = svc.projects.get(pid)["items"][0]
    assert body["status"] == "printing" and body["gcode_id"] == "g_body_old"
    bus.publish("job.finished", job("j_4", "g_body_old", "done"))
    p = svc.projects.get(pid)
    assert p["items"][0]["status"] == "done" and p["progress"]["fraction"] == 1.0 and p["next_item"] is None
    assert any(e["data"]["id"] == pid for e in events(bus))
    await svc.projects.stop()


async def test_manual_updates(svc):
    lib = svc.library
    ids = [lib.add(original_name=n)["id"] for n in ("head.stl", "tail.stl", "stand.stl")]
    p = await svc.projects.create_from_library(ids, "Shark")
    pid = p["id"]
    p = svc.projects.update_item(pid, 2, {"done_count": 1})                  # "I already printed the tail"
    assert p["items"][1]["status"] == "done" and p["next_item"] == 1
    p = svc.projects.update_item(pid, 2, {"quantity": 2})
    assert p["items"][1]["status"] == "pending"                              # one more copy wanted
    p = svc.projects.update_item(pid, 3, {"status": "skipped", "note": "not needed"})
    assert p["items"][2]["note"] == "not needed" and p["progress"]["total"] == 3
    p = svc.projects.update_item(pid, 1, {"status": "done"})
    assert p["items"][0]["done_count"] == 1 and p["progress"]["items_done"] == 1
    with pytest.raises(InvalidRequest):
        svc.projects.update_item(pid, 1, {"status": "eaten"})
    with pytest.raises(InvalidRequest):
        svc.projects.update_item(pid, 1, {"quantity": 0})
    with pytest.raises(NotFound):
        svc.projects.update_item(pid, 9, {"status": "done"})


async def test_persistence_and_restart(svc, tmp_path):
    m = svc.library.add(original_name="body.stl")
    p = await svc.projects.create_from_library([m["id"]], "Shark", notes="grey PLA")
    svc.projects.update_item(p["id"], 1, {"note": "print it first"})
    svc.bus.publish("job.update", job("j_9", "g_x"))   # unknown G-code: nothing happens
    await svc.projects.start()
    svc.gcode.files["g_b"] = gfile("g_b", m["id"])
    svc.bus.publish("slice.done", svc.gcode.files["g_b"])
    svc.bus.publish("job.update", job("j_5", "g_b"))
    await svc.projects.stop()
    assert (svc.config.data / "state" / "projects.json").exists()

    class Jobs:
        def history(self, limit=50):
            return [job("j_5", "g_b", "done")]                              # it finished while Forge was down

    svc.jobs = Jobs()
    again = P.create(svc.config, svc.bus, svc)
    await again.start()
    q = again.get(p["id"])
    assert q["title"] == "Shark" and q["notes"] == "grey PLA" and q["items"][0]["note"] == "print it first"
    assert q["items"][0]["status"] == "done" and q["items"][0]["job_ids"] == ["j_5"]
    again.delete(p["id"])
    assert P.create(svc.config, svc.bus, svc).list() == []
    assert m["id"] in svc.library.models                                    # models stay
    await again.stop()


async def test_slice_before_the_project_counts(svc):
    m = svc.library.add(original_name="body.stl")
    svc.gcode.files["g_pre"] = gfile("g_pre", m["id"], seconds=600, grams=3.0)
    p = await svc.projects.create_from_library([m["id"]])
    it = p["items"][0]
    assert it["status"] == "sliced" and it["gcode_id"] == "g_pre" and it["est_seconds"] == 600
    assert p["totals"] == {"est_seconds": 600, "filament_g": 3.0, "remaining_seconds": 600, "remaining_g": 3.0,
                           "estimated": False}


@pytest.fixture
async def client(svc):
    app = FastAPI()
    app.include_router(projects_api.router, prefix="/api")
    app.dependency_overrides[projects_api.get_services] = lambda: svc
    await svc.projects.start()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://forge") as c:
        yield c
    await svc.projects.stop()


async def test_api(client, svc):
    a = svc.library.add(original_name="body.stl")
    r = await client.post("/api/projects", json={"title": "Shark", "model_ids": [a["id"]]})
    assert r.status_code == 200, r.text
    pid = r.json()["id"]
    assert pid.startswith("p_")
    r = await client.post("/api/projects?wait=1", json={"source": "printables", "id": 178032, "files": "all"})
    assert r.status_code == 200, r.text
    assert len(r.json()["items"]) == 3
    listed = (await client.get("/api/projects")).json()
    assert [p["id"] for p in listed][1] == pid and len(listed) == 2
    r = await client.patch(f"/api/projects/{pid}/items/1", json={"status": "done"})
    assert r.status_code == 200 and r.json()["progress"]["fraction"] == 1.0
    assert (await client.patch(f"/api/projects/{pid}/items/1", json={"status": "eaten"})).status_code == 422
    assert (await client.patch(f"/api/projects/{pid}/items/7", json={"note": "x"})).status_code == 404
    assert (await client.get(f"/api/projects/{pid}")).json()["items"][0]["status"] == "done"
    assert (await client.post("/api/projects", json={"source": "printables", "id": "1"})).status_code == 404
    assert (await client.post("/api/projects", json={"title": "x", "model_ids": ["m_nope"]})).status_code == 404
    assert (await client.post("/api/projects", json={})).status_code == 422
    assert (await client.delete(f"/api/projects/{pid}")).json() == {"ok": True}
    assert (await client.get(f"/api/projects/{pid}")).status_code == 404
    assert a["id"] in svc.library.models
