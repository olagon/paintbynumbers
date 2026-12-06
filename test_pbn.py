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


def test_flatten_keeps_edges():
    """A bilateral has to do the opposite of a blur at a boundary: flatten
    either side of it while leaving the boundary itself exactly where it was.
    """
    rng = np.random.default_rng(0)
    a = np.zeros((80, 80, 3), np.uint8)
    a[:, :40] = 40
    a[:, 40:] = 210
    a = np.clip(a + rng.normal(0, 12, a.shape), 0, 255).astype(np.uint8)

    before = np.asarray(Image.fromarray(a), np.float32)
    after = np.asarray(pbn.flatten(Image.fromarray(a), 6), np.float32)

    # Flat areas get flatter.
    assert after[:, 5:35].std() < before[:, 5:35].std() / 3, "left side was not flattened"
    assert after[:, 45:75].std() < before[:, 45:75].std() / 3, "right side was not flattened"
    # The step stays a step, in the same place and the same size.
    jump = after[:, 40].mean() - after[:, 39].mean()
    assert jump > 120, f"the edge was blurred away: step of only {jump:.0f}"


def test_smooth_labels_eases_contours():
    """A ragged boundary should relax, and a lone speckle should vanish,
    without the mode filter dragging a flat area anywhere."""
    rng = np.random.default_rng(1)
    labels = np.zeros((60, 60), np.int32)
    for y in range(60):                       # a jagged vertical boundary
        labels[y, 30 + rng.integers(-3, 4):] = 1
    labels[10, 10] = 1                        # one stray pixel in flat ground

    def boundary(l):
        return int((l[:, :-1] != l[:, 1:]).sum() + (l[:-1] != l[1:]).sum())

    rough = boundary(labels)
    out = pbn.smooth_labels(labels.copy(), 2, passes=2)
    assert boundary(out) < rough, f"contour got rougher: {rough} -> {boundary(out)}"
    assert out[10, 10] == 0, "a lone speckle should be absorbed"
    assert out[:, :25].sum() == 0 and (out[:, 35:] == 1).all(), "flat areas drifted"


def test_styles_differ_but_keep_the_shapes():
    """Each style repaints the same regions a different way. It must actually
    change the picture, and must not quietly change what you paint."""
    rng = np.random.default_rng(3)
    labels = np.zeros((90, 120), np.int32)
    labels[20:70, 30:90] = 1
    labels[35:55, 45:75] = 2
    palette = np.array([[40, 60, 120], [90, 160, 80], [230, 220, 190]], np.uint8)

    outs = {st: np.asarray(pbn.stylize(labels, palette, st), np.int16)
            for st in ("flat", "oil", "dots", "water")}
    for st, a in outs.items():
        assert a.shape == (90, 120, 3), (st, a.shape)

    flat = outs["flat"]
    for st in ("oil", "dots", "water"):
        assert np.abs(outs[st] - flat).mean() > 1.0, f"{st} looks identical to flat"

    # The middle of a big region keeps its colour: a style textures a shape,
    # it does not move it somewhere else.
    for st in ("oil", "water"):
        mid = outs[st][44, 59]
        assert np.abs(mid - palette[2].astype(np.int16)).max() < 70, (st, mid)


def test_dots_follow_the_contours():
    """The dot style must lay its rows along the shape, not on a grid.

    Measured on a disc: with the contour snap the period-8 component of the
    radial coverage profile holds 0.145 of the spectrum; with the snap
    disabled it holds 0.013. Anything above about 0.07 can only come from
    rows that know where the edge is. The second check keeps the ground
    visible - dots fattened until they close the gaps score just as well on
    banding and stop looking like dots.
    """
    lab = np.zeros((300, 300), np.int32)
    yy, xx = np.mgrid[0:300, 0:300]
    lab[(yy - 150) ** 2 + (xx - 150) ** 2 < 110 * 110] = 1
    # Both colours well clear of bare paper, so "painted" is unambiguous.
    palette = np.array([[200, 120, 60], [40, 90, 160]], np.uint8)
    im = np.asarray(pbn.stylize(lab, palette, "dots")).astype(int)

    painted = np.abs(im - np.array([250, 248, 243])).sum(2) > 24
    dist = pbn._contours(lab)[0]
    inside = lab == 1

    prof = [painted[inside & (np.abs(dist - k) < 0.5)].mean()
            for k in range(4, 96)
            if (inside & (np.abs(dist - k) < 0.5)).sum() > 40]
    prof = np.array(prof) - np.mean(prof)
    power = np.abs(np.fft.rfft(prof))
    share = power[round(len(prof) / 8.0)] / power[1:].sum()
    assert share > 0.07, f"rows are not following the contour: {share:.3f}"

    cover = painted[inside].mean()
    assert 0.5 < cover < 0.9, f"ground should show between the dots, cover {cover:.2f}"


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"ok  {name}")
    print("all checks passed")
