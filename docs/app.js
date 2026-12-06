'use strict';

const $ = (id) => document.getElementById(id);
const ANALYSIS = 900;   // longest side used for segmentation
const DPI = 150;        // print resolution of the downloads

const PRESETS = { simple: { colors: 12, detail: 4 }, standard: { colors: 24, detail: 3 }, advanced: { colors: 40, detail: 2 } };
const MIN_FRAC = [0.00012, 0.0003, 0.0007, 0.0015, 0.003];
// Minimum paintable thickness (inradius) in analysis pixels, scaled to ANALYSIS.
const MIN_THICK = [4, 6, 9, 13, 18];
const DETAIL_NAME = ['tiny', 'small', 'medium', 'large', 'very large'];

let source = null;        // ImageBitmap or HTMLCanvasElement
let worker = null;
let timer = null;
let runToken = 0;         // so a slow start cannot draw over a newer request
const urls = [];

/* Start the worker from a copy we fetched ourselves rather than from its path.

   `new Worker('pbn-worker.js')` takes whatever is in the HTTP cache, and
   GitHub Pages serves this with a ten-minute max-age - so a returning visitor
   runs the previous pipeline behind the current page. It cost three wrong
   readings to notice that during a deploy, and it is only cosmetic while the
   two halves still agree about their messages; the day a field is renamed it
   becomes a page that half works and shows nothing wrong. Revalidating costs
   one request that normally comes back 304.

   Both ways this can fail end up back on the plain path, because a possibly
   stale worker beats no worker: the fetch itself can be refused, and a page
   served under `worker-src 'self'` will take the fetch and then refuse to
   start a worker from a blob. */
const workerURL = fetch('pbn-worker.js', { cache: 'no-cache' })
  .then((r) => (r.ok ? r.text() : Promise.reject(new Error(r.status))))
  .then((src) => URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
  .catch(() => 'pbn-worker.js');

/* A sample so the page shows what it does before you've picked anything.
   Drawn here rather than shipped as a file: smooth gradients posterize well,
   which is exactly what this tool is for. */
/* The sample: an ulu leaf and fruit, drawn rather than photographed.

   Everything learned from running real photographs through this says the same
   thing - printed kits are cut from artwork that is already flat fields of
   colour, and a photograph never is. So the sample is built the way such
   artwork is built: large flat planes, one hard light direction, a deliberate
   palette of eight well-separated colours, and a key line around each shape.
   It is meant to survive being reduced to six, and to be worth hanging. */
const ULU = {
  night: '#16343a', glow: '#27565a', back: '#1d3d24', shade: '#2f6b34',
  lit: '#5a9442', fruit: '#93b544', pale: '#cfd98a', ink: '#0d1a1c',
};

/* An ulu leaf, built properly on the third try.

   It is pinnate: lobes attach at intervals ALONG a midrib, angled forward,
   each tapering from a broad base to a point, with the sinus between them
   cut nearly to the rib. Two earlier attempts got this wrong in opposite
   directions - a width function along the midrib gave small scalloped bumps
   on a stick, and round-capped strokes gave constant-width sausages
   radiating from one point, a palm fan. Only a real polygon tapers, because
   the lobe tip is a single point. */
function uluLeafPath(g, L, W, n) {
  const sinus = W * 0.17;                               // how close the cut comes to the rib
  /* Lobe length against lobe base is what decides whether this reads as ulu
     or as an olive branch. The base is fixed at L/n by the spacing, so the
     length has to stay near twice it - slender lobes looked like separate
     leaflets on a stem. */
  const lobeLen = (u) => W * (0.46 + 0.54 * Math.sin(Math.PI * Math.pow(u, 0.78)));
  const lobeAng = (u) => 1.16 - 0.74 * u;               // splayed at the base, forward at the tip

  const side = (sgn) => {
    const seq = [];
    for (let i = 0; i < n; i++) {
      const ts = i / n, ta = (i + 0.5) / n;
      seq.push([ts * L, sgn * sinus]);                  // sinus, down near the rib
      const a = lobeAng(ta), ln = lobeLen(ta);
      seq.push([ta * L + Math.cos(a) * ln, sgn * Math.sin(a) * ln]);   // lobe tip
    }
    return seq;
  };

  const pts = [...side(-1), [L, 0], ...side(1).reverse()];
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    // A little outward bow, so a lobe edge is a leaf edge and not a blade.
    g.quadraticCurveTo((x0 + x1) / 2 + (y1 - y0) * 0.16,
                       (y0 + y1) / 2 - (x1 - x0) * 0.16, x1, y1);
  }
  g.closePath();
  return { lobeLen, lobeAng };
}

function drawUluLeaf(g, cx, cy, L, W, ang, n, shade, lit, ink) {
  g.save();
  g.translate(cx, cy); g.rotate(ang);
  g.lineJoin = 'round';

  const { lobeLen, lobeAng } = uluLeafPath(g, L, W, n);
  g.fillStyle = shade; g.fill();

  if (lit) {
    // Light from above, stated rather than shaded, the way a woodblock says it.
    g.save(); g.clip();
    g.fillStyle = lit;
    g.fillRect(-L, -W * 2.4, L * 2.6, W * 2.4);
    g.restore();
  }

  g.strokeStyle = ink; g.lineWidth = L * 0.013; g.lineCap = 'round';
  uluLeafPath(g, L, W, n); g.stroke();

  g.beginPath(); g.moveTo(L * 0.03, 0); g.lineTo(L * 0.97, 0); g.stroke();
  g.lineWidth = L * 0.008;
  for (let i = 0; i < n; i++) {
    const ta = (i + 0.5) / n, a = lobeAng(ta), ln = lobeLen(ta) * 0.82;
    for (const sgn of [-1, 1]) {
      g.beginPath();
      g.moveTo(ta * L, 0);
      g.lineTo(ta * L + Math.cos(a) * ln, sgn * Math.sin(a) * ln);
      g.stroke();
    }
  }
  g.restore();
}

function sampleImage() {
  const W = 1400, H = 1750;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');

  g.fillStyle = ULU.night; g.fillRect(0, 0, W, H);
  // One pale disc behind everything: something to throw the leaves against,
  // and a second flat background tone for the palette to find.
  g.fillStyle = ULU.glow;
  g.beginPath(); g.arc(W * 0.63, H * 0.32, W * 0.37, 0, Math.PI * 2); g.fill();

  // Set back, in the darkest green, and kept to the top-left so the fruit
  // has open sky to hang in.
  drawUluLeaf(g, W * -0.16, H * 0.04, W * 0.68, W * 0.38, 0.56, 4, ULU.back, null, ULU.ink);

  // A short branch stub rather than a pole across the picture.
  g.strokeStyle = ULU.ink; g.lineCap = 'round';
  g.lineWidth = W * 0.024;
  g.beginPath();
  g.moveTo(W * 1.04, H * 0.13);
  g.quadraticCurveTo(W * 0.90, H * 0.16, W * 0.80, H * 0.215);
  g.stroke();

  const fruit = (cx, cy, r) => {
    const ell = (rx, ry, dx, dy, fill) => {
      g.beginPath(); g.ellipse(cx + dx, cy + dy, rx, ry, 0, 0, Math.PI * 2);
      g.fillStyle = fill; g.fill();
    };
    // Form in three flat steps, and no pebbling: fine texture would shatter
    // into regions nobody could paint.
    ell(r, r * 1.14, 0, 0, ULU.shade);
    ell(r * 0.88, r * 1.00, -r * 0.07, -r * 0.06, ULU.fruit);
    ell(r * 0.44, r * 0.52, -r * 0.27, -r * 0.31, ULU.pale);
    g.strokeStyle = ULU.ink; g.lineWidth = r * 0.075;
    g.beginPath(); g.ellipse(cx, cy, r, r * 1.14, 0, 0, Math.PI * 2); g.stroke();
  };

  const stem = (x0, y0, x1, y1, lw) => {
    g.strokeStyle = ULU.ink; g.lineWidth = lw; g.lineCap = 'round';
    g.beginPath(); g.moveTo(x0, y0);
    g.quadraticCurveTo((x0 + x1) / 2, y0 + (y1 - y0) * 0.62, x1, y1);
    g.stroke();
  };
  stem(W * 0.88, H * 0.185, W * 0.895, H * 0.225, W * 0.015);
  stem(W * 0.82, H * 0.210, W * 0.700, H * 0.300, W * 0.016);
  fruit(W * 0.895, H * 0.300, W * 0.108);
  fruit(W * 0.700, H * 0.400, W * 0.163);

  // Hero leaf, sweeping up out of the lower left into the light. Last, so it
  // sits in front of everything, and aimed to pass under the fruit.
  drawUluLeaf(g, W * -0.06, H * 1.04, W * 0.86, W * 0.48, -0.74, 4, ULU.shade, ULU.lit, ULU.ink);
  // A smaller one closing the bottom-right corner.
  drawUluLeaf(g, W * 1.12, H * 1.00, W * 0.56, W * 0.31, -2.42, 4, ULU.back, null, ULU.ink);

  return c;
}

/* Cover-crop to the canvas aspect, then downscale for analysis. */
function prepare(img, aspect) {
  const sw = img.width, sh = img.height;
  const ratio = Math.min(sw / aspect, sh);
  const cw = ratio * aspect, ch = ratio;
  let w, h;
  if (aspect >= 1) { w = ANALYSIS; h = Math.round(ANALYSIS / aspect); }
  else { h = ANALYSIS; w = Math.round(ANALYSIS * aspect); }

  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, w, h);
  return g.getImageData(0, 0, w, h);
}

function legendCanvas(palette) {
  const cols = Math.min(6, palette.length), cell = 112, head = 40;
  const rows = Math.ceil(palette.length / cols);
  const c = document.createElement('canvas');
  c.width = cols * cell; c.height = rows * cell + head;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#15171f';
  g.font = '600 19px Archivo, system-ui, sans-serif';
  g.fillText(`Paint legend — ${palette.length} colours`, 10, 26);
  palette.forEach((p, i) => {
    const x = (i % cols) * cell, y = Math.floor(i / cols) * cell + head;
    g.fillStyle = `rgb(${p[0]},${p[1]},${p[2]})`;
    g.fillRect(x + 8, y + 8, cell - 16, cell - 38);
    g.strokeStyle = '#15171f'; g.lineWidth = 1;
    g.strokeRect(x + 8.5, y + 8.5, cell - 17, cell - 39);
    g.fillStyle = '#15171f';
    g.font = '400 13px "IBM Plex Mono", monospace';
    g.fillText(`${i + 1}  ${hex(p)}`, x + 9, y + cell - 12);
  });
  return c;
}

const hex = (p) => '#' + p.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();

function link(el, blob, name) {
  const u = URL.createObjectURL(blob);
  urls.push(u);
  el.href = u;
  el.download = name;
}

async function run() {
  if (!source) return;
  const token = ++runToken;
  if (worker) worker.terminate();           // latest request wins
  urls.splice(0).forEach(URL.revokeObjectURL);
  $('stat').textContent = 'Working…';

  // Resolved after the first call, but the first one is a real round trip.
  const url = await workerURL;
  if (token !== runToken) return;           // a newer run overtook this one

  const [a, b] = $('size').value.split('x').map(Number);
  const land = $('orient').querySelector('[data-o="land"]').getAttribute('aria-pressed') === 'true';
  const inW = land ? b : a, inH = land ? a : b;
  const colors = +$('colors').value;
  const minFrac = MIN_FRAC[+$('detail').value - 1];
  const minThick = MIN_THICK[+$('detail').value - 1] * ANALYSIS / 1000;
  const style = ($('style').querySelector('[aria-pressed="true"]') || {}).dataset?.s || 'flat';

  const img = prepare(source, inW / inH);

  // Screen-resolution template, so thin outlines survive at phone width.
  const css = Math.max(260, $('tpl').parentElement.clientWidth);
  const dispW = Math.round(Math.min(1500, css * Math.min(2, devicePixelRatio || 1) * 1.4));
  const dispH = Math.round(dispW * inH / inW);

  try {
    worker = new Worker(url);
  } catch {
    worker = new Worker('pbn-worker.js');   // a CSP that refuses blob workers
  }
  worker.onmessage = (e) => {
    const d = e.data;
    if (d.stage) { $('stat').textContent = d.stage + '…'; return; }
    draw(d, inW, inH);
  };
  worker.postMessage({
    rgba: img.data, w: img.width, h: img.height,
    colors, minFrac, minThick,
    outW: Math.round(inW * DPI), outH: Math.round(inH * DPI),
    dispW, dispH, lineWidth: 2, seed: 1, style,
  }, [img.data.buffer]);
}

/* Numbers are drawn here rather than in the worker so they use the page's
   font, and so each canvas gets them at its own scale. */
function numbers(ctx, marks, aw, ah, w, h) {
  const s = Math.min(w / aw, h / ah);
  ctx.fillStyle = '#5c6170';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const m of marks) {
    const fs = Math.min(64 * s / 1.5, m.r * s * 1.15);
    if (fs < 7) continue;
    ctx.font = `500 ${fs.toFixed(1)}px "IBM Plex Mono", ui-monospace, monospace`;
    ctx.fillText(String(m.n), m.x * (w / aw), m.y * (h / ah));
  }
}

function draw(d, inW, inH) {
  const tpl = $('tpl'), pre = $('pre');

  // On screen: the display-resolution template. For download: print size.
  tpl.width = d.dispW; tpl.height = d.dispH;
  const g = tpl.getContext('2d');
  g.putImageData(new ImageData(d.screen, d.dispW, d.dispH), 0, 0);
  numbers(g, d.marks, d.aw, d.ah, d.dispW, d.dispH);

  pre.width = d.outW; pre.height = d.outH;
  pre.getContext('2d').putImageData(new ImageData(d.preview, d.outW, d.outH), 0, 0);

  const full = document.createElement('canvas');
  full.width = d.outW; full.height = d.outH;
  const fg = full.getContext('2d');
  fg.putImageData(new ImageData(d.template, d.outW, d.outH), 0, 0);
  numbers(fg, d.marks, d.aw, d.ah, d.outW, d.outH);

  // Count what is DRAWN, not what got a number. These used to differ by
  // hundreds of thousands and the footer reported the smaller one.
  const unnumbered = d.regions - d.numbered;
  $('stat').innerHTML = `<b>${d.palette.length}</b> colours · <b>${d.regions}</b> numbered regions`
    + (unnumbered ? ` <span style="color:#b4331f">· ${unnumbered} unnumbered</span>` : '');
  $('dims').textContent = `${inW}×${inH} in @ ${DPI} dpi — ${d.outW}×${d.outH} px`;

  $('chips').innerHTML = d.palette.map((p, i) =>
    `<button class="chip" data-hex="${hex(p)}" title="Copy ${hex(p)}">` +
    `<i style="background:rgb(${p[0]},${p[1]},${p[2]})"></i><b>${i + 1}</b><span>${hex(p)}</span></button>`
  ).join('');

  full.toBlob((b) => link($('dlTpl'), b, 'template.png'));
  pre.toBlob((b) => link($('dlPre'), b, 'preview.png'));
  legendCanvas(d.palette).toBlob((b) => link($('dlLeg'), b, 'legend.png'));
  const csv = 'number,hex,r,g,b\n' + d.palette.map((p, i) => `${i + 1},${hex(p)},${p[0]},${p[1]},${p[2]}`).join('\n') + '\n';
  link($('dlCsv'), new Blob([csv], { type: 'text/csv' }), 'palette.csv');

  /* Paint matcher. Each chip is half printed colour and half bare paper: you
     mix a paint and lay it in the empty half so the two meet along a hard
     edge, because the eye judges a join far better than two patches with a
     gap. Built as a print stylesheet rather than a generated PDF - the
     browser's own Save as PDF gets the physical size right, and shipping a
     PDF library to draw rectangles would be silly. */
  $('matcher').innerHTML =
    `<h1>Paint matcher &mdash; ${d.palette.length} colours</h1>` +
    `<p class="mnote">Mix a paint and lay it in the empty half of a chip, so the two colours ` +
    `meet along the middle line. A join is far easier to judge than two patches with a gap.</p>` +
    `<p class="mnote">Printed swatches shift with printer, ink and paper, so treat them as a ` +
    `close target rather than a reference. Print at 100%, not &ldquo;fit to page&rdquo;.</p>` +
    '<div class="mgrid">' + d.palette.map((p, i) =>
      `<div class="mchip"><div class="msw"><b style="background:${hex(p)}"></b><b></b></div>` +
      `<div class="mmeta"><em>${i + 1}</em>&nbsp; ${hex(p)}&nbsp; ${p[0]},${p[1]},${p[2]}</div>` +
      '<div class="mrule"><i>paint</i><u></u></div><div class="mrule"><i>mix</i><u></u></div></div>'
    ).join('') + '</div>';

  // Clicking a canvas opens it full size; the template opens the print version.
  tpl.onclick = () => full.toBlob((b) => window.open(URL.createObjectURL(b), '_blank'));
  pre.onclick = () => pre.toBlob((b) => window.open(URL.createObjectURL(b), '_blank'));
}

const schedule = () => { clearTimeout(timer); timer = setTimeout(run, 180); };

async function load(src) {
  $('stat').textContent = 'Reading photo…';
  try {
    source = await createImageBitmap(src, { imageOrientation: 'from-image' });
  } catch {
    source = await createImageBitmap(src);
  }
  run();
}

// --- controls -------------------------------------------------------------

$('colors').oninput = () => { $('colorsVal').textContent = $('colors').value; schedule(); };
$('detail').oninput = () => { $('detailVal').textContent = DETAIL_NAME[+$('detail').value - 1]; schedule(); };
$('size').onchange = schedule;
$('dlMatch').onclick = () => window.print();
/* Style only changes how the preview is painted, never the template - the
   regions you paint are the same whichever medium you use. It still goes
   through a full run, same as every other control on this panel. */
$('style').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  [...$('style').children].forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  schedule();
};

$('preset').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  [...$('preset').children].forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  const p = PRESETS[b.dataset.p];
  $('colors').value = p.colors; $('colorsVal').textContent = p.colors;
  $('detail').value = p.detail; $('detailVal').textContent = DETAIL_NAME[p.detail - 1];
  schedule();
};

$('orient').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  [...$('orient').children].forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  schedule();
};

$('pick').onclick = () => $('file').click();
$('file').onchange = (e) => { if (e.target.files[0]) { $('dropText').textContent = e.target.files[0].name; load(e.target.files[0]); } };
$('sample').onclick = () => { $('dropText').textContent = 'Sample image'; source = sampleImage(); run(); };

const drop = $('drop');
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (f && f.type.startsWith('image/')) { $('dropText').textContent = f.name; load(f); }
});

$('chips').onclick = (e) => {
  const c = e.target.closest('.chip');
  if (c) navigator.clipboard?.writeText(c.dataset.hex).catch(() => {});
};

// Wait for the number font so the first template isn't drawn in a fallback.
(document.fonts ? document.fonts.ready : Promise.resolve()).then(() => {
  source = sampleImage();
  run();
});
