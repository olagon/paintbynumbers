# paintbynumbers

Turn any photo into a printable paint-by-numbers template — outlines, numbers,
a color legend, and a painted preview. No account, no upload, no subscription.
MIT licensed.

### → [Open the web app](https://olagon.github.io/paintbynumbers/)

[![The web app](docs/screenshot.jpg)](https://olagon.github.io/paintbynumbers/)

Drop in a photo, pick a difficulty, download the template. It runs entirely in
your browser — the photo never leaves your machine, and there is no server to
send it to. Works offline once the page has loaded.

There is also a Python CLI in this repo for batch work and 300 dpi output.

---

## Command line

```bash
python pbn.py beach.jpg --preset standard --size 16x20
```

It prints a one-line summary, e.g. `24 colors, 101 numbered regions -> out/
(16x20in @ 150dpi)`. The region count depends entirely on the photo — a busy
landscape gives hundreds, a simple subject on a plain background gives far fewer.

You get five files in `out/`:

| File | What it's for |
|---|---|
| `*_template.png` | the line art you print and paint on |
| `*_template.pdf` | same thing, sized for a print shop |
| `*_preview.png` | the finished look — keep it next to you while painting |
| `*_legend.png` | numbered swatches with hex codes |
| `*_palette.csv` | the same palette as data, for color-matching apps |
| `*_matcher.pdf` | print it and mix paint directly against each swatch |

The preview can be painted in a medium rather than flat fills — `--style oil`
for brushed impasto, `dots` for dot art, `water` for a wash with pigment
pooling at the rim of each shape. It only changes the preview: **the template
is identical either way**, because the regions you paint are the same
whichever medium you use. The web app has the same four as buttons.

`dots` lays its rows along the contours of each shape rather than on a grid,
which is what makes a dot painting read as carved rather than printed, and it
shows them on a dark canvas — dots need ground between them to read as dots,
and a light ground with gaps comes out about a fifth brighter than the
painting will be. Dot painters work on black for the same reason.

### Install

Needs Python 3.10+.

```bash
git clone https://github.com/olagon/paintbynumbers.git
```

```bash
cd paintbynumbers && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
```

```bash
.venv/bin/python pbn.py your-photo.jpg
```

Check it works:

```bash
.venv/bin/python test_pbn.py
```

### Options

| Flag | Default | Notes |
|---|---|---|
| `--preset` | `standard` | `simple` (12 colors), `standard` (24), `advanced` (40) |
| `--colors N` | — | override the preset, 2–255 |
| `--size WxH` | `11x14` | canvas size in inches; the photo is cropped to this ratio |
| `--dpi N` | `150` | 150 for home printing, 300 for a print shop |
| `--smooth N` | `3` | median radius; higher = less fiddly detail, try 5–7 for busy photos |
| `--flatten N` | scales with preset | edge-preserving flatten passes; higher = broader, flatter colour areas |
| `--style S` | `flat` | how the preview is painted: `flat`, `oil`, `dots` or `water` |
| `--paper S` | `letter` | paper for the matcher sheet: `letter` or `a4` |
| `--line-width N` | scales with dpi | outline thickness in pixels |
| `-o DIR` | `out` | output folder |

## Which preset?

- **simple** — kids, a first painting, a weekend. Big flat shapes, 12 paints, no mixing.
- **standard** — the sweet spot. Looks like a kit you'd buy. A few evenings.
- **advanced** — portraits, detailed landscapes. 40 colors means you'll be mixing. Days of work.

## Getting a good result

The photo matters more than any flag. What works:

- **Strong light and shadow.** Flat, evenly lit photos posterize into mush.
- **A simple background.** Busy backgrounds eat your color budget. Crop tight or blur the background first.
- **One clear subject**, large in the frame.
- **High resolution** — 2000px on the long side or better.

Faces want **fewer** colors, not more — the opposite of what seems obvious.
Skin is one long gradient, so past a point every extra color buys another
contour ring rather than more likeness: at 24 a face turns to mush, and the
same photo at 7 is clearly a person. Start at `--preset simple` and go down
from there with `--colors`. Cropping to head-and-shoulders helps too.

If the output looks too fussy, raise `--flatten` first and `--smooth` second.
If it looks too blobby, lower
it or add colors. Run it three or four times — it takes seconds.

---

## Getting it onto canvas

Three routes, cheapest to easiest.

### Route A — print the template directly onto canvas (easiest, ~$30–70)

Upload `*_template.pdf` to any canvas printing service and order it as a
stretched canvas print.

**The one thing that will ruin this:** most canvas printers apply a protective
laminate or varnish coat by default. Acrylic paint beads up and peels off a
coated canvas. **Ask for an uncoated / unvarnished / unsealed print.** If the
service has no way to specify that, use Route B instead.

Also ask for matte, and tell them not to color-correct or "enhance" — you want
the grey lines exactly as sent.

Local sign shops and print shops will often do this cheaper than the online
services, and you can actually ask them about the coating.

### Route B — print on paper, transfer to blank canvas (cheapest, best for painting)

This is what I'd do. A blank stretched canvas takes acrylic properly, and
transfer supplies cost a few dollars.

Print `*_template.png` at full size. A 16x20 won't fit on letter paper, so tile
it: in Acrobat Reader choose **Print → Poster**, set tile scale to 100%, print,
and tape the sheets together.

**B1. Graphite transfer paper — recommended.**

1. Tape a sheet of graphite transfer paper to the canvas, graphite side down.
2. Tape the printout on top, face up.
3. Trace every line with a ballpoint pen or an embossing stylus. Firm pressure.
4. Slide a piece of cardboard behind the canvas first so it doesn't flex away
   from the pen.
5. Lift and write the numbers in by hand, using the printout as your map.

Cheap, accurate, and the graphite lines disappear under the first coat of paint.
Budget an hour or two of tracing for a 16x20.

**B2. Projector — best for large canvases.**

Prop a mini projector on a stack of books, project the template onto the canvas
in a dark room, and trace with a 2H pencil. Far faster than tracing by hand on
anything 16x20 or bigger, and no distortion if you square up the projector.
A phone-sized projector is enough — you're projecting black lines on white.

**B3. Grid method — free, no equipment.**

Draw a grid on the printout, draw the same grid proportionally on the canvas in
light pencil, and copy square by square. Slow, but it costs nothing and it's how
this was done before projectors.

**B4. Iron-on transfer paper — asked about often, don't do it.**

T-shirt transfer paper does bond to canvas under an iron, but it deposits a thin
plastic polymer film. Acrylic paint doesn't adhere well to that film — it will
crack and peel later. You also have to mirror the image, and the numbers come out
backwards if you forget. Use graphite transfer paper instead; it's cheaper and it
leaves nothing behind.

(Laser toner transfer with a blender pen is the "iron-style" method that actually
works on paper, but it's inconsistent on canvas texture. Still not worth it.)

### Route C — print at home on canvas sheets (small pieces only)

Inkjet-printable canvas sheets go through a normal printer and give you a real
canvas surface. The catch is size: they come in 8.5x11, so you're limited to
small pieces unless you print panels and mount them.

Use `--size 8x10 --dpi 300` and let your printer handle the margins.

---

## Supplies

Everything below is an Amazon search link so it never goes dead. Swap in your own
picks once you've tried a few brands.

### The essentials

- [Blank stretched canvas, multipack](https://www.amazon.com/s?k=blank+stretched+canvas+16x20+multipack&tag=YOURTAG-20)
- [Acrylic paint set, 24 colors](https://www.amazon.com/s?k=acrylic+paint+set+24+colors&tag=YOURTAG-20) — covers `simple` and most of `standard`
- [Acrylic paint set, 48+ colors](https://www.amazon.com/s?k=acrylic+paint+set+48+colors&tag=YOURTAG-20) — for `advanced`, less mixing
- [Detail brush set](https://www.amazon.com/s?k=fine+detail+paint+brush+set+miniature&tag=YOURTAG-20) — you want sizes 0, 1 and 2 round, plus a small flat
- [Graphite transfer paper](https://www.amazon.com/s?k=graphite+transfer+paper+tracing&tag=YOURTAG-20) — for Route B1
- [Paint palette tray](https://www.amazon.com/s?k=paint+palette+tray+with+lid&tag=YOURTAG-20) — get one with a lid, acrylic dries fast

### Nice to have

- [Mini projector](https://www.amazon.com/s?k=mini+projector+for+tracing+art&tag=YOURTAG-20) — for Route B2
- [Inkjet printable canvas sheets](https://www.amazon.com/s?k=inkjet+printable+canvas+sheets+8.5x11&tag=YOURTAG-20) — for Route C
- [Embossing stylus set](https://www.amazon.com/s?k=embossing+stylus+set+tracing&tag=YOURTAG-20) — easier on the hand than a ballpoint
- [Tabletop easel](https://www.amazon.com/s?k=tabletop+wooden+easel+painting&tag=YOURTAG-20)
- [Acrylic varnish spray](https://www.amazon.com/s?k=acrylic+varnish+spray+matte+painting&tag=YOURTAG-20) — seal it when you're done
- [Brush cleaner and holder](https://www.amazon.com/s?k=paint+brush+cleaner+rinse+cup&tag=YOURTAG-20)

### Matching paint to the numbers

Print `*_matcher.pdf` (`--paper a4` if you are not on US Letter). Every chip is
half printed color and half bare paper: mix a paint and lay it in the empty
half so the two meet along a hard edge. The eye is far better at judging a
join than two patches with a gap between them, which is why they touch. There
is a line to record the paint and another for the recipe, since hitting the
same batch twice is the part that catches people out.

Printed swatches shift with printer, ink and paper, so treat the sheet as a
close target rather than a reference.

`*_palette.csv` gives you the exact hex for every color. Three ways to use it:

1. **Buy a big set** and eyeball the closest match. Fine for `simple` and
   `standard` — nobody is holding a colorimeter to your painting.
2. **Mix from primaries.** A good titanium white, a warm and cool version of each
   primary, plus burnt umber, will mix almost anything in the CSV.
3. **Match in-store.** Open the legend PNG on your phone at the craft store and
   hold it against the paint caps. Surprisingly effective.

---

## Affiliate links

The Amazon links above use the placeholder tag `YOURTAG-20`. If you fork this and
want them pointed at your own Amazon Associates account, swap it in one command:

```bash
sed -i '' 's/YOURTAG-20/your-tag-20/g' README.md docs/index.html
```

(Drop the `''` on Linux.) The web app's Guide carries the same links, which is why
both files are listed. There's exactly one placeholder string and it appears
nowhere in the code — the tool itself has no network access and no tracking.

The Associates agreement requires a disclosure wherever the links appear. There is
one at the foot of the Supplies section in the web app; add one here too before you
point these at a real tag.

---

## The sample

The app opens on an ulu leaf and fruit, drawn rather than photographed. That
is the point of it: everything learned from running real photographs through
this says printed kits are cut from artwork that is already flat fields of
color, and a photograph never is. So the sample is built the way such artwork
is built — large flat planes, one hard light direction, eight well-separated
colors and a key line around each shape. It holds up cut to six: **6 colors,
19 regions**, and the preview is near enough indistinguishable from the
original.

It is also the honest demonstration of what this tool can and cannot do. A
photograph of the same subject needs every step in the pipeline below and
still gives you a hundred regions. Artwork drawn for the purpose gives you
nineteen.

---

## How it works

1. Crop to the canvas aspect ratio, downscale for analysis (1400px in the CLI,
   900px in the web app).
2. Median filter to kill sensor noise and speckle.
3. **Edge-preserving flatten.** Printed kits are cut from illustrations that are
   already flat fields of color; a photograph is continuous tone everywhere, so
   quantizing it straight gives ragged, fussy regions however good the
   clustering is. A blur would soften the very edges we are about to trace, so
   this is a bilateral: it only averages neighbours whose color is already
   close, flattening the inside of a shape while leaving its boundary put.
   Iterating a small window is much cheaper than one wide one.
4. Convert sRGB to CIE L\*a\*b\*, then k-means in Lab space. Clustering in Lab
   groups colors the way an eye does rather than the way a monitor does — this is
   the single biggest quality difference versus naive RGB quantization.
5. **Mode filter on the label map.** k-means judges every pixel on color alone
   with no idea its neighbours exist, so boundaries come out stair-stepped.
   Taking the most common label in a window lets a contour relax toward its own
   curvature, which is what turns a jagged edge into a line worth tracing.
6. Merge every connected region that is too small or too thin into the
   neighbour it shares the longest border with, preferring one that survives,
   repeatedly. Without this you get thousands of three-pixel islands and an
   unpaintable template.
7. Place each number at the region's most interior point (the peak of a distance
   transform), sized to fit inside the region.
8. Upscale the label map to print resolution and draw the outlines, weighting
   each line by how far apart the two colors either side of it actually are.
   Drawn all the same weight, the edge of a leaf and a ten-percent ripple in
   the water behind it look identical and the subject disappears into its
   background. The threshold is a percentile of the distances really present,
   so it adapts to the photo rather than needing a magic number.

[`pbn.py`](pbn.py) and [`docs/pbn-worker.js`](docs/pbn-worker.js) run the same
pipeline — one for the CLI, one in a Web Worker for the browser. No ML models,
no API calls, no uploads.

Two subtleties are worth naming, because both cost real debugging:

**Area alone is not a good enough filter.** A smooth gradient quantizes into
bands that are full width but a few pixels tall. Those pass any area test and
still cannot be painted, so regions are also filtered by thickness — the peak of
the distance transform inside the region.

**Steps 5 and 6 have to be in that order, and 6 has to be last.** A mode filter
can pinch a region in two or shave an island off one; measured on a portrait, a
smoothing pass run after the final merge turned 47 regions into 48, the new one
nought pixels thick. Merging again afterwards is what makes "every region drawn
is paintable" true rather than hopeful.

### Known limits

- Regions too small to hold a legible number are left blank. Paint them from the
  preview, or raise `--smooth`.
- Outlines are upscaled from the 1400px working image, so they have faint stair
  steps. Invisible at 150dpi and above.
- No SVG output yet — vector outlines would need contour tracing.
- The web app renders at 150 dpi. Use the CLI with `--dpi 300` for a print shop.

---

## License

MIT. See [LICENSE](LICENSE). Do whatever you want with it, including selling kits
made with it.
