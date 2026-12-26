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
    ['PlaceItem', friend, undefined], ['PlaceItem', undefined, 1],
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
  const guest = { dog: 90003, host: friend, companionTrip: invite.trip, invite: token };
  assert.deepEqual(f.writes[0].input, guest);
  assert.throws(() => { f.writes[0].input.food = { id: pack.foodId, count: 1 }; }, TypeError);
  await rpc('PlaceItem', f.writes[0].input, async (service, method, bytes) => {
    const schema = type('Luggage');
    assert.deepEqual(schema.toObject(schema.decode(bytes), { longs: String }), { ...guest, dog: '90003' });
    return { body: Buffer.alloc(0) };
  });
  assert.doesNotMatch(JSON.stringify([before, result, f.record(), f.writes[0].record]), privateData);
  const guard = f.calls.lastIndexOf('GetDogInfo');
  assert.ok(guard > f.calls.indexOf('ListReceivedInvites') && guard < f.calls.lastIndexOf('ListReceivedInvites'));
  await f.tick();
  assert.equal(f.writes.length, 1);
});

test('auto join alone never orders supplies or travels solo, matches duration and prefers the expiring offer', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true });
  f.data.inventory = [];
  f.ListReceivedInvites.invites = [];
  await f.tick();
  assert.ok(!f.writes.length);
  f.now += 301;
  f.ListReceivedInvites.invites.push({ ...invite });
  f.ListReceivedInvites.invites.push({ ...invite, gid: company, minutes: 480, elapsed: 3250 });
  await f.tick();
  assert.equal(f.writes[0].input.host, company);
  assert.equal(f.writes[0].input.food, undefined);
  assert.equal(f.writes.length, 1);
});

test('legacy guest replenishment consent cannot be re-enabled, increases to the smart budget still need confirmation', async t => {
  const f = setup(t);
  await f.configure({ autoJoin: true, dailyGold: 30000 });
  const { policy, revision } = await f.api.panel();
  await f.api.configure({ revision, policy: { ...policy, buyJoinFood: true }, acceptSocial: true });
  assert.equal((await f.api.panel()).policy.buyJoinFood, false);
  await f.configure({ smart: true });
  const current = await f.api.panel();
  await assert.rejects(f.api.configure({ revision: current.revision, policy: { ...current.policy, dailyGold: 31000 } }), /金币补给上限/);
  assert.equal((await f.api.panel()).policy.dailyGold, 30000);
  assert.equal(f.writes.length, 0);
});

test('only the guest invitation expiry determines priority, independent of stock', async t => {
  const f = setup(t);
  f.data.inventory[0].count = 1;
  f.data.supplies = [{ food: 8010011, price: 5000, unlocked: true, goods: 30001 }];
  f.ListReceivedInvites.invites.push({ ...invite, gid: company, minutes: 720, elapsed: 3000 });
  await f.configure({ autoJoin: true, buyJoinFood: true });
  await f.tick();
  assert.deepEqual(f.writes.map(w => [w.method, w.input.host]), [['PlaceItem', company]]);
  assert.equal(f.record().spent, 0);
});

test('guest departures ignore the personal loadout and legacy consent even with a full inventory', async t => {
  for (const stock of [0, 2, 9]) {
    const f = setup(t);
    f.data.inventory = stock ? [{ id: 8010011, count: stock }, { id: 70110001, count: 1 }] : [];
    f.data.supplies = [{ food: 8010011, price: 5000, unlocked: true, goods: 30001 }];
    f.ListReceivedInvites.invites[0].minutes = 720;
    await f.configure({ autoJoin: true, autoDepart: true, dailyGold: 20000,
      dogId: 90003, foodId: 8010011, toyId: 70110001, count: 1 });
    const old = f.record();
    old.policy.buyJoinFood = true;
    fs.writeFileSync(f.file(), JSON.stringify(old));
    await f.make().tick(() => true);
    assert.deepEqual(f.writes.map(w => [w.method, w.input]), [
      ['PlaceItem', { dog: 90003, host: friend, companionTrip: invite.trip, invite: token }],
    ]);
    assert.equal(f.record().spent, 0);
    assert.equal(f.record().replenishment, undefined);
  }
});

test('guest departures recheck invitations and cannot overspend or repeat on timeout', async t => {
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
    }
    const sent = ['unconfirmed', 'budget', 'zero', 'limit'].includes(mode);
    assert.deepEqual(f.writes.map(row => row.method), sent ? ['PlaceItem'] : [], mode);
    assert.equal(f.record().spent, 0, mode);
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

test('受邀后的同行状态可以沿用邀请方启程时间，旧行程、错误宠物或时间不符不能算成功', async t => {
  for (const mode of ['matched', 'stale', 'wrong-dog', 'wrong-time', 'expired']) {
    const f = setup(t);
    f.ListReceivedInvites.invites[0].elapsed = 600;
    f.data.inventory = [];
    if (mode === 'stale') {
      f.data.serial = '23';
      f.data.trip.start = f.now - 600;
      f.data.settlement = { marker: [1] };
    }
    await f.configure({ autoJoin: true });
    f.onWrite = () => {
      f.travel(friend, mode === 'wrong-time' ? -1200 : -600);
      if (mode === 'wrong-dog') f.data.trip.roster[0].dog = 90001;
      if (mode === 'expired') f.data.trip.end = f.now - 1;
      return structuredClone(f.GetTravelInfo);
    };
    const out = await f.tick();
    assert.equal(/已接受邀请/.test(out.message), mode === 'matched', mode);
    assert.equal(f.writes.length, 1);
    assert.equal(f.record().spent, 0);
  }
});

test('受邀请求被拒绝或回执丢失后，不能改成购买个人补给或因库存变化重复加入', async t => {
  for (const mode of ['manual', 'auto', 'unknown', 'legacy']) {
    const f = setup(t);
    f.data.inventory = [];
    f.data.supplies = [{ food: pack.foodId, price: 5000, unlocked: true, goods: 30001 }];
    await f.configure({ smart: true, autoJoin: true, dailyGold: 30000, smartCount: 3 });
    f.onWrite = ['manual', 'auto'].includes(mode) ? declineDeparture : () => { throw Error('timeout'); };
    if (mode === 'manual') {
      const [{ ref }] = (await f.api.friends()).incoming;
      await f.action({ action: 'start', dogId: 90003, partner: ref });
    } else await f.tick();
    if (mode === 'legacy') {
      const record = f.record();
      Object.assign(record.holds.start, { food: pack.foodId, before: 1 });
      fs.writeFileSync(f.file(), JSON.stringify(record));
    }
    for (const delta of [30, 90, 180]) {
      f.now += delta;
      await f.make().tick(() => true);
    }
    if (mode === 'unknown' || mode === 'legacy') {
      assert.equal(f.record().stoppedStart.guest, true);
      f.data.inventory.push({ id: pack.foodId, count: 1 });
      f.now += 60;
      await f.make().tick(() => true);
    }
    assert.deepEqual(f.writes.map(x => x.method), ['PlaceItem'], mode);
    assert.equal(f.record().spent, 0);
  }
});

test('同游回执未知时保留防重，重新授权后无需库存也能按两次独立核对恢复', async t => {
  for (const smart of [false, true]) {
    const f = setup(t);
    f.data.inventory = [];
    await f.configure({ autoJoin: true, smart });
    f.onWrite = () => { throw Error('timeout'); };
    await f.tick();
    for (const delta of [30, 90, 120]) {
      f.now += delta;
      await f.make().tick(() => true);
    }
    assert.equal(f.record().stoppedStart.guest, true);
    if (!smart) {
      assert.equal(f.record().policy.autoJoin, false);
      await f.configure({ autoJoin: true });
    }
    f.now += 21600;
    f.onWrite = null;
    Object.assign(f.ListReceivedInvites.invites[0], { token: randomUUID(), trip: '130002' });
    await f.make().tick(() => true);
    f.now += 60;
    await f.make().tick(() => true);
    assert.equal(f.writes.length, 1);
    assert.equal(f.record().stoppedStart, undefined);
    f.now += 5;
    await f.make().tick(() => true);
    assert.deepEqual(f.writes.map(w => w.input.companionTrip), [invite.trip, '130002']);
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
  const offers = f.ListReceivedInvites.invites;
  f.ListReceivedInvites.invites = [];
  await f.configure({ autoJoin: true, smart: true });
  f.onWrite = () => {
    f.data.inventory.push({ id: 8010011, count: 1 });
    return { received: f.data.inventory, paid: [{ id: 1001, count: 10000 }] };
  };
  await f.tick();
  assert.equal(f.writes[0].method, 'BuyGoods');
  f.ListReceivedInvites.invites = offers;
  f.onWrite = null;
  f.now += 305;
  await f.tick();
  assert.equal(f.writes[1].input.host, friend);
  assert.equal(f.writes[1].input.food, undefined);
  assert.equal(f.calls.filter(m => m === 'ListReceivedInvites').length, 3);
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

test('智能托管零等待时先查受邀资格，空库存和有预算均不为同游付费', async t => {
  const f = setup(t);
  f.data.inventory = [];
  f.data.supplies = [{ food: 8010011, price: 10000, unlocked: true, goods: 30001, limit: 3 }];
  f.ListReceivedInvites.invites[0].minutes = 720;
  await f.configure({ smart: true, autoJoin: true, joinWaitMinutes: 0, dailyGold: 30000, buyJoinFood: true });
  const incoming = (await f.api.friends()).incoming[0];
  assert.equal(incoming.minutes, 720);
  assert.equal(incoming.available, true);
  assert.equal(incoming.topUp, undefined);
  await f.tick();
  assert.deepEqual(f.writes.map(w => [w.method, w.input]), [
    ['PlaceItem', { dog: 90003, host: friend, companionTrip: invite.trip, invite: token }],
  ]);
  assert.equal(f.record().spent, 0);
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

test('guest checks never trigger a purchase or substitute solo travel under changing constraints', async t => {
  for (const change of [
    f => { f.ListReceivedInvites.invites = []; },
    f => { f.data.supplies[0].bought = 2; },
    f => { f.data.supplies[0].price = 10000; },
    f => { f.now = Date.parse('2026-12-12T15:59:50Z') / 1000; },
    f => { f.ListReceivedInvites.invites[0].minutes = 240; },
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
    assert.ok(f.writes.every(write => write.method === 'PlaceItem' && write.input.host === friend && !write.input.food && !write.input.toy));
    assert.equal(f.record().spent, 0);
  }
});

test('a partial inventory increase after an uncertain shortfall purchase never grants another buy or departure', async t => {
  const f = setup(t);
  f.data.inventory[0].count = 1;
  f.data.supplies = [{ food: 8010011, price: 10000, unlocked: true, goods: 30001 }];
  f.ListReceivedInvites.invites[0].minutes = 720;
  await f.configure({ smart: true, autoJoin: false, smartCount: 3 });
  f.onWrite = () => { throw new Error('reply lost'); };
  await f.tick();
  assert.deepEqual(f.writes[0].input, { goods: 30001, quantity: 2 });
  assert.equal(f.record().spent, 20000);
  await f.configure({ autoJoin: true });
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

test('优先同游按剩余等待时间复查，刷新和重启不延长，超时按原行囊单独出发', async t => {
  const { createShopTravelActions } = require('../src/services/shop-travel-actions');
  for (const smart of [false, true]) {
    const f = setup(t);
    f.ListReceivedInvites.invites = [];
    await f.configure({ smart, autoDepart: true, autoJoin: true, joinWaitMinutes: 3, count: 2 });
    const loop = () => createShopTravelActions({ tick: async () => null }, f.make(), () => {}, () => f.now * 1000);
    const first = loop();
    f.now = first.nextAt() / 1000;
    const start = f.now;
    await first.tick(() => true);
    const read = () => f.calls.filter(k => k === 'ListReceivedInvites').length;
    assert.equal(read(), 1);
    assert.equal(first.nextAt(), (start + 60) * 1000);
    assert.equal(f.writes.length, 0);
    f.now += 10;
    const panel = await f.api.panel();
    assert.deepEqual(panel.travel.invitationWait, { until: start + 180, next: start + 60 });
    assert.equal(read(), 1);
    const resumed = loop();
    f.now += 2;
    await resumed.tick(() => true);
    assert.equal(read(), 1);
    for (const elapsed of [60, 120]) {
      f.now = start + elapsed;
      await resumed.tick(() => true);
      assert.equal(read(), elapsed / 60 + 1);
      assert.equal(resumed.nextAt(), (f.now + 60) * 1000);
      assert.equal(f.writes.length, 0);
    }
    f.now = start + 180;
    await resumed.tick(() => true);
    assert.equal(read(), 3);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].method, 'PlaceItem');
    assert.equal(f.writes[0].input.host, undefined);
    assert.equal(f.writes[0].input.food.count, smart ? 1 : 2);
    await f.make().tick(() => true);
    assert.equal(f.record().joinUntil, undefined);
    assert.equal(f.writes.length, 1);
  }
});

test('等待中只接指定好友，空名单和零分钟不空等，独行才使用优先食物', async t => {
  for (const mode of ['arrival', 'empty', 'now']) {
    const f = setup(t);
    const key = require('../src/services/pet-travel-access').contactKey({ owner: f.owner }, company);
    f.data.inventory.push({ id: 8010014, count: 1 });
    await f.configure({ smart: true, autoJoin: true, joinList: mode === 'empty' ? [] : [key],
      foodPriority: [8010014], joinWaitMinutes: mode === 'now' ? 0 : 5 });
    await f.tick();
    if (mode === 'arrival') {
      assert.equal(f.writes.length, 0);
      f.now += 60;
      f.ListReceivedInvites.invites.push({ ...invite, gid: company, name: '小松' });
      await f.make().tick(() => true);
    }
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].input.host, mode === 'arrival' ? company : undefined);
    assert.equal(f.writes[0].input.food?.id, mode === 'arrival' ? undefined : 8010014);
    assert.equal(f.record().spent, 0);
  }
});

test('智能同游空行囊先找邀请，只有等待超时后的个人出游按授权补购', async t => {
  for (const mode of ['received', 'wait', 'forbidden']) {
    const f = setup(t);
    f.data.inventory = [];
    f.data.supplies = [{ food: 8010011, price: 6000, unlocked: true, goods: 30001, limit: 3 }];
    f.ListReceivedInvites.invites[0].minutes = 720;
    if (mode === 'wait') f.ListReceivedInvites.invites = [];
    await f.configure({ smart: true, autoJoin: true, joinWaitMinutes: 3,
      dailyGold: 18000, buyFoodIds: mode === 'forbidden' ? [] : [8010011] });
    if (mode === 'wait') f.onWrite = (method, input) => {
      assert.equal(method, 'BuyGoods');
      f.data.inventory.push({ id: 8010011, count: input.quantity });
      return { received: [{ id: 8010011, count: input.quantity }], paid: [{ id: 1001, count: 6000 * input.quantity }] };
    };
    await f.tick();
    if (mode !== 'wait') {
      assert.deepEqual(f.writes.map(w => [w.method, w.input.host, w.input.food]), [['PlaceItem', friend, undefined]]);
      assert.equal(f.record().spent, 0);
      continue;
    }
    assert.equal(f.writes.length, 0);
    f.now += 180;
    await f.tick();
    const count = 1;
    assert.deepEqual(f.writes.map(w => w.input), [{ goods: 30001, quantity: count }]);
    assert.equal(f.record().spent, count * 6000);
    f.onWrite = null;
    f.now += 5;
    await f.make().tick(() => true);
    assert.equal(f.writes.length, 2);
    assert.equal(f.writes[1].input.host, undefined);
    assert.equal(f.writes[1].input.food.count, count);
  }
});

test('静默个人游历按开关和原授权结算、使用库存，绝不发起社交、付费补购或换岗', async t => {
  for (const mode of ['default', 'solo', 'fixed', 'noFood', 'joinOnly', 'limit']) {
    const f = setup(t);
    const smart = mode !== 'fixed' && mode !== 'joinOnly';
    if (mode === 'noFood') {
      f.data.inventory = [];
      f.data.supplies = [{ food: 8010011, price: 5000, unlocked: true, goods: 30001 }];
    }
    await f.configure({ smart, autoDepart: mode === 'fixed', quietTravel: mode !== 'default',
      autoJoin: true, autoInvite: true, rotateGuard: true, autoGive: true, buyJoinFood: true,
      autoRewards: true, dailyFragments: 99, dailyGold: 60000, joinWaitMinutes: 5 });
    f.quiet = true;
    f.calls.length = 0;
    let current = true;
    if (mode === 'limit') f.onRead = () => { current = false; };
    const run = () => f.make().tick(() => current, { quietTrip: true });
    if (mode === 'limit') await assert.rejects(run(), { code: 'COMMERCE_OWNER' });
    else await run();
    if (mode === 'default' || mode === 'joinOnly') assert.deepEqual(f.calls, []);
    assert(f.calls.every(k => ['GetTravelInfo', 'GetDogInfo', 'PlaceItem'].includes(k)), f.calls.join(','));
    assert.equal(f.writes.length, ['solo', 'fixed'].includes(mode) ? 1 : 0, mode);
    assert.equal(f.writes[0]?.input.host, undefined);
    assert.equal(f.record().spent, 0);
  }
});

test('静默结算后唤醒个人行程，不唤醒商店，也不改变日常调度期限', async t => {
  const { createShopTravelActions } = require('../src/services/shop-travel-actions');
  const f = setup(t);
  f.data.pending = { cities: [4010101] };
  await f.configure({ smart: true, quietTravel: true, autoJoin: true, autoInvite: true });
  const rare = { tick: async () => assert.fail('不应访问商店') };
  const loop = createShopTravelActions(rare, f.api, () => {}, () => f.now * 1000);
  const original = loop.nextAt();
  f.quiet = true;
  f.calls.length = 0;
  f.onWrite = method => {
    assert.equal(method, 'ClaimSettle');
    delete f.data.pending;
    return { claimed: { rewards: [{ items: [{ item: { id: 1001, count: 6 } }] }] } };
  };
  f.now = loop.nextQuietAt() / 1000;
  await loop.tickQuiet(() => true);
  assert.deepEqual(f.writes.map(w => w.method), ['ClaimSettle']);
  assert.equal(loop.nextQuietAt(), (f.now + 5) * 1000);
  f.now += 5;
  f.onWrite = null;
  await loop.tickQuiet(() => true);
  assert.deepEqual(f.writes.map(w => w.method), ['ClaimSettle', 'PlaceItem']);
  assert(f.calls.every(k => ['GetTravelInfo', 'GetDogInfo', 'ClaimSettle', 'PlaceItem'].includes(k)));
  assert.equal(loop.nextAt(), original);
  f.now += 5;
  await loop.tickQuiet(() => true);
  assert.equal(f.writes.length, 2);
  assert(loop.nextQuietAt() > f.now * 1000 + 60000);
});

test('静默行程遵守北京时间、手动暂停和重点防护，不因重启延长暂停', () => {
  const { quietDue } = require('../src/services/pet-travel-timing');
  const hours = { enabled: true, start: '23:00', end: '08:30', idleProtectionEnabled: true };
  const now = Date.parse('2026-12-20T07:00:00+08:00');
  assert.equal(quietDue(hours, now, 0, now - 1), now);
  assert.equal(quietDue(hours, now, now + 120000, now), now + 120000);
  assert.equal(quietDue({ ...hours, pauseUntil: '2026-12-20T08:00' }, now, 0, now), now + 3600000);
  assert.equal(quietDue({ ...hours, pauseUntil: '2026-12-20T09:00' }, now, 0, now), Infinity);
  assert.equal(quietDue(hours, now, 0, Infinity), Infinity);
  assert.equal(quietDue(hours, now + 5400000, 0, now), Infinity);
  assert.equal(quietDue({ ...hours, enabled: false }, now, 0, now), Infinity);
});

test('同游时限只接受 0 至 30 分钟的整数，静默授权不得由文本或数字开启', async t => {
  const f = setup(t);
  for (const joinWaitMinutes of [-1, 31, 0.5, '10', true]) await assert.rejects(f.configure({ joinWaitMinutes }), /检查自动游历/);
  for (const quietTravel of [0, 1, 'true', null]) await assert.rejects(f.configure({ quietTravel }), /检查自动游历/);
  const policy = (await f.api.panel()).policy;
  assert.equal(policy.joinWaitMinutes, 0);
  assert.equal(policy.quietTravel, false);
  assert.equal(f.writes.length, 0);
});

test('只接邀请不带库存食物，好友发出多份邀请仅派出一次', async t => {
  const f = setup(t);
  f.data.inventory.push({ id: 8010014, count: 2 });
  f.ListReceivedInvites.invites.push({ ...invite, gid: company, name: '小松', minutes: 720 });
  await f.configure({ autoJoin: true, foodPriority: [8010011, 8010014], buyJoinFood: true, dailyGold: 20000 });
  await f.tick();
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].input.food, undefined);
  assert.equal(f.writes[0].input.host, friend);
  assert.equal(f.record().spent, 0);
});

test('只接邀请未收到邀请不单独出发，按限制复查，不因设置中的时长打开额外权限', async t => {
  const f = setup(t);
  f.ListReceivedInvites.invites = [];
  await f.configure({ autoJoin: true, joinWaitMinutes: 3, quietTravel: true });
  for (let i = 0; i < 4; i++) {
    await f.make().tick(() => true);
    assert.equal(f.record().joinUntil, undefined);
    f.now += 90;
  }
  assert.equal(f.writes.length, 0);
  assert.equal(f.calls.filter(k => k === 'ListReceivedInvites').length, 2);
});

test('出游优先仅在邀请可参加时交班，跨换岗序号绑定同一邀请，不替换伙伴或降为独行', async t => {
  for (const mode of ['join', 'changed', 'removed', 'waiting']) {
    const f = setup(t);
    Object.assign(f.GetDogInfo, { capacity: 7200, protection: 1800,
      dogs: [{ id: 90001, owned: 1 }, { id: 90003, owned: 1 }] });
    const { revision, policy } = await f.api.panel();
    await f.api.configure({ revision, acceptGuardGap: true, acceptSocial: true, acceptGold: true,
      policy: { ...policy, guardPriority: [90001], dogPriority: [90001], travelFirst: true, rotateGuard: true,
        autoDepart: true, autoJoin: true, joinWaitMinutes: 5 } });
    f.onWrite = (method, input) => {
      if (method === 'WithdrawDog') { f.GetDogInfo.current = 0; return { dog: 90001 }; }
      if (method === 'DeployDog') { f.GetDogInfo.current = input.dog; return { dog: input.dog }; }
      if (method === 'PlaceItem') {
        f.travel(friend);
        f.data.trip.roster[0].dog = 90001;
        f.data.inventory[0].count--;
        return structuredClone(f.GetTravelInfo);
      }
      throw new Error('unexpected action');
    };
    if (mode === 'waiting') f.ListReceivedInvites.invites = [];
    await f.tick();
    if (mode === 'waiting') {
      assert.deepEqual(f.writes, []);
      assert.equal(f.GetDogInfo.current, 90001);
      continue;
    }
    assert.deepEqual(f.writes.map(x => x.method), ['WithdrawDog']);
    assert(!JSON.stringify(f.record()).includes(f.ListReceivedInvites.invites[0].token));
    f.now += 5;
    if (mode === 'changed') f.ListReceivedInvites.invites[0].token = randomUUID();
    if (mode === 'removed') f.ListReceivedInvites.invites = [];
    await f.tick();
    if (mode === 'join') {
      assert.deepEqual(f.writes.map(x => x.method), ['WithdrawDog', 'PlaceItem']);
      assert.equal(f.writes[1].input.dog, 90001);
      assert.ok(f.writes[1].record.holds.start.partner);
    } else {
      await f.tick();
      assert.deepEqual(f.writes.map(x => x.method), ['WithdrawDog', 'DeployDog']);
      assert.equal(f.GetDogInfo.current, 90001);
    }
  }
});
