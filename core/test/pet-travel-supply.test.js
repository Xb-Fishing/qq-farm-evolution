'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setup, friend } = require('./fixtures/travel-party');

function shortage(t) {
  const f = setup(t);
  f.ListReceivedInvites.invites[0].minutes = 720;
  f.data.inventory = [{ id: 8010011, count: 1 }];
  f.data.supplies = [{ food: 8010011, goods: 30001, unlocked: true, price: 5000, limit: 3, bought: 1 }];
  return f;
}

const joinOnly = { autoJoin: true, buyJoinFood: true, dailyGold: 200000 };
const receipt = n => ({ received: [{ id: 8010011, count: n }], paid: [{ id: 1001, count: 5000 * n }] });
const solo = { smart: true, smartCount: 3, dailyGold: 200000, buyFoodIds: [8010011] };
async function request(f, dogId = 90003) {
  const { joinStamp } = (await f.api.panel()).travel;
  const [offer] = (await f.api.friends()).incoming;
  assert.equal(offer.topUp, undefined);
  assert.equal(offer.available, true);
  return { stamp: joinStamp, action: 'start', dogId, partner: offer.ref };
}
async function order(f) {
  const { supplyStamp } = (await f.api.panel()).travel;
  return { stamp: supplyStamp, action: 'buy', foodId: 8010011, count: 2, cost: 10000 };
}

test('smartPlan can fill only the shortage for a better personal route despite usable stock', () => {
  const { smartPlan } = require('../src/services/pet-travel-planner');
  const record = { policy: { ...solo, buyForBetterRoute: true }, spent: 1000,
    progress: { visits: { 4010201: 4, 4010202: 4 } } };
  const stocked = { id: 8010021, count: 3, unlocked: true };
  const quoted = { id: 8010011, count: 1, unlocked: true, order: { remaining: 2, price: 4200 } };
  const panel = { stage: 'home', canStart: true, guardKnown: true, canBuy: true, dogs: [{ id: 90003, state: 'idle' }],
    toys: [], foods: [stocked, quoted] };
  const wallet = () => ({ known: true, amount: 8400 });
  const pick = (policy, state, gold = wallet, journal = {}) => smartPlan(
    { ...record, ...journal, policy: { ...record.policy, ...policy } }, { ...panel, ...state }, gold);
  const { action, foodId, count, cost, betterRoute } = pick();
  assert.deepEqual({ action, foodId, count, cost, betterRoute }, { action: 'buy', foodId: 8010011, count: 2, cost: 8400, betterRoute: true });
  for (const plan of [
    pick({ buyForBetterRoute: undefined }),
    pick({ dailyGold: 9399 }),
    pick({ foodPriority: [8010021] }),
    pick({ buyFoodIds: [] }),
    pick({}, { dailyQuiet: true }),
    pick({}, { awaitingSupply: true }),
    pick({}, { goldLocked: true }),
    pick({}, { foods: [stocked, { ...quoted, order: { remaining: 1, price: 4200 } }] }),
    pick({}, {}, () => ({ known: true, amount: 8399 })),
    pick({}, {}, wallet, { progress: { visits: { 4010101: 4, 4010102: 4 } } }),
    pick({}, {}, wallet, { progress: { visits: { 4010101: 1, 4010102: 14, 4010201: 1, 4010202: 17 } } }),
  ]) {
    assert.equal(plan.action, 'start');
    assert.equal(plan.foodId, stocked.id);
  }
  const hiddenToy = { id: 70110000, count: 1 };
  for (const choice of ['auto', hiddenToy.id]) {
    const plan = pick({ smartToyId: choice }, { toys: [hiddenToy] }, () => assert.fail('same destination needs no quote'));
    assert.equal(plan.action, 'start');
    assert.equal(plan.foodId, stocked.id);
    assert.equal(plan.toyId, hiddenToy.id);
  }
});

test('better-route gold consent is independent, persists and can be withdrawn without confirmation', async t => {
  const f = shortage(t);
  f.data.inventory.push({ id: 8010021, count: 3 });
  f.GetMap.cities = [{ city: 4010201, visits: 4 }, { city: 4010202, visits: 4 }];
  await f.configure(solo);
  const settings = await f.api.panel();
  assert.equal(settings.policy.buyForBetterRoute, false);
  assert.equal(settings.travel.plan.foodId, 8010021);
  const enable = { revision: settings.revision, policy: { ...settings.policy, buyForBetterRoute: true } };
  await assert.rejects(f.api.configure({ ...enable, acceptGold: true }), /单独确认金币消耗/);
  assert.equal(f.record().policy.buyForBetterRoute, false);
  await f.api.configure({ ...enable, acceptBetterRouteGold: true });
  const restarted = f.make();
  const approved = await restarted.panel();
  assert.equal(approved.policy.buyForBetterRoute, true);
  assert.equal(approved.travel.plan.action, 'buy');
  const legacy = { ...approved.policy };
  delete legacy.buyForBetterRoute;
  assert.equal((await restarted.configure({ revision: approved.revision, policy: legacy })).policy.buyForBetterRoute, true);
  f.quiet = true;
  assert.equal((await restarted.panel()).travel.plan.foodId, 8010021);
  f.quiet = false;
  f.onWrite = method => {
    assert.equal(method, 'BuyGoods');
    f.data.inventory[0].count += 2;
    return receipt(2);
  };
  await restarted.tick(() => true);
  assert.deepEqual(f.writes.map(row => [row.method, row.input]), [['BuyGoods', { goods: 30001, quantity: 2 }]]);
  assert.equal(f.record().confirmedGold, 10000);
  f.data.inventory[0].count = 1;
  const fresh = await restarted.panel();
  await restarted.configure({ revision: fresh.revision, policy: { ...fresh.policy, buyForBetterRoute: false } });
  f.onWrite = null;
  await f.make().tick(() => true);
  assert.deepEqual(f.writes[1]?.input.food, { id: 8010021, count: 3 });
});

test('an unrelated listing cannot mask the unique approved food, including after an account restart', async t => {
  const f = shortage(t);
  f.data.supplies.unshift({ food: 8010011, goods: 30005, unlocked: false, price: 100 });
  await f.configure(solo);
  f.onWrite = () => {
    f.data.inventory[0].count += 2;
    return receipt(2);
  };
  await f.tick();
  assert.deepEqual(f.writes.map(row => [row.method, row.input]), [['BuyGoods', { goods: 30001, quantity: 2 }]]);
  assert.equal(f.writes[0].record.spent, 10000);
  const refreshed = await f.make().panel();
  assert.equal(refreshed.confirmedGold, 10000);
  assert.equal(refreshed.spent, 10000);
  assert.equal(refreshed.goldDay, '2026-12-12');
  f.onWrite = null;
  f.now += 5;
  await f.make().tick(() => true);
  assert.equal(f.writes[1]?.input.host, undefined);
  assert.deepEqual(f.writes[1]?.input.food, { id: 8010011, count: 3 });
  f.now += 86400;
  const tomorrow = await f.make().panel();
  assert.deepEqual([tomorrow.goldDay, tomorrow.spent, tomorrow.confirmedGold], ['2026-12-13', 0, 0]);
});

test('foreign goods collisions, malformed quantities, expiring terms and disabled permissions cannot authorize a purchase', async t => {
  for (const mode of ['duplicate', 'collision', 'closed', 'locked', 'price', 'amount', 'time', 'discount', 'changing',
    'limit', 'wallet', 'empty-list', 'quiet', 'off', 'no-stock-needed']) {
    const f = shortage(t);
    const row = f.data.supplies[0];
    if (mode === 'duplicate') f.data.supplies.push({ ...row });
    if (mode === 'collision') f.data.supplies.push({ ...row, food: 8010021 });
    if (mode === 'closed') row.ends = f.now + 60;
    if (mode === 'locked') row.unlocked = false;
    if (mode === 'price') row.price = [5000];
    if (mode === 'amount') row.amount = 2;
    if (mode === 'time') row.ends = 'bad';
    if (mode === 'discount') Object.assign(row, { discount: 1, discountEnds: f.now + 30 });
    if (mode === 'changing') Object.assign(row, { discountStarts: f.now + 15, discountEnds: f.now + 90 });
    if (mode === 'limit') row.bought++;
    if (mode === 'quiet') f.quiet = true;
    if (mode === 'no-stock-needed') f.data.inventory[0].count = 3;
    await f.configure({ ...solo, ...(mode === 'empty-list' && { buyFoodIds: [] }), ...(mode === 'off' && { smart: false }),
      ...(mode === 'wallet' && { dailyGold: 9999 }), quietTravel: mode === 'quiet' });
    if (mode === 'quiet') await f.api.tick(() => true, { quietTrip: true });
    else await f.tick();
    assert.deepEqual(f.writes.map(row => row.method), mode === 'no-stock-needed' ? ['PlaceItem'] : [], mode);
    assert.equal(f.record().spent, 0, mode);
  }
});

test('solo orders stop on changed prices and limits, guest departures stop on changed invitations and permissions', async t => {
  for (const mode of ['price', 'limit', 'replacement', 'permission', 'ends', 'owner']) {
    const f = shortage(t);
    await f.configure(['price', 'limit'].includes(mode) ? solo : joinOnly);
    let reads = 0;
    f.onRead = method => {
      if (method === 'ListReceivedInvites' && mode === 'replacement' && f.calls.filter(m => m === method).length === 2)
        f.ListReceivedInvites.invites[0].trip = '17';
      if (method !== 'GetTravelInfo' || ++reads !== 2) return;
      if (mode === 'price') f.data.supplies[0].price++;
      if (mode === 'limit') f.data.supplies[0].limit++;
      if (mode === 'permission') f.blocked.add(friend);
      if (mode === 'ends') f.now += 3600;
      if (mode === 'owner') f.socket = {};
    };
    if (mode === 'owner') await assert.rejects(f.tick(), /变化/);
    else await f.tick();
    assert.equal(f.writes.length, 0, mode);
    assert.equal(f.record().spent, 0);
  }
});

test('wallet amounts must be exact, verified and sufficient in manual and automatic plans', () => {
  const { smartPlan, affordsGold } = require('../src/services/pet-travel-planner');
  const record = { policy: { dailyGold: 5000 }, spent: 0 };
  const panel = { guardKnown: true, canStart: true, canBuy: true, toys: [], dogs: [{ state: 'idle' }],
    foods: [{ id: 8010011, count: 0, unlocked: true, order: { remaining: 2, price: 5000 } }] };
  for (const amount of [['5000'], '05', 1e20, '9223372036854775808', '5e3', 4999, null]) {
    const balance = () => ({ known: true, amount });
    assert.equal(smartPlan(record, panel, balance).action, undefined);
    assert.equal(affordsGold(balance(), 5000), false);
  }
});

test('legacy guest purchases are rejected while independent manual orders still require their own confirmation', async t => {
  const f = shortage(t);
  await f.configure({ dailyGold: 0 });
  const [offer] = (await f.api.friends()).incoming;
  const input = await order(f);
  assert.equal(offer.topUp, undefined);
  for (const partner of [offer.ref, '', null])
    await assert.rejects(f.api.action({ ...input, partner, confirm: true }), /无需补给/);
  assert.equal(f.writes.length, 0);
  f.onWrite = () => {
    f.data.inventory[0].count = 3;
    return receipt(2);
  };
  const result = await f.api.action(input);
  assert.deepEqual([result.spent, result.confirmedGold, result.policy.autoJoin, result.travel.awaitingSupply], [0, 0, false, false]);
  assert.equal((await f.api.friends()).incoming[0].available, true);
  await assert.rejects(f.api.action(input), /变化/);
  await f.tick();
  assert.deepEqual(f.writes.map(row => [row.method, row.input]), [['BuyGoods', { goods: 30001, quantity: 2 }]]);
});

test('manual guest acceptance binds session, dog, permissions and offer, independent of stock and prices', async t => {
  for (const mode of ['logout', 'owner', 'withdrawn', 'late', 'price', 'inventory', 'busy', 'changed', 'quiet', 'empty', 'legacy']) {
    const f = shortage(t);
    if (mode === 'empty') f.data.inventory = [];
    const input = await request(f);
    if (mode === 'legacy') Object.assign(input, { foodId: 8010011, count: 3, toyId: 70110001 });
    if (mode === 'logout') f.socket = {};
    if (mode === 'owner') f.owner = 'two';
    if (mode === 'withdrawn') f.ListReceivedInvites.invites = [];
    if (mode === 'changed') f.ListReceivedInvites.invites[0].minutes = 480;
    let reads = 0;
    f.onRead = method => {
      if (method !== 'GetTravelInfo' || ++reads !== 2) return;
      if (mode === 'price') f.data.supplies[0].price--;
      if (mode === 'inventory') f.data.inventory[0].count++;
      if (mode === 'busy') f.data.trip.owned[1].until = f.now + 30;
      if (mode === 'late') f.now += 3600;
      if (mode === 'quiet') f.quiet = true;
    };
    if (['price', 'inventory', 'empty', 'legacy'].includes(mode)) {
      await f.api.action(input);
      assert.deepEqual(f.writes.map(w => [w.method, w.input.host, w.input.dog, w.input.food, w.input.toy]),
        [['PlaceItem', friend, 90003, undefined, undefined]], mode);
    } else {
      await assert.rejects(f.api.action(input), /变化|过期|失效|邀请/, mode);
      assert.equal(f.writes.length, 0, mode);
    }
  }
});

test('a withdrawal during the last guard or inventory read cancels manual and automatic guest departures', async t => {
  for (const method of ['GetDogInfo', 'GetTravelInfo']) {
    for (const manual of [false, true]) {
      const f = shortage(t);
      await f.configure(joinOnly);
      const input = manual && await request(f);
      f.calls.length = 0;
      f.onRead = name => {
        if (name === method && f.calls.filter(call => call === method).length === 2)
          f.ListReceivedInvites.invites = [];
      };
      if (manual) await assert.rejects(f.api.action(input), /邀请/);
      else await f.tick();
      assert.equal(f.writes.length, 0, method);
      assert.equal(f.record().spent, 0);
      for (const call of ['GetTravelInfo', 'GetDogInfo', 'ListSentInvites', 'ListReceivedInvites'])
        assert.equal(f.calls.filter(name => name === call).length, 2, call);
    }
  }
});

test('a changed invitation or failed check cannot redirect a smart purchase to a different goal in the same tick', async t => {
  for (const mode of ['withdrawn', 'quiet', 'shortened', 'refused', 'failed']) {
    const f = shortage(t);
    f.data.supplies[0].bought = 0;
    await f.configure({ smart: true, autoJoin: true, dailyGold: 200000 });
    let reads = 0;
    f.onRead = method => {
      if (method !== 'ListReceivedInvites' || ++reads !== 2) return;
      f.data.inventory = [];
      if (mode === 'withdrawn') f.ListReceivedInvites.invites = [];
      if (mode === 'quiet') f.quiet = true;
      if (mode === 'shortened') f.ListReceivedInvites.invites[0].elapsed = 3598;
      if (mode === 'refused') f.blocked.add(friend);
      if (mode === 'failed') throw new Error('invitation unavailable');
    };
    await f.tick();
    assert.equal(reads, 2);
    assert.equal(f.writes.length, 0, mode);
    assert.equal(f.record().spent, 0);
    if (mode === 'withdrawn') {
      f.now += 90;
      f.onWrite = () => receipt(1);
      await f.make().tick(() => true);
      assert.deepEqual(f.writes.map(row => row.input.quantity), [1], 'a later independent solo plan is still allowed');
    }
  }
});

test('partial or absent receipts remain reserved across restart and only a matching inventory releases the purchase fence', async t => {
  for (const manual of [true, false]) {
    const f = shortage(t);
    if (!manual) await f.configure(solo);
    f.onWrite = () => {
      f.data.inventory[0].count++;
      if (manual) throw new Error('unknown');
      return receipt(1);
    };
    if (manual) await f.api.action(await order(f));
    else await f.tick();
    for (const seconds of [30, 120, 200]) {
      f.now += seconds;
      const panel = await f.make().panel();
      assert.equal(panel.confirmedGold, 0);
      assert.equal(panel.spent, manual ? 0 : 10000);
      assert.equal(panel.travel.awaitingSupply, true);
      assert.equal((await f.api.friends()).incoming[0].topUp, undefined);
      await f.tick();
    }
    assert.equal(f.writes.length, 1);
    f.data.inventory[0].count++;
    const loaded = await f.make().panel();
    assert.equal(loaded.travel.awaitingSupply, false);
    assert.equal(loaded.confirmedGold, 0, 'a stock change alone is not a payment receipt');
  }
});

test('an old gold ledger keeps its occupied budget and does not invent historical receipts', async t => {
  const f = shortage(t);
  await f.configure(solo);
  const old = f.record();
  old.spent = 195000;
  delete old.confirmedGold;
  delete old.policy.dogPriority;
  fs.writeFileSync(f.file(), JSON.stringify(old));
  const loaded = await f.make().panel();
  assert.equal(loaded.spent, 195000);
  assert.equal(loaded.confirmedGold, null);
  assert.deepEqual(loaded.policy.dogPriority, []);
  await f.tick();
  assert.equal(f.writes.length, 0);
});

test('new automatic receipts stay visible alongside the unclassified balance from before the upgrade', async t => {
  for (const confirmed of [true, false]) {
    const f = shortage(t);
    await f.configure(solo);
    const old = f.record();
    old.spent = 57000;
    delete old.confirmedGold;
    fs.writeFileSync(f.file(), JSON.stringify(old));
    const opening = await f.make().panel();
    assert.deepEqual([opening.spent, opening.legacyGold, opening.confirmedGold], [57000, 57000, null]);
    f.onWrite = () => {
      if (!confirmed) return {};
      f.data.inventory[0].count += 2;
      return receipt(2);
    };
    await f.tick();
    const panel = await f.make().panel();
    assert.deepEqual([panel.spent, panel.legacyGold, panel.confirmedGold], [67000, 57000, confirmed ? 10000 : null]);
    assert.equal(f.writes.length, 1);
    f.now += 86400;
    const next = await f.make().panel();
    assert.deepEqual([next.spent, next.legacyGold, next.confirmedGold], [0, 0, 0]);
    assert.equal(f.writes.length, 1);
    const invalid = { ...old, legacyGold: old.spent, confirmedGold: 1 };
    fs.writeFileSync(f.file(), JSON.stringify(invalid));
    const recovered = await f.make().panel();
    assert.equal(recovered.goldRecovered, true);
    assert.equal(recovered.goldLocked, false, 'the disputed day has already ended');
    assert.deepEqual([recovered.spent, recovered.legacyGold, recovered.confirmedGold], [0, 0, 0]);
    const dir = require('node:path').dirname(f.file());
    const copy = fs.readdirSync(dir).filter(name => name.endsWith('.bak'));
    assert.equal(copy.length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(require('node:path').join(dir, copy[0]), 'utf8')), invalid);
    assert.equal(f.writes.length, 1);
  }
});

test('pet priority applies to automatic solo and joint travel, skipping sentries, pets at rest and missing pets', async t => {
  for (const mode of ['smart', 'party', 'solo', 'fixed', 'rest', 'unranked', 'unavailable']) {
    const f = setup(t);
    f.data.trip.owned.push({ dog: 90002 }, { dog: 90011 });
    if (mode === 'rest') f.data.trip.owned[3].until = f.now + 900;
    if (mode === 'unranked') f.data.trip.owned.splice(2);
    const dogPriority = [90001, 90031, 90011, 90002];
    const autoDepart = !['party', 'rest'].includes(mode);
    const dogId = mode === 'fixed' ? 90003 : mode === 'unavailable' ? 90001 : 0;
    await f.configure({ dogPriority, autoDepart, dogId, smart: mode === 'smart', autoJoin: ['party', 'rest', 'fixed'].includes(mode) });
    assert.deepEqual((await f.make().panel()).policy.dogPriority, dogPriority);
    await f.make().tick(() => true);
    const expected = { rest: 90002, fixed: 90003, unranked: 90003, unavailable: undefined }[mode];
    assert.equal(f.writes[0]?.input.dog, mode === 'unavailable' ? undefined : expected || 90011, mode);
    if (mode === 'party') assert.equal(f.writes[0]?.input.host, friend);
  }
});

test('old clients preserve ordering, explicit clear restores defaults and invalid priorities cannot be stored', async t => {
  const f = setup(t);
  await f.configure({ dogPriority: [90003] });
  const { policy, revision } = await f.api.panel();
  delete policy.dogPriority;
  const saved = await f.api.configure({ policy, revision });
  assert.deepEqual(saved.policy.dogPriority, [90003]);
  for (const dogPriority of [null, '1', [90003, 90003], [1.2], [0], ['90003'], Array.from({ length: 33 }, (_, i) => i + 1)])
    await assert.rejects(f.configure({ dogPriority }), /检查/);
  await f.configure({ dogPriority: [] });
  assert.deepEqual(f.record().policy.dogPriority, []);
});

test('diaries match exact trip keys across pages, retain separate rewards and isolate receipts by owner', async t => {
  const f = setup(t);
  f.travel();
  const trip = '9007199254740993';
  f.data.serial = trip;
  f.data.letters = [{ uid: '88', id: 5, start: f.data.trip.start, dog: 90003, created: f.now }];
  f.onWrite = method => {
    if (method === 'ClaimLetter') {
      f.data.letters = [];
      return { items: [{ id: 1005, count: '3' }] };
    }
    return { claimed: { rewards: [{ items: [{ item: { id: 1001, count: '5' } }] }] } };
  };
  await f.action({ action: 'letter' });
  f.now += 14410;
  Object.assign(f.data.trip, { end: f.now - 1, roster: [{ dog: 90003, state: 3 }] });
  f.data.pending = { cities: [4010101] };
  await f.action({ action: 'settle' });
  f.GetDiaries = { more: true, entries: [{ trip: '9007199254740994' }] };
  const first = await f.make().diaries();
  assert.equal(first.otherReceipts?.length, 2);
  assert.equal(first.entries[0].receipts, undefined);
  f.GetDiaries = { entries: [{ trip, rewards: [{ id: 1001, count: 7 }] }, { trip: '9007199254740992' }] };
  const page = await f.api.diaries({ cursor: first.next });
  assert.deepEqual(page.entries[0].receipts.map(row => [row.kind, row.rewards[0].count]), [['settle', '5'], ['letter', '3']]);
  assert.equal(page.entries[0].rewards[0].count, '7');
  assert.equal(page.entries[1].receipts, undefined);
  assert.equal(JSON.stringify(page).includes(trip), false);
  const before = f.record();
  await f.make().diaries();
  assert.deepEqual(f.record(), before);
  f.GetDiaries.entries.push({ trip });
  assert.equal((await f.api.diaries()).otherReceipts?.length, 2);
  f.owner = 'two';
  assert.equal((await f.api.diaries()).otherReceipts, undefined);
  assert.deepEqual(f.writes.map(row => row.method), ['ClaimLetter', 'ClaimSettle']);
});

test('unmatched and malformed letter receipts stay separate, and retained history stays bounded', async t => {
  const f = setup(t);
  f.travel();
  f.GetDiaries = { entries: [{ trip: f.data.serial }] };
  f.onWrite = () => {
    f.data.letters = [];
    return { items: [{ id: 1005, count: 1 }] };
  };
  for (let i = 1; i <= 33; i++) {
    f.data.letters = [{ uid: String(i), start: f.data.trip.start - 600, dog: 90003, created: f.now++ }];
    await f.action({ action: 'letter' });
  }
  assert.equal(f.record().history?.length, 32);
  const before = f.record().history;
  f.data.letters = [{ uid: '55', start: f.data.trip.start, dog: 90003, created: f.now }];
  f.onWrite = () => ({ items: [{ id: 1005, count: 2 }, { id: 0, count: 1 }] });
  await f.action({ action: 'letter' });
  assert.deepEqual(f.record().history, before);
  const result = await f.make().diaries();
  assert.equal(result.entries[0].receipts, undefined);
  assert.equal(result.otherReceipts?.length, 32);
});

test('malformed diaries are not an empty success and a dog mismatch never attaches a letter to a trip', async t => {
  const f = setup(t);
  f.travel();
  f.data.letters = [{ uid: '4', start: f.data.trip.start, dog: 90001, created: f.now }];
  f.onWrite = () => ({ items: [{ id: 1001, count: 1 }] });
  await f.action({ action: 'letter' });
  f.GetDiaries = {};
  await assert.rejects(f.api.diaries(), /不完整/);
  f.GetDiaries = { entries: [{ trip: f.data.serial }] };
  const page = await f.api.diaries();
  assert.equal(page.entries[0].receipts, undefined);
  assert.equal(page.otherReceipts?.length, 1);
});

test('the automatic shopping list does not prevent free guest departures', async t => {
  for (const buyFoodIds of [[], [8010021]]) {
    const f = shortage(t);
    await f.configure({ ...joinOnly, buyFoodIds });
    const offer = (await f.api.friends()).incoming[0];
    assert.equal(offer.topUp, undefined);
    await f.tick();
    assert.deepEqual(f.writes.map(w => [w.method, w.input.host, w.input.food]), [['PlaceItem', friend, undefined]]);
    assert.equal(f.record().spent, 0);
  }
});

test('clearing the friend filter preserves a separate empty automatic purchase list', async t => {
  const f = shortage(t);
  await f.configure({ ...joinOnly, joinList: [], buyFoodIds: [] });
  await f.configure({ ...joinOnly, joinList: null });
  assert.equal(f.record().policy.joinList, null);
  assert.deepEqual(f.record().policy.buyFoodIds, []);
  await f.tick();
  assert.deepEqual(f.writes.map(w => [w.method, w.input.host, w.input.food]), [['PlaceItem', friend, undefined]]);
});

async function directed(t, smart) {
  const f = setup(t);
  f.data.inventory = [];
  f.data.trip.owned = [{ dog: 90031 }, { dog: 90002, until: f.now + 3600 }, { dog: 90004 }, { dog: 90003 }];
  f.GetDogInfo.current = 90031;
  f.data.supplies = [{ food: 8010011, goods: 30001, price: 1000 }, { food: 8010021, goods: 30005, price: 14000 },
    { food: 8010031, goods: 30009, price: 10000 }].map(row => ({ ...row, unlocked: true, limit: 60, bought: 0 }));
  Object.assign(f.ListReceivedInvites.invites[0], { minutes: 240, elapsed: 1064 });
  const entries = await f.api.friends();
  const contact = entries.friends.find(x => x.name === f.ListSentInvites.friends[0].friend.name);
  await f.configure({ ...joinOnly, smart, autoClaim: true, autoRewards: true, autoInvite: !smart, buyJoinFood: !smart,
    joinList: [contact.key], inviteList: [contact.key], autoReceive: true, autoMark: true, rotateGuard: true,
    dogPriority: [90031, 90002, 90004, 90003], buyFoodIds: [8010021, 8010031, 8010041, 8010051],
    ...(smart ? { joinWaitMinutes: 30, foodPriority: [8010051, 8010041, 8010031, 8010021, 8010011] } : {}) });
  f.calls.length = 0;
  return f;
}

test('定向同游空行囊兼容同趟凭据刷新和连续读取失败，按最新邀请派出宠物', async t => {
  for (const smart of [false, true]) {
    for (const mode of ['rotate', 'inbox', 'roster']) {
      const f = await directed(t, smart);
      let reads = 0;
      const row = f.ListReceivedInvites.invites[0];
      const tokens = new Set();
      f.onRead = method => {
        if (method === 'ListReceivedInvites') {
          row.token = randomUUID();
          tokens.add(row.token);
        }
        if (mode !== 'rotate' && method === (mode === 'roster' ? 'ListSentInvites' : 'ListReceivedInvites')
          && ++reads > 1) throw Error('read throttled');
      };
      const initial = await f.tick();
      if (mode !== 'rotate') {
        assert.match(initial.message, /复查读取失败/);
        assert.equal(f.writes.length, 0);
        assert.equal(f.record().spent, 0);
        f.now += 30;
        reads = 0;
        await f.tick();
        assert.equal(reads, 1);
      }
      assert.equal(f.record().confirmedGold, 0);
      assert.deepEqual(f.writes.map(x => x.method), ['PlaceItem']);
      const trip = f.writes[0].input;
      assert.equal(trip.invite, row.token);
      assert.equal(trip.host, friend);
      assert.equal(trip.dog, 90004);
      assert.equal(trip.food, undefined);
      assert.equal(trip.toy, undefined);
      for (const code of tokens) assert.ok(!JSON.stringify(f.record()).includes(code));
    }
  }
});

test('定向同游跨轮仍核实会话、名单、行程、时长、时限和守卫，无需库存和报价', async t => {
  for (const change of ['quiet', 'session', 'withdrawn', 'blocked', 'trip', 'count', 'expired', 'offer',
    'price', 'guard', 'stock', 'owner', 'revise', 'rollback', 'late', 'duplicate']) {
    const f = await directed(t, false);
    let n = 0;
    const rows = f.ListReceivedInvites.invites;
    if (change === 'expired') rows[0].elapsed = 3560;
    f.onRead = method => {
      if (method === 'ListReceivedInvites' && ++n > 1) throw Error('later');
    };
    await f.tick();
    assert.equal(f.writes.length, 0);
    f.now += change === 'rollback' ? -1 : change === 'late' ? 91 : 30;
    if (change === 'session') { f.socket = {}; f.api = f.make(); }
    if (change === 'owner') { f.owner = 'other'; f.api = f.make(); }
    if (change === 'expired') rows[0].elapsed = 60;
    if (change === 'quiet') f.quiet = true;
    if (change === 'withdrawn') rows.length = 0;
    if (change === 'blocked') f.blocked.add(friend);
    if (change === 'trip') rows[0].trip = '19';
    if (change === 'count') rows[0].minutes = 480;
    if (change === 'offer') f.data.supplies[2].limit++;
    if (change === 'revise') await f.configure({ dailyGold: 80000 });
    if (change === 'duplicate') rows.push({ ...rows[0], token: randomUUID() });
    n = 0;
    let refreshes = 0;
    const before = f.onRead;
    f.onRead = method => {
      before(method);
      if (method !== 'GetTravelInfo' || ++refreshes !== 2) return;
      if (change === 'price') f.data.supplies[2].price++;
      if (change === 'stock') f.data.inventory = [{ id: 8010031, count: 1 }];
      if (change === 'guard') f.GetDogInfo = undefined;
    };
    await f.tick();
    assert.deepEqual(f.writes.map(w => w.method), ['price', 'stock', 'offer'].includes(change) ? ['PlaceItem'] : [], change);
    if (change === 'owner') assert.equal(fs.existsSync(f.file()), false);
    else assert.equal(f.record().spent, 0, change);
  }
});

test('同游临时凭据仅可在自动出发时刷新，手动确认必须匹配原邀请', async t => {
  const f = await directed(t, false);
  const input = await request(f, 90004);
  f.ListReceivedInvites.invites[0].token = randomUUID();
  await assert.rejects(f.api.action(input), /邀请|变化/);
  assert.equal(f.writes.length, 0);
});
