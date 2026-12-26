'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setup } = require('./fixtures/travel-party');

const food = 8010011;
const otherFood = 8010021;
const order = { action: 'buy', foodId: food, count: 3, cost: 30000 };
const receipt = { received: [{ id: food, count: 3 }], paid: [{ id: 1001, count: 30000 }] };
const timeout = () => { throw new Error('timeout'); };
const buys = f => f.writes.filter(row => row.method === 'BuyGoods');

function setupRefill(t) {
  const f = setup(t);
  f.data.supplies = [{ food, goods: 30001, price: 10000, unlocked: 1 }];
  f.stock = count => { f.data.inventory[0].count = count; };
  f.reload = () => { f.api = f.make(); };
  f.buyEvents = [];
  t.mock.method(require('../src/services/automation-observability'), 'logActivityAction', action => {
    if (action === 'travel_buy') f.buyEvents.push(action);
  });
  return f;
}

for (const evidence of ['partial stock', 'unrelated departure']) {
  test(`manual timeout for three keeps blocking after ${evidence}, review and reload`, async t => {
    const f = setupRefill(t);
    const started = f.now;
    f.onWrite = timeout;
    const submitted = await f.action(order);
    f.now += 60;
    if (evidence === 'partial stock') f.stock(4);
    else {
      f.travel();
      f.data.luggage = { food: { id: otherFood, count: 3 } };
    }
    f.data.inventory.push({ id: otherFood, count: 10 });
    assert.equal((await f.api.panel()).travel.canBuy, false);
    f.now += 70;
    f.reload();
    const panel = await f.api.panel();
    assert.equal(panel.travel.canBuy, false);
    assert.deepEqual(panel.travel.reviews, []);
    await assert.rejects(f.action(order), /当前无法执行/);
    assert.equal(buys(f).length, 1);
    const expected = { automatic: false, food, before: 3, count: 3, at: started };
    assert.deepEqual(buys(f)[0].record.replenishment, expected);
    assert.deepEqual(f.record().replenishment, expected);

    f.stock(6);
    const arrived = await f.api.panel();
    assert.equal(arrived.travel.canBuy, true);
    assert.equal(f.record().replenishment, undefined);
    assert.deepEqual(f.buyEvents, []);
    assert.equal(buys(f).length, 1);
    assert.equal(submitted.travel.awaitingSupply, true);
    assert.deepEqual(submitted.travel.reviews, ['购买食物']);
    assert.equal(panel.travel.awaitingSupply, true);
    assert.equal(arrived.travel.awaitingSupply, false);
  });
}

test('exact receipt is credited once while stale inventory and unrelated trips keep buying blocked', async t => {
  const f = setupRefill(t);
  f.stock(0);
  f.onWrite = () => receipt;
  const result = await f.action(order);
  assert.equal(result.travel.canBuy, false);
  assert.deepEqual(result.travel.reviews, []);
  assert.equal(f.record().replenishment.confirmed, true);
  assert.equal(f.record().holds.buy, undefined);
  assert.deepEqual(f.record().pendingEvents.map(row => row.action), ['travel_buy']);
  f.reload();
  await assert.rejects(f.action(order), /当前无法执行/);

  f.now += 60;
  f.travel();
  f.data.luggage = { food: { id: otherFood, count: 3 } };
  assert.equal((await f.api.panel()).travel.canBuy, false);
  f.data.luggage = { food: { id: food, count: 2 } };
  assert.equal((await f.api.panel()).travel.canBuy, false);
  f.data.luggage.food.count = 3;
  assert.equal((await f.api.panel()).travel.canBuy, true);
  assert.equal(f.record().replenishment, undefined);
  assert.equal(buys(f).length, 1);
  assert.deepEqual(f.buyEvents, ['travel_buy']);
});

test('automatic timeout keeps its original reservation across days and empty reads', async t => {
  const f = setupRefill(t);
  f.stock(0);
  await f.configure({ smart: true, dailyGold: 10000 });
  const started = f.now;
  f.onWrite = timeout;
  for (const offset of [0, 60, 130, 86400, 86460, 86465, 3 * 86400]) {
    f.now = started + offset;
    f.reload();
    const result = await f.tick();
    assert.equal(result.travel.canBuy, false);
    assert.equal(result.spent, offset < 86400 ? 10000 : 0);
    assert.equal(buys(f).length, 1);
  }
  assert.deepEqual(f.record().replenishment, { automatic: true, at: started, food, before: 0, count: 1 });
  f.stock(1);
  f.onWrite = null;
  assert.equal((await f.tick()).travel.stage, 'traveling');
  assert.deepEqual(f.writes.map(row => row.method), ['BuyGoods', 'PlaceItem']);
  assert.equal(f.record().replenishment, undefined);
  assert.deepEqual(f.buyEvents, []);
});

test('nonmatching purchase receipts grant no credit and require a full net increase', async t => {
  for (const reply of [
    { ...receipt, received: [{ id: otherFood, count: 3 }] },
    { ...receipt, received: [{ id: food, count: 1 }] },
    { ...receipt, paid: [{ id: 1001, count: 10000 }] },
  ]) {
    const f = setupRefill(t);
    f.onWrite = () => reply;
    await f.action(order);
    assert.ok(f.record().holds.buy);
    f.stock(5);
    assert.equal((await f.api.panel()).travel.canBuy, false);
    f.stock(6);
    assert.equal((await f.api.panel()).travel.canBuy, true);
    assert.equal(f.record().holds.buy, undefined);
    assert.equal(buys(f).length, 1);
    assert.deepEqual(f.buyEvents, []);
  }
});

for (const variant of ['matching hold', 'automatic', 'unknown manual', 'unrelated hold']) {
  test(`legacy replenishment with ${variant} uses only known quantity`, async t => {
    const f = setupRefill(t);
    f.onWrite = timeout;
    await f.action(order);
    const old = f.record();
    delete old.replenishment.count;
    if (variant !== 'matching hold' && variant !== 'unrelated hold') delete old.holds.buy;
    if (variant === 'automatic') old.replenishment.automatic = true;
    if (variant === 'unrelated hold') old.holds.buy.at--;
    fs.writeFileSync(f.file(), JSON.stringify(old));
    f.reload();
    f.now += 60;
    f.stock(4);
    assert.equal((await f.api.panel()).travel.canBuy, variant === 'automatic');
    if (variant === 'automatic') assert.equal(f.record().replenishment, undefined);
    else {
      const purchase = f.record().replenishment;
      assert.ok(purchase);
      assert.equal(purchase.count, variant === 'matching hold' ? 3 : undefined);
      f.now += 70;
      f.stock(6);
      assert.equal((await f.api.panel()).travel.canBuy, variant === 'matching hold');
    }
    assert.deepEqual(f.buyEvents, []);
    assert.equal(buys(f).length, 1);
  });
}

test('unavailable reads and account switches preserve the original fence while stock can still be carried', async t => {
  const f = setupRefill(t);
  f.onWrite = timeout;
  await f.action(order);
  const original = f.record().replenishment;
  f.now += 130;
  f.onRead = method => { if (method === 'GetTravelInfo') timeout(); };
  assert.match((await f.api.panel()).notice, /暂时无法读取/);
  assert.deepEqual(f.record().replenishment, original);
  f.onRead = null;
  f.owner = 'two';
  assert.equal((await f.api.panel()).travel.canBuy, true);
  f.owner = 'one';
  const restored = (await f.api.panel()).travel;
  assert.equal(restored.canBuy, false);
  assert.equal(restored.canStart, true, 'existing food remains available while a purchase is pending');

  f.onWrite = null;
  const result = await f.action({ action: 'start', dogId: 90003, foodId: food, count: 1, toyId: 0 });
  assert.equal(result.travel.stage, 'traveling');
  assert.equal(result.travel.canBuy, false);
  assert.deepEqual(f.writes.map(row => row.method), ['BuyGoods', 'PlaceItem']);
  assert.deepEqual(f.record().replenishment, original);
});

for (const [label, failure] of [
  ['unsent', { isLocalRequestRejection: true, outcome: 'not_sent' }],
  ['rejected', { isServerBusinessError: true, serverErrorCode: 1049008 }],
]) {
  test(`automatic ${label} order releases its reservation and budget`, async t => {
    const f = setupRefill(t);
    f.stock(0);
    await f.configure({ smart: true, dailyGold: 10000 });
    f.onWrite = () => { throw Object.assign(new Error(label), failure); };
    const result = await f.tick();
    assert.equal(result.failed, true);
    assert.equal(result.spent, 0);
    assert.equal(f.record().holds.buy, undefined);
    assert.equal(f.record().replenishment, undefined);
    assert.equal(buys(f).length, 1);
    assert.equal(buys(f)[0].record.spent, 10000);
    assert.deepEqual(f.buyEvents, []);
  });
}

test('manual order rejects invalid quantities and prices before saving a purchase', async t => {
  const f = setupRefill(t);
  for (const invalid of [{ count: 0 }, { count: 10, cost: 100000 }, { count: '3' }, { cost: '30000' }, { cost: 29999 }])
    await assert.rejects(f.action({ ...order, ...invalid }), /食物数量、价格或解锁条件/);
  assert.deepEqual(f.writes, []);
  assert.equal(f.record().replenishment, undefined);
});

for (const variant of ['hold only', 'invalid hold', 'conflicting counts']) {
  test(`a legacy order with ${variant} stays protected after the last short review`, async t => {
    const f = setupRefill(t);
    f.onWrite = timeout;
    await f.action(order);
    const old = f.record();
    if (variant === 'conflicting counts') old.replenishment.count = 1;
    else delete old.replenishment;
    if (variant === 'invalid hold') old.holds.buy.count = -1;
    fs.writeFileSync(f.file(), JSON.stringify(old));
    f.now += 60;
    await f.make().panel();
    f.now += 70;
    f.stock(4);
    f.reload();
    await assert.rejects(f.action(order), /当前无法执行/);
    assert.equal(f.record().holds.buy, undefined);
    f.stock(6);
    const panel = await f.make().panel();
    assert.equal(panel.travel.canBuy, variant === 'hold only');
    assert.equal(panel.travel.canStart, true);
    assert.equal(buys(f).length, 1);
    assert.deepEqual(f.buyEvents, []);
  });
}

test('scheduled refill survives a failed read after payment and resumes on fresh stock', async t => {
  const { createShopTravelActions } = require('../src/services/shop-travel-actions');
  const f = setupRefill(t);
  f.stock(0);
  await f.configure({ smart: true, dailyGold: 10000 });
  f.onWrite = () => {
    f.onRead = method => { if (method === 'GetTravelInfo') timeout(); };
    return { received: [{ id: food, count: 1 }], paid: [{ id: 1001, count: 10000 }] };
  };
  const loop = createShopTravelActions({ tick: async () => null }, f.api, () => {}, () => f.now * 1000);
  const runDue = async () => {
    const next = loop.nextAt();
    assert.ok(Number.isFinite(next) && next > f.now * 1000);
    f.now = next / 1000;
    await loop.tick(() => true);
  };
  await runDue();
  assert.equal(f.record().replenishment.confirmed, true);
  f.onRead = f.onWrite = null;
  await runDue();
  assert.equal(buys(f).length, 1);
  assert.equal(f.record().spent, 10000);
  f.stock(1);
  await runDue();
  assert.deepEqual(f.writes.map(row => row.method), ['BuyGoods', 'PlaceItem']);
  assert.deepEqual(f.buyEvents, ['travel_buy']);
  assert.equal(f.record().replenishment, undefined);
});


test('personal smart count defaults independently, validates 1–9 and survives legacy saves', async t => {
  const f = setupRefill(t);
  await f.configure({ smart: true, count: 9, dailyGold: 0 });
  const legacy = f.record();
  delete legacy.policy.smartCount;
  fs.writeFileSync(f.file(), JSON.stringify(legacy));
  f.reload();
  assert.equal((await f.api.panel()).travel.plan.count, 1);
  assert.equal((await f.api.panel()).policy.smartCount ?? 1, 1);
  for (const smartCount of [0, 10, 1.5, '3', null])
    await assert.rejects(f.configure({ smartCount }), /请检查自动游历/);
  assert.equal((await f.configure({ smartCount: 9 })).policy.smartCount, 9);
  await f.configure({ smartCount: 3 });
  const { revision, policy } = await f.api.panel();
  delete policy.smartCount;
  await f.api.configure({ revision, policy });
  f.reload();
  assert.equal((await f.api.panel()).policy.smartCount, 3);
  assert.equal((await f.api.panel()).travel.plan.count, 3);
  await f.tick();
  assert.equal(f.writes[0].method, 'PlaceItem');
  assert.equal(f.writes[0].input.food.count, 3);
});

test('personal smart refill buys the exact shortage and fences an unknown order across account and restart', async t => {
  const f = setupRefill(t);
  f.stock(1);
  await f.configure({ smart: true, smartCount: 4, dailyGold: 30000 });
  const { travel: { plan } } = await f.api.panel();
  assert.deepEqual([plan.action, plan.count, plan.cost], ['buy', 3, 30000]);
  f.onWrite = timeout;
  await f.tick();
  assert.deepEqual(f.record().replenishment, { automatic: true, food, before: 1, count: 3, at: f.now });
  f.owner = 'two';
  f.socket = {};
  await f.tick();
  f.owner = 'one';
  f.socket = {};
  f.reload();
  f.now += 150;
  f.stock(3);
  await f.tick();
  assert.equal(buys(f).length, 1);
  f.stock(4);
  f.onWrite = null;
  assert.equal((await f.tick()).travel.plan.count, 4);
  assert.equal(f.record().replenishment, undefined);
  await f.tick();
  assert.deepEqual(f.writes.map(row => row.method), ['BuyGoods', 'PlaceItem']);
  assert.equal(f.writes[1].input.food.count, 4);
});


test('personal smart refill checks stock and account again before spending', async t => {
  for (const change of ['inventory', 'account']) {
    const f = setupRefill(t);
    f.stock(1);
    await f.configure({ smart: true, smartCount: 4, dailyGold: 30000 });
    let reads = 0;
    f.onRead = method => {
      if (method !== 'GetTravelInfo' || ++reads !== 2) return;
      if (change === 'inventory') f.stock(2);
      else { f.owner = 'two'; f.socket = {}; }
    };
    if (change === 'account') await assert.rejects(f.tick(), { code: 'COMMERCE_OWNER' });
    else await f.tick();
    assert.equal(reads, 2);
    assert.deepEqual(f.writes, []);
    if (change === 'account') {
      f.owner = 'one';
      f.socket = {};
    }
    f.onRead = null;
    const count = change === 'inventory' ? 2 : 3;
    f.onWrite = timeout;
    await f.tick();
    assert.equal(buys(f)[0].input.quantity, count);
  }
});
