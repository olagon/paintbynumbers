#!/usr/bin/env python3
"""Self-check: python test_pbn.py"""
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

import pbn


def synthetic():
    """Three flat colour bands plus a speck too small to paint."""
    a = np.zeros((300, 300, 3), np.uint8)
    a[:100] = (220, 30, 30)
    a[100:200] = (30, 200, 60)
    a[200:] = (40, 60, 230)
    a[150:153, 150:153] = (255, 255, 0)  # the speck
    return Image.fromarray(a)


def test_lab():
    lab = pbn.rgb_to_lab(np.array([[1.0, 1.0, 1.0], [0.0, 0.0, 0.0]]))
    assert abs(lab[0][0] - 100) < 0.1, lab[0]
    assert abs(lab[1][0]) < 0.1, lab[1]
    assert np.abs(lab[:, 1:]).max() < 0.1, "neutral greys must have no chroma"


def test_quantize_and_merge():
    labels, palette = pbn.quantize(synthetic(), 3, seed=0)
    assert len(palette) == 3, len(palette)
    assert labels.shape == (300, 300)
    # Each band should map to one dominant label.
    for band in (slice(0, 100), slice(100, 200), slice(200, 300)):
        vals, counts = np.unique(labels[band], return_counts=True)
        assert counts.max() / counts.sum() > 0.95, f"band not flat: {dict(zip(vals, counts))}"

    before = pbn.components(labels, 3)[1]
    merged = pbn.merge_small(labels.copy(), 3, min_area=2000, min_thick=2.0)
    after = pbn.components(merged, 3)[1]
    assert after <= before, (before, after)
    assert after == 3, f"expected 3 regions after merging, got {after}"


def test_thin_bands_are_merged():
    """A region can be large and still unpaintable: a full-width band a couple
    of pixels tall passes any area test. Thickness has to catch it."""
    a = np.zeros((120, 120, 3), np.uint8)
    for y in range(120):
        a[y] = (2 * y, 120 + y // 2, 240 - 2 * y)   # smooth gradient
    # More colours than the gradient has room for, so bands come out ~4px tall.
    labels, palette = pbn.quantize(Image.fromarray(a), 32, seed=0)
    k = len(palette)

    loose = pbn.merge_small(labels.copy(), k, min_area=10, min_thick=0.0)
    comp, n = pbn.components(loose, k)
    _, thick = pbn.thickness(comp, n)
    assert thick.min() < 3.0, f"expected thin bands, thinnest was {thick.min():.2f}"

    strict = pbn.merge_small(labels.copy(), k, min_area=10, min_thick=3.0)
    comp, n = pbn.components(strict, k)
    _, thick = pbn.thickness(comp, n)
    assert thick.min() >= 3.0, f"thin band survived: thinnest is {thick.min():.2f}"
    assert n > 1, "merging collapsed the whole image instead of thickening bands"


def test_end_to_end():
    with tempfile.TemporaryDirectory() as d:
        d = Path(d)
        src = d / "shot.png"
        synthetic().save(src)
        assert pbn.main([str(src), "-o", str(d / "out"), "--colors", "4",
                         "--size", "4x4", "--dpi", "72"]) == 0
        for name in ("template.png", "template.pdf", "preview.png", "legend.png", "palette.csv"):
            f = d / "out" / f"shot_{name}"
            assert f.exists() and f.stat().st_size > 0, f

        t = Image.open(d / "out" / "shot_template.png")
        assert t.size == (288, 288), t.size
        arr = np.asarray(t.convert("L"))
        assert arr.min() < 100, "template has no lines"
        assert (arr > 200).mean() > 0.5, "template should be mostly white"


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"ok  {name}")
    print("all checks passed")
