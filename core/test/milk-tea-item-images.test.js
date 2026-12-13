'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const root = path.resolve(__dirname, '../..');
const tempRoot = fs.realpathSync(os.tmpdir());
const prefix = path.resolve(tempRoot, 'farm-milk-reward-images-');
assert.equal(path.dirname(prefix), tempRoot);
assert.ok(!tempRoot.startsWith(root + path.sep));
const dataDir = fs.mkdtempSync(prefix);
const savedEnv = { data: process.env.FARM_DATA_DIR, account: process.env.FARM_ACCOUNT_ID };
process.env.FARM_DATA_DIR = dataDir;
process.env.FARM_ACCOUNT_ID = 'synthetic-milk-reward-images';
const base = path.resolve(root, 'core/src/gameConfig/seed_images_named');
const BUNDLE_REWARD_SPECS = [
  [210016, "海贝桌椅", "icon_zhuoyi02", 32],
  [210026, "青柠桌椅", "icon_zhuoyi03", 32],
  [210012, "冰雪木门", "icon_men02", 32],
  [210022, "青藤木门", "icon_men03", 32],
  [210013, "冰雪款窗", "icon_chuang02", 32],
  [210023, "焦糖款窗", "icon_chuang03", 32],
  [210014, "浅砖墙面", "icon_qiangmian02", 32],
  [210024, "苔石墙面", "icon_qiangmian03", 32],
  [210015, "花砖地板", "icon_diban02", 32],
  [210025, "人字地板", "icon_diban03", 32],
  [210011, "椰风屋顶", "icon_wuding02", 32],
  [210021, "森野屋顶", "icon_wuding03", 32],
  [210017, "珍奶装饰", "icon_zhuangshi02", 32],
  [210027, "叶语装饰", "icon_zhuangshi03", 32],
  [210041, "蜜熊屋顶", "icon_wuding05", 32],
  [210042, "蜜熊木门", "icon_men05", 32],
  [210043, "蜜熊窗", "icon_chuang05", 32],
  [401007, "缤纷奶茶铭牌", "icon_nameplate_S4_1", 10],
  [210044, "蜜熊墙面", "icon_qiangmian05", 32],
  [210045, "蜜熊地板", "icon_diban05", 32],
  [210046, "蜜熊桌椅", "icon_zhuoyi05", 32],
  [210047, "蜜熊装饰", "icon_zhuangshi05", 32],
];
const specs = [
  [1041, '奶茶券', 'icon_s4_ticket'],
  [1042, '宣传喇叭', 'icon_s4_boost'],
  [2163, '缤纷奶茶头像框', 'img_avatar_S4_1'],
  [202011, '缤纷奶茶木牌', 'icon_skin_board_10'],
  [203012, '缤纷奶茶栅栏', 'icon_skin_barrier_11'],
  [205011, '缤纷奶茶狗屋', 'icon_skin_doghouse_10'],
  [206011, '缤纷奶茶仓库', 'icon_skin_warehouse_10'],
  [207012, '缤纷奶茶街道', 'icon_skin_road_11'],
  [208012, '缤纷奶茶围栏', 'icon_skin_fence_11'],
  [210031, '可可屋顶', 'icon_wuding04'],
  [210032, '暖光木门', 'icon_men04'],
  [210033, '绿意款窗', 'icon_chuang04'],
  [210034, '杏仁墙面', 'icon_qiangmian04'],
  [210035, '茶木地板', 'icon_diban04'],
  [210036, '莓果桌椅', 'icon_zhuoyi04'],
  [210037, '茶语装饰', 'icon_zhuangshi04'],
  [210048, '人气招牌装饰', 'icon_zhuangshi06'],
  ...BUNDLE_REWARD_SPECS,
  [204011, '金露云酪', 'icon_skin_tower_6', 18],
];
const fileName = ([id, , icon]) => `${id}_${icon}.png`;
const tracked = [__filename, path.join(base, 'event-seed-sources.json'),
  path.join(root, 'core/src/gameConfig/EventItems.json'),
  ...specs.map(spec => path.join(base, fileName(spec)))];
function fingerprint() {
  return tracked.map(file => fs.existsSync(file)
    ? [file, fs.statSync(file).mode & 0o777, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]
    : [file, 'absent']);
}
const before = fingerprint();
test.after(() => {
  try { assert.deepEqual(fingerprint(), before); }
  finally {
    for (const [key, value] of [['FARM_DATA_DIR', savedEnv.data], ['FARM_ACCOUNT_ID', savedEnv.account]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(path.dirname(path.resolve(dataDir)), tempRoot);
    assert.ok(path.basename(dataDir).startsWith('farm-milk-reward-images-'));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

const config = require('../src/config/gameConfig');
const { loadProto, types } = require('./fixtures/milk-tea-proto');
const { pngResourceInfo } = require('../src/services/privacy-guard');
const registry = JSON.parse(fs.readFileSync(path.join(base, 'event-seed-sources.json')));
test.before(async () => { await loadProto(); });

for (const spec of specs) test(`current reward ${spec[0]} resolves its own named, source-verified item image`, () => {
  const [id, name] = spec;
  assert.equal(config.getItemImageById(id), `/game-config/seed_images_named/${fileName(spec)}`);
  assert.equal(config.getItemById(id)?.name, name);
  if (spec[3] !== undefined) assert.equal(config.getItemById(id)?.type, spec[3]);
  assert.equal(config.isSeedItem(id), false);
  assert.equal(config.getPlantBySeedId(id), undefined);
  assert.equal(config.getPlantByFruitId(id), undefined);
  const row = registry.reviewedResources.find(entry => entry.itemId === id);
  assert.ok(row);
  assert.equal(row.file, fileName(spec));
  assert.equal(row.assetPath.split('/').at(-2), spec[2]);
  assert.equal(row.sourceGrade, 'reviewed_public_client_snapshot');
  assert.ok(registry.references.some(ref => ref.repositoryAlias === row.repositoryAlias && ref.commit === row.sourceCommit));
  const target = path.resolve(base, row.file);
  assert.equal(path.dirname(target), base);
  const bytes = fs.readFileSync(target);
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), row.sha256);
  assert.equal(crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex'), row.gitBlob);
  assert.deepEqual(pngResourceInfo(bytes, { runtimeTerms: [] }), { width: row.width, height: row.height });
  assert.equal(row.width, id === 2163 ? 128 : 100);
  assert.equal(row.height, row.width);
});

test('204011 金露云酪 keeps its direct coin price 1001:1000000 and stays outside the seed and fruit classes', () => {
  const info = config.getItemById(204011);
  assert.ok(info, '204011 must be registered in EventItems');
  assert.equal(Number(info.type), 18);
  assert.equal(info.asset_name, 'Crop_8005');
  assert.equal(info.icon_res, 'gui/texture/skinIcon/icon_skin_tower_6/spriteFrame');
  assert.equal(info.sells, '1001:1000000', 'independently assert the direct gold-coin sell price');
  assert.equal(config.isSeedItem(204011), false, 'a type-18 decoration is not a seed');
  assert.equal(config.getPlantBySeedId(204011), undefined);
  assert.equal(config.getPlantByFruitId(204011), undefined, 'no Plant mapping may backdoor it into selling');
});

function fixture(t, bagError, additionalBagItems = []) {
  const paths = ['../src/utils/network', '../src/services/warehouse', '../src/services/activity', './fixtures/milk-tea-service', './fixtures/retired-milk-tea-activity']
    .map(name => require.resolve(name));
  const saved = paths.map(file => [file, require.cache[file]]);
  const calls = [];
  const bag = types.BagReply.encode(types.BagReply.create({ item_bag: { items:
    [...specs.map(([id]) => ({ id, count: 2 })), ...additionalBagItems, { id: 799993, count: 1 }],
  } })).finish();
  const snapshot = types.MilkTeaGetGroupReply.encode(types.MilkTeaGetGroupReply.create({ group: {
    head: { activity_id: 2026110100, begin_time: 1, end_time: 4102444800 }, children: [
      { head: { activity_id: 2026110101 }, milk_tea: { summary: { level: 1 } } },
      { head: { activity_id: 2026110102 }, shop: { goods: [...specs.slice(2).map(([id], index) => ({
        id: 301 + index, item: [{ id, count: 1 }], cost: [{ id: 1041, count: 1 }], purchase_limit: 5,
      })), { id: 999, item: [210036, 210016, 210026].map(id => ({ id, count: 1 })), cost: [{ id: 1041, count: 5 }], purchase_limit: 1 }] } },
      { head: { activity_id: 2026110103 }, growth_fund: { unlocked: false, tiers: [
        { tier_id: 1, reward: [{ id: 2163, count: 1 }], state: 1 },
        { tier_id: 2, reward: BUNDLE_REWARD_SPECS.slice(14).map(([id]) => ({ id, count: 1 })), state: 1 },
      ] } },
    ],
  } })).finish();
  const connection = {};
  require.cache[paths[0]] = { id: paths[0], filename: paths[0], loaded: true, exports: {
    sendMsgAsync: async (_service, method) => {
      calls.push(method);
      if (method === 'Bag') { if (bagError) throw bagError; return { body: bag }; }
      assert.equal(method, 'GetGroup', 'the fixture rejects all economic writes and unexpected reads');
      return { body: snapshot };
    },
    getWs: () => connection, isConnected: () => true, getUserState: () => ({ level: 1, gold: 0 }), networkEvents: new EventEmitter(),
  } };
  for (const file of paths.slice(1)) delete require.cache[file];
  t.after(() => {
    for (const [file, entry] of saved) {
      if (entry) require.cache[file] = entry;
      else delete require.cache[file];
    }
  });
  return { calls, connection, warehouse: require('../src/services/warehouse'), activity: require('./fixtures/retired-milk-tea-activity') };
}

test('real BagReply and panel cache deliver all reward images; reward metadata grants no automatic selling', async t => {
  const f = fixture(t);
  const detail = await f.warehouse.getBagDetail();
  await f.warehouse.getBagDetail();
  for (const spec of specs) {
    const entry = detail.items.find(item => item.id === spec[0]);
    assert.equal(entry?.name, spec[1]);
    assert.equal(entry?.image, config.getItemImageById(spec[0]));
    assert.notEqual(entry?.category, 'fruit');
    assert.notEqual(entry?.category, 'seed');
  }
  const decoration = detail.items.find(item => item.id === 204011);
  assert.equal(decoration?.itemType, 18);
  assert.equal(decoration?.category, 'item');
  assert.equal(decoration?.priceId, 1001);
  assert.equal(decoration?.price, 1000000);
  assert.equal(decoration?.priceUnit, '金');
  assert.equal(f.warehouse.getBagSeedsFromItems([{ id: 204011, count: 2 }]).length, 0);
  assert.equal(detail.seedRecognition.issues.some(issue => issue.itemId === 204011), false);
  assert.ok(detail.seedRecognition.issues.some(issue => issue.itemId === 799993 && issue.kind === 'unclassified_item'));
  const unknown = detail.items.find(item => item.id === 799993);
  assert.equal(unknown?.image, '');
  assert.equal(config.getItemById(799993), undefined);
  assert.deepEqual(f.calls, ['Bag'], 'repeat panel reads reuse the existing cache');
  const store = require('../src/models/store');
  store.applyConfigSnapshot({ automation: { sell: true } }, { persist: false, accountId: process.env.FARM_ACCOUNT_ID });
  assert.equal(store.isAutomationOn('sell'), true);
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.calls, ['Bag', 'Bag'], 'none of the currency, props or decorations may dispatch Sell');
});

test('real shared GetGroup and milk-tea overview attach names and images to costs, rewards and fund previews', async t => {
  const f = fixture(t);
  const overview = await f.activity.getMilkTeaActivity({
    deps: { isReady: () => true, getConnection: () => f.connection },
    getActivityDiscoveryList: async () => [{ id: 2026110100, parentId: 0 }],
    getActivityGroupSnapshot: f.activity.getActivityGroupSnapshot,
  });
  assert.equal(overview.exchangeShop.items.length, specs.length - 1);
  assert.deepEqual(overview.exchangeShop.items.at(-1).rewards.map(item => item.id), [210036, 210016, 210026], 'the observed three-item bundle must preserve every reward, not only the outer item');
  for (const goods of overview.exchangeShop.items) {
    for (const reward of goods.rewards) {
      const item = config.getItemById(reward.id);
      assert.ok(item, 'each underlying reward must have verified item metadata');
      assert.equal(reward.name, item.name);
      assert.equal(reward.image, config.getItemImageById(reward.id));
      assert.equal(reward.iconStatus, 'mapped');
    }
    assert.equal(goods.costs[0].name, '奶茶券');
    assert.equal(goods.costs[0].image, config.getItemImageById(1041));
  }
  assert.equal(overview.growthFund.tiers[0].reward[0].image, config.getItemImageById(2163));
  assert.equal(overview.growthFund.tiers[1].reward.length, 8);
  for (const reward of overview.growthFund.tiers[1].reward) {
    assert.ok(config.getItemById(reward.id), 'fund preview item must be registered');
    assert.equal(reward.name, config.getItemById(reward.id).name);
    assert.equal(reward.image, config.getItemImageById(reward.id));
    assert.equal(reward.iconStatus, 'mapped');
  }
  assert.equal(overview.inventory.ticketCount, 2);
  assert.deepEqual(f.calls, ['GetGroup', 'Bag'], 'one group and one inventory read, zero Operate or other write');
});

test('ordinary inventory failure preserves the existing panel cooldown without retry or fake success', async t => {
  const f = fixture(t, new Error('synthetic inventory read failure'));
  await assert.rejects(f.warehouse.getBagDetail(), /synthetic inventory/);
  await assert.rejects(f.warehouse.getBagDetail(), /背包读取冷却中/);
  assert.deepEqual(f.calls, ['Bag']);
});

test('official collection metadata resolves every icon but the real bag/sell/seed entries keep it out of automatic economic actions', async t => {
  const catalog = require('../src/gameConfig/UpdateCatalog.json'); const collectionItems = catalog.series.flatMap(group => group.items);
  const f = fixture(t, undefined, collectionItems.map(item => ({ id: item.id, count: 2 })));
  const detail = await f.warehouse.getBagDetail();
  for (const expected of collectionItems) {
    const row = detail.items.find(item => item.id === expected.id); assert.ok(row);
    assert.equal(row.name, expected.name); assert.ok(row.image); assert.equal(config.getItemById(expected.id).type, 35);
    assert.notEqual(row.category, 'fruit'); assert.notEqual(row.category, 'seed');
    assert.equal(config.getPlantByFruitId(expected.id), undefined); assert.equal(config.getPlantBySeedId(expected.id), undefined);
  }
  assert.equal(f.warehouse.getBagSeedsFromItems(collectionItems.map(item => ({ id: item.id, count: 2 }))).length, 0);
  const store = require('../src/models/store'); store.applyConfigSnapshot({ automation: { sell: true } }, { persist: false, accountId: process.env.FARM_ACCOUNT_ID });
  await f.warehouse.sellAllFruits(); assert.deepEqual(f.calls, ['Bag', 'Bag'], 'a verified picture/type35 must not create Sell requests');
});
