'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');
const { createPetTravel } = require('../src/services/pet-travel');
const { snapshot, guardId } = require('../src/services/pet-travel-model');
const { rpc, type } = require('../src/services/shop-travel-rpc');

function activityActions(t) {
  const observed = [];
  t.mock.method(require('../src/utils/utils'), 'log', (_tag, _message, meta) => {
    if (meta?.event === 'activity_confirmed') observed.push(meta.action);
  });
  return observed;
}

function setup(t) {
  const previous = process.env.FARM_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-travel-'));
  process.env.FARM_DATA_DIR = dir;
  t.after(() => {
    if (previous == null) delete process.env.FARM_DATA_DIR;
    else process.env.FARM_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const f = { calls: [], writes: [], now: Date.parse('2026-12-12T04:10:00Z') / 1000, valid: true,
    owner: 'a', guard: 90001, gold: 100000, data: {
      progress: { level: 3, exp: 1023 },
      trip: { owned: [{ dog: 90001 }, { dog: 90002 }, { dog: 90003 }], roster: [{ dog: 90003, state: 3 }] },
      inventory: [{ id: 8010011, count: 3 }, { id: 70110001, count: 2 }, { id: 90004, count: 8 }],
      supplies: [{ food: 8010011, price: 10000, unlocked: 1, goods: 30001 }],
      companions: [{ uid: '12345678', nickname: '伙伴', avatar: 'untrusted' }],
      letters: [],
    } };
  const handler = async (method, input) => {
    f.calls.push(method);
    if (f.unavailable && ['GetTravelInfo', 'GetDiaries'].includes(method))
      throw Object.assign(new Error('not released'), { isServerBusinessError: true, serverErrorCode: 1000026 });
    if (method === 'GetTravelInfo') {
      if (f.readError) throw new Error('delayed');
      f.beforeTravelRead?.();
      return { data: structuredClone(f.data) };
    }
    if (method === 'GetDogInfo') return f.guardInfo?.() || { current: f.guard, dogs: [{ id: 90001 }] };
    if (method === 'GetDiaries' && f.diaryError) throw f.diaryError;
    if (method === 'GetDiaries') return { entries: [{ title: '沿江散步', place: '成都', companion_uid: '12345678',
      companion: '同游', rewards: [{ id: 1103, count: '21' }] }] };
    if (['GetMap', 'GetCardBook', 'List'].includes(method)) {
      if (f.readProgress) return f.readProgress(method, input);
      return structuredClone(f[method] || {});
    }
    f.writes.push([method, input]);
    if (f.rejected) throw f.rejected;
    if (f.response) return f.response(method, input);
    if (method === 'WithdrawDog') {
      const dog = f.guard;
      f.guard = 0;
      return { dog };
    }
    if (method === 'DeployDog') {
      f.guard = input.dog;
      return { dog: f.guard };
    }
    if (method === 'PlaceItem') {
      f.data.trip.roster.push({ dog: input.dog, state: 2 });
      f.data.luggage = input;
      f.data.serial = 3;
      f.data.trip.start = f.now;
      f.data.trip.end = f.now + 14000;
      f.data.inventory.find(row => row.id === input.food.id).count -= input.food.count;
      if (f.timeout) throw new Error('timeout');
    }
    if (method === 'ClaimInitialItem') {
      f.data.inventory[0].count++;
      delete f.data.starter;
    }
    if (method === 'ClaimLetter') {
      // Leave the letter in this simulated, eventually consistent read.
      if (f.timeout) throw new Error('timeout');
      return { items: [{ id: 1005, count: '20' }] };
    }
    if (method === 'ClaimSettle') {
      f.data.serial = 0;
      f.data.settlement.marker = [101];
    }
    if (method === 'BuyGoods') {
      f.data.inventory[0].count += input.quantity;
      return { received: [{ id: 8010011, count: input.quantity }], paid: [{ id: 1001, count: 10000 * input.quantity }] };
    }
    return { data: structuredClone(f.data) };
  };
  f.make = () => createPetTravel({ ownership: () => ({ account: f.owner, valid: () => f.valid }),
    now: () => f.now * 1000, rpc: handler, gold: () => ({ known: true, amount: String(f.gold) }) });
  f.api = f.make();
  f.act = async input => f.api.action({ stamp: (await f.api.panel()).travel.stamp, ...input });
  f.configure = async input => {
    const { policy, revision } = await f.api.panel();
    return f.api.configure({ revision, policy: { ...policy, ...input } });
  };
  f.depart = { action: 'start', dogId: 90002, foodId: 8010011, count: 1, toyId: 0 };
  return f;
}

test('travel uses game field numbers, supports no toy and never decodes friend identifiers in diary results', async () => {
  const request = async (method, input, bytes, body) => rpc(method, input, async (service, name, encoded) => {
    assert.equal(service, 'gamepb.travelpb.TravelService');
    assert.equal(name, method);
    assert.equal(Buffer.from(encoded).toString('hex'), bytes);
    return { body: Buffer.from(body, 'hex') };
  });
  assert.deepEqual(await request('ClaimLetter', { letter: 1 }, '0801', '0a0508ed071014'), { items: [{ id: '1005', count: '20', mutant_types: [] }] });
  await request('BuyGoods', { goods: 30001, quantity: 1 }, '08b1ea011001', '');
  const luggage = type('Luggage');
  const encoded = luggage.encode(luggage.fromObject({ food: { id: 8010011, count: 1 }, dog: 90002 })).finish();
  const message = luggage.decode(encoded);
  assert.equal(Number(message.dog), 90002);
  assert.equal(Number(message.food.id), 8010011);
  assert.equal(Object.hasOwn(message, 'toy'), false);
  assert.equal(guardId({}), null);
  assert.equal(guardId({ dogs: [{ id: 90001 }] }), 0);
});

test('read-only panel, metadata, inventory separation, actor checks and diary privacy', async t => {
  const f = setup(t);
  assert.equal(await f.api.tick(() => true), null);
  assert.equal(f.calls.length, 0);
  const { travel, revision, policy } = await f.api.panel();
  assert.deepEqual(travel.dogs.map(d => d.state), ['guard', 'idle', 'rest']);
  assert.equal(travel.foods[0].count, 3);
  assert.equal(travel.toys[0].count, 2);
  assert.equal(travel.foods.some(row => row.id === 90004), false);
  assert.deepEqual(travel.companions, ['伙伴']);
  const diaries = await f.api.diaries();
  assert.equal(diaries.entries[0].rewards[0].name, '探险经验');
  assert.doesNotMatch(JSON.stringify({ travel, diaries }), /12345678|untrusted/);
  f.owner = 'b';
  await assert.rejects(f.api.configure({ revision, policy }), /变化/);
  await assert.rejects(f.api.action({ stamp: travel.stamp, ...f.depart }), /变化/);
  assert.deepEqual(f.writes, []);
});

test('freshly validated single departure blocks guard, fatigue, stale inventory, excessive quantity, missing toy and a repeated request', async t => {
  const f = setup(t);
  for (const change of [{ dogId: 90001 }, { dogId: 90003 }, { foodId: 90004 }, { toyId: 70110000 }, { count: 0 }, { count: 4 }, { count: 10 }])
    await assert.rejects(f.act({ ...f.depart, ...change }));
  assert.equal(f.writes.length, 0);
  const { stamp } = (await f.api.panel()).travel;
  f.data.inventory[0].count--;
  await assert.rejects(f.api.action({ stamp, ...f.depart }), /变化/);
  const request = { ...f.depart, toyId: 70110001, stamp: (await f.api.panel()).travel.stamp };
  const after = await f.api.action(request);
  assert.equal(after.travel.stage, 'traveling');
  assert.equal(after.travel.end - f.now, 14000);
  assert.equal(after.travel.canStart, false);
  assert.deepEqual(f.writes, [['PlaceItem', { dog: 90002, food: { id: 8010011, count: 1 }, toy: { id: 70110001, count: 1 } }]]);
  await assert.rejects(f.api.action(request), /变化/);
  assert.equal(f.writes.length, 1);
});

test('auto claim prioritizes real letters, then a single settlement, then rotates available dogs using existing food only', async t => {
  const f = setup(t);
  f.data.serial = 7;
  f.data.trip.start = f.now - 4200;
  f.data.trip.end = f.now - 10;
  f.data.letters = [{ uid: 1, id: 5, created: f.now - 100, dog: 90001 }];
  f.data.settlement = { stops: [{ city: 4010101, end: f.now - 10 }] };
  await f.configure({ autoClaim: true, autoDepart: true });
  const letter = await f.api.tick(() => true);
  assert.equal(letter.travel.recent.rewards[0].count, '20');
  assert.equal(letter.travel.canSettle, true);
  const settled = await f.make().tick(() => true);
  assert.equal(settled.travel.canSettle, false);
  delete f.data.settlement.marker;
  assert.equal((await f.api.panel()).travel.canSettle, false, 'a stale city list without a live serial is not a claim');
  f.timeout = true;
  await f.make().tick(() => true);
  await f.make().tick(() => true);
  assert.deepEqual(f.writes.map(row => row[0]), ['ClaimLetter', 'ClaimSettle', 'PlaceItem']);
  assert.deepEqual(f.writes[0][1], { letter: '1' });
  assert.equal(f.writes[2][1].dog, 90002);
  assert.equal(Object.hasOwn(f.writes[2][1], 'toy'), false);
  assert.equal((await f.api.panel()).travel.reviews.length, 0);
});

test('failed read after a lost launch reply survives restart and is reconciled without consuming twice', async t => {
  const f = setup(t);
  await f.configure({ autoDepart: true });
  f.response = () => { f.readError = true; throw new Error('timeout'); };
  await f.api.tick(() => true);
  f.readError = false;
  f.data.trip.roster.push({ dog: 90002, state: 2 });
  f.data.trip.start = f.now;
  f.data.trip.end = f.now + 14400;
  f.now += 60;
  assert.equal((await f.make().tick(() => true)).travel.reviews.length, 0);
  assert.equal(f.writes.length, 1);
});

test('an unsubstantiated launch is retired on repeated independent reads and auto departure pauses without blocking letters', async t => {
  const f = setup(t);
  await f.configure({ autoDepart: true, autoClaim: true });
  f.response = () => ({ data: {} });
  const attempt = await f.api.tick(() => true);
  assert.equal(attempt.travel.reviews.length, 1);
  f.now += 60;
  f.response = null;
  f.data.letters = [{ uid: 1, id: 44, created: f.now }];
  await f.make().tick(() => true);
  f.now += 65;
  const updated = await f.make().tick(() => true);
  assert.equal(updated.policy.autoDepart, false);
  assert.equal(updated.travel.reviews.length, 0);
  assert.deepEqual(f.writes.map(v => v[0]), ['PlaceItem', 'ClaimLetter']);
});

test('initial pack and explicit gold purchases use the travel inventory, actual price, balance and receipt', async t => {
  const f = setup(t);
  const observed = activityActions(t);
  assert.equal((await f.api.panel()).travel.canInitial, false);
  f.data.starter = { pending: true };
  const first = await f.act({ action: 'initial' });
  assert.equal(first.travel.canInitial, false);
  assert.equal(first.travel.foods[0].count, 4);
  await assert.rejects(f.act({ action: 'initial' }));
  const buy = { action: 'buy', foodId: 8010011, count: 2, cost: 20000 };
  f.gold = 0;
  await assert.rejects(f.act(buy), /金币/);
  f.gold = 20000;
  await assert.rejects(f.act({ ...buy, foodId: 8010014 }), /价格/);
  await assert.rejects(f.act({ ...buy, cost: 10000 }), /价格/);
  const result = await f.act(buy);
  assert.equal(result.travel.foods[0].count, 6);
  assert.match(result.message, /20000 金币/);
  assert.deepEqual(f.writes.at(-1), ['BuyGoods', { goods: 30001, quantity: 2 }]);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(observed, ['travel_initial', 'travel_buy']);
});

test('travel stage uses current trip, not the serial, and settlement markers cannot revive old claims', t => {
  const f = setup(t);
  const data = f.data;
  data.serial = 4;
  data.trip.start = f.now - 100;
  data.trip.end = f.now + 500;
  data.settlement = { stops: [{ city: 4010101 }] };
  assert.equal(snapshot(data, f.now, 0).stage, 'traveling');
  assert.equal(snapshot(data, f.now + 501, 0).stage, 'settle');
  data.settlement.marker = Buffer.from([101]);
  assert.equal(snapshot(data, f.now + 501, 0).stage, 'home');
  assert.equal(snapshot(data, f.now + 501, null).dogs[1].state, 'unknown');
});

async function smart(f, dailyGold = 60000) {
  const { policy, revision } = await f.api.panel();
  return f.api.configure({ policy: { ...policy, smart: true, dailyGold }, revision, acceptGold: true });
}

function season(f) {
  return { groups: [{ info: { id: 2026122500 }, children: [{ info: { group: 2026122500, id: 2026122501, status: 1,
    starts: f.now - 60, ends: f.now + 86400 }, pass: { kind: 2, level: 7, tiers: [
      { id: 1, state: 3, claimed: true }, { id: 2, state: 2, free: [{ id: 1002, count: 100 }] },
      { id: 3, state: 1, free: [{ id: 1002, count: 100 }] }, { id: 4, state: 2 },
    ] } }] }] };
}

test('one switch refills only an empty pack, travels, reads each letter once, settles, then waits at the daily cap', async t => {
  const f = setup(t);
  f.data.inventory = [{ id: 8010011, count: 0 }];
  await assert.rejects(f.configure({ smart: true }), /上限/);
  const observed = activityActions(t);
  await smart(f, 10000);
  const tick = async () => f.make().tick(() => true);
  assert.equal((await tick()).spent, 10000);
  assert.equal((await tick()).travel.stage, 'traveling');
  f.data.letters.push({ uid: '9007199254740994', id: 5, created: f.now + 1, dog: 90002 });
  f.now += 50;
  await tick();
  f.data.letters.push({ uid: '9007199254740995', id: 5, created: f.now + 1, dog: 90002 });
  await tick();
  assert.equal((await tick()).travel.canClaim, false);
  f.now += 15000;
  f.data.trip.roster = [];
  f.data.settlement = { stops: [{ city: 4010101 }] };
  await tick();
  assert.match((await tick()).travel.plan.reason, /额度/);
  assert.deepEqual(f.writes.map(row => row[0]), ['BuyGoods', 'PlaceItem', 'ClaimLetter', 'ClaimLetter', 'ClaimSettle']);
  // A settlement state change alone is not a receipt of items.
  assert.deepEqual(observed, ['travel_buy', 'travel_start', 'travel_letter', 'travel_letter']);
  assert.deepEqual(f.writes.slice(2, 4).map(row => row[1].letter), ['9007199254740994', '9007199254740995']);
  f.now = Date.parse('2026-12-12T16:00:02Z') / 1000;
  assert.equal((await tick()).spent, 10000);
  assert.deepEqual(f.writes.at(-1), ['BuyGoods', { goods: 30001, quantity: 1 }]);
});

test('city and album gaps choose the route, pet skill and available toy without consuming guard supplies', async t => {
  const f = setup(t);
  f.GetMap = { cities: [{ city: 4010101, visits: 9 }, { city: 4010102, visits: 1 }, { city: 4010601, visits: 1 }] };
  f.GetCardBook = { albums: [{ book: 1, claimed: [1] }], cards: [140101011, 140101012, 1700001, 1700002, 1700003].map(id => ({ id, count: 1 })) };
  f.data.inventory.push({ id: 8010024, count: 2 }, { id: 70110000, count: 1 });
  f.data.trip.owned.push({ dog: 90021 }, { dog: 90031 });
  await smart(f);
  const { travel } = await f.api.panel();
  assert.equal(travel.progress.cards, 5);
  assert.match(travel.plan.reason, /宜宾/);
  assert.equal(travel.plan.dogId, 90021);
  assert.equal(travel.plan.toyId, 70110001);
  assert.equal(f.calls.filter(k => k === 'GetMap').length, 1);
  await f.api.tick(() => true);
  assert.deepEqual(f.writes, [['PlaceItem', { food: { id: 8010024, count: 1 }, dog: 90021, toy: { id: 70110001, count: 1 } }]]);
});

test('the panda route uses embroidery and a suitable pet, and excludes resting and guarding pets', async t => {
  const f = setup(t);
  f.GetMap = { cities: [] };
  f.data.inventory.push({ id: 70110000, count: 1 });
  f.data.trip.owned.push({ dog: 90031 }, { dog: 90021, until: f.now + 600 });
  await smart(f);
  assert.equal((await f.api.panel()).travel.plan.city, '熊猫基地');
  await f.api.tick(() => true);
  assert.equal(f.writes[0][1].dog, 90031);
  assert.equal(f.writes[0][1].toy.id, 70110000);
});

test('preparation counts as a successful launch, a pending trip with no red dots still settles', async t => {
  const f = setup(t);
  const observed = activityActions(t);
  await smart(f, 0);
  f.response = () => {
    f.data.trip.roster = [{ dog: 90002, state: 1 }];
    f.data.trip.returning = f.now + 60;
    return {};
  };
  const started = await f.api.tick(() => true);
  assert.equal(started.travel.stage, 'preparing');
  assert.equal(started.travel.preparedAt, f.now + 60);
  assert.deepEqual(started.travel.reviews, []);
  f.now += 16000;
  f.data.trip.roster = [{ dog: 90002, state: 3 }];
  f.data.pending = { cities: [4010201], rewards: [{ items: [{ item: { id: 1103, count: 5 } }] }] };
  f.response = () => {
    const claimed = f.data.pending;
    delete f.data.pending;
    return { claimed };
  };
  const settled = await f.make().tick(() => true);
  assert.deepEqual(f.writes.map(row => row[0]), ['PlaceItem', 'ClaimSettle']);
  assert.equal(settled.travel.recent.rewards[0].name, '探险经验');
  assert.deepEqual(observed, ['travel_start', 'travel_settle']);
});

test('a free pass tier resolves its point voucher to the packaged local PNG', async t => {
  const f = setup(t);
  f.List = season(f);
  const { travel } = await f.api.panel();
  const tier = travel.progress.pass.tiers.find(row => row.status === 'ready');
  const [reward] = tier.rewards;
  assert.equal(reward.id, 1002);
  assert.equal(reward.name, '点券');
  assert.ok(reward.image.startsWith('/game-config/'));
  const file = '1002_点券_star.png';
  assert.equal(decodeURIComponent(reward.image), `/game-config/seed_images_named/${file}`);
  const png = fs.readFileSync(path.join(__dirname, '../src/gameConfig/seed_images_named', file));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(f.writes.length, 0);
});

test('free season and album claims are independently re-read and never unlock paid rewards or replay stale tiers', async t => {
  const f = setup(t);
  f.List = season(f);
  f.GetCardBook = { albums: [{ book: 1, claimed: [] }], cards: [140101011, 140101012, 1700001, 1700002, 1700003, 1700003].map(id => ({ id, count: 3 })) };
  await smart(f, 0);
  f.response = method => method === 'Operate' ? { id: '2026122501', command: '76', rewards: { ids: [2], items: [{ id: 1002, count: 100 }] } }
    : { album: { book: 1, claimed: [1] }, items: [{ id: 1002, count: 200 }] };
  const album = await f.api.tick(() => true);
  assert.equal(album.travel.recent.rewards[0].count, '200');
  const pass = await f.make().tick(() => true);
  assert.equal(pass.travel.recent.rewards[0].count, '100');
  assert.deepEqual(f.writes, [
    ['ClaimBookProgressReward', { reward: 1, book: 1 }],
    ['Operate', { id: 2026122501, command: 76 }],
  ]);
  assert.equal((await f.api.panel()).travel.plan.action, 'start');
  await assert.rejects(rpc('Operate', { id: 2026122501, command: 75 }, () => assert.fail('unlock reached wire')), /不支持/);
  await assert.rejects(rpc('Operate', { id: 2026122501, command: 100 }, () => assert.fail('purchase reached wire')), /不支持/);
});

test('a stale season cache cannot authorize a reward, missing map data and no toys do not block departure', async t => {
  const f = setup(t);
  f.List = season(f);
  f.data.inventory.splice(1);
  await smart(f, 0);
  f.List.groups[0].children[0].pass.tiers[1].claimed = true;
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 0);
  f.now += 1801;
  f.readProgress = () => { throw new Error('temporarily offline'); };
  await f.api.tick(() => true);
  assert.deepEqual(f.writes, [['PlaceItem', { dog: 90002, food: { id: 8010011, count: 1 } }]]);
});

test('late or absent food receipt is budgeted once and never spent twice across refreshes and restart', async t => {
  const f = setup(t);
  f.data.inventory = [];
  await smart(f);
  f.response = () => { throw new Error('timeout'); };
  for (const dt of [0, 30, 120, 1800, 3600]) {
    f.now += dt;
    const result = await f.make().tick(() => true);
    assert.equal(result.spent, 10000);
  }
  assert.equal(f.writes.length, 1);
  const stopped = await f.api.panel();
  assert.equal(stopped.travel.canBuy, false);
  assert.deepEqual(stopped.travel.reviews, []);
  f.data.inventory = [{ id: 8010011, count: 1 }];
  f.response = null;
  await f.make().tick(() => true);
  assert.equal(f.writes[1][0], 'PlaceItem');
});

test('smart refill checks inventory limits, level, discount window, price, guard and balance before spending', async t => {
  const f = setup(t);
  f.data.inventory = [];
  await smart(f);
  const offer = f.data.supplies[0];
  for (const change of [{ amount: 2 }, { unlocked: 0 }, { price: 10001 }, { limit: 1, bought: 1 }, { goods: 30002 },
    { ends: f.now + 20 }, { discountEnds: f.now + 20, discount: 5000 }]) {
    f.data.supplies = [{ ...offer, ...change }];
    await f.make().tick(() => true);
  }
  f.data.supplies = [offer];
  f.gold = 9999;
  await f.make().tick(() => true);
  f.gold = 50000;
  f.guard = 90002;
  f.data.trip.owned.shift();
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 0);
});

test('a stale free reward followed by a failed verification defers just that source, never the next departure', async t => {
  const f = setup(t);
  f.List = season(f);
  await smart(f, 0);
  f.readProgress = () => { throw new Error('offline'); };
  const delayed = await f.api.tick(() => true);
  assert.equal(delayed.changed, true);
  assert.equal(delayed.travel.plan.action, 'start');
  f.now += 30;
  await f.make().tick(() => true);
  assert.deepEqual(f.writes.map(row => row[0]), ['PlaceItem']);
  assert.equal(f.calls.filter(method => method === 'List').length, 2);
  f.readProgress = null;
  f.now += 1800;
  await f.make().tick(() => true);
  assert.equal(f.writes[1][0], 'Operate');
});

test('missing or malformed luggage and duplicated live offers cannot trigger a gold refill', async t => {
  const f = setup(t);
  await smart(f);
  for (const inventory of [undefined, [{ id: 8010011, count: -1 }], [{ id: 8010011 }], [{ id: 8010011, count: '100000000000000000' }]]) {
    f.data.inventory = inventory;
    const value = await f.api.tick(() => true);
    assert.ok(value.notice);
  }
  f.data.inventory = [];
  f.data.supplies.push({ ...f.data.supplies[0], price: 9000 });
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 0);
});

test('a separate same-food product cannot shadow the audited gold offer or change its manual order', async t => {
  const f = setup(t);
  f.data.supplies.unshift({ ...f.data.supplies[0], goods: '30002', unlocked: false, price: '1' });
  f.data.supplies[1] = { food: '8010011', goods: '30001', unlocked: true, amount: '1', price: '10000',
    discountStarts: '-62135596800', discountEnds: '-62135596800', discount: '0' };
  const readFood = async () => (await f.api.panel()).travel.foods.find(row => row.id === 8010011);
  assert.deepEqual((await readFood()).order, { goods: 30001, price: 10000, remaining: 99 });
  assert.equal((await readFood()).goldSupply, true);
  const { travel } = await f.api.panel();
  f.data.supplies[1].price = '9000';
  const buy = { action: 'buy', foodId: 8010011, count: 1, cost: 10000 };
  await assert.rejects(f.api.action({ ...buy, stamp: travel.stamp }), /变化/);
  assert.deepEqual(f.writes, []);
  f.response = () => {
    f.data.inventory[0].count++;
    return { received: [{ id: 8010011, count: 1 }], paid: [{ id: 1001, count: 9000 }] };
  };
  await f.act({ ...buy, cost: 9000 });
  assert.deepEqual(f.writes, [['BuyGoods', { goods: 30001, quantity: 1 }]]);
  f.data.supplies[1].food = 8010021;
  assert.equal((await readFood()).order, null);
});

test('invalid discount metadata cannot silently turn into a usable original-price quote', t => {
  const f = setup(t);
  const original = f.data.supplies[0];
  const quote = fields => {
    f.data.supplies = [{ ...original, ...fields }];
    return snapshot(f.data, f.now, f.guard).foods[0].order;
  };
  for (const fields of [
    { discountStarts: '-62135596800' },
    { discountStarts: '-62135596800', discountEnds: '-62135596800000' },
    { discountStarts: '-1', discountEnds: f.now + 600, discount: 50 },
    { discountStarts: 'bad', discountEnds: f.now + 600, discount: 50 },
    { discountStarts: f.now, discountEnds: (f.now + 600) * 1000, discount: 50 },
    { discountStarts: f.now + 600, discountEnds: f.now + 300, discount: 50 },
    { discountStarts: f.now + 20, discountEnds: f.now + 600, discount: 50 },
    { discountEnds: f.now - 1, discount: 50 },
    { discountEnds: f.now + 600, discount: 'not-a-price' },
    { ends: 'bad' }, { ends: null }, { bought: false }, { limit: '' }, { amount: true }, { price: ' 5000' },
  ]) assert.equal(quote(fields), null, JSON.stringify(fields));
  assert.equal(quote({ discountStarts: -62135596800000, discountEnds: '-62135596800000' }).price, 10000);
  assert.equal(quote({ discountEnds: f.now + 300, discount: '5000' }).price, 5000);
  assert.equal(quote({ discountStarts: (f.now + 300) * 1000, discountEnds: (f.now + 600) * 1000, discount: 50 }).price, 10000);
  assert.equal(quote({ discountStarts: (f.now - 300) * 1000, discountEnds: (f.now + 600) * 1000, discount: 50 }).price, 50);
});

test('smart tick selects ordered high-tier stock, skipping locked, depleted and expired preferences', async t => {
  const f = setup(t);
  activityActions(t);
  f.data.inventory.push({ id: 8010034, count: 2 }, { id: 8010024, count: 1, expire_time: f.now - 1 },
    { id: 8010014, count: 2, is_locked: true });
  f.data.supplies.push({ food: 8010024, goods: 30006, unlocked: true }, { food: 8010044, goods: 30014, unlocked: false });
  f.data.inventory.push({ id: 8010044, count: 2 });
  f.GetMap = { cities: [{ city: 4010302, visits: 99 }] };
  f.GetCardBook = { cards: [{ id: 140103011 }, { id: 140103012 }, { id: 1700010 }, { id: 1700011 }, { id: 1700012 }] };
  const priority = [8010014, 8010024, 8010044, 8010054, 8010034, 8010011];
  await f.configure({ smart: true, dailyGold: 0, foodPriority: priority, buyFoodIds: [] });
  assert.equal((await f.make().tick(() => true)).travel.stage, 'traveling');
  assert.equal(f.writes[0][0], 'PlaceItem');
  assert.equal(f.writes[0][1].food.id, 8010034);
});

test('smart tick uses only allowed gold offers after all usable stock runs out', async t => {
  const f = setup(t);
  activityActions(t);
  f.data.inventory = [];
  f.data.supplies.push({ food: 8010021, goods: 30005, price: 10000, unlocked: true });
  const { policy, revision } = await f.api.panel();
  await f.api.configure({ policy: { ...policy, smart: true, buyFoodIds: [] }, revision, acceptGold: true });
  const tick = () => f.make().tick(() => true);
  await tick();
  assert.deepEqual(f.writes, []);
  await assert.rejects(f.configure({ buyFoodIds: [8010021] }), /补购/);
  const restricted = await f.api.panel();
  await f.api.configure({ revision: restricted.revision, policy: { ...restricted.policy, buyFoodIds: [8010021] }, acceptGold: true });
  f.gold = 9999;
  await tick();
  f.gold = 10000;
  f.data.supplies[1].ends = f.now + 20;
  await tick();
  assert.deepEqual(f.writes, []);
  delete f.data.supplies[1].ends;
  let reads = 0;
  f.beforeTravelRead = () => {
    if (++reads === 2) f.data.supplies[1].ends = f.now + 20;
  };
  const changed = await tick();
  assert.equal(changed.changed, true);
  assert.deepEqual(f.writes, []);
  delete f.beforeTravelRead;
  delete f.data.supplies[1].ends;
  f.response = () => { throw new Error('receipt unavailable'); };
  assert.equal((await tick()).spent, 10000);
  await tick();
  assert.deepEqual(f.writes, [['BuyGoods', { goods: 30005, quantity: 1 }]]);
});

test('unavailable priorities fall back to map selection and never override non-smart departure', async t => {
  const f = setup(t);
  f.data.inventory.push({ id: 8010034, count: 1 });
  f.GetMap = { cities: [{ city: 4010101, visits: 99 }] };
  await f.configure({ smart: true, dailyGold: 0, foodPriority: [8010054], buyFoodIds: [] });
  assert.equal((await f.api.panel()).travel.plan.foodId, 8010034);
  await f.configure({ smart: false, autoDepart: true, foodPriority: [8010034], foodId: 8010011 });
  await f.api.tick(() => true);
  assert.equal(f.writes[0][0], 'PlaceItem');
  assert.equal(f.writes[0][1].food.id, 8010011);
});

test('food settings validate IDs, keep omitted legacy fields and isolate revisions by account', async t => {
  const f = setup(t);
  const first = await f.api.panel();
  for (const change of [
    { foodPriority: [42] }, { foodPriority: [8010011, 8010011] }, { foodPriority: ['8010011'] }, { foodPriority: null },
    { buyFoodIds: [8010014] }, { buyFoodIds: [8010011, 8010011] }, { buyFoodIds: [8010011.5] }, { buyFoodIds: null },
  ]) await assert.rejects(f.configure(change), /检查/);
  await assert.rejects(f.configure({ dailyGold: 61000 }), /上限/);
  const stored = await f.configure({ foodPriority: [8010014, 8010011], buyFoodIds: [] });
  await assert.rejects(f.api.configure({ ...first }), /变化/);
  const { foodPriority, buyFoodIds, ...legacy } = stored.policy;
  const saved = await f.make().configure({ revision: stored.revision, policy: legacy });
  assert.deepEqual(saved.policy.foodPriority, foodPriority);
  assert.deepEqual(saved.policy.buyFoodIds, buyFoodIds);
  assert.equal(await f.make().tick(() => true), null);
  f.owner = 'b';
  const second = await f.make().panel();
  assert.equal(second.policy.buyFoodIds, undefined);
  assert.equal(second.policy.foodPriority, undefined);
  await assert.rejects(f.api.configure({ ...saved }), /变化/);
  f.owner = 'a';
  assert.deepEqual((await f.make().panel()).policy.buyFoodIds, []);
});

test('an unknown refill waits for stock while launch and settlement retain their review cycle', async t => {
  for (const [method, delay] of [['BuyGoods', 86400], ['PlaceItem', 21600], ['ClaimSettle', 1800]]) {
    const f = setup(t);
    const start = f.now;
    if (method === 'BuyGoods') f.data.inventory = [{ id: 8010011, count: 0 }];
    if (method === 'ClaimSettle') f.data.pending = { cities: [4010101] };
    await smart(f);
    f.response = () => { throw new Error('timeout'); };
    for (const offset of [0, 60, 125, delay - 1, delay, delay + 59, delay + 60]) {
      f.now = start + offset;
      await f.make().tick(() => true);
      assert.deepEqual(f.writes.map(row => row[0]), [method], method);
    }
    f.now += 5;
    await f.make().tick(() => true);
    if (method === 'BuyGoods') {
      assert.deepEqual(f.writes.map(row => row[0]), [method]);
      f.now += 2 * delay;
      const waiting = await f.make().tick(() => true);
      assert.equal(waiting.travel.canBuy, false);
      assert.deepEqual(f.writes.map(row => row[0]), [method]);
      f.data.inventory[0].count = 1;
      f.response = null;
      await f.make().tick(() => true);
      assert.deepEqual(f.writes.map(row => row[0]), [method, 'PlaceItem']);
      continue;
    }
    assert.deepEqual(f.writes.map(row => row[0]), [method, method], method);
  }
});

test('accounts awaiting rollout can save a policy and start automatically after the first successful check', async t => {
  const f = setup(t);
  f.unavailable = true;
  assert.equal((await f.api.panel()).unavailable, true);
  const diary = await f.api.diaries();
  assert.equal(diary.unavailable, true);
  assert.deepEqual(diary.entries, []);
  await smart(f, 0);
  const waiting = await f.make().tick(() => true);
  assert.equal(waiting.policy.smart, true);
  assert.match(waiting.notice, /30 分钟/);
  assert.equal((await f.api.action({ ...f.depart, stamp: 'stale' })).failed, true);
  assert.deepEqual(f.writes, []);
  f.unavailable = false;
  f.readError = true;
  const issue = await f.api.tick(() => true);
  assert.equal(issue.unavailable, undefined);
  assert.match(issue.notice, /暂时无法读取/);
  f.readError = false;
  f.now += 1800;
  assert.equal((await f.make().tick(() => true)).travel.stage, 'traveling');
  assert.deepEqual(f.writes.map(row => row[0]), ['PlaceItem']);
});

test('new travel accounts see a free starter pack before maps, purchases, departures and diaries', async t => {
  const f = setup(t);
  f.data.starter = { pending: true, items: [{ id: 8010011, count: 3 }, { id: 70110003, count: 3 }] };
  f.data.inventory = [{ id: 8010011, count: 0 }];
  f.diaryError = Object.assign(new Error('initial pack required'), { isServerBusinessError: true, serverErrorCode: 1049016 });
  const diary = await f.api.diaries();
  assert.equal(diary.needsInitial, true);
  assert.deepEqual(diary.entries, []);
  assert.match(diary.notice, /初始行囊/);
  f.diaryError = new Error('unrelated 1049016');
  await assert.rejects(f.api.diaries(), /unrelated/);
  const { travel } = await f.api.panel();
  assert.deepEqual(travel.starterItems.map(row => row.count), ['3', '3']);
  assert.equal(travel.canStart, false);
  assert.equal(travel.canBuy, false);
  assert.equal(travel.plan.action, 'initial');
  await assert.rejects(f.act(f.depart));
  await assert.rejects(f.act({ action: 'buy', foodId: 8010011, count: 1, cost: 10000 }));
  await smart(f);
  assert.equal(f.calls.includes('GetMap'), false);
  assert.equal(f.calls.includes('GetCardBook'), false);
  assert.deepEqual(f.writes, []);
  const pack = await f.make().tick(() => true);
  assert.equal(pack.travel.starter, false);
  assert.equal(pack.travel.canStart, true);
  f.diaryError = null;
  assert.equal((await f.api.diaries()).entries.length, 1);
  f.now += 5;
  await f.make().tick(() => true);
  assert.ok(f.calls.indexOf('GetMap') > f.calls.indexOf('ClaimInitialItem'));
  assert.ok(f.calls.indexOf('GetCardBook') > f.calls.indexOf('ClaimInitialItem'));
  assert.deepEqual(f.writes.map(row => row[0]), ['ClaimInitialItem', 'PlaceItem']);
});

test('a missing free starter receipt never causes a paid fallback and can recover after two independent checks', async t => {
  const f = setup(t);
  f.data.inventory = [{ id: 8010011, count: 0 }];
  f.data.starter = { pending: true };
  f.response = () => { throw new Error('no reply'); };
  await smart(f);
  await f.api.tick(() => true);
  for (const delta of [30, 90, 1680, 60]) {
    f.now += delta;
    const result = await f.make().tick(() => true);
    assert.equal(result.travel.canBuy, false);
    assert.equal(result.travel.canStart, false);
    assert.deepEqual(f.writes.map(row => row[0]), ['ClaimInitialItem']);
  }
  f.now += 5;
  f.response = null;
  const current = await f.make().tick(() => true);
  assert.equal(current.travel.canInitial, false);
  assert.deepEqual(f.writes.map(row => row[0]), ['ClaimInitialItem', 'ClaimInitialItem']);
  assert.equal(current.spent, 0);
});

function rotation(t) {
  const f = setup(t);
  f.seconds = 1800;
  f.guardInfo = () => ({ current: f.guard, capacity: 7200, protection: f.seconds,
    dogs: f.data.trip.owned.map(row => ({ id: row.dog, owned: row.dog === f.unowned ? 0 : 1 })) });
  return f;
}
test('换岗后先核对保护与新守卫，再让原守卫出发，一轮只换一次', async t => {
  const f = rotation(t);
  await f.configure({ autoDepart: true, rotateGuard: true, dogPriority: [90001] });
  const first = await f.api.tick(() => true);
  assert.equal(first.travel.guard.current, 90002);
  assert.deepEqual(f.writes, [['DeployDog', { dog: 90002 }]]);
  f.api = f.make();
  await f.api.tick(() => true);
  assert.deepEqual(f.writes.map(([k, v]) => [k, v.dog]), [['DeployDog', 90002], ['PlaceItem', 90001]]);
  assert.equal(f.guard, 90002);
});
test('出游、未拥有、原守卫和状态不全的宠物均不能手动换岗', async t => {
  const f = rotation(t);
  f.data.trip.roster[0].state = 2;
  for (const dogId of [90001, 90003]) await assert.rejects(f.act({ action: 'guard', dogId }));
  f.unowned = 90002;
  await assert.rejects(f.act({ action: 'guard', dogId: 90002 }));
  f.guardInfo = undefined;
  await assert.rejects(f.act({ action: 'guard', dogId: 90002 }));
  assert.deepEqual(f.writes, []);
});
test('换岗回执丢失跨重启只读对账，不会重复操作或在未确认时出发', async t => {
  const f = rotation(t);
  await f.configure({ rotateGuard: true, autoDepart: true, dogPriority: [90001] });
  f.response = () => { throw new Error('lost'); };
  const result = await f.api.tick(() => true);
  assert.equal(result.travel.canStart, false);
  f.api = f.make();
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 1);
  f.guard = 90002;
  f.response = null;
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 1);
  await f.api.tick(() => true);
  assert.equal(f.writes.at(-1)[0], 'PlaceItem');
});
test('保护异常缩短时取消轮换，实际守卫以回读为准，不撤岗', async t => {
  const f = rotation(t);
  await f.configure({ rotateGuard: true });
  f.response = () => { f.guard = 90002; f.seconds = 0; return { dog: 90002 }; };
  const result = await f.act({ action: 'guard', dogId: 90002 });
  assert.equal(result.policy.rotateGuard, false);
  assert.match(result.message, /保护时长/);
  assert.equal(result.travel.guard.current, 90002);
  assert.equal(f.writes.length, 1);
});
test('保护回执按正确协议编解码，部署仅发送目标宠物编号', async () => {
  const { rpc, type } = require('../src/services/shop-travel-rpc');
  const response = await rpc('DeployDog', { dog: 90002 }, async (service, method, bytes) => {
    assert.equal(service, 'gamepb.dogpb.DogService');
    assert.equal(method, 'DeployDog');
    assert.deepEqual([...bytes], [8, 146, 191, 5]);
    return { body: type('GuardAssignment').encode({ dog: 90002 }).finish() };
  });
  assert.equal(response.dog, '90002');
});

test('宠物名单重排不影响确认，金币订单只接受本账号未变的库存和报价', async t => {
  const f = setup(t);
  const old = (await f.api.panel()).travel;
  f.data.trip.owned.reverse();
  const current = (await f.api.panel()).travel;
  assert.equal(old.stamp, current.stamp);
  const buy = { action: 'buy', foodId: 8010011, count: 1, cost: 10000, stamp: current.supplyStamp };
  f.guard = 90002;
  assert.notEqual((await f.api.panel()).travel.stamp, current.stamp);
  assert.equal((await f.api.action(buy)).travel.foods[0].count, 4);
  await assert.rejects(f.api.action(buy), /变化/);
  const next = { ...buy, stamp: (await f.api.panel()).travel.supplyStamp };
  f.data.supplies[0].price = 8000;
  await assert.rejects(f.api.action(next), /变化/);
  assert.equal(f.writes.length, 1);
});

test('solo arrival without cities settles once with a packed event, including on restart', async t => {
  const f = setup(t);
  const codec = type('TravelReply');
  const bytes = codec.encode(codec.fromObject({ data: { ...f.data, trip: { ...f.data.trip, roster: [] },
    serial: '9007199254740993', settlement: { diaries: [3] } } })).finish();
  const { data } = await rpc('GetTravelInfo', {}, async () => ({ body: bytes }));
  assert.deepEqual(data.settlement.diaries, [3]);
  f.data = data;
  await f.configure({ autoClaim: true });
  const initial = (await f.api.panel()).travel;
  assert.equal(initial.canSettle, true);
  assert.equal(initial.canStart, false);
  assert.equal(initial.stops.length, 0);
  assert.doesNotMatch(JSON.stringify(initial), /9007199254740993|"diaries"/);
  f.response = () => ({ claimed: { rewards: [{ items: [{ item: { id: 1103, count: 4 } }] }] } });
  assert.equal((await f.api.tick(() => true)).travel.recent.rewards[0].count, '4');
  f.now += 120;
  await f.make().tick(() => true);
  assert.deepEqual(f.writes.map(([method]) => method), ['ClaimSettle']);
});

test('travel events cannot override a completed trip, an active dog or an incomplete departure clock', t => {
  const { data, now } = setup(t);
  data.trip.roster = [];
  for (const source of [{ pending: { events: [3] } }, { settlement: { diaries: [3] } }]) {
    const sample = { ...data, ...source, serial: '8' };
    const read = (fields = {}, trip = {}) => snapshot({ ...sample, ...fields, trip: { ...sample.trip, ...trip } }, now, 0);
    assert.equal(read().stage, 'settle');
    for (const serial of [undefined, null, 0, '0', '-1', '8x'])
      assert.notEqual(read({ serial }).stage, 'settle');
    assert.equal(read({ settlement: { ...source.settlement, marker: [101] } }).stage, 'home');
    for (const end of [0, now - 10, now + 1])
      assert.equal(read({}, { roster: [{ dog: 90002, state: 2 }], end }).stage, 'traveling');
    for (const end of [now - 1, now - 2])
      assert.equal(read({}, { start: now - 1, end }).stage, 'traveling');
    assert.equal(read({}, { roster: [{ dog: 90002, state: 1 }] }).stage, 'preparing');
    assert.equal(read({}, { start: now - 20, end: now - 2 }).stage, 'settle');
  }
  for (const diaries of [[], [1], [3, 4], [12, 34]])
    assert.notEqual(snapshot({ ...data, serial: 4, settlement: { diaries } }, now, 0).stage, 'settle');
});

test('a current pending reward bundle wins over old atlas flags and missing clocks, with no duplicate settlement after restart', async t => {
  const f = setup(t);
  const data = f.data;
  data.settlement = { marker: [101], diaries: [3], stops: [{ city: 4010102 }] };
  data.pending = { cities: [4010101], rewards: [{ items: [1103, 70110000, 8010011, 1005].map(id => ({ item: { id, count: 1 } })) }] };
  for (const serial of [0, undefined, 5]) {
    const s = snapshot({ ...data, serial }, f.now, 0);
    assert.equal(s.stage, 'settle');
    assert.equal(s.stops.length, 1);
    assert.equal(s.stops[0].id, 4010101);
    assert.equal(s.pendingRewards.length, 4);
    assert.equal(s.hasSettlement, true);
  }
  assert.equal(snapshot({ ...data, pending: { rewards: [{ items: [] }] } }, f.now, 0).hasSettlement, false);
  assert.equal(snapshot({ ...data, pending: { cities: [4010101], rewards: [{ items: [{ item: { id: 1, count: 0 } }] }] } }, f.now, 0).stage, 'home');
  assert.equal(snapshot({ ...data, trip: { ...data.trip, roster: [{ dog: 90003, state: 2 }] } }, f.now, 0).stage, 'traveling');
  await f.configure({ autoClaim: true, autoDepart: true });
  f.response = () => ({ claimed: data.pending });
  const result = await f.api.tick(() => true);
  assert.equal(result.travel.recent.rewards.length, 4);
  assert.equal(result.travel.canStart, false);
  f.now += 90;
  await f.make().tick(() => true);
  assert.deepEqual(f.writes.map(([method]) => method), ['ClaimSettle']);
});

test('休息中的宠物可直接看家，不会顺便出游、撤岗、喂食或消耗卡片', async t => {
  for (const state of [0, 3, 4]) {
    const f = rotation(t);
    f.data.trip.roster[0].state = state;
    f.data.trip.owned[2].until = f.now + 600;
    const before = (await f.api.panel()).travel;
    assert.equal(before.dogs[2].state, 'rest');
    assert(before.guard.available.includes(90003));
    await assert.rejects(f.act({ ...f.depart, dogId: 90003 }));
    const result = await f.act({ action: 'guard', dogId: 90003 });
    assert.equal(result.travel.guard.current, 90003);
    assert.equal(result.travel.guard.seconds, 1800);
    assert.equal(result.travel.dogs[2].canLeave, false);
    assert.deepEqual(f.writes, [['DeployDog', { dog: 90003 }]]);
  }
});

test('独立看家优先级支持比熊首选，已在岗不重复派遣，即使出游首选也不轮换走', async t => {
  const f = rotation(t);
  f.data.trip.owned.push({ dog: 90031 });
  const priority = [90031, 90003];
  const p = await f.configure({ rotateGuard: true, guardPriority: priority, dogPriority: [90031, 90002] });
  priority.reverse();
  assert.deepEqual(p.policy.guardPriority, [90031, 90003]);
  assert.equal((await f.api.panel()).travel.plan.dogId, 90031);
  const after = await f.api.tick(() => true);
  assert.equal(after.travel.guard.current, 90031);
  assert.equal(after.travel.dogs.find(x => x.id === 90031).name, '比熊犬');
  f.api = f.make();
  await f.api.tick(() => true);
  assert.deepEqual(f.writes, [['DeployDog', { dog: 90031 }]]);
  await f.configure({ autoDepart: true });
  await f.api.tick(() => true);
  assert.deepEqual(f.writes.map(([k, v]) => [k, v.dog]), [['DeployDog', 90031], ['PlaceItem', 90002]]);
  assert.equal(f.guard, 90031);
});

test('首选在途中就由休息中的次选看家，首选回来后接班，保护时长不变', async t => {
  const f = rotation(t);
  f.data.trip.owned.push({ dog: 90031 });
  f.data.trip.roster.push({ dog: 90031, state: 2 });
  await f.configure({ rotateGuard: true, guardPriority: [90031, 90003] });
  await f.api.tick(() => true);
  assert.equal(f.guard, 90003);
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 1);
  f.data.trip.roster[1].state = 4;
  await f.api.tick(() => true);
  await f.api.tick(() => true);
  assert.equal(f.guard, 90031);
  assert.deepEqual(f.writes.map(([k, v]) => [k, v.dog]), [['DeployDog', 90003], ['DeployDog', 90031]]);
  assert.equal((await f.api.panel()).travel.guard.seconds, 1800);
});

test('显式看家顺序全部不可用保留原守卫，停用、无保护记录及冷却期不切换', async t => {
  const f = rotation(t);
  const original = f.guardInfo;
  await f.configure({ rotateGuard: true, guardPriority: [99000], dogPriority: [90001] });
  await f.api.tick(() => true);
  await f.configure({ rotateGuard: false, guardPriority: [90003] });
  await f.api.tick(() => true);
  f.guardInfo = undefined;
  await f.configure({ rotateGuard: true });
  await f.api.tick(() => true);
  f.guardInfo = original;
  f.unowned = 90003;
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 0);
  f.unowned = 0;
  f.rejected = Object.assign(new Error('business'), { isServerBusinessError: true, serverErrorCode: 1200033 });
  await f.api.tick(() => true);
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 1);
  assert.equal(f.guard, 90001);
});

test('未知、重复、准备出发或不在保护名单中的宠物不因有休息时间而获得资格', async t => {
  for (const state of [1, 2, 9, 'broken', 'repeat', 'duplicate']) {
    const f = rotation(t);
    f.data.trip.owned[2].until = f.now + 600;
    if (state === 'duplicate') f.data.trip.owned.push({ dog: 90003 });
    else if (state === 'repeat') f.data.trip.roster.push({ dog: 90003, state: 2 });
    else f.data.trip.roster[0].state = state;
    const p = await f.api.panel();
    if (state === 'duplicate') {
      assert.equal(p.travel, undefined);
      assert.match(p.notice, /无法读取行程/);
      await assert.rejects(f.api.action({ stamp: 'stale', action: 'guard', dogId: 90003 }), /无法核对/);
      assert.equal(f.writes.length, 0);
      continue;
    }
    assert.ok(p.travel, String(state));
    assert.equal(p.travel.guard.available.includes(90003), false, String(state));
    await assert.rejects(f.act({ action: 'guard', dogId: 90003 }));
    assert.equal(f.writes.length, 0);
  }
});

test('首选看家必须二次确认当前名单，同游静默期间不切换，非法顺序不保存', async t => {
  const f = rotation(t);
  for (const guardPriority of [[90002, 90002], [0], ['90002'], { id: 90002 }, Array.from({length: 33}, (_, i) => i + 1)])
    await assert.rejects(f.configure({ guardPriority }));
  await f.configure({ guardPriority: [90003, 90002], rotateGuard: true, autoClaim: true, quietTravel: true });
  await f.api.tick(() => true, { quietTrip: true });
  assert.equal(f.writes.length, 0);
  const original = f.guardInfo;
  let reads = 0;
  f.guardInfo = () => { f.unowned = ++reads === 1 ? 90003 : 0; return original(); };
  const changed = await f.api.tick(() => true);
  assert(changed.changed);
  assert.equal(f.writes.length, 0);
  f.guardInfo = original;
  await f.api.tick(() => true);
  assert.deepEqual(f.writes, [['DeployDog', { dog: 90003 }]]);
});

test('旧换岗设置只剩休息宠物接班时自动使用它，原守卫仍按出游优先级出发', async t => {
  const f = rotation(t);
  f.unowned = 90002;
  await f.configure({ rotateGuard: true, autoDepart: true, dogPriority: [90001] });
  await f.api.tick(() => true);
  assert.equal(f.guard, 90003);
  await f.api.tick(() => true);
  assert.deepEqual(f.writes.map(([k, v]) => [k, v.dog]), [['DeployDog', 90003], ['PlaceItem', 90001]]);
});

test('单开指定看家不依赖免费初始行囊，也不会代领或购买', async t => {
  const f = rotation(t);
  f.data.starter = { pending: true };
  await f.configure({ rotateGuard: true, guardPriority: [90003] });
  await f.api.tick(() => true);
  await f.api.tick(() => true);
  assert.deepEqual(f.writes, [['DeployDog', { dog: 90003 }]]);
  assert.equal(f.guard, 90003);
});

test('静默与换岗冷却期留出看家首选，有其他空闲宠物才自动出游', async t => {
  for (const smart of [true, false]) {
    for (const extra of [true, false]) {
      const f = rotation(t);
      if (extra) f.data.trip.owned.push({ dog: 90031 });
      const { policy, revision } = await f.api.panel();
      await f.api.configure({ revision, acceptGold: true, policy: { ...policy, rotateGuard: true,
        guardPriority: [90002], dogPriority: [90002], autoDepart: true, quietTravel: true, smart } });
      const panel = await f.api.panel();
      assert.equal(panel.travel.reservedGuard, 90002);
      await f.api.tick(() => true, { quietTrip: true });
      if (extra) {
        assert.deepEqual(f.writes.map(([k, v]) => [k, v.dog]), [['PlaceItem', 90031]]);
        continue;
      }
      assert.equal(f.writes.length, 0);
      f.rejected = Object.assign(new Error('business'), { isServerBusinessError: true, serverErrorCode: 1200033 });
      await f.api.tick(() => true);
      f.rejected = null;
      await f.api.tick(() => true);
      assert.deepEqual(f.writes, [['DeployDog', { dog: 90002 }]]);
      f.now += 301;
      await f.api.tick(() => true);
      assert.equal(f.guard, 90002);
      assert.deepEqual(f.writes, Array.from({ length: 2 }, () => ['DeployDog', { dog: 90002 }]));
    }
  }
});

test('首选看家换岗回执丢失时重启后仍不重复换岗、不送出游，重新读到守卫才放行', async t => {
  const f = rotation(t);
  await f.configure({ rotateGuard: true, guardPriority: [90002], autoDepart: true });
  f.rejected = new Error('timeout');
  await f.api.tick(() => true);
  f.rejected = null;
  f.now += 301;
  f.api = f.make();
  const pending = await f.api.tick(() => true);
  assert.equal(pending.travel.canStart, false);
  assert.equal(pending.travel.guardChanging, true);
  assert.deepEqual(f.writes, [['DeployDog', { dog: 90002 }]]);
  f.guard = 90002;
  assert.equal((await f.api.tick(() => true)).travel.guardChanging, undefined);
  await f.api.tick(() => true);
  assert.deepEqual(f.writes.map(([k, v]) => [k, v.dog]), [['DeployDog', 90002], ['PlaceItem', 90001]]);
});

async function travelFirst(f, changes = {}) {
  const { policy, revision } = await f.api.panel();
  return f.api.configure({ revision, acceptGuardGap: true, acceptGold: true, policy: { ...policy, autoDepart: true,
    rotateGuard: true, travelFirst: true, guardPriority: [90001], dogPriority: [90001], ...changes } });
}
const writes = f => f.writes.map(([key, body]) => [key, body.dog ?? 0]);

test('出游优先只在具名名单和专门确认后启用，收回接口使用无内容请求', async t => {
  const f = rotation(t);
  const choice = { autoDepart: true, rotateGuard: true, travelFirst: true, guardPriority: [90001], dogPriority: [90001] };
  await assert.rejects(f.configure(choice), /看家|无人/);
  for (const changes of [{ guardPriority: [] }, { guardPriority: null }, { rotateGuard: false }, { travelFirst: 'true' }])
    await assert.rejects(travelFirst(f, changes));
  assert.equal((await travelFirst(f)).policy.travelFirst, true);
  await assert.rejects(f.configure({ guardPriority: [90002] }), /看家|无人/);
  assert.equal((await f.configure({ travelFirst: false })).policy.travelFirst, undefined);
  assert.deepEqual(f.writes, []);
  const result = await rpc('WithdrawDog', {}, async (service, method, body) => {
    assert.equal(service, 'gamepb.dogpb.DogService');
    assert.equal(method, 'WithdrawDog');
    assert.equal(body.byteLength, 0);
    return { body: type('GuardAssignment').encode({ dog: 90001 }).finish() };
  });
  assert.equal(Number(result.dog), 90001);
});

test('出游优先单只看家名单允许首选出发，归来休息期间自动看家', async t => {
  for (const smart of [true, false]) {
    const f = rotation(t);
    await travelFirst(f, { smart });
    const p = await f.api.tick(() => true);
    assert.equal(p.travel.guard.current, 0);
    assert.equal(p.travel.guardDispatch, true);
    assert.deepEqual(writes(f), [['WithdrawDog', 0]]);
    f.api = f.make();
    f.now += 5;
    await f.api.tick(() => true);
    assert.deepEqual(writes(f), [['WithdrawDog', 0], ['PlaceItem', 90001]]);
    await f.api.tick(() => true);
    assert.equal(f.guard, 0);
    assert.equal(f.writes.length, 2);
    f.data.trip.roster = [{ dog: 90001, state: 3 }];
    f.data.trip.owned[0].until = f.now + 800;
    delete f.data.trip.start; delete f.data.trip.end;
    delete f.data.luggage; delete f.data.serial;
    await f.api.tick(() => true);
    assert.equal(f.guard, 90001);
    assert.deepEqual(writes(f).slice(2), [['DeployDog', 90001]]);
  }
});

test('出游优先双宠冲突时先交给休息中的备选，收回回执与派遣不在同一轮', async t => {
  const f = rotation(t);
  await travelFirst(f, { guardPriority: [90001, 90003] });
  await f.api.tick(() => true);
  assert.deepEqual(writes(f), [['DeployDog', 90003]]);
  await f.api.tick(() => true);
  await f.api.tick(() => true);
  assert.deepEqual(writes(f), [['DeployDog', 90003], ['PlaceItem', 90001]]);
  assert.equal(f.seconds, 1800);
});

test('出游优先在出发未发出、明确拒绝、行囊改变或窗口过期后优先恢复守卫', async t => {
  for (const fail of ['rejected', 'unsent', 'empty', 'expired', 'different']) {
    const f = rotation(t);
    await travelFirst(f);
    await f.api.tick(() => true);
    assert.equal(f.guard, 0);
    if (fail === 'empty') f.data.inventory = [];
    if (fail === 'expired') f.now += 90;
    if (fail === 'different') f.data.inventory[0].id = 8010014;
    if (['rejected', 'unsent'].includes(fail)) {
      f.rejected = Object.assign(new Error('refusal'), fail === 'rejected'
        ? { isServerBusinessError: true, serverErrorCode: 1049008 }
        : { isLocalRequestRejection: true, outcome: 'not_sent' });
    }
    await f.api.tick(() => true);
    f.rejected = null;
    f.api = f.make();
    f.now += 5;
    await f.api.tick(() => true);
    assert.equal(f.guard, 90001, fail);
    assert.equal(f.writes.filter(([k]) => k === 'WithdrawDog').length, 1);
    assert.equal(f.writes.filter(([k]) => k === 'PlaceItem').length, ['rejected', 'unsent'].includes(fail) ? 1 : 0);
  }
});

test('出游优先不会因缺粮、只设看家、静默、守卫休息或资料不完整提前撤岗', async t => {
  for (const mode of ['empty', 'quiet', 'manual', 'rest', 'incomplete', 'wrongToy', 'pending']) {
    const f = rotation(t);
    await travelFirst(f, { dogId: 90001, autoDepart: mode !== 'manual', quietTravel: mode === 'quiet',
      toyId: mode === 'wrongToy' ? 70110000 : 0 });
    if (mode === 'empty') f.data.inventory = [];
    if (mode === 'rest') f.data.trip.owned[0].until = f.now + 120;
    if (mode === 'incomplete') f.guardInfo = undefined;
    if (mode === 'pending') f.data.starter = { pending: true };
    await f.api.tick(() => true, { quietTrip: mode === 'quiet' });
    assert(!f.writes.some(([m]) => ['WithdrawDog', 'DeployDog', 'PlaceItem'].includes(m)), mode);
    assert.equal(f.guard, 90001);
  }
});

test('出游优先收回无回执时，旧守卫仍在就不重发或擅自派别的宠物', async t => {
  const f = rotation(t);
  await travelFirst(f);
  f.rejected = new Error('timeout');
  await f.api.tick(() => true);
  f.rejected = null;
  f.api = f.make();
  await f.api.tick(() => true);
  assert.deepEqual(writes(f), [['WithdrawDog', 0]]);
  f.now += 130;
  f.guard = 0;
  await f.api.tick(() => true);
  await f.api.tick(() => true);
  assert.deepEqual(writes(f), [['WithdrawDog', 0], ['DeployDog', 90001]]);
});

test('出游优先已有空闲首选时直接出发，其他守卫不撤回，之后补上名单看家宠物', async t => {
  const f = rotation(t);
  await travelFirst(f, { guardPriority: [90002, 90003], dogPriority: [90002] });
  await f.api.tick(() => true);
  await f.api.tick(() => true);
  assert.deepEqual(writes(f), [['PlaceItem', 90002], ['DeployDog', 90003]]);
});
