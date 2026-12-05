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
    merged = pbn.merge_small(labels.copy(), 3, min_area=2000)
    after = pbn.components(merged, 3)[1]
    assert after <= before, (before, after)
    assert after == 3, f"expected 3 regions after merging, got {after}"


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
