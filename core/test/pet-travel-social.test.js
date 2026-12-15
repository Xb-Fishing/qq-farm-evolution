'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, friend, company, token, invite } = require('./fixtures/travel-party');
const { rpc, type } = require('../src/services/shop-travel-rpc');

const pack = { action: 'start', foodId: 8010011, count: 1, dogId: 90003, toyId: 0 };
const privateData = new RegExp([friend, company, token, 'outgoing_example_code', invite.trip].join('|'));

function declineDeparture() {
  throw Object.assign(new Error('declined'), { isServerBusinessError: true, serverErrorCode: 10 });
}

test('the scheduler wakes at the original join cooldown deadline and rechecks before a solo departure', async t => {
  const { createShopTravelActions } = require('../src/services/shop-travel-actions');
  const f = setup(t);
  await f.configure({ smart: true, autoJoin: true });
  const loop = createShopTravelActions({ tick: async () => null }, f.api, () => {}, () => f.now * 1000);
  f.now = loop.nextAt() / 1000;
  const start = f.now;
  f.onWrite = declineDeparture;
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), (start + 30) * 1000);
  f.onWrite = null;
  f.now += 30;
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), (start + 60) * 1000);
  const reads = f.calls.length;
  f.now += 29;
  await loop.tick(() => true);
  assert.equal(f.calls.length, reads);
  assert.equal(f.writes.length, 1);
  f.now++;
  await loop.tick(() => true);
  await loop.tick(() => true);
  assert.ok(f.calls.slice(reads).includes('GetDogInfo'));
  assert.deepEqual(f.writes.map(w => [w.method, w.input.host]), [['PlaceItem', friend], ['PlaceItem', undefined]]);
});

test('a rejected automatic invitation leaves another eligible host available after rebuilding', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true });
  f.onWrite = declineDeparture;
  assert.equal((await f.tick()).failed, true);
  assert.deepEqual(f.writes.map(write => write.input.host), [friend]);
  const rotatedToken = randomUUID();
  Object.assign(f.ListReceivedInvites.invites[0], { token: rotatedToken, elapsed: 500 });
  f.ListReceivedInvites.invites.push({ ...invite, gid: company, token: randomUUID() });
  f.socket = {};
  f.api = f.make();
  await f.configure({ autoJoin: false });
  await f.configure({ autoJoin: true });
  f.now += 59;
  await f.tick();
  assert.equal(f.writes.length, 1);
  f.now += 31;
  f.onWrite = null;
  await f.tick();
  assert.deepEqual(f.writes.map(write => [write.method, write.input.host]), [['PlaceItem', friend], ['PlaceItem', company]]);
  assert.doesNotMatch(JSON.stringify(f.writes[1].record), privateData);
  assert.ok(!JSON.stringify(f.writes[1].record).includes(rotatedToken));
});

test('automatic join rejection allows a later fresh solo departure with the fixed loadout or smart policy', async t => {
  for (const smart of [false, true]) {
    const f = setup(t);
    const fixed = { autoDepart: true, foodId: pack.foodId, dogId: pack.dogId, toyId: 70110001, count: 2 };
    f.ListReceivedInvites.invites[0].minutes = 480;
    await f.configure({ autoJoin: true, ...(smart ? { smart } : fixed) });
    f.onWrite = declineDeparture;
    await f.tick();
    assert.deepEqual(f.writes.map(write => write.input.host), [friend]);
    if (smart) {
      f.ListReceivedInvites.invites[0].minutes = 1200;
      f.data.supplies = [{ food: pack.foodId, price: 10000, unlocked: true, goods: 30001 }];
    }
    f.now += 90;
    f.onWrite = null;
    f.calls.length = 0;
    const result = await f.make().tick(() => true);
    assert.deepEqual(f.writes.map(write => [write.method, write.input.host]), [['PlaceItem', friend], ['PlaceItem', undefined]]);
    const inboxRead = f.calls.indexOf('ListReceivedInvites');
    const departure = f.calls.indexOf('PlaceItem');
    assert.ok(inboxRead >= 0);
    for (const method of ['GetTravelInfo', 'GetDogInfo']) assert.ok(f.calls.lastIndexOf(method, departure) > inboxRead);
    const { food, toy, dog } = f.writes[1].input;
    if (smart) assert.equal(food.count, 1);
    else {
      assert.deepEqual([food.id, food.count, toy.id, dog], [fixed.foodId, fixed.count, fixed.toyId, fixed.dogId]);
      for (const key of Object.keys(fixed)) assert.equal(result.policy[key], fixed[key]);
    }
    assert.equal(f.record().spent, 0);
  }
});

test('join-only permits neither solo travel nor supply spending and clears the expired rejection', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true });
  f.data.supplies = [{ food: pack.foodId, price: 10000, unlocked: true, goods: 30001 }];
  f.onWrite = declineDeparture;
  const declinedAt = f.now;
  await f.tick();
  const persisted = f.record();
  const [until] = Object.values(persisted.joinRejections || {});
  assert.equal(until, declinedAt + 3550);
  f.ListReceivedInvites.invites[0].token = randomUUID();
  f.onWrite = null;
  f.now = declinedAt + 1800;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  f.now = until - 1;
  await f.tick();
  assert.equal(f.writes.length, 1);
  f.ListReceivedInvites.invites[0].elapsed = 3599;
  f.now = until;
  await f.tick();
  assert.equal(f.writes.length, 1);
  assert.equal(f.record().joinRejections, undefined);
  assert.equal(f.record().spent, 0);
});

test('a short invitation keeps the minimum rejection window and leaves other trips and accounts eligible', async t => {
  for (const change of ['trip', 'account']) {
    const f = setup(t);
    f.ListReceivedInvites.invites[0].duration = 600;
    await f.configure({ autoJoin: true });
    f.onWrite = declineDeparture;
    await f.tick();
    assert.deepEqual(Object.values(f.record().joinRejections || {}), [f.now + 1800]);
    f.now += 90;
    f.onWrite = null;
    if (change === 'trip') f.ListReceivedInvites.invites[0].trip = '130002';
    else {
      f.owner = 'two';
      f.api = f.make();
      await f.configure({ autoJoin: true });
    }
    await f.tick();
    assert.deepEqual(f.writes.map(write => write.input.host), [friend, friend]);
  }
});

test('unknown, unsent, solo and manual departures keep their existing protection', async t => {
  for (const mode of ['unknown', 'unsent', 'solo', 'manual']) {
    const f = setup(t);
    await f.configure({ autoJoin: mode !== 'solo', autoDepart: true });
    f.onWrite = () => {
      if (mode === 'unknown') throw Object.assign(new Error('reply lost'), { serverErrorCode: 10 });
      if (mode === 'unsent') throw Object.assign(new Error('not sent'), { isLocalRequestRejection: true, outcome: 'not_sent' });
      declineDeparture();
    };
    if (mode === 'manual') {
      const [{ ref }] = (await f.api.friends()).incoming;
      await f.action({ ...pack, partner: ref });
    } else await f.tick();
    const after = f.record();
    assert.equal(after.joinRejections, undefined);
    assert.equal(Boolean(after.holds.start), mode === 'unknown');
    assert.equal(after.blocked.start?.until, ['solo', 'manual'].includes(mode) ? f.now + 1800 : undefined);
    f.now += 90;
    f.onWrite = null;
    await f.make().tick(() => true);
    assert.equal(f.writes.length, mode === 'unsent' ? 2 : 1);
  }
});

test('a declined trip cannot cause a new top-up when stock falls below the original request', async t => {
  const f = setup(t);
  f.ListReceivedInvites.invites[0].minutes = 720;
  f.data.supplies = [{ food: pack.foodId, price: 10000, unlocked: true, goods: 30001 }];
  await f.configure({ smart: true, autoJoin: true });
  f.onWrite = declineDeparture;
  await f.tick();
  f.data.inventory[0].count = 1;
  f.now += 60;
  f.onWrite = null;
  await f.make().tick(() => true);
  assert.deepEqual(f.writes.map(w => [w.method, w.input.host, w.input.food?.count]), [
    ['PlaceItem', friend, 3], ['PlaceItem', undefined, 1],
  ]);
  assert.equal(f.record().spent, 0);
});

test('invalid rejection records stop automation before reading or writing', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true });
  const record = f.record();
  f.calls.length = 0;
  for (const invalid of [[], { wrong: f.now }, { ['a'.repeat(64)]: -1 }]) {
    fs.writeFileSync(f.file(), JSON.stringify({ ...record, joinRejections: invalid }));
    await assert.rejects(async () => f.make().tick(() => true), /操作记录格式错误/);
  }
  assert.equal(f.calls.length, 0);
});

test('automatic rejection capacity preserves live entries and frees room on expiry', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true });
  const record = f.record();
  record.joinRejections = Object.fromEntries(Array.from({ length: 64 }, (_, i) =>
    [i.toString(16).padStart(64, '0'), f.now + (i === 0 ? 60 : 1800)]));
  fs.writeFileSync(f.file(), JSON.stringify(record));
  f.onWrite = declineDeparture;
  await f.tick();
  assert.equal(f.writes.length, 0);
  f.now += 60;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  const persisted = f.record().joinRejections;
  assert.equal(Object.keys(persisted).length, 64);
  assert.ok(!Object.hasOwn(persisted, '0'.repeat(64)));
});

test('old smart mode stays solo, social settings need consent and take effect on the next tick', async t => {
  const f = setup(t);
  await assert.rejects(f.configure({ autoJoin: true }, false), /确认/);
  await f.configure({ smart: true });
  await f.tick();
  await f.tick();
  assert.deepEqual(f.writes.map(w => w.method), ['PlaceItem']);
  assert.equal(f.writes[0].input.host, undefined);
  assert.ok(!f.calls.some(m => m.includes('Invites')));
  await f.configure({ autoInvite: true });
  const out = await f.tick();
  assert.equal(f.writes[1].method, 'SendInvite');
  assert.deepEqual(f.writes[1].input, { gids: [Number(company)] });
  assert.equal(f.writes[1].record.sentInvite.pending, true);
  assert.equal(out.travel.social.phase, 'waiting');
  assert.deepEqual(out.travel.companions, []);
  assert.doesNotMatch(JSON.stringify([out, f.record(), await f.api.friends()]), privateData);
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 2);
  f.travel(company);
  assert.equal((await f.api.panel()).travel.social.phase, 'together');
});

test('a matching live partner is required for join success and no invitation credentials leave the worker', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true });
  const before = await f.api.friends();
  assert.equal(before.incoming.length, 1);
  const result = await f.tick();
  assert.match(result.message, /已接受邀请/);
  assert.equal(f.writes[0].method, 'PlaceItem');
  const { host, companionTrip, invite: submitted, dog, food } = f.writes[0].input;
  assert.deepEqual([host, companionTrip, submitted, dog, food.count], [friend, invite.trip, token, 90003, 1]);
  assert.doesNotMatch(JSON.stringify([before, result, f.record(), f.writes[0].record]), privateData);
  assert.ok(f.calls.lastIndexOf('GetDogInfo') > f.calls.lastIndexOf('ListReceivedInvites'));
  await f.tick();
  assert.equal(f.writes.length, 1);
});

test('auto join alone never orders supplies or travels solo, matches duration and prefers the expiring offer', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true });
  f.data.inventory[0].count = 0;
  await f.tick();
  assert.ok(!f.writes.length);
  f.now += 301;
  f.data.inventory[0].count = 3;
  f.ListReceivedInvites.invites.push({ ...invite, gid: company, minutes: 480, elapsed: 3250 });
  await f.tick();
  assert.equal(f.writes[0].input.host, company);
  assert.equal(f.writes[0].input.food.count, 2);
  assert.equal(f.writes.length, 1);
});

test('join-only replenishment requires a fresh budget confirmation, including later increases', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true, dailyGold: 30000 });
  const { policy, revision } = await f.api.panel();
  await assert.rejects(f.api.configure({ revision, policy: { ...policy, buyJoinFood: true }, acceptSocial: true }), /金币补给上限/);
  await f.configure({ buyJoinFood: true });
  const current = await f.api.panel();
  await assert.rejects(f.api.configure({ revision: current.revision, policy: { ...current.policy, dailyGold: 31000 } }), /金币补给上限/);
  assert.equal((await f.api.panel()).policy.dailyGold, 30000);
  assert.equal(f.writes.length, 0);
});

test('join-only prefers an invitation covered by stock even if a longer trip expires sooner', async t => {
  const f = setup(t);
  f.data.inventory[0].count = 1;
  f.data.supplies = [{ food: 8010011, price: 5000, unlocked: true, goods: 30001 }];
  f.ListReceivedInvites.invites.push({ ...invite, gid: company, minutes: 720, elapsed: 3000 });
  await f.configure({ autoJoin: true, buyJoinFood: true });
  await f.tick();
  assert.deepEqual(f.writes.map(w => [w.method, w.input.host]), [['PlaceItem', friend]]);
  assert.equal(f.record().spent, 0);
});

test('join-only buys only the missing portions of one unlocked food, verifies delivery and never launches solo', async t => {
  for (const stock of [0, 2]) {
    const f = setup(t);
    f.data.inventory = [{ id: 8010021, count: stock }, { id: 8010031, count: 8 }];
    f.data.supplies = [
      { food: 8010011, price: stock ? 5000 : 9000, unlocked: true, goods: 30001 },
      { food: 8010021, price: 6000, unlocked: true, goods: 30005, limit: 3 },
      { food: 8010031, price: 1000, unlocked: false, goods: 30009 },
    ];
    f.ListReceivedInvites.invites[0].minutes = 720;
    await f.configure({ autoJoin: true, buyJoinFood: true, dailyGold: 20000 });
    f.onWrite = (method, input) => {
      assert.equal(method, 'BuyGoods');
      assert.deepEqual(input, { goods: 30005, quantity: 3 - stock });
      f.data.inventory[0].count += input.quantity;
      return { received: [{ id: 8010021, count: input.quantity }], paid: [{ id: 1001, count: 6000 * input.quantity }] };
    };
    await f.tick();
    assert.equal(f.calls.filter(m => m === 'ListReceivedInvites').length, 2);
    assert.equal(f.record().spent, (3 - stock) * 6000);
    f.onWrite = null;
    if (!stock) f.ListReceivedInvites.invites = [];
    f.now += 5;
    await f.make().tick(() => true);
    if (stock) {
      assert.equal(f.writes[1].input.host, friend);
      assert.deepEqual(f.writes[1].input.food, { id: 8010021, count: 3 });
    } else assert.equal(f.writes.length, 1, 'withdrawn after delivery');
  }
});

test('join-only stays home on a vanished invitation, changed permissions, insufficient cap or unconfirmed purchase', async t => {
  for (const mode of ['none', 'withdrawn', 'changed', 'blocked', 'budget', 'zero', 'limit', 'unconfirmed']) {
    const f = setup(t);
    f.data.inventory = [];
    f.data.supplies = [{ food: 8010011, price: 6000, unlocked: true, goods: 30001, limit: mode === 'limit' ? 1 : 2 }];
    f.ListReceivedInvites.invites[0].minutes = 480;
    if (mode === 'none') f.ListReceivedInvites.invites = [];
    await f.configure({ autoJoin: true, buyJoinFood: true, dailyGold: mode === 'zero' ? 0 : mode === 'budget' ? 11999 : 12000 });
    let reads = 0;
    f.onRead = method => {
      if (method !== 'ListReceivedInvites' || ++reads < 2) return;
      if (mode === 'withdrawn') f.ListReceivedInvites.invites = [];
      if (mode === 'changed') f.ListReceivedInvites.invites[0].minutes = 240;
      if (mode === 'blocked') f.blocked.add(friend);
    };
    f.onWrite = () => { throw new Error('reply lost'); };
    await f.tick();
    if (mode === 'unconfirmed') {
      f.data.inventory = [{ id: 8010011, count: 1 }];
      for (const delta of [40, 90, 180]) { f.now += delta; await f.make().tick(() => true); }
      assert.deepEqual(f.writes.map(row => row.method), ['BuyGoods']);
      assert.equal(f.record().spent, 12000);
    } else {
      assert.equal(f.writes.length, 0, mode);
      assert.equal(f.record().spent, 0, mode);
    }
  }
});

test('joining by hand rechecks the offer, guard, luggage, session and friend permissions', async t => {
  const changes = [
    f => { f.ListReceivedInvites.invites = []; },
    f => { f.ListReceivedInvites.invites[0].elapsed = 3589; },
    f => { f.ListReceivedInvites.invites[0].minutes = 480; },
    f => { f.ListReceivedInvites.invites[0].token = randomUUID(); },
    f => { f.ListReceivedInvites.invites[0].trip = '2'; },
    f => { f.socket = {}; }, f => { f.owner = 'two'; },
    f => { f.ListSentInvites.friends.shift(); },
    f => { f.onRead = m => { if (m === 'ListReceivedInvites') f.GetDogInfo.current = 90003; }; },
    f => { f.onRead = m => { if (m === 'ListReceivedInvites') f.data.inventory[0].count = 0; }; },
    f => { f.onRead = m => { if (m === 'ListReceivedInvites') f.blocked.add(friend); }; },
    f => { f.onRead = m => { if (m === 'ListReceivedInvites') f.quiet = true; }; },
    f => { f.onRead = m => { if (m === 'ListReceivedInvites') f.now += 3600; }; },
  ];
  for (const change of changes) {
    const f = setup(t);
    const { travel } = await f.api.panel();
    const { ref } = (await f.api.friends()).incoming[0];
    change(f);
    await assert.rejects(f.api.action({ ...pack, partner: ref, stamp: travel.stamp }), /邀请|行程|好友/);
    assert.equal(f.writes.length, 0);
  }
  const f = setup(t);
  const { ref } = (await f.api.friends()).incoming[0];
  await f.action({ ...pack, partner: ref });
  assert.equal(f.writes[0].input.host, friend);
});

test('malformed and duplicate invitations, stale friends and unsupported duration cannot consume food', async t => {
  for (const bad of [{ token: '' }, { trip: '0' }, { trip: '1e2' }, { duration: 0 }, { elapsed: -1 },
    { elapsed: 3600 }, { minutes: 1 }, { minutes: 2400 }, { state: 0 }, { gid: '20' }, null]) {
    const f = setup(t);
    await f.configure({ autoJoin: true });
    if (bad) Object.assign(f.ListReceivedInvites.invites[0], bad);
    else f.ListReceivedInvites.invites.push(invite);
    await f.tick();
    assert.equal(f.writes.length, 0);
  }
});

test('mismatched and missing companions never count as joining and cannot spend twice after restart', async t => {
  for (const other of [company, null]) {
    const f = setup(t);
    await f.configure({ autoJoin: true });
    f.onWrite = () => { f.travel(other); throw new Error('reply lost'); };
    const out = await f.tick();
    assert.doesNotMatch(out.message, /已接受邀请/);
    f.now += 75;
    const fresh = await f.make().tick(() => true);
    assert.doesNotMatch(fresh.travel.recent.message, /已接受邀请/);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(fresh.travel.reviews, []);
  }
});

test('no outgoing invitations on expired, paired, quiet, pending, unavailable or stale trips', async t => {
  for (const change of [
    f => f.travel(null, -3600), f => f.travel(friend), f => { f.quiet = true; },
    f => { f.ListSentInvites.canInvite = false; }, f => { f.ListSentInvites.friends[1].sent = 1; },
    f => { f.ListSentInvites.friends.forEach(r => { r.busy = 6; }); },
    f => { f.onRead = m => { if (m === 'ListSentInvites') f.quiet = true; }; },
    f => { f.onRead = m => { if (m === 'ListSentInvites') f.data.serial = '24'; }; },
    f => { f.onRead = m => { if (m === 'ListSentInvites') f.now += 3600; }; },
  ]) {
    const f = setup(t);
    f.travel(null);
    await f.configure({ autoInvite: true });
    change(f);
    await f.tick();
    assert.equal(f.writes.length, 0);
    if (!f.data.companions[0].gid) assert.notEqual((await f.api.panel()).travel.social.phase, 'together');
  }
});

test('manual invite is scoped to the selected friend and one trip, with post-timeout reconciliation', async t => {
  const f = setup(t);
  f.travel(null);
  const { friends } = await f.api.friends();
  const input = { action: 'invite', ref: friends[1].ref };
  f.onWrite = () => { throw new Error('lost'); };
  const pending = await f.action(input);
  assert.equal(pending.pending, true);
  assert.equal(f.writes[0].input.gids[0], Number(friend));
  assert.equal((await f.action(input)).failed, true);
  f.ListSentInvites.friends[0].sent = 1;
  f.now += 95;
  const updated = await f.make().tick(() => true);
  assert.deepEqual(updated.travel.reviews, []);
  assert.equal(updated.travel.social.phase, 'waiting');
  assert.equal(f.writes.length, 1);
});

test('auto send only selects eligible friends, rotates between trips and respects newly blocked targets', async t => {
  const f = setup(t);
  f.travel(null);
  await f.configure({ autoInvite: true });
  f.blocked.add(company);
  await f.tick();
  assert.deepEqual(f.writes[0].input.gids, [Number(friend)]);
  f.blocked.clear();
  f.now += 14401;
  f.travel(null);
  await f.tick();
  assert.deepEqual(f.writes[1].input.gids, [Number(company)]);
  f.now += 14401;
  f.travel(null);
  await f.tick();
  assert.equal(f.writes.length, 2);
});

test('diary pages preserve int64 cursors and stop on empty or repeated cursors', async t => {
  const f = setup(t);
  const large = '9007199254740993';
  f.GetDiaries = { entries: [{ trip: large, events: [700001, 700022], companion: '小青' }], more: true };
  const page = await f.api.diaries();
  assert.equal(page.next, large);
  assert.deepEqual(page.entries[0].events, ['茶馆', '变脸']);
  f.onRead = (_, q) => assert.equal(q.cursor, large);
  assert.equal((await f.api.diaries({ cursor: page.next })).next, null);
  await assert.rejects(f.api.diaries({ cursor: '1e3' }), /无效/);
  await rpc('GetDiaries', { cursor: page.next }, async (_, method, bytes) => {
    const query = type('DiaryQuery').decode(bytes);
    assert.equal(query.cursor.toString(), large);
    assert.equal(query.limit, 20);
    return { body: Buffer.alloc(0) };
  });
});


test('a fresh food purchase does not trigger solo travel while a matching invitation is available', async t => {
  const f = setup(t);
  f.data.inventory = [];
  f.data.supplies = [{ food: 8010011, price: 10000, unlocked: true, goods: 30001 }];
  await f.configure({ autoJoin: true, smart: true });
  f.onWrite = () => {
    f.data.inventory.push({ id: 8010011, count: 1 });
    return { received: f.data.inventory, paid: [{ id: 1001, count: 10000 }] };
  };
  await f.tick();
  assert.equal(f.writes[0].method, 'BuyGoods');
  f.onWrite = null;
  f.now += 5;
  await f.tick();
  assert.equal(f.writes[1].input.host, friend);
  assert.equal(f.calls.filter(m => m === 'ListReceivedInvites').length, 1);
});

test('with a fixed unavailable dog an invitation cannot starve the cards task', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true, autoDepart: true, dogId: 90001, autoReceive: true });
  f.GetCardInbox.messages = [{ kind: 1, gid: friend, id: 1700001, message: 'demo-mail' }];
  f.onWrite = () => ({ card: { id: 1700001, count: 1 } });
  await f.tick();
  assert.deepEqual(f.writes.map(w => w.method), ['ClaimCardGift']);
  assert.equal(f.calls.includes('ListReceivedInvites'), false);
});

test('only a known host state can match an incoming offer', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true });
  f.ListSentInvites.friends[0].busy = 88;
  await f.tick();
  assert.equal(f.writes.length, 0);
});

test('an expired or changed incoming offer never falls back to an unrelated solo departure', async t => {
  const f = setup(t);
  const { ref } = (await f.api.friends()).incoming[0];
  f.ListReceivedInvites.invites = [];
  await assert.rejects(f.action({ ...pack, partner: ref }), /邀请/);
  assert.deepEqual(f.writes, []);
});

test('new-content fields survive the travel wire and do not expose marker bytes or trigger settlement', async t => {
  const f = setup(t);
  const reply = type('TravelReply');
  const settlement = { marker: [7, 9, 10], stops: [{ city: 2001, end: f.now - 3600 }],
    diaries: [12, 34], unreadLetter: true, unreadInvite: true };
  const body = reply.encode(reply.fromObject({ data: { ...f.data, settlement } })).finish();
  f.GetTravelInfo = await rpc('GetTravelInfo', {}, async () => ({ body }));
  const { travel } = await f.api.panel();
  assert.deepEqual(travel.unread, { party: true, diary: true, trip: true, atlas: true });
  assert.equal(travel.stage, 'home');
  assert.equal(travel.canSettle, false);
  assert.doesNotMatch(JSON.stringify(travel), /"marker"|\[7,9,10\]|"diaries"/);
  delete f.GetTravelInfo.data.settlement;
  assert.deepEqual((await f.api.panel()).travel.unread, { party: false, diary: false, trip: false, atlas: false });
  assert.equal(f.writes.length, 0);
});

test('automatic invite and join use separate account-scoped selections and ignore unselected peers', async t => {
  const f = setup(t);
  const roster = (await f.api.friends()).friends;
  const chosen = roster.find(r => r.name === '小青').key;
  assert.match(chosen, /^[0-9a-f]{64}$/);
  await f.configure({ autoInvite: true, autoJoin: true, inviteList: [chosen], joinList: [] });
  await f.tick();
  assert.equal(f.writes.length, 0);
  await assert.rejects(f.configure({ joinList: [chosen] }, false), /确认/);
  await assert.rejects(f.configure({ joinList: ['bad'] }), /检查/);
  await f.configure({ joinList: [chosen] });
  await f.make().tick(() => true);
  assert.equal(String(f.writes[0].input.host), friend);
  const g = setup(t);
  const peer = (await g.api.friends()).friends.find(r => r.name === '小青');
  await g.configure({ autoInvite: true, inviteList: [peer.key] });
  g.travel();
  await g.tick();
  assert.deepEqual(g.writes.map(w => w.input.gids), [[Number(friend)]]);
});

test('explicit invite targets can be reused on a new trip after a busy friend becomes idle', async t => {
  const f = setup(t);
  f.travel();
  const peer = (await f.api.friends()).friends.find(row => row.name === '小青');
  await f.configure({ autoInvite: true, inviteList: [peer.key] });
  await f.tick();
  f.now += 14400;
  f.travel();
  f.data.serial = '24';
  f.ListSentInvites.friends[0].busy = 3;
  const waiting = await f.tick();
  assert.equal(f.writes.length, 1);
  assert.ok(waiting.travel.checkAt > f.now && waiting.travel.checkAt < f.now + 3600);
  const reads = f.calls.filter(method => method === 'ListSentInvites').length;
  f.ListSentInvites.friends[0].busy = 1;
  await f.tick();
  assert.equal(f.calls.filter(method => method === 'ListSentInvites').length, reads);
  f.now += 181;
  await f.tick();
  await f.tick();
  assert.deepEqual(f.writes.map(write => write.input.gids), [[Number(friend)], [Number(friend)]]);
});

test('smart join buys the same food only up to the invitation shortfall and verifies stock before departing', async t => {
  const f = setup(t);
  f.data.inventory = [];
  f.data.supplies = [{ food: 8010011, price: 10000, unlocked: true, goods: 30001, limit: 3 }];
  f.ListReceivedInvites.invites[0].minutes = 720;
  await f.configure({ smart: true, autoJoin: true, dailyGold: 30000 });
  f.onWrite = (method, input) => {
    assert.equal(method, 'BuyGoods');
    const { quantity } = input;
    f.data.supplies[0].bought = (f.data.supplies[0].bought || 0) + quantity;
    f.data.inventory = [{ id: 8010011, count: f.data.supplies[0].bought }];
    return { received: [{ id: 8010011, count: quantity }], paid: [{ id: 1001, count: 10000 * quantity }] };
  };
  await f.tick();
  assert.equal(f.calls.includes('ListReceivedInvites'), false);
  f.now += 5;
  await f.tick();
  assert.deepEqual(f.writes.map(write => [write.method, write.input.quantity]), [['BuyGoods', 1], ['BuyGoods', 2]]);
  assert.equal(f.record().spent, 30000);
  const reads = f.calls.filter(method => method === 'ListReceivedInvites').length;
  f.onWrite = null;
  f.now += 5;
  await f.tick();
  assert.ok(f.calls.filter(method => method === 'ListReceivedInvites').length > reads);
  assert.equal(f.writes[2].input.host, friend);
  assert.deepEqual(f.writes[2].input.food, { id: 8010011, count: 3 });
});

test('fixed invite lists never read an empty selection or resend an uncertain invitation on the same trip', async t => {
  const f = setup(t);
  f.travel();
  const peer = (await f.api.friends()).friends[0];
  await f.configure({ autoInvite: true, inviteList: [] });
  f.calls.length = 0;
  await f.tick();
  assert.ok(!f.calls.includes('ListSentInvites'));
  await f.configure({ inviteList: [peer.key] });
  f.onWrite = () => { throw new Error('reply lost'); };
  assert.equal((await f.tick()).pending, true);
  f.now += 301;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  f.now += 3600;
  await f.tick();
  assert.equal(f.writes.length, 1);
});

test('automatic same-food top-up rechecks the invitation and never spends through changed constraints', async t => {
  for (const change of [
    f => { f.ListReceivedInvites.invites = []; },
    f => { f.data.supplies[0].bought = 2; },
    f => { f.data.supplies[0].price = 10000; },
    f => { f.now = Date.parse('2026-12-12T15:59:50Z') / 1000; },
    f => { f.blocked.add(friend); },
    f => { f.data.trip.owned[1].until = f.now + 1000; },
  ]) {
    const f = setup(t);
    f.data.inventory[0].count = 1;
    f.data.supplies = [{ food: 8010011, price: 7000, unlocked: true, goods: 30001, limit: 3 }];
    f.ListReceivedInvites.invites[0].minutes = 720;
    await f.configure({ smart: true, autoJoin: true, dailyGold: 14000 });
    let inboxReads = 0;
    f.onRead = method => {
      if (method === 'ListReceivedInvites' && ++inboxReads === 2) change(f);
    };
    await f.tick();
    assert.equal(inboxReads, 2);
    assert.ok(f.writes.every(write => write.method === 'PlaceItem' && !write.input.host));
    assert.equal(f.record().spent, 0);
  }
});

test('a partial inventory increase after an uncertain shortfall purchase never grants another buy or departure', async t => {
  const f = setup(t);
  f.data.inventory[0].count = 1;
  f.data.supplies = [{ food: 8010011, price: 10000, unlocked: true, goods: 30001 }];
  f.ListReceivedInvites.invites[0].minutes = 720;
  await f.configure({ smart: true, autoJoin: true });
  f.onWrite = () => { throw new Error('reply lost'); };
  await f.tick();
  assert.deepEqual(f.writes[0].input, { goods: 30001, quantity: 2 });
  assert.equal(f.record().spent, 20000);
  f.data.inventory[0].count = 2;
  f.onWrite = null;
  for (const seconds of [35, 130, 165]) {
    f.now += seconds;
    await f.make().tick(() => true);
  }
  assert.equal(f.writes.length, 1);
  assert.equal(f.record().replenishment.count, 2);
  f.data.inventory[0].count = 3;
  await f.tick();
  assert.equal(f.writes[1].input.host, friend);
});

test('QQ reuses successful travel roster reads for the matching account without clearing invalid cooldowns', async t => {
  const f = setup(t);
  const { CONFIG } = require('../src/config/config');
  const { getUserState } = require('../src/utils/network');
  const { commerceAccountKey } = require('../src/services/manual-commerce');
  const { applyConfigSnapshot } = require('../src/models/store');
  const friends = require('../src/services/friend-api');
  const self = getUserState();
  const original = { account: process.env.FARM_ACCOUNT_ID, platform: CONFIG.platform, gid: self.gid, send: process.send };
  t.after(() => {
    if (original.account === undefined) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = original.account;
    if (original.send === undefined) delete process.send;
    else process.send = original.send;
    CONFIG.platform = original.platform;
    self.gid = original.gid;
    friends.clearAllInvalidKnownFriendGidCooldown();
  });
  const account = 'travel-roster-fixture';
  process.env.FARM_ACCOUNT_ID = account;
  CONFIG.platform = 'qq';
  self.gid = 3500000001;
  f.owner = commerceAccountKey();
  const invalid = 3500000002;
  const blocked = 3500000003;
  const seed = 3500000004;
  process.send = () => { throw new Error('IPC disabled in fixture'); };
  friends.removeKnownFriendGid(invalid);
  applyConfigSnapshot({ knownFriendGids: [seed, Number(friend), invalid, blocked, self.gid], friendBlacklist: [blocked] },
    { accountId: account, persist: false });
  for (const gid of [invalid, blocked, self.gid]) f.ListSentInvites.friends.push({ friend: { gid }, busy: 1 });
  assert.deepEqual(friends.getEffectiveKnownQqFriendGids(), [seed, Number(friend)]);
  await f.api.friends();
  assert.deepEqual(f.calls, ['GetTravelInfo', 'GetDogInfo', 'ListSentInvites', 'ListReceivedInvites']);
  assert.deepEqual(friends.getEffectiveKnownQqFriendGids(), [seed, Number(friend), Number(company)]);
  f.ListSentInvites = {};
  await assert.rejects(f.api.friends(), /名单不完整/);
  assert.deepEqual(friends.getEffectiveKnownQqFriendGids(), [seed, Number(friend), Number(company)]);
  const bridge = globalThis.__farmSessionBridge;
  try {
    const game = { connectionEpoch: 1, loginEpoch: 1 };
    globalThis.__farmSessionBridge = { readFacts: () => ({ game }) };
    friends.rememberTravelFriendGids(account, [Number(company)]);
    assert.ok(friends.getEffectiveKnownQqFriendGids().includes(Number(company)));
    game.loginEpoch++;
    assert.ok(!friends.getEffectiveKnownQqFriendGids().includes(Number(company)));
    friends.rememberTravelFriendGids(account, [Number(company)]);
    game.connectionEpoch++;
    assert.ok(!friends.getEffectiveKnownQqFriendGids().includes(Number(company)));
  } finally {
    if (bridge === undefined) delete globalThis.__farmSessionBridge;
    else globalThis.__farmSessionBridge = bridge;
  }
  self.gid = 3500000010;
  assert.ok(!friends.getEffectiveKnownQqFriendGids().includes(Number(company)));
  self.gid = 3500000001;
  process.env.FARM_ACCOUNT_ID = 'different-roster-fixture';
  assert.deepEqual(friends.getEffectiveKnownQqFriendGids(), []);
});
