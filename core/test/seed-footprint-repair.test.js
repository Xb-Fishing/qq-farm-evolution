const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os'); const crypto = require('node:crypto');
const temp = fs.realpathSync(os.tmpdir()); const prefix = path.resolve(temp, 'farm-single-footprint-');
assert.equal(path.dirname(prefix), temp);
const data = fs.mkdtempSync(prefix); process.env.FARM_DATA_DIR = data;
const base = path.resolve(__dirname, '../src/gameConfig');
const files = [__filename, ...['EventPlants.json', 'EventItems.json', 'seed_images_named/event-seed-sources.json'].map(x => path.resolve(base, x))];
const fingerprint = () => files.map(file => ({ mode: fs.statSync(file).mode & 0o777, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }));
const before = fingerprint(); const config = require('../src/config/gameConfig');
const { loadProto, types } = require('../src/utils/proto');
const displayItems = new Map([
  [6011, '小兔子'], [6012, '发疯大葱'], [1009, '纪行之证'], [1010, '卡牌碎片·川蜀'], [1103, '探险经验'],
  [8010011, '宠物香肠'], [8010014, '麻婆豆腐'], [8010021, '红薯干'], [8010024, '钵钵鸡'],
  [8010031, '大鸡腿'], [8010034, '张飞牛肉'], [8010041, '奶酪'], [8010044, '担担面'],
  [8010051, '肉干'], [8010054, '回锅肉'], [70110000, '绣花'], [70110001, '茶杯'],
  [70110003, '小铜锅'], [70110004, '麻将'], [70110008, '火把'],
]);
const cases = [
  [20525, 1020525, 40525, '森野甜莓'], [20526, 1020526, 40526, '森野白桃'],
  [20527, 1020527, 40527, '森野甜橙'], [20528, 1020528, 40528, '森野红柚'],
  [20529, 1020529, 40529, '森野芭乐'], [21435, 1021435, 41435, '森野柿子'],
  [20021, 1020021, 40021, '森野可可豆'],
];
test.before(async () => { await loadProto(); });
test.after(() => { try { assert.deepEqual(fingerprint(), before); } finally { assert.equal(path.dirname(data), temp); fs.rmSync(data, { recursive: true, force: true }); } });
function replaceModules(replacements) {
  const old = replacements.map(([name]) => { const id = require.resolve(name); return [id, require.cache[id]]; });
  replacements.forEach(([, value], i) => { if (value) require.cache[old[i][0]] = { exports: value }; else delete require.cache[old[i][0]]; });
  return () => { for (const [id, value] of old) { if (value) require.cache[id] = value; else delete require.cache[id]; } };
}
function warehouseFixture(t, items = [], sale = false) {
  const calls = []; const logs = []; const store = require('../src/models/store'); const utils = require('../src/utils/utils');
  t.after(replaceModules([
    ['../src/utils/network', { getWs: () => 'synthetic-open-connection', isConnected: () => true, getUserState: () => ({ accountId: 'synthetic-footprint', level: 1, gold: 0 }), getWsErrorState: () => null,
      sendMsgAsync: async (_service, method) => { calls.push(method); assert.equal(method, 'Bag', 'fixture permits no economic game write'); return { body: types.BagReply.encode({ item_bag: { items } }).finish() }; } }],
    ['../src/utils/utils', { ...utils, log: (_tag, message, meta) => logs.push({ message, meta }), logWarn: () => {} }],
    ['../src/models/store', { ...store, isAutomationOn: () => sale }], ['../src/services/warehouse', null],
  ]));
  return { warehouse: require('../src/services/warehouse'), calls, logs };
}
for (const [seed, plantId, fruitId, name] of cases) test(`${name} follows its reviewed single-plot mapping through the real bag priority entry`, t => {
  const plant = config.getPlantBySeedId(seed);
  assert.ok(plant, 'reviewed current seed must have its Plant mapping');
  assert.equal(plant.id, plantId); assert.equal(plant.size, 1); assert.equal(plant.land_level_need, 1);
  assert.deepEqual(plant.fruit, { id: fruitId, count: 10 }); assert.equal(config.getPlantByFruitId(fruitId).id, plantId);
  const f = warehouseFixture(t); const [dto] = f.warehouse.getBagSeedsFromItems([{ id: seed, count: 2 }]);
  assert.equal(dto.name, `${name  }种子`); assert.equal(dto.plantSize, 1); assert.equal(dto.mappingStatus, 'mapped');
  assert.equal(dto.requiredLevel, 1, 'ItemInfo display level must not replace Plant land requirement');
  assert.ok(dto.image); assert.equal(f.logs.some(x => x.meta?.event === 'bag_seed_detect'), false); assert.deepEqual(f.calls, []);
});

test('actual BagReply decoding clears all seven known footprint gaps while keeping existing four-grid and images', async t => {
  const items = [...cases.map(([id], i) => ({ id, count: 1, uid: 8000 + i })), { id: 29005, count: 1, uid: 8010 }];
  const f = warehouseFixture(t, items); const bag = await f.warehouse.getBagDetail();
  for (const [seed] of cases) assert.equal(bag.items.find(x => x.id === seed)?.plantSize, 1);
  assert.equal(bag.items.find(x => x.id === 29005)?.plantSize, 2);
  assert.equal(bag.seedRecognition.issues.some(x => ['seed_footprint_unverified', 'seed_icon_missing'].includes(x.kind)), false);
  assert.deepEqual(f.calls, ['Bag']);
});

test('new mappings do not allow selling milk-tea recipe ingredients with conditional-only prices', async t => {
  for (const [, plant, fruit] of cases) {
    assert.equal(config.getPlantByFruitId(fruit)?.id, plant);
    const info = config.getItemById(fruit); assert.equal(info.sells, null); assert.equal(info.official_type, 6);
    assert.equal(info.sell_cond, '活动区间外:2026110101'); assert.ok(info.cond_sells); assert.ok(info.evidence);
  }
  const f = warehouseFixture(t, cases.map(([, , id], i) => ({ id, count: 10, uid: 8100 + i })), true);
  await f.warehouse.sellAllFruits(); assert.deepEqual(f.calls, ['Bag'], 'all conditional-only fruit must produce zero Sell');
});

test('Cornus bag now has a verified single plot and its ordinary fruit retains an unconditional sale class', async t => {
  const f = warehouseFixture(t, [{ id: 20165, count: 6, uid: 8101 }]);
  const bag = await f.warehouse.getBagDetail();
  assert.equal(bag.items.find(row => row.id === 20165)?.plantSize, 1);
  assert.equal(bag.seedRecognition.issues.some(row => Number(row.seedId) === 20165 && row.kind === 'seed_footprint_unverified'), false);
  assert.equal(config.getPlantByFruitId(40165).id, 1020165);
  assert.equal(config.getItemById(40165).sell_cond == null, true);
  assert.match(String(config.getItemById(40165).sells), /^1001:/);
  assert.deepEqual(f.calls, ['Bag']);
});

test('travel display names grant no planting, use or sale rights and coupons are not planting experience', async t => {
  const rows = [...displayItems.keys(), 1101, 1002].map((id, i) => ({ id, count: i + 1, uid: 8100 + i }));
  const f = warehouseFixture(t, rows, true);
  const bag = await f.warehouse.getBagDetail();
  for (const [id, name] of displayItems) {
    const entry = bag.items.find(item => item.id === id);
    assert.equal(entry.name, name);
    assert.equal(entry.itemType, 0);
    assert.equal(entry.sellable, false);
    assert.equal(entry.usable, false);
    assert.equal(config.isSeedItem(id), false);
    assert.equal(config.getPlantBySeedId(id), undefined);
    assert.equal(bag.seedRecognition.issues.some(issue => issue.itemId === id), false);
  }
  assert.equal(bag.items.find(item => item.id === 1002).name, '点券');
  assert.equal(bag.items.find(item => item.id === 1101).category, 'exp');
  assert.equal((await f.warehouse.getCurrentTotalsFromBag()).exp, rows.length - 1);
  assert.deepEqual(f.warehouse.getBagSeedsFromItems(rows), []);
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.calls, ['Bag', 'Bag', 'Bag']);
});

test('unrelated entries and rare/golden meanings are preserved; reviewed defaults are explicit', () => {
  const plants = JSON.parse(fs.readFileSync(path.join(base, 'EventPlants.json'))); const items = JSON.parse(fs.readFileSync(path.join(base, 'EventItems.json')));
  const hash = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
  const selectedPlants = new Set([...cases.map(x => x[1]), 1020165, 1022254]); const selectedFruits = new Set(cases.map(x => x[2]));
  // Separately covered by game-update-panel's actual catalog/plant/item behavior checks.
  const novemberPlants = new Set([1020381, 1020397, 1020399, 1021080, 1021082, 1021096, 1021097, 1021099, 1021100, 1020374, 1020398, 1020457, 1020107, 1021084, 1021111, 1020117, 1020119, 1020173, 1020125, 1020189]);
  const novemberItems = new Set([20381, 40381, 20397, 40397, 20399, 40399, 21080, 41080, 21082, 41082, 21096, 41096, 21097, 41097, 21099, 41099, 21100, 41100, 20374, 40374, 20398, 40398, 20457, 40457, 21084, 41084, 21111, 41111, 20117, 40117, 20119, 40119, 20173, 40173, 20125, 40125, 20189, 40189]);
  assert.equal(plants.filter(row => row.id === 1020165).length, 1);
  assert.deepEqual([config.getPlantBySeedId(20165)?.id, config.getPlantBySeedId(20165)?.size, config.getPlantBySeedId(20165)?.fruit.id], [1020165, 1, 40165]);
  // Exact additions independently exercised by oil-tea-item-evidence.test.js;
  // the historical unrelated-row hashes remain unchanged.
  // Pasture mapping is independently verified by pasture-seed-repair.test.js.
  const oilTeaPlants = new Set([1020530]);
  const pasturePlants = new Set([1020040]);
  const oilTeaItems = new Set([20530, 40530, 1040529, 1040530]);
  // Both winter rows are checked with exact values in future-calendar-seed-items.test.js.
  const winterPlants = new Set([1026038, 1126038, 1026084, 1126084]);
  // Exact red-sweet-potato crop and item rows are exercised by sweet-potato-trade.test.js.
  const sweetPotatoPlants = new Set([1020307, 1120307]);
  const sweetPotatoItems = new Set([20307, 40307, 1040307, 1032, 1033]);
  // Verify only the reviewed footprint changes, then reproduce the original
  // digest, including the exact names, fruit mappings and growth phases.
  const historical = [20883, 29003, 21353, 20264, 21404, 20108, 21037, 26032, 21050, 21251, 21380, 20129, 20375, 20329];
  const legacy = plants.find(row => row.id === 1060032);
  assert.deepEqual(legacy, { id: 1060032, seed_id: null, asset_name: 'Crop_6032', name: '金盏花', display_only: true });
  const original = plants.filter(row => row !== legacy).map(row => {
    if (row.seed_id === 20207) {
      const { display_only, ...other } = row;
      assert.equal(display_only, true);
      return other;
    }
    if (!historical.includes(row.seed_id)) return row;
    assert.equal(row.land_level_need, 1);
    assert.equal(row.size, row.seed_id === 29003 ? 2 : 1);
    const old = { ...row };
    delete old.land_level_need;
    if (![20883, 29003].includes(row.seed_id)) delete old.size;
    if (old.seed_id === 26032) {
      assert.equal(old.id, 1026032);
      old.id = 1060032;
    }
    return old;
  });
  assert.equal(hash(original.filter(x => !selectedPlants.has(x.id) && !novemberPlants.has(x.id) && !oilTeaPlants.has(x.id) && !pasturePlants.has(x.id)
    && !winterPlants.has(x.id) && !sweetPotatoPlants.has(x.id))), '74e6c25a895ffe9d969e1bdf17486181a82c1e9fbca3da295a36bc877d652a9d');
  // Preserve the original reviewed rows/hash while permitting the separately
  // verified reward additions, this one resolved image-provenance annotation,
  // and the separately verified golden-fruit rows asserted independently below.
  // Surprise gift packs are independently checked by activity-catalog-updates.
  const rewardAdditions = new Set([101616, 101617, 2163, 202011, 203012, 205011, 206011, 207012, 208012,
    210031, 210032, 210033, 210034, 210035, 210036, 210037,
    210016, 210026, 210012, 210022, 210013, 210023, 210014, 210024, 210015, 210025, 210011, 210021, 210017, 210027, 210041, 210042, 210043, 401007, 210044, 210045, 210046, 210047]);
  const goldenFruitAdditions = new Set([1040165, 1040526, 1049005, 1040528, 1042254, 1040527, 1040021, 1041435]);
  // 204011 is excluded from rewardAdditions on purpose: it is this round's separately
  // verified milk-tea tower-skin decoration, asserted independently as type 18 below.
  const decorationAdditions = new Set([204011]);
  // Independently covered by the official type35 metadata, exact images and real zero-Sell bag regression.
  const collectionAdditions = new Set([700001, 700002, 700003, 700004, 700005, 700006, 710001, 710002, 710003, 710004, 710005, 710006, 720001, 720002, 720003, 720004, 720005, 720006, 730001, 730002, 730003, 730004, 730005, 730006, 740001, 740002, 740003, 740004, 740005, 740006]);
  // Real Bag classification and exact images are covered by season-seed-gift-packs.
  const seedGiftPacks = new Set([101620, 101621, 101622, 101623]);
  for (const id of seedGiftPacks) {
    assert.equal(items.filter(x => x.id === id).length, 1);
    assert.equal(config.getItemById(id).type, 11);
    assert.equal(config.isSeedItem(id), false);
    assert.equal(config.getPlantBySeedId(id), undefined);
  }
  // Verified pasture mapping and feed protection: pasture-seed-repair.test.js.
  // Unknown-seed controls remain covered by bag-seed-safety.test.js.
  // These additional non-seeds have independent real Bag/Sell/icon coverage in
  // ranch-inventory-items.test.js; keep the original historical-row hash intact.
  const ranchInventoryItems = new Set([1007, 1008, 1102, 3003, 1075006]);
  assert.equal(items.filter(row => row.id === 1008).length, 1);
  // Exact calendar seed and winter fruit rows and images: future-calendar-seed-items.test.js.
  const futureCalendarSeeds = new Set([26038, 26084]);
  const winterFruits = new Set([46038, 1046038, 46084, 1046084]);
  for (const [id, name] of displayItems)
    assert.deepEqual(items.filter(row => row.id === id), [{ id, name, auto_sell: false }]);
  // Exact labels, images, types and transaction boundaries are covered by client-item-catalog.
  const seasonalCatalog = new Set([1050, 300001, 67002, 67003, 67004, 67005]);
  for (const id of seasonalCatalog) {
    const rows = items.filter(row => row.id === id);
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['auto_sell', 'catalogOnly', 'id', 'image', 'name', 'type']);
  }
  // Bag display and transaction boundaries for these additions are covered by bag-seed-recognition.test.js.
  const displayCurrencies = new Map([[1036, '厨神券'], [1055, '星尘'], [1056, '祈愿券']]);
  for (const [id, name] of displayCurrencies) {
    const rows = items.filter(row => row.id === id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, name);
    assert.equal(rows[0].catalogOnly, true);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['catalogOnly', 'evidence', 'id', 'name']);
  }
  const originalItems = items.filter(x => !seasonalCatalog.has(x.id) && !displayCurrencies.has(x.id) && !displayItems.has(x.id)
    && ![22254, 42254, 20040, 7001].includes(x.id) && !selectedFruits.has(x.id) && !rewardAdditions.has(x.id)
    && !goldenFruitAdditions.has(x.id) && !decorationAdditions.has(x.id) && !novemberItems.has(x.id) && !collectionAdditions.has(x.id) && !seedGiftPacks.has(x.id) && !oilTeaItems.has(x.id) && !ranchInventoryItems.has(x.id)
    && !futureCalendarSeeds.has(x.id) && !winterFruits.has(x.id) && !sweetPotatoItems.has(x.id))
    .map(x => x.id !== 210048 ? x : { ...x, evidence: x.evidence.replace(
      '专属图按固定客户端提取快照核验，精确来源见seed_images_named/event-seed-sources.json',
      '专属图标暂缺官方资源证据，保留通用回退，不以其他道具图顶替',
    ) });
  assert.equal(hash(originalItems), '4baaa0138392f234b1a06ca7dd2161537b8de7cdf9ce8932e5bd950fb072ebe6');
  // Reviewed golden fruits: registered exactly once as type-17 fruits, never as seeds
  // or Plants — the size-2 source plant behind 1049005 does not turn its fruit into a seed.
  for (const [id, name] of [[1040165, '黄金·茱萸'], [1040526, '黄金·森野白桃'], [1049005, '黄金·森野黄金芽'], [1040528, '黄金·森野红柚'], [1042254, '黄金·天山红枫'], [1040527, '黄金·森野甜橙'], [1040021, '黄金·森野可可豆'], [1041435, '黄金·森野柿子']]) {
    const rows = items.filter(x => x.id === id);
    assert.equal(rows.length, 1, `${id} must be registered exactly once`);
    assert.equal(rows[0].name, name); assert.equal(rows[0].type, 17);
    assert.equal(config.getPlantByFruitId(id), undefined); assert.equal(config.getPlantBySeedId(id), undefined);
    assert.equal(config.isSeedItem(id), false);
  }
  // Separately verified 204011: a type-18 decoration with no Plant mapping —
  // its direct coin price must never grant seed or automatic-sale semantics.
  const decorationRows = items.filter(x => x.id === 204011);
  assert.equal(decorationRows.length, 1, '204011 must be registered exactly once');
  assert.equal(decorationRows[0].name, '金露云酪'); assert.equal(decorationRows[0].type, 18);
  assert.equal(decorationRows[0].sells, '1001:1000000');
  assert.equal(config.getPlantBySeedId(204011), undefined); assert.equal(config.getPlantByFruitId(204011), undefined);
  assert.equal(config.isSeedItem(204011), false);
  for (const [seed, plant] of cases) assert.equal(plants.find(x => x.id === plant && x.seed_id === seed)?.size, 1);
  assert.equal(config.getPlantBySeedId(29005).size, 2); assert.equal(config.getPlantBySeedId(29004).size, 2);
  assert.equal(config.getPlantByFruitId(1040525), undefined, 'golden fruit does not become a seed-bearing Plant');
  assert.equal(new Set(plants.map(x => x.id)).size, plants.length); assert.equal(new Set(items.map(x => x.id)).size, items.length);
  const provenance = JSON.parse(fs.readFileSync(path.join(base, 'seed_images_named/event-seed-sources.json'))).reviewedPlantMappings;
  assert.ok(provenance, 'selected default-size registrations must retain reviewed provenance');
  assert.equal(provenance.sourceGrade, 'reviewed_public_client_snapshot');
  assert.equal(provenance.sizeEvidence, 'reviewed_client_default_single_plot');
  assert.deepEqual(provenance.mappings.map(x => [x.seedId, x.plantId, x.fruitId, x.size, x.sourceSize]), [...cases.map(x => [x[0], x[1], x[2], 1, null]), [22254, 1022254, 42254, 1, null]]);
});

test('real planting selects one plot for the confirmed seed and leaves truly unknown seeds unplanted', async t => {
  const f = warehouseFixture(t); const seeds = f.warehouse.getBagSeedsFromItems([{ id: 20525, count: 1 }, { id: 799991, count: 1, showName: '合成未知种子' }]);
  assert.equal(seeds.find(x => x.seedId === 799991).plantSize, 0);
  const calls = []; const restore = replaceModules([
    ['../src/services/warehouse', { getBagSeeds: async () => seeds }], ['../src/services/planting-service', null],
    ['../src/utils/network', { getUserState: () => ({ accountId: 'synthetic-footprint', level: 1 }), getWsErrorState: () => null,
      sendMsgAsync: async (_service, method, bytes) => { assert.equal(method, 'Plant'); const row = types.PlantRequest.decode(bytes).items[0]; calls.push({ seed: Number(row.seed_id), ids: row.land_ids.map(Number) });
        return { body: types.PlantReply.encode({ land: [{
          id: 1, land_size: 1, plant: { id: config.getPlantBySeedId(Number(row.seed_id)).id },
        }] }).finish() }; } }],
    ['../src/services/farm-api', { getShopInfo: async () => { throw new Error('unexpected_shop'); }, buyGoods: async () => { throw new Error('unexpected_buy'); }, getSeedShopId: () => 1, removePlant: async () => ({}) }],
    ['../src/services/farm-fertilizer', { runFertilizerByConfig: async () => ({}) }], ['../src/services/analytics', { getPlantRankings: () => [] }],
    ['../src/models/store', { getPlantingStrategy: () => 'bag_priority', getPreferredSeed: () => 0, getBagSeedSkip: () => [], getBagSeedPriority: () => [], getBagSeedFallbackStrategy: () => 'level', getPrioritize2x2Crops: () => true, getPlantOrderRandom: () => false, getPlantDelaySeconds: () => 0 }],
    ['../src/utils/behavior', { shuffleInPlace: () => {}, pauseSeconds: async () => {} }],
  ]);
  try {
    const planting = require('../src/services/planting-service');
    const result = await planting.autoPlantEmptyLands([], [1], [{ id: 1, unlocked: true }]);
    assert.equal(result.plantedCount, 1); assert.equal(result.occupiedCount, 1);
    assert.deepEqual(calls, [{ seed: 20525, ids: [1] }]);
  } finally { restore(); }
});


test('reviewed maple seed is recognized through real BagReply with its dedicated image and one plot', async t => {
  assert.equal(config.getItemById(22254).name, '天山红枫种子');
  assert.equal(config.isSeedItem(22254), true);
  const plant = config.getPlantBySeedId(22254);
  assert.equal(plant.id, 1022254); assert.equal(plant.size, 1);
  assert.deepEqual(plant.fruit, { id: 42254, count: 48 });
  const f = warehouseFixture(t, [{ id: 22254, uid: 8201, count: 3 }]);
  const bag = await f.warehouse.getBagDetail(); const seed = bag.items.find(x => x.id === 22254);
  assert.equal(seed.name, '天山红枫种子'); assert.equal(seed.plantSize, 1);
  assert.ok(seed.image); assert.equal(bag.seedRecognition.issues.some(x => Number(x.seedId) === 22254), false);
  assert.deepEqual(f.calls, ['Bag']);
});

test('actual automatic sale selects ordinary maple fruit and excludes its seed and conditional ingredients', async t => {
  const items = [{ id: 22254, uid: 8201, count: 3 }, { id: 42254, uid: 8202, count: 10 }, { id: 40526, uid: 8203, count: 10 }];
  const calls = []; const sold = []; const store = require('../src/models/store');
  const utils = require('../src/utils/utils');
  t.after(replaceModules([
    ['../src/utils/network', { getWs: () => 'synthetic-open-connection', isConnected: () => true, getUserState: () => ({ accountId: 'synthetic-maple', level: 100, gold: 0 }), getWsErrorState: () => null,
      sendMsgAsync: async (_service, method, body) => {
        calls.push(method);
        if (method === 'Bag') return { body: types.BagReply.encode({ item_bag: { items } }).finish() };
        assert.equal(method, 'Sell', 'fixture allows only simulated Bag and Sell');
        const request = types.SellRequest.decode(body); sold.push(...request.items.map(x => Number(x.id)));
        return { body: types.SellReply.encode({ sell_items: request.items, get_items: [{ id: 1001, count: 2800 }] }).finish() };
      } }],
    ['../src/utils/utils', { ...utils, log() {}, logWarn() {} }],
    ['../src/models/store', { ...store, isAutomationOn: () => true }], ['../src/services/warehouse', null],
  ]));
  await require('../src/services/warehouse').sellAllFruits();
  assert.deepEqual(sold, [42254]); assert.deepEqual(calls, ['Bag', 'Sell']);
});
