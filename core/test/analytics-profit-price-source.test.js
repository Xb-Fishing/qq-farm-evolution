const test = require('node:test');
const assert = require('node:assert/strict');

const { getFruitPrice, getSeedPrice } = require('../src/config/gameConfig');
const { getPlantRankings } = require('../src/services/analytics');
const { parseSeedShopOverrides } = require('../src/controllers/admin-analytics-routes');

// 2026-12-30 实测口径：果实卖给商人按 sells 结算（莴笋 40069 = 1001:180），
// ItemInfo.price（263）是商店标价，不能当收益；商店种子价 14400 与静态快照 21096 不一致；
// 2 季 × 200 个果实。基准值：(400*180 - 14400) / 12h = 4800 金/格/时。
const WO_SUN = { seedId: 20069, fruitId: 40069, shopPrice: 14400, requiredLevel: 104 };

test('果实收益按 sells 结算，不取商店标价 price', () => {
  assert.equal(getFruitPrice(WO_SUN.fruitId), 180);
  assert.equal(getFruitPrice(40242), 702);
  assert.equal(getFruitPrice(0), 0);
});

test('传入商店覆盖后，莴笋成本、等级与利润按实时值计算', () => {
  const overrides = new Map([[WO_SUN.seedId, { price: WO_SUN.shopPrice, requiredLevel: WO_SUN.requiredLevel }]]);
  const rankings = getPlantRankings('profit', overrides);
  const row = rankings.find((item) => item.seedId === WO_SUN.seedId);
  assert.ok(row);
  assert.equal(row.fruitPrice, 180);
  assert.equal(row.income, 72000);
  assert.equal(row.seedPrice, WO_SUN.shopPrice);
  assert.equal(row.level, WO_SUN.requiredLevel);
  assert.equal(row.priceKnown, true);
  assert.equal(row.profitPerHour, 4800);
});

test('未传覆盖时保持静态快照取值并标记 priceKnown=false', () => {
  const rankings = getPlantRankings('profit');
  const row = rankings.find((item) => item.seedId === WO_SUN.seedId);
  assert.ok(row);
  assert.equal(row.seedPrice, getSeedPrice(WO_SUN.seedId));
  assert.equal(row.priceKnown, false);
});

test('同收益档位按有效周期升序，排序结果可预期', () => {
  const rankings = getPlantRankings('profit');
  for (let i = 1; i < rankings.length; i += 1) {
    const prev = rankings[i - 1];
    const cur = rankings[i];
    if (prev.profitPerHour !== cur.profitPerHour) continue;
    assert.ok(prev.growTime <= cur.growTime);
  }
});

test('商店回包转成 seedId 覆盖表，等级取 conds type=1', () => {
  const overrides = parseSeedShopOverrides({
    goods_list: [
      { item_id: 20069, price: 14400, conds: [{ type: 1, param: 104 }] },
      { item_id: 20242, price: 56160, conds: [{ type: 1, param: 140 }] },
      { item_id: 0, price: 1, conds: [] },
    ],
  });
  assert.equal(overrides.size, 2);
  assert.deepEqual(overrides.get(20069), { price: 14400, requiredLevel: 104 });
  assert.equal(overrides.get(20242).requiredLevel, 140);
  assert.equal(parseSeedShopOverrides(null).size, 0);
});

test('活动作物：ItemInfo 无条目，果实价取 EventItems 的 sells，种子价与等级取商店', () => {
  // 鸡蛋花 20381 / 果实 40381：ItemInfo.json 无此条目，EventItems.json 提供 sells=1001:196；
  // 商店价 7872、门槛 166；单季 4h，200 个果实 => (39200 - 7872) / 4h = 7832
  assert.equal(getFruitPrice(40381), 196);
  assert.equal(getSeedPrice(20381), 0);
  const overrides = new Map([[20381, { price: 7872, requiredLevel: 166 }]]);
  const row = getPlantRankings('profit', overrides).find((item) => item.seedId === 20381);
  assert.ok(row);
  assert.equal(row.level, 166);
  assert.equal(row.income, 39200);
  assert.equal(row.seedPrice, 7872);
  assert.equal(row.profitPerHour, 7832);
});

test('等级门槛以商店 requiredLevel 为准：仙人掌 101 -> 199', () => {
  const overrides = new Map([[20107, { price: 9240, requiredLevel: 199 }]]);
  const row = getPlantRankings('profit', overrides).find((item) => item.seedId === 20107);
  assert.ok(row);
  assert.equal(row.level, 199);
  assert.equal(row.seedPrice, 9240);
  assert.equal(row.profitPerHour, 7990);
});

test('166 级时覆盖商店价后，鸡蛋花排在六月雪之前', () => {
  const overrides = new Map([
    [20381, { price: 7872, requiredLevel: 166 }],
    [20131, { price: 22344, requiredLevel: 160 }],
  ]);
  const rankings = getPlantRankings('profit', overrides).filter((item) => item.level && item.level <= 166);
  assert.equal(rankings[0].seedId, 20381);
});
