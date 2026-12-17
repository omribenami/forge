"""G-code parser and GcodeStore."""
from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pytest

from forge.config import Config
from forge.models import gcode as G

FIX = Path(__file__).parent / "fixtures"


def toolpath(path: Path) -> np.ndarray:
    return np.fromfile(path, dtype="<f4").reshape(-1, 7)


def check_layer_table(layers: list[dict], line_count: int, seg_count: int) -> None:
    assert layers[0]["line_start"] == 0 and layers[0]["seg_start"] == 0
    for a, b in zip(layers, layers[1:]):
        assert a["line_end"] == b["line_start"]
        assert a["seg_start"] + a["seg_count"] == b["seg_start"]
    assert layers[-1]["line_end"] == line_count
    assert sum(lay["seg_count"] for lay in layers) == seg_count


def test_prusaslicer_file(tmp_path):
    out = tmp_path / "tp.bin"
    res = G.parse_gcode(FIX / "prusa_small.gcode", out)
    assert res["line_count"] == len((FIX / "prusa_small.gcode").read_text().splitlines())
    assert [lay["z"] for lay in res["layers"]] == [0.2, 0.4, 0.6]
    assert [lay["seg_count"] for lay in res["layers"]] == [6, 66, 4]
    check_layer_table(res["layers"], res["line_count"], res["segment_count"])
    lines = (FIX / "prusa_small.gcode").read_text().splitlines()
    assert lines[res["layers"][1]["line_start"]] == ";LAYER_CHANGE"

    tp = toolpath(out)
    assert tp.shape == (76, 7)
    # the purge line belongs to layer 0 and is typed "other"
    assert tp[0].tolist() == pytest.approx([0, 0, 0.28, 0.5, 140, 0.28, 9])
    types = {int(t) for t in tp[:, 6]}
    assert types == {1, 2, 3, 4, 5, 6, 7, 8, 9}
    skirt = tp[tp[:, 6] == 7]
    assert skirt[0].tolist() == pytest.approx([100, 100, 0.2, 110, 100, 0.2, 7])
    # the wipe move (negative E) is travel: no segment ends at x=106
    assert not np.any(np.isclose(tp[:, 3], 106))
    # G3 quarter arc around (110,100), r=10, from (110,90) to (120,100)
    arc = tp[(tp[:, 6] == 4)][:-1]
    assert len(arc) > 8
    radii = np.hypot(arc[:, 3] - 110, arc[:, 4] - 100)
    assert radii == pytest.approx(np.full(len(arc), 10.0), abs=1e-3)
    assert arc[-1, 3:5].tolist() == pytest.approx([120, 100])
    # G2 half circle (CW) from (120,120) to (110,120) passes below the centre (115,115)
    bridge = tp[tp[:, 6] == 8]
    assert bridge[-1, 3:5].tolist() == pytest.approx([110, 120])
    assert bridge[:, 4].min() == pytest.approx(115, abs=0.05)
    # G91 relative move with relative E, then absolute again
    support = tp[tp[:, 6] == 6]
    assert support[1, 3:5].tolist() == pytest.approx([105, 130])
    assert support[2, 3:5].tolist() == pytest.approx([120, 130])
    # bbox frames the print (the purge line is excluded)
    assert res["bbox"] == {"min": [100.0, 90.0, 0.2], "max": [120.0, 130.0, 0.6]}
    assert res["max_z"] == 0.6

    info = G.summarize(res)
    assert info["est_seconds"] == 3723
    assert info["filament_mm"] == pytest.approx(123.45)
    assert info["filament_g"] == pytest.approx(0.37)
    assert info["slicer"] == "PrusaSlicer 2.9.7"
    s = info["settings"]
    assert s["layer_height"] == 0.2 and s["infill"] == 15 and s["supports"] is True and s["brim"] is False
    assert s["nozzle_temp"] == 210 and s["bed_temp"] == 65 and s["first_layer_nozzle_temp"] == 215
    assert info["profile"] == "0.20 mm NORMAL (test)"


def test_cura_file_absolute_e(tmp_path):
    res = G.parse_gcode(FIX / "cura_small.gcode", tmp_path / "tp.bin")
    assert [lay["z"] for lay in res["layers"]] == [0.2, 0.4]
    assert [lay["seg_count"] for lay in res["layers"]] == [5, 3]
    check_layer_table(res["layers"], res["line_count"], res["segment_count"])
    tp = toolpath(tmp_path / "tp.bin")
    assert [int(t) for t in tp[:, 6]] == [9, 1, 1, 4, 3, 2, 6, 7]
    info = G.summarize(res)
    assert info["est_seconds"] == 600
    assert info["filament_mm"] == 500
    assert info["filament_g"] == pytest.approx(math.pi * 0.875 ** 2 * 500 / 1000 * 1.24, abs=0.01)
    assert info["slicer"] == "Cura 5.4.0"
    assert info["settings"]["layer_height"] == 0.2


def test_layers_without_markers(tmp_path):
    src = tmp_path / "plain.gcode"
    src.write_text("G90\nM82\nG92 E0\nG1 Z0.2\nG1 X0 Y0\nG1 X10 Y0 E1\nG1 X10 Y10 E2\n"
                   "G1 Z0.4\nG1 X0 Y10 E3\nG1 Z0.6\nG1 X0 Y0 E4\nM84\n")
    res = G.parse_gcode(src, tmp_path / "tp.bin")
    assert [lay["z"] for lay in res["layers"]] == [0.2, 0.4, 0.6]
    assert [lay["line_start"] for lay in res["layers"]] == [0, 7, 9]
    assert [lay["seg_count"] for lay in res["layers"]] == [2, 1, 1]
    check_layer_table(res["layers"], res["line_count"], res["segment_count"])


def test_radius_arcs_line_numbers_and_units(tmp_path):
    src = tmp_path / "arc.gcode"
    src.write_text("G21\nM83\nG1 Z0.2 F600\nN10 G1 X0 Y0*33\nG2 X10 Y0 R5 E1\nG20\nG1 X1 Y0 E0.1\nG21\n")
    res = G.parse_gcode(src, tmp_path / "tp.bin")
    tp = toolpath(tmp_path / "tp.bin")
    arc = tp[:-1]
    assert len(arc) > 10
    assert arc[-1, 3:5].tolist() == pytest.approx([10, 0], abs=1e-4)
    # CW from (0,0) to (10,0) around (5,0) passes above the centre
    assert arc[:, 4].max() == pytest.approx(5, abs=0.05)
    assert tp[-1, 3:5].tolist() == pytest.approx([25.4, 0])
    assert res["segment_count"] == len(tp)


def test_type_names():
    assert G.type_code("External perimeter") == G.OUTER
    assert G.type_code("Outer wall") == G.OUTER
    assert G.type_code("WALL-INNER") == G.INNER
    assert G.type_code("Sparse infill") == G.INFILL
    assert G.type_code("Internal solid infill") == G.SOLID
    assert G.type_code("Top surface") == G.TOP
    assert G.type_code("Support interface") == G.SUPPORT
    assert G.type_code("Skirt/Brim") == G.SKIRT
    assert G.type_code("Internal Bridge") == G.BRIDGE
    assert G.type_code("Something new") == G.OTHER
    assert G.parse_duration("1d 2h 3m 4s") == 93784
    assert G.parse_duration("45s") == 45


@pytest.fixture
def store(tmp_path):
    return G.GcodeStore(Config(data_dir=str(tmp_path / "data")))


def test_store_add_get_list_delete(store, tmp_path):
    meta = store.add_file(FIX / "prusa_small.gcode", "small.gcode", model_id="m_x",
                          settings={"profile": "biqu-b1", "infill": 20}, profile="biqu-b1")
    gid = meta["id"]
    assert gid.startswith("g_")
    assert meta["layer_count"] == 3 and meta["line_count"] == 88 and meta["segment_count"] == 76
    assert meta["model_id"] == "m_x" and meta["profile"] == "biqu-b1"
    assert meta["settings"]["infill"] == 20 and meta["settings"]["layer_height"] == 0.2
    assert meta["size_bytes"] == (FIX / "prusa_small.gcode").stat().st_size
    assert store.get(gid) == meta
    assert store.path(gid).read_bytes() == (FIX / "prusa_small.gcode").read_bytes()
    assert store.toolpath_path(gid).stat().st_size == 76 * 7 * 4
    layers = store.layers(gid)
    assert len(layers) == 3
    assert store.layer_for_line(gid, 0) == 0
    assert store.layer_for_line(gid, layers[1]["line_start"]) == 1
    assert store.layer_for_line(gid, 10_000) == 2
    other = store.add_file((FIX / "cura_small.gcode").read_bytes(), "../evil/cura.gcode")
    assert other["name"] == "cura.gcode"
    assert [m["id"] for m in store.list()] == [other["id"], gid]
    store.delete(gid)
    with pytest.raises(KeyError):
        store.get(gid)
    with pytest.raises(G.GcodeNotFound):
        store.layers(gid)
    with pytest.raises(G.GcodeNotFound):
        store.get("../../etc/passwd")
    assert [m["id"] for m in store.list()] == [other["id"]]


def test_store_refuses_to_delete_the_printing_file(tmp_path):
    class Jobs:
        def __init__(self):
            self.job = None

        def current(self):
            return self.job

    class Svc:
        jobs = Jobs()

    store = G.GcodeStore(Config(data_dir=str(tmp_path / "data")), None, Svc())
    gid = store.add_file(FIX / "cura_small.gcode", "c.gcode")["id"]
    Svc.jobs.job = {"gcode_id": gid, "state": "printing"}
    with pytest.raises(G.GcodeInUse):
        store.delete(gid)
    Svc.jobs.job = {"gcode_id": gid, "state": "done"}
    assert store.delete(gid)


def test_store_move_and_async(store, tmp_path):
    import asyncio
    src = tmp_path / "sliced.gcode"
    src.write_bytes((FIX / "prusa_small.gcode").read_bytes())
    meta = asyncio.run(store.add_file_async(src, "sliced.gcode", move=True))
    assert not src.exists()
    assert store.path(meta["id"]).exists()



def test_gcode_flavor_is_recorded(tmp_path):
    prusa = G.summarize(G.parse_gcode(FIX / "prusa_small.gcode", tmp_path / "a.bin"))["settings"]
    cura = G.summarize(G.parse_gcode(FIX / "cura_small.gcode", tmp_path / "b.bin"))["settings"]
    assert "gcode_flavor" not in prusa                  # this fixture carries no settings footer
    assert cura["gcode_flavor"] == "marlin"             # ;FLAVOR:Marlin


def test_prusaslicer_footer_flavor_is_recorded(tmp_path):
    src = tmp_path / "k.gcode"
    src.write_text((FIX / "prusa_small.gcode").read_text()
                   + "; prusaslicer_config = begin\n; gcode_flavor = klipper\n; prusaslicer_config = end\n")
    assert G.summarize(G.parse_gcode(src, tmp_path / "k.bin"))["settings"]["gcode_flavor"] == "klipper"


FOOTER = "; prusaslicer_config = begin\n; gcode_flavor = klipper\n; prusaslicer_config = end\n"


@pytest.mark.parametrize(("head", "tail", "flavor"), [
    ("G28\n", FOOTER, "klipper"),                        # PrusaSlicer: settings at the end
    (";FLAVOR:Marlin\n;TIME:60\nG28\n", "", "marlin"),    # Cura: in the header
    ("G28\n", "", None),
])
def test_read_gcode_flavor(tmp_path, head, tail, flavor):
    path = tmp_path / "f.gcode"
    path.write_text(head + "G1 X2 E0.1\n" * 50000 + tail)  # head and tail windows only, not the middle
    assert G.read_gcode_flavor(path, window=4096) == flavor
