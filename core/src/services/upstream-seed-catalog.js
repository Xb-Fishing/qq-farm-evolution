'use strict';

// Public release data only. No inventory, user id or credentials go into a request.
const { format } = require('node:url');
const { installedVersion, isNewer } = require('./program-version');
const { isInvalidPlant, isInvalidSeedId } = require('../config/invalidPlants');
const ROOT = require('node:path').resolve(__dirname, '../../..');
const PROJECT = 'Xb-Fishing/qq-farm-evolution';
const CACHE_MS = 30 * 60 * 1000;

async function readJson(hostname, pathname, limit, signal) {
  const response = await fetch(format({ protocol: 'https:', hostname, pathname }), {
    signal, redirect: 'error', credentials: 'omit',
  });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('catalog_unavailable');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error('catalog_too_large');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
}

async function fetchPublishedCatalog(signal) {
  const api = path => readJson('api.github.com', `/repos/${PROJECT}${path}`, 128 * 1024, signal);
  const release = await api('/releases/latest');
  const tag = release?.tag_name;
  if (release?.draft !== false || release?.prerelease !== false || typeof tag !== 'string'
    || !tag.startsWith('v') || !isNewer(installedVersion(ROOT), tag.slice(1))) return null;
  const ref = await api(`/git/ref/tags/${tag}`);
  const sha = ref?.object?.sha;
  if (ref?.ref !== `refs/tags/${tag}` || ref?.object?.type !== 'commit'
    || typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return null;
  if (/^[0-9a-f]{40}$/.test(release.target_commitish) && release.target_commitish !== sha) return null;
  const read = (path, limit) => readJson('raw.githubusercontent.com',
    `/${PROJECT}/${sha}/core/${path}`, limit, signal);
  const [pkg, items, plants, events] = await Promise.all([
    read('package.json', 64 * 1024),
    read('src/gameConfig/ItemInfo.json', 2 * 1024 * 1024),
    read('src/gameConfig/Plant.json', 1024 * 1024),
    read('src/gameConfig/EventPlants.json', 512 * 1024),
  ]);
  return pkg?.version === tag.slice(1) ? { items, plants, events } : null;
}

async function fetchCatalog(signal) {
  return fetchPublishedCatalog(signal);
}

const positive = n => Number.isSafeInteger(n) && n > 0;
const validName = name => typeof name === 'string' && name === name.trim()
  && name.length > 0 && name.length <= 64 && !/[\p{C}<>]/u.test(name);

function indexById(rows, rejectedSeeds) {
  if (!Array.isArray(rows) || rows.length > 20000) throw new Error('invalid_catalog');
  const byId = new Map();
  for (const row of rows) {
    if (rejectedSeeds && positive(row?.seed_id) && (!positive(row.id) || isInvalidPlant(row))) {
      rejectedSeeds.add(row.seed_id);
      continue;
    }
    if (!positive(row?.id) || byId.has(row.id)) throw new Error('ambiguous_catalog_id');
    byId.set(row.id, row);
  }
  return byId;
}

function disagrees(prior, row, fruit) {
  return prior && (prior.id !== row.id || prior.name !== row.name || prior.fruit !== fruit
    || (row.size != null && prior.size != null && prior.size !== row.size)
    || (row.land_level_need != null && prior.land_level_need != null
      && prior.land_level_need !== row.land_level_need));
}

// Never install remote rows in the local item, shop, fruit or sale indexes.
// A label is useful without a footprint, but it cannot authorize planting.
function buildCatalog({ items, plants, events }) {
  const ambiguous = new Set();
  const info = indexById(items);
  const regular = indexById(plants, ambiguous);
  const event = indexById(events, ambiguous);
  const result = new Map();
  const candidates = new Map();
  for (const row of info.values()) {
    if (row.type === 5 && validName(row.name) && !isInvalidSeedId(row.id))
      result.set(row.id, { item: { id: row.id, name: row.name, type: 5, catalogOnly: true } });
  }
  for (const row of [...regular.values(), ...event.values()]) {
    const id = row.seed_id;
    if (!positive(id) || isInvalidSeedId(id)) continue;
    const prior = candidates.get(id);
    const fruit = row.fruit_id ?? row.fruit?.id;
    const label = validName(row.name) ? `${row.name}种子` : '';
    const item = info.get(id);
    // EventPlants also supplies seeds absent from ItemInfo in official releases.
    if (row.display_only || !label || (item && (item.type !== 5 || item.name !== label || item.catalogOnly))
      || !positive(fruit) || fruit === id || row.id === id || row.id === fruit
      || (row.fruit?.id != null && row.fruit.id !== fruit) || disagrees(prior, row, fruit)
      || (regular.has(row.id) && regular.get(row.id).seed_id !== id)
      || (event.has(row.id) && event.get(row.id).seed_id !== id)) {
      ambiguous.add(id);
      continue;
    }
    if (!item && event.get(row.id) === row)
      result.set(id, { item: { id, name: label, type: 5, catalogOnly: true } });
    candidates.set(id, {
      id: row.id, name: row.name, fruit, size: row.size ?? prior?.size,
      land_level_need: row.land_level_need ?? prior?.land_level_need,
    });
  }
  for (const [id, plant] of candidates) {
    if (!result.has(id) || ambiguous.has(id) || ![1, 2].includes(plant.size)
      || !Number.isSafeInteger(plant.land_level_need) || plant.land_level_need < 0) continue;
    result.get(id).plant = plant;
  }
  return result;
}

function createCatalog(load = fetchCatalog, now = Date.now) {
  let index = new Map();
  let expiresAt = 0;
  let pending;
  function refresh() {
    if (pending || now() < expiresAt) return pending;
    // Tag resolution and four immutable blobs may outlive the panel request.
    // A transient read failure must not count as half an hour of valid data.
    pending = Promise.resolve().then(() => load(AbortSignal.timeout(30000)))
      .then(data => {
        index = data ? buildCatalog(data) : new Map();
        expiresAt = now() + CACHE_MS;
      })
      .catch(() => {
        index = new Map();
        expiresAt = now() + 60000;
      })
      .finally(() => { pending = undefined; });
    return pending;
  }
  return { refresh, get: id => now() < expiresAt ? index.get(id) : undefined };
}

// Bound the wait for labels independently of the background request. Reuse
// the completed index when the raw bag is served from the panel cache.
async function waitForLabels(request, milliseconds = 2500) {
  if (!request) return;
  let timer;
  try {
    await Promise.race([request, new Promise(resolve => { timer = setTimeout(resolve, milliseconds); })]);
  } finally {
    clearTimeout(timer);
  }
}

// Unit tests inject a synthetic catalog. Never let unrelated bag fixtures contact GitHub.
const catalog = createCatalog(process.env.NODE_TEST_CONTEXT ? () => null : fetchCatalog);
module.exports = { catalog, buildCatalog, createCatalog, fetchPublishedCatalog, waitForLabels };
