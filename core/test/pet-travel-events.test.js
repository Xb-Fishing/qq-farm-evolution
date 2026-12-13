'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setup, friend, company, token } = require('./fixtures/travel-party');
const { observeAutomationLog } = require('../src/services/automation-observability');
const daily = require('../src/services/daily-events');
const utils = require('../src/utils/utils');

let sequence = 0;
const card = 1700001;
const stack = (id, count = 1) => ({ id, count });
const mail = kind => ({ kind, id: card, gid: friend, created: 101, message: 'synthetic-mail' });

test('incomplete, mixed or wrong quantities cannot turn a pending claim into a daily gain', t => {
  const observed = watch(t);
  const { reconcile } = require('../src/services/pet-travel-receipts');
  const reward = stack(1005, '2');
  for (const [key, reply] of [
    ['letter', { items: [reward, stack(1005, -1)] }],
    ['letter', { items: [stack(1005, Number.MAX_SAFE_INTEGER + 1)] }],
    ['settle', { claimed: { rewards: [{ items: [{ item: reward }, {}] }] } }],
    ['settle', { claimed: { rewards: [{ items: 5 }] } }],
    ['settle', { claimed: { rewards: {} } }],
    ['buy', { received: [stack(8010011, 1), {}], paid: [stack(1001, 5)] }],
    ['buy', { received: [stack(8010011, 1)], paid: [stack(1001, 4)] }],
  ]) {
    const hold = { key: 'current', at: 20, checks: 0, food: 8010011, count: 1, cost: 5, before: 1 };
    const record = { holds: { [key]: hold }, seq: 1, progress: { checked: {} }, seenLetters: [] };
    const state = { now: 21, settlementKey: hold.key, letters: [{ key: hold.key, ready: true }], foods: [] };
    assert.equal(reconcile({ record, save() {} }, state, { key, reply }), false);
    assert.equal(record.holds[key], hold);
  }
  assert.deepEqual(observed.events(), []);
  assert.deepEqual(observed.logs, []);
});

function watch(t, drop = false) {
  const account = 'travel-case-' + ++sequence;
  const original = process.env.FARM_ACCOUNT_ID;
  process.env.FARM_ACCOUNT_ID = account;
  t.after(() => {
    if (original === undefined) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = original;
  });
  const logs = [];
  t.mock.method(utils, 'log', (tag, message, meta) => {
    if (meta?.event !== 'activity_confirmed') return;
    const log = observeAutomationLog(account, tag, message, false, meta, drop ? () => false : undefined);
    assert.equal(log.meta.actionReceipt, undefined);
    logs.push({ action: meta.action, message, receipt: meta.actionReceipt });
  });
  return { account, logs, events: () => daily.readPersistedTodayEvents(account).filter(e => e.category === 'activity') };
}

function check(f, observed, action) {
  const { logs, events } = observed;
  assert.equal(f.writes.length, 1);
  assert.deepEqual(logs.map(row => row.action), [action]);
  const rows = events();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].message, logs[0].message);
  assert.equal(rows[0].id, logs[0].receipt.id);
  assert.equal(rows[0].at, logs[0].receipt.at);
  assert.doesNotMatch(JSON.stringify([logs, rows]), new RegExp([friend, company, token, 'synthetic-mail'].join('|')));
}

for (const action of ['giftCard', 'askCard', 'claimCard', 'agreeCard', 'declineCard', 'markCards', 'unlockCard']) {
  test('one confirmed postcard operation produces one anonymous daily event: ' + action, async t => {
    const f = setup(t);
    const observed = watch(t);
    if (action === 'giftCard' || action === 'askCard') {
      const gift = action === 'giftCard';
      if (gift) {
        f.GetCardBook.cards.push(stack(card, 2));
        f.GetFriendCardCounts.count = 2;
      }
      const ui = await f.api.cards({ card });
      const ref = ui.peers.find(peer => gift ? peer.give : peer.ask).ref;
      f.onWrite = () => gift ? { card: stack(card), gifts: 2 } : { requests: 0 };
      await f.action({ action, card, ref });
    } else if (action === 'unlockCard') {
      await f.configure({ dailyFragments: 10 });
      f.onWrite = (_, { id }) => { f.GetCardBook.cards.push(stack(id)); f.fragments -= 10; return {}; };
      await f.tick();
    } else if (action === 'markCards') {
      f.GetCardBook.cards.push({ ...stack(card), fresh: true });
      const ui = await f.api.cards();
      f.onWrite = (_, { ids }) => ({ ids });
      await f.action({ action, ref: ui.mark });
    } else {
      const claim = action === 'claimCard';
      if (!claim) f.GetCardBook.cards.push(stack(card, 2));
      f.GetCardInbox.messages = [mail(claim ? 1 : 2)];
      const { ref } = (await f.api.cards()).mail[0];
      f.onWrite = () => {
        f.GetCardInbox.messages = [];
        if (claim) return { card: stack(card) };
        return action === 'agreeCard' ? { card: stack(card), gifts: 2 } : {};
      };
      await f.action({ action, ref });
    }
    check(f, observed, 'travel_' + action);
    await f.make().panel();
    check(f, observed, 'travel_' + action);
  });
}

test('delayed duplicate postcard waits for the exact mail to leave before crediting fragments', async t => {
  const f = setup(t);
  const observed = watch(t);
  await f.configure({ autoReceive: true });
  f.GetCardBook.cards = [stack(card)];
  f.GetCardInbox.messages = [mail(1)];
  f.onWrite = () => ({ card: stack(card), rewards: [stack(1010, 8)] });
  assert.equal((await f.tick()).pending, true);
  assert.deepEqual(observed.events(), []);
  f.GetCardInbox.messages = [];
  f.now += 35;
  await f.make().tick(() => true);
  check(f, observed, 'travel_fragments');
  assert.match(observed.events()[0].message, /碎片/);
});

for (const join of [false, true]) {
  test('sending and accepting a verified invitation are separate actions ' + join, async t => {
    const f = setup(t);
    const observed = watch(t);
    if (!join) f.travel();
    await f.configure(join ? { autoJoin: true } : { autoInvite: true });
    await f.tick();
    check(f, observed, join ? 'travel_join' : 'travel_invite');
  });
}

test('a lost append is restored to the owning account exactly once with no extra game request', async t => {
  const f = setup(t);
  const observed = watch(t, true);
  f.GetCardInbox.messages = [mail(1)];
  const { ref } = (await f.api.cards()).mail[0];
  f.onWrite = () => ({ card: stack(card) });
  await f.action({ action: 'claimCard', ref });
  const bytes = fs.readFileSync(f.file());
  const traffic = f.calls.length;
  assert.equal(observed.logs.length, 1);
  assert.deepEqual(observed.events(), []);
  f.owner = 'other';
  await f.make().tick(() => true);
  assert.deepEqual(observed.events(), []);
  f.owner = 'one';
  await f.make().tick(() => true);
  check(f, observed, 'travel_claimCard');
  fs.writeFileSync(f.file(), bytes);
  await f.make().tick(() => true);
  check(f, observed, 'travel_claimCard');
  assert.equal(f.calls.length, traffic);
  assert.equal(f.record().pendingEvents, undefined);
});

test('stale acknowledgements and invalid or unrelated journal entries produce no new activity', async t => {
  const f = setup(t);
  const observed = watch(t, true);
  f.GetCardBook.cards.push({ ...stack(card), fresh: true });
  const ui = await f.api.cards();
  f.onWrite = (_, { ids }) => ({ ids });
  await f.action({ action: 'markCards', ref: ui.mark });
  const record = f.record();
  assert.equal(record.pendingEvents?.length, 1);
  const [receipt] = record.pendingEvents;
  record.pendingEvents = [null, { ...receipt, at: receipt.at - 86400000 }, { ...receipt, at: receipt.at + 86400000 },
    { ...receipt, action: 'dog_feed' }, { ...receipt, action: 'unknown' }, { ...receipt, id: 'invalid' }];
  fs.writeFileSync(f.file(), JSON.stringify(record));
  await f.make().tick(() => true);
  assert.equal(f.record().pendingEvents, undefined);
  assert.deepEqual(observed.events(), []);
  assert.equal(f.writes.length, 1);
});

for (const mode of ['unknown', 'rejected', 'unsent', 'other', 'mismatch']) {
  test('postcard ' + mode + ' cannot add an activity event', async t => {
    const f = setup(t);
    const observed = watch(t);
    f.GetCardInbox.messages = [mail(1)];
    const { ref } = (await f.api.cards()).mail[0];
    f.onWrite = () => {
      if (mode === 'unknown') throw new Error('transport failure');
      if (mode === 'rejected') throw Object.assign(new Error('declined'), { isServerBusinessError: true, serverErrorCode: 10 });
      if (mode === 'unsent') throw Object.assign(new Error('not sent'), { isLocalRequestRejection: true, outcome: 'not_sent' });
      if (mode === 'other') f.owner = 'other';
      return { card: stack(mode === 'mismatch' ? card + 1 : card) };
    };
    if (mode === 'other') await assert.rejects(f.action({ action: 'claimCard', ref }), { code: 'COMMERCE_OWNER' });
    else await f.action({ action: 'claimCard', ref });
    f.now += 190;
    await f.make().tick(() => true);
    assert.deepEqual(observed.logs, []);
    assert.deepEqual(observed.events(), []);
    assert.equal(f.writes.length, 1);
  });
}

for (const stockFirst of [false, true]) {
  test('starter status and inventory can settle separately without repeating the claim, stock first ' + stockFirst, async t => {
    const f = setup(t);
    const observed = watch(t);
    f.data.starter = { pending: true };
    f.onWrite = () => {
      if (stockFirst) f.data.inventory[0].count++;
      else delete f.data.starter;
      return {};
    };
    const result = await f.action({ action: 'initial' });
    assert.deepEqual(observed.events(), []);
    assert.equal(result.travel.canInitial, false);
    assert.equal(result.travel.canBuy, false);
    assert.equal(result.travel.canStart, false);
    assert.ok(f.record().holds.initial);
    f.now += 35;
    if (stockFirst) delete f.data.starter;
    else f.data.inventory[0].count++;
    await f.make().panel();
    await f.make().panel();
    check(f, observed, 'travel_initial');
    assert.equal(f.record().holds.initial, undefined);
  });
}

test('a dropped event that still fits the daily window is recovered once at the limit', async t => {
  const f = setup(t);
  const observed = watch(t, true);
  let time = f.now * 1000;
  t.mock.method(Date, 'now', () => time);
  f.GetCardInbox.messages = [mail(1)];
  const { ref } = (await f.api.cards()).mail[0];
  f.onWrite = () => ({ card: stack(card) });
  await f.action({ action: 'claimCard', ref });
  assert.deepEqual(observed.events(), []);
  for (let i = 1; i < daily.MAX_EVENTS; i++) {
    time++;
    assert.equal(daily.recordAutomationEvent(observed.account, 'task', 'verified'), true);
  }
  const calls = f.calls.length;
  await f.make().tick(() => true);
  await f.make().tick(() => true);
  assert.equal(f.calls.length, calls);
  check(f, observed, 'travel_claimCard');
  assert.equal(daily.readPersistedTodayEvents(observed.account).length, daily.MAX_EVENTS);
});

for (const newer of [daily.MAX_EVENTS - 1, daily.MAX_EVENTS, daily.MAX_EVENTS + 1]) {
  test('restoring an appended event behind ' + newer + ' more events never appends it twice', async t => {
    const f = setup(t);
    const observed = watch(t);
    let time = f.now * 1000;
    t.mock.method(Date, 'now', () => time);
    f.GetCardInbox.messages = [mail(1)];
    const { ref } = (await f.api.cards()).mail[0];
    f.onWrite = () => ({ card: stack(card) });
    await f.action({ action: 'claimCard', ref });
    check(f, observed, 'travel_claimCard');
    const snapshot = fs.readFileSync(f.file());
    const { getDataFile } = require('../src/config/runtime-paths');
    const file = getDataFile(`automation-actions-${observed.account}-${daily.todayKey()}.jsonl`);
    for (let i = 0; i < newer; i++) {
      time++;
      assert.equal(daily.recordAutomationEvent(observed.account, 'task', 'verified'), true);
    }
    const committed = fs.readFileSync(file);
    const calls = f.calls.length;
    for (let i = 0; i < 2; i++) {
      fs.writeFileSync(f.file(), snapshot);
      await f.make().tick(() => true);
      assert.equal(f.record().pendingEvents, undefined);
      assert.equal(fs.statSync(file).size, committed.length);
      assert.ok(fs.readFileSync(file).equals(committed));
    }
    assert.equal(f.calls.length, calls);
    assert.equal(f.writes.length, 1);
    assert.equal(observed.logs.length, 1);
  });
}

for (const kind of ['decline', 'fragments', 'invite', 'initial', 'start']) {
  for (const nextDay of [false, true]) {
    test('delayed ' + kind + ' keeps the original acknowledgement day after restart, next day ' + nextDay, async t => {
      const f = setup(t);
      const observed = watch(t);
      f.now = Date.parse('2026-12-12T15:58:00Z') / 1000;
      t.mock.method(Date, 'now', () => f.now * 1000);
      const acknowledgedAt = Date.now();
      if (kind === 'initial' || kind === 'start') {
        const initial = kind === 'initial';
        if (initial) f.data.starter = { pending: true };
        f.onWrite = () => {
          f.onRead = method => { if (method === 'GetTravelInfo') throw new Error('late read'); };
          return {};
        };
        await f.action(initial ? { action: kind } : { action: kind, dogId: 90003, foodId: 8010011, count: 1, toyId: 0 });
        f.onRead = null;
        if (initial) {
          delete f.data.starter;
          f.data.inventory[0].count++;
        } else f.travel();
      } else if (kind === 'invite') {
        f.travel();
        await f.configure({ autoInvite: true });
        f.onWrite = () => ({});
        assert.equal((await f.tick()).pending, true);
        f.ListSentInvites.friends.forEach(row => { row.sent = 1; });
      } else {
        const fragments = kind === 'fragments';
        f.GetCardBook.cards = [stack(card, fragments ? 1 : 2)];
        f.GetCardInbox.messages = [mail(fragments ? 1 : 2)];
        const { ref } = (await f.api.cards()).mail[0];
        f.onWrite = () => fragments ? { card: stack(card), rewards: [stack(1010, 8)] } : {};
        assert.equal((await f.action({ action: fragments ? 'claimCard' : 'declineCard', ref })).pending, true);
        f.GetCardInbox.messages = [];
      }
      assert.deepEqual(observed.events(), []);
      f.now += nextDay ? 135 : 95;
      await f.make().panel();
      await f.make().panel();
      assert.equal(f.writes.length, 1);
      if (nextDay) {
        assert.deepEqual(observed.events(), []);
        assert.deepEqual(observed.logs, []);
      } else {
        check(f, observed, kind === 'decline' ? 'travel_declineCard' : 'travel_' + kind);
        assert.equal(observed.events()[0].at, acknowledgedAt);
      }
    });
  }
}
