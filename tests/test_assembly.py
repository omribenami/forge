"""Assembly checks against real triangle meshes, including thin-wall sweeps."""
from types import SimpleNamespace

import pytest
import trimesh
from fastapi import HTTPException

from forge.api.playground import Contact, contact
from forge.config import Config
from forge.events import EventBus
from forge.models.mesh import Body
from forge.playground import PlaygroundError, PlaygroundHub


@pytest.fixture
def assembly(tmp_path):
    meshes = {
        "mount": trimesh.creation.box([10, 10, 10]),
        "part": trimesh.creation.box([4, 2, 2]).apply_translation([50, 20, 10]),
    }
    library = SimpleNamespace(get=meshes.get, load_bodies=lambda mid: [Body(mid, meshes[mid])])
    services = SimpleNamespace(library=library)
    hub = services.playground = PlaygroundHub(Config(data_dir=str(tmp_path)), EventBus(), services)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(services=services)))
    return hub, request, meshes


async def test_pose_measure_and_slide(assembly):
    hub, request, _ = assembly
    scene = await hub.set_scene({
        "model_id": "mount", "model_transform": {"position": [10, 0, 0]},
        "refs": [{"id": "a", "shape": "model", "model_id": "part", "scale": 2,
                  "position": [20, 0, 0], "rotation": [0, 0, 90]}]})
    report = await contact(request, Contact(ref_id="a"))
    assert report["pairs"][0]["gap_mm"] == pytest.approx(3)
    assert hub.snapshot() == scene
    report = await contact(request, Contact(ref_id="a", direction="left"))
    assert report["pairs"][0]["state"] == "contact"
    assert hub.snapshot()["refs"][0]["position"] == [17, 0, 0]
    await hub.set_scene({"model_transform": {"position": [11, 0, 0]}})
    report = await contact(request, Contact(ref_id="base"))
    assert report["pairs"][0]["intersection_mm3"] == pytest.approx(32)
    with pytest.raises(PlaygroundError, match="overlap"):
        await contact(request, Contact(ref_id="base", direction="right"))


async def test_first_visible_thin_wall_and_miss(assembly):
    hub, request, _ = assembly
    await hub.set_scene({"model_id": "mount", "refs": [
        {"id": "wall", "shape": "surface", "size": [12, 12, .1], "position": [0, 0, 13]},
        {"id": "hidden", "shape": "sphere", "position": [0, 0, 25], "visible": False},
        {"id": "a", "shape": "cylinder", "radius": 1, "height": 2, "position": [0, 0, 50]}]})
    with pytest.raises(PlaygroundError, match="No surface"):
        await contact(request, Contact(ref_id="a", direction="right"))
    report = await contact(request, Contact(ref_id="a", direction="down"))
    assert report["position"] == [0, 0, 14.05]
    assert [p["state"] for p in report["pairs"]] == ["separated", "contact"]


async def test_proxy_identified_open_mesh_surface_only(assembly):
    hub, request, meshes = assembly
    await hub.set_scene({"model_id": "mount", "refs": [{"id": "pad", "shape": "controller"}]})
    report = await contact(request, Contact(ref_id="pad"))
    assert report["proxies"] == ["pad"]
    assert report["pairs"][0]["state"] == "overlap"
    meshes["mount"].update_faces([0, 1])
    pair = (await contact(request, Contact(ref_id="pad")))["pairs"][0]
    assert pair["intersection_mm3"] is None
    assert pair["gap_mm"] >= 0


async def test_scene_change_during_slide(assembly, monkeypatch):
    hub, request, _ = assembly
    await hub.set_scene({"model_id": "mount", "refs": [{"id": "r", "shape": "box"}]})

    async def concurrent_change(*args):
        await hub.clear()
        return {}

    monkeypatch.setattr("forge.api.playground.asyncio.to_thread", concurrent_change)
    with pytest.raises(HTTPException) as exc:
        await contact(request, Contact(ref_id="r", direction="down"))
    assert exc.value.status_code == 409
    assert hub.snapshot()["refs"] == []


async def test_remove_exact_instance(assembly):
    from forge.api.playground import Part, remove

    hub, request, _ = assembly
    item = {"shape": "model", "model_id": "part"}
    for ids in (["a", "a"], ["base"]):
        with pytest.raises(PlaygroundError):
            await hub.set_scene({"refs": [{**item, "id": key} for key in ids]})
    await hub.set_scene({"refs": [{**item, "id": key} for key in ("a", "b")]})
    with pytest.raises(HTTPException):
        await remove(request, Part(ref_id="part"))
    scene = await remove(request, Part(ref_id="a"))
    assert [r["id"] for r in scene["refs"]] == ["b"]


async def test_pin_inside_bore_is_clear_despite_overlapping_boxes(assembly):
    hub, request, meshes = assembly
    meshes["mount"] = trimesh.creation.annulus(r_min=3, r_max=6, height=10, sections=64)
    await hub.set_scene({"model_id": "mount", "refs": [
        {"id": "pin", "shape": "cylinder", "radius": 2, "height": 12}]})
    pair = (await contact(request, Contact(ref_id="pin")))["pairs"][0]
    assert pair["state"] == "separated"
    assert pair["gap_mm"] == pytest.approx(1, abs=.01)
    assert pair["intersection_mm3"] == 0
    report = await contact(request, Contact(ref_id="pin", direction="right"))
    assert report["travel_mm"] == pytest.approx(1, abs=.005)


def test_assistant_actions_use_scene_ids_and_reject_mixed_edits():
    import runpy
    from pathlib import Path
    from unittest.mock import Mock

    tool = runpy.run_path(str(Path(__file__).parents[1] / "integrations/omarchy/run"))
    api = Mock()
    args = {"operation": "playground", "ref_id": "r1", "part_action": "measure"}
    api.post.return_value = {"scene": {"refs": []}, "pairs": [{"state": "contact"}]}
    result = tool["op_playground"](api, args, {})
    api.post.assert_called_once_with("/playground/contact", {"ref_id": "r1"}, timeout=90)
    assert result["pairs"][0]["state"] == "contact"
    args.update(part_action="slide", direction="forward")
    tool["op_playground"](api, args, {})
    api.post.assert_called_with("/playground/contact", {"ref_id": "r1", "direction": "front"}, timeout=90)
    api.post.reset_mock()
    with pytest.raises(tool["Fail"]):
        tool["op_playground"](api, {**args, "clear": True}, {})
    api.post.assert_not_called()
    api.post.return_value = {"refs": []}
    tool["op_playground"](api, {"part_action": "remove", "ref_id": "r1"}, {})
    api.post.assert_called_once_with("/playground/remove", {"ref_id": "r1"})
