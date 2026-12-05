// Paint-by-numbers pipeline. Same algorithm as pbn.py, ported to run in a
// worker so the page stays responsive. Nothing here touches the network.

const mulberry32 = (a) => () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/* sRGB -> CIE L*a*b* (D65). Clustering in Lab groups colours the way an eye
   does rather than the way a monitor does, which is the single biggest
   quality difference versus naive RGB quantization. */
function toLab(rgba, n) {
  const lab = new Float32Array(n * 3);
  const f = (t) => (t > 0.008856451679 ? Math.cbrt(t) : t / 0.1284185493 + 0.1379310345);
  for (let i = 0; i < n; i++) {
    let r = rgba[i * 4] / 255, g = rgba[i * 4 + 1] / 255, b = rgba[i * 4 + 2] / 255;
    r = r <= 0.04045 ? r / 12.92 : Math.pow((r + 0.055) / 1.055, 2.4);
    g = g <= 0.04045 ? g / 12.92 : Math.pow((g + 0.055) / 1.055, 2.4);
    b = b <= 0.04045 ? b / 12.92 : Math.pow((b + 0.055) / 1.055, 2.4);
    const fx = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
    const fy = f(0.2126729 * r + 0.7151522 * g + 0.071575 * b);
    const fz = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
    lab[i * 3] = 116 * fy - 16;
    lab[i * 3 + 1] = 500 * (fx - fy);
    lab[i * 3 + 2] = 200 * (fy - fz);
  }
  return lab;
}

function kmeans(lab, n, k, iters, rng) {
  const c = new Float32Array(k * 3);
  let seed = Math.floor(rng() * n);
  c[0] = lab[seed * 3]; c[1] = lab[seed * 3 + 1]; c[2] = lab[seed * 3 + 2];

  const d2 = new Float32Array(n).fill(Infinity);
  for (let j = 1; j < k; j++) {           // k-means++ seeding
    let total = 0;
    for (let i = 0; i < n; i++) {
      const dx = lab[i * 3] - c[(j - 1) * 3],
            dy = lab[i * 3 + 1] - c[(j - 1) * 3 + 1],
            dz = lab[i * 3 + 2] - c[(j - 1) * 3 + 2];
      const d = dx * dx + dy * dy + dz * dz;
      if (d < d2[i]) d2[i] = d;
      total += d2[i];
    }
    let r = rng() * total, acc = 0, pick = n - 1;
    for (let i = 0; i < n; i++) { acc += d2[i]; if (acc >= r) { pick = i; break; } }
    c[j * 3] = lab[pick * 3]; c[j * 3 + 1] = lab[pick * 3 + 1]; c[j * 3 + 2] = lab[pick * 3 + 2];
  }

  const sum = new Float64Array(k * 3), cnt = new Int32Array(k);
  for (let it = 0; it < iters; it++) {
    sum.fill(0); cnt.fill(0);
    for (let i = 0; i < n; i++) {
      let best = 0, bd = Infinity;
      for (let j = 0; j < k; j++) {
        const dx = lab[i * 3] - c[j * 3], dy = lab[i * 3 + 1] - c[j * 3 + 1], dz = lab[i * 3 + 2] - c[j * 3 + 2];
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bd) { bd = d; best = j; }
      }
      sum[best * 3] += lab[i * 3]; sum[best * 3 + 1] += lab[i * 3 + 1]; sum[best * 3 + 2] += lab[i * 3 + 2];
      cnt[best]++;
    }
    for (let j = 0; j < k; j++) if (cnt[j]) {
      c[j * 3] = sum[j * 3] / cnt[j]; c[j * 3 + 1] = sum[j * 3 + 1] / cnt[j]; c[j * 3 + 2] = sum[j * 3 + 2] / cnt[j];
    }
  }
  return c;
}

function components(labels, w, h) {
  const comp = new Int32Array(w * h).fill(-1);
  const stack = new Int32Array(w * h);
  let n = 0;
  for (let s = 0; s < w * h; s++) {
    if (comp[s] !== -1) continue;
    const want = labels[s];
    let sp = 0;
    stack[sp++] = s; comp[s] = n;
    while (sp) {
      const p = stack[--sp], x = p % w, y = (p / w) | 0;
      if (x > 0 && comp[p - 1] === -1 && labels[p - 1] === want) { comp[p - 1] = n; stack[sp++] = p - 1; }
      if (x < w - 1 && comp[p + 1] === -1 && labels[p + 1] === want) { comp[p + 1] = n; stack[sp++] = p + 1; }
      if (y > 0 && comp[p - w] === -1 && labels[p - w] === want) { comp[p - w] = n; stack[sp++] = p - w; }
      if (y < h - 1 && comp[p + w] === -1 && labels[p + w] === want) { comp[p + w] = n; stack[sp++] = p + w; }
    }
    n++;
  }
  return { comp, n };
}

/* Absorb regions nobody could paint into their most common neighbour.
   Two ways a region fails: too small, or too thin. Area alone isn't enough —
   a gradient sky quantizes into bands that are full width but two pixels
   tall, which pass any area test and cannot be painted. Thickness is the
   peak of the distance transform inside the region. Repeated, because
   merging creates new neighbours. */
function mergeSmall(labels, w, h, minArea, minThick, passes = 4) {
  for (let pass = 0; pass < passes; pass++) {
    const { comp, n } = components(labels, w, h);
    const dist = distanceToEdge(comp, w, h);
    const size = new Int32Array(n), thick = new Float32Array(n);
    for (let i = 0; i < w * h; i++) {
      const c = comp[i];
      size[c]++;
      if (dist[i] > thick[c]) thick[c] = dist[i];
    }

    const tally = new Map();
    for (let i = 0; i < w * h; i++) {
      const c = comp[i];
      if (size[c] >= minArea && thick[c] >= minThick) continue;
      let t = tally.get(c);
      if (!t) { t = new Map(); tally.set(c, t); }
      const x = i % w, y = (i / w) | 0;
      const add = (j) => { if (comp[j] !== c) t.set(labels[j], (t.get(labels[j]) || 0) + 1); };
      if (x > 0) add(i - 1);
      if (x < w - 1) add(i + 1);
      if (y > 0) add(i - w);
      if (y < h - 1) add(i + w);
    }
    if (!tally.size) break;

    const winner = new Map();
    for (const [c, t] of tally) {
      let best = -1, bc = 0;
      for (const [l, ct] of t) if (ct > bc) { bc = ct; best = l; }
      if (best >= 0) winner.set(c, best);
    }
    if (!winner.size) break;
    for (let i = 0; i < w * h; i++) {
      const v = winner.get(comp[i]);
      if (v !== undefined) labels[i] = v;
    }
  }
}

/* Chamfer distance to the nearest pixel of another region. Its peak inside a
   region is the most interior point, which is where the number goes. */
function distanceToEdge(comp, w, h) {
  const INF = 1e9, d = new Float32Array(w * h), A = 1, B = Math.SQRT2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, c = comp[i];
    const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
      comp[i - 1] !== c || comp[i + 1] !== c || comp[i - w] !== c || comp[i + w] !== c;
    d[i] = edge ? 0 : INF;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; let v = d[i];
    if (y > 0) {
      if (d[i - w] + A < v) v = d[i - w] + A;
      if (x > 0 && d[i - w - 1] + B < v) v = d[i - w - 1] + B;
      if (x < w - 1 && d[i - w + 1] + B < v) v = d[i - w + 1] + B;
    }
    if (x > 0 && d[i - 1] + A < v) v = d[i - 1] + A;
    d[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x; let v = d[i];
    if (y < h - 1) {
      if (d[i + w] + A < v) v = d[i + w] + A;
      if (x > 0 && d[i + w - 1] + B < v) v = d[i + w - 1] + B;
      if (x < w - 1 && d[i + w + 1] + B < v) v = d[i + w + 1] + B;
    }
    if (x < w - 1 && d[i + 1] + A < v) v = d[i + 1] + A;
    d[i] = v;
  }
  return d;
}

self.onmessage = (e) => {
  const { rgba, w, h, colors, minFrac, minThick, outW, outH, dispW, dispH, lineWidth, seed } = e.data;
  const n = w * h;
  const post = (stage) => self.postMessage({ stage });

  post('Reading colours');
  const lab = toLab(rgba, n);

  // Fit on a sample for speed, then assign every pixel.
  const rng = mulberry32(seed);
  const cap = 24000;
  let fit = lab, fitN = n;
  if (n > cap) {
    fit = new Float32Array(cap * 3);
    for (let i = 0; i < cap; i++) {
      const s = Math.floor(rng() * n);
      fit[i * 3] = lab[s * 3]; fit[i * 3 + 1] = lab[s * 3 + 1]; fit[i * 3 + 2] = lab[s * 3 + 2];
    }
    fitN = cap;
  }
  post('Choosing ' + colors + ' paints');
  const cent = kmeans(fit, fitN, colors, 18, rng);

  post('Mapping pixels');
  const labels = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0, bd = Infinity;
    for (let j = 0; j < colors; j++) {
      const dx = lab[i * 3] - cent[j * 3], dy = lab[i * 3 + 1] - cent[j * 3 + 1], dz = lab[i * 3 + 2] - cent[j * 3 + 2];
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bd) { bd = d; best = j; }
    }
    labels[i] = best;
  }

  // Average the real pixels in each cluster: lands closer to a mixable paint
  // than inverting the Lab centroid does. Drop clusters nobody landed in.
  const acc = new Float64Array(colors * 3), cnt = new Int32Array(colors);
  for (let i = 0; i < n; i++) {
    const c = labels[i];
    acc[c * 3] += rgba[i * 4]; acc[c * 3 + 1] += rgba[i * 4 + 1]; acc[c * 3 + 2] += rgba[i * 4 + 2];
    cnt[c]++;
  }
  const remap = new Int32Array(colors).fill(-1);
  const palette = [];
  for (let j = 0; j < colors; j++) {
    if (!cnt[j]) continue;
    remap[j] = palette.length;
    palette.push([Math.round(acc[j * 3] / cnt[j]), Math.round(acc[j * 3 + 1] / cnt[j]), Math.round(acc[j * 3 + 2] / cnt[j])]);
  }
  for (let i = 0; i < n; i++) labels[i] = remap[labels[i]];

  post('Merging small regions');
  const minArea = Math.max(16, Math.round(n * minFrac));
  mergeSmall(labels, w, h, minArea, minThick);

  post('Placing numbers');
  const { comp, n: nc } = components(labels, w, h);
  const dist = distanceToEdge(comp, w, h);
  const bestD = new Float32Array(nc), bestI = new Int32Array(nc).fill(-1), size = new Int32Array(nc);
  for (let i = 0; i < n; i++) {
    const c = comp[i];
    size[c]++;
    if (dist[i] > bestD[c]) { bestD[c] = dist[i]; bestI[c] = i; }
  }
  const marks = [];
  for (let c = 0; c < nc; c++) {
    if (bestI[c] < 0 || size[c] < minArea * 0.5) continue;
    // Analysis coordinates; the page scales them to whichever canvas it draws.
    marks.push({ x: bestI[c] % w, y: (bestI[c] / w) | 0, n: labels[bestI[c]] + 1, r: bestD[c] });
  }

  post('Drawing outlines');
  /* Nearest-neighbour upscale of the label map, then find edges at the target
     size so outlines stay crisp. Rendered twice: once at print size for the
     download, once at screen size — a 2px line on a 1650px canvas averages
     away to nothing when the browser scales it down to phone width. */
  const renderTemplate = (tw, th, lw) => {
    const out = new Uint8ClampedArray(tw * th * 4).fill(255);
    const fx = w / tw, fy = h / th, pad = Math.max(0, lw - 1);
    for (let y = 0; y < th; y++) {
      const row = Math.min(h - 1, (y * fy) | 0) * w;
      for (let x = 0; x < tw; x++) {
        const c = labels[row + Math.min(w - 1, (x * fx) | 0)];
        const right = x < tw - 1 ? labels[row + Math.min(w - 1, ((x + 1) * fx) | 0)] : c;
        const down = y < th - 1
          ? labels[Math.min(h - 1, ((y + 1) * fy) | 0) * w + Math.min(w - 1, (x * fx) | 0)] : c;
        if (right === c && down === c) continue;
        for (let dy = -pad; dy <= pad; dy++) for (let dx = -pad; dx <= pad; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= tw || ny >= th) continue;
          const q = (ny * tw + nx) * 4;
          out[q] = 40; out[q + 1] = 40; out[q + 2] = 46;
        }
      }
    }
    return out;
  };

  const preview = new Uint8ClampedArray(outW * outH * 4);
  const fx = w / outW, fy = h / outH;
  for (let y = 0; y < outH; y++) {
    const row = Math.min(h - 1, (y * fy) | 0) * w;
    for (let x = 0; x < outW; x++) {
      const p = palette[labels[row + Math.min(w - 1, (x * fx) | 0)]], o = (y * outW + x) * 4;
      preview[o] = p[0]; preview[o + 1] = p[1]; preview[o + 2] = p[2]; preview[o + 3] = 255;
    }
  }

  const template = renderTemplate(outW, outH, lineWidth);
  const screen = renderTemplate(dispW, dispH, 1);

  self.postMessage(
    { done: true, template, screen, preview, outW, outH, dispW, dispH, aw: w, ah: h,
      palette, marks, regions: marks.length },
    [template.buffer, screen.buffer, preview.buffer]
  );
};
