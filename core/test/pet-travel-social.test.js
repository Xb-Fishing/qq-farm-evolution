'use strict';

const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, friend, company, token, invite } = require('./fixtures/travel-party');
const { rpc, type } = require('../src/services/shop-travel-rpc');

const pack = { action: 'start', foodId: 8010011, count: 1, dogId: 90003, toyId: 0 };
const privateData = new RegExp([friend, company, token, 'outgoing_example_code', invite.trip].join('|'));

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
