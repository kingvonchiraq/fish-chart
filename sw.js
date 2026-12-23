/* Keeps the app itself available offline. Map files are stored separately from the Offline maps page. */
const V = 'fish-chart-7', CORE = ['./', 'index.html', 'app.css', 'fonts/roboto.woff2', 'manifest.webmanifest', 'icon.svg', 'js/app.js', 'js/core.js', 'js/depth-worker.js', 'js/save-worker.js', 'js/parts.js', 'map/parts.json', 'vendor/maplibre-gl.mjs', 'vendor/maplibre-gl-worker.mjs', 'vendor/maplibre-gl.css', 'vendor/pmtiles.js', 'data/tides.json', 'data/datum.json', 'data/zones.geojson', 'data/navaids.geojson', 'data/ramps.geojson', 'data/moorings.geojson', 'data/fads.geojson', 'data/reefs.geojson'];
self.addEventListener('install', e => e.waitUntil(caches.open(V).then(c => c.addAll(CORE)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x.startsWith('fish-chart-') && x !== V).map(x => caches.delete(x)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || /\.(pmtiles|bin)$/.test(u.pathname)) return;
  /* newest version when online, saved copy when not */
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(V).then(k => k.put(e.request, c)); } return r; }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
