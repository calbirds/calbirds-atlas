// CA Bird Atlas service worker — offline cache for the app shell,
// blockinfo, statewide data files, and map tiles.
//
// Strategy:
//  - On install, precache the app shell so a hard reload while offline
//    still boots the app.
//  - At runtime, cache-first for known cacheable URLs (tiles, blockinfo,
//    data JSON, manifest, navigations) with a background revalidate so
//    online users get fresh data without blocking.
//  - The page also drives prefetch via postMessage({ type:'prefetch', urls }).

const RUNTIME_CACHE = 'atlas-runtime-v4';
const MAX_ENTRIES = 2500;

// App shell — precached on install so the page boots without network.
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './data/block_names.json',
  './data/CA_county_lines_lo.json',
  './data/CA_county_lines_hi.json',
  './data/ca_bba_blocks_light.geojson',
  './data/ca_hotspots_compact.json',
  './app.js?v=3',
  './vendor/leaflet-1.9.4/leaflet.css',
  './vendor/leaflet-1.9.4/leaflet.js',
  './vendor/maplibre-gl-5.24.1/maplibre-gl-csp.js',
  './vendor/leaflet-maplibre-gl-0.1.4.js',
];

const TILE_HOSTS = new Set([
  'geowebcache.ornith.cornell.edu',
  'tile.openstreetmap.org',
  'a.tile.openstreetmap.org',
  'b.tile.openstreetmap.org',
  'c.tile.openstreetmap.org',
  'server.arcgisonline.com',
]);

// Same-origin paths the SW should cache at runtime.
const CACHEABLE_PATH_PREFIXES = ['/data/', '/vendor/'];
const CACHEABLE_EXACT_PATHS = new Set([
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/app.js',
  '/api/zeroblocks',
  '/api/nearbyblocks',
]);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(RUNTIME_CACHE);
      // Use no-cache reload so we don't fill the cache from the HTTP cache.
      await Promise.all(APP_SHELL.map(async (u) => {
        try {
          const req = new Request(u, { cache: 'reload' });
          const res = await fetch(req, { mode: u.startsWith('http') ? 'cors' : 'same-origin' });
          if (res.ok) await cache.put(u, res.clone());
        } catch (_) { /* best-effort */ }
      }));
    } catch (_) {}
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((n) => n.startsWith('atlas-runtime-') && n !== RUNTIME_CACHE)
        .map((n) => caches.delete(n))
    );
    await self.clients.claim();
  })());
});

function isCacheable(url, req) {
  if (req && req.mode === 'navigate') return true;
  if (TILE_HOSTS.has(url.host)) return true;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname === '/api/blockinfo' && url.searchParams.has('code')) return true;
  if (CACHEABLE_EXACT_PATHS.has(url.pathname)) return true;
  if (CACHEABLE_PATH_PREFIXES.some((p) => url.pathname.startsWith(p))) return true;
  return false;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (!isCacheable(url, req)) return;
  if (req.mode === 'navigate') {
    event.respondWith(navigationHandler(req));
    return;
  }
  event.respondWith(cacheFirst(req));
});

async function navigationHandler(req) {
  // Network-first for navigations so users get updates while online; fall
  // back to the precached index when offline.
  const cache = await caches.open(RUNTIME_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put('./index.html', res.clone()).catch(() => {});
    return res;
  } catch (_) {
    const cached = (await cache.match(req)) || (await cache.match('./index.html')) || (await cache.match('./'));
    if (cached) return cached;
    return new Response('Offline and app shell is not cached yet.', { status: 503, statusText: 'Offline' });
  }
}

// Cross-origin tiles are fetched in CORS mode (all tile hosts send Access-Control-Allow-Origin: *) so the worker can
// see the real status and cache only good answers; opaque responses (unknown status, counted as several MB each
// against the storage quota) are never stored.
function upstream(req) {
  const url = new URL(req.url);
  if (url.origin === self.location.origin) return fetch(req);
  return fetch(new Request(req.url, { mode: 'cors', credentials: 'omit' })).catch(() => fetch(req));
}

async function cacheFirst(req) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(req);
  if (cached) {
    // Background revalidate (fire-and-forget) so online users get fresh data
    // without blocking the response.
    revalidate(req, cache);
    return cached;
  }
  try {
    const res = await upstream(req);
    if (res.ok) {
      const clone = res.clone();
      cache.put(req, clone).then(() => enforceQuota(cache)).catch(() => {});
    }
    return res;
  } catch (err) {
    if (cached) return cached;
    return new Response('Offline and no cached copy', { status: 503, statusText: 'Offline' });
  }
}

async function revalidate(req, cache) {
  try {
    const res = await upstream(req);
    if (res.ok) {
      await cache.put(req, res.clone());
      await enforceQuota(cache);
    }
  } catch (_) {
    // Offline revalidation — keep the existing cache entry.
  }
}

async function enforceQuota(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_ENTRIES) return;
  // Cache.keys() returns entries in insertion order. Delete the oldest first.
  const overflow = keys.length - MAX_ENTRIES;
  for (let i = 0; i < overflow; i++) {
    try { await cache.delete(keys[i]); } catch (_) {}
  }
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'prefetch' && Array.isArray(data.urls)) {
    event.waitUntil(prefetchUrls(data.urls, data.concurrency || 4, event.source));
  } else if (data.type === 'cache-stats') {
    event.waitUntil(reportStats(event.source));
  } else if (data.type === 'clear-cache') {
    event.waitUntil(caches.delete(RUNTIME_CACHE));
  }
});

async function prefetchUrls(urls, concurrency, source) {
  const cache = await caches.open(RUNTIME_CACHE);
  let cursor = 0;
  let done = 0;
  let failed = 0;

  async function worker() {
    while (cursor < urls.length) {
      const url = urls[cursor++];
      try {
        const cached = await cache.match(url);
        if (cached) { done++; continue; }
        let host;
        try { host = new URL(url).host; } catch (_) { failed++; continue; }
        const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
        if (res.ok) {
          await cache.put(url, res.clone());
          done++;
        } else {
          failed++;
        }
      } catch (_) {
        failed++;
      }
      if (source && (done + failed) % 8 === 0) {
        source.postMessage({ type: 'prefetch-progress', done, failed, total: urls.length });
      }
    }
  }

  const workers = Array.from({ length: Math.max(1, concurrency) }, worker);
  await Promise.all(workers);
  await enforceQuota(cache);
  if (source) source.postMessage({ type: 'prefetch-done', done, failed, total: urls.length });
}

async function reportStats(source) {
  if (!source) return;
  try {
    const cache = await caches.open(RUNTIME_CACHE);
    const keys = await cache.keys();
    source.postMessage({ type: 'cache-stats', entries: keys.length, max: MAX_ENTRIES });
  } catch (_) {
    source.postMessage({ type: 'cache-stats', entries: 0, max: MAX_ENTRIES });
  }
}
