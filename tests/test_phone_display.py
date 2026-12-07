import runpy
from pathlib import Path
from unittest.mock import Mock, patch

import pytest


@pytest.fixture
def tool():
    return runpy.run_path(str(Path(__file__).parents[1] / "integrations/omarchy/run"))


def test_show_resolves_named_model_before_opening_phone(tool):
    show = tool["op_show"]
    api = Mock(token="")
    api.get.side_effect = lambda path: [{"id": "m_one", "title": "Low-Poly Pikachu", "source": "local"}] if path == "/models" else {"title": "Low-Poly Pikachu"}
    with patch.dict(show.__globals__, {"show_phone": Mock(return_value="shown")}):
        result = show(api, {"target": "phone", "query": "Pikachu Low Poly"}, {"forge_url": "http://forge.test:8484"})
    assert "model=m_one" in result["link"]
    api.post.assert_called_once_with("/viewer/command", {"cmd": "load_model", "args": {"model_id": "m_one"}, "target": "all"})


def test_missing_named_model_does_not_open_empty_hud(tool):
    api = Mock(token="")
    api.get.return_value = []
    with pytest.raises(tool["Fail"], match="no imported model"):
        tool["op_show"](api, {"target": "phone", "query": "missing"}, {"forge_url": "http://forge.test"})


def test_phone_receives_routes_with_identical_model_and_auth(tool):
    show = tool["show_phone"]
    send = Mock(return_value=1)
    cfg = {"forge_url": "http://forge.lan:8484", "forge_tailscale_url": "http://100.64.1.2:8484"}
    with patch.dict(show.__globals__, {"omarchy_display": send, "DRY": False}):
        show(cfg, cfg["forge_url"] + "/?model=m_one&token=example", "Model")
    assert send.call_args.args[0]["urls"] == {
        "lan": "http://forge.lan:8484/?model=m_one&token=example",
        "tailscale": "http://100.64.1.2:8484/?model=m_one&token=example",
    }
