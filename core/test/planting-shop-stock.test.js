const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 商店补种先消耗背包库存、只为缺口购买（2026-11-11）端到端回归：真实
// plantFromShop + 真实 proto 编解码（Plant / BuyGoods 边界解码验数量）+
// 真实植物配置，仅在上游传输边界（sendMsgAsync）与背包/配置读取注入可控
// 模拟，不触真实账号、不执行游戏或外部代码。
// 断言核心：选定真实商店种子后每个补种批次至多一次新鲜 Bag 读取；库存
// 优先、只为差额购买；金币/限购只截断购买量，已持有库存仍要种；背包
// 读取抛错/非数组/匹配数量非法时本轮零买零种（未知不当 0 买）；购买
// 失败不重试、不种植、不虚扣钱包；本地回退不加读取不购买。

// 独立数据目录：首次 require 业务模块前完成创建与路径边界检查。
const originalDataDir = process.env.FARM_DATA_DIR;
const fixtureRoot = fs.realpathSync(os.tmpdir());
const repoRoot = fs.realpathSync(path.resolve(__dirname, '..', '..'));
if (fixtureRoot === repoRoot || fixtureRoot.startsWith(repoRoot + path.sep)) {
  throw new Error('fixture root must be outside the source repository');
}
const fixturePrefix = path.resolve(fixtureRoot, 'planting-shop-stock-');
if (path.dirname(fixturePrefix) !== fixtureRoot) throw new Error('fixture creation out of bounds');
const fixtureDataDir = fs.mkdtempSync(fixturePrefix);
process.env.FARM_DATA_DIR = fixtureDataDir;
test.after(() => {
  if (originalDataDir === undefined) delete process.env.FARM_DATA_DIR;
  else process.env.FARM_DATA_DIR = originalDataDir;
  fs.rmSync(fixtureDataDir, { recursive: true, force: true });
  process.on('exit', () => fs.rmSync(fixtureDataDir, { recursive: true, force: true }));
});

const realUtils = require('../src/utils/utils');

const SEED_ID = 20002; // 白萝卜：1x1，本地目录与植物配置都存在
const UNKNOWN_SIZE_SEED_ID = 999998; // 合成商店商品，真实植物配置无对应行
const TWO_BY_TWO_SEED_ID = 29003; // 星语铃花：Plant 显式配置 size: 2
const GOODS_ID = 11;
const PRICE = 3;

// 合成身份 + 可控服务端状态：背包/商店/金币全部为夹具数据。
const state = {
  account: 'fixture-account-a',
  level: 200,
  bag: new Map(),          // seedId -> count（购买入包、种下消耗，模拟服务端）
  shopGoods: [],           // ShopInfoReply goods_list 夹具
  shopInfoError: null,     // 商店不可用（触发本地回退）
  removeReply: [],
  removeError: null,
  removeCalls: [],
  shopReads: 0,
  buyError: null,          // BuyGoods 拒绝/超时注入
  buySeedId: undefined,
  delivered: undefined,
  buyCalls: [],            // BuyGoods 边界真实解码后的 { goodsId, num, price }
  plantCalls: [],          // Plant 边界真实解码后的 { seedId, landIds }
  plantFailLands: new Set(),
  bagError: null,          // getBagSeeds 抛错注入
  bagSeedsOverride: undefined, // 背包坏返回注入（非数组等）
  bagReads: 0,
  purchaseMarkers: [],
  walletCorrections: [],
};

function mockModule(filename, exports) {
  return { id: filename, filename, loaded: true, exports };
}

const utilsPath = require.resolve('../src/utils/utils');
const networkPath = require.resolve('../src/utils/network');
const warehousePath = require.resolve('../src/services/warehouse');
const fertilizerPath = require.resolve('../src/services/farm-fertilizer');
const analyticsPath = require.resolve('../src/services/analytics');
const storePath = require.resolve('../src/models/store');
const servicePath = require.resolve('../src/services/planting-service');
const ranchPath = require.resolve('../src/services/ranch-service');

const logs = [];
const warnings = [];

require.cache[utilsPath] = mockModule(utilsPath, {
  ...realUtils,
  log: (tag, message, meta) => logs.push({ tag, message, meta }),
  logWarn: (tag, message, meta) => warnings.push({ tag, message, meta }),
});

require.cache[networkPath] = mockModule(networkPath, {
  // 上游传输边界：所有请求用真实 proto 解码，验真实发出数量。
  sendMsgAsync: async (serviceName, methodName, payload, _timeout, options) => {
    const { types } = require('../src/utils/proto');
    if (serviceName === 'gamepb.plantpb.PlantService' && methodName === 'RemovePlant') {
      const request = types.RemovePlantRequest.decode(payload);
      state.removeCalls.push(request.land_ids.map(Number));
      if (state.removeError) throw state.removeError;
      return { body: types.RemovePlantReply.encode({ land: state.removeReply }).finish() };
    }
    if (serviceName === 'gamepb.shoppb.ShopService' && methodName === 'ShopInfo') {
      state.shopReads++;
      if (state.shopInfoError) throw state.shopInfoError;
      const shop = Number(types.ShopInfoRequest.decode(payload).shop_id);
      state.shopIds.push(shop);
      if (shop === 4) return { body: require('../src/services/ranch-codec').encode('ShopInfoReply', { goods_list: state.propsGoods }) };
      assert.equal(shop, 2);
      return {
        body: types.ShopInfoReply.encode(types.ShopInfoReply.create({
          goods_list: state.shopGoods.map(goods => ({ ...goods })),
        })).finish(),
      };
    }
    if (serviceName === 'gamepb.shoppb.ShopService' && methodName === 'BuyGoods') {
      const request = types.BuyGoodsRequest.decode(payload);
      const goodsId = Number(request.goods_id);
      const num = Number(request.num);
      const price = Number(request.price);
      // 先记录真实解码出的购买尝试，再注入拒绝/超时，断言“零重试”用。
      state.buyCalls.push({ goodsId, num, price });
      if (options?.ownFarmQuietPriority) state.purchaseMarkers.push(options.ownFarmQuietPriority);
      if (state.buyError) throw state.buyError;
      const goods = [...state.shopGoods, ...state.propsGoods].find(entry => Number(entry.id) === goodsId);
      const itemSeedId = state.buySeedId ?? (Number(goods && goods.item_id) || SEED_ID);
      const delivered = state.delivered ?? num;
      state.onPurchase?.();
      if (delivered > 0) {
        // 购买成功真实入包 + 限购计数推进
        state.bag.set(itemSeedId, (state.bag.get(itemSeedId) || 0) + delivered);
        if (goods) goods.bought_num = Number(goods.bought_num || 0) + num;
      }
      return {
        body: types.BuyGoodsReply.encode(types.BuyGoodsReply.create({
          get_items: delivered ? [{ id: itemSeedId, count: delivered }] : [],
          cost_items: state.costItems ?? [{ id: 1, count: price * num }],
        })).finish(),
      };
    }
    if (serviceName === 'gamepb.plantpb.PlantService' && methodName === 'Plant') {
      const request = types.PlantRequest.decode(payload);
      const item = request.items && request.items[0];
      const seedId = Number(item.seed_id);
      const landIds = request.items.flatMap(row => row.land_ids.map(Number));
      // Each decoded footprint consumes exactly one seed.
      for (const row of request.items) {
        assert.equal(Number(row.seed_id), seedId);
        if (request.items.length > 1) assert.equal(row.land_ids.length, 1);
        state.plantCalls.push({ seedId, landIds: row.land_ids.map(Number) });
      }
      const firstRejected = landIds.findIndex(id => state.plantFailLands.has(id));
      if (firstRejected === 0) throw new Error('fixture plant rejection');
      if (firstRejected > 0) landIds.splice(firstRejected);
      if (state.fourPlot && seedId === TWO_BY_TWO_SEED_ID && landIds.length === 4) {
        state.bag.delete(seedId);
        return { body: types.PlantReply.encode({ land: landIds.map((id, i) => i
          ? { id, master_land_id: landIds[0] }
          : { id, land_size: 2, slave_land_ids: landIds.slice(1) }) }).finish() };
      }
      if ((state.bag.get(seedId) || 0) < landIds.length) throw new Error('fixture stock exhausted');
      for (let index = 0; index < landIds.length; index++) {
        const left = (state.bag.get(seedId) || 0) - 1;
        if (left > 0) state.bag.set(seedId, left);
        else state.bag.delete(seedId);
      }
      return {
        body: types.PlantReply.encode(types.PlantReply.create({
          land: landIds.map(id => ({ id, ...(!state.noCropReceipt && { plant: { id: require('../src/config/gameConfig').getPlantBySeedId(seedId)?.id } }) })),
        })).finish(),
      };
    }
    throw new Error(`unexpected wire call: ${serviceName}.${methodName}`);
  },
  getUserState: () => ({ accountId: state.account, gid: 12345, level: state.level, gold: state.gold || 0 }),
  getWsErrorState: () => null,
  correctSessionWallet: (kind, payload) => state.walletCorrections.push({ kind, payload }),
});

require.cache[ranchPath] = mockModule(ranchPath, {
  getForagePlan: async ({ allowRead, farmReady }) => state.forage && (allowRead && farmReady() ? state.forage
    : { managed: true, deferToPatrol: !allowRead && farmReady() }),
});
require.cache[warehousePath] = mockModule(warehousePath, {
  getBagSeeds: async () => {
    state.bagReads += 1;
    if (state.bagError) throw state.bagError;
    if (state.bagSeedsOverride !== undefined) return state.bagSeedsOverride;
    return [...state.bag.entries()].map(([seedId, count]) => ({
      seedId, name: '白萝卜种子', count, requiredLevel: 1, plantSize: state.fourPlot && seedId === TWO_BY_TWO_SEED_ID ? 2 : 1,
    }));
  },
});
// farm-api 保持真实模块：buyGoods/getShopInfo 的真实 proto 编码在本测试
// 的 sendMsgAsync 边界解码验数量（不做模块级替身）。
require.cache[fertilizerPath] = mockModule(fertilizerPath, {
  runFertilizerByConfig: async () => ({}),
});
require.cache[analyticsPath] = mockModule(analyticsPath, {
  getPlantRankings: () => [],
});
require.cache[storePath] = mockModule(storePath, {
  getPlantingStrategy: () => state.strategy || 'level',
  getPreferredSeed: () => state.preferred || 0,
  getBagSeedLandRule: () => state.rule,
  getBagSeedSkip: () => state.skip || [], getShopWhenBagSeedsSkipped: () => state.fallback === true, getBagSeedPriority: () => state.priority || [],
  getBagSeedFallbackStrategy: () => 'level',
  getPrioritize2x2Crops: () => state.fourPlot === true,
  getPlantOrderRandom: () => false,
  getPlantDelaySeconds: () => 0,
  isAutomationOn: () => true,
});

function resetShop({ limitCount = 0, boughtNum = 0, price = PRICE } = {}) {
  state.shopGoods = [{
    id: GOODS_ID, item_id: SEED_ID, price, unlocked: true, conds: [],
    limit_count: limitCount, bought_num: boughtNum,
  }];
}

function resetAll(opts = {}) {
  state.account = 'fixture-account-a';
  state.forage = null; state.noCropReceipt = false;
  state.rule = undefined; state.priority = []; state.preferred = 0; state.fourPlot = false;
  state.skip = []; state.strategy = 'level'; state.gold = 0; state.fallback = false;
  state.level = 200;
  state.bag = new Map();
  state.shopInfoError = null;
  state.removeCalls = [];
  state.removeError = null;
  state.removeReply = [];
  state.shopReads = 0;
  state.shopIds = []; state.propsGoods = [];
  state.buyError = null;
  state.buySeedId = undefined;
  state.delivered = undefined;
  state.buyCalls = [];
  state.plantCalls = [];
  state.plantFailLands = new Set();
  state.bagError = null;
  state.bagSeedsOverride = undefined;
  state.bagReads = 0;
  state.purchaseMarkers = [];
  state.walletCorrections = [];
  state.onPurchase = undefined;
  state.costItems = undefined;
  resetShop(opts);
}

async function loadService() {
  await require('../src/utils/proto').loadProto();
  return require('../src/services/planting-service');
}

async function reloadService() {
  delete require.cache[servicePath];
  return loadService();
}

async function callShop(landIds, gold) {
  const userState = { accountId: state.account, level: state.level, gold };
  const service = await loadService();
  const result = await service.plantFromShop(landIds, userState, undefined, state.account);
  return { result, userState };
}

function limited(levels = ['blue'], fillEmpty = false) {
  resetAll();
  state.rule = { enabled: true, landTypes: levels, fillEmpty };
  state.priority = [20001, 20003];
  state.strategy = 'bag_priority';
  state.gold = 1000;
}
const fields = levels => levels.map((level, i) => ({ id: i + 1, level, unlocked: true }));
const planted = () => state.plantCalls.map(call => [call.seedId, ...call.landIds]);

function grassSetup(options = {}) {
  resetAll();
  const reserved = [];
  state.gold = 500;
  state.propsGoods.push({ id: 2129, price: 20, item_id: 20040, item_count: 1, unlocked: true, conds: [{ type: 1, param: 1 }] });
  state.forage = { managed: true, missing: 55, maxPlots: 5, budget: 100, check: () => true,
    reserve: cost => reserved.push(cost), settled: sent => reserved.push(sent), ...options };
  return reserved;
}

test('牧草联动按未收获的田、库存和金币缺口补购，剩余空地恢复原种植策略', async () => {
  const service = await loadService();
  const reserved = grassSetup();
  state.bag.set(20040, 1);
  const lands = fields([1, 1, 1, 1, 1]);
  lands[4].plant = { id: 1020040 };
  const result = await service.autoPlantEmptyLands([], [1, 2, 3, 4], lands, { automatic: true });
  assert.deepEqual(state.shopIds, [4, 2], '牧草只读道具商店，普通补种只读种子商店');
  assert.deepEqual(state.buyCalls, [{ goodsId: 2129, num: 1, price: 20 }, { goodsId: GOODS_ID, num: 2, price: PRICE }]);
  assert.deepEqual(planted(), [[20040, 1], [20040, 2], [SEED_ID, 3], [SEED_ID, 4]]);
  assert.deepEqual(reserved, [20, true]);
  assert.equal(result.plantedCount, 4);
});

test('到点收获保留空地交给普通巡田核实牧草，保护事务内不购买也不由默认种子占地', async () => {
  const service = await loadService();
  const reserved = grassSetup();
  const lands = fields([1, 2]);
  const protectedResult = await service.autoPlantEmptyLands([], [1, 2], lands, { ownQuietPriority: true });
  assert.deepEqual(protectedResult.patrolLandIds, [1, 2]);
  assert.deepEqual(state.buyCalls, []);
  assert.deepEqual(planted(), []);
  await service.autoPlantEmptyLands([], [2], lands, { automatic: true });
  assert.deepEqual(reserved, [20, true]);
  assert.deepEqual(planted(), [[20040, 2]]);
});

test('库存记录不完整或数量格式错误时不把未知库存当缺口购买', async () => {
  const service = await loadService();
  for (const value of [null, false, '', ' ', -1, '1.1', '1e3', [], {}]) {
    for (const key of ['count', 'lockedCount']) {
      const reserved = grassSetup();
      state.bagSeedsOverride = [{ seedId: 20040, count: 2, lockedCount: 0, plantSize: 1, [key]: value }];
      await service.autoPlantEmptyLands([], [1, 2, 3], fields([1, 1, 2]), { automatic: true });
      assert.deepEqual(reserved, []);
      assert.deepEqual(state.buyCalls, []);
    }
  }
});

test('牧草遵守限定土地、列表顺序与留空，未列入时只能用剩余地块', async () => {
  const service = await loadService();
  for (const listed of [false, true]) {
    grassSetup();
    state.rule = { enabled: true, landTypes: ['blue'], fillEmpty: false };
    state.priority = listed ? [20001, 20040, 20003] : [20001];
    state.bag.set(20001, 1); state.bag.set(20040, 6); state.bag.set(20003, 2);
    const result = await service.autoPlantEmptyLands([], [1, 2, 3], fields([6, 6, 2]), { automatic: true });
    assert.deepEqual(planted(), listed ? [[20001, 1], [20040, 2], [SEED_ID, 3]] : [[20001, 1], [20040, 3]]);
    assert.deepEqual(result.reservedLandIds, listed ? [] : [2]);
  }
});

test('达到储备、在田上限或配置跳过时，普通策略和优先列表均不再消耗牧草种子', async () => {
  const service = await loadService();
  for (const reason of ['target', 'plots', 'skip']) {
    grassSetup({ missing: reason === 'target' ? 0 : 150, maxPlots: 1 });
    state.strategy = 'bag_priority';
    state.priority = [20040];
    if (reason === 'skip') state.skip = [20040];
    state.bag.set(20040, 10);
    const lands = fields([1, 2, 2]);
    if (reason === 'plots') lands[2].plant = { id: 1020040 };
    await service.autoPlantEmptyLands([], [1, 2], lands, { automatic: true });
    assert.equal(state.buyCalls.some(row => row.goodsId === 2129), false);
    assert.equal(state.bag.get(20040), 10);
  }
});

test('牧草购种只认道具商店核实的一份金币商品，不按种子商店的同名商品兜底', async () => {
  const service = await loadService();
  for (const drift of [null, { id: 999 }, { item_id: 20003 }, { item_count: 2 }, { price: 19 }, { owned: true },
    { end_time: 100 }, { discount_start_time: 1, discount_end_time: 100 }, { show_conds: [{ type: '未知条件' }] }]) {
    const reserved = grassSetup();
    const [item] = state.propsGoods;
    state.shopGoods.push({ ...item });
    state.propsGoods = drift ? [{ ...item, ...drift }] : [];
    state.bag.set(20040, 1);
    await service.autoPlantEmptyLands([], [1, 2], fields([1, 1]), { automatic: true });
    assert.equal(state.shopIds[0], 4);
    assert.equal(state.buyCalls.some(row => row.goodsId === 2129), false);
    assert.deepEqual(reserved, []);
    assert.deepEqual(planted().filter(([id]) => id === 20040), [[20040, 1]]);
  }
});

test('牧草种子限购、库存锁定、未解锁与每日预算为零时不会越权购买', async () => {
  const service = await loadService();
  for (const reason of ['budget', 'locked', 'limit', 'duplicate', 'unknown']) {
    const reserved = grassSetup({ budget: reason === 'budget' ? 0 : 100 });
    const item = state.propsGoods[0];
    if (reason === 'locked') item.unlocked = false;
    if (reason === 'limit') Object.assign(item, { limit_count: 4, bought_num: 3 });
    if (reason === 'duplicate') state.propsGoods.push({ ...item, id: 2222 });
    if (reason === 'unknown') item.conds[0].type = 99;
    state.bag.set(20040, 3);
    state.bagSeedsOverride = [{ seedId: 20040, count: 3, lockedCount: 2, plantSize: 1 }];
    await service.autoPlantEmptyLands([], [1, 2, 3], fields([1, 1, 1]), { automatic: true });
    assert.equal(state.plantCalls.filter(row => row.seedId === 20040).length, reason === 'limit' ? 2 : 1, reason);
    assert.deepEqual(reserved, reason === 'limit' ? [20, true] : []);
  }
});

test('购买结果未确认、播种失败、切号或暂停后不重复下单也不对该批次执行兜底', async () => {
  const service = await loadService();
  for (const reason of ['timeout', 'wrong', 'cost', 'change', 'plant']) {
    const reserved = grassSetup();
    if (reason === 'timeout') state.buyError = new Error('timeout');
    if (reason === 'cost') state.costItems = [{ id: 1007, count: 2 }];
    if (reason === 'wrong') state.buySeedId = 20001;
    if (reason === 'plant') state.noCropReceipt = true;
    if (reason === 'change') state.onPurchase = () => { state.forage = undefined; };
    if (reason === 'change') state.forage.check = () => !!state.forage;
    const result = await service.autoPlantEmptyLands([], [1, 2], fields([1, 1]), { automatic: true });
    assert.equal(state.buyCalls.length, 1, reason);
    assert.equal(result.plantedCount, 0);
    assert.equal(state.plantCalls.length, reason === 'plant' ? 1 : 0);
    assert.deepEqual(reserved, ['plant', 'change'].includes(reason) ? [40, true] : [40]);
  }
});

test('限定列表仅余跳过种子时仍遵守关闭商店补种', async () => {
  const service = await loadService();
  limited(['blue'], true);
  state.bag.set(20001, 2);
  state.skip = [20001];
  await service.autoPlantEmptyLands([], [1, 2], fields([6, 1]));
  assert.deepEqual(state.buyCalls, []);
});

test('limited seeds never spill onto ordinary ground when blue plots are full or only partly free', async () => {
  const service = await loadService();
  for (const free of [[3, 4], [1, 2, 3, 4]]) {
    limited();
    state.bag.set(20001, 4);
    const result = await service.autoPlantEmptyLands([], free, fields([6, 6, 1, 5]));
    assert.deepEqual(planted(), [...(free.length === 4 ? [[20001, 1], [20001, 2]] : []), [SEED_ID, 3], [SEED_ID, 4]]);
    assert.equal(state.bag.get(20001), free.length === 4 ? 2 : 4);
    assert.equal(result.plantedCount, free.length);
    assert.deepEqual(state.buyCalls, [{ goodsId: GOODS_ID, price: PRICE, num: 2 }]);
  }
});

test('selected grades consume the priority list in order, highest first, then hold or fill unused selected ground', async () => {
  const service = await loadService();
  for (const fill of [false, true]) {
    limited(['black', 'gold', 'purple'], fill);
    state.bag.set(20003, 1);
    state.bag.set(20001, 1);
    state.bag.set(SEED_ID, 5);
    const result = await service.autoPlantEmptyLands([], [1, 2, 3, 4, 5], fields([1, 3, 5, 4, 6]));
    assert.deepEqual(planted(), [[20001, 3], [20003, 4], [SEED_ID, 1], ...(fill ? [[SEED_ID, 2]] : []), [SEED_ID, 5]]);
    assert.deepEqual(result.reservedLandIds, fill ? [] : [2]);
    assert.equal(state.buyCalls.length, 0);
  }
});

test('a completely empty list or depleted stock respects fill policy on every grade', async () => {
  const service = await loadService();
  for (const [index, grade] of ['normal', 'red', 'black', 'gold', 'purple', 'blue'].entries()) {
    for (const fill of [false, true]) {
      limited([grade], fill);
      if (index % 2) state.priority = [];
      const result = await service.autoPlantEmptyLands([], [1, 2], fields([index + 1, index ? 1 : 5]));
      assert.deepEqual(result.reservedLandIds, fill ? [] : [1]);
      assert.deepEqual(result.heldLandIds || [], fill ? [] : [1]);
      assert.deepEqual(planted(), fill ? [[SEED_ID, 1], [SEED_ID, 2]] : [[SEED_ID, 2]]);
    }
  }
});

test('fixed strategy and local shop fallback both skip leftover and out-of-stock listed seeds', async () => {
  const service = await loadService();
  for (const local of [false, true]) {
    for (const count of [0, 4]) {
      limited(['blue'], true);
      state.strategy = 'preferred';
      state.preferred = SEED_ID;
      state.priority = [SEED_ID];
      if (count) state.bag.set(SEED_ID, count);
      if (local) state.shopInfoError = new Error('shop unavailable');
      await service.autoPlantEmptyLands([], [1, 2], fields([6, 1]));
      assert.deepEqual(planted(), count ? [[SEED_ID, 1]] : []);
      assert.deepEqual(state.buyCalls, []);
    }
  }
});

test('a complete 2x2 block is planted before the grade rule, even when all four plots match', async () => {
  limited();
  const service = await loadService();
  state.fourPlot = true;
  state.bag.set(TWO_BY_TWO_SEED_ID, 1);
  state.bag.set(20001, 5);
  const lands = fields([6, 6, 6, 1, 6, 6]);
  const result = await service.autoPlantEmptyLands([], [1, 2, 3, 4, 5, 6], lands);
  assert.deepEqual(planted(), [[TWO_BY_TWO_SEED_ID, 5, 6, 1, 2], [20001, 3], [SEED_ID, 4]]);
  assert.equal(result.occupiedCount, 6);
});

test('failed listed plant or unknown bag never authorizes a replacement purchase', async () => {
  const service = await loadService();
  for (const mode of ['reject', 'read']) {
    limited(['blue'], true);
    state.bag.set(20001, 3);
    if (mode === 'reject') state.plantFailLands.add(1);
    else state.bagError = new Error('bag unavailable');
    await service.autoPlantEmptyLands([], [1, 2, 3], fields([6, 6, 1]));
    assert.equal(state.buyCalls.length, 0);
    assert.deepEqual(planted(), mode === 'reject' ? [[20001, 1], [20001, 2]] : []);
  }
});

test('只有占地未知的合成商品时，首次与模块重载后均不购买、不种植', async () => {
  resetAll();
  // 合成商店列表，仅验证候选筛选行为。
  const { getPlantBySeedId } = require('../src/config/gameConfig');
  assert.equal(getPlantBySeedId(UNKNOWN_SIZE_SEED_ID), undefined);
  state.shopGoods[0].item_id = UNKNOWN_SIZE_SEED_ID;
  let balance = 100;
  let balanceReads = 0;
  const userState = {
    accountId: state.account,
    level: state.level,
    get gold() { balanceReads++; return balance; },
    set gold(value) { balance = value; },
  };
  const firstService = await loadService();
  const first = await firstService.plantFromShop([1, 2], userState, undefined, state.account);
  const service = await reloadService();
  const afterReload = await service.plantFromShop([1, 2], userState, undefined, state.account);

  assert.equal(state.shopReads, 2);
  assert.deepEqual(state.buyCalls, []);
  assert.deepEqual(state.plantCalls, []);
  assert.deepEqual(state.walletCorrections, []);
  assert.equal(state.bagReads, 0, '无候选时无需读取背包或走本地回退');
  assert.equal(balanceReads, 0);
  assert.equal(balance, 100);
  for (const result of [first, afterReload]) {
    assert.deepEqual(result, { plantedLands: [], plantedCount: 0, occupiedCount: 0 });
  }
  assert.equal(service.getPlantSizeBySeedId(UNKNOWN_SIZE_SEED_ID), 0);
});

test('等级条件更高的未知占地和四格商品不参与单格补种，单格库存只补缺口', async () => {
  resetAll();
  state.shopGoods[0].conds = [{ type: 1, param: 2 }];
  state.shopGoods.push(
    { id: GOODS_ID + 1, item_id: UNKNOWN_SIZE_SEED_ID, price: 7, unlocked: true, conds: [{ type: 1, param: 41 }] },
    { id: GOODS_ID + 2, item_id: TWO_BY_TWO_SEED_ID, price: 9, unlocked: true, conds: [{ type: 1, param: 50 }] },
  );
  state.bag.set(SEED_ID, 1);

  const { result, userState } = await callShop([1, 2], 100);

  assert.equal(state.shopReads, 1);
  assert.deepEqual(state.buyCalls, [{ goodsId: GOODS_ID, num: 1, price: PRICE }]);
  assert.deepEqual(state.plantCalls, [
    { seedId: SEED_ID, landIds: [1] },
    { seedId: SEED_ID, landIds: [2] },
  ]);
  assert.deepEqual(result, { plantedLands: [1, 2], plantedCount: 2, occupiedCount: 2 });
  assert.equal(state.bagReads, 1);
  assert.equal(state.bag.size, 0);
  assert.equal(userState.gold, 100 - PRICE);
  const service = await loadService();
  assert.equal(service.getPlantSizeBySeedId(SEED_ID), 1);
  assert.equal(service.getPlantSizeBySeedId(TWO_BY_TWO_SEED_ID), 2);
});

test('购买成功但全部 Plant 失败：第二轮与模块重载后都复用已购库存，只买一次', async () => {
  resetAll();
  state.plantFailLands = new Set([1, 2]);

  // 第一轮：库存 0 → 真实 BuyGoods num=2；两块地 Plant 全部失败，种子留在背包。
  let round = await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 1);
  assert.equal(state.buyCalls[0].num, 2);
  assert.equal(state.buyCalls[0].goodsId, GOODS_ID);
  assert.equal(round.result.plantedCount, 0);
  assert.equal(state.bag.get(SEED_ID) || 0, 2);
  assert.equal(state.bagReads, 1, '每个商店补种批次恰好一次新鲜 Bag 读取');
  assert.equal(round.userState.gold, 1000 - PRICE * 2);

  // 第二轮（同模块）：新鲜 Bag 读到 2 颗已购库存 → 不再购买，只重试种植。
  state.plantCalls = [];
  round = await callShop([1, 2], 1000 - PRICE * 2);
  assert.equal(state.buyCalls.length, 1, '第二轮不得重复购买');
  assert.equal(state.plantCalls.length, 2);
  assert.equal(round.result.plantedCount, 0);
  assert.equal(state.bagReads, 2);
  assert.equal(round.userState.gold, 1000 - PRICE * 2, '复用库存不再扣钱包');

  // 重载模块后第三轮：仍按新鲜背包核算，不依赖任何模块内缓存。
  await reloadService();
  state.plantCalls = [];
  round = await callShop([1, 2], 1000 - PRICE * 2);
  assert.equal(state.buyCalls.length, 1, '模块重载后仍不得重复购买');
  assert.equal(state.plantCalls.length, 2);
  assert.equal(state.bagReads, 3);
});

test('部分 Plant 失败后按新鲜库存核算：第二轮只补真实差额', async () => {
  resetAll();
  state.plantFailLands = new Set([2]);

  // 第一轮：买 2，地块 1 种成、地块 2 失败 → 背包剩 1 颗已购种子。
  let round = await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 1);
  assert.equal(state.buyCalls[0].num, 2);
  assert.equal(round.result.plantedCount, 1);
  assert.equal(state.bag.get(SEED_ID) || 0, 1);

  // 第二轮空地 [2,3]（地块 1 已被占用）：库存 1 → 只买差额 1 颗。
  state.plantFailLands = new Set();
  round = await callShop([2, 3], 1000 - PRICE * 2);
  assert.deepEqual(state.buyCalls.map(call => call.num), [2, 1], '第二轮购买量必须是差额 1');
  assert.equal(round.result.plantedCount, 2);
  assert.equal(state.bag.has(SEED_ID), false, '库存与购买全部种下');
  assert.equal(round.userState.gold, 1000 - PRICE * 2 - PRICE * 1);
  assert.equal(state.bagReads, 2);
});

test('月桂花一颗占一格，选种日志按植物编号取到 12 小时周期', async () => {
  resetAll();
  state.shopGoods[0].item_id = 20154;
  state.bag.set(20154, 1);
  logs.length = 0;
  const service = await loadService();
  assert.equal(service.getPlantSizeBySeedId(20154), 1);
  const { result } = await callShop([1], 0);
  assert.equal(result.plantedCount, 1);
  assert.deepEqual(state.buyCalls, []);
  assert.equal(state.plantCalls[0].seedId, 20154);
  const chosen = logs.find(row => row.meta?.event === '选择种子');
  assert.match(chosen.message, /月桂花.*生长12小时/);
});

test('背包库存足够：零购买、零扣款，直接用库存种植', async () => {
  resetAll();
  state.bag.set(SEED_ID, 4);

  const { result, userState } = await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 0, '库存足够不得调用 BuyGoods');
  assert.equal(result.plantedCount, 2);
  assert.deepEqual(state.plantCalls.map(call => call.landIds), [[1], [2]]);
  assert.equal(userState.gold, 1000, '未购买不得虚扣钱包');
  assert.equal(state.bag.get(SEED_ID) || 0, 2);
  assert.equal(state.bagReads, 1);
});

test('部分库存：只购买缺口，日志与扣款绑定实际购买量', async () => {
  resetAll();
  state.bag.set(SEED_ID, 1);
  logs.length = 0;

  const { result, userState } = await callShop([1, 2, 3], 1000);
  assert.equal(state.buyCalls.length, 1);
  assert.equal(state.buyCalls[0].num, 2, '只买 3-1=2 的缺口');
  assert.equal(result.plantedCount, 3);
  assert.equal(userState.gold, 1000 - PRICE * 2);
  const buyLog = logs.find(entry => entry.meta && entry.meta.event === '购买种子' && entry.meta.result === 'ok');
  assert.ok(buyLog, '购买日志存在');
  assert.equal(buyLog.meta.count, 2);
  assert.equal(buyLog.meta.cost, PRICE * 2);
});

test('金币为 0：不购买，但已持有库存仍要种植', async () => {
  resetAll();
  state.bag.set(SEED_ID, 1);

  const { result, userState } = await callShop([1, 2, 3], 0);
  assert.equal(state.buyCalls.length, 0);
  assert.deepEqual(state.plantCalls.map(call => call.landIds), [[1]], '金币 0 仍种下已有的 1 颗库存');
  assert.equal(result.plantedCount, 1);
  assert.equal(userState.gold, 0);
  assert.equal(state.bag.has(SEED_ID), false);
});

test('金币有限：只购买可负担差额，超出部分不种不扣', async () => {
  resetAll();

  // 7 金币 / 单价 3 → 只买 2 颗，种 2 块地。
  const { result, userState } = await callShop([1, 2, 3, 4], 7);
  assert.equal(state.buyCalls.length, 1);
  assert.equal(state.buyCalls[0].num, 2);
  assert.equal(result.plantedCount, 2);
  assert.deepEqual(state.plantCalls.map(call => call.landIds), [[1], [2]]);
  assert.equal(userState.gold, 7 - PRICE * 2);
});

test('限购余量 1：购买量截断为 1；limit_count=0 保持不限购语义', async () => {
  // limit_count=5 / bought_num=4 → 余量 1：3 块空地只买 1 颗、种 1 块。
  resetAll({ limitCount: 5, boughtNum: 4 });
  let round = await callShop([1, 2, 3], 1000);
  assert.equal(round.result.plantedCount, 1);
  assert.equal(state.buyCalls.length, 1);
  assert.equal(state.buyCalls[0].num, 1, '限购余量 1 时只买 1 颗');
  assert.deepEqual(state.plantCalls.map(call => call.landIds), [[1]]);
  assert.equal(round.userState.gold, 1000 - PRICE);

  // limit_count=0（普通种子商店）：同场景不设限，按缺口全买。
  resetAll({ limitCount: 0, boughtNum: 7 });
  round = await callShop([1, 2, 3], 1000);
  assert.equal(round.result.plantedCount, 3);
  assert.equal(state.buyCalls[0].num, 3, 'limit_count=0 未设限语义保持');
});

test('背包返回非数组：本轮零购买零种植', async () => {
  resetAll();
  state.bagSeedsOverride = { code: -1, msg: 'bad reply' };

  const { result, userState } = await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 0);
  assert.equal(state.plantCalls.length, 0);
  assert.equal(result.plantedCount, 0);
  assert.equal(userState.gold, 1000);
  assert.equal(state.bagReads, 1);
});

test('背包读取抛错：本轮零购买零种植', async () => {
  resetAll();
  state.bagError = new Error('fixture bag read failure');
  state.bag.set(SEED_ID, 5);

  const { result, userState } = await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 0);
  assert.equal(state.plantCalls.length, 0);
  assert.equal(result.plantedCount, 0);
  assert.equal(userState.gold, 1000);
});

test('匹配库存数量非法（NaN/负数/小数）：本轮零购买零种植；缺目标项才是库存 0', async () => {
  for (const badCount of [Number.NaN, -3, 2.5, Infinity, Number.MAX_SAFE_INTEGER + 1,
    null, undefined, '', ' ', true, false, [], [0], {}, 'fixture-private-count']) {
    resetAll();
    warnings.length = 0;
    state.bagSeedsOverride = [{ seedId: SEED_ID, count: badCount, requiredLevel: 1, plantSize: 1 }];
    const { result, userState } = await callShop([1, 2], 1000);
    assert.equal(state.buyCalls.length, 0, `count=${badCount} 不得触发购买`);
    assert.equal(state.plantCalls.length, 0, `count=${badCount} 不得种植`);
    assert.equal(result.plantedCount, 0);
    assert.equal(userState.gold, 1000);
    assert.ok(warnings.every(entry => !entry.message.includes('fixture-private-count')), '不记录非法库存原文');
  }

  // 背包无该 seedId 匹配项（只有别的种子）：库存按 0 处理，正常购买。
  resetAll();
  state.bagSeedsOverride = [{ seedId: 20001, count: 9, requiredLevel: 1, plantSize: 1 }];
  const round = await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 1);
  assert.equal(state.buyCalls[0].num, 2, '无匹配项是库存 0，按缺口购买');
  assert.equal(round.result.plantedCount, 2);
});

test('购买被普通拒绝：不重试、不种植、不扣钱包（含已有库存也不种）', async () => {
  resetAll();
  state.bag.set(SEED_ID, 1);
  state.buyError = Object.assign(new Error('fixture: 金币不足'), { isServerBusinessError: true });

  const { result, userState } = await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 1, '购买被拒绝不得重试');
  assert.equal(state.plantCalls.length, 0, '购买失败后不得继续 Plant');
  assert.equal(result.plantedCount, 0);
  assert.equal(userState.gold, 1000, '失败购买不得扣钱包');
  assert.equal(state.bag.get(SEED_ID) || 0, 1, '库存原样保留');
});

test('购买超时：同样零重试零种植零扣款', async () => {
  resetAll();
  state.buyError = Object.assign(new Error('请求超时: BuyGoods'), { code: 'LOCAL_REQUEST_TIMEOUT' });

  const { result, userState } = await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 1, '超时不得当场重试');
  assert.equal(state.plantCalls.length, 0);
  assert.equal(result.plantedCount, 0);
  assert.equal(userState.gold, 1000);
});

test('本地回退（商店不可用）：沿用库存约束种植，不购买也不新增背包读取', async () => {
  resetAll();
  state.shopInfoError = new Error('fixture: shop unreachable');
  state.bag.set(SEED_ID, 3);

  const { result, userState } = await callShop([1, 2, 3, 4, 5], 1000);
  assert.equal(state.buyCalls.length, 0, '本地回退不得购买');
  assert.equal(result.plantedCount, 3, '按本地回退库存上限种植');
  assert.deepEqual(state.plantCalls.map(call => call.landIds), [[1], [2], [3]]);
  assert.equal(userState.gold, 1000);
  // findBestSeedFromLocal 的 1 次读取之外，plantFromShop 不得再读背包。
  assert.equal(state.bagReads, 1);
});

test('新账号新背包按新鲜读取核算，不沿用上一批库存', async () => {
  resetAll();
  state.bag.set(SEED_ID, 4);
  await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 0);
  assert.equal(state.bagReads, 1);

  // 换账号并把背包换成 3 颗：不得沿用上一批“库存充足”的结果。
  state.account = 'fixture-account-b';
  state.bag = new Map([[SEED_ID, 3]]);
  const round = await callShop([1, 2, 3, 4, 5], 1000);
  assert.equal(state.bagReads, 2, '新批次必须重新读背包');
  assert.equal(state.buyCalls.length, 1);
  assert.equal(state.buyCalls[0].num, 2, '新库存 3 颗只补 5-3=2 的缺口');
  assert.equal(round.result.plantedCount, 5);
  assert.equal(round.userState.gold, 1000 - PRICE * 2);
});

test('静默补种经真实作用域发送：购买标记只授权差额，Plant仍可用全部库存', async () => {
  resetAll();
  state.bag.set(SEED_ID, 1);
  const priority = require('../src/services/own-quiet-priority');
  await priority.run({ landIds: [1, 2] }, async scope => {
    scope.phase = 'replant';
    const round = await callShop([1, 2], 1000);
    assert.equal(round.result.plantedCount, 2);
    assert.equal(round.userState.gold, 1000 - PRICE);
  });
  assert.equal(state.buyCalls.length, 1);
  assert.equal(state.buyCalls[0].num, 1);
  assert.equal(state.purchaseMarkers.length, 1);
  assert.equal(state.purchaseMarkers[0].purchase.count, 1);
  assert.equal(state.purchaseMarkers[0].purchase.seedId, SEED_ID);
  assert.equal(state.purchaseMarkers[0].phase, 'replant');
  assert.equal(priority.isActive(), false, '作用域完成后不保留授权');
});

test('持久会话钱包经真实购买结果只结算差额，保持原钱包校正分支', async () => {
  resetAll();
  state.bag.set(SEED_ID, 1);
  await loadService(); // 先按普通夹具完成模块加载；仅切换已有钱包结算分支。
  const previous = process.env.FARM_SESSION_BUSINESS;
  try {
    process.env.FARM_SESSION_BUSINESS = '1';
    const round = await callShop([1, 2], 1000);
    assert.equal(round.result.plantedCount, 2);
    assert.equal(round.userState.gold, 1000, '会话钱包不由旧本地对象重复扣减');
    assert.deepEqual(state.walletCorrections, [{ kind: 'seedCost', payload: { amounts: [PRICE], previousGold: 1000 } }]);
    assert.equal(state.buyCalls[0].num, 1);
  } finally {
    if (previous === undefined) delete process.env.FARM_SESSION_BUSINESS;
    else process.env.FARM_SESSION_BUSINESS = previous;
  }
});

test('非法价格或限购数据不变成免费/不限购；安全数字串库存仍可复用', async () => {
  for (const terms of [{ price: -1 }, { limitCount: -1 }, { limitCount: 5, boughtNum: -1 },
    { limitCount: '9007199254740993' }]) {
    resetAll(terms);
    const round = await callShop([1, 2], 1000);
    assert.equal(state.buyCalls.length, 0);
    assert.equal(state.plantCalls.length, 0);
    assert.equal(round.userState.gold, 1000);
  }
  resetAll();
  state.bag.set(SEED_ID, 2);
  state.bagSeedsOverride = [{ seedId: SEED_ID, count: '2', plantSize: 1 }];
  const round = await callShop([1, 2], 0);
  assert.equal(state.buyCalls.length, 0);
  assert.equal(round.result.plantedCount, 2);
});

test('用尽限购后多轮及模块重载零购买，仅新鲜商店明确恢复额度才购买', async () => {
  resetAll({ limitCount: 5, boughtNum: 5 });
  await callShop([1, 2], 1000);
  await callShop([1, 2], 1000);
  await reloadService();
  await callShop([1, 2], 1000);
  assert.equal(state.buyCalls.length, 0);
  state.shopGoods[0].limit_count = 6;
  await callShop([1, 2], 1000);
  assert.deepEqual(state.buyCalls.map(call => call.num), [1]);
});

test('购买回包改变实际种子ID时，不把原种子的库存算给另一种子', async () => {
  resetAll();
  state.bag.set(SEED_ID, 1);
  state.buySeedId = 20001;
  const round = await callShop([1, 2], 1000);
  assert.deepEqual(state.buyCalls.map(call => call.num), [1]);
  assert.equal(round.result.plantedCount, 1);
  assert.deepEqual(state.plantCalls, [{ seedId: 20001, landIds: [1] }]);
  assert.equal(state.bag.get(SEED_ID), 1, '原种子的库存不被混算或消费');
  assert.equal(round.userState.gold, 1000 - PRICE);
});

test('铲除未确认时排除整株四格作物，其他空地继续；新快照确认空地后恢复', async () => {
  resetAll();
  const service = await loadService();
  const lands = [{ id: 5, slave_land_ids: [1, 2, 6] }, { id: 3, unlocked: true }];
  state.removeError = new Error('fixture remove timeout');
  let result = await service.autoPlantEmptyLands([5], [], lands);
  assert.deepEqual(state.removeCalls, [[5]]);
  assert.deepEqual([state.shopReads, state.bagReads, state.buyCalls.length, state.plantCalls.length], [0, 0, 0, 0]);
  assert.equal(result.removedCount, 0);

  state.bag.set(SEED_ID, 6);
  result = await service.autoPlantEmptyLands([5], [3], lands);
  assert.deepEqual(result.plantedLands, [3]);
  assert.deepEqual(state.buyCalls, []);

  state.removeError = null;
  state.removeReply = [{ id: 5, unlocked: true }];
  result = await service.autoPlantEmptyLands([5, 9], [], lands);
  assert.equal(result.removedCount, 1);
  assert.deepEqual([...result.plantedLands].sort((a, b) => a - b), [1, 2, 5, 6]);
  assert.deepEqual(state.plantCalls.flatMap(call => call.landIds).filter(id => id === 9), []);
  result = await service.autoPlantEmptyLands([], [9], [{ id: 9, unlocked: true }]);
  assert.deepEqual(result.plantedLands, [9]);
});

test('收获回包区分已清空与需要铲除的地块', async () => {
  await loadService();
  const { resolveRemovableHarvestedLands } = require('../src/services/farm-land-analyzer');
  const { PlantPhase } = require('../src/config/config');
  const land = [{ id: 1, unlocked: true }, { id: 2, plant: { phases: [{ phase: PlantPhase.DEAD, begin_time: 1 }] } }];
  const result = await resolveRemovableHarvestedLands([1, 2], { land });
  assert.deepEqual(result.empty, [1]);
  assert.deepEqual(result.dead, [2]);
});

test('限购用尽仍种植已持有的高等级种子，库存耗尽后才按策略回退', async () => {
  resetAll({ limitCount: 2, boughtNum: 2 });
  state.shopGoods[0].conds = [{ type: 1, param: 2 }];
  state.shopGoods.push({ id: GOODS_ID + 1, item_id: 20001, price: 1, unlocked: true, conds: [] });
  state.bag.set(SEED_ID, 2);
  let round = await callShop([1, 2, 3], 100);
  assert.equal(round.result.plantedCount, 2);
  assert.deepEqual(state.plantCalls.map(x => x.seedId), [SEED_ID, SEED_ID]);
  assert.deepEqual(state.buyCalls, []);
  assert.equal(state.bagReads, 1);

  round = await callShop([3], 100);
  assert.equal(round.result.plantedCount, 1);
  assert.deepEqual(state.buyCalls, [{ goodsId: GOODS_ID + 1, num: 1, price: 1 }]);
  assert.equal(state.bagReads, 2);
});

test('购买只到账一部分或缺少入包回执时，仅按确认数量种植', async () => {
  for (const delivered of [1, 0]) {
    resetAll();
    state.bag.set(SEED_ID, 1);
    state.delivered = delivered;
    const { result } = await callShop([1, 2, 3, 4], 100);
    assert.deepEqual(state.buyCalls.map(row => row.num), [3]);
    assert.equal(result.plantedCount, 1 + delivered);
    assert.equal(state.plantCalls.length, 1 + delivered);
  }
});

test('bag priority fills the remaining lands from the shop without using skipped seeds', async () => {
  const service = await loadService();
  const lands = Array.from({ length: 24 }, (_, i) => i + 1);
  for (const usable of [0, 6]) {
    resetAll();
    state.strategy = 'bag_priority';
    state.skip = [20533];
    state.fallback = true;
    state.gold = 1000;
    state.bag.set(20533, 8);
    if (usable) state.bag.set(20001, usable);
    state.shopGoods.unshift({ ...state.shopGoods[0], id: 29, item_id: 20533, conds: [{ type: 1, param: 5 }] });
    const result = await service.autoPlantEmptyLands([], lands);
    assert.equal(result.plantedCount, 24);
    assert.equal(state.bag.get(20533), 8);
    assert.deepEqual(state.buyCalls, [{ goodsId: GOODS_ID, num: 24 - usable, price: PRICE }]);
    assert.equal(result.plantedLands.length, 24);
  }
});

test('a skipped gold cube cannot mask an unlisted four-plot seed when filling single plots', async () => {
  resetAll();
  const service = await loadService();
  state.strategy = 'bag_priority';
  state.skip = [20533];
  state.fallback = false;
  state.gold = 100;
  state.bag.set(20533, 8);
  state.bag.set(TWO_BY_TWO_SEED_ID, 1);
  state.bagSeedsOverride = [
    { seedId: 20533, count: 8, plantSize: 1 },
    { seedId: TWO_BY_TWO_SEED_ID, count: 1, plantSize: 2 },
  ];
  const result = await service.autoPlantEmptyLands([], [1, 2]);
  assert.equal(result.plantedCount, 2);
  assert.deepEqual(state.buyCalls, [{ goodsId: GOODS_ID, num: 2, price: PRICE }]);
  assert.equal(state.bag.get(20533), 8);
  assert.equal(state.bag.get(TWO_BY_TWO_SEED_ID), 1);
});

test('an explicit leave-empty choice also applies after the last six permitted seeds are planted', async () => {
  resetAll();
  const service = await loadService();
  state.strategy = 'bag_priority';
  state.skip = [20533];
  state.fallback = false;
  state.gold = 1000;
  state.bag.set(20533, 8);
  state.bag.set(20001, 6);
  const result = await service.autoPlantEmptyLands([], Array.from({ length: 24 }, (_, i) => i + 1));
  assert.deepEqual(state.buyCalls, []);
  assert.equal(result.plantedCount, 6);
  assert.equal(state.bag.get(20533), 8);
});

test('购买期间收到的余额优先，包括余额变为零时，不重复扣费', async () => {
  const service = await loadService();
  for (const live of [0, 1000 - PRICE, 1500]) {
    resetAll();
    const wallet = { accountId: state.account, level: state.level, gold: 1000 };
    state.onPurchase = () => { wallet.gold = live; };
    const result = await service.plantFromShop([1], wallet, undefined, state.account);
    assert.equal(result.plantedCount, 1);
    assert.equal(wallet.gold, live);
  }
});

test('购买种子的回包只按金币项校正金币，混合消耗不会叠加到金币', async () => {
  resetAll();
  state.costItems = [{ id: 1001, count: PRICE }, { id: 1005, count: 7 }];
  const { result, userState } = await callShop([1], 1000);
  assert.equal(result.plantedCount, 1);
  assert.equal(userState.gold, 1000 - PRICE);
});
