'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { getFruitPrice, getSeedPrice, getPlantBySeedId, registerRuntimeItem } = require('../src/config/gameConfig');
const { getPlantRankings } = require('../src/services/analytics');
const { loadProto, types } = require('../src/utils/proto');

const LETTUCE = 20069;
const RADISH = 20002;

test('月桂花及黄金变体均为单季 12 小时，变体保留独立果实且不能单独选种', () => {
  const { getPlantById, getPlantGrowPhases, getPlantGrowTime } = require('../src/config/gameConfig');
  const flower = getPlantBySeedId(20154);
  assert.equal(flower.id, 1020154);
  assert.equal(flower.mutant_effect_plant, '5:1120154:1');
  const golden = getPlantById(1120154);
  assert.equal(golden.seed_id, null);
  for (const plant of [flower, golden]) {
    assert.equal(plant.seasons, 1);
    assert.equal(plant.exp, 1680);
    assert.equal(plant.land_level_need, 1);
    assert.equal(plant.special_fruit, '2026090100:1028:35');
    assert.deepEqual(getPlantGrowPhases(plant.id).map(p => p.duration), [8640, 8640, 8640, 8640, 8640, 0]);
    assert.equal(getPlantGrowTime(plant.id), 43200);
  }
  assert.deepEqual(flower.fruit, { id: 40154, count: 48 });
  assert.equal(flower.harvestAniName, 'anim_harvest_zhenpin');
  assert.deepEqual(golden.fruit, { id: 1040154, count: 10 });
  assert.equal(golden.harvestAniName, 'anim_harvest_gold');
  const rankings = getPlantRankings('exp');
  assert.ok(!rankings.some(r => r.id === golden.id));
  const row = rankings.find(r => r.seedId === 20154);
  assert.equal(row.growTime, 12 * 3600);
  assert.equal(row.expPerHour, 140);
  assert.equal(row.normalFertilizerExpPerHour, 175);
  assert.equal(row.income, 11520);
});

test('种子商店按确切果实的金币直售价计算每季收入，与种植分析一致', () => {
  const { getSeedHarvestInfo } = require('../src/config/gameConfig');
  assert.deepEqual(getSeedHarvestInfo(20154), { expPerSeason: 1680, seasons: 1, incomePerSeason: 11520 });
  assert.equal(getSeedHarvestInfo(LETTUCE).incomePerSeason, 36000);
  assert.equal(getSeedHarvestInfo(0).incomePerSeason, 0);
});

test('目录标价 263 的莴笋直接出售每个只得 180 金币', () => {
  assert.equal(getFruitPrice(40069), 180);
  assert.equal(getFruitPrice(40242), 702);
  assert.equal(getFruitPrice(0), 0);
});

test('只计入完整、无条件、可直接出售的普通金币报价', () => {
  const examples = [
    { sells: '1005:180' },
    { sells: '1001:180;1005:9' },
    { sells: '1001:180.5' },
    { sells: '1001:180\n' },
    { sells: '1001:9007199254740992' },
    { sells: '1001:180', sell_cond: '待解锁' },
    { cond_sells: '1001:180' },
    { sells: '1001:180', catalogOnly: true },
    {},
  ];
  for (const [index, fields] of examples.entries()) {
    const fruitId = 999_900 + index;
    registerRuntimeItem(fruitId, { name: '合成果实', type: 6, price: 263, ...fields });
    assert.equal(getFruitPrice(fruitId), 0, JSON.stringify(fields));
  }
});

function lettuceRow(overrides) {
  return getPlantRankings('profit', overrides).find(row => row.seedId === LETTUCE);
}

test('14400 金币货架报价下，两季莴笋收入 72000、每小时净利润 4800', () => {
  const row = lettuceRow(new Map([[LETTUCE, { price: 14400, requiredLevel: 104 }]]));
  assert.equal(row.income, 72000);
  assert.equal(row.seedPrice, 14400);
  assert.equal(row.level, 104);
  assert.equal(row.profitPerHour, 4800);
  assert.equal(row.priceKnown, true);
});

test('货架价格和等级分别回退，零金币及无等级门槛均可显式覆盖', () => {
  assert.equal(lettuceRow().seedPrice, getSeedPrice(LETTUCE));
  assert.equal(lettuceRow().priceKnown, false);
  const row = lettuceRow({ [LETTUCE]: { price: 0, requiredLevel: '0' } });
  assert.equal(row.seedPrice, 0);
  assert.equal(row.level, 0);
  assert.equal(row.priceKnown, true);
  const missingPrice = lettuceRow({ [LETTUCE]: { price: '9007199254740992', requiredLevel: 7 } });
  assert.equal(missingPrice.seedPrice, getSeedPrice(LETTUCE));
  assert.equal(missingPrice.level, 7);
  assert.equal(missingPrice.priceKnown, false);
  const missingLevel = lettuceRow({ [LETTUCE]: { price: 14400, requiredLevel: '10级' } });
  assert.equal(missingLevel.level, 104);
  assert.equal(missingLevel.seedPrice, 14400);
});

test('同利润按有效周期及种子 ID 依次排序', () => {
  const rows = getPlantRankings('profit');
  for (let i = 1; i < rows.length; i++) {
    const [a, b] = [rows[i - 1], rows[i]];
    if (a.profitPerHour === b.profitPerHour) {
      assert.ok(a.growTime < b.growTime || (a.growTime === b.growTime && a.seedId <= b.seedId));
    }
  }
});

const state = {};
function mock(relative, exports) {
  const filename = require.resolve(relative);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
mock('../src/utils/network', {
  getUserState: () => state.user,
  sendMsgAsync: async (service, method, payload) => {
    if (service === 'gamepb.shoppb.ShopService' && method === 'ShopInfo') {
      assert.equal(Number(types.ShopInfoRequest.decode(payload).shop_id), 2);
      state.shopReads++;
      if (!state.goods) throw new Error('合成货架不可用');
      return { body: types.ShopInfoReply.encode({ goods_list: state.goods }).finish() };
    }
    if (service === 'gamepb.shoppb.ShopService' && method === 'BuyGoods') {
      const request = types.BuyGoodsRequest.decode(payload);
      const [id, count, price] = [request.goods_id, request.num, request.price].map(Number);
      state.buys.push([id, count, price]);
      const offer = state.goods.find(goods => goods.id === id);
      const get_items = state.confirmBuy ? [{ id: offer.item_id, count }] : [];
      return { body: types.BuyGoodsReply.encode({ get_items }).finish() };
    }
    assert.equal(service, 'gamepb.plantpb.PlantService');
    assert.equal(method, 'Plant');
    const { items } = types.PlantRequest.decode(payload);
    const land = items.flatMap(item => {
      const seed = Number(item.seed_id);
      state.plants.push(seed);
      return item.land_ids.map(id => ({ id, plant: { id: getPlantBySeedId(seed).id } }));
    });
    return { body: types.PlantReply.encode({ land }).finish() };
  },
});
mock('../src/services/warehouse', {
  getBagSeeds: async () => {
    state.bagReads++;
    return state.stock;
  },
});
const { findBestSeed, plantFromShop } = require('../src/services/planting-service');

test.before(loadProto);

function offer(id, seed, price, fields = {}) {
  return { id, item_id: seed, price, unlocked: true, item_count: 1, conds: [], ...fields };
}

function reset(goods, stock = []) {
  Object.assign(state, {
    goods, stock, user: { gid: 123, level: 50, gold: 200_000 },
    shopReads: 0, bagReads: 0, buys: [], plants: [], confirmBuy: true,
  });
}

test('托管按同轮货架零等级门槛和金币报价改变真实选种', async () => {
  for (const [price, expected] of [[14400, LETTUCE], [100000, RADISH]]) {
    reset([
      offer(1, LETTUCE, price, { conds: [{ type: 1, param: 0 }] }),
      offer(2, RADISH, 5, { conds: [{ type: 1, param: 2 }] }),
    ]);
    const seed = await findBestSeed('max_profit', 'synthetic');
    assert.equal(seed?.seedId, expected, `莴笋货架报价 ${price}`);
    assert.equal(state.shopReads, 1);
    assert.equal(state.bagReads, 1);
  }
});

test('限购用完时先播现货，换合资格货架种子后只按原报价买并等入包回执', async () => {
  const goods = [
    offer(1, LETTUCE, 14400, { limit_count: 1, bought_num: 1 }),
    offer(2, RADISH, 5, { conds: [{ type: 1, param: 2 }] }),
    offer(3, 29003, 0),
    offer(4, 999998, 0),
    offer(5, 20242, 0, { conds: [{ type: 1, param: 1 }, { type: 1, param: 51 }] }),
  ];
  reset(goods, [{ seedId: LETTUCE, count: 1 }]);
  assert.equal((await plantFromShop([1], state.user, 'max_profit', 'synthetic')).plantedCount, 1);
  assert.deepEqual(state.plants, [LETTUCE]);
  assert.deepEqual(state.buys, []);

  for (const confirmBuy of [false, true]) {
    reset(goods);
    state.confirmBuy = confirmBuy;
    assert.equal((await plantFromShop([1], state.user, 'max_profit', 'synthetic')).plantedCount, Number(confirmBuy));
    assert.deepEqual(state.buys, [[2, 1, 5]]);
    assert.deepEqual(state.plants, confirmBuy ? [RADISH] : []);
    assert.equal(state.shopReads, 1);
    assert.equal(state.bagReads, 1);
  }
});

test('货架读取失败后托管只用本地匹配的单格库存', async () => {
  reset(null, [{ seedId: RADISH, count: 1 }, { seedId: 29003, count: 1 }, { seedId: 999998, count: 1 }]);
  assert.equal((await plantFromShop([1], state.user, 'max_profit', 'synthetic')).plantedCount, 1);
  assert.deepEqual(state.plants, [RADISH]);
  assert.deepEqual(state.buys, []);
  assert.equal(state.shopReads, 1);
  assert.equal(state.bagReads, 1);
});

test('重复货架报价不能随行顺序覆盖本地利润估算', async () => {
  const duplicate = [offer(1, LETTUCE, 14400), offer(2, LETTUCE, 100000)];
  for (const goods of [duplicate, [...duplicate].reverse()]) {
    reset([...goods, offer(3, RADISH, 5)]);
    state.user.level = 200;
    assert.equal((await findBestSeed('max_profit', 'synthetic'))?.seedId, LETTUCE);
  }
});

test('不安全的货架价格仅回退估算，下单仍须通过原始商品校验', async () => {
  reset([offer(1, LETTUCE, '9007199254740992'), offer(2, RADISH, 5)]);
  assert.equal((await findBestSeed('max_profit', 'synthetic'))?.seedId, LETTUCE);
  assert.equal((await plantFromShop([1], state.user, 'max_profit', 'synthetic')).plantedCount, 0);
  assert.deepEqual(state.buys, []);
  assert.deepEqual(state.plants, []);
});
