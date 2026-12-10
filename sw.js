/* Service worker for the French Broad River: Section 10 Paddling Guide (version 7.0.0).
 *
 * Goal: with no signal on the river, the guide opens, every card and the level guide work,
 * and the river maps show if they were saved (Offline, then Save river maps).
 * Adapted from the beneathtrees trip planners' service worker (Trip Planner Starter Kit 1.17.0).
 *
 * Caches (prefix fb-, Standards Kit section 10)
 *   shell : the page, Leaflet, the fonts, the icons
 *   tiles : OpenTopoMap and Esri satellite tiles (capped so storage can't grow without limit)
 *   data  : the last USGS readings, Wikipedia photo lookups and photos
 *
 * Bump VERSION when this file's behavior changes. The page itself always tries the network
 * first (with a short timeout), so updates to the HTML arrive on the next visit with signal.
 */
const VERSION = 'v2';  // v1 (6.0.0): first offline release. v2 (7.0.0): satellite tiles, live level and photos.
const APP_VERSION = '7.0.0';
const PREFIX = 'fb-';
const SHELL_CACHE = PREFIX + 'shell-' + VERSION;
const TILE_CACHE = PREFIX + 'tiles-v1';
const DATA_CACHE = PREFIX + 'data-v1';
const MAX_TILES = 2500;           // total tiles kept (map tiles are roughly 10 to 40 KB each)
const MAX_REQUEST_TILES = 800;    // most tiles one "save" request may ask for
const NAV_TIMEOUT_MS = 4000;      // weak signal: give up on the network after this long

const PRECACHE = [
  './',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
  'https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700&family=Source+Sans+3:wght@400;600&family=Source+Code+Pro:wght@500&display=swap'
];
// Tile server -> the subdomain saved tiles are stored under (a., b. and c. serve the same tile).
const TILE_HOSTS = { 'tile.opentopomap.org': 'a', 'server.arcgisonline.com': '' };
// Network first, saved copy when offline: live level and photo lookups. Cache first: photos.
const NETWORK_FIRST = ['api.waterdata.usgs.gov', 'waterservices.usgs.gov', 'en.wikipedia.org'];
const CACHE_FIRST = ['upload.wikimedia.org'];
const STATIC_HOSTS = ['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

// A 1x1 transparent PNG, shown in place of a tile that isn't saved and can't be fetched.
const BLANK_TILE = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));

function tileHost(hostname) { return Object.keys(TILE_HOSTS).find(h => hostname === h || hostname.endsWith('.' + h)); }
function isTile(url) { return !!tileHost(url.hostname); }
function tileKey(u) {
  const url = new URL(String(u)); const h = tileHost(url.hostname);
  if (h && TILE_HOSTS[h] && url.hostname !== h) url.hostname = TILE_HOSTS[h] + '.' + h;
  return url.href;
}
// Ask with CORS so the saved copy is readable and small in the storage budget. A server that
// refuses CORS still gets its tile shown (and saved) the ordinary way.
async function fetchTile(u) {
  try { return await fetch(new Request(u, { mode: 'cors', credentials: 'omit' })); }
  catch (err) { return fetch(new Request(u, { mode: 'no-cors', credentials: 'omit' })); }
}
const usable = res => res && (res.ok || res.type === 'opaque');
async function putSafe(cache, key, res) { try { await cache.put(key, res); return true; } catch (err) { return false; } }

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // One failed URL (for example, no signal during install) must not block installing.
    await Promise.allSettled(PRECACHE.map(async u => {
      const isCross = /^https?:/.test(u);
      const req = new Request(u, isCross ? { mode: 'cors', credentials: 'omit' } : {});
      const res = await fetch(req);
      if (res && res.ok) await cache.put(req, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    // Only this guide's own older caches; other beneathtrees apps share the origin.
    await Promise.all(names.filter(n => n.startsWith(PREFIX) && n !== SHELL_CACHE && n !== TILE_CACHE && n !== DATA_CACHE).map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});

function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(req).then(res => { clearTimeout(timer); resolve(res); }, err => { clearTimeout(timer); reject(err); });
  });
}

async function networkFirstNavigation(req) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetchWithTimeout(req, NAV_TIMEOUT_MS);
    if (res && res.ok) await cache.put('./', res.clone());
    return res;
  } catch (err) {
    const cached = (await cache.match(req, { ignoreSearch: true })) || (await cache.match('./'));
    if (cached) return cached;
    return new Response('You are offline and this guide has not been saved on this device yet. Open it once with a connection, then it will work offline.',
      { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

async function cacheFirstWithRefresh(req) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(req);
  if (hit) {
    fetch(req).then(res => { if (res && res.ok) cache.put(req, res); }).catch(() => {});
    return hit;
  }
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) await cache.put(req, res.clone());
    return res;
  } catch (err) {
    return Response.error();
  }
}

async function trimTiles(cache) {
  const keys = await cache.keys();
  const extra = keys.length - MAX_TILES;
  for (let i = 0; i < extra; i++) await cache.delete(keys[i]); // oldest first
}

async function tileHandler(req) {
  const cache = await caches.open(TILE_CACHE);
  const key = tileKey(req.url);
  const hit = await cache.match(key);
  if (hit) return hit;
  try {
    const res = await fetchTile(req.url);
    if (usable(res) && await putSafe(cache, key, res.clone())) trimTiles(cache);
    return res;
  } catch (err) {
    return new Response(BLANK_TILE, { status: 200, headers: { 'Content-Type': 'image/png' } });
  }
}

async function dataNetworkFirst(req) {
  const cache = await caches.open(DATA_CACHE);
  try { const res = await fetchWithTimeout(req, 12000); if (res && res.ok) await putSafe(cache, req, res.clone()); return res; }
  catch (err) { const hit = await cache.match(req); return hit || Response.error(); }
}
async function dataCacheFirst(req) {
  const cache = await caches.open(DATA_CACHE); const hit = await cache.match(req); if (hit) return hit;
  try { const res = await fetch(req); if (usable(res)) await putSafe(cache, req, res.clone()); return res; } catch (err) { return Response.error(); }
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (req.mode === 'navigate' && url.origin === self.location.origin) event.respondWith(networkFirstNavigation(req));
  else if (isTile(url)) event.respondWith(tileHandler(req));
  else if (NETWORK_FIRST.includes(url.hostname)) event.respondWith(dataNetworkFirst(req));
  else if (CACHE_FIRST.includes(url.hostname)) event.respondWith(dataCacheFirst(req));
  else if (url.origin === self.location.origin || STATIC_HOSTS.includes(url.hostname)) event.respondWith(cacheFirstWithRefresh(req));
});

// ---- Messages from the page ----
async function cacheTiles(urls, port) {
  const cache = await caches.open(TILE_CACHE);
  const list = Array.from(new Set(urls.map(tileKey))).filter(u => {
    try { return isTile(new URL(u)); } catch (e) { return false; }
  }).slice(0, MAX_REQUEST_TILES);
  let done = 0, failed = 0, i = 0;
  const total = list.length;
  const post = m => { if (port) port.postMessage(m); };
  post({ type: 'PROGRESS', done, failed, total });
  // Two at a time: a small, one-off download that stays well inside the OpenTopoMap usage policy.
  async function worker() {
    while (i < list.length) {
      const u = list[i++];
      try {
        if (!(await cache.match(u))) {
          const res = await fetchTile(u);
          if (!(usable(res) && await putSafe(cache, u, res))) failed++;
        }
      } catch (err) { failed++; }
      done++;
      post({ type: 'PROGRESS', done, failed, total });
    }
  }
  await Promise.all([worker(), worker()]);
  await trimTiles(cache);
  post({ type: 'DONE', done, failed, total });
}

async function reportStatus(port) {
  const shell = await caches.open(SHELL_CACHE);
  const tiles = await caches.open(TILE_CACHE);
  const pageSaved = !!(await shell.match('./'));
  const tileCount = (await tiles.keys()).length;
  if (port) port.postMessage({ type: 'STATUS', pageSaved, tileCount, maxTiles: MAX_TILES, version: VERSION, appVersion: APP_VERSION });
}

self.addEventListener('message', event => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];
  if (data.type === 'CACHE_TILES' && Array.isArray(data.urls)) {
    event.waitUntil(cacheTiles(data.urls, port));
  } else if (data.type === 'CLEAR_TILES') {
    event.waitUntil(caches.delete(TILE_CACHE).then(() => { if (port) port.postMessage({ type: 'CLEARED' }); }));
  } else if (data.type === 'STATUS') {
    event.waitUntil(reportStatus(port));
  } else if (data.type === 'CACHE_PAGE') {
    event.waitUntil((async () => {
      try {
        const cache = await caches.open(SHELL_CACHE);
        const res = await fetch('./', { cache: 'reload' });
        if (res && res.ok) await cache.put('./', res);
      } catch (err) { /* offline: nothing to save right now */ }
      if (port) port.postMessage({ type: 'PAGE_SAVED' });
    })());
  }
});
