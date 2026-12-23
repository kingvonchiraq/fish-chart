import * as ml from '../vendor/maplibre-gl.mjs';
import { dist, bearing, dest, xte, circle, id, esc, fmt, parsePos, store, Tides, sky, toGPX, fromGPX } from './core.js';
ml.setWorkerUrl(new URL('../vendor/maplibre-gl-worker.mjs', import.meta.url).href);
const { PMTiles, FileSource } = window.pmtiles;
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const FC = f => ({ type: 'FeatureCollection', features: f }), PT = (c, p = {}) => ({ type: 'Feature', properties: p, geometry: { type: 'Point', coordinates: c } }), LN = (c, p = {}) => ({ type: 'Feature', properties: p, geometry: { type: 'LineString', coordinates: c } });

/* ---------- state ---------- */
const DEF = {
  base: 'depth', clean: true, pal: 'relief', shade: 1, min: 0, max: 60, log: true, tideOn: false, safety: 0, hlOn: false, hl0: 15, hl1: 25, contours: true, dens: 0,
  lyr: { sanctuary: true, restricted: true, habitat: true, park: true, commonwealth: true, demersal: false, navaids: true, ramps: true, moorings: true, fads: true, reefsA: true, marks: true, trails: true, places: true, rings: false },
  du: 'nm', su: 'kn', orient: 'n', auto: true, gpsAuto: false, back: true, nightMode: 'auto', night: false, wake: true, draft: 0, arr: 50, arrOn: true, shOn: false, shD: 3, xteOn: false, xteD: 100, station: '', ringD: 926, view: [115.62, -31.99, 11.3, 0]
};
let S = structuredClone(DEF), marks = [], routes = [], trails = [];
const save = () => { clearTimeout(save.t); save.t = setTimeout(() => store.set('set', S), 300); };
const saveD = k => store.set(k, { marks, routes, trails }[k]).catch(() => toast('Could not save. Device storage may be full.'));
let fix = null, follow = false, nav = null, cur = null, rec = null, sim = null, watch = null, anchor = null, mode = null, tides, stn, datum;
let fads, reefs;
async function getJ(u) { for (let n = 0; ; n++) try { const r = await fetch(u); if (!r.ok) throw Error(u + ' ' + r.status); return await r.json(); } catch (e) { if (n === 4) throw e; await new Promise(k => setTimeout(k, 300 * 2 ** n)); } }
/* DPIRD's public FAD layer: refreshed when online, last copy kept for offshore */
const FADS = 'https://services.arcgis.com/NxaIos6bsLPQJAmb/arcgis/rest/services/Fish_Aggregation_Devices__(FADs)_Public_view_layer/FeatureServer/0/query?where=1%3D1&outFields=*&returnGeometry=false&f=json';
const REEFS = 'https://services.arcgis.com/NxaIos6bsLPQJAmb/arcgis/rest/services/Artificial_Reefs/FeatureServer/0/query?where=1%3D1&outFields=Name,Depth,ModuleType&outSR=4326&f=geojson';
async function reefLive() {
  try {
    const j = await (await fetch(REEFS, { cache: 'no-store', referrerPolicy: 'no-referrer' })).json(); if (!(j.features?.length > 3)) return;
    reefs = FC(j.features.map(f => PT(f.geometry.coordinates, { n: f.properties.Name, d: f.properties.Depth, m: f.properties.ModuleType }))); setS('reefsA', reefs); await store.set('reefs', reefs);
  } catch { /* offline: keep the saved copy */ }
}
async function fadLive() {
  reefLive();
  try {
    const j = await (await fetch(FADS, { cache: 'no-store', referrerPolicy: 'no-referrer' })).json(), f = j.features.map(x => x.attributes).filter(a => a.Status && a.FAD_ID && Math.abs(a.Latitude) <= 90 && Math.abs(a.Longitude) <= 180 && a.Latitude && a.Longitude);
    if (f.length < 10) return; /* a broken reply must not wipe the good copy */
    fads = { ...FC(f.map(a => PT([a.Longitude, a.Latitude], { n: String(a.FAD_ID).trim(), l: (a.Location || '').trim(), d: a.Depth, s: a.Status, w: a.Deployment || '', b: a.WaveBuoy === 'Yes' ? 1 : 0, up: a.Status === 'In Position' ? 1 : 0 }))), t: Date.now() };
    setS('fads', fads); await store.set('fads', fads);
  } catch { /* offline: keep the saved copy */ }
}
let moving, page = '', panelStack = [];

/* ---------- depth engine ---------- */
const NW = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
const pool = [...Array(NW)].map(() => { const w = new Worker('js/depth-worker.js'); w.cb = new Map(); w.onmessage = ({ data: d }) => { const c = w.cb.get(d.id); w.cb.delete(d.id); c && (d.err ? c[1](Error(d.err)) : c[0](d.r)); }; w.onerror = e => { console.error('depth worker', e.message); window.again?.(); }; return w; });
let jid = 0;
function ask(job, a, k = 0, signal) {
  const w = pool[k % NW], n = ++jid;
  return new Promise((ok, no) => {
    w.cb.set(n, [ok, no]); w.postMessage({ id: n, job, a });
    signal?.addEventListener('abort', () => { if (w.cb.delete(n)) { w.postMessage({ cancel: n }); no(new DOMException('aborted', 'AbortError')); } });
  });
}
const optsAt = new Map(); let ver = 0;
const tideNow = () => stn && tides ? tides.height(stn, Date.now()) ?? 0 : 0;
function depthOpts() {
  optsAt.set(++ver, { pal: S.base === 'depth' ? S.night ? 'night' : S.pal : S.night ? 'plainN' : 'plain', shade: S.base === 'depth' ? S.shade : 0, min: S.min, max: S.max, log: S.log ? Math.max(2, S.max / 12) : 0, tide: S.tideOn ? Math.round(tideNow() * 10) / 10 : 0, safety: S.safety, hlOn: S.hlOn, hl0: S.hl0, hl1: S.hl1, dens: S.dens });
  if (optsAt.size > 8) optsAt.delete(optsAt.keys().next().value);
  return ver;
}
const zxy = u => { const m = u.match(/:\/\/(\d+)\/(\d+)\/(\d+)(?:\?v=(\d+))?/); return { z: +m[1], x: +m[2], y: +m[3], o: optsAt.get(+m[4]) || [...optsAt.values()].pop() }; };
const spread = t => (t.x >> 1) * 7 + (t.y >> 1) * 3;
ml.addProtocol('depth', async (r, c) => { const t = zxy(r.url); return { data: await ask('image', t, spread(t), c.signal) }; });
ml.addProtocol('cont', async (r, c) => { const t = zxy(r.url); return { data: await ask('contours', t, spread(t), c.signal) }; });
let land;
ml.addProtocol('land', async r => { const t = zxy(r.url), d = land && await land.getZxy(t.z, t.x, t.y); return { data: d ? d.data : new ArrayBuffer(0) }; });

/* map files: copy stored on this device first, else streamed from where the app is served */
const FILES = { depth: 'depth.pmtiles', land: 'land.pmtiles' };
async function local(k) { try { const d = await navigator.storage.getDirectory(); const f = await (await d.getFileHandle(FILES[k])).getFile(); return f.size > 1e6 && await f.slice(0, 7).text() === 'PMTiles' ? f : null; } catch { return null; } }
let parts;
const mapUrl = k => new URL('map/' + (parts[k]?.piece ? k : FILES[k]), document.baseURI).href;
async function openMaps() {
  parts ||= await getJ('map/parts.json').catch(() => ({}));
  const d = await local('depth'), l = await local('land');
  land = new PMTiles(l ? new FileSource(l) : parts.land?.piece ? new PartSource(mapUrl('land'), parts.land) : mapUrl('land'));
  const h = await Promise.all(pool.map((_, i) => ask('open', d ? { file: d } : { url: mapUrl('depth'), meta: parts.depth?.piece ? parts.depth : null }, i)));
  return h[0];
}

/* ---------- map ---------- */
const dpr2 = devicePixelRatio > 1.4;
let map;
const F1 = ['Roboto Medium'], F2 = ['Roboto Regular'], TX = { 'text-color': '#fff', 'text-halo-color': 'rgba(3,16,24,.8)', 'text-halo-width': 1.5, 'text-halo-blur': .6 };
const vis = v => ({ visibility: v ? 'visible' : 'none' });
const ZC = { sanctuary: '#e0182d', restricted: '#ff8a1f', habitat: '#0f8f5b', park: '#2f6fb3', commonwealth: '#7446b8', demersal: '#b0246f' };
const ZN = { sanctuary: 'No-fishing and sanctuary zones', restricted: 'Restricted and special zones', habitat: 'Fish habitat protection areas', park: 'State marine park boundaries', commonwealth: 'Commonwealth marine parks', demersal: 'Demersal scalefish order areas' };
function style() {
  const v = depthOpts(), C = S.clean, L = C ? { ...S.lyr, habitat: false, park: false, commonwealth: false, demersal: false } : S.lyr, e = 'land', G = S.base !== 'depth';
  const zl = Object.keys(ZC).flatMap(k => [
    { id: 'z-' + k, type: 'fill', source: 'zones', filter: ['==', 'c', k], layout: vis(L[k]), paint: { 'fill-color': ZC[k], 'fill-opacity': k === 'sanctuary' ? C ? .12 : .2 : C ? 0 : k === 'park' || k === 'commonwealth' ? .03 : .1 } },
    { id: 'zo-' + k, type: 'line', source: 'zones', filter: ['==', 'c', k], layout: vis(L[k]), paint: { 'line-color': ZC[k], 'line-width': (k === 'sanctuary' ? 2.4 : 1.6) * (C ? .7 : 1), ...(k === 'park' || k === 'commonwealth' ? { 'line-dasharray': [5, 3] } : {}) } }]);
  const src = n => ({ type: 'geojson', data: FC([]) });
  const N = (d, n, g) => S.night ? n : G && g || d;
  return {
    version: 8,
    sources: {
      land: { type: 'vector', tiles: ['land://{z}/{x}/{y}'], maxzoom: 14, attribution: '&copy; OpenStreetMap' },
      depth: { type: 'raster', tiles: [`depth://{z}/{x}/{y}?v=${v}`], tileSize: dpr2 ? 256 : 512, minzoom: 5, maxzoom: 18, attribution: 'Depth: Geoscience Australia, WA Dept of Transport, AHO. Not for navigation' },
      cont: { type: 'vector', tiles: [`cont://{z}/{x}/{y}?v=${v}`], minzoom: 6, maxzoom: 16 },
      zones: { type: 'geojson', data: 'data/zones.geojson' }, navaids: { type: 'geojson', data: 'data/navaids.geojson' }, ramps: { type: 'geojson', data: 'data/ramps.geojson' }, moorings: { type: 'geojson', data: 'data/moorings.geojson' }, fads: { type: 'geojson', data: fads || 'data/fads.geojson' }, reefsA: { type: 'geojson', data: reefs || 'data/reefs.geojson' },
      trails: src(), live: src(), routes: src(), work: src(), nav: src(), marks: src(), boat: src(), cur: src()
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': N('#cfe3ee', '#0b141a', '#d3d9dc') } },
      { id: 'earth', type: 'fill', source: e, 'source-layer': 'earth', filter: ['!=', ['geometry-type'], 'Point'], paint: { 'fill-color': N('#efe2b4', '#2a251b', '#f3f1ec'), 'fill-antialias': true } },
      { id: 'green', type: 'fill', source: e, 'source-layer': 'landuse', filter: ['in', ['get', 'kind'], ['literal', ['park', 'forest', 'wood', 'nature_reserve', 'national_park', 'scrub']]], paint: { 'fill-color': N('#d9dcab', '#262a1c', '#e9ebe4') } },
      { id: 'urban', type: 'fill', source: e, 'source-layer': 'landuse', filter: ['in', ['get', 'kind'], ['literal', ['residential', 'industrial', 'commercial']]], paint: { 'fill-color': N('#e2d3a2', '#332c1f', '#e6e3dd') } },
      { id: 'beach', type: 'fill', source: e, 'source-layer': 'landuse', filter: ['==', ['get', 'kind'], 'beach'], paint: { 'fill-color': N('#fbf3d2', '#3a3323', '#f8f6f0') } },
      { id: 'water', type: 'fill', source: e, 'source-layer': 'water', filter: ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], ['!=', ['get', 'kind'], 'swimming_pool'], false], paint: { 'fill-color': N('#bfdcec', '#14232c', '#cfd6da') } },
      { id: 'depth', type: 'raster', source: 'depth', paint: { 'raster-fade-duration': 120, 'raster-resampling': 'linear' } },
      { id: 'lakes', type: 'fill', source: e, 'source-layer': 'water', filter: ['all', ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false], ['any', ['in', ['get', 'kind_detail'], ['literal', ['lake', 'basin', 'reservoir', 'pond', 'wastewater']]], ['all', ['==', ['get', 'kind'], 'water'], ['!', ['has', 'kind_detail']], ['>', ['distance', { type: 'Point', coordinates: [115.7, -33.27] }], 6000]]]], paint: { 'fill-color': N('#bfdcec', '#14232c', '#cfd6da') } },
      ...(G ? [{ id: 'coast', type: 'line', source: e, 'source-layer': 'earth', filter: ['!=', ['geometry-type'], 'Point'], paint: { 'line-color': N('#5a6a72', '#8a9aa2'), 'line-width': 1.2 } }] : []),
      { id: 'roads', type: 'line', source: e, 'source-layer': 'roads', minzoom: 8, filter: ['in', ['get', 'kind'], ['literal', ['highway', 'major_road', 'minor_road']]], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['match', ['get', 'kind'], 'highway', N('#c98a4b', '#6b4a2a', '#b9b4aa'), 'major_road', N('#d9b47c', '#54432c', '#cbc7be'), N('#fffaf0', '#40372a')], 'line-width': ['interpolate', ['linear'], ['zoom'], 8, ['match', ['get', 'kind'], 'highway', 1.4, 'major_road', .7, 0], 14, ['match', ['get', 'kind'], 'highway', 4, 'major_road', 3, 1.6]] } },
      { id: 'cont', type: 'line', source: 'cont', 'source-layer': 'c', layout: { ...vis(S.contours), 'line-join': 'round' }, paint: { 'line-color': S.night ? '#9fb3c0' : G ? '#2f5f7c' : '#0b2236', 'line-opacity': G ? ['case', ['==', ['get', 'm'], 1], .95, .7] : ['case', ['==', ['get', 'm'], 1], .72, .36], 'line-width': ['case', ['==', ['get', 'm'], 1], 1.15, .7] } },
      { id: 'contL', type: 'symbol', source: 'cont', 'source-layer': 'c', filter: ['>', ['get', 'd'], 0], layout: { ...vis(S.contours), 'symbol-placement': 'line', 'symbol-spacing': G ? 170 : 260, 'text-field': ['to-string', ['get', 'd']], 'text-font': F1, 'text-size': ['case', ['==', ['get', 'm'], 1], 12.5, 11], 'text-max-angle': 32, 'text-padding': 5 }, paint: { 'text-color': S.night ? '#dce6ec' : '#0b2236', 'text-halo-color': S.night ? '#0b1218' : 'rgba(255,255,255,.88)', 'text-halo-width': 1.6 } },
      ...zl,
      { id: 'trails', type: 'line', source: 'trails', layout: { ...vis(L.trails), 'line-join': 'round' }, paint: { 'line-color': ['get', 'c'], 'line-width': 2.6 } },
      { id: 'live', type: 'line', source: 'live', layout: { 'line-join': 'round' }, paint: { 'line-color': '#9ee7e0', 'line-width': 2.5 } },
      { id: 'routesC', type: 'line', source: 'routes', filter: ['==', ['geometry-type'], 'LineString'], layout: vis(L.marks), paint: { 'line-color': 'rgba(3,16,24,.6)', 'line-width': 5 } },
      { id: 'routes', type: 'line', source: 'routes', filter: ['==', ['geometry-type'], 'LineString'], layout: vis(L.marks), paint: { 'line-color': '#9ee7e0', 'line-width': 2 } },
      { id: 'workF', type: 'fill', source: 'work', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': ['coalesce', ['get', 'c'], '#9ee7e0'], 'fill-opacity': .12 } },
      { id: 'work', type: 'line', source: 'work', filter: ['!=', ['geometry-type'], 'Point'], paint: { 'line-color': ['coalesce', ['get', 'c'], '#ffffff'], 'line-width': 1.8 } },
      { id: 'workP', type: 'circle', source: 'work', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': 'rgba(3,16,24,.6)', 'circle-stroke-width': 2 } },
      { id: 'navC', type: 'line', source: 'nav', paint: { 'line-color': 'rgba(3,16,24,.6)', 'line-width': 5 } },
      { id: 'nav', type: 'line', source: 'nav', paint: { 'line-color': ['get', 'c'], 'line-width': 2 } },
      { id: 'navP', type: 'symbol', source: 'nav', filter: ['==', ['geometry-type'], 'Point'], layout: { 'icon-image': 'k-pin', 'icon-anchor': 'bottom', 'icon-allow-overlap': true } },
      { id: 'workT', type: 'symbol', source: 'work', filter: ['has', 't'], layout: { 'text-field': ['get', 't'], 'text-font': F1, 'text-size': 13, 'text-offset': [0, -1.2], 'text-allow-overlap': true }, paint: { ...TX } },
      { id: 'places', type: 'symbol', source: e, 'source-layer': 'places', minzoom: 6, filter: ['in', ['get', 'kind'], ['literal', ['locality', 'neighbourhood']]], layout: { ...vis(L.places), 'text-field': ['get', 'name'], 'text-font': F2, 'text-size': ['interpolate', ['linear'], ['zoom'], 7, 11, 13, 14], 'text-max-width': 8, 'symbol-sort-key': ['coalesce', ['get', 'min_zoom'], 10], 'text-padding': 6 }, paint: { ...TX } },
      { id: 'reefs', type: 'symbol', source: e, 'source-layer': 'water', minzoom: 10, filter: ['==', ['geometry-type'], 'Point'], layout: { ...vis(L.places), 'text-field': ['get', 'name'], 'text-font': F2, 'text-size': 12, 'text-max-width': 7 }, paint: { ...TX, 'text-color': '#cdeeee' } },
      { id: 'moorings', type: 'symbol', source: 'moorings', minzoom: C ? 11.5 : 9, layout: { ...vis(L.moorings), 'icon-image': 'k-mooring', 'icon-allow-overlap': true } },
      { id: 'navaids', type: 'symbol', source: 'navaids', minzoom: C ? 12 : 9.5, layout: { ...vis(L.navaids), 'icon-image': ['concat', 'a-', ['get', 'k'], '-', ['get', 'l']], 'icon-allow-overlap': ['step', ['zoom'], false, 12, true], 'icon-size': ['interpolate', ['linear'], ['zoom'], 10, .7, 15, 1.1] } },
      { id: 'ramps', type: 'symbol', source: 'ramps', minzoom: C ? 11 : 8.5, layout: { ...vis(L.ramps), 'icon-image': 'k-ramp', 'icon-allow-overlap': ['step', ['zoom'], false, 11, true], 'text-field': ['step', ['zoom'], '', 13.5, ['get', 'n']], 'text-font': F2, 'text-size': 12, 'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-optional': true, 'text-max-width': 9 }, paint: { ...TX } },
      { id: 'reefsA', type: 'symbol', source: 'reefsA', minzoom: C ? 8 : 7, layout: { ...vis(L.reefsA), 'icon-image': 'k-reef', 'icon-allow-overlap': true, 'text-field': ['step', ['zoom'], '', 10.5, ['get', 'n']], 'text-font': F2, 'text-size': 14, 'text-anchor': 'left', 'text-offset': [1.3, 0], 'text-optional': true }, paint: { ...TX } },
      { id: 'fads', type: 'symbol', source: 'fads', minzoom: 6.5, layout: { ...vis(L.fads), 'icon-image': ['case', ['==', ['get', 'up'], 1], 'k-fad', 'k-fad-out'], 'icon-allow-overlap': ['step', ['zoom'], false, 8.5, true], 'text-field': ['step', ['zoom'], '', 9.5, ['concat', 'FAD ', ['get', 'n']]], 'text-font': F2, 'text-size': 14, 'text-anchor': 'left', 'text-offset': [1.3, 0], 'text-optional': true }, paint: { ...TX } },
      { id: 'marks', type: 'symbol', source: 'marks', layout: { ...vis(L.marks), 'icon-image': ['get', 'img'], 'icon-allow-overlap': true, 'text-field': ['step', ['zoom'], '', 9.5, ['get', 'n']], 'text-font': F2, 'text-size': 15, 'text-variable-anchor-offset': ['left', [1.4, 0], 'right', [-1.4, 0]], 'text-justify': 'auto', 'text-optional': true }, paint: { ...TX } },
      { id: 'marksN', type: 'symbol', source: 'marks', filter: ['!=', ['get', 'd'], ''], layout: { ...vis(L.marks), 'text-field': ['get', 'd'], 'text-font': F1, 'text-size': 14, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': ['get', 'ink'] } },
      { id: 'cur', type: 'symbol', source: 'cur', layout: { 'icon-image': 'k-cur', 'icon-allow-overlap': true } },
      { id: 'acc', type: 'fill', source: 'boat', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': '#2286ff', 'fill-opacity': .14 } },
      { id: 'head', type: 'line', source: 'boat', filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': '#fff', 'line-width': 1.6 } },
      { id: 'boat', type: 'symbol', source: 'boat', filter: ['==', ['geometry-type'], 'Point'], layout: { 'icon-image': ['get', 'img'], 'icon-rotate': ['get', 'r'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true } }
    ]
  };
}
/* icons drawn in code, so nothing extra to download */
const ICONS = ['depth', 'fish', 'star', 'reef', 'wreck', 'pot', 'anchor', 'dive', 'hazard', 'flag', 'dot'], COLS = ['#9ee7e0', '#d9dcde', '#5fe83a', '#ffd36b', '#ff5a4f', '#0b2430'];
const inkOf = c => ['#ff5a4f', '#0b2430'].includes(c) ? '#ffffff' : '#05222b';
function draw(name, s = 2) {
  const c = Object.assign(document.createElement('canvas'), { width: 30 * s, height: 30 * s }), g = c.getContext('2d'); g.scale(s, s); g.lineJoin = g.lineCap = 'round';
  const out = (fill, w = 1.6) => { g.lineWidth = w; g.strokeStyle = '#111'; g.fillStyle = fill; g.fill(); g.stroke(); }, P = d => new Path2D(d);
  const [t, a, b] = name.split('-');
  if (t === 'm') {
    const col = '#' + b, ink = inkOf(col);
    g.beginPath(); g.arc(15, 15, 13.5, 0, 7); g.fillStyle = col; g.fill(); if (col === '#0b2430') { g.lineWidth = 1.5; g.strokeStyle = 'rgba(255,255,255,.7)'; g.stroke(); } g.fillStyle = g.strokeStyle = ink; g.lineWidth = 2;
    const sh = { fish: 'M6 15c4-6 10-6 13 0-3 6-9 6-13 0zM18 15l5-4.500v9z', reef: 'M7 21c1-6 2-9 4-9 1 0 1 4 2 4s1-9 3-9 2 8 3 8 2-3 3-3 1 5 1 9z', wreck: 'M6 16l17-2-3 7H9zM12 14l1-7 6 6z', star: 'M15 6l2.700 6 6.300.600-4.800 4.200L20.700 23 15 19.700 9.300 23l1.500-6.200L6 12.600l6.300-.600z', flag: 'M10 6h2v18h-2zM12 7l9 4-9 4z' }[a];
    if (sh) g.fill(P(sh));
    if (a === 'dot') { g.beginPath(); g.arc(15, 15, 4.500, 0, 7); g.fill(); }
    if (a === 'pot') { g.strokeRect(8.500, 11, 13, 9); g.stroke(P('M8.500 15.500h13M12.800 11v9M17.200 11v9M11 11c0-5 8-5 8 0')); }
    if (a === 'anchor') g.stroke(P('M15 9v13M11 12h8M8 17c1 7 13 7 14 0M15 9a2 2 0 1 0-.010 0'));
    if (a === 'dive') { g.fillStyle = '#e3202c'; g.fillRect(8, 9, 14, 12); g.strokeStyle = '#fff'; g.lineWidth = 3; g.stroke(P('M8 9l14 12')); }
    if (a === 'hazard') { g.fill(P('M15 6l9 16H6z')); g.fillStyle = col; g.fillRect(14, 11, 2, 6); g.fillRect(14, 18.500, 2, 2); }
  } else if (t === 'a') {
    const col = { port: '#e3202c', starboard: '#12a14b', north: '#111', south: '#ffd21f', east: '#111', west: '#ffd21f', danger: '#e3202c', special: '#ffd21f', safe: '#fff', lead: '#fff', light: '#fff', other: '#ffb52b' }[a] || '#fff';
    if (b === '1') { g.fillStyle = 'rgba(214,30,190,.85)'; g.fill(P('M16 13L27 4a6 6 0 0 1 2 6z')); }
    g.beginPath();
    if (a === 'port') g.rect(10, 9, 10, 13); else if (a === 'starboard') { g.moveTo(15, 6); g.lineTo(21.500, 22); g.lineTo(8.500, 22); g.closePath(); }
    else if (a === 'lead') { g.moveTo(15, 7); g.lineTo(22, 15); g.lineTo(15, 23); g.lineTo(8, 15); g.closePath(); }
    else if (a === 'light') { for (let i = 0; i < 10; i++) { const r = i % 2 ? 3.200 : 8, q = i * Math.PI / 5 - Math.PI / 2; g.lineTo(15 + r * Math.cos(q), 15 + r * Math.sin(q)); } g.closePath(); }
    else g.arc(15, 15, 6, 0, 7);
    out(col);
    if ('north south east west'.includes(a)) { g.fillStyle = a === 'north' || a === 'east' ? '#ffd21f' : '#111'; g.fillRect(9.500, a === 'south' || a === 'west' ? 11 : 15, 11, 4); }
  } else if (a === 'ramp') { g.beginPath(); g.arc(15, 15, 11.5, 0, 7); g.fillStyle = 'rgba(3,16,24,.8)'; g.fill(); g.lineWidth = 1.5; g.strokeStyle = 'rgba(255,255,255,.75)'; g.stroke(); g.fillStyle = '#fff'; g.translate(3, 3); g.scale(.8, .8); g.fill(P('M7 13h13l-2.500 4.500H9zM7 22l16-3v3zM13 7l5 5h-5z')); }
  else if (a === 'fad') { const on = b !== 'out', k = on ? '#05222b' : '#ffd36b'; g.beginPath(); g.arc(15, 15, 12, 0, 7); g.fillStyle = on ? '#ffd36b' : 'rgba(3,16,24,.75)'; g.fill(); g.lineWidth = 1.6; if (!on) { g.strokeStyle = '#ffd36b'; g.stroke(); } g.strokeStyle = g.fillStyle = k; g.stroke(P('M15 7v5M15 18v6M9 21c4 3 8 3 12 0')); g.beginPath(); g.arc(15, 15, 3.4, 0, 7); on ? g.fill() : g.stroke(); }
  else if (a === 'reef') { g.beginPath(); g.arc(15, 15, 11.5, 0, 7); g.fillStyle = 'rgba(3,16,24,.8)'; g.fill(); g.lineWidth = 1.5; g.strokeStyle = 'rgba(255,255,255,.75)'; g.stroke(); g.strokeStyle = '#fff'; g.stroke(P('M9 20v-6h5v6zM16 20v-6h5v6zM12.500 14V9h5v5')); }
  else if (a === 'pin') { g.fillStyle = '#9ee7e0'; g.strokeStyle = '#06141c'; g.lineWidth = 1.6; const q = P('M15 29s9-9 9-17a9 9 0 0 0-18 0c0 8 9 17 9 17z'); g.fill(q); g.stroke(q); g.fillStyle = '#06141c'; g.beginPath(); g.arc(15, 12, 3.4, 0, 7); g.fill(); }
  else if (a === 'mooring') { g.beginPath(); g.arc(15, 16, 7, 0, 7); out('#ffd21f'); g.beginPath(); g.arc(15, 7, 2.500, 0, 7); g.stroke(); }
  else if (a === 'cur') { for (const [w, k] of [[4, 'rgba(3,16,24,.75)'], [1.7, '#fff']]) { g.lineWidth = w; g.strokeStyle = k; g.stroke(P('M15 3v8M15 19v8M3 15h8M19 15h8')); } }
  else if (a === 'boat') { const p = P('M15 2c5 5 7 11 6.500 18L19 27h-8l-2.500-7C8 13 10 7 15 2z'); g.lineWidth = 3.500; g.strokeStyle = '#fff'; g.stroke(p); g.fillStyle = '#06141c'; g.fill(p); g.fillStyle = b === 'old' ? '#8a9499' : '#9ee7e0'; g.fill(P('M15 7c2.500 3 3.500 6 3.500 9h-7c0-3 1-6 3.500-9z')); }
  return c;
}
const addIcon = n => { if (map.hasImage(n)) return; const c = draw(n); map.addImage(n, c.getContext('2d').getImageData(0, 0, c.width, c.height), { pixelRatio: 2 }); };
const setS = (n, d) => map?.getSource(n)?.setData(d);
const markImg = m => `m-${m.i || 'depth'}-${(m.c || '#9ee7e0').slice(1)}`;

function redraw(now) { clearTimeout(redraw.t); redraw.t = setTimeout(() => { const v = depthOpts(); map.getSource('depth')?.setTiles([`depth://{z}/{x}/{y}?v=${v}`]); map.getSource('cont')?.setTiles([`cont://{z}/{x}/{y}?v=${v}`]); legend(); }, now ? 0 : 180); save(); }
/* coloured depths, or plain lines */
function setBase(b) { S.base = b; if (b === 'plain') S.contours = true; restyle(); sideState(); autoFit(); }
/* night colours: automatic is sunset to sunrise while GPS is on */
function dark(q) { const p = fix?.p || q || map.getCenter().toArray(), t = Date.now(), d0 = Math.floor((t + 288e5) / 864e5) * 864e5 - 288e5, k = sky(p, d0).sun; return k.rise && k.set ? t < k.rise || t > k.set : false; }
function nightCheck() { const n = S.nightMode === 'on' || S.nightMode === 'auto' && !sim && watch != null && dark(); if (n !== S.night) { S.night = n; restyle(); } }
function restyle() { map.setStyle(style(), { diff: false }); map.once('style.load', drawAll); legend(); save(); $('#map').classList.toggle('night', S.night); }
const allIcons = () => [...ICONS.flatMap(i => COLS.map(c => `m-${i}-${c.slice(1)}`)), ...['ramp', 'mooring', 'pin', 'reef', 'fad', 'fad-out', 'cur', 'boat', 'boat-old'].map(k => 'k-' + k)].forEach(addIcon);
function drawAll() { allIcons(); drawMarks(); drawTrails(); drawBoat(); drawNav(); drawWork(); drawCur(); }
const drawMarks = () => { setS('marks', FC(marks.filter(m => !m.hide).map(m => PT(m.p, { id: m.id, n: m.n, img: markImg(m), d: (m.i || 'depth') === 'depth' && m.d != null ? String(Math.round(Math.max(0, m.d))) : '', ink: inkOf(m.c || COLS[0]) })))); setS('routes', FC(routes.filter(r => !r.hide).map(r => LN(r.p, { id: r.id })))); };
const drawTrails = () => { setS('trails', FC(trails.filter(t => !t.hide).flatMap(t => t.s.map(s => LN(s.map(p => p.slice(0, 2)), { c: t.c || '#d9dcde' }))))); setS('live', FC(rec ? rec.s.filter(s => s.length > 1).map(s => LN(s.map(p => p.slice(0, 2)))) : [])); };
const drawCur = () => setS('cur', FC(cur ? [PT(cur.p)] : []));
function drawBoat() {
  if (!fix) return setS('boat', FC([])); const f = [PT(fix.p, { r: fix.cog ?? 0, img: Date.now() - fix.t > 15000 ? 'k-boat-old' : 'k-boat' })];
  if (fix.acc > 12) f.unshift({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [circle(fix.p, fix.acc, 40)] } });
  if (fix.cog != null && fix.sog > .4) f.unshift(LN([fix.p, dest(fix.p, fix.cog, Math.max(fix.sog * 600, 300))])); setS('boat', FC(f));
}
function drawNav() {
  if (!nav) return setS('nav', FC([])); const l = nav.pts.slice(nav.k), f = [];
  if (l.length > 1) f.push(LN(l, { c: 'rgba(255,255,255,.55)' })); if (nav.from) f.push(LN([nav.from, l[0]], { c: '#ffffff' })); f.push(PT(l[l.length - 1], { pin: 1 })); setS('nav', FC(f));
}
function drawWork() {
  const f = [];
  if (mode) { mode.p.forEach((p, i) => { let t = ''; if (i) t = `${fmt.dist(dist(mode.p[i - 1], p), S.du)} ${fmt.deg(bearing(mode.p[i - 1], p))}`; f.push(PT(p, t ? { t } : {})); }); if (mode.p.length > 1) f.push(LN(mode.p)); }
  if (anchor) f.push({ type: 'Feature', properties: { c: '#9ee7e0' }, geometry: { type: 'Polygon', coordinates: [circle(anchor.p, anchor.r)] } });
  if (S.lyr.rings && fix) for (let i = 1; i < 5; i++) f.push(LN(circle(fix.p, S.ringD * i), { c: 'rgba(255,255,255,.6)' }), PT(dest(fix.p, 0, S.ringD * i), { t: fmt.dist(S.ringD * i, S.du) }));
  setS('work', FC(f));
}

/* ---------- instruments ---------- */
const SRC = { 1: ['250 m national grid', 'rough guide only, can be out by many metres'], 2: ['30 m regional compilation', 'good for broad structure; nearshore depths can be out by a metre or more'], 3: ['10 m satellite estimate', 'typically out by 1 to 2 m, more in murky water'], 4: ['30 m Navy survey', 'shifted to lowest tide with a tide model'], 5: ['Multibeam survey, 2 to 5 m', 'high detail'], 6: ['WA Transport survey, 5 m', 'high detail; sand moves, so check the date'], 7: ['Navy reference survey', 'highest accuracy'] };
const spot = p => ask('spot', { lon: p[0], lat: p[1] });
let under = null;
let evC = {};
function nextTides(n) { const k = stn.n + Math.floor(Date.now() / 6e4); if (evC.k !== k) evC = { k, v: tides.events(stn, Date.now(), Date.now() + 36 * 36e5) }; return evC.v.slice(0, n); }
const short = s => s.n.split(' (')[0];
function hud() {
  if (!stn) return; const old = fix && Date.now() - fix.t > 15000, h = tideNow(), up = tides.height(stn, Date.now() + 6e5) > h, d = under && fix ? -under.e + (S.tideOn ? h : 0) : null, ev = nextTides(4);
  const day = new Date().toLocaleDateString('en-AU', { weekday: 'long', timeZone: 'Australia/Perth' }), u = (x, k) => { const [a, b] = x.split(' '); return `<div><span>${k}</span><b>${a}${b ? ' ' + b : ''}</b></div>`; };
  const cols = nav && fix ? (q => { const m = dist(fix.p, q); return u(fmt.dist(m, S.du), 'Distance') + u(fmt.deg(bearing(fix.p, q)), 'Bearing') + u(nav.from ? Math.abs(Math.round(xte(nav.from, q, fix.p))) + ' m' : '--', 'Off track') + (v => u(v > .3 ? fmt.dur(m / v) : '--', 'To go'))(fix.sog > .3 && fix.cog != null ? fix.sog * Math.cos((bearing(fix.p, q) - fix.cog) * Math.PI / 180) : 0); })(nav.pts[nav.k])
    : ev.map(e => `<div><span>${e.hi ? 'High' : 'Low'}</span><b>${fmt.time(e.t)}</b><i>${e.h.toFixed(2)} m</i></div>`).join('');
  $('#data').innerHTML = `<div class="place">${esc(short(stn))}<span>${day}</span></div><div class="read"><div class="hero">${fix ? (d == null ? '--' : d.toFixed(1)) : h.toFixed(1)}<small>m</small></div><div>${fix
    ? `<p>${d == null ? 'No chart depth here' : 'Charted depth'} \u00b7 Tide ${h.toFixed(1)} m ${up ? '\u2191' : '\u2193'}</p><p><span>${old ? '--' : fmt.speed(fix.sog || 0, S.su)} ${S.su}</span><span>${fix.cog != null && !old ? fmt.deg(fix.cog) : '--'}</span><span>${fmt.pos(fix.p)}</span></p>`
    : `<p>Tide ${up ? 'rising' : 'falling'}${ev[0] ? ` \u00b7 ${ev[0].hi ? 'High' : 'Low'} ${fmt.time(ev[0].t)}` : ''}</p><p class="hint">Tap the water for depth</p>`}</div></div><div class="cols${nav && fix ? '' : ' idle'}">${cols}</div>`;
  $('#clock').textContent = fmt.time(Date.now()).replace(/^0/, ''); $('#date').textContent = new Date().toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Australia/Perth' });
}
function pill(id, cls, t) { const e = $(id); e.className = 'pill ' + cls; e.textContent = t; }

/* ---------- GPS ---------- */
let busy = false;
let goBoat = false, lastTouch = 0;
const inWA = p => p[0] > 105 && p[0] < 133 && p[1] > -39 && p[1] < -9;
async function onFix(p) {
  const last = fix; fix = p;
  if (!p.sim && !S.gpsAuto) { S.gpsAuto = true; save(); }
  if (!last) nightCheck();
  if (p.cog == null && last) p.cog = dist(last.p, p.p) > 4 ? bearing(last.p, p.p) : last.cog;
  if (p.sog == null) p.sog = last && p.t > last.t ? dist(last.p, p.p) / ((p.t - last.t) / 1000) : 0;
  pill('#gps', p.sim ? 'wait' : p.acc > 30 ? 'wait' : 'on', p.sim ? 'Simulator' : `GPS ±${Math.round(p.acc)} m`);
  if (rec) { const s = rec.s[rec.s.length - 1], q = s[s.length - 1]; if (!q || dist(q, p.p) > 8 || p.t - q[2] > 60000) { if (p.acc < 60) { if (q && p.t - q[2] > 300000) rec.s.push([[...p.p, p.t]]); else s.push([...p.p, p.t]); drawTrails(); if (p.t - (rec.sv || 0) > 15000) { rec.sv = p.t; store.set('rec', rec); } } } }
  if (nav) { if (!nav.from) { nav.from = p.p; drawNav(); store.set('nav', nav); } step(); checkLeg(); }
  const free = !cur && !mode && !page && !$('#sbar') && $('#panel').hidden;
  if (goBoat && !follow && inWA(p.p)) { goBoat = false; if (free) { follow = true; if (map.getZoom() < 11) map.jumpTo({ center: p.p, zoom: 13 }); sideState(); } }
  if (S.back && !follow && free && p.sog > 1.5 && inWA(p.p) && Date.now() - lastTouch > 30000) { follow = true; sideState(); }
  if (follow) track();
  drawBoat(); if (S.lyr.rings || anchor) drawWork();
  if (!busy) { busy = true; try { under = await spot(p.p); } catch { under = null; } busy = false; }
  alarms(); hud(); if (page === 'steer') steer();
}
function track() {
  const up = S.orient === 'c' && fix.cog != null && fix.sog > .5;
  map.easeTo({ center: fix.p, bearing: S.orient === 'n' ? 0 : up ? fix.cog : map.getBearing(), offset: S.orient === 'c' ? [0, map.getContainer().clientHeight * .22] : [0, 0], duration: 700, easing: t => t }, { auto: 1 });
}
function gpsOn(go) {
  if (go && !sim) goBoat = true;
  if (sim) simOff();
  if (!navigator.geolocation) return toast('This device has no GPS available to the browser.');
  if (watch != null) return;
  pill('#gps', 'wait', 'GPS searching');
  watch = navigator.geolocation.watchPosition(g => { const c = g.coords; onFix({ p: [c.longitude, c.latitude], sog: c.speed, cog: c.heading == null || isNaN(c.heading) ? null : c.heading, acc: c.accuracy, t: Date.now() }); },
    e => { if (e.code === 1) { S.gpsAuto = false; save(); gpsOff(); pill('#gps', 'bad', 'GPS blocked'); toast('Location is blocked. Allow it for this app in the browser settings.'); } else pill('#gps', 'bad', 'No GPS fix'); }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  wake(); nightCheck();
}
function gpsOff() { if (watch != null) navigator.geolocation.clearWatch(watch); watch = null; pill('#gps', 'off', 'GPS off'); }
function simOn() {
  gpsOff(); let p = fix?.p || map.getCenter().toArray(), h = 300, last = Date.now();
  sim = setInterval(() => { const t = Date.now(), v = 6.2; if (nav) h = bearing(p, nav.pts[nav.k]); p = dest(p, h, v * (t - last) / 1000); last = t; onFix({ p, sog: v, cog: h, acc: 4, t, sim: 1 }); }, 1000);
}
function simOff() { clearInterval(sim); sim = null; fix = null; under = null; pill('#gps', 'off', 'GPS off'); drawBoat(); hud(); }
let lock;
async function wake() { try { if (S.wake && document.visibilityState === 'visible') lock = await navigator.wakeLock?.request('screen'); } catch { } }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (watch != null || sim)) wake(); });

/* ---------- navigation, alarms ---------- */
function goTo(pts, name) {
  clearAlarm('arr'); clearAlarm('xte'); leg = {}; nav = { pts, k: 0, name, from: fix && Date.now() - fix.t < 15000 ? fix.p : null };
  if (watch == null && !sim) gpsOn();
  drawNav(); navbar(); hud(); closeCur(); store.set('nav', nav); openPage('steer');
}
/* what the straight line ahead passes over, rechecked as the boat moves */
let leg = {};
async function checkLeg() {
  const q = nav?.pts[nav.k]; if (!q || !fix) return; const key = nav.k + ':' + q + ':' + Math.floor(Date.now() / 3e4); if (leg.key === key) return; leg.key = key;
  const a = fix.p, d = dist(a, q), N = Math.max(12, Math.min(160, Math.ceil(d / 60))); if (d < 40) return leg.t = '';
  try { const r = await ask('line', { pts: [...Array(N)].map((_, i) => dest(a, bearing(a, q), d * i / (N - 1))) }, 1); if (leg.key !== key) return; const gap = r.some(x => !x), v = r.filter(Boolean).map(x => -x.e), lo = v.length ? Math.min(...v) : null;
    leg.bad = gap || lo < 2 + S.draft; leg.t = gap ? 'The straight line crosses land or uncharted water. Go around.' : lo <= 0 ? 'The straight line crosses ground that dries at low tide. Go around.' : `Shallowest charted depth on this line: ${lo.toFixed(1)} m at lowest tide.`; } catch { leg.key = ''; }
}
function stopNav() { nav = null; clearAlarm('arr'); clearAlarm('xte'); drawNav(); navbar(); hud(); store.set('nav', null); }
function step() {
  const q = nav.pts[nav.k];
  if (dist(fix.p, q) < S.arr) {
    if (nav.k < nav.pts.length - 1) { nav.from = q; nav.k++; toast(`Next: point ${nav.k + 1} of ${nav.pts.length}`); beep(1); drawNav(); navbar(); store.set('nav', nav); }
    else if (S.arrOn && !nav.done) { nav.done = 1; alarm('arr', `Arrived: ${nav.name}`); }
  }
}
function navbar() { const e = $('#navbar'); e.hidden = !nav; if (nav) { e.innerHTML = `<div>To ${esc(nav.name)}${nav.pts.length > 1 ? ` (${nav.k + 1} of ${nav.pts.length})` : ''}</div>${nav.k < nav.pts.length - 1 ? '<button data-n="skip">Skip</button>' : ''}<button data-n="page">Directions</button><button data-n="stop">Stop</button>`; } }
$('#navbar').onclick = e => { const a = e.target.dataset.n; if (a === 'page') openPage('steer'); if (a === 'stop') stopNav(); if (a === 'skip') { nav.from = nav.pts[nav.k++]; leg = {}; drawNav(); navbar(); hud(); checkLeg(); store.set('nav', nav); } };
const live = new Map(), mute = new Map(); let ac;
function beep(n = 3) { try { ac ||= new AudioContext(); ac.resume(); for (let i = 0; i < n; i++) { const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime + i * .28; o.frequency.value = 1150; o.type = 'square'; g.gain.setValueAtTime(.18, t); g.gain.setValueAtTime(0, t + .16); o.connect(g).connect(ac.destination); o.start(t); o.stop(t + .17); } navigator.vibrate?.(300); } catch { } }
function alarm(k, t) { const n = !live.has(k); live.set(k, t); if ((mute.get(k) || 0) > Date.now()) return; if (n || Date.now() - (alarm.t || 0) > 4000) { alarm.t = Date.now(); beep(); } showAlarm(); }
function clearAlarm(k) { if (live.delete(k)) showAlarm(); }
function showAlarm() { const l = [...live].filter(([k]) => (mute.get(k) || 0) < Date.now()); $('#alarm').hidden = !l.length; if (l.length) $('#alarm').innerHTML = `<div>${l.map(x => esc(x[1])).join('<br>')}</div><button>Silence</button>`; }
$('#alarm').onclick = e => { if (e.target.tagName === 'BUTTON') { for (const k of live.keys()) mute.set(k, Date.now() + 12e4); live.delete('arr'); showAlarm(); } };
function alarms() {
  if (anchor) { const d = dist(anchor.p, fix.p); d > anchor.r ? alarm('anc', `Anchor alarm: ${Math.round(d)} m from the drop point`) : clearAlarm('anc'); }
  if (S.shOn && under) { const d = -under.e + tideNow(); d < S.shD + S.draft ? alarm('sh', `Shallow on the chart: about ${Math.max(0, d).toFixed(1)} m of water now`) : clearAlarm('sh'); } else clearAlarm('sh');
  if (S.xteOn && nav?.from) { const x = Math.abs(xte(nav.from, nav.pts[nav.k], fix.p)); x > S.xteD ? alarm('xte', `${Math.round(x)} m off track`) : clearAlarm('xte'); }
}
setInterval(() => { if (fix && Date.now() - fix.t > 15000) { if (watch != null) { pill('#gps', 'bad', 'GPS lost'); } drawBoat(); } hud(); if (page === 'steer') steer(); }, 5000);

/* ---------- cursor ---------- */
let seq = 0;
async function setCur(p, hit, name) {
  cur = { p, n: name }; drawCur(); const n = ++seq, e = $('#cursor'); let d = null; try { d = await spot(p); } catch (x) { console.error(x); } if (n !== seq) return;
  const near = tides?.nearest(p)[0], h = near ? tides.height(near.s, Date.now()) : 0, o = datumAt(p);
  const z = await zonesAt(p); if (n !== seq) return;
  e.hidden = false; $('#stage').classList.add('shift');
  const dd = d ? -d.e : null, [sn, sq] = d ? SRC[d.src] || SRC[1] : [];
const top = z.find(q => q.c === 'sanctuary') || z.find(q => q.c === 'restricted'), zl = q => `<p class="z" style="--c:${ZC[q.c]}">${esc(q.n)}. ${esc(q.o)}${q.u ? ` <a href="${esc(q.u)}" target="_blank" rel="noopener">Rules</a>` : ''}</p>`;
  e.innerHTML = `<div class="card">${hit || ''}
  <div class="r1"><span class="big${dd == null ? ' word' : ''}">${dd == null ? 'No depth here' : `${Math.abs(dd).toFixed(1)}<small> m</small>`}</span><div><p>${dd == null ? '' : dd < 0 ? 'Dries at lowest tide' : `${Math.max(0, dd + h).toFixed(1)} m with the tide now`}</p><p>${fix ? `${fmt.dist(dist(fix.p, p), S.du)} at ${fmt.deg(bearing(fix.p, p))}` : fmt.pos(p)}</p></div></div>
  ${top ? zl(top) : ''}
  <div class="more" hidden>${fix ? `<p>${fmt.pos(p)}</p>` : ''}${d ? `<p>Depth at lowest tide. ${sn}: ${sq}.${d.src <= 2 && o > 1.5 ? ` Tide reference here is uncertain by up to ${o.toFixed(1)} m.` : ''}</p>` : ''}${z.filter(q => q !== top).map(zl).join('')}<div class="acts"><button data-c="ruler">Measure</button><button data-c="route">Route</button></div></div>
  <div class="acts"><button class="pri" data-c="go">Go to</button><button class="pri" data-c="mark">Save</button><button data-c="more">${z.length - !!top > 0 ? `More, ${z.length - !!top} rule${z.length - !!top > 1 ? 's' : ''}` : 'More'}</button><button data-c="shut">Close</button></div></div>`;
  const y = map.project(p).y, lim = innerHeight - e.firstElementChild.offsetHeight - 40; if (y > lim && innerHeight > 520) map.panBy([0, y - lim + 20], { duration: 250 });
}
function closeCur() { seq++; cur = null; drawCur(); $('#cursor').hidden = true; $('#cursor').innerHTML = ''; $('#stage').classList.remove('shift'); }
$('#cursor').onclick = e => { const a = e.target.dataset.c, p = cur?.p; if (e.target.className === 'x') return mode ? endMode() : closeCur(); if (!a) return;
  if (a === 'more') { const m = $('#cursor .more'); m.hidden = !m.hidden; e.target.hidden = true; return; }
  if (a === 'shut') closeCur(); if (a === 'mark') { const n = cur.n; closeCur(); newMark(p, true, n); } if (a === 'go') goTo([p], cur.n || 'chosen spot'); if (a === 'ruler' || a === 'route') { startMode(a, p); }
  if (a === 'undo') { mode.p.pop(); showMode(); } if (a === 'end') endMode(); if (a === 'saver') saveRoute(); if (a === 'edit') { closeCur(); openPanel('mark', e.target.dataset.id); } if (a === 'gom') { const m = marks.find(q => q.id === e.target.dataset.id); goTo([m.p], m.n); } };
const datumAt = p => { if (!datum) return 0; const i = Math.round((p[0] - datum.w) / datum.r), j = Math.round((datum.n - p[1]) / datum.r); return datum.v[j * datum.nx + i] ?? 0; };
let zdata;
const inside = (p, r) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < (r[j][0] - r[i][0]) * (p[1] - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; return c; };
async function zonesAt(p) {
  zdata ||= fetch('data/zones.geojson').then(r => r.json()).then(j => j.features);
  try { const o = new Map(); for (const f of await zdata) { const g = f.geometry, P = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []; if (P.some(q => inside(p, q[0]) && !q.slice(1).some(h => inside(p, h)))) o.set(f.properties.n, f.properties); }
    const rank = Object.keys(ZC); return [...o.values()].sort((a, b) => rank.indexOf(a.c) - rank.indexOf(b.c)).slice(0, 4); } catch { zdata = null; return []; }
}
/* measuring and route drawing share one tool */
function startMode(k, p) { closeCur(); mode = { k, p: p ? [p] : [] }; showMode(); }
async function showMode() {
  if (mode.k === 'course') { drawWork(); $('#cursor').hidden = false; $('#stage').classList.add('shift'); $('#cursor').innerHTML = '<div class="place">Set a course</div><p>Tap the chart to drop a pin where you want to go. Tapping a mark or FAD uses its exact position.</p><div class="acts"><button data-c="end">Cancel</button></div>'; return; }
  drawWork(); const p = mode.p, e = $('#cursor'); let t = 0; for (let i = 1; i < p.length; i++) t += dist(p[i - 1], p[i]);
  e.hidden = false; $('#stage').classList.add('shift'); let ex = ''; const n = ++seq;
  e.innerHTML = `<button class="x" aria-label="Close">&times;</button><div class="r1"><span class="big">${fmt.dist(t, S.du)}</span>${p.length === 2 ? `<p>${fmt.deg(bearing(p[0], p[1]))}</p>` : ''}</div><p>${p.length ? 'Tap the chart to add points.' : 'Tap the chart to start.'}</p><div id="prof">${p.length > 1 ? '<p>Reading the seabed...</p>' : ''}</div>
  <div class="acts">${mode.k === 'route' && p.length > 1 ? '<button class="pri" data-c="saver">Save route</button>' : ''}<button data-c="undo">Undo point</button><button data-c="end">Close</button></div>`;
  if (p.length < 2) return;
  const q = [], N = 90; for (let i = 0; i < N; i++) { let s = t * i / (N - 1), k = 1; while (k < p.length - 1 && s > dist(p[k - 1], p[k])) { s -= dist(p[k - 1], p[k]); k++; } q.push(dest(p[k - 1], bearing(p[k - 1], p[k]), s)); }
  const r = await ask('line', { pts: q }, 1); if (n !== seq) return;
  const v = r.map(x => x ? Math.max(0, -x.e) : null), mx = Math.max(2, ...v.filter(x => x != null)); let a = '';
  v.forEach((x, i) => { a += `${i ? 'L' : 'M'}${(i * 600 / (N - 1)).toFixed(1)} ${(10 + (x ?? 0) / mx * 60).toFixed(1)}`; });
  if (!v.some(x => x != null)) return $('#prof').innerHTML = '<p>No depth data along this line.</p>'; const lo = Math.min(...v.filter(x => x != null));
  $('#prof').innerHTML = `<svg viewBox="0 0 600 78" preserveAspectRatio="none" ><path d="${a}L600 0L0 0z" fill="#9ee7e0" opacity=".16"/><path d="${a}" fill="none" stroke="#9ee7e0" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg><p>Seabed along the line: shallowest <b>${lo.toFixed(1)} m</b>, deepest <b>${mx.toFixed(1)} m</b></p>`;
}
function endMode() { mode = null; drawWork(); closeCur(); }
function saveRoute() { const r = { id: id(), n: `Route ${routes.length + 1}`, p: mode.p }; routes.push(r); saveD('routes'); endMode(); drawMarks(); openPanel('route', r.id); }
function newMark(p, edit, name) { const m = { id: id(), p, n: name || `Mark ${String(marks.length + 1).padStart(3, '0')}`, i: newMark.i || 'depth', c: newMark.c || '#9ee7e0', t: Date.now(), note: '' }; spot(p).then(d => { if (d) { m.d = +(-d.e).toFixed(1); saveD('marks'); drawMarks(); if (cp()?.k === 'mark' && !$('#pb').contains(document.activeElement)) refresh(); } }).catch(() => { }); marks.push(m); saveD('marks'); drawMarks(); if (edit) openPanel('mark', m.id); return m; }

/* ---------- panels ---------- */
const tg = (l, k, o, s) => `<label class="row"><div>${l}${s ? `<small>${s}</small>` : ''}</div><input type="checkbox" data-k="${k}" ${o ? 'checked' : ''}></label>`;
const ic = n => `<svg class="mi" aria-hidden="true"><use href="#m-${n}"/></svg>`;
const go = (l, a, v = '', s = '') => `<button class="row" data-go="${a}"><div class="t">${l}${s ? `<small>${s}</small>` : ''}</div><span class="v">${v}</span></button>`;
const num = (l, k, v, u, st = 1) => `<label class="row"><div>${l}<small>${u}</small></div><input type="number" inputmode="decimal" step="${st}" min="0" data-k="${k}" value="${v}"></label>`;
const sel = (l, k, v, o) => `<label class="row"><div>${l}</div><select data-k="${k}">${o.map(([a, b]) => `<option value="${a}" ${String(a) === String(v) ? 'selected' : ''}>${b}</option>`).join('')}</select></label>`;
const from = p => fix ? `${fmt.dist(dist(fix.p, p), S.du)} ${fmt.deg(bearing(fix.p, p))}` : '';
const len = s => { let t = 0; for (let i = 1; i < s.length; i++) t += dist(s[i - 1], s[i]); return t; };
let find = '';
const PAN = {
  menu: ['Menu', () => go(ic('steer') + 'Course', '!steer') + go(ic('marks') + 'Marks', 'marks', marks.length) + go(ic('tide') + 'Tides and moon', '!tide') + go(ic('routes') + 'Routes', 'routes', routes.length) + go(ic('trails') + 'Trails', 'trails', trails.length) + go(ic('layers') + 'Map view', 'view') + go(ic('ruler') + 'Tools and alarms', 'tools', anchor ? 'Anchor on' : '') + go(ic('set') + 'Settings', 'settings')],
  tools: ['Tools and alarms', () => go(ic('anchor') + 'Anchor watch', 'anchor', anchor ? 'On' : '') + go(ic('alarm') + 'Alarms', 'alarms') + go(ic('ruler') + 'Measure distance and seabed', '!ruler') + go(ic('draw') + 'Draw a route', '!route') + go(ic('pos') + 'Go to a position', 'pos')],
  depth: ['Depth colours and relief', () => sel('Colours', 'pal', S.pal, [['relief', 'Relief (best for structure)'], ['chart', 'Classic chart'], ['ocean', 'Ocean blues'], ['grey', 'Grey']]) +
    `<div class="f"><label>Shadow strength</label><input type="range" min="0" max="3" step=".1" data-k="shade" value="${S.shade}" aria-label="Shadow strength"></div><div class="sec">Colour range</div><p class="note">Squeeze the range around the depth you fish to make small lumps stand out.</p>` + num('Shallowest', 'min', S.min, 'metres') + num('Deepest', 'max', S.max, 'metres') +
scaleBtns() + tg('More colour in the shallows', 'log', S.log) +
    '<div class="sec">Highlight</div>' + tg('Highlight a depth band', 'hlOn', S.hlOn, 'Paints one band pink') + num('From', 'hl0', S.hl0, 'metres') + num('To', 'hl1', S.hl1, 'metres') + num('Shallow water warning', 'safety', S.safety, 'metres, red stripes, 0 is off', .5) +
    '<div class="sec">Tide</div>' + tg('Add the tide to depths', 'tideOn', S.tideOn, 'Off shows depth at lowest tide, like a paper chart')],
  cont: ['Contours', () => tg('Show contours', 'contours', S.contours) + sel('Spacing', 'dens', S.dens, [[-1, 'Fewer'], [0, 'Normal'], [1, 'More'], [2, 'Most']]) + '<p class="note">Lines get closer as you zoom in, down to 0.5 m.</p>'],
  view: ['Map view', () => `<div class="views">${[['depth', 'Coloured depth', GR[S.pal]], ['plain', 'Plain lines', '']].map(([k, l, g]) => `<button data-base="${k}" class="${S.base === k ? 'on' : ''}"><i style="${g ? `background:linear-gradient(120deg,${g})` : ''}">${g ? '' : '<svg viewBox="0 0 120 58" preserveAspectRatio="xMidYMid slice"><path d="M-5 14c30-20 50 16 80 4s35-14 55-6M-5 32c30-20 52 18 82 5s33-14 53-5M-5 50c30-20 54 18 84 6s31-14 51-5"/></svg>'}</i>${l}</button>`).join('')}</div>` +
    tg('Simple map', 'clean', S.clean, 'Hides park outlines, and buoys and ramps until you zoom in') + tg('Contours', 'contours', S.contours) + sel('Night colours', 'nightMode', S.nightMode, [['auto', 'Automatic'], ['on', 'On'], ['off', 'Off']]) + tg('Turn the map with the boat', 'cup', S.orient === 'c', 'Works while Follow is on') +
    (S.base === 'depth' ? '<div class="sec">Colour scale</div>' + scaleBtns() : '') + go('Contour spacing', 'cont') + go('Depth colours and relief', 'depth') + go('Map layers', 'layers') + `<p class="note">Simple map still outlines no-take and restricted areas. Tap the water for every rule at that spot.</p>`],
  layers: ['Map layers', () => '<div class="sec">Fishing rules</div>' + Object.entries(ZN).map(([k, l]) => tg(l, 'lyr.' + k, S.lyr[k])).join('') + '<p class="note">Zones are a guide from government data and can be out of date. Check the current rules with DPIRD before fishing.</p><div class="sec">On the water</div>' + [['fads', 'Fish aggregating devices (FADs)'], ['reefsA', 'Artificial reefs'], ['navaids', 'Navigation aids'], ['ramps', 'Boat ramps'], ['moorings', 'Abrolhos public moorings'], ['places', 'Place names'], ['marks', 'Marks and routes'], ['trails', 'Trails'], ['rings', 'Range rings around the boat']].map(([k, l]) => tg(l, 'lyr.' + k, S.lyr[k])).join('') + sel('Range ring spacing', 'ringD', S.ringD, [[185.2, '0.1 nm'], [463, '0.25 nm'], [926, '0.5 nm'], [1852, '1 nm'], [9260, '5 nm']])],
  marks: ['Marks', () => { const l = marks.filter(m => (m.n + ' ' + m.note).toLowerCase().includes(find.toLowerCase())).sort((a, b) => fix ? dist(fix.p, a.p) - dist(fix.p, b.p) : b.t - a.t); return `<div class="f"><input id="find" placeholder="Search marks" value="${esc(find)}" aria-label="Search marks"></div>` + (l.map(m => `<button class="row" data-go="mark:${m.id}"><img alt="" width="32" height="32" src="${icon(markImg(m))}"><div class="t">${esc(m.n)}<small>${m.d != null ? m.d + ' m deep' : ''} ${esc(m.note || '')}</small></div><span class="v">${from(m.p)}</span></button>`).join('') || `<p class="note">${marks.length ? 'No marks match.' : 'No marks yet. Tap the chart and choose Save mark, or import a GPX file from your sounder.'}</p>`) + `<div class="pad"><button data-go="!import">Import GPX</button><button data-go="!export">Export GPX</button></div>`; }],
  mark: ['Mark', i => { const m = marks.find(q => q.id === i); if (!m) return ''; return `<div class="f"><label>Name</label><input data-m="n" value="${esc(m.n)}" maxlength="60"></div><div class="f"><label>Icon</label><div class="ico">${ICONS.map(k => `<button data-mi="${k}" aria-label="${k}" class="${k === m.i ? 'on' : ''}"><img alt="" width="34" height="34" src="${icon(`m-${k}-${m.c.slice(1)}`)}"></button>`).join('')}</div></div><div class="f"><label>Colour</label><div class="ico" >${COLS.map(k => `<button data-mc="${k}" aria-label="Colour ${k}" class="${k === m.c ? 'on' : ''}" style="opacity:1"><span class="sw" style="background:${k}"></span></button>`).join('')}</div></div><div class="f"><label>Notes</label><textarea data-m="note" rows="3" maxlength="1000">${esc(m.note)}</textarea></div><div class="f"><label>Position</label><input data-m="p" value="${fmt.pos(m.p)}"></div><p class="note">${m.d != null ? `Chart depth ${m.d} m. ` : ''}Saved ${new Date(m.t).toLocaleString('en-AU')}. ${from(m.p)}</p>` + tg('Show on chart', 'mk.hide', !m.hide) + `<div class="pad"><button class="pri" data-go="!goto">Go to</button><button data-go="!show">Show on chart</button><button class="del" data-go="!del">Delete</button></div>`; }],
  routes: ['Routes', () => (routes.map(r => go(esc(r.n), 'route:' + r.id, fmt.dist(len(r.p), S.du), r.p.length + ' points')).join('') || '<p class="note">No routes yet. Choose Draw a route, then tap points on the chart.</p>') + '<div class="pad"><button data-go="!route">Draw a route</button></div>'],
  route: ['Route', i => { const r = routes.find(q => q.id === i); return r ? `<div class="f"><label>Name</label><input data-r="n" value="${esc(r.n)}" maxlength="60"></div><p class="note">${r.p.length} points, ${fmt.dist(len(r.p), S.du)}</p>` + tg('Show on chart', 'rt.hide', !r.hide) + '<div class="pad"><button class="pri" data-go="!run">Start route</button><button data-go="!runr">Start in reverse</button><button data-go="!show">Show on chart</button><button class="del" data-go="!del">Delete</button></div>' : ''; }],
  trails: ['Trails', () => `<div class="pad"><button class="${rec ? 'del' : 'pri'}" data-go="!rec">${rec ? 'Stop and save trail' : 'Record a trail'}</button></div>` + (trails.map(t => go(esc(t.n), 'trail:' + t.id, fmt.dist(t.s.reduce((a, s) => a + len(s), 0), S.du))).join('') || '<p class="note">No saved trails.</p>')],
  trail: ['Trail', i => { const r = trails.find(q => q.id === i); return r ? `<div class="f"><label>Name</label><input data-r="n" value="${esc(r.n)}" maxlength="60"></div><p class="note">${fmt.dist(r.s.reduce((a, s) => a + len(s), 0), S.du)}${r.s[0][0][2] ? `, ${new Date(r.s[0][0][2]).toLocaleString('en-AU')}` : ''}</p>` + tg('Show on chart', 'rt.hide', !r.hide) + '<div class="pad"><button data-go="!show">Show on chart</button><button data-go="!back">Backtrack</button><button class="del" data-go="!del">Delete</button></div>' : ''; }],
  pos: ['Go to a position', () => `<div class="f"><label>Latitude and longitude</label><input id="ps" placeholder="32 03.123S 115 40.500E"></div><p class="note">Decimal degrees work too: -32.0521, 115.6750</p><div class="pad"><button class="pri" data-go="!pshow">Show</button><button data-go="!pmark">Save as mark</button></div>`],
  anchor: ['Anchor watch', () => `<p class="note">Sounds an alarm if the boat leaves the circle. Keep this app open with the screen on.</p><div class="f"><label>Circle radius, metres</label><input id="ar" type="number" min="10" value="${anchor?.r || 40}"></div><div class="pad"><button class="${anchor ? 'del' : 'pri'}" data-go="!anc">${anchor ? 'Turn off' : 'Set here'}</button></div>`],
  alarms: ['Alarms', () => tg('Arrival', 'arrOn', S.arrOn) + num('Arrival distance', 'arr', S.arr, 'metres', 10) + tg('Shallow water', 'shOn', S.shOn, 'Uses the chart and tide estimate, not a sounder') + num('Shallow limit', 'shD', S.shD, 'metres under the boat', .5) + num('Boat draft', 'draft', S.draft, 'metres', .1) + tg('Off track', 'xteOn', S.xteOn) + num('Off track limit', 'xteD', S.xteD, 'metres', 10)],
  settings: ['Settings', () => '<div class="sec">Colour scale</div>' + scaleBtns() + `<p class="note">Now ${scaleNow()}. Auto matches the colours to the depths on screen as you move.</p><div class="sec">Automatic</div>` +
    tg('Start GPS when the app opens', 'gpsAuto', S.gpsAuto) + tg('Return to my boat', 'back', S.back, 'When moving, 30 seconds after you last touch the map') + sel('Night colours', 'nightMode', S.nightMode, [['auto', 'Automatic'], ['on', 'On'], ['off', 'Off']]) + (S.nightMode === 'auto' ? '<p class="note">Automatic is from sunset to sunrise while GPS is on.</p>' : '') + tg('Keep the screen on', 'wake', S.wake, 'While GPS is on') +
    '<div class="sec">Units</div>' + sel('Distance', 'du', S.du, [['nm', 'Nautical miles'], ['km', 'Kilometres']]) + sel('Speed', 'su', S.su, [['kn', 'Knots'], ['km/h', 'km/h']]) +
    '<div class="sec">Your data</div>' + go('Offline maps', '!files') + go('Back up everything', '!backup') + go('Restore a backup', '!restore') + '<div class="sec">More</div>' + go('Advanced', 'adv') + go('About the data', 'about')],
  adv: ['Advanced', () => sel('Tide station', 'station', S.station, [['', 'Nearest'], ...tides.j.stations.map(s => [s.n, s.n]).sort()]) + go('Depth colours and relief', 'depth') + go('Contours', 'cont') + go('Map layers', 'layers') + go('Simulator', '!sim', sim ? 'On' : 'Off', 'Try the app without GPS')],
  about: ['About the data', () => `<p class="note"><b>Not for navigation.</b> This chart does not show every hazard. Carry official charts and use your sounder.</p><p class="note">Depths are metres below lowest astronomical tide (chart datum). National and 30 m grids mix tide references close to shore, so depths there can be out by more, especially north of Exmouth.</p><p class="note">Sources, all CC BY unless stated: Geoscience Australia AusBathyTopo 2026 (250 m, Perth 30 m) and AusSeabed surveys, including material from the Australian Hydrographic Office; AIMS and Geoscience Australia North West Shelf model; WA Department of Transport 5 m surveys, tide gauges and navigation aids; DPIRD and DBCA zones, ramps, moorings, FADs and artificial reefs; Australian Marine Parks. DBCA marine park zones are CC BY-NC. Offshore tides: EOT20, Hart-Davis et al. 2021. Land: © OpenStreetMap contributors, ODbL. Map engine: MapLibre and PMTiles.</p><p class="note">Merged, shifted between tide references and resampled for this app. The source agencies do not endorse it.</p>`]
};
const icons = {}, icon = n => icons[n] ||= draw(n).toDataURL();
function openPanel(k, a, back) { if (!back && panelStack[panelStack.length - 1]?.k !== k) panelStack.push({ k, a }); else panelStack[panelStack.length - 1] = { k, a }; closePage(); $('#panel').hidden = false; const [t, f] = PAN[k]; $('#pt').textContent = t; $('#pb').innerHTML = f(a); $('#pb').scrollTop = 0; $('#pback').style.visibility = panelStack.length > 1 ? 'visible' : 'hidden'; }
const refresh = () => { const p = panelStack[panelStack.length - 1]; if (p && !$('#panel').hidden) { const y = $('#pb').scrollTop; $('#pb').innerHTML = PAN[p.k][1](p.a); $('#pb').scrollTop = y; } };
const closePanel = () => { $('#panel').hidden = true; panelStack = []; };
$('#pclose').onclick = closePanel; $('#pback').onclick = () => { panelStack.pop(); const p = panelStack.pop(); p ? openPanel(p.k, p.a) : closePanel(); };
const cp = () => panelStack[panelStack.length - 1];
$('#pb').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return; if (b.dataset.base) { closePanel(); return setBase(b.dataset.base); } const g = b.dataset.go, a = cp()?.a;
  if (b.dataset.scale) return;
  if (b.dataset.mi || b.dataset.mc) { const m = marks.find(q => q.id === a); if (b.dataset.mi) newMark.i = m.i = b.dataset.mi; else newMark.c = m.c = b.dataset.mc; saveD('marks'); drawMarks(); return refresh(); }
  if (!g) return; if (g[0] === '!') return act(g.slice(1), a); const [k, v] = g.split(':'); openPanel(k, v);
});
$('#pb').addEventListener('input', e => { if (e.target.id === 'find') { find = e.target.value; const p = e.target.selectionStart; refresh(); const n = $('#find'); n.focus(); n.setSelectionRange(p, p); } if (e.target.type === 'range') { S[e.target.dataset.k] = +e.target.value; redraw(); } });
$('#pb').addEventListener('change', e => {
  const t = e.target, k = t.dataset.k, a = cp()?.a;
  if (t.dataset.m) { const m = marks.find(q => q.id === a); if (t.dataset.m === 'p') { const p = parsePos(t.value); if (!p) { t.value = fmt.pos(m.p); return toast('Could not read that position.'); } m.p = p; spot(p).then(d => { m.d = d ? +(-d.e).toFixed(1) : null; saveD('marks'); drawMarks(); refresh(); }); } else m[t.dataset.m] = t.value.trim() || (t.dataset.m === 'n' ? m.n : ''); saveD('marks'); return drawMarks(); }
  const L = () => cp().k === 'route' ? routes : trails, sv = () => saveD(cp().k === 'route' ? 'routes' : 'trails');
  if (t.dataset.r) { L().find(q => q.id === a).n = t.value.trim() || 'Untitled'; return sv(); }
  if (!k || t.type === 'range') return;
  if (k === 'mk.hide') { marks.find(q => q.id === a).hide = !t.checked; saveD('marks'); return drawMarks(); }
  if (k === 'rt.hide') { L().find(q => q.id === a).hide = !t.checked; sv(); drawMarks(); return drawTrails(); }
  let v = t.type === 'checkbox' ? t.checked : t.type === 'number' ? Math.max(0, +t.value || 0) : t.value; if (['dens', 'ringD'].includes(k)) v = +v;
  if (k.startsWith('lyr.')) { const l = k.slice(4); S.lyr[l] = v; save(); if (S.clean) { if (v) S.clean = false; return restyle(); } const ids = { ...Object.fromEntries(Object.keys(ZC).map(z => [z, ['z-' + z, 'zo-' + z]])), places: ['places', 'reefs'], marks: ['marks', 'marksN', 'routes', 'routesC'] }[l] || [l]; ids.forEach(i => map.getLayer(i) && map.setLayoutProperty(i, 'visibility', v ? 'visible' : 'none')); return drawWork(); }
  if (k === 'cup') { S.orient = v ? 'c' : 'n'; if (!v) map.easeTo({ bearing: 0 }); else if (fix && follow) track(); sideState(); return save(); }
  S[k] = v; if (k === 'gpsAuto' && v && watch == null && !sim) gpsOn(); if (k === 'clean') return restyle(); if (k === 'max' || k === 'min') { S.auto = false; if (S.max <= S.min) S.max = S.min + 1; refresh(); }
  if (k === 'nightMode') { save(); return nightCheck(); } if (k === 'contours') ['cont', 'contL'].forEach(i => map.setLayoutProperty(i, 'visibility', v ? 'visible' : 'none'));
  if (k === 'station') pickStation(); if (k === 'ringD') drawWork(); if (['pal', 'min', 'max', 'log', 'hlOn', 'hl0', 'hl1', 'safety', 'tideOn', 'dens'].includes(k)) redraw(); save(); hud();
});
const bbox = l => l.reduce((b, p) => b.extend(p.slice(0, 2)), new ml.LngLatBounds(l[0].slice(0, 2), l[0].slice(0, 2)));
function act(a, i) {
  const k = cp()?.k, L = { mark: marks, route: routes, trail: trails }[k], it = L?.find(q => q.id === i), free = () => { follow = false; sideState(); };
  if (a === 'ruler' || a === 'route') { closePanel(); startMode(a); } if (a === 'fit') { closePanel(); fitColours(); }
  if (a === 'goto') { closePanel(); goTo([it.p], it.n); } if (a === 'run' || a === 'runr') { closePanel(); goTo(a === 'run' ? it.p : [...it.p].reverse(), it.n); }
  if (a === 'back') { closePanel(); const p = it.s.flat().reverse(), o = [p[0]]; for (const q of p) if (dist(q, o[o.length - 1]) > 150) o.push(q); goTo(o.map(q => q.slice(0, 2)), it.n); }
  if (a === 'show') { closePanel(); free(); if (k === 'mark') map.easeTo({ center: it.p, zoom: Math.max(map.getZoom(), 14) }); else map.fitBounds(bbox(k === 'route' ? it.p : it.s.flat()), { padding: 70, maxZoom: 15 }); }
  if (a === 'del') { const n = L.indexOf(it), key = k + 's'; L.splice(n, 1); saveD(key); drawMarks(); drawTrails(); $('#pback').click(); toast(`Deleted ${it.n}`, 'Undo', () => { L.splice(n, 0, it); saveD(key); drawMarks(); drawTrails(); refresh(); }); }
  if (a === 'rec') { toggleRec(); refresh(); } if (a === 'sim') { sim ? simOff() : simOn(); refresh(); } if (a === 'steer' && !nav) { closePanel(); startMode('course'); } else if (['files', 'tide', 'steer'].includes(a)) openPage(a);
  if (a === 'pshow' || a === 'pmark') { const p = parsePos($('#ps').value); if (!p) return toast('Could not read that. Try 32 03.123S 115 40.500E'); free(); map.jumpTo({ center: p, zoom: Math.max(13, map.getZoom()) }); if (a === 'pmark') newMark(p, true); else { closePanel(); setCur(p); } }
  if (a === 'anc') { if (anchor) { anchor = null; clearAlarm('anc'); } else { if (!fix) return toast('Turn GPS on first.'); anchor = { p: fix.p, r: Math.max(10, +$('#ar').value || 40) }; } drawWork(); refresh(); }
  if (a === 'export') out('marks.gpx', toGPX({ marks, routes, trails }), 'application/gpx+xml'); if (a === 'backup') out(`fish-chart-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ app: 'wa-fish-chart', marks, routes, trails, S }), 'application/json');
  if (a === 'import' || a === 'restore') pick(a === 'import' ? '.gpx,application/gpx+xml,text/xml' : '.json,application/json', async f => { try { a === 'import' ? impGPX(await f.text()) : restore(JSON.parse(await f.text())); } catch (e) { toast(e.message || 'Could not read that file.'); } });
}
function impGPX(t) {
  const g = fromGPX(t), key = p => p[0].toFixed(6) + p[1].toFixed(6), have = new Set(marks.map(m => key(m.p) + m.n)); let n = 0;
  for (const m of g.marks) { if (have.has(key(m.p) + m.n)) continue; const i = ICONS.find(k => m.sym.toLowerCase().includes(k)) || 'depth'; marks.push({ id: id(), p: m.p, n: m.n.slice(0, 60), note: m.note.slice(0, 1000), i, c: '#9ee7e0', t: m.t }); n++; }
  g.routes.forEach(r => routes.push({ id: id(), ...r })); g.trails.forEach(r => trails.push({ id: id(), ...r }));
  ['marks', 'routes', 'trails'].forEach(saveD); drawMarks(); drawTrails(); refresh(); toast(`Imported ${n} marks, ${g.routes.length} routes, ${g.trails.length} trails`);
}
function restore(j) {
  if (j.app !== 'wa-fish-chart') throw Error('That is not a backup from this app.');
  const add = (L, N) => { const h = new Set(L.map(x => x.id)); (Array.isArray(N) ? N : []).forEach(x => x?.id && !h.has(x.id) && L.push(x)); };
  add(marks, j.marks); add(routes, j.routes); add(trails, j.trails); ['marks', 'routes', 'trails'].forEach(saveD); drawMarks(); drawTrails(); refresh(); toast('Backup added to what was already here.');
}
function out(n, t, m) { const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([t], { type: m })), download: n }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
function pick(ac, f) { const i = Object.assign(document.createElement('input'), { type: 'file', accept: ac }); i.onchange = () => i.files[0] && f(i.files[0]); i.click(); }
function toggleRec() {
  if (rec) { const s = rec.s.filter(q => q.length > 1); if (s.length) { trails.unshift({ id: id(), n: `Trail ${new Date(rec.t).toLocaleDateString('en-AU')} ${fmt.time(rec.t)}`, c: '#d9dcde', s }); saveD('trails'); toast('Trail saved'); } rec = null; store.set('rec', null); }
  else { rec = { t: Date.now(), s: [[]] }; if (watch == null && !sim) gpsOn(); }
  recPill(); drawTrails();
}
const recPill = () => pill('#rec', rec ? 'on' : 'off', rec ? 'Recording' : 'Trail off');
$('#rec').onclick = toggleRec; $('#gps').onclick = () => { if (sim) simOff(); else if (watch != null) { S.gpsAuto = false; save(); gpsOff(); nightCheck(); } else gpsOn(1); };
function toast(t, b, f) { const e = $('#toast'); e.hidden = false; e.innerHTML = `<span>${esc(t)}</span>${b ? `<button>${b}</button>` : ''}`; if (b) e.querySelector('button').onclick = () => { f(); e.hidden = true; }; clearTimeout(toast.t); toast.t = setTimeout(() => e.hidden = true, b ? 6000 : 2600); }

/* ---------- side buttons, scale, legend ---------- */
function sideState() { $('[data-a=scale]').hidden = S.base !== 'depth'; $('[data-a=follow]').classList.toggle('on', follow); $('[data-a=orient]').hidden = S.orient === 'n' && Math.abs(map?.getBearing() || 0) < 1; $('#north').style.transform = `rotate(${-(map?.getBearing() || 0)}deg)`; }
$('#side').onclick = e => {
  const a = e.target.closest('button')?.dataset.a;
  if (a === 'follow') { follow = !follow; if (follow) { if (fix) { if (map.getZoom() < 11) map.jumpTo({ center: fix.p, zoom: 13 }); track(); } else if (!sim) gpsOn(); } else lastTouch = Date.now(); sideState(); }
  if (a === 'orient') { S.orient = S.orient === 'n' ? 'c' : 'n'; save(); if (S.orient === 'n') map.easeTo({ bearing: 0 }); else if (fix && follow) track(); else toast('Course up turns the chart while Follow is on.'); sideState(); }
  if (a === 'course') { closePanel(); if (cur) goTo([cur.p], cur.n || 'Dropped pin'); else if (mode?.k === 'course') endMode(); else startMode('course'); }
  if (a === 'mark') { const m = newMark(cur?.p || (fix ? fix.p : map.getCenter().toArray())); closeCur(); toast(`${m.n} saved${fix ? '' : ' at screen centre'}`, 'Edit', () => openPanel('mark', m.id)); }
  if (a === 'view') openPanel('view'); if (a === 'scale') $('#sbar') ? closeCur() : scaleBar();
};
$('#zin').onclick = () => map.zoomIn(); $('#zout').onclick = () => map.zoomOut();
/* colour scale: automatic for the depths on screen, or fixed by the buttons */
const STEPS = [10, 20, 40, 60, 120, 200, 1000];
async function fitColours(auto) {
  if (S.base !== 'depth') return; const b = map.getBounds(), r = await ask('range', { w: b.getWest(), e: b.getEast(), s: b.getSouth(), n: b.getNorth(), z: map.getZoom() }); if (auto && !S.auto) return;
  if (!r) return auto ? 0 : toast('No depth data on screen.');
  let [lo, hi] = r; if (auto && lo < 100) hi = Math.min(hi, 250); /* a wide view keeps the coast readable */
  const sp = hi - lo, k = !auto || sp < 10 ? 1 : sp < 40 ? 2 : sp < 150 ? 10 : 50, a = Math.max(0, Math.floor(lo / k) * k), z = Math.max(a + 4, Math.ceil(hi / k) * k);
  if (auto && Math.abs(a - S.min) + Math.abs(z - S.max) <= (S.max - S.min) * .15) return; /* small changes would only flicker */
  S.min = a; S.max = z; redraw(1); scaleUI();
}
function autoFit() { if (!S.auto || S.base !== 'depth') return; clearTimeout(autoFit.t); autoFit.t = setTimeout(() => { autoFit.at = Date.now(); fitColours(1).catch(() => {}); }, follow ? Math.max(500, 8000 - Date.now() + (autoFit.at || 0)) : 450); }
function setScale(v) { if (v === 'auto') { S.auto = true; save(); scaleUI(); return fitColours(1); } S.auto = false; if (v === 'here') return fitColours().then(() => { save(); scaleUI(); }); S.min = 0; S.max = +v; redraw(1); scaleUI(); }
const scaleBtns = () => { const on = S.auto ? 'auto' : S.min === 0 ? String(S.max) : ''; return `<div class="chips">${[['auto', 'Auto'], ['here', 'This area'], ...STEPS.map(v => [String(v), v + ' m'])].map(([k, l]) => `<button data-scale="${k}" class="${k === on ? 'on' : ''}">${l}</button>`).join('')}</div>`; };
const scaleNow = () => `${S.min} to ${S.max} m${S.auto ? ', automatic' : ''}`;
function scaleBar() { closePanel(); if (mode) endMode(); else closeCur(); $('#cursor').hidden = false; $('#stage').classList.add('shift'); $('#cursor').innerHTML = `<div class="card" id="sbar"><div class="r1"><p>Colour scale</p><p class="now">${scaleNow()}</p><button class="x2" data-c="shut">Done</button></div>${scaleBtns()}</div>`; }
function scaleUI() { if ($('#sbar')) { const x = $('#sbar .chips').scrollLeft; scaleBar(); $('#sbar .chips').scrollLeft = x; } else refresh(); }
document.addEventListener('click', e => { const b = e.target.closest?.('[data-scale]'); if (b) setScale(b.dataset.scale); });
function scale() { const y = map.getContainer().clientHeight / 2, m = map.unproject([0, y]).distanceTo(map.unproject([100, y])), u = S.du === 'nm' ? 1852 : 1000; const n = [5, 10, 20, 50, 100, 200, ...[.25, .5, 1, 2, 5, 10, 20, 50, 100, 200, 500].map(k => k * u)].filter(v => v <= m * 1.4).pop() || 5; $('#scale').style.width = n / m * 100 + 'px'; $('#scale').textContent = n < u * .24 ? n + ' m' : +(n / u).toFixed(2) + ' ' + S.du; }
const GR = { relief: '#96141e,#d63a22 6%,#f38c2a 14%,#fad64a 24%,#96ce5c 36%,#3ab284 48%,#2496be 60%,#2664be 74%,#2c3696 88%,#22185c', chart: '#589ed4,#7ab8e2 12%,#a4d0ee 28%,#cae4f5 50%,#e6f2fa 75%,#fafdff', ocean: '#d6f4f0,#96dee6 10%,#58b4dc 25%,#3080c4 45%,#1c4e96 70%,#0c2054', grey: '#fafafa,#a0a4aa 50%,#3c4048', night: '#803a22,#705630 15%,#2c5c54 35%,#1c3e68 65%,#101c3e' };
function legend() { const e = $('#legend'); e.hidden = S.base === 'plain'; const lg = S.log ? Math.max(2, S.max / 12) : 0, sp = S.max - S.min, mid = lg ? S.min + lg * (Math.exp(Math.log1p(sp / lg) / 2) - 1) : S.min + sp / 2; $('#legend').innerHTML = `<i style="background:linear-gradient(90deg,${GR[S.night ? 'night' : S.pal]})"></i><div><span>${S.min}</span><span>${Math.round(mid)}</span><span>${S.max}+ m</span></div>`; }

/* ---------- pages ---------- */
function closePage() { page = ''; $('#page').hidden = true; $('#stage').classList.remove('paged'); }
function openPage(k) {
  if (k === 'chart') { closePanel(); return closePage(); } 
  closePanel(); page = k; $('#page').hidden = false; $('#stage').classList.add('paged');
    if (k === 'steer') steerPage(); if (k === 'tide') tidePage(); if (k === 'files') filesPage();
}
$('#bHome').onclick = e => { e.stopPropagation(); panelStack = []; openPanel('menu'); };
$('#page').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.pg) openPage(b.dataset.pg); if (b.dataset.st) steerAct(b.dataset.st); if (b.dataset.day) { tday = +b.dataset.day; tidePage(); } if (b.dataset.f) fileAct(b.dataset.f); });
$('#page').addEventListener('change', e => { if (e.target.id === 'tst') { S.station = e.target.value; save(); pickStation(); tidePage(); hud(); } });
const back = '<div class="bar"><button class="pri" data-pg="chart">Back to chart</button></div>';
function steerAct(a) {
  if (a === 'gps') return gpsOn(); if (a === 'stop') { stopNav(); openPage('chart'); }
  if (a === 'new') { openPage('chart'); startMode('course'); }
  if (a === 'save') { const q = nav.pts[nav.pts.length - 1], m = newMark(q, false, nav.name === 'Dropped pin' ? '' : nav.name); toast(`${m.n} saved`); }
  if (a === 'skip' && nav.k < nav.pts.length - 1) { nav.from = nav.pts[nav.k++]; leg = {}; drawNav(); navbar(); checkLeg(); store.set('nav', nav); steerPage(); }
}
function steerPage() {
  $('#page').innerHTML = `<div class="wrap"><div id="st"></div><div class="bar"><button class="pri" data-pg="chart">Chart</button><button data-st="new">New pin</button><button data-st="save">Save as mark</button>${nav && nav.k < nav.pts.length - 1 ? '<button data-st="skip">Skip point</button>' : ''}<button class="del" data-st="stop">Stop</button></div></div>`; checkLeg(); steer();
}
function steer() {
  const e = $('#st'); if (!e) return; if (!nav) { e.innerHTML = '<div class="place">Course</div><p class="note">No course set. Choose New pin.</p>'; return; }
  const live = fix && Date.now() - fix.t < 15000, q = nav.pts[nav.k], C = (l, v, m = '') => `<div><span>${l}</span><b>${v}</b><i>${m}</i></div>`;
  const b = live ? bearing(fix.p, q) : null, m = live ? dist(fix.p, q) : null, moving = live && fix.sog > .5 && fix.cog != null, h = moving ? fix.cog : 0, there = live && m < S.arr;
  const turn = moving ? (b - h + 540) % 360 - 180 : null, t = Math.abs(Math.round(turn)), close = moving ? fix.sog * Math.cos(turn * Math.PI / 180) : 0, eta = close > .3 ? m / close : Infinity, x = live && nav.from ? xte(nav.from, q, fix.p) : 0;
  const [big, sub] = !live ? [fix ? 'GPS lost' : 'Waiting for GPS', 'Directions start once your position is found.'] : there ? ["You're there", `Within ${S.arr} m of ${esc(nav.name)}.`]
    : !moving ? [`Head ${fmt.deg(b)}`, 'Start moving and the arrow will show which way to turn.'] : t <= 5 ? ['Straight ahead', `Hold ${fmt.deg(b)}`] : t >= 150 ? ['Turn around', `Come ${turn > 0 ? 'right' : 'left'} to ${fmt.deg(b)}`] : [`Turn ${turn > 0 ? 'right' : 'left'} ${t}\u00b0`, `Come to ${fmt.deg(b)}`];
  let r = ''; for (let a = 0; a < 360; a += 5) { const M = a % 30 === 0; r += `<g transform="rotate(${a} 200 200)"><path d="M200 16v${M ? 16 : 8}" stroke="#fff" stroke-opacity="${M ? .9 : .35}" stroke-width="${M ? 1.6 : 1}"/>${M ? `<text x="200" y="54" fill="#fff" fill-opacity="${a % 90 ? .6 : 1}" font-size="17" font-weight="${a % 90 ? 400 : 500}" text-anchor="middle">${{ 0: 'N', 90: 'E', 180: 'S', 270: 'W' }[a] || a}</text>` : ''}</g>`; }
  const d = under && live ? -under.e + tideNow() : null, on = moving && t <= 5 || there;
  e.innerHTML = `<div class="place">${esc(nav.name)}<span>${nav.pts.length > 1 ? `Point ${nav.k + 1} of ${nav.pts.length}` : ''}</span></div>
  <div class="steer"><svg viewBox="0 0 400 400" role="img" aria-label="${big}"><g transform="rotate(${-h} 200 200)">${r}</g>${moving ? '<path d="M200 0l7 12h-14z" fill="#fff"/>' : ''}${live && !there ? `<g transform="rotate(${b - h} 200 200)"><path d="M200 78l46 104-46-24-46 24z" fill="${on ? '#9ee7e0' : 'rgba(158,231,224,.14)'}" stroke="#9ee7e0" stroke-width="2" stroke-linejoin="round" transform="translate(0 60)"/></g>` : there ? '<circle cx="200" cy="200" r="42" fill="#9ee7e0"/>' : ''}</svg>
  <div class="dir"><div class="hero turn">${big}</div><p>${sub}</p>${!fix && watch == null ? '<div class="bar"><button class="pri" data-st="gps">Turn GPS on</button></div>' : ''}
  <div class="cols grid">${C('Speed', live ? fmt.speed(fix.sog || 0, S.su) : '--', S.su)}${C('Distance', live ? fmt.dist(m, S.du).split(' ')[0] : '--', live ? fmt.dist(m, S.du).split(' ')[1] : '')}${C('To go', isFinite(eta) && !there ? fmt.dur(eta) : '--', isFinite(eta) && !there ? 'Arrive ' + fmt.time(Date.now() + eta * 1000) : '')}${C('Heading', moving ? fmt.deg(h) : '--')}${C('Bearing', live ? fmt.deg(b) : '--')}${C('Depth', d == null ? '--' : Math.max(0, d).toFixed(1), d == null ? '' : 'm on chart, now')}</div>
  ${live && !there ? `<div class="hwy"><i style="left:${50 + Math.max(-48, Math.min(48, x / Math.max(20, S.xteD) * 48))}%"></i></div><p class="note">${Math.abs(x) < 10 ? 'On the line' : `${fmt.dist(Math.abs(x), S.du)} ${x > 0 ? 'right' : 'left'} of the line`}</p>` : ''}${leg.t && !there ? `<p class="note${leg.bad ? ' warn' : ''}">${leg.t}</p>` : ''}</div></div>`;
}
let tday = 0;
const pickStation = () => { stn = tides.j.stations.find(s => s.n === S.station) || tides.nearest(fix?.p || map.getCenter().toArray())[0].s; };
function tidePage() {
  const s = stn, D8 = 288e5, t0 = Math.floor((Date.now() + D8) / 864e5 + tday) * 864e5 - D8, t1 = t0 + 864e5, ev = tides.events(s, t0, t1), k = sky([s.lon, s.lat], t0);
  const v = []; for (let i = 0; i <= 144; i++) v.push(tides.height(s, t0 + i * 6e5)); if (v[0] == null) return $('#page').innerHTML = '<p class="note">Tide tables run from 2026 to 2035.</p>';
  const mx = Math.max(...v) + .1, mn = Math.min(0, ...v), X = t => 44 + (t - t0) / 864e5 * 746, Y = h => 215 - (h - mn) / (mx - mn) * 165; let g = '';
  const night = (a, b) => a < b ? `<rect x="${X(a)}" y="20" width="${X(b) - X(a)}" height="195" fill="#fff" fill-opacity=".04"/>` : '';
  if (k.sun.rise && k.sun.set) g += night(t0, k.sun.rise) + night(k.sun.set, t1);
  const f = []; k.peaks.forEach(p => f.push([p.t - 36e5, p.t + 36e5, 1])); for (const p of [k.moon.rise, k.moon.set]) if (p) f.push([p - 18e5, p + 18e5, 0]);
  f.forEach(([a, b, m]) => { a = Math.max(a, t0); b = Math.min(b, t1); if (b > a) g += `<rect x="${X(a)}" y="222" width="${X(b) - X(a)}" height="3" fill="#9ee7e0" fill-opacity="${m ? .9 : .45}"/>`; });
  const st = mx - mn > 5 ? 2 : mx - mn > 2 ? 1 : .5; for (let h = Math.ceil(mn / st) * st; h <= mx; h += st) g += `<path d="M44 ${Y(h)}H790" stroke="#fff" stroke-opacity=".1"/><text x="38" y="${Y(h) + 5}" fill="#fff" fill-opacity=".6" font-size="13" text-anchor="end">${h.toFixed(1)}</text>`;
  for (let h = 0; h <= 24; h += 3) g += `<text x="${X(t0 + h * 36e5)}" y="254" fill="#fff" fill-opacity=".6" font-size="13" text-anchor="middle">${String(h).padStart(2, '0')}</text>`;
  const p = v.map((h, i) => `${i ? 'L' : 'M'}${X(t0 + i * 6e5).toFixed(1)} ${Y(h).toFixed(1)}`).join(''); g += `<path d="${p}L790 215L44 215z" fill="#9ee7e0" opacity=".1"/><path d="${p}" fill="none" stroke="#9ee7e0" stroke-width="2"/>`;
  ev.forEach(e => { g += `<circle cx="${X(e.t)}" cy="${Y(e.h)}" r="4" fill="#fff"/><text x="${Math.max(80, Math.min(752, X(e.t)))}" y="${Y(e.h) - 11}" fill="#fff" font-size="14" text-anchor="middle">${fmt.time(e.t)}  ${e.h.toFixed(2)}</text>`; });
  const n = Date.now(); if (n > t0 && n < t1) g += `<path d="M${X(n)} 20V215" stroke="#fff" stroke-opacity=".7"/>`;
  const T = x => x ? fmt.time(x) : 'none';
  const base = t0 - tday * 864e5, wk = [...Array(7)].map((_, i) => { const a = base + i * 864e5, e = tides.events(s, a, a + 864e5), hi = e.filter(x => x.hi).sort((p, q) => q.h - p.h)[0], lo = e.filter(x => !x.hi).sort((p, q) => p.h - q.h)[0], hs = e.map(x => x.h), r = hs.length ? Math.max(...hs) - Math.min(...hs) : 0; return `<button data-day="${i}" class="${i === tday ? 'on' : ''}"><span>${new Date(a + D8).toLocaleDateString('en-AU', { weekday: 'short', timeZone: 'UTC' }).toUpperCase()}</span><b>${hi ? hi.h.toFixed(1) : '--'}${lo ? '\u2013' + lo.h.toFixed(1) : ''}</b><i>${hi ? 'High ' + fmt.time(hi.t) : ''}</i><em>${lo ? 'Low ' + fmt.time(lo.t) : ''}</em></button>`; }).join('');
  const now = tides.height(s, Date.now()), up = tides.height(s, Date.now() + 6e5) > now;
  $('#page').innerHTML = `<div class="wrap"><div class="place">${esc(short(s))}<span>${new Date(t0 + D8).toLocaleDateString('en-AU', { weekday: 'long', timeZone: 'UTC' })}</span></div>
  <div class="read"><div class="hero">${now.toFixed(1)}<small>m</small></div><div><p>${up ? 'Rising' : 'Falling'} now \u00b7 ${k.name}, ${Math.round(k.ill * 100)}% lit</p><p><span>Sun ${T(k.sun.rise)} to ${T(k.sun.set)}</span><span>Moon rises ${T(k.moon.rise)}, sets ${T(k.moon.set)}</span></p></div></div>
  <div class="week">${wk}</div><svg class="tg" viewBox="0 0 800 264" role="img" aria-label="Tide graph">${g}</svg>
  <div class="bar"><select id="tst" aria-label="Tide station"><option value="">Nearest station</option>${tides.j.stations.map(q => q.n).sort().map(q => `<option ${q === S.station ? 'selected' : ''}>${esc(q)}</option>`).join('')}</select><button class="pri" data-pg="chart">Back to chart</button></div>
  <p class="note">Mint bars are the solunar bite times: moon overhead, underfoot, rising and setting.</p><p class="note">${s.src === 'gauge' ? 'Predicted from WA Transport gauge records.' : 'Estimated from a global tide model, not a local gauge. It can be well out in gulfs and estuaries.'} Metres above lowest tide. Weather can shift the real level by 0.1 to 0.3 m. Not for navigation.</p></div>`;
}
let dl = null, shell = '';
/* saves the app itself for use with no signal, and says so on the Offline maps page */
async function offline(n = 0) {
  const say = t => { shell = t; document.documentElement.dataset.offline = t; if (page === 'files' && !dl) filesPage(); };
  try { await navigator.serviceWorker.register('sw.js'); await navigator.serviceWorker.ready; say('Saved'); }
  catch (e) { console.warn('offline cache', e.message); if (n < 4) setTimeout(offline, 3000 * 2 ** n, n + 1); else say('Not saved'); }
}
async function filesPage() {
  const l = { depth: await local('depth'), land: await local('land') }, est = await navigator.storage?.estimate?.() || {}, mb = b => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : Math.round(b / 1e6) + ' MB'; if (page !== 'files') return;
  $('#page').innerHTML = `<div class="wrap files"><div class="place">Offline maps</div><p class="note">Save the maps on this device and the chart works with no signal. Do this on Wi-Fi before you leave.</p>
  <div class="cols">${[['depth', 'Depth map'], ['land', 'Land map']].map(([k, n]) => `<div><span>${n}</span><b>${l[k] ? mb(l[k].size) : 'Not saved'}</b><i>${l[k] ? 'Saved' : ''}</i></div>`).join('')}<div><span>App</span><b>${shell || 'Saving'}</b><i></i></div></div>
  <div id="dl">${dl ? '' : `<div class="bar"><button class="pri" data-f="${l.depth && l.land ? 'new' : 'get'}">${l.depth && l.land ? 'Download again' : 'Save maps to this device'}</button><button data-f="file">Load a map file</button>${l.depth || l.land ? '<button class="del" data-f="rm">Remove saved maps</button>' : ''}</div>`}</div>
  <p class="note">${est.quota ? `Space available to the app: about ${mb(est.quota - est.usage)}. ` : ''}Load a map file takes a .pmtiles file you have copied to this device, for example from Google Drive.</p>${back}</div>`;
}
async function keep(k, src) {
  const part = await store.get('part-' + k).catch(() => null), w = new Worker('js/save-worker.js'); let lk; try { lk = await navigator.wakeLock?.request('screen'); } catch { }
  try {
    await new Promise((ok, no) => {
      w.onerror = () => no(Error('Saving failed. Try again.'));
      w.onmessage = ({ data: d }) => {
        if (d.err) return no(d.quota ? new DOMException('', 'QuotaExceededError') : Error(d.err)); if (d.done) return ok(); if (d.tag) store.set('part-' + k, d.tag);
        const e = $('#dl'); if (e) e.innerHTML = `<p>${k === 'depth' ? 'Depth map' : 'Land map'}: ${Math.floor(d.n / d.total * 100)}%</p><progress max="1" value="${d.n / d.total}"></progress><p class="note">Keep this page open. If it stops, tap Save again and it carries on.</p>`;
      };
      w.postMessage({ ...src, name: FILES[k], part });
    });
    await store.set('part-' + k, null);
  } finally { w.terminate(); lk?.release().catch(() => { }); }
}
async function fileAct(a) {
  if (dl) return;
  try {
    if (!navigator.storage?.getDirectory) throw Error('This browser cannot store maps offline. Try Chrome or an up to date Safari.');
    if (a === 'get' || a === 'new') { dl = 1; await navigator.storage.persist?.(); for (const k of ['land', 'depth']) if (!await local(k) || a === 'new') await keep(k, { url: mapUrl(k), meta: parts[k]?.piece ? parts[k] : null }); toast('Maps saved on this device'); }
    if (a === 'file') return pick('.pmtiles', async f => { try { dl = 1; const k = /land/i.test(f.name) ? 'land' : 'depth'; const m = new Uint8Array(await f.slice(0, 7).arrayBuffer()); if (String.fromCharCode(...m) !== 'PMTiles') throw Error('That is not a map file for this app.'); await navigator.storage.persist?.(); await keep(k, { file: f }); toast('Map file loaded'); await openMaps(); map.getSource('land').setTiles(['land://{z}/{x}/{y}']); redraw(1); } catch (e) { toast(e.message); } dl = null; filesPage(); });
    if (a === 'rm') { const d = await navigator.storage.getDirectory(); for (const k in FILES) await d.removeEntry(FILES[k]).catch(() => { }); toast('Saved maps removed'); }
    await openMaps(); redraw(1);
  } catch (e) { toast(e.name === 'QuotaExceededError' ? 'Not enough free space on this device.' : e.message); }
  dl = null; filesPage();
}

/* ---------- start ---------- */
(async () => {
  try {
    const [s, m, r, t, rc, nv] = await Promise.all(['set', 'marks', 'routes', 'trails', 'rec', 'nav'].map(k => store.get(k)));
    if (s) S = { ...DEF, ...s, lyr: { ...DEF.lyr, ...s.lyr } }; if (s?.night && !s.nightMode) S.nightMode = 'on'; S.night = S.nightMode === 'on' || S.nightMode === 'auto' && S.gpsAuto && dark(S.view); marks = m || []; routes = r || []; trails = t || []; rec = rc || null; nav = nv || null;
  } catch { toast('Saved marks could not be opened in this browser mode.'); }
  [tides, datum] = await Promise.all([getJ('data/tides.json').then(j => new Tides(j)), getJ('data/datum.json')]);
  { const a = await getJ('data/fads.geojson'), b = await store.get('fads').catch(() => null); fads = b?.t > a.t ? b : a; reefs = await store.get('reefs').catch(() => null); }
  stn = tides.nearest(S.view)[0].s;
  let ok = true; try { await openMaps(); } catch (e) { ok = false; console.error(e); }
  map = new ml.Map({ container: 'map', style: style(), center: S.view.slice(0, 2), zoom: S.view[2], bearing: S.orient === 'n' ? 0 : S.view[3] || 0, minZoom: 4.5, maxZoom: 18.5, maxPitch: 0, pitchWithRotate: false, attributionControl: { compact: true }, maxBounds: [[104, -40], [134, -8]], fadeDuration: 120 });
  map.on('styleimagemissing', e => { if (/^[mak]-/.test(e.id)) addIcon(e.id); });
  map.on('error', e => { if (e.error?.name !== 'AbortError') console.error('map', e.error?.message || e); });
  map.on('load', () => { fadLive(); addEventListener('online', fadLive); if (innerWidth < 1150) setTimeout(() => $('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'), innerWidth < 701 || innerHeight < 521 ? 0 : 6000); drawAll(); legend(); scale(); if (nav) navbar(); });
  map.on('move', () => { scale(); sideState(); });
  map.touchZoomRotate.disableRotation(); /* a pinch only zooms, so the map does not twist */
  map.on('movestart', e => { if (e.originalEvent) { clearTimeout(moving); $('#stage').classList.add('moving'); } });
  map.on('moveend', () => { clearTimeout(moving); moving = setTimeout(() => $('#stage').classList.remove('moving'), 350); });
  for (const t of ['gesturestart', 'gesturechange']) document.addEventListener(t, e => e.preventDefault(), { passive: false }); /* stops iPhone zooming the whole page */
  addEventListener('resize', () => { scrollTo(0, 0); setTimeout(() => map.resize(), 300); });
  map.on('dragstart', () => { goBoat = false; if (follow) { follow = false; sideState(); } });
  for (const t of ['pointerdown', 'wheel']) $('#stage').addEventListener(t, () => lastTouch = Date.now(), { capture: true, passive: true });
  map.on('moveend', () => { const c = map.getCenter(); S.view = [c.lng, c.lat, map.getZoom(), map.getBearing()]; save(); if (!S.station) { pickStation(); hud(); } autoFit(); });
  map.on('click', e => {
    const p = e.lngLat.toArray(); if (mode?.k === 'course') {
      const x = 14, b = [[e.point.x - x, e.point.y - x], [e.point.x + x, e.point.y + x]], h = map.queryRenderedFeatures(b, { layers: ['marks', 'fads', 'reefsA', 'ramps', 'moorings'] })[0], n = h?.properties.n; endMode();
      return goTo([h ? h.geometry.coordinates : p], h ? (h.layer.id === 'fads' ? 'FAD ' + n : n) : 'Dropped pin');
    }
    if (mode) { mode.p.push(p); return showMode(); }
    if (!$('#panel').hidden && innerWidth < 700) return closePanel();
    const b = [[e.point.x - 14, e.point.y - 14], [e.point.x + 14, e.point.y + 14]], f = map.queryRenderedFeatures(b, { layers: ['marks', 'fads', 'reefsA', 'navaids', 'ramps', 'moorings'].filter(l => map.getLayer(l)) })[0];
    if (!f) return setCur(p); const q = f.properties, c = f.geometry.coordinates;
    if (f.layer.id === 'marks') { const m = marks.find(x => x.id === q.id); return setCur(m.p, `<div class="place">${esc(m.n)}</div><div class="acts" style="margin:0"><button class="pri" data-c="gom" data-id="${m.id}">Go to mark</button><button data-c="edit" data-id="${m.id}">Edit mark</button></div>${m.note ? `<p>${esc(m.note)}</p>` : ''}`); }
    if (f.layer.id === 'fads') return setCur(c, `<div class="place">FAD ${esc(q.n)}<span>${esc(q.l)}</span></div><p><b>${esc(q.s)}</b> \u00b7 ${esc(q.w)}${q.d ? ` \u00b7 DPIRD depth ${q.d} m` : ''}${q.b ? ' \u00b7 Wave buoy' : ''}</p><p>Status as of ${new Date(fads.t).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'Australia/Perth' })}</p>`, 'FAD ' + q.n);
    if (f.layer.id === 'reefsA') return setCur(c, `<div class="place">${esc(q.n)}</div><p>${q.d} m \u00b7 ${esc(q.m)}</p>`, q.n);
    setCur(c, `<div class="place">${esc(q.n)}</div><p>${esc(f.layer.id === 'navaids' ? q.d : f.layer.id === 'ramps' ? `${q.s} boat ramp${q.l ? `, ${q.l} lane${q.l > 1 ? 's' : ''}` : ''}${q.p ? `, ${q.p} trailer bays` : ''}` : `Public mooring, vessels to ${q.v} m`)}</p>`);
  });
  sideState(); recPill(); hud(); legend(); $('#map').classList.toggle('night', S.night);
  if (S.gpsAuto) gpsOn(1); else if (rec) gpsOn();
  setInterval(nightCheck, 60000); nightCheck(); map.once('idle', autoFit);
  if (!ok) toast('The depth map could not be opened. See Menu, Settings, Offline maps.');
  setInterval(() => { if (S.tideOn && Math.abs((optsAt.get(ver)?.tide || 0) - tideNow()) > .15) redraw(1); }, 60000);
  if ('serviceWorker' in navigator && isSecureContext) offline();
  delete sessionStorage.again;
  window.app = { map, ask, get S() { return S; }, get marks() { return marks; } };
})();
