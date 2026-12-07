"""Toolpath rendering: print position, the EXPECTED-shape reference, the incremental z-buffer."""
from __future__ import annotations

import io

import numpy as np
from PIL import Image

from forge.vision.render import (ExpectedRenderer, Raster, box_toolpath, part_box, print_position,
                                 view_angles)


def colours(jpeg: bytes) -> dict[str, int]:
    arr = np.asarray(Image.open(io.BytesIO(jpeg)).convert("RGB")).astype(int)
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
    return {"printed": int(((b > r + 50) & (b > 90)).sum()),            # blue shades
            "current": int(((r > 190) & (g > 80) & (g < 160) & (b < 90)).sum()),   # orange
            "ghost": int(((abs(r - 198) < 10) & (abs(b - 210) < 10) & (abs(g - 202) < 10)).sum())}


def write_box(tmp_path, layer_h=0.2):
    segs, layers = box_toolpath((110.0, 120.0), (30.0, 20.0, 25.0), layer_h)
    path = tmp_path / "g_box.toolpath.bin"
    segs.astype("<f4").tofile(path)
    return segs, layers, path


def test_print_position_prefers_the_current_line(tmp_path):
    segs, layers, _ = write_box(tmp_path)
    mid = layers[10]
    idx, end = print_position(layers, len(segs), {"line": mid["line_start"] + 50})
    assert idx == 10
    assert end == mid["seg_start"] + round(0.5 * mid["seg_count"])
    assert print_position(layers, len(segs), {"line": 0, "layer": 10}) == (10, mid["seg_start"] + mid["seg_count"])
    assert print_position(layers, len(segs), {"line": 10 ** 9}) == (len(layers) - 1, len(segs))
    assert print_position(None, 1000, {"progress": 0.25, "layer": 3}) == (3, 250)


def test_expected_render_follows_the_print(tmp_path):
    segs, layers, path = write_box(tmp_path)
    renderer = ExpectedRenderer()
    seen = []
    for layer in (4, 60, len(layers) - 1):
        img, info = renderer.render(path, layers, {"line": layers[layer]["line_end"] - 1}, view="top")
        assert Image.open(io.BytesIO(img)).size == (448, 448)
        assert info["layer"] == layer + 1 and info["layer_count"] == len(layers)
        assert abs(info["z"] - layers[layer]["z"]) < 1e-6
        assert info["size_mm"][:2] == [30.0, 20.0] and info["center_mm"] == [110.0, 120.0]
        seen.append(colours(img))
    early, mid, done = seen
    assert early["current"] > 0 and mid["current"] > 0
    assert early["printed"] < mid["printed"] < done["printed"]   # the part grows
    assert early["ghost"] > mid["ghost"] > done["ghost"]         # what is left shrinks


def test_expected_render_without_toolpath(tmp_path):
    assert ExpectedRenderer().render(tmp_path / "missing.bin", None, {}) == (None, {})


def test_raster_keeps_infill_only_on_top_layers(tmp_path):
    segs, layers, _ = write_box(tmp_path)
    raster = Raster(segs, size=(256, 256), view=view_angles("top"), box=part_box(segs))
    raster.advance(len(segs))
    hidden_free = raster.planes()[0].sum()
    with_top = raster.planes(layers[-2]["seg_start"])[0].sum()
    assert with_top > hidden_free                     # top infill drawn on request
    raster.advance(layers[5]["seg_start"])            # going back resets the buffer
    assert raster.done == layers[5]["seg_start"] and raster.planes()[0].sum() < hidden_free


def test_unclassified_toolpath_draws_everything(tmp_path):
    segs, _, _ = write_box(tmp_path)
    segs = segs.copy()
    segs[:, 6] = 9   # "other" only
    raster = Raster(segs, size=(128, 128), view=view_angles(""), box=part_box(segs))
    raster.advance(len(segs))
    assert raster.planes()[0].sum() > 0
