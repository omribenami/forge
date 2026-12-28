"""PlaygroundHub: scene validation, merge semantics, model-reference checks, broadcasts."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from forge.config import Config
from forge.events import EventBus
from forge.playground import MAX_REFS, PlaygroundError, PlaygroundHub


class Library:
    def get(self, model_id: str) -> dict:
        if model_id != "m_known":
            raise KeyError(model_id)
        return {"id": model_id}


@pytest.fixture
def hub(tmp_path) -> PlaygroundHub:
    bus = EventBus()
    frames: list[dict] = []
    bus.listen(frames.append)
    services = SimpleNamespace(library=Library())
    pg = PlaygroundHub(Config(data_dir=str(tmp_path)), bus, services)
    pg.frames = frames  # type: ignore[attr-defined]
    return pg


def sent(hub: PlaygroundHub, kind: str) -> list[dict]:
    return [f["data"] for f in hub.frames if f["type"] == kind]  # type: ignore[attr-defined]


async def test_initial_state_and_catalog(hub):
    assert hub.snapshot() == {"model_id": None, "name": None, "refs": []}
    shapes = {c["shape"] for c in hub.catalog()}
    assert shapes == {"surface", "box", "cylinder", "sphere", "controller", "model"}
    cyl = next(c for c in hub.catalog() if c["shape"] == "cylinder")
    assert cyl["radius"] == 10.0 and cyl["height"] == 5.0


async def test_set_scene_normalises_refs(hub):
    scene = await hub.set_scene({
        "model_id": "m_known",
        "name": "controller mount",
        "refs": [{"shape": "cylinder", "position": [1, 2, 3], "radius": 3.14159}],
    })
    assert scene["model_id"] == "m_known" and scene["name"] == "controller mount"
    ref = scene["refs"][0]
    assert ref["shape"] == "cylinder" and ref["id"]
    assert ref["position"] == [1.0, 2.0, 3.0] and ref["rotation"] == [0.0, 0.0, 0.0]
    assert ref["scale"] == 1.0 and ref["visible"] is True
    assert ref["radius"] == 3.14159 and ref["height"] == 5.0  # height default filled
    assert sent(hub, "playground.state")[-1] == scene


async def test_merge_semantics_only_changes_given_keys(hub):
    await hub.set_scene({"model_id": "m_known", "refs": [{"shape": "box"}]})
    scene = await hub.set_scene({"name": "renamed"})
    assert scene["model_id"] == "m_known" and len(scene["refs"]) == 1
    assert scene["name"] == "renamed"


async def test_no_broadcast_when_nothing_changes(hub):
    await hub.set_scene({"name": "same"})
    hub.frames.clear()  # type: ignore[attr-defined]
    await hub.set_scene({"name": "same"})
    assert sent(hub, "playground.state") == []


async def test_clear_resets(hub):
    await hub.set_scene({"model_id": "m_known", "refs": [{"shape": "sphere"}]})
    scene = await hub.clear()
    assert scene == {"model_id": None, "name": None, "refs": []}
    assert sent(hub, "playground.state")[-1] == scene


async def test_bad_shapes_and_values_rejected(hub):
    for bad in (
        {"refs": "nope"},
        {"refs": [{"shape": "torus"}]},
        {"refs": [{"shape": "box", "position": [1, 2]}]},
        {"refs": [{"shape": "box", "position": [1, 2, float("nan")]}]},
        {"refs": [{"shape": "box", "color": "not-a-color"}]},
        {"refs": [{"shape": "box", "visible": "maybe"}]},
        {"refs": [{"shape": "box", "scale": 0}]},
        {"refs": [{"shape": "model"}]},  # model ref needs model_id
    ):
        with pytest.raises(PlaygroundError):
            await hub.set_scene(bad)
    # a failed set must not leave the hub half-changed
    assert hub.snapshot()["refs"] == []


async def test_unknown_model_is_404(hub):
    with pytest.raises(PlaygroundError) as err:
        await hub.set_scene({"model_id": "m_nope"})
    assert err.value.status == 404
    with pytest.raises(PlaygroundError) as err:
        await hub.set_scene({"refs": [{"shape": "model", "model_id": "m_nope"}]})
    assert err.value.status == 404


async def test_max_refs(hub):
    refs = [{"shape": "box"}] * (MAX_REFS + 1)
    with pytest.raises(PlaygroundError):
        await hub.set_scene({"refs": refs})


async def test_snapshot_is_a_copy(hub):
    await hub.set_scene({"refs": [{"shape": "box", "position": [5, 5, 5]}]})
    snap = hub.snapshot()
    snap["refs"][0]["position"][0] = 999
    assert hub.snapshot()["refs"][0]["position"][0] == 5.0


# ------------------------------------------------------------------ REST API


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from forge.app import create_app
    monkeypatch.delenv("FORGE_API_TOKEN", raising=False)
    cfg = Config(data_dir=str(tmp_path / "data"))
    with TestClient(create_app(cfg, optional_components=False)) as c:
        yield c


def test_playground_api_roundtrip(client):
    got = client.get("/api/playground").json()
    assert got["scene"] == {"model_id": None, "name": None, "refs": []}
    assert {c["shape"] for c in got["catalog"]} == {"surface", "box", "cylinder", "sphere", "controller", "model"}

    scene = client.put("/api/playground", json={
        "refs": [{"shape": "controller", "position": [0, 0, 10]}],
    }).json()
    assert scene["refs"][0]["shape"] == "controller" and scene["refs"][0]["position"] == [0.0, 0.0, 10.0]

    cleared = client.delete("/api/playground").json()
    assert cleared == {"model_id": None, "name": None, "refs": []}


def test_playground_api_errors(client):
    bad = client.put("/api/playground", json={"refs": [{"shape": "torus"}]})
    assert bad.status_code == 400 and "torus" in bad.json()["detail"]
    # with no library service the hub must not block: an unvalidated model_id is accepted
    ok = client.put("/api/playground", json={"model_id": "m_any"})
    assert ok.status_code == 200 and ok.json()["model_id"] == "m_any"



async def test_primary_transform_broadcast_and_preserved_by_ref_edit(hub):
    transform = {"position": [10, -20, 30], "rotation": [90, 0, 45], "scale": 1.5, "visible": False}
    state = await hub.set_scene({"model_id": "m_known", "model_transform": transform})
    assert state["model_transform"] == transform
    state = await hub.set_scene({"refs": [{"shape": "box"}]})
    assert state["model_transform"] == transform
    assert sent(hub, "playground.state")[-1] == state


async def test_invalid_transform_leaves_scene_unchanged(hub):
    await hub.set_scene({"name": "original", "refs": [{"shape": "box"}]})
    before = hub.snapshot()
    for transform in ([], {"scale": -1}, {"rotation": [0, float("inf"), 0]}, {"visible": "wrong"}):
        with pytest.raises(PlaygroundError):
            await hub.set_scene({"name": "changed", "model_transform": transform})
        assert hub.snapshot() == before


async def test_invalid_refs_do_not_partially_change_scene(hub):
    before = hub.snapshot()
    with pytest.raises(PlaygroundError):
        await hub.set_scene({"model_id": "m_known", "refs": [{"shape": "invalid"}]})
    assert hub.snapshot() == before


@pytest.fixture
def connection(hub):
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(services=SimpleNamespace(playground=hub))))


async def test_capture_targets_and_forgets_pixels(connection, hub):
    import asyncio
    from forge.api.playground import Capture, Reply, capture, respond

    task = asyncio.create_task(capture(connection, Capture(display="pc")))
    await asyncio.sleep(0)
    key = sent(hub, "playground.capture")[-1]["key"]
    reply = Reply(display="phone", selected="base", model_id="m_known", jpeg="/9j/test")
    assert not (await respond(connection, key, reply))["accepted"]
    reply.display = "pc"
    assert (await respond(connection, key, reply))["accepted"]
    assert (await task)["jpeg"] == reply.jpeg
    assert not hub.captures
    assert reply.jpeg not in str(hub.frames)


async def test_align_rotates_off_center_point_and_rejects_stale_focus(connection, hub):
    from fastapi import HTTPException
    from forge.api.playground import Focus, Mate, mate, set_focus

    await hub.set_scene({"model_id": "m_known", "refs": [{"shape": "box", "id": "moving", "position": [10,0,0]}]})
    picks = [{"part":"base", "point_mm":[0,0,5], "normal":[0,0,1]},
             {"part":"moving", "point_mm":[12,0,0], "normal":[1,0,0]}]
    await set_focus(connection, Focus(display="pc", model_id="m_known", selected="moving", picks=picks))
    action = Mate(ref_id="moving", picks=picks)
    scene = await mate(connection, action)
    assert scene["refs"][0]["position"] == [0,0,7]
    assert scene["refs"][0]["rotation"] == [0,90,0]
    with pytest.raises(HTTPException):
        await mate(connection, action)


async def test_physics_settings_follow_their_parts(hub):
    refs = [{"id": "mag", "shape": "cylinder"}, {"id": "lid", "shape": "box"}]
    scene = await hub.set_scene({"refs": refs, "physics": {
        "base": {"material": "PETG", "held": True}, "mag": {"material": "n42", "glued_to": "lid", "flip": 1},
        "gone": {"held": True}}})
    assert scene["physics"] == {"base": {"material": "petg", "held": True},
                                "mag": {"material": "n42", "glued_to": "lid", "flip": True}}
    assert (await hub.set_scene({"name": "x"}))["physics"] == scene["physics"]
    scene = await hub.set_scene({"refs": refs[:1]})
    assert scene["physics"]["mag"] == {"material": "n42", "flip": True}
    for bad in ([], {"mag": 1}, {"mag": {"material": "cheese"}}, {"mag": {"held": "maybe"}}, {"mag": {"glued_to": "mag"}}):
        with pytest.raises(PlaygroundError):
            await hub.set_scene({"physics": bad})
    assert hub.snapshot() == scene
    assert "physics" not in await hub.clear()


async def test_the_scene_survives_a_restart(hub):
    kept = await hub.set_scene({"model_id": "m_known", "name": "fit", "refs": [{"shape": "box"}, {"shape": "model", "model_id": "m_known"}],
                                "physics": {"base": {"material": "petg"}}})
    again = PlaygroundHub(hub.config, EventBus(), hub.services)
    await again.start()
    assert again.snapshot() == kept
    # A model deleted meanwhile takes only itself along.
    fewer = PlaygroundHub(hub.config, EventBus(), SimpleNamespace(library=SimpleNamespace(get=lambda _: None)))
    await fewer.start()
    assert fewer.snapshot()["model_id"] is None and [r["shape"] for r in fewer.snapshot()["refs"]] == ["box"]
    await hub.clear()
    empty = PlaygroundHub(hub.config, EventBus(), hub.services)
    await empty.start()
    assert empty.snapshot()["refs"] == [] and empty.snapshot()["model_id"] is None
