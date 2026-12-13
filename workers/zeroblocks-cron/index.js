// Standalone Cloudflare Worker: daily cron job that pre-warms
// the ATLAS_KV "zeroblocks_v2" key used by the calbirds-atlas Pages Function.
//
// Deploy:  cd workers/zeroblocks-cron && wrangler deploy
// Trigger: daily at 02:00 UTC (configured in wrangler.toml)
// KV:      must use same namespace ID as the ATLAS_KV binding in ../../wrangler.toml

const WFS_BASE = 'https://geowebcache.ornith.cornell.edu/geoserver/wfs';
const PROJ_PERIOD = 'EBIRD_ATL_CA_2026';
// v2: tightened CQL — exclude blocks with any effort, not just complete-checklist count.
const KV_KEY = 'zeroblocks_v2';
const WFS_TIMEOUT_MS = 30000;
const ZERO_EFFORT_CQL_BASE = `num_complete=0 AND num_coded=0 AND total_hours=0`;

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refreshKv(env.ATLAS_KV));
  },
  async fetch() {
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  },
};

async function refreshKv(kv) {
  const blocks = await fetchFromWfs();
  if (blocks === null) {
    console.error('zeroblocks-cron: WFS fetch failed — KV not updated');
    return;
  }
  if (!blocks.length) {
    console.error('zeroblocks-cron: WFS returned no blocks — KV not updated');
    return;
  }
  const prev = await kv.getWithMetadata(KV_KEY);
  const prevTotal = Number(prev?.metadata?.total) || 0;
  if (prevTotal && blocks.length < prevTotal * 0.5) {
    console.error(`zeroblocks-cron: ${blocks.length} blocks vs ${prevTotal} before (over 50% drop) — KV not updated`);
    return;
  }
  await kv.put(KV_KEY, JSON.stringify(blocks), {
    metadata: {
      fetchedAt: Math.floor(Date.now() / 1000),
      total: blocks.length,
    },
  });
  console.log(`zeroblocks-cron: wrote ${blocks.length} zero-effort block codes to KV`);
}

async function fetchFromWfs() {
  const PAGE_SIZE = 2000;
  const CQL = `${ZERO_EFFORT_CQL_BASE} AND year_period='all' AND month_period='all' AND proj_period_id='${PROJ_PERIOD}'`;
  const all = [];
  const seen = new Set();
  let startIndex = 0;

  while (true) {
    const wfsUrl = new URL(WFS_BASE);
    wfsUrl.searchParams.set('SERVICE', 'WFS');
    wfsUrl.searchParams.set('VERSION', '2.0.0');
    wfsUrl.searchParams.set('REQUEST', 'GetFeature');
    wfsUrl.searchParams.set('typeName', 'clo:BBA_CA_EFFORT_MAP');
    wfsUrl.searchParams.set('count', String(PAGE_SIZE));
    wfsUrl.searchParams.set('startIndex', String(startIndex));
    // Required by GeoServer when paging a table without a primary key.
    wfsUrl.searchParams.set('sortBy', 'block_code');
    wfsUrl.searchParams.set('CQL_FILTER', CQL);
    wfsUrl.searchParams.set('propertyName', 'block_code');
    wfsUrl.searchParams.set('outputFormat', 'application/json');

    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), WFS_TIMEOUT_MS);
    let geojson;
    try {
      const res = await fetch(wfsUrl.toString(), {
        headers: { 'User-Agent': 'CalBirds-Atlas/1.0 (calbirds.org)' },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      geojson = await res.json();
    } catch (_) {
      return null;
    } finally {
      clearTimeout(tid);
    }

    const page = (geojson.features || []).map(f => f.properties?.block_code).filter(Boolean);
    for (const code of page) {
      if (seen.has(code)) continue;
      seen.add(code);
      all.push(code);
    }

    const matched = Number(geojson.numberMatched);
    const returned = Number(geojson.numberReturned);
    if (Number.isFinite(matched) && Number.isFinite(returned)) {
      if (startIndex + returned >= matched) break;
    } else if (page.length < PAGE_SIZE) {
      break;
    }

    if (!page.length) break;
    startIndex += PAGE_SIZE;
  }

  return all;
}
