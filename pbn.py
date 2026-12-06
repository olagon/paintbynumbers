#!/usr/bin/env python3
"""
pbn.py - turn a photo into a paint-by-numbers template.

Outputs a printable outline template with numbers, a color preview, a paint
legend, and a CSV palette. MIT licensed.

    python pbn.py photo.jpg --preset standard --size 11x14
"""
from __future__ import annotations

import argparse
import csv
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps
from scipy import ndimage
from scipy.cluster.vq import kmeans2, vq

# difficulty -> (colors, min region area as a fraction, min paintable thickness)
PRESETS = {
    "simple": (12, 0.0020, 13.0),
    "standard": (24, 0.0008, 9.0),
    "advanced": (40, 0.0003, 6.0),
}

WORK_PX = 1400  # longest side used for segmentation; output is upscaled from this
FONT_PATHS = [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "C:\\Windows\\Fonts\\arial.ttf",
]


def font(size: int) -> ImageFont.ImageFont:
    for p in FONT_PATHS:
        if Path(p).exists():
            return ImageFont.truetype(p, size)
    return ImageFont.load_default(size=size)


def rgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    """sRGB floats in 0..1 -> CIE L*a*b* (D65).

    Clustering in Lab groups colors the way an eye does rather than the way a
    monitor does, which is the single biggest quality win in this pipeline.
    """
    lin = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    m = np.array([[0.4124564, 0.3575761, 0.1804375],
                  [0.2126729, 0.7151522, 0.0721750],
                  [0.0193339, 0.1191920, 0.9503041]])
    xyz = lin @ m.T / np.array([0.95047, 1.0, 1.08883])
    d = 6 / 29
    f = np.where(xyz > d ** 3, np.cbrt(xyz), xyz / (3 * d * d) + 4 / 29)
    return np.stack([116 * f[..., 1] - 16,
                     500 * (f[..., 0] - f[..., 1]),
                     200 * (f[..., 1] - f[..., 2])], axis=-1)


def flatten(img: Image.Image, passes: int, sigma_r: float = 26.0) -> Image.Image:
    """Edge-preserving flatten - the step that makes a photo look like the
    artwork a printed kit is cut from.

    Those kits start from illustrations that are already flat fields of color.
    A photograph is continuous tone everywhere, so quantizing it straight gives
    ragged, fussy regions however good the clustering is. A blur would soften
    the very edges we are about to trace; a bilateral only averages neighbours
    whose color is already close, so the inside of a cheek goes flat while the
    line between cheek and background stays put. Iterating a 3x3 is far cheaper
    than one wide window and converges toward piecewise-flat.
    """
    if passes < 1:
        return img
    a = np.asarray(img, np.float32)
    h, w = a.shape[:2]
    for _ in range(passes):
        pad = np.pad(a, ((1, 1), (1, 1), (0, 0)), mode="edge")
        acc = np.zeros_like(a)
        wsum = np.zeros((h, w), np.float32)
        for dy in range(3):
            for dx in range(3):
                sh = pad[dy:dy + h, dx:dx + w]
                d = np.abs(sh - a).mean(axis=2)
                wt = np.exp(-(d * d) / (2.0 * sigma_r * sigma_r))
                acc += sh * wt[..., None]
                wsum += wt
        a = acc / wsum[..., None]
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def smooth_labels(labels: np.ndarray, k: int, passes: int, r: int = 2) -> np.ndarray:
    """Mode filter on the label map.

    k-means judges every pixel on color alone with no idea its neighbours
    exist, so even on a clean image the boundary between two colors comes out
    ragged. Taking the most common label in a window lets a contour relax
    toward its own curvature, which is what turns a pixel-stepped edge into a
    line worth tracing onto canvas. Ties keep the centre pixel so flat areas
    never drift.
    """
    if passes < 1:
        return labels
    size = 2 * r + 1
    for _ in range(passes):
        best = np.zeros(labels.shape, np.int32)
        best_n = np.full(labels.shape, -1.0, np.float32)
        own_n = np.zeros(labels.shape, np.float32)
        for j in range(k):
            c = ndimage.uniform_filter((labels == j).astype(np.float32), size, mode="nearest")
            m = c > best_n
            best[m] = j
            best_n[m] = c[m]
            here = labels == j
            own_n[here] = c[here]
        labels = np.where(own_n >= best_n, labels, best)
    return labels


def quantize(img: Image.Image, k: int, seed: int = 0):
    """Reduce to k colors. Returns (label map, palette as uint8 RGB)."""
    rgb = np.asarray(img, np.float32) / 255.0
    lab = rgb_to_lab(rgb).reshape(-1, 3)

    sample = lab if len(lab) <= 60000 else lab[np.random.default_rng(seed).choice(len(lab), 60000, replace=False)]
    centers, _ = kmeans2(sample, k, minit="++", iter=40, seed=seed, missing="warn")
    centers = centers[~np.isnan(centers).any(axis=1)]

    labels, _ = vq(lab, centers)
    flat = rgb.reshape(-1, 3)
    # Average the real pixels in each cluster rather than inverting the Lab
    # centroid: it lands closer to a paint you can actually mix.
    palette = np.stack([flat[labels == i].mean(axis=0) if (labels == i).any() else centers[i][:3] * 0
                        for i in range(len(centers))])
    return labels.reshape(rgb.shape[:2]).astype(np.int32), np.clip(palette * 255, 0, 255).astype(np.uint8)


def components(labels: np.ndarray, k: int):
    """Label every connected single-color region across the whole map."""
    comp = np.zeros(labels.shape, np.int32)
    n = 0
    for i in range(k):
        c, cnt = ndimage.label(labels == i)
        comp[c > 0] = c[c > 0] + n
        n += cnt
    return comp, n


def thickness(comp: np.ndarray, n: int):
    """Distance from every pixel to the nearest other region, and each
    region's peak - how thick it actually is."""
    b = np.zeros(comp.shape, bool)
    d = comp[:-1] != comp[1:]
    b[:-1] |= d
    b[1:] |= d
    d = comp[:, :-1] != comp[:, 1:]
    b[:, :-1] |= d
    b[:, 1:] |= d
    b[0] = b[-1] = True
    b[:, 0] = b[:, -1] = True
    dist = ndimage.distance_transform_edt(~b)
    return dist, np.asarray(ndimage.maximum(dist, comp, np.arange(1, n + 1)))


def merge_small(labels: np.ndarray, k: int, min_area: int, min_thick: float,
                passes: int = 4) -> np.ndarray:
    """Absorb regions nobody could paint into their most common neighbour.

    Two ways a region fails: too small, or too thin. Area alone is not enough -
    a smooth gradient quantizes into bands that are full width but a couple of
    pixels tall, which pass any area test and cannot be painted. Thinnest and
    smallest first, repeated, because merging creates new neighbours.
    """
    for _ in range(passes):
        comp, n = components(labels, k)
        if not n:
            break
        sizes = np.bincount(comp.ravel(), minlength=n + 1)
        _, thick = thickness(comp, n)
        bad = sorted((i for i in range(1, n + 1)
                      if sizes[i] < min_area or thick[i - 1] < min_thick),
                     key=lambda i: sizes[i])
        if not bad:
            break
        boxes = ndimage.find_objects(comp)
        for i in bad:
            box = boxes[i - 1]
            if box is None:
                continue
            sl = tuple(slice(max(0, s.start - 1), min(d, s.stop + 1))
                       for s, d in zip(box, labels.shape))
            mask = comp[sl] == i
            neighbours = labels[sl][ndimage.binary_dilation(mask) & ~mask]
            if neighbours.size:
                labels[sl][mask] = np.bincount(neighbours).argmax()
    return labels


def marks(labels: np.ndarray, k: int, min_area: int):
    """Where to print each number: the most interior point of each region."""
    comp, n = components(labels, k)
    if not n:
        return []
    dist, peak = thickness(comp, n)
    sizes = np.bincount(comp.ravel(), minlength=n + 1)
    where = ndimage.maximum_position(dist, comp, np.arange(1, n + 1))
    out = []
    for i in range(1, n + 1):
        if sizes[i] < min_area * 0.5:
            continue
        y, x = where[i - 1]
        out.append((x, y, int(labels[y, x]), float(peak[i - 1])))
    return out


def render(labels, palette, spots, out_size, line_width, style="flat"):
    """Upscale the label map to print size and draw the template + preview."""
    w, h = out_size
    big = np.asarray(Image.fromarray(labels.astype(np.uint8)).resize((w, h), Image.NEAREST))

    # Line hierarchy. Without it every boundary is drawn the same weight, so
    # the edge of a leaf and a ten-percent ripple in the water behind it look
    # identical and the subject disappears into the background. Measure how
    # far apart the two colours either side of a boundary really are, and give
    # the big jumps a heavier line. The threshold is a percentile of the
    # distances actually present, so it adapts to the photo instead of needing
    # a magic number that only suits one kind of picture.
    lab = rgb_to_lab(palette[None, :, :].astype(np.float32) / 255.0)[0]
    gap = np.linalg.norm(lab[:, None, :] - lab[None, :, :], axis=2)

    strength = np.zeros((h, w), np.float32)
    v = gap[big[:-1], big[1:]]
    np.maximum(strength[:-1], v, out=strength[:-1])
    np.maximum(strength[1:], v, out=strength[1:])
    v = gap[big[:, :-1], big[:, 1:]]
    np.maximum(strength[:, :-1], v, out=strength[:, :-1])
    np.maximum(strength[:, 1:], v, out=strength[:, 1:])

    edges = strength > 0
    # Capped as well as adaptive. The percentile alone demotes 65% of edges
    # whatever the picture, so a graphic image whose every boundary is a big
    # color jump came out drawn almost entirely in faint grey. Past roughly 20
    # in Lab two colors are plainly different and the line should be heavy,
    # however many of its neighbours are too.
    cut = min(np.percentile(strength[edges], 65), 20.0) if edges.any() else 0.0
    strong, weak = edges & (strength >= cut), edges & (strength < cut)
    if line_width > 1:
        strong = ndimage.binary_dilation(strong, np.ones((line_width, line_width), bool))
        weak &= ~strong

    template = np.full((h, w, 3), 255, np.uint8)
    template[weak] = 150
    template[strong] = 30
    template = Image.fromarray(template)

    scale = w / labels.shape[1]
    draw = ImageDraw.Draw(template)
    for x, y, idx, dist in spots:
        size = int(np.clip(dist * scale * 1.1, 0, 64))
        if size < 9:
            continue
        draw.text((x * scale, y * scale), str(idx + 1), font=font(size),
                  fill=(90, 90, 90), anchor="mm")

    preview = stylize(big, palette, style)
    return template, preview


def legend(palette, size=110, cols=6):
    rows = -(-len(palette) // cols)
    img = Image.new("RGB", (cols * size, rows * size + 36), "white")
    d = ImageDraw.Draw(img)
    d.text((8, 10), f"Paint legend - {len(palette)} colors", font=font(20), fill="black")
    for i, c in enumerate(palette):
        x, y = (i % cols) * size, (i // cols) * size + 36
        d.rectangle([x + 8, y + 8, x + size - 8, y + size - 34], fill=tuple(int(v) for v in c), outline="black")
        d.text((x + 10, y + size - 30), f"{i + 1}  #{c[0]:02X}{c[1]:02X}{c[2]:02X}", font=font(15), fill="black")
    return img


def _vnoise(h: int, w: int, scale: float, seed: int) -> np.ndarray:
    """Smooth value noise, bilinear-interpolated up from a coarse lattice.

    Brush direction, paper grain and the creep of a wet edge all need a field
    that varies gently across the picture rather than per-pixel static.
    """
    scale = max(1.0, scale)
    rng = np.random.default_rng(seed)
    lat = rng.random((int(h / scale) + 3, int(w / scale) + 3)).astype(np.float32)
    ys = np.arange(h, dtype=np.float32) / scale
    xs = np.arange(w, dtype=np.float32) / scale
    y0, x0 = ys.astype(int), xs.astype(int)
    v = ((ys - y0) ** 2 * (3 - 2 * (ys - y0)))[:, None]
    u = ((xs - x0) ** 2 * (3 - 2 * (xs - x0)))[None, :]
    a, b = lat[np.ix_(y0, x0)], lat[np.ix_(y0, x0 + 1)]
    c, d = lat[np.ix_(y0 + 1, x0)], lat[np.ix_(y0 + 1, x0 + 1)]
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v


def _contours(big: np.ndarray):
    """Distance to the nearest pixel of another colour, and its direction.

    The iso-lines of this field run parallel to every contour in the picture,
    which is what the dot style needs to lay its rows along.
    """
    e = np.zeros(big.shape, bool)
    e[:, :-1] |= big[:, :-1] != big[:, 1:]
    e[:, 1:] |= big[:, :-1] != big[:, 1:]
    e[:-1] |= big[:-1] != big[1:]
    e[1:] |= big[:-1] != big[1:]
    e[0] = e[-1] = True
    e[:, 0] = e[:, -1] = True
    d = ndimage.distance_transform_edt(~e).astype(np.float32)
    gy, gx = np.gradient(d)
    m = np.hypot(gy, gx)
    m[m == 0] = 1.0
    return d, gy / m, gx / m


def stylize(big: np.ndarray, palette: np.ndarray, style: str) -> Image.Image:
    """Paint the preview in a chosen medium.

    Every style samples the same label map a different way. The template never
    changes: the regions you paint are the same whichever medium you use.
    """
    h, w = big.shape
    if style == "flat":
        return Image.fromarray(palette[big])

    sc = max(1.0, w / 900.0)          # keep the texture physical, not pixel-sized
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)

    if style == "dots":
        # Dot art, not pointillism.
        #
        # The thing that makes a dot painting read as carved rather than
        # printed is that the rows curve to follow the shape they fill. Getting
        # that for free: the distance-to-the-nearest-other-colour field already
        # has iso-lines parallel to every contour, so snap each dot along the
        # gradient of that field onto the nearest band. The grid supplies the
        # spacing along the row, the snap supplies the row.
        #
        # The ground is bare paper, which is what dot work on paper sits on.
        # It does read lighter than the flat preview of the same picture -
        # measured on a photograph at thumbnail size, mean luma 181 against
        # 141 - but that is not an error here: paper between the dots is
        # paper you never paint, so the finished piece is lighter too. Do not
        # "fix" it by fattening the dots until they close the gaps; the gaps
        # are what make the rows visible, and without them this is a blur.
        canvas = np.array([250, 248, 243], np.float32)
        out = np.empty((h, w, 3), np.float32)
        out[:] = canvas
        step = max(4, int(round(8 * sc)))
        dist, gy_f, gx_f = _contours(big)
        rng = np.random.default_rng(5)
        for row in range(-1, h // step + 2):
            for col in range(-1, w // step + 2):
                cy = row * step + (rng.random() - 0.5) * step * 0.30
                cx = (col * step + ((step / 2) if row % 2 else 0)
                      + (rng.random() - 0.5) * step * 0.30)
                iy, ix = int(round(cy)), int(round(cx))
                if not (0 <= iy < h and 0 <= ix < w):
                    continue
                move = (np.floor(dist[iy, ix] / step) + 0.5) * step - dist[iy, ix]
                if abs(move) < step:                      # a longer throw is a
                    cy += gy_f[iy, ix] * move             # gradient we cannot
                    cx += gx_f[iy, ix] * move             # trust; leave it put
                    iy, ix = int(round(cy)), int(round(cx))
                    if not (0 <= iy < h and 0 <= ix < w):
                        continue
                # Vary the size, and keep a dot from spilling over the edge of
                # a narrow region: near a boundary the dots crowd and shrink.
                r = min(step * (0.34 + 0.22 * rng.random()),
                        max(1.4, dist[iy, ix] * 1.1))
                col_rgb = np.clip(palette[big[iy, ix]].astype(np.float32)
                                  * (0.87 + 0.26 * rng.random()), 0, 255)
                y0, y1 = max(0, int(cy - r - 1)), min(h, int(cy + r) + 2)
                x0, x1 = max(0, int(cx - r - 1)), min(w, int(cx + r) + 2)
                if y0 >= y1 or x0 >= x1:
                    continue
                ry = np.arange(y0, y1, dtype=np.float32)[:, None] - cy
                rx = np.arange(x0, x1, dtype=np.float32)[None, :] - cx
                # Coverage, not a hard test: at this size a hard circle is a
                # visible little square and the rows stop reading as rows.
                a = np.clip(r + 0.5 - np.sqrt(ry * ry + rx * rx), 0, 1)[..., None]
                patch = out[y0:y1, x0:x1]
                out[y0:y1, x0:x1] = patch * (1 - a) + col_rgb * a
        return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))

    if style == "oil":
        # Drag the sample along a slowly turning field, so the edge of a region
        # picks up the direction of the brush that laid it down.
        ang = _vnoise(h, w, 26 * sc, 7) * 2 * np.pi
        amp = (2.6 + 2.6 * _vnoise(h, w, 11 * sc, 9)) * sc
        sy = np.clip((yy + np.sin(ang) * amp).astype(int), 0, h - 1)
        sx = np.clip((xx + np.cos(ang) * amp).astype(int), 0, w - 1)
        rgb = palette[big[sy, sx]].astype(np.float32)
        # Impasto: paint sits unevenly, so light catches it unevenly.
        rgb *= (0.86 + 0.30 * _vnoise(h, w, 4.5 * sc, 3))[..., None]
        return Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8))

    # watercolour - a wet edge creeps, and pigment pools at the rim as it dries
    dx = (_vnoise(h, w, 34 * sc, 21) - 0.5) * 11 * sc + (_vnoise(h, w, 9 * sc, 25) - 0.5) * 3.5 * sc
    dy = (_vnoise(h, w, 34 * sc, 23) - 0.5) * 11 * sc + (_vnoise(h, w, 9 * sc, 27) - 0.5) * 3.5 * sc
    sy = np.clip((yy + dy).astype(int), 0, h - 1)
    sx = np.clip((xx + dx).astype(int), 0, w - 1)
    lab = big[sy, sx]
    rgb = palette[lab].astype(np.float32)

    # The pooled rim is the whole tell. Sample a near ring and a far one and
    # let the darkening build where several directions agree there is an edge.
    near = np.zeros((h, w), np.float32)
    far = np.zeros((h, w), np.float32)
    for ring, acc in ((2.5 * sc, near), (5.5 * sc, far)):
        d = int(round(ring))
        for ay, ax in ((d, 0), (-d, 0), (0, d), (0, -d)):
            acc += lab != lab[np.clip(yy + ay, 0, h - 1).astype(int),
                              np.clip(xx + ax, 0, w - 1).astype(int)]
    dark = np.maximum(0.58, 1 - 0.105 * near - 0.045 * far)
    grain = 0.94 + 0.12 * _vnoise(h, w, 2.2 * sc, 31)
    rgb *= (dark * grain)[..., None]
    # Washes are thin, but only just - lift a little toward the paper.
    rgb = rgb * 0.94 + np.array([250, 248, 243], np.float32) * 0.06
    return Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8))


def matcher(palette, dpi: int = 150, paper=(8.5, 11.0)):
    """Printable sheets for matching real paint to the numbers.

    Each chip is half printed color and half bare paper. You mix a paint and
    lay it in the empty half so the two meet along a hard edge, because the
    eye is far better at judging a join than two patches with a gap between
    them. There is a line to record what you used and another for the recipe,
    since hitting the same batch twice is the part that catches people out.

    Returns a list of pages.
    """
    W, H = int(paper[0] * dpi), int(paper[1] * dpi)
    m = int(0.5 * dpi)
    cols, gut = 3, int(0.16 * dpi)
    cw = (W - 2 * m - gut * (cols - 1)) // cols
    sw_h = int(0.72 * dpi)
    rule = int(0.20 * dpi)
    chip_h = sw_h + int(0.07 * dpi) + 2 * rule
    gap_y = int(0.15 * dpi)
    head = int(0.78 * dpi)
    rows = max(1, (H - 2 * m - head) // (chip_h + gap_y))
    per = cols * rows

    f_small = font(int(0.085 * dpi))
    f_mono = font(int(0.095 * dpi))
    f_title = font(int(0.20 * dpi))
    f_note = font(int(0.088 * dpi))

    pages = []
    total = -(-len(palette) // per)
    for pg, start in enumerate(range(0, len(palette), per)):
        img = Image.new("RGB", (W, H), "white")
        d = ImageDraw.Draw(img)
        d.text((m, m), f"Paint matcher - {len(palette)} colors", font=f_title, fill=(20, 20, 24))
        d.text((m, m + int(0.26 * dpi)),
               "Mix a paint and lay it in the empty half of a chip, so the two colors meet along "
               "the middle line.", font=f_note, fill=(70, 70, 80))
        d.text((m, m + int(0.40 * dpi)),
               "A join is far easier to judge than two patches with a gap. Printed swatches shift "
               "with printer, ink and paper,", font=f_note, fill=(70, 70, 80))
        d.text((m, m + int(0.52 * dpi)),
               "so treat them as a close target, not a reference - and print this at 100%, not "
               "\"fit to page\".", font=f_note, fill=(70, 70, 80))

        for k, idx in enumerate(range(start, min(start + per, len(palette)))):
            c = tuple(int(v) for v in palette[idx])
            x = m + (k % cols) * (cw + gut)
            y = m + head + (k // cols) * (chip_h + gap_y)

            half = cw // 2
            d.rectangle([x, y, x + half, y + sw_h], fill=c)
            d.rectangle([x, y, x + cw, y + sw_h], outline=(130, 130, 138), width=1)
            # Ticks instead of a full divider: the join has to stay clean, but
            # you still need to see which half to paint.
            for ty in (y, y + sw_h):
                d.line([x + half, ty, x + half, ty + (6 if ty == y else -6)],
                       fill=(130, 130, 138), width=1)

            ty = y + sw_h + int(0.05 * dpi)
            d.text((x, ty), f"{idx + 1}", font=f_mono, fill=(20, 20, 24))
            d.text((x + int(0.17 * dpi), ty),
                   f"#{c[0]:02X}{c[1]:02X}{c[2]:02X}   {c[0]},{c[1]},{c[2]}",
                   font=f_mono, fill=(70, 70, 80))
            for r, label in enumerate(("paint", "mix")):
                ly = ty + int(0.17 * dpi) + r * rule
                d.text((x, ly), label, font=f_small, fill=(140, 140, 148))
                lx = x + int(0.32 * dpi)
                d.line([lx, ly + int(0.09 * dpi), x + cw, ly + int(0.09 * dpi)],
                       fill=(190, 190, 198), width=1)

        if total > 1:
            d.text((W - m, H - m), f"{pg + 1} / {total}", font=f_small,
                   fill=(140, 140, 148), anchor="rs")
        pages.append(img)
    return pages


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Turn a photo into a paint-by-numbers template.")
    p.add_argument("photo", type=Path)
    p.add_argument("-o", "--out", type=Path, default=Path("out"))
    p.add_argument("--preset", choices=PRESETS, default="standard",
                   help="simple=12 colors, standard=24, advanced=40")
    p.add_argument("--colors", type=int, help="override the preset color count (2-255)")
    p.add_argument("--size", default="11x14", help="canvas size in inches, e.g. 11x14")
    p.add_argument("--dpi", type=int, default=150, help="150 for home printing, 300 for a print shop")
    p.add_argument("--smooth", type=int, default=3, help="median filter radius; raise to simplify detail")
    p.add_argument("--style", choices=("flat", "oil", "dots", "water"), default="flat",
                   help="how the preview is painted; the template is the same either way")
    p.add_argument("--paper", choices=("letter", "a4"), default="letter",
                   help="paper size for the paint matcher sheet")
    p.add_argument("--flatten", type=int, default=None,
                   help="edge-preserving flatten passes; default scales with the preset")
    p.add_argument("--line-width", type=int, help="outline thickness in pixels (default scales with --dpi)")
    p.add_argument("--seed", type=int, default=0)
    a = p.parse_args(argv)

    colors, area_frac, thick_base = PRESETS[a.preset]
    if a.colors:
        colors = max(2, min(255, a.colors))

    try:
        in_w, in_h = (float(v) for v in a.size.lower().split("x"))
    except ValueError:
        p.error("--size must look like 11x14")

    img = ImageOps.exif_transpose(Image.open(a.photo)).convert("RGB")
    # Crop to the canvas aspect ratio so nothing is squashed.
    img = ImageOps.fit(img, (round(in_w * 100), round(in_h * 100)), Image.LANCZOS)
    work = img.copy()
    work.thumbnail((WORK_PX, WORK_PX), Image.LANCZOS)
    if a.smooth > 1:
        work = work.filter(ImageFilter.MedianFilter(a.smooth * 2 + 1))
    # Coarser presets get flattened harder; thick_base is already the "how big
    # must a paintable shape be" knob, so reuse it rather than add a control.
    work = flatten(work, a.flatten if a.flatten is not None
                   else 2 + 2 * max(1, min(4, round(thick_base / 5))))

    labels, palette = quantize(work, colors, a.seed)
    min_area = max(16, int(labels.size * area_frac))
    min_thick = thick_base * max(labels.shape) / 1000
    labels = smooth_labels(labels, len(palette), 3)
    labels = merge_small(labels, len(palette), min_area, min_thick)
    # A mode filter can pinch a region in two or shave an island off one, so
    # merging again afterwards is what keeps "every region drawn is paintable"
    # true rather than hopeful. By now it has almost nothing left to do.
    labels = smooth_labels(labels, len(palette), 2)
    labels = merge_small(labels, len(palette), min_area, min_thick)

    out_size = (round(in_w * a.dpi), round(in_h * a.dpi))
    line = a.line_width or max(1, round(a.dpi / 120))
    template, preview = render(labels, palette, marks(labels, len(palette), min_area),
                               out_size, line, a.style)

    a.out.mkdir(parents=True, exist_ok=True)
    stem = a.photo.stem
    template.save(a.out / f"{stem}_template.png", dpi=(a.dpi, a.dpi))
    template.save(a.out / f"{stem}_template.pdf", resolution=a.dpi)
    preview.save(a.out / f"{stem}_preview.png", dpi=(a.dpi, a.dpi))
    legend(palette).save(a.out / f"{stem}_legend.png")
    sheets = matcher(palette, a.dpi, (8.27, 11.69) if a.paper == "a4" else (8.5, 11.0))
    sheets[0].save(a.out / f"{stem}_matcher.pdf", resolution=a.dpi,
                   save_all=True, append_images=sheets[1:])
    sheets[0].save(a.out / f"{stem}_matcher.png", dpi=(a.dpi, a.dpi))
    with open(a.out / f"{stem}_palette.csv", "w", newline="") as f:
        wr = csv.writer(f)
        wr.writerow(["number", "hex", "r", "g", "b"])
        for i, c in enumerate(palette):
            wr.writerow([i + 1, f"#{c[0]:02X}{c[1]:02X}{c[2]:02X}", *c])

    print(f"{len(palette)} colors, {len(marks(labels, len(palette), min_area))} numbered regions "
          f"-> {a.out}/ ({in_w:g}x{in_h:g}in @ {a.dpi}dpi)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
