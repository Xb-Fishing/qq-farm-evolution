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
