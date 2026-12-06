// Paint-by-numbers pipeline, the same one as pbn.py, ported to run in a worker
// so the page stays responsive. The CLI analyses at 1400px and this at 900, so
// region counts differ a little between them. Nothing here touches the network.
//
// Order matters: flatten, quantize, ease the contours, merge. The merge has to
// come last - see the note above the second mergeSmall call.

const mulberry32 = (a) => () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/* A photograph is smooth tone plus fine high-frequency texture: skin grain,
   stubble, hair, sensor noise. k-means assigns every pixel on its own, so
   that texture becomes a field of one-pixel label flips - hundreds of
   thousands of regions nobody can paint. A median filter removes speckle
   while leaving edges exactly where they are, which a blur would not.
   Iterating a 3x3 is far cheaper than one wide window and converges toward
   the flat colour areas this tool needs. */
function despeckle(rgba, w, h, passes) {
  if (passes < 1) return rgba;
  let src = rgba;
  const win = new Uint8Array(9);
  for (let pass = 0; pass < passes; pass++) {
    const out = new Uint8ClampedArray(src.length);
    for (let y = 0; y < h; y++) {
      const y0 = y > 0 ? y - 1 : 0, y1 = y < h - 1 ? y + 1 : h - 1;
      for (let x = 0; x < w; x++) {
        const x0 = x > 0 ? x - 1 : 0, x1 = x < w - 1 ? x + 1 : w - 1;
        const o = (y * w + x) * 4;
        for (let ch = 0; ch < 3; ch++) {
          let m = 0;
          for (let yy = y0; yy <= y1; yy++) {
            const row = yy * w;
            for (let xx = x0; xx <= x1; xx++) win[m++] = src[(row + xx) * 4 + ch];
          }
          for (let i = 1; i < m; i++) {           // insertion sort, m <= 9
            const v = win[i];
            let j = i - 1;
            while (j >= 0 && win[j] > v) { win[j + 1] = win[j]; j--; }
            win[j + 1] = v;
          }
          out[o + ch] = win[m >> 1];
        }
        out[o + 3] = 255;
      }
    }
    src = out;
  }
  return src;
}

/* Edge-preserving flatten - the step that makes a photo look like the artwork
   a printed kit is cut from. Those kits start from illustrations that are
   already flat fields of colour; a photograph is continuous tone everywhere,
   so quantizing it straight gives ragged, fussy regions no matter how good
   the clustering is.

   A blur would soften the very edges we are about to trace. A bilateral only
   averages neighbours whose colour is already close, so the inside of a cheek
   goes flat while the line between cheek and background stays exactly where
   it was. Iterating a 3x3 is much cheaper than one wide window and converges
   toward piecewise-flat, which is the look we are after. */
function flatten(rgba, w, h, passes, sigmaR) {
  if (passes < 1) return rgba;
  // How much a neighbour counts, given how different its colour is.
  const lut = new Float32Array(256);
  for (let d = 0; d < 256; d++) lut[d] = Math.exp(-(d * d) / (2 * sigmaR * sigmaR));
  let src = rgba;
  for (let pass = 0; pass < passes; pass++) {
    const out = new Uint8ClampedArray(src.length);
    for (let y = 0; y < h; y++) {
      const y0 = y > 0 ? y - 1 : 0, y1 = y < h - 1 ? y + 1 : h - 1;
      for (let x = 0; x < w; x++) {
        const x0 = x > 0 ? x - 1 : 0, x1 = x < w - 1 ? x + 1 : w - 1;
        const o = (y * w + x) * 4;
        const cr = src[o], cg = src[o + 1], cb = src[o + 2];
        let ar = 0, ag = 0, ab = 0, aw = 0;
        for (let yy = y0; yy <= y1; yy++) {
          const row = yy * w;
          for (let xx = x0; xx <= x1; xx++) {
            const j = (row + xx) * 4, r = src[j], g = src[j + 1], b = src[j + 2];
            const wt = lut[(Math.abs(r - cr) + Math.abs(g - cg) + Math.abs(b - cb)) / 3 | 0];
            ar += r * wt; ag += g * wt; ab += b * wt; aw += wt;
          }
        }
        out[o] = ar / aw; out[o + 1] = ag / aw; out[o + 2] = ab / aw; out[o + 3] = 255;
      }
    }
    src = out;
  }
  return src;
}

/* Mode filter on the label map. k-means judges every pixel on colour alone
   with no idea its neighbours exist, so even on a clean image the boundary
   between two colours comes out ragged. Taking the most common label in a
   3x3 lets a contour relax toward its own curvature - the discrete version
   of letting a bent wire straighten - which is what turns a pixel-stepped
   edge into a line worth tracing onto canvas. Ties keep the centre pixel so
   that flat areas never drift. */
function smoothLabels(labels, w, h, k, passes, r = 1) {
  if (passes < 1) return;
  const cnt = new Int32Array(k);
  const out = new Int32Array(labels.length);
  for (let pass = 0; pass < passes; pass++) {
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
        for (let yy = y0; yy <= y1; yy++)
          for (let xx = x0; xx <= x1; xx++) cnt[labels[yy * w + xx]]++;
        let best = labels[y * w + x], bc = cnt[best];
        for (let yy = y0; yy <= y1; yy++)
          for (let xx = x0; xx <= x1; xx++) {
            const l = labels[yy * w + xx];
            if (cnt[l] > bc) { bc = cnt[l]; best = l; }
          }
        for (let yy = y0; yy <= y1; yy++)
          for (let xx = x0; xx <= x1; xx++) cnt[labels[yy * w + xx]] = 0;
        out[y * w + x] = best;
      }
    }
    labels.set(out);
  }
}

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

/* Smooth value noise. Brush direction, paper grain and the wobble of a wet
   edge all need a field that varies gently across the picture rather than
   per-pixel static, and one small hash is cheaper than shipping a library. */
const hash2 = (x, y, s) => {
  let n = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(s, 1274126177);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
};
const vnoise = (x, y, s) => {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, s), b = hash2(xi + 1, yi, s);
  const c = hash2(xi, yi + 1, s), d = hash2(xi + 1, yi + 1, s);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
};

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
function mergeSmall(labels, w, h, minArea, minThick, passes = 6) {
  const n0 = w * h;
  for (let pass = 0; pass < passes; pass++) {
    const { comp, n } = components(labels, w, h);
    const dist = distanceToEdge(comp, w, h);
    const size = new Int32Array(n), thick = new Float32Array(n), clab = new Int32Array(n);
    for (let i = 0; i < n0; i++) {
      const c = comp[i];
      size[c]++; clab[c] = labels[i];
      if (dist[i] > thick[c]) thick[c] = dist[i];
    }
    const ok = (c) => size[c] >= minArea && thick[c] >= minThick;

    /* Tally the shared border by neighbouring COMPONENT, not by label. The
       old code tallied labels and rewrote every failing region at once from
       the pre-merge map, so two adjacent failing regions each adopted the
       other's label and simply swapped - the picture came back identical and
       the speckle never went away. */
    const tally = new Map();
    for (let i = 0; i < n0; i++) {
      const c = comp[i];
      if (ok(c)) continue;
      let t = tally.get(c);
      if (!t) { t = new Map(); tally.set(c, t); }
      const x = i % w, y = (i / w) | 0;
      const add = (j) => { const d = comp[j]; if (d !== c) t.set(d, (t.get(d) || 0) + 1); };
      if (x > 0) add(i - 1);
      if (x < w - 1) add(i + 1);
      if (y > 0) add(i - w);
      if (y < h - 1) add(i + w);
    }
    if (!tally.size) break;

    /* Union into the neighbour sharing the longest border, preferring one
       that survives. Resolving the chains with union-find before touching a
       single pixel is what makes a merge a merge: a region can only ever end
       up carrying a survivor's colour, never another reject's. */
    const parent = new Int32Array(n);
    for (let c = 0; c < n; c++) parent[c] = c;
    const find = (c) => { while (parent[c] !== c) c = parent[c] = parent[parent[c]]; return c; };

    let merged = 0;
    for (const [c, t] of tally) {
      let keep = -1, kc = 0, any = -1, ac = 0;
      for (const [d, ct] of t) {
        if (ct > ac) { ac = ct; any = d; }
        if (ct > kc && ok(d)) { kc = ct; keep = d; }
      }
      const target = keep >= 0 ? keep : any;
      if (target < 0) continue;
      const a = find(c), b = find(target);
      if (a !== b) { parent[a] = b; merged++; }
    }
    if (!merged) break;

    // Each tree holds at most one survivor; its colour wins, else the biggest.
    const bigSize = new Int32Array(n), bigLab = new Int32Array(n).fill(-1);
    const okSize = new Int32Array(n), okLab = new Int32Array(n).fill(-1);
    for (let c = 0; c < n; c++) {
      const r = find(c);
      if (size[c] > bigSize[r]) { bigSize[r] = size[c]; bigLab[r] = clab[c]; }
      if (ok(c) && size[c] > okSize[r]) { okSize[r] = size[c]; okLab[r] = clab[c]; }
    }
    for (let i = 0; i < n0; i++) {
      const r = find(comp[i]);
      labels[i] = okLab[r] >= 0 ? okLab[r] : bigLab[r];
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
  const { rgba, w, h, colors, minFrac, minThick, outW, outH, dispW, dispH, lineWidth, seed,
          style = 'flat' } = e.data;
  const n = w * h;
  const post = (stage) => self.postMessage({ stage });

  // minThick is already the "how big must a paintable shape be" knob, so the
  // coarser presets get flattened harder rather than adding a second control.
  const strength = Math.max(1, Math.min(4, Math.round(minThick / 5)));

  post('Removing grain');
  // Median first: a bilateral propagates outliers, a median deletes them.
  let smooth = despeckle(rgba, w, h, 1);
  post('Flattening into colour areas');
  smooth = flatten(smooth, w, h, 2 + strength * 2, 26);

  post('Reading colours');
  const lab = toLab(smooth, n);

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
    acc[c * 3] += smooth[i * 4]; acc[c * 3 + 1] += smooth[i * 4 + 1]; acc[c * 3 + 2] += smooth[i * 4 + 2];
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

  post('Easing the outlines');
  smoothLabels(labels, w, h, palette.length, 3, 2);

  post('Merging small regions');
  const minArea = Math.max(16, Math.round(n * minFrac));
  mergeSmall(labels, w, h, minArea, minThick);
  /* Merging leaves fresh stair-steps where a region was absorbed, so ease
     them - but a mode filter can pinch a region in two or shave an island
     off one, and measuring showed it doing exactly that (47 regions became
     48, the new one nought pixels thick). Merging again afterwards is what
     makes "every region drawn is paintable" true rather than hopeful; by
     this point it has almost nothing left to do. */
  smoothLabels(labels, w, h, palette.length, 2, 2);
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
  /* Line hierarchy. Drawn all the same weight, the edge of a leaf and a
     ten-percent ripple in the water behind it look identical and the subject
     disappears into its background - measured on a photo of a plant in water,
     where the template was technically clean and completely unreadable. So
     measure how far apart the two colours either side of a boundary actually
     are, and give the big jumps a heavier, darker line. The cut is a
     percentile of the distances really present, so it adapts to the photo
     instead of needing a magic number that suits only one kind of picture. */
  const K = palette.length;
  const plab = toLab(Uint8ClampedArray.from(palette.flatMap((p) => [p[0], p[1], p[2], 255])), K);
  const gap = new Float32Array(K * K);
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) {
    const dL = plab[i * 3] - plab[j * 3], da = plab[i * 3 + 1] - plab[j * 3 + 1],
          db = plab[i * 3 + 2] - plab[j * 3 + 2];
    gap[i * K + j] = Math.sqrt(dL * dL + da * da + db * db);
  }

  const renderTemplate = (tw, th, lw) => {
    const out = new Uint8ClampedArray(tw * th * 4).fill(255);
    const fx = w / tw, fy = h / th, pad = Math.max(0, lw - 1);
    const strength = new Float32Array(tw * th);
    const hist = new Int32Array(256);
    let edges = 0;

    for (let y = 0; y < th; y++) {
      const row = Math.min(h - 1, (y * fy) | 0) * w;
      for (let x = 0; x < tw; x++) {
        const cx = Math.min(w - 1, (x * fx) | 0);
        const c = labels[row + cx];
        const right = x < tw - 1 ? labels[row + Math.min(w - 1, ((x + 1) * fx) | 0)] : c;
        const down = y < th - 1
          ? labels[Math.min(h - 1, ((y + 1) * fy) | 0) * w + cx] : c;
        if (right === c && down === c) continue;
        let g = right === c ? 0 : gap[c * K + right];
        if (down !== c) { const d = gap[c * K + down]; if (d > g) g = d; }
        strength[y * tw + x] = g;
        hist[Math.min(255, g | 0)]++;
        edges++;
      }
    }
    if (!edges) return out;

    let seen = 0, cut = 0;
    const want = edges * 0.65;
    for (let b = 0; b < 256; b++) { seen += hist[b]; if (seen >= want) { cut = b; break; } }
    /* Capped as well as adaptive. The percentile alone demotes 65% of edges
       whatever the picture, so a graphic image whose every boundary is a big
       colour jump came out drawn almost entirely in faint grey. Past roughly
       20 in Lab two colours are plainly different and the line should be
       heavy, however many of its neighbours are too. */
    cut = Math.min(cut, 20);

    // Faint lines first, so a heavy one is never painted over by its neighbour.
    for (let i = 0; i < tw * th; i++) {
      if (strength[i] > 0 && strength[i] < cut) {
        const q = i * 4;
        out[q] = 150; out[q + 1] = 150; out[q + 2] = 156;
      }
    }
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
      if (strength[y * tw + x] < cut || strength[y * tw + x] === 0) continue;
      for (let dy = -pad; dy <= pad; dy++) for (let dx = -pad; dx <= pad; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= tw || ny >= th) continue;
        const q = (ny * tw + nx) * 4;
        out[q] = 30; out[q + 1] = 30; out[q + 2] = 36;
      }
    }
    return out;
  };

  /* The preview answers "what will this look like painted", so it can show
     more than flat fills. Each style is a different way of sampling the same
     label map - no second pipeline, and the template never changes, because
     the regions you paint are the same whichever medium you use. */
  const preview = new Uint8ClampedArray(outW * outH * 4);
  const fx = w / outW, fy = h / outH;
  const sc = outW / 900;                       // keep the texture physical, not pixel-sized
  const at = (sx, sy) => labels[Math.min(h - 1, Math.max(0, sy | 0)) * w
                              + Math.min(w - 1, Math.max(0, sx | 0))];
  const put = (o, r, g, b) => {
    preview[o] = r; preview[o + 1] = g; preview[o + 2] = b; preview[o + 3] = 255;
  };

  if (style === 'dots') {
    /* Dot art, not pointillism.

       What makes a dot painting read as carved rather than printed is that
       the rows curve to follow the shape they fill. That comes for free from
       a field we already have: distanceToEdge runs its iso-lines parallel to
       every contour in the picture, so snapping each dot along the gradient
       of that field onto the nearest band gives the row. The grid supplies
       the spacing along it.

       The ground is bare paper, which is what dot work on paper sits on. It
       does read lighter than the flat preview of the same picture - measured
       on a photograph at thumbnail size, mean luma 181 against 141 - but
       that is not an error here: paper between the dots is paper you never
       paint, so the finished piece is lighter too. Do not "fix" it by
       fattening the dots until they close the gaps; the gaps are what make
       the rows visible, and without them this is a blur. */
    const canvas = [250, 248, 243];
    for (let i = 0; i < outW * outH; i++) put(i * 4, canvas[0], canvas[1], canvas[2]);
    const step = Math.max(4, Math.round(8 * sc));
    const li = (px, py) => Math.min(h - 1, Math.max(0, (py * fy) | 0)) * w
                         + Math.min(w - 1, Math.max(0, (px * fx) | 0));
    const rows = Math.ceil(outH / step) + 2, cols = Math.ceil(outW / step) + 2;
    for (let gy = -1; gy < rows; gy++) {
      for (let gx = -1; gx < cols; gx++) {
        const stagger = (gy & 1) ? step / 2 : 0;
        let cx = gx * step + stagger + (hash2(gx, gy, 11) - 0.5) * step * 0.30;
        let cy = gy * step + (hash2(gx, gy, 13) - 0.5) * step * 0.30;
        let k = li(cx, cy);
        // dist is in analysis pixels; the preview may be a different size.
        const dd = dist[k] / fx;
        const move = (Math.floor(dd / step) + 0.5) * step - dd;
        if (Math.abs(move) < step) {            // a longer throw is a gradient
          const lx = k % w, ly = (k / w) | 0;   // we cannot trust; leave it put
          let ux = dist[ly * w + Math.min(w - 1, lx + 1)] - dist[ly * w + Math.max(0, lx - 1)];
          let uy = dist[Math.min(h - 1, ly + 1) * w + lx] - dist[Math.max(0, ly - 1) * w + lx];
          const m = Math.hypot(ux, uy) || 1;
          cx += (ux / m) * move; cy += (uy / m) * move;
          k = li(cx, cy);
        }
        // Vary the size, and keep a dot from spilling over the edge of a
        // narrow region: near a boundary the dots crowd and shrink.
        const r = Math.min(step * (0.34 + 0.22 * hash2(gx, gy, 17)),
                           Math.max(1.4, (dist[k] / fx) * 1.1));
        const p = palette[labels[k]];
        const tint = 0.87 + 0.26 * hash2(gx, gy, 19);
        const cr = p[0] * tint, cg = p[1] * tint, cb = p[2] * tint;
        const x0 = Math.max(0, Math.floor(cx - r - 1)), x1 = Math.min(outW - 1, Math.ceil(cx + r + 1));
        const y0 = Math.max(0, Math.floor(cy - r - 1)), y1 = Math.min(outH - 1, Math.ceil(cy + r + 1));
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const ddx = x - cx, ddy = y - cy;
          // Coverage, not a hard test: at this size a hard circle is a visible
          // little square and the rows stop reading as rows.
          const a = Math.min(1, Math.max(0, r + 0.5 - Math.sqrt(ddx * ddx + ddy * ddy)));
          if (a <= 0) continue;
          const o = (y * outW + x) * 4;
          put(o, preview[o] * (1 - a) + cr * a,
                 preview[o + 1] * (1 - a) + cg * a,
                 preview[o + 2] * (1 - a) + cb * a);
        }
      }
    }
  } else {
    const oil = style === 'oil', water = style === 'water';
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        let sx = x, sy = y;
        if (oil) {
          // Drag the sample along a slowly turning field: the edge of a
          // region picks up the direction of the brush that laid it down.
          const ang = vnoise(x / (26 * sc), y / (26 * sc), 7) * Math.PI * 2;
          const amp = (2.6 + 2.6 * vnoise(x / (11 * sc), y / (11 * sc), 9)) * sc;
          sx += Math.cos(ang) * amp; sy += Math.sin(ang) * amp;
        } else if (water) {
          // A wet edge creeps. Low amplitude, long wavelength.
          sx += (vnoise(x / (34 * sc), y / (34 * sc), 21) - 0.5) * 11 * sc
              + (vnoise(x / (9 * sc), y / (9 * sc), 25) - 0.5) * 3.5 * sc;
          sy += (vnoise(x / (34 * sc), y / (34 * sc), 23) - 0.5) * 11 * sc
              + (vnoise(x / (9 * sc), y / (9 * sc), 27) - 0.5) * 3.5 * sc;
        }
        const p = palette[at(sx * fx, sy * fy)];
        let r = p[0], g = p[1], b = p[2];

        if (oil) {
          // Impasto: paint sits unevenly, so light catches it unevenly.
          const k = 0.86 + 0.30 * vnoise(x / (4.5 * sc), y / (4.5 * sc), 3);
          r *= k; g *= k; b *= k;
        } else if (water) {
          /* Two things make a wash read as watercolour: pigment pools at the
             rim of each pool as it dries, and the paper shows through. */
          /* The pooled rim is the whole tell. A first attempt darkened by 16%
             on a single ring and the result just looked desaturated, not wet
             - so sample a near ring and a far one, and let the darkening
             build where several directions agree there is an edge. */
          const c = at(sx * fx, sy * fy);
          const d1 = 2.5 * sc, d2 = 5.5 * sc;
          let near = 0, far = 0;
          if (at((sx + d1) * fx, sy * fy) !== c) near++;
          if (at((sx - d1) * fx, sy * fy) !== c) near++;
          if (at(sx * fx, (sy + d1) * fy) !== c) near++;
          if (at(sx * fx, (sy - d1) * fy) !== c) near++;
          if (at((sx + d2) * fx, sy * fy) !== c) far++;
          if (at((sx - d2) * fx, sy * fy) !== c) far++;
          if (at(sx * fx, (sy + d2) * fy) !== c) far++;
          if (at(sx * fx, (sy - d2) * fy) !== c) far++;
          const dark = Math.max(0.58, 1 - 0.105 * near - 0.045 * far);
          const grain = 0.94 + 0.12 * vnoise(x / (2.2 * sc), y / (2.2 * sc), 31);
          // Washes are thin, but only just - lift a little toward the paper.
          r = (r * dark * grain) * 0.94 + 250 * 0.06;
          g = (g * dark * grain) * 0.94 + 248 * 0.06;
          b = (b * dark * grain) * 0.94 + 243 * 0.06;
        }
        put((y * outW + x) * 4, r, g, b);
      }
    }
  }

  const template = renderTemplate(outW, outH, lineWidth);
  const screen = renderTemplate(dispW, dispH, 1);

  self.postMessage(
    { done: true, template, screen, preview, outW, outH, dispW, dispH, aw: w, ah: h,
      palette, marks, regions: nc, numbered: marks.length },
    [template.buffer, screen.buffer, preview.buffer]
  );
};
