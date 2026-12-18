// CA Bird Atlas field app (was inline in index.html; external so the CSP can drop 'unsafe-inline')
  // ── CONFIG ────────────────────────────────────────────────────
  const GWC_BASE = 'https://geowebcache.ornith.cornell.edu/ebird/gmaps';
  const GWC_LAYER = 'BBA_CA_EFFORT_MAP';
  const PROJ_PERIOD = 'EBIRD_ATL_CA_2026';
  const CQL = encodeURIComponent(
    `year_period='all' and month_period='all' and proj_period_id='${PROJ_PERIOD}'`
  );
  function gwcTileUrl(style) {
    return `${GWC_BASE}?layers=${GWC_LAYER}&format=image/png&styles=${style}&zoom={z}&x={x}&y={y}&CQL_FILTER=${CQL}`;
  }

  // ── OFFLINE / NETWORK STATUS ──────────────────────────────────
  // Two signals: navigator.onLine (cheap but lies on captive portals / dead
  // cell) and consecutive network-fetch failures (truthful when the lie
  // happens). Either flips the banner on; both must clear to flip it off.
  let consecutiveFetchFails = 0;
  const NET_FAIL_THRESHOLD = 2;
  function showNetBanner(text) {
    const el = document.getElementById('netBanner');
    const txt = document.getElementById('netBannerText');
    if (txt && text) txt.textContent = text;
    if (el) el.hidden = false;
  }
  function hideNetBanner() {
    const el = document.getElementById('netBanner');
    if (el) el.hidden = true;
  }
  function syncNetBanner() {
    const offline = (navigator.onLine === false) || consecutiveFetchFails >= NET_FAIL_THRESHOLD;
    if (offline) {
      const text = navigator.onLine === false
        ? 'Offline — using cached data'
        : 'Network spotty — using cached data';
      showNetBanner(text);
    } else {
      hideNetBanner();
    }
  }
  function noteFetchSuccess() {
    if (consecutiveFetchFails !== 0) {
      consecutiveFetchFails = 0;
      syncNetBanner();
    }
  }
  function noteFetchFailure() {
    consecutiveFetchFails += 1;
    syncNetBanner();
  }
  window.addEventListener('online',  syncNetBanner);
  window.addEventListener('offline', syncNetBanner);
  // Initial sync on load (e.g. PWA launched while offline).
  syncNetBanner();

  // ── CACHED FETCH (Cache API + network fallback) ───────────────
  // Bump the cache name when API response shapes change so users with stale
  // browser caches re-fetch (e.g. tighter zero-effort filter in v3).
  const ATLAS_CACHE = 'atlas-data-v3';
  const ATLAS_CACHE_TTL = 24 * 3600 * 1000; // 1 day client-side
  const atlasInFlightFetches = new Map();

  function showMapFetchLoader(text = 'Loading map data…') {
    const loader = document.getElementById('mapFetchLoader');
    const label = document.getElementById('mapFetchLoaderText');
    if (label) label.textContent = text;
    if (loader) loader.hidden = false;
  }

  function hideMapFetchLoader() {
    const loader = document.getElementById('mapFetchLoader');
    if (loader) loader.hidden = true;
  }

  function normalizeCachedFetchArgs(timeoutOrOptions, maybeOptions) {
    if (typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null) {
      return { timeoutMs: 15000, options: timeoutOrOptions };
    }
    return { timeoutMs: timeoutOrOptions, options: maybeOptions || {} };
  }

  function getCachedFetchConfig(url, options = {}) {
    return {
      cacheName: options.cacheName || ATLAS_CACHE,
      cacheKey: options.cacheKey || url,
      ttlMs: Number.isFinite(options.ttlMs) ? options.ttlMs : ATLAS_CACHE_TTL,
    };
  }

  async function getFreshCachedResponse(cacheName, cacheKey, ttlMs) {
    if (!('caches' in window)) return null;
    try {
      const cache = await caches.open(cacheName);
      const cached = await cache.match(cacheKey);
      if (!cached) return null;
      const ts = Number(cached.headers.get('x-atlas-cached') || 0);
      if (!ts || Date.now() - ts >= ttlMs) return null;
      return cached;
    } catch (e) {
      return null;
    }
  }

  // Any cached copy, regardless of TTL — used as offline fallback when the
  // network fetch fails so reloads out of cell range keep showing data.
  async function getAnyCachedResponse(cacheName, cacheKey) {
    if (!('caches' in window)) return null;
    try {
      const cache = await caches.open(cacheName);
      return (await cache.match(cacheKey)) || null;
    } catch (e) {
      return null;
    }
  }

  async function hasFreshCacheEntry(cacheName, cacheKey, ttlMs) {
    return Boolean(await getFreshCachedResponse(cacheName, cacheKey, ttlMs));
  }

  async function cachedFetch(url, timeoutOrOptions = 15000, maybeOptions = {}) {
    const { timeoutMs, options } = normalizeCachedFetchArgs(timeoutOrOptions, maybeOptions);
    const { cacheName, cacheKey, ttlMs } = getCachedFetchConfig(url, options);
    const cached = await getFreshCachedResponse(cacheName, cacheKey, ttlMs);
    if (cached) return cached.json();

    const inFlightKey = `${cacheName}::${cacheKey}`;
    if (atlasInFlightFetches.has(inFlightKey)) return atlasInFlightFetches.get(inFlightKey);

    const requestPromise = (async () => {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetch(url, { signal: controller.signal });
      } catch (e) {
        noteFetchFailure();
        const stale = await getAnyCachedResponse(cacheName, cacheKey);
        if (stale) return stale.json();
        throw e;
      } finally {
        clearTimeout(tid);
      }
      if (!res.ok) {
        noteFetchFailure();
        const stale = await getAnyCachedResponse(cacheName, cacheKey);
        if (stale) return stale.json();
        throw new Error(`HTTP ${res.status}`);
      }
      noteFetchSuccess();
      if ('caches' in window) {
        try {
          const cache = await caches.open(cacheName);
          const body = await res.clone().blob();
          const headers = new Headers({ 'Content-Type': 'application/json', 'x-atlas-cached': String(Date.now()) });
          await cache.put(cacheKey, new Response(body, { headers }));
        } catch (e) { /* cache write failed, ok */ }
      }
      return res.json();
    })();

    atlasInFlightFetches.set(inFlightKey, requestPromise);
    try {
      return await requestPromise;
    } finally {
      if (atlasInFlightFetches.get(inFlightKey) === requestPromise) {
        atlasInFlightFetches.delete(inFlightKey);
      }
    }
  }

  // ── MAP INIT ──────────────────────────────────────────────────
  const map = L.map('mapEl', {
    center: [37.5, -119.5],
    zoom: 6,
    zoomControl: false,
    attributionControl: true,
    preferCanvas: true,
  });

  L.control.scale({ imperial: true, metric: true, position: 'bottomleft', maxWidth: 100 }).addTo(map);

  // Create dedicated panes so effort is always beneath block lines
  map.createPane('effortPane').style.zIndex = 350;
  map.createPane('blocksPane').style.zIndex = 380;
  map.createPane('hotspotPane').style.zIndex = 640;
  map.createPane('zeroEffortPane').style.zIndex = 410;
  // User-location pane: above hotspots (640) and tooltips (650), below popups (700).
  map.createPane('locationPane').style.zIndex = 670;
  map.getPane('locationPane').style.pointerEvents = 'none';

  // ── BASEMAPS ──────────────────────────────────────────────────
  maplibregl.setWorkerUrl('vendor/maplibre-gl-5.24.1/maplibre-gl-csp-worker.js');
  const basemaps = {
    light: L.maplibreGL({
      style: 'https://tiles.openfreemap.org/styles/positron',
      attributionControl: {
        customAttribution: '<a href="https://openfreemap.org/" target="_blank" rel="noopener noreferrer">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener noreferrer">&copy; OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>',
      },
    }),
    osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      referrerPolicy: 'strict-origin',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
    }),
    'esri-sat': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 19,
      attribution: 'Powered by <a href="https://www.esri.com/" target="_blank" rel="noopener noreferrer">Esri</a> &mdash; Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community',
    }),
  };

  let currentBase = 'light';
  basemaps.light.addTo(map);

  // ── EBIRD OVERLAY LAYERS ──────────────────────────────────────
  let effortLayer = null;
  let blockLayer = null;
  let hotspotLayer = null;
  let zeroEffortLayer = null;
  let overlayOpacity = 0.70;
  const hotspotRenderer = L.canvas({ padding: 0.25, pane: 'hotspotPane' });

  function addEffortLayer(style) {
    if (effortLayer) { map.removeLayer(effortLayer); effortLayer = null; }
    if (!style) return;
    effortLayer = L.tileLayer(gwcTileUrl(style), {
      pane: 'effortPane',
      opacity: overlayOpacity,
      attribution: '© <a href="https://ebird.org/atlascalifornia">eBird/Cornell Lab</a>',
    }).addTo(map);
  }

  function addBlockLayer() {
    if (blockLayer) return;
    blockLayer = L.tileLayer(gwcTileUrl('bba_block_status'), {
      pane: 'blocksPane',
      opacity: 0.85,
      attribution: '© <a href="https://ebird.org/atlascalifornia">eBird/Cornell Lab</a>',
    }).addTo(map);
  }

  function removeBlockLayer() {
    if (!blockLayer) return;
    map.removeLayer(blockLayer);
    blockLayer = null;
  }

  const BLOCK_DETAIL_MIN_ZOOM = 8;

  // ── HOTSPOTS (viewport-based points) ─────────────────────────
  let hotspotEnabled = true;
  const HOTSPOT_MIN_ZOOM = 10;
  const HOTSPOT_PAD = 0.15;
  let hotspotRows = null;
  let hotspotRowsPromise = null;
  let hotspotCountRenderToken = 0;
  // Capped LRU-ish cache for per-block hotspot counts to bound memory on long sessions.
  const HOTSPOT_COUNT_CACHE_MAX = 500;
  const hotspotCountByBlockCode = new Map();
  function cacheHotspotCount(code, count) {
    if (hotspotCountByBlockCode.has(code)) hotspotCountByBlockCode.delete(code);
    hotspotCountByBlockCode.set(code, count);
    if (hotspotCountByBlockCode.size > HOTSPOT_COUNT_CACHE_MAX) {
      const oldest = hotspotCountByBlockCode.keys().next().value;
      if (oldest !== undefined) hotspotCountByBlockCode.delete(oldest);
    }
  }

  function hotspotRadius(species) {
    const count = Number(species) || 0;
    if (count < 50) return 3;
    if (count < 100) return 4.5;
    if (count <= 200) return 6;
    return 7.5;
  }

  function hotspotOpacityStyle() {
    return {
      opacity: Math.max(0.72, Math.min(0.95, overlayOpacity * 1.15)),
      fillOpacity: 0,
    };
  }

  function buildHotspotPopup(row) {
    const [_lat, _lng, species, locId, locName] = row;
    const hotspotUrl = /^[A-Za-z0-9]+$/.test(locId) ? `https://ebird.org/hotspot/${locId}` : '';
    const hotspotLabel = escHtml(locName || locId || 'Hotspot');
    const titleHtml = hotspotUrl
      ? `<a class="ebird-link" style="font-weight:700;color:#0f172a;text-decoration:none" href="${hotspotUrl}" target="_blank" rel="noopener noreferrer">${hotspotLabel} ↗</a>`
      : hotspotLabel;
    return `
      <div class="hotspot-popup-body">
        <div class="hotspot-popup-title">${titleHtml}</div>
        <div class="hotspot-popup-meta">${formatNum(species, 0)} species all-time</div>
      </div>
    `;
  }

  function createHotspotMarker(row) {
    const [lat, lng, species] = row;
    const marker = L.circleMarker([lat, lng], {
      pane: 'hotspotPane',
      renderer: hotspotRenderer,
      bubblingMouseEvents: false,
      radius: hotspotRadius(species),
      color: '#64748b',
      fill: false,
      weight: 1.6,
      ...hotspotOpacityStyle(),
    });
    marker.bindPopup(buildHotspotPopup(row), { className: 'hotspot-popup', autoPanPadding: [12, 12] });
    marker.on('click', () => {
      fetchAndShowBlock(lat, lng, false);
    });
    return marker;
  }

  // ── FIRST-BLOCK GATE ─────────────────────────────────────────
  // On a slow connection every download shares the same bandwidth. The big
  // extras (hotspots, detailed county lines, the offline cache) wait until the
  // user's first block is on screen, the app is not looking for a location,
  // or 10 s have passed, whichever comes first.
  let openFirstBlockGate;
  const firstBlockGate = new Promise((resolve) => { openFirstBlockGate = resolve; });
  setTimeout(() => openFirstBlockGate(), 10000);

  async function ensureHotspotRows() {
    if (hotspotRows) return hotspotRows;
    await firstBlockGate;
    if (hotspotRows) return hotspotRows;
    if (!hotspotRowsPromise) {
      hotspotRowsPromise = cachedFetch('./data/ca_hotspots_compact.json', 30000).then((data) => {
        hotspotRows = Array.isArray(data) ? data : [];
        return hotspotRows;
      }).catch((err) => {
        hotspotRowsPromise = null;
        throw err;
      });
    }
    return hotspotRowsPromise;
  }

  function ringContainsPoint(point, ring) {
    if (!Array.isArray(ring) || ring.length < 4) return false;
    const [x, y] = point;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = Array.isArray(ring[i]) ? ring[i] : [];
      const [xj, yj] = Array.isArray(ring[j]) ? ring[j] : [];
      if (![xi, yi, xj, yj].every(Number.isFinite)) continue;
      const intersects = ((yi > y) !== (yj > y))
        && (x < (((xj - xi) * (y - yi)) / (yj - yi)) + xi);
      if (intersects) inside = !inside;
    }
    return inside;
  }

  function polygonContainsPoint(point, polygonCoords) {
    if (!Array.isArray(polygonCoords) || polygonCoords.length === 0) return false;
    if (!ringContainsPoint(point, polygonCoords[0])) return false;
    for (let i = 1; i < polygonCoords.length; i++) {
      if (ringContainsPoint(point, polygonCoords[i])) return false;
    }
    return true;
  }

  function geometryContainsLatLng(geometry, lat, lng) {
    if (!geometry || !Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    const point = [lng, lat];
    if (geometry.type === 'Polygon') return polygonContainsPoint(point, geometry.coordinates);
    if (geometry.type === 'MultiPolygon') {
      return (geometry.coordinates || []).some((polygonCoords) => polygonContainsPoint(point, polygonCoords));
    }
    return false;
  }

  function getGeometryBounds(geometry) {
    const bounds = {
      minLng: Infinity,
      minLat: Infinity,
      maxLng: -Infinity,
      maxLat: -Infinity,
    };

    function extendRing(ring) {
      for (const coord of ring || []) {
        const [lng, lat] = Array.isArray(coord) ? coord : [];
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        if (lng < bounds.minLng) bounds.minLng = lng;
        if (lng > bounds.maxLng) bounds.maxLng = lng;
        if (lat < bounds.minLat) bounds.minLat = lat;
        if (lat > bounds.maxLat) bounds.maxLat = lat;
      }
    }

    if (!geometry) return null;
    if (geometry.type === 'Polygon') {
      for (const ring of geometry.coordinates || []) extendRing(ring);
    } else if (geometry.type === 'MultiPolygon') {
      for (const polygonCoords of geometry.coordinates || []) {
        for (const ring of polygonCoords || []) extendRing(ring);
      }
    } else {
      return null;
    }

    if (![bounds.minLng, bounds.minLat, bounds.maxLng, bounds.maxLat].every(Number.isFinite)) return null;
    return bounds;
  }

  function countHotspotsInGeometry(rows, geometry) {
    const bounds = getGeometryBounds(geometry);
    if (!bounds) return 0;

    let count = 0;
    for (const row of rows || []) {
      const [lat, lng] = row;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      if (lng < bounds.minLng || lng > bounds.maxLng || lat < bounds.minLat || lat > bounds.maxLat) continue;
      if (geometryContainsLatLng(geometry, lat, lng)) count += 1;
    }
    return count;
  }

  function renderHotspotCountTile(count = null, state = 'ready') {
    const tileEl = document.getElementById('hotspotCountTile');
    if (!tileEl) return;
    if (state === 'loading') {
      tileEl.innerHTML = '<div class="stat-label">eBird Hotspots</div><div class="stat-value">…</div><div class="stat-subvalue">Counting in block</div>';
      return;
    }
    if (state === 'error') {
      tileEl.innerHTML = '<div class="stat-label">eBird Hotspots</div><div class="stat-value">—</div><div class="stat-subvalue">Count unavailable</div>';
      return;
    }
    tileEl.innerHTML = `<div class="stat-label">eBird Hotspots</div><div class="stat-value">${formatNum(count, 0)}</div><div class="stat-subvalue">in block</div>`;
  }

  async function updateBlockHotspotTile(blockCode, geometry) {
    const renderToken = ++hotspotCountRenderToken;
    const code = /^[A-Za-z0-9]+$/.test(blockCode || '') ? blockCode : '';
    if (!code || !geometry) {
      renderHotspotCountTile(null, 'error');
      return;
    }

    if (hotspotCountByBlockCode.has(code)) {
      renderHotspotCountTile(hotspotCountByBlockCode.get(code));
      return;
    }

    renderHotspotCountTile(null, 'loading');
    try {
      const rows = await ensureHotspotRows();
      if (renderToken !== hotspotCountRenderToken || currentBlockCode !== code) return;
      const count = countHotspotsInGeometry(rows, geometry);
      cacheHotspotCount(code, count);
      renderHotspotCountTile(count);
    } catch (e) {
      if (renderToken !== hotspotCountRenderToken || currentBlockCode !== code) return;
      console.warn('Hotspot count failed:', e.message);
      renderHotspotCountTile(null, 'error');
    }
  }

  function rebuildHotspotLayer(rows) {
    if (hotspotLayer && map.hasLayer(hotspotLayer)) map.removeLayer(hotspotLayer);
    hotspotLayer = null;
    if (!rows.length) return;
    hotspotLayer = L.layerGroup(rows.map(createHotspotMarker));
    if (hotspotEnabled && map.getZoom() >= HOTSPOT_MIN_ZOOM) hotspotLayer.addTo(map);
  }

  async function updateHotspotVisibility() {
    if (!hotspotEnabled || map.getZoom() < HOTSPOT_MIN_ZOOM) {
      if (hotspotLayer && map.hasLayer(hotspotLayer)) map.removeLayer(hotspotLayer);
      return;
    }

    try {
      const rows = await ensureHotspotRows();
      if (!hotspotEnabled || map.getZoom() < HOTSPOT_MIN_ZOOM) return;

      const bounds = map.getBounds().pad(HOTSPOT_PAD);
      const south = bounds.getSouth();
      const north = bounds.getNorth();
      const west = bounds.getWest();
      const east = bounds.getEast();
      const visibleRows = rows.filter(([lat, lng]) => lat >= south && lat <= north && lng >= west && lng <= east);
      rebuildHotspotLayer(visibleRows);
    } catch (e) {
      console.warn('Hotspot load failed:', e.message);
      if (hotspotLayer && map.hasLayer(hotspotLayer)) map.removeLayer(hotspotLayer);
      hotspotLayer = null;
    }
  }

  function addHotspotLayer() {
    hotspotEnabled = true;
    updateHotspotVisibility();
  }

  function removeHotspotLayer() {
    hotspotEnabled = false;
    if (hotspotLayer && map.hasLayer(hotspotLayer)) map.removeLayer(hotspotLayer);
  }

  // ── NEARBY ZERO-EFFORT ───────────────────────────────────────
  // Renders zero-effort blocks client-side by intersecting the cached
  // statewide /api/zeroblocks code list with local block geometry from
  // ca_bba_blocks_light.geojson. No per-tile WFS calls; pans are instant.
  let zeroEffortEnabled = false;
  const ZERO_EFFORT_MIN_ZOOM = BLOCK_DETAIL_MIN_ZOOM;
  const ZERO_EFFORT_AUTO_COUNTY_MAX_BLOCKS = 500;
  const ZERO_VIEWPORT_BUFFER_PAD = 0.45;
  let zeroFetchInFlight  = false;
  let zeroFetchQueued    = false;  // viewport changed during an in-flight build
  let zeroViewportFeatureMap = new Map();
  let zeroCountyFeatureMap   = new Map();
  let zeroCountyFeatureCache = new Map();
  let zeroCountyLoadToken    = 0;
  let activeZeroCounty       = '';
  let zeroBlockCodeSet       = null;
  let zeroBlockCodePromise   = null;
  let microBlockFeatureMap   = null;
  let microBlockFeaturePromise = null;
  let zeroLastFetchFailed = false;

  function getZeroFeatureCount() {
    const codes = new Set(zeroViewportFeatureMap.keys());
    for (const code of zeroCountyFeatureMap.keys()) codes.add(code);
    return codes.size;
  }

  function getCombinedZeroEffortFeatures() {
    const featuresByCode = new Map(zeroViewportFeatureMap);
    for (const [code, feature] of zeroCountyFeatureMap) {
      if (!featuresByCode.has(code)) featuresByCode.set(code, feature);
    }
    return Array.from(featuresByCode.values());
  }

  function featureMapFromFeatures(features) {
    const mapByCode = new Map();
    for (const feature of features || []) {
      const code = feature?.properties?.block_code || feature?.id;
      if (code) mapByCode.set(code, feature);
    }
    return mapByCode;
  }

  function updateZeroLegendText() {
    const el = document.getElementById('zeroLegendText');
    if (!el) return;
    updateProgressBubble();
    if (!zeroEffortEnabled) { el.textContent = 'Zero effort (off)'; return; }
    if (map.getZoom() < ZERO_EFFORT_MIN_ZOOM) {
      el.textContent = 'Zero effort — zoom in';
      return;
    }
    const n = getZeroFeatureCount();
    if (zeroFetchInFlight && n === 0) {
      el.textContent = 'Zero effort · loading\u2026';
    } else if (zeroLastFetchFailed && n === 0) {
      el.textContent = 'Zero effort · unavailable';
    } else if (n > 0) {
      el.textContent = 'Zero effort · ' + n + ' nearby';
    } else {
      el.textContent = 'Zero effort · none found';
    }
  }

  function updateProgressBubble() {
    const bubbleEl = document.getElementById('mapProgressBubble');
    const valueEl = document.getElementById('progressBubbleValue');
    const pctEl = document.getElementById('progressBubblePct');
    if (!bubbleEl || !valueEl) return;

    const stateTotal = countyCoverageByName?.stateTotal || 0;
    const stateZeroTotal = countyCoverageByName?.stateZeroTotal;
    if (!stateTotal) {
      bubbleEl.hidden = true;
      return;
    }

    bubbleEl.hidden = false;
    if (Number.isFinite(stateZeroTotal)) {
      const blocksWithData = Math.max(0, stateTotal - stateZeroTotal);
      valueEl.textContent = `${formatNum(blocksWithData, 0)} / ${formatNum(stateTotal, 0)}`;
      if (pctEl) pctEl.textContent = `${formatPercent(blocksWithData, stateTotal)} with data`;
    } else {
      valueEl.textContent = `… / ${formatNum(stateTotal, 0)}`;
      if (pctEl) pctEl.textContent = '… with data';
    }
  }

  async function ensureZeroBlockCodeSet() {
    if (zeroBlockCodeSet) return zeroBlockCodeSet;
    if (!zeroBlockCodePromise) {
      zeroBlockCodePromise = (async () => {
        // Run both in parallel — the API fetch doesn't depend on block_names.
        const [, data] = await Promise.all([
          ensureBlockNames(),
          cachedFetch('/api/zeroblocks', 30000),
        ]);
        const codes = Array.isArray(data) ? data.filter((code) => /^[A-Za-z0-9]+$/.test(code)) : [];
        zeroBlockCodeSet = new Set(codes);
        let stateZeroTotal = zeroBlockCodeSet.size;

        if (codes.length === 10000) {
          try {
            const summary = await cachedFetch('/api/zeroblocks?summary=1', 30000);
            const total = Number(summary?.total);
            if (Number.isFinite(total) && total > stateZeroTotal) {
              stateZeroTotal = total;
            }
          } catch (_) { /* keep code-count fallback */ }
        }

        const zeroByCounty = {};
        for (const code of zeroBlockCodeSet) {
          const countyName = String(blockNames?.[code]?.[1] || '').trim();
          if (!countyName) continue;
          zeroByCounty[countyName] = (zeroByCounty[countyName] || 0) + 1;
        }
        if (countyCoverageByName) {
          countyCoverageByName.zeroByCounty = zeroByCounty;
          countyCoverageByName.stateZeroTotal = stateZeroTotal;
        }
        updateZeroLegendText();
        return zeroBlockCodeSet;
      })().catch((err) => {
        zeroBlockCodePromise = null;
        throw err;
      });
    }
    return zeroBlockCodePromise;
  }

  async function ensureMicroBlockFeatureMap() {
    if (microBlockFeatureMap) return microBlockFeatureMap;
    if (!microBlockFeaturePromise) {
      microBlockFeaturePromise = (async () => {
        const geojson = await cachedFetch('./data/ca_bba_blocks_light.geojson', 30000);
        microBlockFeatureMap = new Map();
        for (const feature of geojson.features || []) {
          const rawCode = feature?.properties?.blck_cd || feature?.properties?.block_code || '';
          const code = /^[A-Za-z0-9]+$/.test(rawCode) ? rawCode : '';
          if (!code || !feature.geometry) continue;
          // Pre-compute a bbox so viewport filtering is O(N) over numbers, not coords.
          const bbox = computeFeatureBBox(feature.geometry);
          microBlockFeatureMap.set(code, {
            type: 'Feature',
            id: code,
            properties: { block_code: code },
            geometry: feature.geometry,
            _bbox: bbox,
          });
        }
        return microBlockFeatureMap;
      })().catch((err) => {
        microBlockFeaturePromise = null;
        throw err;
      });
    }
    return microBlockFeaturePromise;
  }

  function computeFeatureBBox(geometry) {
    let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
    const visit = (coords) => {
      if (typeof coords[0] === 'number') {
        const [x, y] = coords;
        if (x < minLng) minLng = x;
        if (x > maxLng) maxLng = x;
        if (y < minLat) minLat = y;
        if (y > maxLat) maxLat = y;
        return;
      }
      for (const c of coords) visit(c);
    };
    if (geometry?.coordinates) visit(geometry.coordinates);
    if (!Number.isFinite(minLng)) return null;
    return { minLng, minLat, maxLng, maxLat };
  }

  async function loadCountyZeroEffortFeatures(county) {
    const countyName = String(county || '').trim();
    if (!countyName) return [];
    if (zeroCountyFeatureCache.has(countyName)) return zeroCountyFeatureCache.get(countyName);

    const total = countyCoverageByName?.totalByCounty?.[countyName] || 0;
    if (!total || total > ZERO_EFFORT_AUTO_COUNTY_MAX_BLOCKS) return [];

    const countyCodes = countyCoverageByName?.codesByCounty?.[countyName] || [];
    const [zeroCodes, featuresByCode] = await Promise.all([
      ensureZeroBlockCodeSet(),
      ensureMicroBlockFeatureMap(),
    ]);

    const features = [];
    for (const code of countyCodes) {
      if (!zeroCodes.has(code)) continue;
      const feature = featuresByCode.get(code);
      if (feature) features.push(feature);
    }
    zeroCountyFeatureCache.set(countyName, features);
    return features;
  }

  function clearActiveCountyZeroEffort() {
    zeroCountyLoadToken += 1;
    activeZeroCounty = '';
    if (zeroCountyFeatureMap.size === 0) return;
    zeroCountyFeatureMap = new Map();
    rebuildZeroEffortLayer();
  }

  async function maybeLoadActiveCountyZeroEffort(county) {
    if (!zeroEffortEnabled || map.getZoom() < ZERO_EFFORT_MIN_ZOOM) return;

    const countyName = String(county || '').trim();
    const total = countyCoverageByName?.totalByCounty?.[countyName] || 0;
    if (!countyName || !total || total > ZERO_EFFORT_AUTO_COUNTY_MAX_BLOCKS) {
      clearActiveCountyZeroEffort();
      return;
    }

    if (activeZeroCounty === countyName && zeroCountyFeatureCache.has(countyName)) {
      zeroCountyFeatureMap = featureMapFromFeatures(zeroCountyFeatureCache.get(countyName));
      rebuildZeroEffortLayer();
      return;
    }

    const loadToken = ++zeroCountyLoadToken;
    activeZeroCounty = countyName;
    zeroCountyFeatureMap = new Map();
    rebuildZeroEffortLayer();

    try {
      const features = await loadCountyZeroEffortFeatures(countyName);
      if (loadToken !== zeroCountyLoadToken || activeZeroCounty !== countyName) return;
      zeroCountyFeatureMap = featureMapFromFeatures(features);
      rebuildZeroEffortLayer();
    } catch (e) {
      if (loadToken !== zeroCountyLoadToken || activeZeroCounty !== countyName) return;
      console.warn('County zero-effort load failed:', e.message);
      zeroCountyFeatureMap = new Map();
      rebuildZeroEffortLayer();
    }
  }

  function rebuildZeroEffortLayer() {
    if (zeroEffortLayer) {
      if (map.hasLayer(zeroEffortLayer)) map.removeLayer(zeroEffortLayer);
      zeroEffortLayer = null;
    }
    const features = getCombinedZeroEffortFeatures();
    if (features.length === 0) { updateZeroLegendText(); return; }
    zeroEffortLayer = L.geoJSON({
      type: 'FeatureCollection',
      features,
    }, {
      pane: 'zeroEffortPane',
      style: { color: '#a855f7', weight: 1.5, opacity: overlayOpacity, fillOpacity: 0 },
      interactive: false,
    });
    if (zeroEffortEnabled && map.getZoom() >= ZERO_EFFORT_MIN_ZOOM) {
      zeroEffortLayer.addTo(map);
    }
    updateZeroLegendText();
  }

  async function fetchZeroEffortForViewport() {
    if (zeroFetchInFlight) { zeroFetchQueued = true; return; }
    if (map.getZoom() < ZERO_EFFORT_MIN_ZOOM) return;
    zeroFetchInFlight = true;
    zeroFetchQueued = false;
    zeroLastFetchFailed = false;
    updateZeroLegendText();

    // Show a loader only on first load while statewide code list / local
    // geometry are still being fetched. Subsequent pans are instant.
    const dataReady = Boolean(zeroBlockCodeSet) && Boolean(microBlockFeatureMap);
    let loaderShown = false;
    if (!dataReady) {
      loaderShown = true;
      showMapFetchLoader('Loading nearby blocks…');
    }

    try {
      const [zeroCodes, featuresByCode] = await Promise.all([
        ensureZeroBlockCodeSet(),
        ensureMicroBlockFeatureMap(),
      ]);

      const padded = map.getBounds().pad(ZERO_VIEWPORT_BUFFER_PAD);
      const south = padded.getSouth();
      const north = padded.getNorth();
      const west  = padded.getWest();
      const east  = padded.getEast();

      const featuresByCodeOut = new Map();
      for (const code of zeroCodes) {
        const feature = featuresByCode.get(code);
        if (!feature) continue;
        const b = feature._bbox;
        if (!b) continue;
        if (b.maxLat < south || b.minLat > north || b.maxLng < west || b.minLng > east) continue;
        featuresByCodeOut.set(code, feature);
      }
      zeroViewportFeatureMap = featuresByCodeOut;
      rebuildZeroEffortLayer();
    } catch (e) {
      zeroLastFetchFailed = true;
      console.warn('Zero effort viewport build failed:', e.message);
    } finally {
      if (loaderShown) hideMapFetchLoader();
      zeroFetchInFlight = false;
      updateZeroLegendText();
      if (zeroFetchQueued) {
        zeroFetchQueued = false;
        updateZeroEffortVisibility();
      }
    }
  }

  function updateZeroEffortVisibility() {
    if (!zeroEffortEnabled || map.getZoom() < ZERO_EFFORT_MIN_ZOOM) {
      hideMapFetchLoader();
      if (zeroEffortLayer && map.hasLayer(zeroEffortLayer)) map.removeLayer(zeroEffortLayer);
      updateZeroLegendText();
      return;
    }

    fetchZeroEffortForViewport();
  }

  function addZeroEffortLayer() {
    zeroEffortEnabled = true;
    // Kick off local geometry fetch in parallel with the statewide code list
    // so the first viewport build doesn't have to wait serially.
    ensureMicroBlockFeatureMap().catch((e) => console.warn('Micro block load failed:', e.message));
    maybeLoadActiveCountyZeroEffort(currentBlockCounty);
    updateZeroEffortVisibility();
  }

  function removeZeroEffortLayer() {
    zeroEffortEnabled = false;
    hideMapFetchLoader();
    if (zeroEffortLayer && map.hasLayer(zeroEffortLayer)) map.removeLayer(zeroEffortLayer);
    updateZeroLegendText();
  }

  map.on('moveend zoomend', () => {
    if (!zeroEffortEnabled) return;
    updateZeroEffortVisibility();
    maybeLoadActiveCountyZeroEffort(currentBlockCounty);
  });

  map.on('moveend zoomend', () => {
    if (!hotspotEnabled) return;
    updateHotspotVisibility();
  });

  const LAYER_NAMES = {
    bba_effort_hrs_diurnal:   'Diurnal\nhrs',
    bba_effort_hrs_nocturnal: 'Nocturnal\nhrs',
    bba_complete_checklists:  'Complete\nlists',
    bba_num_confirmed:        'Confirmed\nspp',
    bba_num_coded:            'Coded\nspp',
  };

  // Hardcoded legend entries per layer (light→dark, ascending value order)
  const LEGEND_DATA = {
    bba_effort_hrs_diurnal: [
      { color: '#ffffd9', label: '>0–5' },
      { color: '#c8e87a', label: '5–10' },
      { color: '#7ecba8', label: '10–15' },
      { color: '#42b0a8', label: '15–20' },
      { color: '#2a8c8a', label: '20–30' },
      { color: '#1a6278', label: '30–40' },
      { color: '#0d2e52', label: '40+' },
    ],
    bba_effort_hrs_nocturnal: [
      { color: '#ffffd9', label: '>0–0.5' },
      { color: '#c8e87a', label: '0.5–1' },
      { color: '#7ecba8', label: '1–1.5' },
      { color: '#42b0a8', label: '1.5–2' },
      { color: '#2a8c8a', label: '2–2.5' },
      { color: '#1a6278', label: '2.5–3' },
      { color: '#0d2e52', label: '3+' },
    ],
    bba_complete_checklists: [
      { color: '#ffffd9', label: '1–5' },
      { color: '#c8e87a', label: '5–10' },
      { color: '#7ecba8', label: '10–20' },
      { color: '#42b0a8', label: '20–30' },
      { color: '#2a8c8a', label: '30–50' },
      { color: '#1a6278', label: '50–100' },
      { color: '#0d2e52', label: '100+' },
    ],
    bba_num_confirmed: [
      { color: '#b3c8d8', label: '1–10' },
      { color: '#c8de78', label: '10–20' },
      { color: '#ffe44d', label: '20–30' },
      { color: '#ffac40', label: '30–40' },
      { color: '#f07020', label: '40–50' },
      { color: '#c83010', label: '50–60' },
      { color: '#7b0a0a', label: '60+' },
    ],
    bba_num_coded: [
      { color: '#b3c8d8', label: '1–10' },
      { color: '#c8de78', label: '10–20' },
      { color: '#ffe44d', label: '20–40' },
      { color: '#ffac40', label: '40–60' },
      { color: '#f07020', label: '60–80' },
      { color: '#c83010', label: '80–100' },
      { color: '#7b0a0a', label: '100+' },
    ],
  };

  // ── DATA PRELOADER ────────────────────────────────────────────
  async function preloadAppData() {
    const loader = document.getElementById('dataLoader');
    const results = await Promise.allSettled([
      cachedFetch('./data/block_names.json'),
      cachedFetch('./data/CA_county_lines_lo.json'),
    ]);
    if (results[0].status === 'fulfilled') blockNames = results[0].value;
    if (results[1].status === 'fulfilled') countyLinesLo = results[1].value;

    // Build county totals for the block info panel.
    // Don't clobber an existing object — `ensureZeroBlockCodeSet()` may have
    // already finished and populated `stateZeroTotal` / `zeroByCounty` via the
    // preload-fetched API response.
    if (blockNames && !countyCoverageByName) {
      countyCoverageByName = buildCountyCoverageFromBlockNames();
    }
    updateZeroLegendText();

    // Prime statewide zero-effort counts for legend totals.
    ensureZeroBlockCodeSet().catch((e) => {
      console.warn('Statewide zero-block count load failed:', e.message);
      updateZeroLegendText();
    });

    // Activate layers now that data is available
    updateZeroEffortVisibility();
    updateHotspotVisibility();
    updateCountyVisibility();

    // Fade out loader
    if (loader) loader.classList.add('done');
    setTimeout(() => loader?.remove(), 400);
  }

  // Add default layers
  addEffortLayer('bba_effort_hrs_diurnal');
  updateLegend('bba_effort_hrs_diurnal');
  addBlockLayer();
  zeroEffortEnabled = true;
  map.whenReady(() => {
    // Set a hard timeout - loader MUST disappear after 10 seconds
    const hardTimeout = setTimeout(() => {
      console.warn('Data preload timeout - forcing loader to finish');
      const loader = document.getElementById('dataLoader');
      if (loader && !loader.classList.contains('done')) {
        loader.classList.add('done');
        setTimeout(() => loader?.remove(), 400);
      }
    }, 10000);

    preloadAppData()
      .then(() => clearTimeout(hardTimeout))
      .catch((err) => {
        clearTimeout(hardTimeout);
        console.error('Data preload failed:', err);
        // Ensure loader finishes even if data fails
        const loader = document.getElementById('dataLoader');
        if (loader) {
          loader.classList.add('done');
          setTimeout(() => loader?.remove(), 400);
        }
      });
  });

  // ── SERVICE WORKER REGISTRATION ───────────────────────────
  // The SW caches blockinfo + tile responses so Field Mode prefetch and
  // ordinary panning both build up an offline working set.
  let swController = null;
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', async () => {
      // Its install downloads the app's data files for offline use: start it
      // only once the first block is on screen.
      await firstBlockGate;
      navigator.serviceWorker.register('/sw.js').then((reg) => {
        swController = navigator.serviceWorker.controller || (reg.active);
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          swController = navigator.serviceWorker.controller;
        });
      }).catch((e) => console.warn('SW registration failed:', e.message));

      navigator.serviceWorker.addEventListener('message', (event) => {
        const d = event.data || {};
        if (d.type === 'prefetch-progress' || d.type === 'prefetch-done') {
          onPrefetchProgress(d);
        }
      });
    });
  }
  function postToSW(message) {
    const target = navigator.serviceWorker?.controller;
    if (!target) return false;
    target.postMessage(message);
    return true;
  }

  // ── LOCATION TRACKING ─────────────────────────────────────
  let locMarker = null;
  let locAccCircle = null;
  let watchId = null;
  let firstFix = true;
  let lastFetchLat = null;
  let lastFetchLng = null;
  let lastKnownLat = null;
  let lastKnownLng = null;
  let currentBlockCode = null;
  let firstFixWatchdog = null;
  const LOC_PERM_KEY = 'atlas_loc_perm';
  const FIRST_FIX_WATCHDOG_MS = 12000;
  let lastFetchAcc = null;

  const locateBtn = document.getElementById('locateBtn');
  const locBanner = document.getElementById('locBanner');
  const locBannerText = document.getElementById('locBannerText');

  function setLocateBtnState(state) {
    if (!locateBtn) return;
    locateBtn.classList.toggle('tracking', state === 'tracking');
    locateBtn.classList.toggle('tracking-pending', state === 'pending');
  }

  function showLocBanner(text) {
    if (!locBanner) return;
    if (text && locBannerText) locBannerText.textContent = text;
    locBanner.hidden = false;
  }
  function hideLocBanner() { if (locBanner) locBanner.hidden = true; }

  function clearFirstFixWatchdog() {
    if (firstFixWatchdog !== null) { clearTimeout(firstFixWatchdog); firstFixWatchdog = null; }
  }

  function updateGpsAccuracyDisplay(accuracy, mode = 'gps') {
    const bubble = document.getElementById('mapGpsAccuracyBubble');
    const valueEl = document.getElementById('gpsAccuracyValue');
    if (!bubble || !valueEl) return;

    let accuracyText;
    if (mode === 'network') {
      accuracyText = `${accuracy.toFixed(0)}m (Network Location)`;
    } else if (mode === 'error') {
      accuracyText = accuracy;  // Just show the error message
    } else {
      accuracyText = accuracy < 10
        ? `${accuracy.toFixed(0)}m (Excellent)`
        : accuracy < 20
        ? `${accuracy.toFixed(0)}m (Good)`
        : accuracy < 50
        ? `${accuracy.toFixed(0)}m (Fair)`
        : `${accuracy.toFixed(0)}m (Poor)`;
    }

    valueEl.textContent = accuracyText;

    // Show bubble only when tracking is active
    bubble.hidden = false;
  }

  function updateLocMarker(lat, lng, accuracy) {
    // Update existing markers instead of recreating them (better for long sessions)
    if (locAccCircle) {
      locAccCircle.setLatLng([lat, lng]).setRadius(accuracy);
    } else {
      locAccCircle = L.circle([lat, lng], {
        radius: accuracy,
        color: '#e53e3e',
        fillColor: '#e53e3e',
        fillOpacity: 0.06,
        weight: 0.8,
        pane: 'locationPane',
      }).addTo(map);
    }

    if (locMarker) {
      locMarker.setLatLng([lat, lng]);
    } else {
      const icon = L.divIcon({
        className: '',
        html: '<div class="loc-pulse"></div>',
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      });
      locMarker = L.marker([lat, lng], { icon, pane: 'locationPane', zIndexOffset: 500 }).addTo(map);
    }
  }

  function onPosition(pos) {
    const { latitude: lat, longitude: lng, accuracy } = pos.coords;

    // Every fix is used: indoor and Wi-Fi fixes are often 50-200 m, and
    // dropping them left the app waiting with no answer. The accuracy is shown,
    // and a clearly better fix later looks the block up again.
    const isNetworkLocation = accuracy > 1000;

    lastKnownLat = lat;
    lastKnownLng = lng;

    // Confirm permission worked — mark as granted on first successful fix
    localStorage.setItem(LOC_PERM_KEY, 'granted');
    clearFirstFixWatchdog();
    hideLocBanner();
    setLocateBtnState('tracking');

    updateLocMarker(lat, lng, accuracy);

    // Show appropriate accuracy display
    if (isNetworkLocation) {
      updateGpsAccuracyDisplay(accuracy, 'network');
    } else {
      updateGpsAccuracyDisplay(accuracy, 'gps');
    }

    if (firstFix) {
      map.setView([lat, lng], 11, { animate: true });
      firstFix = false;
      maybeAutoPrefetchOnFix(lat, lng);
    }

    // Look the block up again after a move of more than 250 m (not on GPS
    // drift), or when a poor fix is followed by one at least twice as good.
    // Once the block outlines are loaded, every fix is checked against them
    // on the phone: the panel switches as soon as you are in another block.
    // Before that, look up again after a 250 m move or a much sharper fix.
    if (microBlockFeatureMap) {
      const code = blockCodeAtSync(lat, lng);
      if ((code && code !== currentBlockCode) || (!code && lastFetchLat === null)) {
        lastFetchLat = lat;
        lastFetchLng = lng;
        lastFetchAcc = accuracy;
        fetchAndShowBlock(lat, lng, true);
      }
      return;
    }
    const moved = lastFetchLat === null || L.latLng(lat, lng).distanceTo(L.latLng(lastFetchLat, lastFetchLng)) > 250;
    const sharper = lastFetchAcc !== null && lastFetchAcc > 100 && accuracy < lastFetchAcc / 2;
    if (moved || sharper) {
      lastFetchLat = lat;
      lastFetchLng = lng;
      lastFetchAcc = accuracy;
      fetchAndShowBlock(lat, lng, true);
    }
  }

  let userInitiatedTracking = false;

  function stopWatch() {
    if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  }

  // No fix (yet): say so instead of leaving the panel on "Loading…".
  function showNoFix(text) {
    setLocateBtnState(watchId !== null ? 'pending' : 'idle');
    showLocBanner(text);
    if (currentBlockCode === null) showPanelError('No location yet. Tap the map to pick a block.');
  }

  function onPositionError(err) {
    console.warn('Geolocation error:', err.code, err.message);
    if (err.code === 1 /* PERMISSION_DENIED */) {
      stopWatch();
      clearFirstFixWatchdog();
      setLocateBtnState('idle');
      localStorage.removeItem(LOC_PERM_KEY);
      if (currentBlockCode === null) showPanelHint();
      showRecoveryModal('denied');
    } else if (err.code === 2 /* POSITION_UNAVAILABLE */ && firstFix) {
      stopWatch();
      clearFirstFixWatchdog();
      showNoFix('Location unavailable. Tap for help.');
    }
    // TIMEOUT cannot come from the watch (it has no timeout); the quick
    // first-fix request below ignores its own errors.
  }

  function startTracking() {
    if (!navigator.geolocation) {
      showLocBanner('Geolocation not supported on this device');
      return;
    }
    if (watchId !== null) {
      // Already watching — re-center on current known position or next fix
      if (lastKnownLat !== null) {
        map.setView([lastKnownLat, lastKnownLng], Math.max(map.getZoom(), 11), { animate: true });
      }
      return;
    }
    firstFix = true;
    lastFetchLat = null;
    lastFetchLng = null;
    lastFetchAcc = null;
    setLocateBtnState('pending');
    hideLocBanner();
    panelContent.innerHTML = '<div class="panel-loading"><div class="spinner"></div>Finding your location…</div>';
    clearFirstFixWatchdog();

    // One GPS watch with no timeout: it keeps going until a fix arrives and
    // then follows the user. Alongside it, a quick one-off request that
    // accepts a Wi-Fi or recent position, so the first answer comes fast.
    watchId = navigator.geolocation.watchPosition(onPosition, onPositionError,
      { enableHighAccuracy: true, maximumAge: 10000 });
    navigator.geolocation.getCurrentPosition(
      (pos) => { if (watchId !== null) onPosition(pos); },
      () => {},
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 10000 });

    firstFixWatchdog = setTimeout(() => {
      firstFixWatchdog = null;
      if (firstFix && watchId !== null) showNoFix('Still looking for your location. Tap for help.');
    }, FIRST_FIX_WATCHDOG_MS);
  }

  function pauseTracking() {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    clearFirstFixWatchdog();
    // Hide GPS accuracy bubble when not tracking
    const gpsAccuracyBubble = document.getElementById('mapGpsAccuracyBubble');
    if (gpsAccuracyBubble) gpsAccuracyBubble.hidden = true;
  }

  // Pause GPS watch when the page is backgrounded (battery saver). Resume on
  // return only if the user previously granted permission and we had a working fix.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      pauseTracking();
    } else if (localStorage.getItem(LOC_PERM_KEY) === 'granted' && watchId === null && lastKnownLat !== null) {
      startTracking();
    }
  });

  // ── PANEL & DOM REFS ─────────────────────────────────────────
  const panelContent = document.getElementById('panelContent');
  const panelNameArea = document.getElementById('panelNameArea');

  // ── SETTINGS PANEL TOGGLE ─────────────────────────────────────
  const settingsPanel = document.getElementById('settingsPanel');
  const settingsBtn = document.getElementById('settingsBtn');

  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = settingsPanel.classList.toggle('open');
    settingsBtn.classList.toggle('active', open);
  });

  document.addEventListener('click', () => {
    settingsPanel.classList.remove('open');
    settingsBtn.classList.remove('active');
  });

  settingsPanel.addEventListener('click', (e) => e.stopPropagation());

  // ── STAT TILE LAYER PICKER ──────────────────────────────────────
  let activeLayerStyle = 'bba_effort_hrs_diurnal';

  function updateLegend(style) {
    const el = document.getElementById('mapLegend');
    const lbl = document.getElementById('mapLegendLabel');
    const entries = document.getElementById('mapLegendEntries');
    if (!style || !LEGEND_DATA[style]) { el.classList.remove('visible'); return; }
    lbl.textContent = LAYER_NAMES[style] || style;
    const html = LEGEND_DATA[style].map(({ color, label }) =>
      `<div class="legend-entry"><div class="legend-swatch" style="background:${color}"></div><span class="legend-lbl">${label}</span></div>`
    ).join('');
    entries.innerHTML = html;
    el.classList.add('visible');
  }

  function updateTileHighlights() {
    document.querySelectorAll('.stat-card[data-layer]').forEach((card) => {
      card.classList.toggle('layer-active', card.dataset.layer === activeLayerStyle);
    });
  }

  panelContent.addEventListener('click', (e) => {
    const urlCard = e.target.closest('.stat-card[data-url]');
    if (urlCard) {
      const url = urlCard.dataset.url;
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    const card = e.target.closest('.stat-card[data-layer]');
    if (!card) return;
    const style = card.dataset.layer;
    activeLayerStyle = style;
    addEffortLayer(style);
    updateTileHighlights();
    updateLegend(style);
  });

  panelContent.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const urlCard = e.target.closest('.stat-card[data-url]');
    if (!urlCard) return;
    const url = urlCard.dataset.url;
    if (!url) return;
    e.preventDefault();
    window.open(url, '_blank', 'noopener,noreferrer');
  });

  // ── BASEMAP SWITCHER ──────────────────────────────────────────
  document.querySelectorAll('[data-base]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.base;
      if (next === currentBase) return;
      map.removeLayer(basemaps[currentBase]);
      basemaps[next].addTo(map);
      if (basemaps[next].bringToBack) basemaps[next].bringToBack();
      currentBase = next;
      document.querySelectorAll('[data-base]').forEach((b) => {
        b.classList.toggle('active', b.dataset.base === next);
      });
    });
  });

  // ── BLOCK LINES TOGGLE ────────────────────────────────────────
  document.getElementById('blockToggle').addEventListener('change', (e) => {
    e.target.checked ? addBlockLayer() : removeBlockLayer();
  });

  document.getElementById('hotspotToggle').addEventListener('change', (e) => {
    e.target.checked ? addHotspotLayer() : removeHotspotLayer();
  });

  // ── OPACITY SLIDER ────────────────────────────────────────────
  document.getElementById('opacitySlider').addEventListener('input', (e) => {
    overlayOpacity = e.target.value / 100;
    if (effortLayer) effortLayer.setOpacity(overlayOpacity);
    if (zeroEffortLayer) zeroEffortLayer.setStyle({ opacity: overlayOpacity });
    if (hotspotLayer) {
      const style = hotspotOpacityStyle();
      hotspotLayer.eachLayer((layer) => layer.setStyle(style));
    }
  });

  // ── FIELD MODE (offline prefetch around current location) ────
  // Off:       only what you view is cached (browser/SW reactive).
  // Standard:  ~50 km radius, blockinfo + effort/block tiles z10–13.
  // Extended:  ~100 km radius, tiles z10–14. Larger download. Base maps are not saved.
  const FIELD_MODE_KEY = 'atlas_field_mode';
  const FIELD_MODE_PROFILES = {
    off:      { label: 'Off', desc: 'Off — only what you view is cached.' },
    standard: { label: 'Standard', desc: 'Standard — ~10 blocks (50 km) cached. Block info + effort tiles z10–13. ~15 MB.', radiusKm: 50,  zooms: [10, 11, 12, 13] },
    extended: { label: 'Extended', desc: 'Extended — ~20 blocks (100 km) cached. Block info + effort tiles z10–14. The base map is not saved.', radiusKm: 100, zooms: [10, 11, 12, 13, 14] },
  };

  const fieldModeBtns = document.getElementById('fieldModeBtns');
  const fieldModeDesc = document.getElementById('fieldModeDesc');
  const fieldModePrefetchBtn = document.getElementById('fieldModePrefetchBtn');
  const fieldModeStatus = document.getElementById('fieldModeStatus');
  let prefetchInFlight = false;

  function getFieldMode() {
    const v = localStorage.getItem(FIELD_MODE_KEY);
    return FIELD_MODE_PROFILES[v] ? v : 'off';
  }
  function setFieldMode(mode) {
    if (!FIELD_MODE_PROFILES[mode]) mode = 'off';
    localStorage.setItem(FIELD_MODE_KEY, mode);
    updateFieldModeUI();
  }
  function updateFieldModeUI() {
    const mode = getFieldMode();
    fieldModeBtns?.querySelectorAll('[data-field-mode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.fieldMode === mode);
    });
    if (fieldModeDesc) fieldModeDesc.textContent = FIELD_MODE_PROFILES[mode].desc;
    if (fieldModePrefetchBtn) {
      fieldModePrefetchBtn.hidden = (mode === 'off');
      fieldModePrefetchBtn.disabled = prefetchInFlight || (mode === 'off');
      fieldModePrefetchBtn.textContent = prefetchInFlight
        ? 'Caching…'
        : (lastKnownLat !== null ? 'Cache around current location' : 'Cache around current view');
    }
  }
  fieldModeBtns?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-field-mode]');
    if (!btn) return;
    setFieldMode(btn.dataset.fieldMode);
  });
  fieldModePrefetchBtn?.addEventListener('click', () => {
    const mode = getFieldMode();
    if (mode === 'off') return;
    const lat = lastKnownLat ?? map.getCenter().lat;
    const lng = lastKnownLng ?? map.getCenter().lng;
    runFieldModePrefetch(lat, lng, mode);
  });

  // Tile math (slippy XYZ).
  function lng2tile(lng, z) {
    return Math.floor(((lng + 180) / 360) * Math.pow(2, z));
  }
  function lat2tile(lat, z) {
    const rad = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, z));
  }

  function buildPrefetchUrls(lat, lng, profile) {
    const urls = new Set();
    // ≈ 111 km per degree of latitude. Use a square buffer for tile math
    // simplicity (a tighter circle saves little once tile grids snap outward).
    const dLat = profile.radiusKm / 111;
    const dLng = profile.radiusKm / (111 * Math.cos((lat * Math.PI) / 180) || 1);
    const south = lat - dLat, north = lat + dLat;
    const west  = lng - dLng, east  = lng + dLng;

    // 1. Block-info codes for any block whose bbox intersects the buffer.
    if (microBlockFeatureMap) {
      for (const feature of microBlockFeatureMap.values()) {
        const b = feature._bbox;
        if (!b) continue;
        if (b.maxLat < south || b.minLat > north || b.maxLng < west || b.minLng > east) continue;
        urls.add(`/api/blockinfo?code=${encodeURIComponent(feature.properties.block_code)}`);
      }
    }

    // 2. Tile URLs across the buffer for each requested zoom.
    for (const z of profile.zooms) {
      const xMin = Math.max(0, lng2tile(west,  z));
      const xMax = Math.min(Math.pow(2, z) - 1, lng2tile(east, z));
      const yMin = Math.max(0, lat2tile(north, z));
      const yMax = Math.min(Math.pow(2, z) - 1, lat2tile(south, z));
      for (let x = xMin; x <= xMax; x++) {
        for (let y = yMin; y <= yMax; y++) {
          // Effort overlay (current style) + block-status outline.
          urls.add(`${GWC_BASE}?layers=${GWC_LAYER}&format=image/png&styles=${activeLayerStyle}&zoom=${z}&x=${x}&y=${y}&CQL_FILTER=${CQL}`);
          urls.add(`${GWC_BASE}?layers=${GWC_LAYER}&format=image/png&styles=bba_block_status&zoom=${z}&x=${x}&y=${y}&CQL_FILTER=${CQL}`);
        }
      }
    }
    return Array.from(urls);
  }

  function setFieldStatus(text, persist = true) {
    if (!fieldModeStatus) return;
    if (!text) { fieldModeStatus.hidden = true; fieldModeStatus.textContent = ''; return; }
    fieldModeStatus.hidden = false;
    fieldModeStatus.textContent = text;
    if (!persist) setTimeout(() => { if (fieldModeStatus.textContent === text) setFieldStatus(''); }, 4000);
  }

  function onPrefetchProgress(d) {
    if (d.type === 'prefetch-done') {
      prefetchInFlight = false;
      updateFieldModeUI();
      setFieldStatus(`Cached ${d.done}/${d.total} items${d.failed ? ` (${d.failed} failed)` : ''}.`, false);
    } else {
      setFieldStatus(`Caching… ${d.done}/${d.total}`);
    }
  }

  async function runFieldModePrefetch(lat, lng, mode) {
    if (prefetchInFlight) return;
    const profile = FIELD_MODE_PROFILES[mode];
    if (!profile || !profile.zooms) return;
    if (!navigator.serviceWorker?.controller) {
      setFieldStatus('Service worker not ready — try again in a few seconds.', false);
      return;
    }
    // Make sure the block geometry index is loaded so we can enumerate codes.
    try { await ensureMicroBlockFeatureMap(); } catch (_) {}
    const urls = buildPrefetchUrls(lat, lng, profile);
    if (urls.length === 0) { setFieldStatus('Nothing to cache for this area.', false); return; }
    prefetchInFlight = true;
    updateFieldModeUI();
    setFieldStatus(`Caching… 0/${urls.length}`);
    postToSW({ type: 'prefetch', urls, concurrency: 4 });
  }

  // On first successful location fix, auto-prefetch if the user has Field Mode on.
  let autoPrefetchedForFix = false;
  function maybeAutoPrefetchOnFix(lat, lng) {
    if (autoPrefetchedForFix) return;
    const mode = getFieldMode();
    if (mode === 'off') return;
    autoPrefetchedForFix = true;
    runFieldModePrefetch(lat, lng, mode);
  }

  updateFieldModeUI();

  // ── LOCATION FLOW (lazy-locate; no launch gate) ──────────────
  // The map opens at California state extent. Location is only requested when
  // the user taps the "Locate me" control. Returning users with a stored grant
  // start tracking silently; the watchdog handles "Settings says yes but no
  // fix is arriving" (iOS Location Services off at the system level).
  //
  // #locPermGate is now a *recovery* modal — shown only after we hit
  // PERMISSION_DENIED at runtime — to point the user at the iOS Settings help.

  const locPermGate = document.getElementById('locPermGate');
  const locGateTitle = document.getElementById('locGateTitle');
  const locGateMsg = document.getElementById('locGateMsg');

  function showRecoveryModal(reason) {
    if (!locPermGate) return;
    if (reason === 'denied') {
      locGateTitle.textContent = '📍 Location Blocked';
      locGateMsg.textContent = 'Safari has location access turned off for this site. To use Locate me, allow location in Settings → Safari → Location, then reload.';
    } else if (reason === 'unavailable') {
      locGateTitle.textContent = '📍 Location Unavailable';
      locGateMsg.textContent = 'Your device could not provide a location fix. Check that Location Services are on in iOS Settings → Privacy & Security → Location Services.';
    }
    locPermGate.removeAttribute('hidden');
  }
  function hideRecoveryModal() { if (locPermGate) locPermGate.setAttribute('hidden', 'hidden'); }

  document.getElementById('locGateHelpBtn').addEventListener('click', () => {
    hideRecoveryModal();
    // Reuse the existing info modal (it already has an iOS settings section).
    document.getElementById('infoModal').removeAttribute('hidden');
  });
  document.getElementById('locGateCloseBtn').addEventListener('click', hideRecoveryModal);

  // Locate button: the one entry point for location. First tap → triggers
  // Safari's native prompt (no in-app prompt stacked on top). Subsequent taps
  // re-center on the user. If permission was already denied at the browser
  // level, show the recovery modal instead of looping into another timeout.
  async function onLocateClick() {
    hideLocBanner();
    if (!navigator.geolocation) {
      showLocBanner('Geolocation not supported on this device');
      return;
    }
    // Mark that user explicitly requested location (not auto-resume)
    userInitiatedTracking = true;
    // Already tracking — just re-center.
    if (watchId !== null) { startTracking(); return; }
    // Probe permission state first so we don't fire a watch that will only
    // resolve via timeout when the browser already said no.
    if (navigator.permissions && navigator.permissions.query) {
      try {
        const result = await navigator.permissions.query({ name: 'geolocation' });
        if (result.state === 'denied') { showRecoveryModal('denied'); return; }
      } catch (_) { /* fall through to startTracking */ }
    }
    startTracking();
  }
  if (locateBtn) locateBtn.addEventListener('click', onLocateClick);
  if (locBanner) locBanner.addEventListener('click', () => showRecoveryModal('unavailable'));

  // Auto-resume for returning users: if we recorded a successful fix before,
  // start tracking silently. GPS accuracy bubble will show below progress on first fix.
  const storedPerm = localStorage.getItem(LOC_PERM_KEY);
  const isAutomated = navigator.webdriver === true;
  if (!isAutomated && storedPerm === 'granted') {
    startTracking();
  } else {
    openFirstBlockGate();
  }

  // ── COUNTY BORDERS ───────────────────────────────────────────
  // Borders between counties only (the basemap draws the coast): a thin slate
  // line over a white halo. Light geometry up to zoom 8, detailed beyond.
  let countyLayer = null;
  let countyLinesLo = null;
  let countyLinesHi = null;
  let countyEnabled = true;
  const COUNTY_DETAIL_ZOOM = 9;
  let countyDetailed = false;

  async function loadCountyLines(detailed) {
    if (detailed) {
      if (!countyLinesHi) {
        await firstBlockGate;
        if (!countyLinesHi) countyLinesHi = await cachedFetch('./data/CA_county_lines_hi.json');
      }
      return countyLinesHi;
    }
    if (!countyLinesLo) countyLinesLo = await cachedFetch('./data/CA_county_lines_lo.json');
    return countyLinesLo;
  }

  let countyDrawGen = 0;
  async function drawCounties() {
    if (!countyLayer) return;
    const gen = ++countyDrawGen;
    const detailed = map.getZoom() >= COUNTY_DETAIL_ZOOM;
    if (detailed && !countyLinesHi && countyLinesLo) paintCounties(countyLinesLo, true);
    let data;
    try {
      data = await loadCountyLines(detailed);
    } catch (e) {
      console.warn('County border load failed:', e);
      return;
    }
    if (gen !== countyDrawGen || !countyLayer) return;
    paintCounties(data, detailed);
  }

  function paintCounties(data, detailed) {
    countyLayer.clearLayers();
    const opts = { pane: 'countyPane', interactive: false };
    L.geoJSON(data, { ...opts, style: { color: '#ffffff', weight: detailed ? 3.2 : 2.4, opacity: 0.75 } }).addTo(countyLayer);
    L.geoJSON(data, { ...opts, style: { color: '#475569', weight: detailed ? 1.3 : 0.8, opacity: 0.8 } }).addTo(countyLayer);
  }

  function showCounties() {
    if (countyLayer) return;
    countyLayer = L.layerGroup().addTo(map);
    countyDetailed = map.getZoom() >= COUNTY_DETAIL_ZOOM;
    drawCounties();
  }

  map.on('zoomend', () => {
    if (!countyLayer) return;
    const detailed = map.getZoom() >= COUNTY_DETAIL_ZOOM;
    if (detailed !== countyDetailed) {
      countyDetailed = detailed;
      drawCounties();
    }
  });

  function hideCounties() {
    if (!countyLayer) return;
    map.removeLayer(countyLayer);
    countyLayer = null;
  }

  function updateCountyVisibility() {
    if (countyEnabled) {
      showCounties();
    } else {
      hideCounties();
    }
  }

  map.createPane('countyPane').style.zIndex = 390;
  // Show counties immediately on load (toggle defaults to on).
  updateCountyVisibility();

  document.getElementById('countyToggle').addEventListener('change', (e) => {
    countyEnabled = e.target.checked;
    updateCountyVisibility();
  });

  // ── ZERO EFFORT TOGGLE ────────────────────────────────────────
  document.getElementById('zeroEffortToggle').addEventListener('change', (e) => {
    e.target.checked ? addZeroEffortLayer() : removeZeroEffortLayer();
  });

  // ── BLOCK NAME LOOKUP ────────────────────────────────────────
  let blockNames = null;
  let countyCoverageByName = null; // { totalByCounty, codesByCounty, zeroByCounty }
  let countyCoverageRenderGen = 0;
  let currentBlockCounty = '';

  async function ensureBlockNames() {
    if (blockNames) return;
    try {
      blockNames = await cachedFetch('./data/block_names.json');
    } catch (e) {
      console.warn('Block names lookup load failed:', e);
      blockNames = {};
    }
    if (!countyCoverageByName) countyCoverageByName = buildCountyCoverageFromBlockNames();
  }

  function resolveBlockName(code) {
    if (!blockNames || !blockNames[code]) return { name: code, county: '' };
    const [name, county] = blockNames[code];
    return { name, county };
  }

  function buildCountyCoverageFromBlockNames() {
    const totalByCounty = {};
    const codesByCounty = {};
    if (!blockNames) return { totalByCounty, codesByCounty, zeroByCounty: {}, stateTotal: 0, stateZeroTotal: null };
    Object.entries(blockNames).forEach(([code, item]) => {
      if (!Array.isArray(item) || item.length < 2) return;
      const county = String(item[1] || '').trim();
      if (!county) return;
      totalByCounty[county] = (totalByCounty[county] || 0) + 1;
      if (!codesByCounty[county]) codesByCounty[county] = [];
      codesByCounty[county].push(code);
    });
    return {
      totalByCounty,
      codesByCounty,
      zeroByCounty: {},
      stateTotal: Object.keys(blockNames).length,
      stateZeroTotal: null,
    };
  }

  function getCountyBlockTotal(county) {
    const countyName = String(county || '').trim();
    return countyCoverageByName?.totalByCounty?.[countyName] || 0;
  }

  function getCountyMissingBlockTotal(county) {
    const countyName = String(county || '').trim();
    return countyCoverageByName?.zeroByCounty?.[countyName] || 0;
  }

  function renderCountyMissingTile(county, missingTotal = null, total = null, state = 'ready') {
    const tileEl = document.getElementById('countyMissingTile');
    if (!tileEl) return;
    const countyName = String(county || '').trim();
    if (!countyName) {
      tileEl.innerHTML = '<div class="stat-label">Unmapped</div><div class="stat-value">—</div><div class="stat-subvalue">County unavailable</div>';
      return;
    }
    const countyTotal = Number(total ?? getCountyBlockTotal(countyName)) || 0;
    if (!countyTotal) {
      tileEl.innerHTML = '<div class="stat-label">Unmapped</div><div class="stat-value">—</div><div class="stat-subvalue">County unavailable</div>';
      return;
    }
    if (state === 'loading') {
      tileEl.innerHTML = `<div class="stat-label">Unmapped</div><div class="stat-value">…/${formatNum(countyTotal, 0)}</div><div class="stat-subvalue">Loading blocks</div>`;
      return;
    }
    if (state === 'error') {
      tileEl.innerHTML = `<div class="stat-label">Unmapped</div><div class="stat-value">—/${formatNum(countyTotal, 0)}</div><div class="stat-subvalue">Count unavailable</div>`;
      return;
    }
    tileEl.innerHTML = `<div class="stat-label">Unmapped</div><div class="stat-value">${formatNum(missingTotal, 0)}/${formatNum(countyTotal, 0)}</div><div class="stat-subvalue">${formatPercent(missingTotal, countyTotal)} county blocks</div>`;
  }

  async function updateCountySummaryTiles(county) {
    const renderGen = ++countyCoverageRenderGen;
    const countyName = String(county || '').trim();
    if (!countyName) return;
    const total = getCountyBlockTotal(countyName);

    renderCountyMissingTile(countyName, null, total, 'loading');

    try {
      await ensureZeroBlockCodeSet();
      if (renderGen !== countyCoverageRenderGen) return;
      const missing = getCountyMissingBlockTotal(countyName);
      renderCountyMissingTile(countyName, missing, total);
    } catch (e) {
      if (renderGen !== countyCoverageRenderGen) return;
      console.warn('County zero-block count load failed:', e.message);
      renderCountyMissingTile(countyName, null, total, 'error');
    }
  }

  // ── BOTTOM PANEL & BLOCK CLICK ───────────────────────────────
  function showPanelLoading() {
    panelContent.innerHTML = '<div class="panel-loading"><div class="spinner"></div>Loading…</div>';
  }

  function showPanelHint() {
    panelNameArea.innerHTML = '<span class="panel-hint" style="padding:0">Tap a block to see stats</span>';
    panelContent.innerHTML = '';
  }

  function showPanelError(msg) {
    const d = document.createElement('div');
    d.className = 'panel-hint';
    d.style.cssText = 'color:rgba(255,120,120,0.8);padding:0';
    d.textContent = msg;
    panelNameArea.replaceChildren(d);
    panelContent.innerHTML = '';
  }

  function escHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatNum(v, decimals = 1) {
    if (v === null || v === undefined || v === '') return '—';
    const n = parseFloat(v);
    if (isNaN(n)) return '—';
    return n === 0 ? '0' : n.toFixed(decimals).replace(/\.0$/, '');
  }

  function formatPercent(part, total) {
    const numerator = Number(part);
    const denominator = Number(total);
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return '—';
    return `${Math.round((numerator / denominator) * 100)} %`;
  }

  function renderPanel(props, isCurrentLocation = false, geojsonGeometry = null) {
    const code = /^[A-Za-z0-9]+$/.test(props.block_code || '') ? props.block_code : 'unknown';
    const { name: blockName, county: blockCounty } = resolveBlockName(code);
    const isComplete = props.is_complete === 'Y' || props.is_complete === 'true' || props.is_complete === true;
    const isPriority = props.priority_block === 'Y' || props.priority_block === 'true' || props.priority_block === true;
    // block_code is validated alphanumeric above — safe as URL path segment
    const ebirdUrl = `https://ebird.org/atlascalifornia/block/${code}`;

    const completeBadge = isComplete ? '<span class="complete-badge">✓ Complete</span>' : '';
    const priorityBadge = isPriority ? '<span class="priority-badge">★ Priority</span>' : '';
    const locBadge = isCurrentLocation ? '<span class="current-loc-badge">● You</span>' : '';
    const metaParts = [blockCounty ? escHtml(blockCounty) + ' Co.' : '', locBadge].filter(Boolean).join(' ');
    const metaSpan = metaParts ? `<span id="panelBlockMeta">${metaParts}</span>` : '';

    panelNameArea.innerHTML = `<div id="panelBlockName">${escHtml(blockName)}${completeBadge}${priorityBadge}</div>${metaSpan}`;
    panelContent.innerHTML = `
      <div class="stats-grid">
        <div class="stat-card" data-layer="bba_effort_hrs_diurnal">
          <div class="stat-label">Diurnal hrs</div>
          <div class="stat-value">${formatNum(props.diurnal_hours)}</div>
        </div>
        <div class="stat-card" data-layer="bba_effort_hrs_nocturnal">
          <div class="stat-label">Nocturnal hrs</div>
          <div class="stat-value">${formatNum(props.nocturnal_hours)}</div>
        </div>
        <div class="stat-card" data-layer="bba_complete_checklists">
          <div class="stat-label">Checklists</div>
          <div class="stat-value">${formatNum(props.num_complete, 0)}</div>
        </div>
        <div class="stat-card" data-layer="bba_num_confirmed">
          <div class="stat-label">Confirmed spp</div>
          <div class="stat-value">${formatNum(props.num_confirmed, 0)}</div>
        </div>
        <div class="stat-card" data-layer="bba_num_coded">
          <div class="stat-label">Coded spp</div>
          <div class="stat-value">${formatNum(props.num_coded, 0)}</div>
        </div>
        <div class="stat-card stat-card-link" id="ebirdTile" data-url="${escHtml(ebirdUrl)}" role="link" tabindex="0" aria-label="Open eBird atlas block page">
          <div class="stat-label">eBird</div>
          <div class="stat-value">View</div>
          <div class="stat-subvalue">Atlas block page ↗</div>
        </div>
        <div class="stat-card stat-card-unmapped" id="countyMissingTile" title="Blocks in this county with no effort yet">
          <div class="stat-label">Unmapped</div>
          <div class="stat-value">…</div>
          <div class="stat-subvalue">Loading</div>
        </div>
        <div class="stat-card stat-card-hotspots" id="hotspotCountTile" title="Number of eBird hotspots inside this block">
          <div class="stat-label">eBird Hotspots</div>
          <div class="stat-value">…</div>
          <div class="stat-subvalue">Counting in block</div>
        </div>
      </div>
      <div class="layer-hint">Tap tile to select layer</div>
    `;
    currentBlockCounty = blockCounty;
    updateCountySummaryTiles(blockCounty);
    updateBlockHotspotTile(code, geojsonGeometry);
    maybeLoadActiveCountyZeroEffort(blockCounty);
    updateTileHighlights();
  }

  // Block highlight layer (red outline around clicked block)
  let blockHighlight = null;
  map.createPane('highlightPane').style.zIndex = 395;

  function setBlockHighlight(geojsonGeometry) {
    if (blockHighlight) { map.removeLayer(blockHighlight); blockHighlight = null; }
    if (!geojsonGeometry) return;
    blockHighlight = L.geoJSON({ type: 'Feature', geometry: geojsonGeometry }, {
      pane: 'highlightPane',
      style: { color: '#e53e3e', weight: 2.5, opacity: 1, fillOpacity: 0, interactive: false },
      interactive: false,
    }).addTo(map);
  }

  // ── POINT-IN-POLYGON (resolve lat/lng → block_code locally) ──
  // Ray-casting test on the cached block geometry. Lets us hit /api/blockinfo
  // by code so a tap anywhere inside a previously-visited block resolves from
  // cache (instead of the lat/lng-keyed cache missing on every micro-shift).
  function pointInRing(lng, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1];
      const xj = ring[j][0], yj = ring[j][1];
      const intersect = ((yi > lat) !== (yj > lat))
        && (lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }
  function pointInGeometry(lng, lat, geom) {
    if (!geom) return false;
    if (geom.type === 'Polygon') {
      const rings = geom.coordinates;
      if (!rings.length || !pointInRing(lng, lat, rings[0])) return false;
      for (let i = 1; i < rings.length; i++) {
        if (pointInRing(lng, lat, rings[i])) return false; // hole
      }
      return true;
    }
    if (geom.type === 'MultiPolygon') {
      for (const poly of geom.coordinates) {
        if (pointInGeometry(lng, lat, { type: 'Polygon', coordinates: poly })) return true;
      }
    }
    return false;
  }
  function blockCodeAtSync(lat, lng) {
    if (!microBlockFeatureMap) return null;
    for (const feature of microBlockFeatureMap.values()) {
      const b = feature._bbox;
      if (!b) continue;
      if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
      if (pointInGeometry(lng, lat, feature.geometry)) return feature.properties.block_code;
    }
    return null;
  }

  async function resolveBlockCodeFromLatLng(lat, lng) {
    let map;
    try { map = await ensureMicroBlockFeatureMap(); } catch (_) { return null; }
    if (!map) return null;
    for (const feature of map.values()) {
      const b = feature._bbox;
      if (!b) continue;
      if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
      if (pointInGeometry(lng, lat, feature.geometry)) {
        return feature.properties.block_code;
      }
    }
    return null;
  }

  // ── SHARED BLOCK FETCH ───────────────────────────────────────
  // Strategy:
  //   1. Resolve a block_code locally from lat/lng (point-in-polygon on the
  //      cached geometry). If we got one, prefer the /api/blockinfo?code=...
  //      endpoint — same code always hits the same client+edge cache entry.
  //   2. Try the network. On success, also write the response to the atlas
  //      cache so the same block resolves offline next time.
  //   3. On network failure, fall back to whatever is in the cache.
  const BLOCKINFO_CACHE_TTL = 24 * 3600 * 1000;

  function blockinfoEndpointFor(code, lat, lng) {
    if (code) return `/api/blockinfo?code=${encodeURIComponent(code)}`;
    return `/api/blockinfo?lat=${lat}&lng=${lng}`;
  }

  async function fetchBlockInfo(endpoint) {
    // Online path: refresh from network, persist to cache. Offline path:
    // serve from cache if present, otherwise propagate the error.
    if ('caches' in window) {
      try {
        const res = await fetch(endpoint);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        noteFetchSuccess();
        try {
          const cache = await caches.open(ATLAS_CACHE);
          const body = await res.clone().blob();
          const headers = new Headers({ 'Content-Type': 'application/json', 'x-atlas-cached': String(Date.now()) });
          await cache.put(endpoint, new Response(body, { headers }));
        } catch (_) { /* cache write failed */ }
        return await res.json();
      } catch (err) {
        noteFetchFailure();
        const cached =
          (await getFreshCachedResponse(ATLAS_CACHE, endpoint, BLOCKINFO_CACHE_TTL)) ||
          (await getAnyCachedResponse(ATLAS_CACHE, endpoint));
        if (cached) return cached.json();
        throw err;
      }
    }
    // No Cache API available — direct fetch only.
    const res = await fetch(endpoint);
    if (!res.ok) { noteFetchFailure(); throw new Error(`HTTP ${res.status}`); }
    noteFetchSuccess();
    return res.json();
  }

  let blockFetchSeq = 0;
  async function fetchAndShowBlock(lat, lng, isCurrentLocation) {
    const seq = ++blockFetchSeq;
    let byPosition = false;
    // For tap-initiated fetches show loading immediately; for GPS updates keep
    // the current block's stats visible until new data arrives so the panel
    // doesn't flicker every 250 m while driving.
    if (!isCurrentLocation) showPanelLoading();
    await ensureBlockNames();

    try {
      let data;
      if (microBlockFeatureMap) {
        const localCode = await resolveBlockCodeFromLatLng(lat, lng);
        data = await fetchBlockInfo(blockinfoEndpointFor(localCode, lat, lng));
      } else {
        // Block outlines (267 KB) not here yet: ask by position now instead of
        // waiting, and load the outlines alongside. Offline, wait for them and
        // try the saved copy by block code.
        ensureMicroBlockFeatureMap().catch(() => {});
        try {
          byPosition = true;
          data = await fetchBlockInfo(blockinfoEndpointFor(null, lat, lng));
        } catch (err) {
          const localCode = await resolveBlockCodeFromLatLng(lat, lng);
          if (!localCode) throw err;
          data = await fetchBlockInfo(blockinfoEndpointFor(localCode, lat, lng));
        }
      }

      if (!data.features || data.features.length === 0) {
        if (!isCurrentLocation || currentBlockCode === null) {
          showPanelError('No atlas block at this location.');
          setBlockHighlight(null);
          currentBlockCode = null;
        }
        return;
      }

      const feat = data.features[0];
      const incomingCode = feat.properties.block_code;
      if (isCurrentLocation) {
        if (incomingCode && incomingCode === currentBlockCode) return;
        currentBlockCode = incomingCode;
        setBlockHighlight(feat.geometry);
        renderPanel(feat.properties, true, feat.geometry);
      } else {
        currentBlockCode = incomingCode;
        setBlockHighlight(feat.geometry);
        renderPanel(feat.properties, false, feat.geometry);
      }
    } catch (err) {
      if (isCurrentLocation && currentBlockCode !== null) {
        // silent — keep existing block visible
      } else {
        showPanelError('Could not load block data. Check connection.');
      }
      console.error('Block fetch error:', err);
    } finally {
      openFirstBlockGate();
    }

    // The server rounds a position to ~100 m, so near a block edge it can
    // answer with the neighbouring block. Check against the outlines as soon
    // as they are loaded and correct it (unless a newer lookup has started).
    if (byPosition) {
      try { await ensureMicroBlockFeatureMap(); } catch (_) { return; }
      if (seq !== blockFetchSeq) return;
      const useLat = isCurrentLocation && lastKnownLat !== null ? lastKnownLat : lat;
      const useLng = isCurrentLocation && lastKnownLng !== null ? lastKnownLng : lng;
      const code = blockCodeAtSync(useLat, useLng);
      if (code && code !== currentBlockCode) fetchAndShowBlock(useLat, useLng, isCurrentLocation);
    }
  }

  map.on('click', (e) => {
    const { lat, lng } = e.latlng;
    fetchAndShowBlock(lat, lng, false);
  });

  // ── INFO MODAL ────────────────────────────────────────────────
  const infoModal = document.getElementById('infoModal');
  document.getElementById('infoBtn').addEventListener('click', () => {
    infoModal.removeAttribute('hidden');
  });
  document.getElementById('infoCloseBtn').addEventListener('click', () => {
    infoModal.setAttribute('hidden', 'hidden');
  });
  document.getElementById('infoModalBackdrop').addEventListener('click', () => {
    infoModal.setAttribute('hidden', 'hidden');
  });

  // ── SUMMARY MODAL (state-wide sortable county table) ─────────
  const summaryModal = document.getElementById('summaryModal');
  const summaryStatusEl = document.getElementById('summaryStatus');
  const summaryBodyEl = document.getElementById('summaryTableBody');
  const summaryStateTotalsEl = document.getElementById('summaryStateTotals');
  const summaryHeaderRow = document.querySelector('#summaryTable thead tr:not(.summary-grouprow)');
  const summaryState = { key: 'county', dir: 'asc' };

  function getSummaryRows() {
    const totals = countyCoverageByName?.totalByCounty || {};
    const zeroes = countyCoverageByName?.zeroByCounty || {};
    return Object.keys(totals).map((county) => {
      const total = Number(totals[county]) || 0;
      const unmapped = Number(zeroes[county]) || 0;
      const inProgress = Math.max(0, total - unmapped);
      return {
        county,
        total,
        unmapped,
        inProgress,
        inProgressPct: total ? inProgress / total : 0,
        unmappedPct: total ? unmapped / total : 0,
      };
    });
  }

  function compareSummaryRows(a, b, key, dir) {
    const sign = dir === 'asc' ? 1 : -1;
    if (key === 'county') return sign * a.county.localeCompare(b.county);
    const av = a[key] ?? 0;
    const bv = b[key] ?? 0;
    if (av === bv) return a.county.localeCompare(b.county);
    return sign * (av - bv);
  }

  function renderSummaryHeaders() {
    if (!summaryHeaderRow) return;
    summaryHeaderRow.querySelectorAll('th').forEach((th) => {
      const key = th.dataset.sortKey;
      const arrow = th.querySelector('.sort-arrow');
      if (key === summaryState.key) {
        th.classList.add('sort-active');
        if (arrow) arrow.textContent = summaryState.dir === 'asc' ? '▲' : '▼';
      } else {
        th.classList.remove('sort-active');
        if (arrow) arrow.textContent = '';
      }
    });
  }

  function renderSummary() {
    const rows = getSummaryRows();
    if (!rows.length) {
      summaryStatusEl.textContent = 'No county data available yet.';
      summaryBodyEl.innerHTML = '';
      summaryStateTotalsEl.innerHTML = '';
      renderSummaryHeaders();
      return;
    }

    const hasZeroData = Boolean(countyCoverageByName?.zeroByCounty)
      && Object.keys(countyCoverageByName.zeroByCounty).length > 0;
    summaryStatusEl.textContent = hasZeroData ? '' : 'Loading completion data…';

    rows.sort((a, b) => compareSummaryRows(a, b, summaryState.key, summaryState.dir));

    const fmtPct = (v) => `${(v * 100).toFixed(1)}`;
    summaryBodyEl.innerHTML = rows.map((r, i) => `
      <tr>
        <td class="summary-rownum">${i + 1}</td>
        <td>${escHtml(r.county)}</td>
        <td>${formatNum(r.total, 0)}</td>
        <td>${hasZeroData ? formatNum(r.inProgress, 0) : '…'}</td>
        <td>${hasZeroData ? fmtPct(r.inProgressPct) : '…'}</td>
        <td>${hasZeroData ? formatNum(r.unmapped, 0) : '…'}</td>
        <td>${hasZeroData ? fmtPct(r.unmappedPct) : '…'}</td>
      </tr>
    `).join('');

    const totalBlocks = rows.reduce((s, r) => s + r.total, 0);
    const totalUnmapped = rows.reduce((s, r) => s + r.unmapped, 0);
    const totalInProgress = totalBlocks - totalUnmapped;
    summaryStateTotalsEl.innerHTML = `
      <caption>California</caption>
      <tbody>
        <tr><td class="label">Blocks</td><td class="value" colspan="2">${formatNum(totalBlocks, 0)}</td></tr>
        <tr><td class="label" title="Blocks with at least some effort">In Progress</td><td class="value">${hasZeroData ? formatNum(totalInProgress, 0) : '…'}</td><td class="pct">${hasZeroData && totalBlocks ? fmtPct(totalInProgress / totalBlocks) + '%' : '…'}</td></tr>
        <tr><td class="label" title="Blocks with no effort yet">Unmapped</td><td class="value">${hasZeroData ? formatNum(totalUnmapped, 0) : '…'}</td><td class="pct">${hasZeroData && totalBlocks ? fmtPct(totalUnmapped / totalBlocks) + '%' : '…'}</td></tr>
      </tbody>
    `;
    renderSummaryHeaders();
  }

  summaryHeaderRow.addEventListener('click', (ev) => {
    const th = ev.target.closest('th');
    if (!th || !th.dataset.sortKey) return;
    const key = th.dataset.sortKey;
    if (summaryState.key === key) {
      summaryState.dir = summaryState.dir === 'asc' ? 'desc' : 'asc';
    } else {
      summaryState.key = key;
      // Default: name asc, numeric desc (largest first).
      summaryState.dir = key === 'county' ? 'asc' : 'desc';
    }
    renderSummary();
  });

  document.getElementById('summaryBtn').addEventListener('click', () => {
    summaryModal.removeAttribute('hidden');
    renderSummary();
    // Refresh once zero-block counts arrive.
    ensureZeroBlockCodeSet().then(() => renderSummary()).catch(() => renderSummary());
    // Preload html2canvas so the image button is instant on click (preserves user-gesture for clipboard.write).
    loadHtml2Canvas().catch(() => { /* ignore — fallback handled in click handler */ });
  });
  document.getElementById('summaryCloseBtn').addEventListener('click', () => {
    summaryModal.setAttribute('hidden', 'hidden');
  });
  document.getElementById('summaryModalBackdrop').addEventListener('click', () => {
    summaryModal.setAttribute('hidden', 'hidden');
  });

  // Close any open modal on Escape (a11y).
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (!infoModal.hasAttribute('hidden')) {
      infoModal.setAttribute('hidden', 'hidden');
    } else if (!summaryModal.hasAttribute('hidden')) {
      summaryModal.setAttribute('hidden', 'hidden');
    }
  });

  // Copy summary table as TSV (paste-friendly into Slack/Discord/Email/Sheets).
  function buildSummaryTsv() {
    const rows = getSummaryRows();
    rows.sort((a, b) => compareSummaryRows(a, b, summaryState.key, summaryState.dir));
    const hasZero = Boolean(countyCoverageByName?.zeroByCounty)
      && Object.keys(countyCoverageByName.zeroByCounty).length > 0;
    const fmtPct = (v) => `${(v * 100).toFixed(1)}%`;
    const lines = [['#', 'County', 'Blocks', 'In Progress #', 'In Progress %', 'Unmapped #', 'Unmapped %'].join('\t')];
    rows.forEach((r, i) => {
      lines.push([
        i + 1,
        r.county,
        r.total,
        hasZero ? r.inProgress : '',
        hasZero ? fmtPct(r.inProgressPct) : '',
        hasZero ? r.unmapped : '',
        hasZero ? fmtPct(r.unmappedPct) : '',
      ].join('\t'));
    });
    const totalBlocks = rows.reduce((s, r) => s + r.total, 0);
    const totalUnmapped = rows.reduce((s, r) => s + r.unmapped, 0);
    const totalInProgress = totalBlocks - totalUnmapped;
    lines.push([
      '',
      'State total',
      totalBlocks,
      hasZero ? totalInProgress : '',
      hasZero && totalBlocks ? fmtPct(totalInProgress / totalBlocks) : '',
      hasZero ? totalUnmapped : '',
      hasZero && totalBlocks ? fmtPct(totalUnmapped / totalBlocks) : '',
    ].join('\t'));
    return lines.join('\n');
  }

  document.getElementById('summaryCopyBtn').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const text = buildSummaryTsv();
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      const original = btn.textContent;
      btn.textContent = '✓';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = original;
        btn.classList.remove('copied');
      }, 1200);
    } catch (e) {
      btn.textContent = '!';
      setTimeout(() => { btn.textContent = '⧉'; }, 1500);
    }
  });

  // Save the summary table as a JPG (preserves styling).
  let html2canvasPromise = null;
  function loadHtml2Canvas() {
    if (window.html2canvas) return Promise.resolve(window.html2canvas);
    if (html2canvasPromise) return html2canvasPromise;
    html2canvasPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/html2canvas-1.4.1/html2canvas.min.js';
      s.integrity = 'sha256-wA//PUmKqKYyqV4G03N01M68D14q11qg//dMv1T2vWw=';
      s.crossOrigin = 'anonymous';
      s.onload = () => resolve(window.html2canvas);
      s.onerror = () => reject(new Error('html2canvas load failed'));
      document.head.appendChild(s);
    });
    return html2canvasPromise;
  }

  document.getElementById('summaryImgBtn').addEventListener('click', (ev) => {
    const btn = ev.currentTarget;
    const original = btn.textContent;
    btn.textContent = '…';
    const root = document.getElementById('summaryExportRoot');
    const wrap = root && root.querySelector('.summary-table-wrap');

    const renderCanvas = async () => {
      const html2canvas = await loadHtml2Canvas();
      if (!root || !wrap) throw new Error('export root missing');
      // Temporarily un-clip the inner table-wrap so html2canvas captures every row.
      const prev = {
        maxHeight: wrap.style.maxHeight,
        overflow: wrap.style.overflow,
        height: wrap.style.height,
      };
      wrap.style.maxHeight = 'none';
      wrap.style.overflow = 'visible';
      wrap.style.height = 'auto';
      // Force layout flush so scrollHeight reflects the un-clipped content.
      void root.offsetHeight;
      const fullW = Math.max(root.scrollWidth, root.offsetWidth);
      const fullH = Math.max(root.scrollHeight, root.offsetHeight);
      try {
        return await html2canvas(root, {
          backgroundColor: '#ffffff',
          scale: 2,
          useCORS: true,
          width: fullW,
          height: fullH,
          windowWidth: fullW,
          windowHeight: fullH,
          scrollX: 0,
          scrollY: 0,
        });
      } finally {
        wrap.style.maxHeight = prev.maxHeight;
        wrap.style.overflow = prev.overflow;
        wrap.style.height = prev.height;
      }
    };

    // Fast-path: if html2canvas is already loaded (we preload it on modal open),
    // we can synchronously chain clipboard.write inside the gesture using Promise<Blob>.
    const html2canvasReady = Boolean(window.html2canvas);
    let clipboardWritePromise = null;
    let canvasPromise = null;

    if (html2canvasReady && navigator.clipboard && window.ClipboardItem) {
      canvasPromise = renderCanvas();
      const pngBlobPromise = canvasPromise.then(
        (canvas) => new Promise((resolve, reject) => {
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('png blob missing'))), 'image/png');
        })
      );
      try {
        clipboardWritePromise = navigator.clipboard.write([
          new ClipboardItem({ 'image/png': pngBlobPromise }),
        ]);
      } catch (err) {
        // Some browsers throw if Promise<Blob> isn't accepted. Fall back to resolved-blob path below.
        console.info('Clipboard sync write threw, will retry async:', err.message);
      }
    }

    (async () => {
      try {
        const canvas = await (canvasPromise || renderCanvas());

        // If we didn't kick off a sync clipboard write, try one now with a resolved Blob
        // (works in Firefox / older Chrome that doesn't accept Promise<Blob>).
        if (!clipboardWritePromise && navigator.clipboard && window.ClipboardItem) {
          try {
            const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
            if (pngBlob) {
              clipboardWritePromise = navigator.clipboard.write([
                new ClipboardItem({ 'image/png': pngBlob }),
              ]);
            }
          } catch (err) {
            console.info('Clipboard async write threw:', err.message);
          }
        }

        let clipboardOk = false;
        if (clipboardWritePromise) {
          try {
            await clipboardWritePromise;
            clipboardOk = true;
          } catch (err) {
            console.info('Clipboard write rejected:', err.message);
          }
        }

        // Always also produce a JPG download.
        const jpgBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
        if (jpgBlob) {
          const url = URL.createObjectURL(jpgBlob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `ca-atlas-summary-${new Date().toISOString().slice(0, 10)}.jpg`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        }

        btn.textContent = clipboardOk ? '✓' : '⤓';
        btn.title = clipboardOk
          ? 'Image copied to clipboard — paste with Ctrl/Cmd+V'
          : 'JPG downloaded (clipboard not available)';
      } catch (e) {
        console.warn('Summary image export failed:', e);
        btn.textContent = '!';
      } finally {
        setTimeout(() => {
          btn.textContent = original;
          btn.title = 'Save as JPG';
        }, 2000);
      }
    })();
  });
