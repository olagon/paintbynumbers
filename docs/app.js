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
const urls = [];

/* A sample so the page shows what it does before you've picked anything.
   Drawn here rather than shipped as a file: smooth gradients posterize well,
   which is exactly what this tool is for. */
function sampleImage() {
  const S = 1400, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const hz = S * 0.54;

  const sky = g.createLinearGradient(0, 0, 0, hz);
  sky.addColorStop(0, '#15215c'); sky.addColorStop(0.42, '#6b4a86');
  sky.addColorStop(0.74, '#d4714f'); sky.addColorStop(1, '#f2b45e');
  g.fillStyle = sky; g.fillRect(0, 0, S, hz);

  const sun = g.createRadialGradient(S * 0.62, hz * 0.80, 0, S * 0.62, hz * 0.80, S * 0.16);
  sun.addColorStop(0, '#fff2cf'); sun.addColorStop(0.35, '#ffd88a'); sun.addColorStop(1, 'rgba(255,200,120,0)');
  g.fillStyle = sun; g.fillRect(0, 0, S, hz);

  const water = g.createLinearGradient(0, hz, 0, S);
  water.addColorStop(0, '#c4794f'); water.addColorStop(0.3, '#6a4a74');
  water.addColorStop(1, '#1b2347');
  g.fillStyle = water; g.fillRect(0, hz, S, S - hz);

  const streak = g.createLinearGradient(0, hz, 0, S * 0.92);
  streak.addColorStop(0, 'rgba(255,214,140,.85)'); streak.addColorStop(1, 'rgba(255,190,110,0)');
  g.fillStyle = streak;
  g.beginPath(); g.moveTo(S * 0.56, hz); g.lineTo(S * 0.68, hz); g.lineTo(S * 0.80, S * 0.92); g.lineTo(S * 0.44, S * 0.92);
  g.closePath(); g.fill();

  const ridge = (pts, fill) => {
    g.fillStyle = fill; g.beginPath(); g.moveTo(0, hz);
    pts.forEach(([x, y]) => g.lineTo(x * S, hz - y * S));
    g.lineTo(S, hz); g.closePath(); g.fill();
  };
  ridge([[0, .06], [.18, .17], [.33, .07], [.5, .20], [.68, .09], [.85, .19], [1, .10]], '#4a3a6b');
  ridge([[0, .02], [.22, .10], [.4, .03], [.58, .12], [.78, .04], [1, .08]], '#2a2347');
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

function run() {
  if (!source) return;
  if (worker) worker.terminate();           // latest request wins
  urls.splice(0).forEach(URL.revokeObjectURL);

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

  $('stat').textContent = 'Working…';

  worker = new Worker('pbn-worker.js');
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
