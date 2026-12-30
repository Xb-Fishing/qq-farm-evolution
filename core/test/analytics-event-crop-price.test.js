'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { getFruitPrice } = require('../src/config/gameConfig');
const { getPlantRankings, parseSeedShopOverrides } = require('../src/services/analytics');

// 活动作物不在 ItemInfo.json 里，果实收益来自 EventItems.json 的 sells；
// 种子条目同样缺失，成本与等级只能由货架覆盖表提供。
const EGG_FLOWER = { seedId: 20381, fruitId: 40381, shopPrice: 7872, requiredLevel: 166 };
const CACTUS = { seedId: 20107, fruitId: 40107, shopPrice: 9240, requiredLevel: 199 };
const JUNE_SNOW = { seedId: 20131, shopPrice: 22344, requiredLevel: 160 };

test('活动作物的果实单价取 EventItems 的 sells 报价', () => {
  assert.equal(getFruitPrice(EGG_FLOWER.fruitId), 196);
  assert.equal(getFruitPrice(CACTUS.fruitId), 206);
});

test('活动作物覆盖货架报价与等级后，单季 4 小时净利 7832', () => {
  const overrides = new Map([[EGG_FLOWER.seedId, { price: EGG_FLOWER.shopPrice, requiredLevel: EGG_FLOWER.requiredLevel }]]);
  const row = getPlantRankings('profit', overrides).find((item) => item.seedId === EGG_FLOWER.seedId);
  assert.ok(row);
  assert.equal(row.income, 39200);
  assert.equal(row.seedPrice, 7872);
  assert.equal(row.level, 166);
  assert.equal(row.priceKnown, true);
  assert.equal(row.profitPerHour, 7832);
});

test('仙人掌的等级门槛以货架为准 199，不是目录里的 101', () => {
  const staticRow = getPlantRankings('profit').find((item) => item.seedId === CACTUS.seedId);
  assert.equal(staticRow.level, 101);

  const overrides = new Map([[CACTUS.seedId, { price: CACTUS.shopPrice, requiredLevel: CACTUS.requiredLevel }]]);
  const row = getPlantRankings('profit', overrides).find((item) => item.seedId === CACTUS.seedId);
  assert.ok(row);
  assert.equal(row.level, 199);
  assert.equal(row.seedPrice, 9240);
  assert.equal(row.profitPerHour, 7990);

  const belowGate = getPlantRankings('profit', overrides)
    .filter((item) => item.level && item.level <= 198)
    .find((item) => item.seedId === CACTUS.seedId);
  assert.equal(belowGate, undefined);
});

test('166 级的最大净利润首选是活动作物鸡蛋花，不是六月雪', () => {
  const overrides = new Map([
    [EGG_FLOWER.seedId, { price: EGG_FLOWER.shopPrice, requiredLevel: EGG_FLOWER.requiredLevel }],
    [JUNE_SNOW.seedId, { price: JUNE_SNOW.shopPrice, requiredLevel: JUNE_SNOW.requiredLevel }],
  ]);
  const eligible = getPlantRankings('profit', overrides)
    .filter((item) => item.level && item.level <= 166);
  assert.equal(eligible[0].seedId, EGG_FLOWER.seedId);
  assert.ok(eligible.some((item) => item.seedId === JUNE_SNOW.seedId));
});

test('礼包报价只带等级门槛，不当作单粒成本', () => {
  const overrides = parseSeedShopOverrides({
    goods_list: [
      { item_id: 20069, item_count: 1, price: 14400, conds: [{ type: 1, param: 104 }] },
      { item_id: 20381, item_count: 2, price: 15744, conds: [{ type: 1, param: 166 }] },
    ],
  });
  assert.deepEqual(overrides.get(20069), { price: 14400, requiredLevel: 104 });
  assert.equal(overrides.get(20381).price, undefined);
  assert.equal(overrides.get(20381).requiredLevel, 166);
});
