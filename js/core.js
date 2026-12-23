/* Shared maths, storage, tides, sun and moon, GPX. No map code in here. */
export const R = 6371008.8, D = Math.PI / 180;
export const dist = (a, b) => { const p = (b[1] - a[1]) * D, l = (b[0] - a[0]) * D, h = Math.sin(p / 2) ** 2 + Math.cos(a[1] * D) * Math.cos(b[1] * D) * Math.sin(l / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(Math.min(1, h))); };
export const bearing = (a, b) => { const l = (b[0] - a[0]) * D, y = Math.sin(l) * Math.cos(b[1] * D), x = Math.cos(a[1] * D) * Math.sin(b[1] * D) - Math.sin(a[1] * D) * Math.cos(b[1] * D) * Math.cos(l); return (Math.atan2(y, x) / D + 360) % 360; };
export const dest = (a, brg, m) => { const d = m / R, t = brg * D, p = a[1] * D, q = Math.asin(Math.sin(p) * Math.cos(d) + Math.cos(p) * Math.sin(d) * Math.cos(t)); return [a[0] + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(p), Math.cos(d) - Math.sin(p) * Math.sin(q)) / D, q / D]; };
/* signed distance off the track a>b; positive = right of track */
export const xte = (a, b, p) => { const d = dist(a, p) / R; return Math.asin(Math.sin(d) * Math.sin((bearing(a, p) - bearing(a, b)) * D)) * R; };
export const circle = (c, m, n = 72) => { const o = []; for (let i = 0; i <= n; i++) o.push(dest(c, i * 360 / n, m)); return o; };
export const id = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const fmt = {
  pos([lon, lat]) { const f = (v, a, b, w) => { const h = v < 0 ? b : a; v = Math.abs(v); let d = Math.floor(v), m = (v - d) * 60; if (m > 59.9995) { m = 0; d++; } return `${String(d).padStart(w, '0')}°${m.toFixed(3).padStart(6, '0')}'${h}`; }; return `${f(lat, 'N', 'S', 2)}  ${f(lon, 'E', 'W', 3)}`; },
  dist(m, u = 'nm') { if (m < 300) return `${Math.round(m)} m`; const v = u === 'nm' ? m / 1852 : m / 1000; return `${v.toFixed(v < 10 ? 2 : 1)} ${u}`; },
  speed(ms, u = 'kn') { return (ms * (u === 'kn' ? 1.943844 : 3.6)).toFixed(1); },
  deg: b => `${String(Math.round(b) % 360).padStart(3, '0')}°`,
  time: t => new Date(t).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Australia/Perth' }),
  dur(s) { if (!isFinite(s) || s > 360000) return '--'; const h = Math.floor(s / 3600), m = Math.round(s % 3600 / 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m} min`; }
};
/* reads 32 03.123S 115 40.5E, -32.05 115.67, and similar */
export function parsePos(s) {
  const t = s.toUpperCase().replace(/[°º'′"″,;:]/g, ' ');
  const n = [...t.matchAll(/([NSEW])?\s*(-?\d+(?:\.\d+)?)(?:\s+(\d+(?:\.\d+)?))?(?:\s+(\d+(?:\.\d+)?))?\s*([NSEW])?/g)];
  let v = [];
  const nums = t.match(/-?\d+(?:\.\d+)?/g) || [], hem = t.match(/[NSEW]/g) || [];
  if (nums.length === 2) v = nums.map(Number);
  else if (nums.length === 4) v = [0, 2].map(i => Math.sign(+nums[i] || 1) * (Math.abs(+nums[i]) + +nums[i + 1] / 60));
  else if (nums.length === 6) v = [0, 3].map(i => Math.sign(+nums[i] || 1) * (Math.abs(+nums[i]) + +nums[i + 1] / 60 + +nums[i + 2] / 3600));
  else return null;
  if (hem.length === 2) { v = v.map((x, i) => 'SW'.includes(hem[i]) ? -Math.abs(x) : Math.abs(x)); if ('EW'.includes(hem[0])) v.reverse(); }
  let [lat, lon] = v; if (Math.abs(lat) > 90) [lat, lon] = [lon, lat]; if (hem.length !== 2 && lat > 0 && lon > 100) lat = -lat;
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lon, lat] : null;
}

/* ---------- storage (IndexedDB) ---------- */
let dbp;
const db = () => dbp ||= new Promise((ok, no) => { const r = indexedDB.open('wa-fish-chart', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
export const store = {
  get: async k => { const d = await db(); return new Promise((ok, no) => { const r = d.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }); },
  set: async (k, v) => { const d = await db(); return new Promise((ok, no) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = ok; t.onerror = () => no(t.error); }); }
};

/* ---------- tides ---------- */
export class Tides {
  constructor(j) { this.j = j; }
  nearest(p) { return this.j.stations.map(s => ({ s, d: dist(p, [s.lon, s.lat]) })).sort((a, b) => a.d - b.d); }
  /* metres above chart datum (lowest astronomical tide); times are true UTC instants */
  height(s, t) {
    const y = new Date(t).getUTCFullYear(), Y = this.j.years[y]; if (!Y) return null;
    const h = (t - Date.UTC(y, 0, 1)) / 36e5;
    if (s._y !== y) { s._y = y; s._c = this.j.names.map((n, i) => s.c[n] ? [Y.f[i] * s.c[n][0], this.j.speed[i], Y.v[i] - s.c[n][1]] : 0).filter(Boolean); }
    let v = s.z0; for (const [a, w, p] of s._c) v += a * Math.cos((w * h + p) * D); return v;
  }
  events(s, t0, t1) {
    const o = [], q = 6e5; let a = this.height(s, t0 - q), b = this.height(s, t0);
    for (let t = t0; t < t1; t += q) {
      const c = this.height(s, t + q); if (c === null) break;
      if ((b > a && b >= c) || (b < a && b <= c)) { const k = (a - c) / (2 * (a - 2 * b + c)) || 0; o.push({ t: t + k * q, h: this.height(s, t + k * q), hi: b > a }); }
      a = b; b = c;
    }
    return o;
  }
}

/* ---------- sun and moon ---------- */
const J = t => t / 864e5 + 2440587.5 - 2451545;
const ecl = (l, b) => { const e = 23.4397 * D; return { ra: Math.atan2(Math.sin(l) * Math.cos(e) - Math.tan(b) * Math.sin(e), Math.cos(l)), de: Math.asin(Math.sin(b) * Math.cos(e) + Math.cos(b) * Math.sin(e) * Math.sin(l)) }; };
const sunL = d => { const M = (357.5291 + .98560028 * d) * D; return M + (1.9148 * Math.sin(M) + .02 * Math.sin(2 * M) + .0003 * Math.sin(3 * M) + 102.9372 + 180) * D; };
const moonC = d => { const L = (218.316 + 13.176396 * d) * D, M = (134.963 + 13.064993 * d) * D, F = (93.272 + 13.22935 * d) * D; return ecl(L + 6.289 * D * Math.sin(M), 5.128 * D * Math.sin(F)); };
const alt = (c, d, [lon, lat]) => { const H = (280.16 + 360.9856235 * d + lon) * D - c.ra; return Math.asin(Math.sin(lat * D) * Math.sin(c.de) + Math.cos(lat * D) * Math.cos(c.de) * Math.cos(H)) / D; };
export function sky(p, day) {
  const sun = t => alt(ecl(sunL(J(t)), 0), J(t), p), moon = t => alt(moonC(J(t)), J(t), p);
  const scan = (f, h0) => { const o = {}; let a = f(day) - h0; for (let t = day + 3e5; t <= day + 864e5; t += 3e5) { const b = f(t) - h0; if (a < 0 && b >= 0 && !o.rise) o.rise = t - 3e5 * b / (b - a); if (a >= 0 && b < 0 && !o.set) o.set = t - 3e5 * b / (b - a); a = b; } return o; };
  const peaks = []; let a = moon(day - 6e5), b = moon(day);
  for (let t = day; t < day + 864e5; t += 6e5) { const c = moon(t + 6e5); if (b > a && b >= c) peaks.push({ t, up: 1 }); if (b < a && b <= c) peaks.push({ t, up: 0 }); a = b; b = c; }
  const d = J(day + 432e5), l = sunL(d), m = moonC(d), s = ecl(l, 0);
  const phi = Math.acos(Math.sin(s.de) * Math.sin(m.de) + Math.cos(s.de) * Math.cos(m.de) * Math.cos(s.ra - m.ra));
  const wax = Math.sin(m.ra - s.ra) > 0, ill = (1 - Math.cos(phi)) / 2, age = (wax ? phi : 2 * Math.PI - phi) / (2 * Math.PI);
  const name = ['New moon', 'Waxing crescent', 'First quarter', 'Waxing gibbous', 'Full moon', 'Waning gibbous', 'Last quarter', 'Waning crescent'][Math.round(age * 8) % 8];
  return { sun: scan(sun, -.833), moon: scan(moon, .125), peaks, ill, age, name };
}

/* ---------- GPX ---------- */
export function toGPX({ marks, routes, trails }) {
  const e = esc, iso = t => new Date(t).toISOString();
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="WA Fish Chart" xmlns="http://www.topografix.com/GPX/1/1">\n` +
    marks.map(m => `<wpt lat="${m.p[1].toFixed(7)}" lon="${m.p[0].toFixed(7)}"><time>${iso(m.t)}</time><name>${e(m.n)}</name>${m.note ? `<desc>${e(m.note)}</desc>` : ''}<sym>${e(m.i)}</sym></wpt>`).join('\n') + '\n' +
    routes.map(r => `<rte><name>${e(r.n)}</name>${r.p.map((p, i) => `<rtept lat="${p[1].toFixed(7)}" lon="${p[0].toFixed(7)}"><name>${e(r.n)} ${i + 1}</name></rtept>`).join('')}</rte>`).join('\n') + '\n' +
    trails.map(r => `<trk><name>${e(r.n)}</name>${(r.s || [r.p]).map(s => `<trkseg>${s.map(p => `<trkpt lat="${p[1].toFixed(7)}" lon="${p[0].toFixed(7)}">${p[2] ? `<time>${iso(p[2])}</time>` : ''}</trkpt>`).join('')}</trkseg>`).join('')}</trk>`).join('\n') + '\n</gpx>\n';
}
export function fromGPX(text) {
  const x = new DOMParser().parseFromString(text, 'text/xml'); if (x.querySelector('parsererror')) throw Error('That file is not valid GPX.');
  const all = (n, t) => [...n.getElementsByTagNameNS('*', t)], tx = (n, t) => { const e = [...n.children].find(c => c.localName === t); return e ? e.textContent.trim() : ''; };
  const p = n => [+n.getAttribute('lon'), +n.getAttribute('lat')], ok = q => isFinite(q[0]) && isFinite(q[1]) && Math.abs(q[1]) <= 90;
  return {
    marks: all(x, 'wpt').map(n => ({ p: p(n), n: tx(n, 'name') || 'Waypoint', note: tx(n, 'desc') || tx(n, 'cmt'), sym: tx(n, 'sym'), t: Date.parse(tx(n, 'time')) || Date.now() })).filter(m => ok(m.p)),
    routes: all(x, 'rte').map(n => ({ n: tx(n, 'name') || 'Route', p: all(n, 'rtept').map(p).filter(ok) })).filter(r => r.p.length > 1),
    trails: all(x, 'trk').map(n => ({ n: tx(n, 'name') || 'Trail', s: all(n, 'trkseg').map(g => all(g, 'trkpt').map(q => [...p(q), Date.parse(tx(q, 'time')) || 0]).filter(ok)).filter(g => g.length > 1) })).filter(r => r.s.length)
  };
}
