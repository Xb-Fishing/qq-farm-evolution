'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createCatalog, buildCatalog, fetchPublishedCatalog, waitForLabels } = require('../src/services/upstream-seed-catalog');

function fixture() {
  return {
    items: [
      { id: 789001, name: '白梅种子', type: 5, level: 70, price: 123, can_use: 1, sells: '1001:50' },
      { id: 789003, name: '红梅种子', type: 5 },
      { id: 789004, name: '紫梅种子', type: 5 },
      { id: 789005, name: '非种子', type: 4 },
      { id: 20001, name: '不覆盖种子', type: 5 },
    ],
    plants: [
      { id: 1789001, seed_id: 789001, name: '白梅', fruit: { id: 889001 }, size: 1, land_level_need: 2 },
      { id: 1789004, seed_id: 789004, name: '紫梅', fruit: { id: 889004 }, land_level_need: 1 },
    ],
    events: [
      { id: 1789002, seed_id: 789002, name: '金梅', fruit_id: 889002, size: 2, land_level_need: 3,
        count: 100, unlocked: true, lockedCount: 0 },
      { id: 1789005, seed_id: 789005, name: '非', fruit_id: 889005, size: 1, land_level_need: 1 },
      { id: 1789006, seed_id: 20001, name: '不覆盖', fruit_id: 889006, size: 2, land_level_need: 3 },
    ],
  };
}

test('only a stable tag from the official project can select immutable, bounded JSON reads', async t => {
  const sha = 'a'.repeat(40);
  const version = '991.0.4';
  const called = [];
  const release = { tag_name: `v${version}`, draft: false, prerelease: false };
  const ref = { ref: `refs/tags/v${version}`, object: { type: 'commit', sha } };
  const catalogs = fixture();
  const files = { 'package.json': { version }, 'ItemInfo.json': catalogs.items,
    'Plant.json': catalogs.plants, 'EventPlants.json': catalogs.events };
  const signal = AbortSignal.timeout(5000);
  const repo = '/Xb-Fishing/qq-farm-evolution';
  let failure = '';
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const uri = new URL(url);
    called.push(uri.pathname);
    assert.equal(uri.protocol, 'https:');
    assert.deepEqual(opts, { signal, redirect: 'error', credentials: 'omit' });
    assert.equal(uri.search, '');
    if (uri.hostname === 'api.github.com') {
      if (uri.pathname === `/repos${repo}/releases/latest`) return Response.json(release);
      assert.equal(uri.pathname, `/repos${repo}/git/ref/tags/v${version}`);
      return Response.json(ref);
    }
    assert.equal(uri.hostname, 'raw.githubusercontent.com');
    assert.ok(uri.pathname.startsWith(`${repo}/${sha}/core/`));
    if (failure === 'oversize' && uri.pathname.endsWith('package.json')) return new Response(new Uint8Array(65537));
    if (failure === 'http') return new Response('', { status: 503 });
    return Response.json(files[path.basename(uri.pathname)]);
  });
  assert.deepEqual(await fetchPublishedCatalog(signal), catalogs);
  assert.equal(called.length, 6);
  for (const key of ['draft', 'prerelease']) {
    release[key] = true;
    assert.equal(await fetchPublishedCatalog(signal), null);
    release[key] = false;
  }
  for (const bad of ['v0.0.1', 'v991.0.4-beta', 'v991.0.4/../other']) {
    release.tag_name = bad;
    assert.equal(await fetchPublishedCatalog(signal), null);
  }
  assert.equal(called.length, 11);
  release.tag_name = `v${version}`;
  ref.object.sha = 'main';
  assert.equal(await fetchPublishedCatalog(signal), null);
  ref.object.sha = sha;
  release.target_commitish = 'b'.repeat(40);
  assert.equal(await fetchPublishedCatalog(signal), null);
  release.target_commitish = sha;
  files['package.json'].version = '990.0.1';
  assert.equal(await fetchPublishedCatalog(signal), null);
  failure = 'oversize';
  await assert.rejects(fetchPublishedCatalog(signal), /catalog_too_large/);
  failure = 'http';
  await assert.rejects(fetchPublishedCatalog(signal), /catalog_unavailable/);
});

test('a seed label cannot imply plant identity, footprint, level or commerce permissions', () => {
  const data = fixture();
  const map = buildCatalog(data);
  assert.equal(map.get(789001).plant.size, 1);
  assert.equal(map.get(789001).plant.land_level_need, 2);
  assert.equal(map.get(789002).plant.size, 2);
  assert.equal(map.get(789002).plant.count, undefined);
  assert.equal(map.get(789002).plant.unlocked, undefined);
  assert.equal(map.get(789003).plant, undefined);
  assert.equal(map.get(789004).plant, undefined);
  assert.equal(map.get(789005), undefined);
  assert.deepEqual(map.get(789001).item, { id: 789001, name: '白梅种子', type: 5, catalogOnly: true });
  for (const change of [{ size: null }, { size: 0 }, { size: '1' }, { size: 3 },
    { land_level_need: undefined }, { land_level_need: -1 }, { id: 2020002 },
    { name: '不一致' }, { fruit: null }, { seed_id: 29999 }, { id: 0 }, { id: 789001 },
    { id: '1789001' }, { fruit_id: 889002 }, { fruit: { id: 789001 } }]) {
    const f = fixture();
    Object.assign(f.plants[0], change);
    assert.equal(buildCatalog(f).get(789001).plant, undefined);
  }
  const duplicate = { ...data.plants[0], id: 1789012 };
  data.plants.push(duplicate);
  assert.equal(buildCatalog(data).get(789001).plant, undefined);
  data.items.push(data.items[0]);
  assert.throws(() => buildCatalog(data), /ambiguous/);
});

test('event and regular rows may fill a missing field but cannot overwrite conflicting footprints', () => {
  const data = fixture();
  const event = { id: 1789001, seed_id: 789001, name: '白梅', fruit_id: 889001, size: 2 };
  data.events.push(event);
  assert.equal(buildCatalog(data).get(789001).plant, undefined);
  data.plants[0].size = 2;
  event.size = 1;
  assert.equal(buildCatalog(data).get(789001).plant, undefined);
  delete data.plants[0].size;
  assert.equal(buildCatalog(data).get(789001).plant.size, 1);
  event.land_level_need = 1;
  assert.equal(buildCatalog(data).get(789001).plant, undefined);
});

test('concurrent reads share one half-hour cache, expiry and failures withdraw all planting authority', async () => {
  let now = 1;
  let calls = 0;
  const catalog = createCatalog(async () => {
    if (++calls > 1) throw new Error('offline');
    return fixture();
  }, () => now);
  await Promise.all([catalog.refresh(), catalog.refresh()]);
  now += 1800000 - 1;
  await catalog.refresh();
  assert.equal(calls, 1);
  assert.equal(catalog.get(789002).plant.size, 2);
  now++;
  assert.equal(catalog.get(789002), undefined);
  await catalog.refresh();
  assert.equal(catalog.get(789002), undefined);
  await catalog.refresh();
  assert.equal(calls, 2);
  now += 60000;
  await catalog.refresh();
  assert.equal(calls, 3);
});

test('a slow catalog releases the panel while a single background request completes', async () => {
  let finish;
  const catalog = createCatalog(() => new Promise(resolve => { finish = resolve; }));
  const request = catalog.refresh();
  await waitForLabels(request, 5);
  assert.equal(catalog.get(789002), undefined);
  assert.equal(catalog.refresh(), request);
  finish(fixture());
  await request;
  assert.equal(catalog.get(789002).plant.size, 2);
});

test('real bag, picker and planting requests share verified metadata but never remote stock or sales', async t => {
  const data = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'catalog-bag-'));
  const old = process.env.FARM_DATA_DIR;
  process.env.FARM_DATA_DIR = data;
  t.after(() => {
    if (old === undefined) delete process.env.FARM_DATA_DIR;
    else process.env.FARM_DATA_DIR = old;
    fs.rmSync(data, { recursive: true, force: true });
  });
  function stub(name, value) {
    const file = require.resolve(`../src/${name}`);
    const before = require.cache[file];
    require.cache[file] = { id: file, filename: file, exports: value, loaded: true };
    t.after(() => {
      if (before) require.cache[file] = before;
      else delete require.cache[file];
    });
  }
  const config = require('../src/config/gameConfig');
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const { types } = proto;
  let level = 3;
  let clock = 1;
  let lookups = 0;
  let reads = 0;
  let skip = [];
  let prioritize = true;
  let afterPlant;
  let items = [{ id: 20001, count: 3 }];
  const calls = [];
  const catalog = createCatalog(async () => { lookups++; return fixture(); }, () => clock);
  stub('services/upstream-seed-catalog', { catalog, waitForLabels });
  stub('services/evolution-issue-inbox', { recordRuntimeIssue() {} });
  stub('services/status', { updateStatusGold() {} });
  stub('utils/utils', { ...require('../src/utils/utils'), log() {}, logWarn() {} });
  stub('utils/network', {
    getWs: () => 'fixture', isConnected: () => true, getWsErrorState: () => null,
    getUserState: () => ({ level, gid: 123, accountId: 'fixture' }),
    sendMsgAsync: async (_service, method, bytes) => {
      if (method === 'Bag') {
        reads++;
        return { body: types.BagReply.encode({ item_bag: { items } }).finish() };
      }
      assert.equal(method, 'Plant');
      const req = types.PlantRequest.decode(bytes);
      const seed = Number(req.items[0].seed_id);
      const ids = req.items.flatMap(row => row.land_ids.map(Number));
      calls.push({ seed, ids });
      afterPlant?.();
      const land = seed === 789002
        ? [{ id: ids[0], land_size: 2, plant: { id: 1789002 }, slave_land_ids: ids.slice(1) },
          ...ids.slice(1).map(id => ({ id, master_land_id: ids[0] }))]
        : ids.map(id => ({ id, plant: { id: 1789001 } }));
      return { body: types.PlantReply.encode({ land }).finish() };
    },
  });
  stub('models/store', { ...require('../src/models/store'), getPlantingStrategy: () => 'bag_priority',
    getBagSeedSkip: () => skip, getBagSeedPriority: () => [], getBagSeedLandRule: () => null,
    getPrioritize2x2Crops: () => prioritize, getPlantOrderRandom: () => false, getPlantDelaySeconds: () => 0 });
  stub('services/farm-api', { getShopInfo: assert.fail, buyGoods: assert.fail, getSeedShopId: assert.fail });
  stub('services/farm-fertilizer', { runFertilizerByConfig: () => {} });
  stub('services/analytics', { getPlantRankings: () => [] });
  const bag = require('../src/services/warehouse');
  const planting = require('../src/services/planting-service');
  // Check the released seed IDs end to end, including the two distinct pumpkins.
  const tables = { items: require('../src/gameConfig/ItemInfo.json'), plants: require('../src/gameConfig/Plant.json'),
    events: require('../src/gameConfig/EventPlants.json') };
  const upstream = buildCatalog(tables);
  const quads = [20046, 20416, 21032, 29003, 29004, 29005, 29998];
  const singles = [20108, 20129, 20264, 20329, 20375, 20883, 21037, 21050, 21251, 21353, 21380, 21404, 26032];
  const controls = [20040, 20307, 26038, 26084];
  for (const seed of [...quads, ...singles, ...controls]) {
    const size = quads.includes(seed) ? 2 : 1;
    const crop = config.getPlantBySeedId(seed);
    assert.equal(crop.size, size, String(seed));
    assert.equal(crop.land_level_need, 1);
    assert.equal(bag.getBagSeedsFromItems([{ id: seed, count: 1 }])[0].plantSize, size);
    assert.equal(planting.getPlantSizeBySeedId(seed), size);
    if (quads.includes(seed) || controls.includes(seed)) {
      assert.equal(upstream.get(seed).plant.size, size);
      assert.equal(upstream.get(seed).plant.id, crop.id);
      assert.equal(upstream.get(seed).plant.fruit, crop.fruit.id);
    }
  }
  assert.equal(config.getPlantById(1060032).name, '金盏花');
  assert.equal(config.getPlantByFruitId(46032).id, 1026032);
  assert.equal(config.getPlantBySeedId(26032).id, 1026032);
  assert.equal(config.getPlantById(1020207).name, '绣球花');
  assert.equal(config.getPlantBySeedId(20207), undefined);
  assert.equal(planting.getPlantSizeBySeedId(20207), 0);
  assert.equal(bag.getBagSeedsFromItems([{ id: 20207, count: 1 }])[0].plantSize, 0);
  assert.equal(upstream.get(20207)?.plant, undefined);
  const [known] = await bag.getBagSeedsForPanel();
  assert.equal(lookups, 0);
  bag.invalidatePanelBagCache();
  items.push({ id: 789001, count: 2 }, { id: 789001, count: 3, is_locked: true },
    { id: 789002, count: 1 }, { id: 789003, count: 3 }, { id: 789004, count: 9 }, { id: 789005, count: 8 });
  const [detail, picker] = await Promise.all([bag.getBagDetail(), bag.getBagSeedsForPanel()]);
  assert.equal(reads, 2);
  assert.equal(lookups, 1);
  assert.deepEqual(picker.find(s => s.seedId === 20001), known);
  const byId = id => picker.find(s => s.seedId === id);
  assert.equal(byId(789001).count, 5);
  assert.equal(byId(789001).requiredLevel, 2);
  assert.equal(byId(789002).plantSize, 2);
  assert.equal(byId(789002).count, 1);
  assert.equal(byId(789003).plantSize, 0);
  assert.equal(byId(789003).mappingStatus, 'item_only');
  assert.equal(byId(789004).plantSize, 0);
  assert.equal(byId(789005), undefined);
  const entry = detail.items.find(row => row.id === 789002);
  assert.equal(entry.name, '金梅种子');
  assert.equal(entry.plantSize, 2);
  assert.ok(!entry.sellable && !entry.usable);
  assert.equal(config.getPlantBySeedId(789002), undefined);
  assert.equal(config.getItemById(789001), undefined);
  assert.equal(planting.getPlantSizeBySeedId(789001), 0, 'shop gets no new purchasing authority');
  assert.deepEqual(detail.seedRecognition.issues.filter(x => x.kind === 'seed_footprint_unverified')
    .map(x => x.itemId), [789003, 789004]);

  items = items.filter(i => i.id !== 20001);
  const ids = [1, 2, 5, 6];
  const lands = ids.map(id => ({ id, unlocked: true }));
  const noReservation = async () => {
    const result = await planting.plantPrioritized2x2Crops(ids, lands, 'fixture');
    assert.deepEqual(result.reservedLandIds, []);
    assert.equal(result.plantedCount, 0);
  };
  level = 1;
  await noReservation();
  assert.equal((await planting.plantFromBagSeeds(ids, 'fixture')).totalPlanted, 0);
  level = 3;
  skip = [789002];
  await noReservation();
  skip = [];
  prioritize = false;
  await noReservation();
  prioritize = true;
  const large = items.find(row => row.id === 789002);
  large.count = 0;
  await noReservation();
  large.count = 1;
  large.is_locked = true;
  await noReservation();
  large.is_locked = false;
  assert.equal((await planting.plantPrioritized2x2Crops(ids, lands, 'fixture')).occupiedCount, 4);
  assert.deepEqual(calls, [{ seed: 789002, ids: [5, 6, 1, 2] }]);
  items[0].count = 1;
  assert.equal((await planting.plantFromBagSeeds(ids, 'fixture', lands, { batch: true })).totalPlanted, 1);
  assert.deepEqual(calls.slice(1), [{ seed: 789001, ids: [1] }]);
  // Expiry between two ready groups releases the unused four plots.
  large.count = 2;
  const all = [1, 2, 3, 4, 5, 6, 7, 8];
  afterPlant = () => { clock += 1800000; };
  const partial = await planting.plantPrioritized2x2Crops(all, all.map(id => ({ id, unlocked: true })), 'fixture');
  assert.equal(partial.plantedCount, 1);
  assert.deepEqual(partial.reservedLandIds, calls[2].ids);
  assert.equal((await planting.plantFromBagSeeds(ids, 'fixture', lands,
    { bagSeeds: picker.filter(x => x.seedId !== 20001) })).totalPlanted, 0);
  assert.equal(calls.length, 3);
  assert.equal(lookups, 1);
});
