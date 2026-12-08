"""ViewerHub: command validation, the shared state, display targeting, broadcasts."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from forge.config import Config
from forge.events import EventBus
from forge.viewer import DEFAULT_CAMERA, ViewerCommandError, ViewerHub


class Library:
    def get(self, model_id: str) -> dict:
        if model_id != "m_known":
            raise KeyError(model_id)
        return {"id": model_id}


class Gcode:
    async def get(self, gcode_id: str) -> dict:
        return {"id": gcode_id, "layer_count": 101}


@pytest.fixture
def hub() -> ViewerHub:
    bus = EventBus()
    frames: list[dict] = []
    bus.listen(frames.append)
    services = SimpleNamespace(library=Library(), gcode=Gcode(),
                               jobs=SimpleNamespace(current=lambda: {"id": "j_1", "gcode_id": "g_live"}))
    viewer = ViewerHub(Config(), bus, services)
    viewer.frames = frames
    return viewer


def sent(hub: ViewerHub, kind: str) -> list[dict]:
    return [f["data"] for f in hub.frames if f["type"] == kind]


async def test_rotate_accumulates_and_wraps(hub):
    await hub.command({"cmd": "set_view", "args": {"preset": "front"}})
    await hub.command({"cmd": "rotate", "args": {"yaw": 150}})
    state = await hub.command({"cmd": "rotate", "args": {"yaw": 60, "pitch": 120}})
    assert state["camera"]["yaw"] == -150.0 and state["camera"]["pitch"] == 90.0
    assert sent(hub, "viewer.command")[-1] == {"cmd": "rotate", "args": {"yaw": 60.0, "pitch": 120.0, "roll": 0.0},
                                               "target": "all"}
    assert sent(hub, "viewer.state")[-1]["camera"]["yaw"] == -150.0


async def test_presets_zoom_explode_and_reset(hub):
    state = await hub.command({"cmd": "set_view", "args": {"preset": "top"}})
    assert (state["camera"]["yaw"], state["camera"]["pitch"]) == (0.0, 90.0)
    state = await hub.command({"cmd": "zoom", "args": {"factor": 2}})
    assert state["camera"]["distance"] == 0.5
    state = await hub.command({"cmd": "zoom", "args": {"factor": 1000}})
    assert state["camera"]["distance"] == 0.1
    assert (await hub.command({"cmd": "explode", "args": {"amount": 3}}))["explode"] == 1.0
    await hub.command({"cmd": "isolate_part", "args": {"part_id": "p2"}})
    await hub.command({"cmd": "highlight_part", "args": {"part_id": "p3"}})
    state = await hub.command({"cmd": "auto_rotate", "args": {"on": True, "speed": 20}})
    assert state["focus_part"] == "p2" and state["isolated"] and state["highlight_part"] == "p3"
    assert state["auto_rotate"] and state["auto_rotate_speed"] == 20
    state = await hub.command({"cmd": "show_all"})
    assert state["focus_part"] is None and not state["isolated"] and state["highlight_part"] is None
    state = await hub.command({"cmd": "reset"})
    assert state["camera"] == DEFAULT_CAMERA and state["explode"] == 0 and not state["auto_rotate"]


async def test_loading_modes_and_layers(hub):
    with pytest.raises(ViewerCommandError) as err:
        await hub.command({"cmd": "load_model", "args": {"model_id": "m_nope"}})
    assert err.value.status == 404
    state = await hub.command({"cmd": "load_model", "args": {"model_id": "m_known"}})
    assert state["model_id"] == "m_known" and state["mode"] == "hologram"
    state = await hub.command({"cmd": "load_gcode", "args": {"gcode_id": "g_7"}})
    assert state["gcode_id"] == "g_7" and state["mode"] == "toolpath"
    state = await hub.command({"cmd": "layer", "args": {"fraction": 0.5}})
    assert state["layer"] == 50 and sent(hub, "viewer.command")[-1]["args"] == {"fraction": 0.5, "index": 50}
    assert (await hub.command({"cmd": "layer", "args": {"index": 7}}))["layer"] == 7
    state = await hub.command({"cmd": "live"})
    assert state["mode"] == "live" and state["gcode_id"] == "g_live"
    assert (await hub.command({"cmd": "mode", "args": {"mode": "xray"}}))["mode"] == "xray"
    for bad in ({"cmd": "mode", "args": {"mode": "disco"}}, {"cmd": "spin"}, {"cmd": "layer", "args": {}},
                {"cmd": "zoom", "args": {"factor": 0}}, {"cmd": "zoom", "args": {"factor": "big"}},
                {"cmd": "say", "args": {"text": "  "}}, {"cmd": "set_view", "args": {"preset": "under"}},
                {"cmd": "auto_rotate", "args": {"on": "maybe"}}, {"cmd": "rotate", "args": {"yaw": float("nan")}},
                "rotate"):
        with pytest.raises(ViewerCommandError):
            await hub.command(bad)


async def test_transient_commands_change_no_state(hub):
    hub.frames.clear()
    await hub.command({"cmd": "say", "args": {"text": "This is the hinge"}})
    await hub.command({"cmd": "scan"})
    assert [f["type"] for f in hub.frames] == ["viewer.command", "viewer.command"]


async def test_displays_and_targets(hub):
    tablet = hub.register_display("tablet")
    phone = hub.register_display("phone")
    assert [d["kind"] for d in sent(hub, "viewer.state")[-1]["displays"]] == ["tablet", "phone"]
    before = hub.snapshot()["camera"]
    state = await hub.command({"cmd": "rotate", "args": {"yaw": 90}, "target": "tablet"})
    assert state["camera"] == before                           # only that display turns
    assert sent(hub, "viewer.command")[-1]["target"] == "tablet"
    await hub.command({"cmd": "zoom", "args": {"factor": 2}, "target": phone["id"]})
    with pytest.raises(ViewerCommandError) as err:
        await hub.command({"cmd": "scan", "target": "projector"})
    assert err.value.status == 404
    hub.unregister_display(tablet["id"])
    assert [d["id"] for d in hub.displays()] == [phone["id"]]
    assert [d["kind"] for d in sent(hub, "viewer.state")[-1]["displays"]] == ["phone"]


async def test_supports_toggle_is_shared_state(hub):
    viewer = hub
    assert viewer.state["supports"] is True
    await viewer.command({"cmd": "supports", "args": {"on": False}})
    assert viewer.state["supports"] is False
    assert sent(viewer, "viewer.command")[-1]["args"] == {"on": False}
    await viewer.command({"cmd": "supports", "args": {"on": "on"}})
    assert viewer.state["supports"] is True
    with pytest.raises(ViewerCommandError):
        await viewer.command({"cmd": "supports", "args": {"on": "maybe"}})
