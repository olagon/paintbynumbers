// Regression tests for the browser pipeline. No framework: node test_worker.mjs
import { readFileSync } from 'fs';
import assert from 'assert';

const src = readFileSync(new URL('./docs/pbn-worker.js', import.meta.url), 'utf8');
const head = src.slice(0, src.indexOf('self.onmessage'));
const names = [...head.matchAll(/^(?:function|const|let) (\w+)/gm)].map((m) => m[1]);
const M = await import('data:text/javascript,' + encodeURIComponent(head + `\nexport { ${names.join(', ')} };`));

function test_merge_does_not_swap() {
  // Two stripes, both failing. The old code tallied neighbouring LABELS and
  // rewrote everything from the pre-merge map, so each stripe took the
  // other's label and the picture came back byte-identical.
  const w = 8, h = 4, labels = new Int32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) labels[y * w + x] = x < 4 ? 1 : 2;
  M.mergeSmall(labels, w, h, 1000, 1000);          // nothing can pass
  assert.strictEqual(M.components(labels, w, h).n, 1,
    'two failing neighbours must merge into one region, not swap labels');
}

function test_speckle_collapses() {
  // Random per-pixel labels: what k-means gives on unsmoothed skin.
  const w = 200, h = 200;
  let s = 12345;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const labels = new Int32Array(w * h);
  for (let i = 0; i < w * h; i++) labels[i] = (rnd() * 8) | 0;
  const before = M.components(labels, w, h).n;
  assert.ok(before > 20000, `expected a speckle field, got ${before} components`);
  M.mergeSmall(labels, w, h, 400, 9);
  const after = M.components(labels, w, h).n;
  assert.ok(after < 50, `speckle survived merging: ${before} -> ${after} components`);
}

function test_every_region_is_paintable() {
  // The invariant the footer depends on: nothing is drawn that cannot be
  // painted, so "regions" and "numbers placed" are the same number.
  const w = 450, h = 570;
  let s = 7;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const cx = (x - w / 2) / (w * 0.3), cy = (y - h * 0.45) / (h * 0.35);
    const face = Math.max(0, 1 - (cx * cx + cy * cy));
    let v = 40 + 150 * face * (1 - 0.35 * (y / h)) + 25 * Math.sin(x * 0.013);
    if (face > 0.02 && cy < -0.25) v -= 70;                       // hair and brow
    if (y > h * 0.82) v = 30 + 18 * Math.sin(x * 0.05);           // shoulders
    const stubble = face > 0.05 && cy > 0.35 ? (rnd() - 0.5) * 50 : 0;
    const g = (rnd() - 0.5) * 28 + stubble;       // grain, sensor noise, stubble
    px[i] = v * 1.06 + g; px[i + 1] = v * 0.93 + g; px[i + 2] = v * 0.84 + g; px[i + 3] = 255;
  }

  const n = w * h;
  let smooth = M.despeckle(px, w, h, 1);
  smooth = M.flatten(smooth, w, h, 6, 26);
  const lab = M.toLab(smooth, n), rng = M.mulberry32(1);
  const cent = M.kmeans(lab, n, 24, 18, rng);
  const labels = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0, bd = Infinity;
    for (let j = 0; j < 24; j++) {
      const dx = lab[i * 3] - cent[j * 3], dy = lab[i * 3 + 1] - cent[j * 3 + 1], dz = lab[i * 3 + 2] - cent[j * 3 + 2];
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bd) { bd = d; best = j; }
    }
    labels[i] = best;
  }

  const raw = M.components(labels, w, h).n;
  const minArea = Math.max(16, Math.round(n * 0.0007)), minThick = 9;
  // Exactly the order the worker uses. The trailing merge is load-bearing:
  // a mode filter can pinch a region in two, so smoothing must never be last.
  M.smoothLabels(labels, w, h, 24, 2);
  M.mergeSmall(labels, w, h, minArea, minThick);
  M.smoothLabels(labels, w, h, 24, 1);
  M.mergeSmall(labels, w, h, minArea, minThick);

  const { comp, n: nc } = M.components(labels, w, h);
  const dist = M.distanceToEdge(comp, w, h);
  const size = new Int32Array(nc), thick = new Float32Array(nc);
  for (let i = 0; i < n; i++) {
    const c = comp[i];
    size[c]++;
    if (dist[i] > thick[c]) thick[c] = dist[i];
  }
  let bad = 0;
  for (let c = 0; c < nc; c++) if (size[c] < minArea || thick[c] < minThick) bad++;

  assert.ok(nc < 400, `a portrait should not need ${nc} regions (k-means gave ${raw})`);
  assert.ok(nc > 8, `flattening collapsed the portrait to ${nc} regions - nothing left to paint`);
  assert.strictEqual(bad, 0, `${bad} of ${nc} drawn regions are too small or too thin to paint`);
  console.log(`  (k-means ${raw} -> ${nc} paintable regions)`);
}

function test_despeckle_keeps_edges() {
  // A median must not move a hard edge, only remove speckle.
  const w = 40, h = 8;
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, v = x < 20 ? 30 : 220;
    px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
  }
  px[(4 * w + 5) * 4] = px[(4 * w + 5) * 4 + 1] = px[(4 * w + 5) * 4 + 2] = 255;  // one hot pixel
  const out = M.despeckle(px, w, h, 1);
  const at = (x, y) => out[(y * w + x) * 4];
  assert.strictEqual(at(5, 4), 30, 'speckle should be removed');
  assert.strictEqual(at(19, 4), 30, 'edge must not move left');
  assert.strictEqual(at(20, 4), 220, 'edge must not move right');
}


for (const t of [test_merge_does_not_swap, test_speckle_collapses,
                 test_every_region_is_paintable, test_despeckle_keeps_edges]) {
  t();
  console.log('ok', t.name);
}
console.log('all worker tests passed');
