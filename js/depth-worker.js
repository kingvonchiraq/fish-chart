/* Depth engine: reads the merged depth pyramid and draws shaded relief, contours and spot depths.
   Tile format "wadepth1": float32 min, float32 step, then zlib of [lo bytes][hi bytes][source ids], gradient-predicted. */
importScripts('../vendor/pmtiles.js', 'parts.js');
const N = 512, MAXZ = 15;
let pm = null, gen = 0;
const cache = new Map(), pending = new Map();
const LIMIT = 90;

function put(k, v) { cache.set(k, v); if (cache.size > LIMIT) cache.delete(cache.keys().next().value); return v; }

async function inflate(buf) {
  const s = new Blob([buf]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function decode(ab) {
  const dv = new DataView(ab), mn = dv.getFloat32(0, true), st = dv.getFloat32(4, true);
  const b = await inflate(new Uint8Array(ab, 8)), M = N * N;
  const v = new Uint16Array(M), out = new Float32Array(M), src = new Uint8Array(M);
  for (let y = 0, i = 0; y < N; y++) {
    let s = 0;
    for (let x = 0; x < N; x++, i++) {
      const z = b[i] | (b[M + i] << 8), r = (z >>> 1) ^ -(z & 1);
      const up = y ? v[i - N] : 0, le = x ? v[i - 1] : 0, ul = x && y ? v[i - N - 1] : 0;
      v[i] = (r + le + up - ul) & 65535;
      out[i] = v[i] ? (v[i] - 1) * st + mn : NaN;
      s = (s + b[2 * M + i]) & 255; src[i] = s;
    }
  }
  return { d: out, s: src };
}

/* real tile, or null when the pyramid has none at that spot */
function real(z, x, y) {
  const n = 2 ** z;
  if (y < 0 || y >= n || z < 5) return Promise.resolve(null);
  x = ((x % n) + n) % n;
  const k = `r${z}/${x}/${y}`;
  if (cache.has(k)) { const v = cache.get(k); cache.delete(k); cache.set(k, v); return Promise.resolve(v); }
  if (pending.has(k)) return pending.get(k);
  const p = pm.getZxy(z, x, y).then(async r => put(k, r && r.data ? await decode(r.data) : null)).finally(() => pending.delete(k));
  pending.set(k, p);
  return p;
}

/* deepest level that has data for this spot, never deeper than z */
async function level(z, x, y) {
  for (let l = Math.min(z, MAXZ); l >= 5; l--) {
    const s = z - l;
    if (await real(l, x >> s, y >> s)) return l;
  }
  return -1;
}

/* Tile at exactly this level. Missing ones are upsampled from their nearest ancestor so tile edges line up. */
async function at(l, x, y) {
  const t = await real(l, x, y);
  if (t) return t;
  const k = `u${l}/${x}/${y}`;
  if (cache.has(k)) return cache.get(k);
  const a = await level(l, x, y);
  if (a < 0) return null;
  const s = l - a, src = await real(a, x >> s, y >> s), f = 1 / (1 << s);
  const ox = (x - ((x >> s) << s)) * N * f, oy = (y - ((y >> s) << s)) * N * f;
  const d = new Float32Array(N * N), si = new Uint8Array(N * N);
  for (let j = 0, i = 0; j < N; j++) for (let q = 0; q < N; q++, i++) {
    const u = ox + (q + .5) * f - .5, v = oy + (j + .5) * f - .5;
    d[i] = bil(src.d, u, v);
    si[i] = src.s[Math.min(N - 1, Math.max(0, Math.round(v))) * N + Math.min(N - 1, Math.max(0, Math.round(u)))];
  }
  return put(k, { d, s: si });
}
function bil(g, u, v) {
  const x0 = Math.floor(u), y0 = Math.floor(v), fx = u - x0, fy = v - y0;
  let s = 0, w = 0;
  for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
    const X = Math.min(N - 1, Math.max(0, x0 + i)), Y = Math.min(N - 1, Math.max(0, y0 + j)), k = g[Y * N + X];
    if (k === k) { const q = (i ? fx : 1 - fx) * (j ? fy : 1 - fy); s += k * q; w += q; }
  }
  return w >= .5 ? s / w : NaN;
}

/* Smooth cubic B-spline sampling of a size x size window (plus pad) for any output tile */
async function grid(z, x, y, size, pad) {
  const l = await level(z, x, y);
  if (l < 0) return null;
  const s = z - l, sx = x >> s, sy = y >> s, f = N / (size * (1 << s));
  const ox = (x - (sx << s)) * N / (1 << s), oy = (y - (sy << s)) * N / (1 << s);
  const T = [];
  const lo = [Math.floor((ox - (pad + 2) * f - 2) / N), Math.floor((oy - (pad + 2) * f - 2) / N)];
  const hi = [Math.floor((ox + (size + pad + 2) * f + 2) / N), Math.floor((oy + (size + pad + 2) * f + 2) / N)];
  for (let j = lo[1]; j <= hi[1]; j++) for (let i = lo[0]; i <= hi[0]; i++) T.push(at(l, sx + i, sy + j).then(t => [i, j, t]));
  const m = {};
  for (const [i, j, t] of await Promise.all(T)) m[i + ',' + j] = t;
  /* copy the needed source window once */
  const wx = Math.floor(ox - (pad + 2) * f) - 2, wy = Math.floor(oy - (pad + 2) * f) - 2;
  const W = Math.ceil((size + 2 * pad + 4) * f) + 6, S = new Float32Array(W * W);
  for (let j = 0; j < W; j++) {
    const gy = wy + j, ty = Math.floor(gy / N), py = gy - ty * N;
    for (let i = 0; i < W; i++) {
      const gx = wx + i, tx = Math.floor(gx / N), t = m[tx + ',' + ty];
      S[j * W + i] = t ? t.d[py * N + gx - tx * N] : NaN;
    }
  }
  const P = size + 2 * pad, out = new Float32Array(P * P);
  const wt = t => { const a = 1 - t, t2 = t * t, t3 = t2 * t; return [a * a * a / 6, (3 * t3 - 6 * t2 + 4) / 6, (-3 * t3 + 3 * t2 + 3 * t + 1) / 6, t3 / 6]; };
  const exact = f >= .999;
  const cx = [];
  for (let i = 0; i < P; i++) { const u = ox + (i - pad + .5) * f - .5 - wx, b = Math.floor(u); cx.push([b - 1, wt(u - b)]); }
  for (let j = 0; j < P; j++) {
    const v = oy + (j - pad + .5) * f - .5 - wy, b = Math.floor(v), q = wt(v - b);
    for (let i = 0; i < P; i++) {
      const [x0, p] = cx[i];
      if (exact) { out[j * P + i] = S[Math.round(v) * W + x0 + 1]; continue; }
      let a = 0, w = 0;
      for (let n = 0; n < 4; n++) {
        const r = (b - 1 + n) * W + x0;
        for (let k = 0; k < 4; k++) { const e = S[r + k]; if (e === e) { const c = q[n] * p[k]; a += e * c; w += c; } }
      }
      out[j * P + i] = w >= .5 ? a / w : NaN;
    }
  }
  return out;
}

/* ---------- colour ---------- */
const PAL = {
  relief: [[0, 150, 20, 30], [.06, 214, 58, 34], [.14, 243, 140, 42], [.24, 250, 214, 74], [.36, 150, 206, 92], [.48, 58, 178, 132], [.6, 36, 150, 190], [.74, 38, 100, 190], [.88, 44, 54, 150], [1, 34, 24, 92]],
  chart: [[0, 88, 158, 212], [.12, 122, 184, 226], [.28, 164, 208, 238], [.5, 202, 228, 245], [.75, 230, 242, 250], [1, 250, 253, 255]],
  ocean: [[0, 214, 244, 240], [.1, 150, 222, 230], [.25, 88, 180, 220], [.45, 48, 128, 196], [.7, 28, 78, 150], [1, 12, 32, 84]],
  plain: [[0, 238, 244, 247], [1, 238, 244, 247]],
  plainN: [[0, 18, 30, 38], [1, 18, 30, 38]],
  grey: [[0, 250, 250, 250], [.5, 160, 164, 170], [1, 60, 64, 72]],
  night: [[0, 128, 58, 34], [.15, 112, 86, 48], [.35, 44, 92, 84], [.65, 28, 62, 104], [1, 16, 28, 62]]
};
function lut(name) {
  const p = PAL[name] || PAL.relief, L = new Uint8Array(1024 * 3);
  for (let i = 0, k = 0; i < 1024; i++) {
    const t = i / 1023; while (k < p.length - 2 && t > p[k + 1][0]) k++;
    const a = p[k], b = p[k + 1], f = Math.min(1, Math.max(0, (t - a[0]) / (b[0] - a[0])));
    for (let c = 0; c < 3; c++) L[i * 3 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * f;
  }
  return L;
}
const luts = {};

async function image({ z, x, y, o }) {
  const S = 512, P = S + 4, g = await grid(z, x, y, S, 2);
  const cv = new OffscreenCanvas(S, S), c = cv.getContext('2d');
  if (!g) return cv.transferToImageBitmap();
  const im = c.createImageData(S, S), D = im.data, L = luts[o.pal] || (luts[o.pal] = lut(o.pal));
  const n = Math.PI * (1 - 2 * (y + .5) / 2 ** z), lat = Math.atan(Math.sinh(n));
  const px = 40075016.7 * Math.cos(lat) / 2 ** z / S;
  /* steeper light when zoomed out, so structure stays visible at every scale */
  const ex = o.shade * 2.6 * Math.pow(Math.max(px, 1.2), .42) / Math.pow(4, .42);
  const lo = o.min, span = Math.max(.5, o.max - o.min), night = o.pal === 'night' || o.pal === 'plainN', plain = o.pal.startsWith('plain');
  const lg = o.log ? Math.log1p(span / o.log) : 0;
  for (let j = 0, k = 0; j < S; j++) for (let i = 0; i < S; i++, k += 4) {
    const q = (j + 2) * P + i + 2, e = g[q];
    if (e !== e) continue;
    const d = -e + o.tide;
    let r, G, b;
    if (d < 0) { r = night ? 40 : 158; G = night ? 52 : 190; b = night ? 34 : 120; }           /* dries at low tide */
    else {
      let t = (d - lo) / span; t = t < 0 ? 0 : t;
      if (lg) t = Math.log1p(t * span / o.log) / lg;
      const m = (t > 1 ? 1023 : (t * 1023) | 0) * 3; r = L[m]; G = L[m + 1]; b = L[m + 2];
    }
    if (plain && d < 0) { r = night ? 40 : 205; G = night ? 52 : 219; b = night ? 40 : 196; }
    if (o.shade > 0) {
      const w = g[q - 1], E = g[q + 1], u = g[q - P], s = g[q + P];
      const w2 = g[q - 2], E2 = g[q + 2], u2 = g[q - 2 * P], s2 = g[q + 2 * P];
      let gx = ((E === E ? E : e) - (w === w ? w : e)) * .5, gy = ((s === s ? s : e) - (u === u ? u : e)) * .5;
      if (w2 === w2 && E2 === E2) gx = gx * .5 + (E2 - w2) * .125;
      if (u2 === u2 && s2 === s2) gy = gy * .5 + (s2 - u2) * .125;
      gx *= ex / px * 4; gy *= ex / px * 4;
      /* three lights: main from the north-west, softer fills either side */
      const h = 1 / Math.sqrt(1 + gx * gx + gy * gy);
      const a = Math.max(0, (.5 * gx + .5 * gy + .707) * h), b2 = Math.max(0, (.68 * gx - .18 * gy + .707) * h), c2 = Math.max(0, (-.18 * gx + .68 * gy + .707) * h);
      const sh = (.6 * a + .2 * b2 + .2 * c2) / .707, k2 = sh < 1 ? .28 + .72 * sh : 1, hi = sh > 1 ? Math.min(.5, (sh - 1) * .9) : 0;
      r = r * k2 + (255 - r) * hi; G = G * k2 + (255 - G) * hi; b = b * k2 + (255 - b) * hi;
    }
    if (d >= 0 && d < o.safety) { const st = ((i + j) >> 3) & 1; if (st) { r = r * .55 + 215 * .45; G = G * .55 + 30 * .45; b = b * .55 + 40 * .45; } }
    if (o.hlOn && d >= o.hl0 && d <= o.hl1) { r = r * .35 + 255 * .65; G = G * .35 + 64 * .65; b = b * .35 + 200 * .65; }
    D[k] = r; D[k + 1] = G; D[k + 2] = b; D[k + 3] = 255;
  }
  c.putImageData(im, 0, 0);
  return cv.transferToImageBitmap();
}

/* ---------- contours as vector tiles ---------- */
const STEP = [[15.5, .5], [14, 1], [12.5, 2], [11, 5], [9.5, 10], [8, 50], [0, 200]];
function levels(z, dens, mx) {
  let s = STEP.find(q => z >= q[0])[1];
  const nice = [.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
  s = nice[Math.max(0, Math.min(nice.length - 1, nice.indexOf(s) - dens))];
  return d => d > 200 ? Math.max(s, z > 11 ? 20 : z > 9 ? 100 : 500) : d > 60 ? Math.max(s, z > 12 ? 5 : z > 10 ? 10 : 50) : s;
}
async function contours({ z, x, y, o }) {
  const S = 256, pad = 2, P = S + 2 * pad, g = await grid(z, x, y, S, pad);
  if (!g) return new ArrayBuffer(0);
  /* light smoothing keeps lines clean without moving them */
  const h = new Float32Array(P * P).fill(NaN); let mn = 1e9, mx = -1e9;
  for (let j = 1; j < P - 1; j++) for (let i = 1; i < P - 1; i++) {
    let a = 0, w = 0; const q = j * P + i; if (g[q] !== g[q]) continue;
    for (let n = -1; n < 2; n++) for (let k = -1; k < 2; k++) { const e = g[q + n * P + k]; if (e === e) { const c = (2 - Math.abs(n)) * (2 - Math.abs(k)); a += e * c; w += c; } }
    const v = h[q] = -a / w + o.tide; if (v < mn) mn = v; if (v > mx) mx = v;
  }
  if (mx < mn) return new ArrayBuffer(0);
  const st = levels(z, o.dens, mx), L = [];
  for (let v = Math.max(0, Math.floor(mn)); v <= mx && L.length < 160;) { const s = st(v + .001), n = (Math.floor(v / s + 1e-6) + 1) * s; if (n > mx) break; L.push(n); v = n; }
  if (mn < 0 && mx > 0) L.unshift(0);
  const feats = [];
  for (const lv of L) {
    const lines = march(h, P, lv);
    if (lines.length) { const s = st(lv - .001); feats.push({ d: lv, m: Math.abs(lv / (s * 5) - Math.round(lv / (s * 5))) < 1e-6 ? 1 : 0, lines }); }
  }
  return mvt(feats, 4096 / S, pad);
}
function march(h, P, lv) {
  const next = new Map(), starts = new Map();
  const add = (a, b) => { next.has(a) ? next.get(a).push(b) : next.set(a, [b]); starts.set(b, 1); };
  const pt = new Map(), W = P * P;
  const H = (i, j) => { const k = j * P + i; if (!pt.has(k)) pt.set(k, [i + (lv - h[k]) / (h[k + 1] - h[k]), j]); return k; };
  const V = (i, j) => { const k = j * P + i, q = W + k; if (!pt.has(q)) pt.set(q, [i, j + (lv - h[k]) / (h[k + P] - h[k])]); return q; };
  for (let j = 1; j < P - 2; j++) for (let i = 1; i < P - 2; i++) {
    const k = j * P + i, a = h[k], b = h[k + 1], c = h[k + P + 1], d = h[k + P];
    if (!(a === a && b === b && c === c && d === d)) continue;
    const m = (a >= lv) | (b >= lv) << 1 | (c >= lv) << 2 | (d >= lv) << 3;
    if (m === 0 || m === 15) continue;
    const T = () => H(i, j), B = () => H(i, j + 1), Le = () => V(i, j), Ri = () => V(i + 1, j);
    switch (m) {
      case 1: add(Le(), T()); break; case 14: add(T(), Le()); break;
      case 2: add(T(), Ri()); break; case 13: add(Ri(), T()); break;
      case 4: add(Ri(), B()); break; case 11: add(B(), Ri()); break;
      case 8: add(B(), Le()); break; case 7: add(Le(), B()); break;
      case 3: add(Le(), Ri()); break; case 12: add(Ri(), Le()); break;
      case 6: add(T(), B()); break; case 9: add(B(), T()); break;
      case 5: add(Le(), T()); add(Ri(), B()); break; case 10: add(T(), Ri()); add(B(), Le()); break;
    }
  }
  const out = [];
  const walk = s => { const l = [pt.get(s)]; let c = s; for (;;) { const n = next.get(c); if (!n || !n.length) break; c = n.pop(); l.push(pt.get(c)); if (c === s) break; } return l; };
  for (const s of next.keys()) if (!starts.has(s)) { const l = walk(s); if (l.length > 3) out.push(l); }
  for (const s of next.keys()) while (next.get(s).length) { const l = walk(s); if (l.length > 9) out.push(l); }   /* drops tiny noise rings */
  return out;
}
function mvt(feats, sc, pad) {
  class B {
    constructor() { this.a = new Uint8Array(4096); this.n = 0; }
    b(v) { if (this.n >= this.a.length) { const t = new Uint8Array(this.a.length * 2); t.set(this.a); this.a = t; } this.a[this.n++] = v; }
    v(x) { while (x > 127) { this.b((x & 127) | 128); x = Math.floor(x / 128); } this.b(x); }
    raw(t, o) { this.v(t << 3 | 2); this.v(o.n); for (let i = 0; i < o.n; i++) this.b(o.a[i]); }
    str(t, s) { const e = new TextEncoder().encode(s); this.v(t << 3 | 2); this.v(e.length); e.forEach(c => this.b(c)); }
  }
  const L = new B(), vals = []; L.v(15 << 3); L.v(2); L.str(1, 'c');
  const zz = n => n < 0 ? -n * 2 - 1 : n * 2;
  for (const f of feats) {
    const G = new B(); let cx = 0, cy = 0;
    for (const l of f.lines) {
      const p = []; let lx = null, ly = null;
      for (const [u, v] of l) { const X = Math.round((u - pad + .5) * sc), Y = Math.round((v - pad + .5) * sc); if (X !== lx || Y !== ly) { p.push([X, Y]); lx = X; ly = Y; } }
      if (p.length < 2) continue;
      G.v(1 | 1 << 3); G.v(zz(p[0][0] - cx)); G.v(zz(p[0][1] - cy)); G.v(2 | (p.length - 1) << 3);
      for (let i = 1; i < p.length; i++) { G.v(zz(p[i][0] - p[i - 1][0])); G.v(zz(p[i][1] - p[i - 1][1])); }
      cx = p[p.length - 1][0]; cy = p[p.length - 1][1];
    }
    if (!G.n) continue;
    const F = new B(), t = new B(); t.v(0); t.v(vals.length); vals.push(f.d); t.v(1); t.v(vals.length); vals.push(f.m);
    F.raw(2, t); F.v(3 << 3); F.v(2); F.raw(4, G); L.raw(2, F);
  }
  if (!vals.length) return new ArrayBuffer(0);
  L.str(3, 'd'); L.str(3, 'm');
  for (const v of vals) { const V = new B(); V.v(3 << 3 | 1); new Uint8Array(new Float64Array([v]).buffer).forEach(c => V.b(c)); L.raw(4, V); }
  const O = new B(); O.raw(3, L);
  return O.a.slice(0, O.n).buffer;
}

/* ---------- spot depth, profile ---------- */
async function spot(lon, lat, top = MAXZ) {
  const n = 2 ** top, X = (lon + 180) / 360 * n, r = lat * Math.PI / 180, Y = (1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * n;
  const x = Math.floor(X), y = Math.floor(Y), l = await level(top, x, y);
  if (l < 0) return null;
  const s = 2 ** (top - l), u = X / s, v = Y / s, t = await real(l, Math.floor(u), Math.floor(v));
  const px = (u - Math.floor(u)) * N - .5, py = (v - Math.floor(v)) * N - .5, e = bil(t.d, px, py);
  if (e !== e) return null;
  return { e, src: t.s[Math.min(N - 1, Math.max(0, Math.round(py))) * N + Math.min(N - 1, Math.max(0, Math.round(px)))] };
}
/* reads the tiles already on screen, so it needs almost no extra download */
async function range({ w, s, e, n, z }) {
  const v = [], top = Math.max(0, Math.min(MAXZ, Math.floor(z)));
  for (let j = 0; j < 14; j++) { const r = await Promise.all([...Array(14).keys()].map(i => spot(w + (e - w) * (i + .5) / 14, s + (n - s) * (j + .5) / 14, top))); r.forEach(q => q && q.e < 0 && v.push(-q.e)); }
  v.sort((a, b) => a - b);
  return v.length < 8 ? null : [v[Math.floor(v.length * .02)], v[Math.floor(v.length * .97)]];
}

const jobs = {
  open: ({ file, url, meta }) => { pm = new pmtiles.PMTiles(file ? new pmtiles.FileSource(file) : meta ? new PartSource(url, meta) : url); cache.clear(); return pm.getHeader().then(h => ({ z: h.maxZoom, n: h.numAddressedTiles })); },
  image, contours, range,
  spot: ({ lon, lat }) => spot(lon, lat),
  line: ({ pts }) => Promise.all(pts.map(p => spot(p[0], p[1])))
};
const dead = new Set();
onmessage = async ({ data: { id, job, a, cancel } }) => {
  if (cancel) { dead.add(cancel); return; }
  await 0;
  if (dead.delete(id)) return;
  try {
    const r = await jobs[job](a);
    postMessage({ id, r }, r instanceof ImageBitmap || r instanceof ArrayBuffer ? [r] : []);
  } catch (e) { postMessage({ id, err: String(e && e.stack || e) }); }
};
