'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
function under(dir, ...parts) {
  const resolved = path.resolve(dir, ...parts);
  assert.ok(resolved.startsWith(dir + path.sep));
  return resolved;
}
const root = fs.mkdtempSync(under(fs.realpathSync(os.tmpdir()), 'travel-reward-'));
process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { force: true, recursive: true }));

const { createPetTravel } = require('../src/services/pet-travel');
const { createShopTravelActions } = require('../src/services/shop-travel-actions');
const { rpc, type } = require('../src/services/shop-travel-rpc');
const { observeAutomationLog } = require('../src/services/automation-observability');
const { getItemImageById } = require('../src/config/gameConfig');
const utils = require('../src/utils/utils');
const logger = utils.log;
test.afterEach(() => { utils.log = logger; });
const season = 2026122501;
const base = 2026122500;
const item = (count = 5, id = 1002) => ({ id, count });
const direct = (ids = [1, 2]) => ({ id: season, command: 76, rewards: { ids, items: [item(ids.length * 5)] } });
const cards = [140101011, 140101012, 1700001, 1700002, 1700003, 1700004, 140101021, 140101022, 1700005, 1700006];

function setup(_t, n = 0) {
  const now = 1797057000;
  const child = { info: { id: season, group: base, status: 1, starts: now - 800, ends: now + 86400 },
    pass: { kind: 2, level: 2, score: '0', tiers: [
      { id: 1, state: 2, free: [item()] }, { id: 2, state: 2, free: [item()] },
      { id: 3, state: 1, free: [item(10)] }, { id: 4, state: 2, free: [] },
    ] } };
  const group = { info: { id: base }, children: [child] };
  const album = { albums: [{ book: 1, claimed: [] }], cards: cards.slice(0, n).map(id => ({ id, count: '1' })) };
  const f = { now, child, group, groups: [group], album, account: 'unit', socket: {}, valid: true,
    reads: [], writes: [], events: [], data: { trip: { owned: [{ dog: 90002 }], roster: [] }, inventory: [item(1, 8010011)] },
    dir: fs.mkdtempSync(under(root, 'case-')) };
  utils.log = (tag, message, meta) => observeAutomationLog('', tag, message, false, meta, (...event) => f.events.push(event));
  f.file = () => under(f.dir, 'game-actions', `${f.account}.travel.json`);
  f.record = () => JSON.parse(fs.readFileSync(f.file(), 'utf8'));
  f.owner = () => {
    const connection = f.socket;
    const account = f.account;
    return { account, connection, key: account, valid: () => f.valid && connection === f.socket && account === f.account };
  };
  f.result = method => method === 'Operate' ? direct() : { album: { book: 1, claimed: [1] }, items: [item(200)] };
  const send = async (method, input) => {
    const queries = {
      GetTravelInfo: { data: f.data }, GetDogInfo: { current: 0 }, GetCardBook: f.album,
      List: { groups: f.groups }, GetMap: { cities: [] }, GetDiaries: { entries: [] },
    };
    if (Object.hasOwn(queries, method)) {
      f.reads.push(method);
      await f.onRead?.(method);
      return structuredClone(queries[method]);
    }
    f.writes.push({ method, input, held: structuredClone(f.record().holds) });
    return f.result(method, input);
  };
  f.make = () => createPetTravel({ rpc: send, now: () => f.now * 1000, ownership: f.owner, dir: f.dir,
    gold: () => ({ known: true, amount: '100000' }) });
  f.api = f.make();
  f.configure = async (options = {}) => {
    const { revision, policy } = await f.api.panel();
    return f.api.configure({ revision, policy: { ...policy, ...options } });
  };
  f.claim = async (action = 'pass') => {
    const { travel } = await f.api.panel();
    assert.ok(travel.progress[action], 'the panel must expose a personal reward state');
    return f.api.action({ action, stamp: travel.stamp });
  };
  return f;
}

test('the activity registry recognizes both current nodes without treating visibility as permission', () => {
  const activity = require('../src/services/activity');
  assert.equal(activity.TRAVEL_PASS_ROOT_ACTIVITY_ID, base);
  assert.equal(activity.TRAVEL_PASS_ACTIVITY_ID, season);
  const codec = type('SeasonList');
  const wire = codec.encode(codec.fromObject({ groups: [{ info: { id: base }, children: [
    { info: { id: season, group: base }, pass: { kind: 2, tiers: [{ id: 1, state: 2, free: [item()] }] } },
  ] }] })).finish();
  assert.equal(codec.decode(wire).groups[0].children[0].pass.tiers[0].free[0].count.toString(), '5');
});

test('manual free pass rechecks the server group, persists the exact batch and records one positive event', async t => {
  const f = setup(t);
  f.child.pass.tiers[2].free.push(item(1, 1008));
  const { travel, policy } = await f.api.panel();
  assert.equal(policy.autoRewards, false);
  assert.equal(travel.progress.passReady, 2);
  assert.deepEqual(travel.progress.pass.tiers.map(r => r.status), ['ready', 'ready', 'locked', 'unavailable']);
  assert.equal(travel.progress.pass.score, '0');
  assert.equal(travel.progress.pass.tiers[0].rewards[0].name, '点券');
  assert.equal(travel.progress.pass.tiers[0].rewards[0].image, getItemImageById(1002));
  assert.equal(travel.progress.pass.tiers[2].rewards[1].image, '/game-config/seed_images_named/1008_ranch_pinecone.png');
  const result = await f.api.action({ action: 'pass', stamp: travel.stamp });
  assert.equal(f.reads.filter(k => k === 'List').length, 2);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].input, { id: season, command: 76 });
  assert.deepEqual(f.writes[0].held.pass.ids, [1, 2]);
  assert.equal(result.travel.progress.passReady, 0);
  assert.deepEqual(result.travel.progress.pass.tiers.slice(0, 2).map(row => row.status), ['claimed', 'claimed']);
  assert.equal(result.travel.recent.rewards[0].count, '10');
  assert.equal(f.events.length, 1);
  assert.match(f.events[0][2], /川蜀纪行/);
  await assert.rejects(f.api.action({ action: 'pass', stamp: travel.stamp }), /变化/);
  f.api = f.make();
  assert.equal((await f.claim()).failed, true);
  assert.equal(f.writes.length, 1);
  assert.equal(f.events.length, 1);
});

test('the album counts unique owned cards, only selects the first met target and preserves a large amount', async t => {
  const f = setup(t, 10);
  f.album.cards.push(...f.album.cards, { id: 999, count: 2 });
  f.result = () => ({ album: { book: 1, claimed: [1] }, items: [item('9007199254740993')] });
  const first = await f.claim('album');
  assert.equal(first.travel.progress.cards, 10);
  assert.equal(first.travel.progress.bookReady, 1);
  assert.equal(first.travel.recent.rewards[0].count, '9007199254740993');
  assert.deepEqual(f.writes[0].input, { book: 1, reward: 1 });
  assert.deepEqual(f.writes[0].held.album.ids, [1]);
  f.result = () => ({ album: { book: 1, claimed: [1, 2] }, items: [item(200)] });
  await f.claim('album');
  assert.deepEqual(f.writes.map(r => r.input.reward), [1, 2]);
  assert.equal(f.events.length, 2);
  assert.match(f.events[0][2], /图册/);
  assert.equal(f.events[0][1], 'activity');
});

test('invalid or changing personal tiers, connection, activity window and extra user selectors cannot authorize a write', async t => {
  const f = setup(t);
  const { travel } = await f.api.panel();
  assert.ok(travel.progress.pass?.tiers.length);
  await assert.rejects(f.api.action({ action: 'pass', stamp: travel.stamp, id: 1 }), /免费/);
  f.socket = {};
  await assert.rejects(f.api.action({ action: 'pass', stamp: travel.stamp }), /变化/);
  f.onRead = k => { if (k === 'List') f.now = f.child.info.ends - 30; };
  assert.equal((await f.claim()).failed, true);
  assert.equal(f.writes.length, 0);
  assert.equal(f.events.length, 0);
  for (const change of [
    x => { x.child.info.group++; }, x => { x.child.info.starts = x.now + 1; },
    x => { x.child.info.ends = x.now; }, x => { x.child.info.status = 0; },
    x => { x.child.pass.kind = 1; }, x => { x.child.pass.tiers[0].claimed = true; },
    x => { x.child.pass.tiers[0].free = [item(50)]; }, x => { x.child.pass.tiers.push(x.child.pass.tiers[0]); },
    x => { x.child.pass.tiers[1].free = [item(0)]; }, x => { x.groups.push(x.group); },
    x => { x.group.children.push(x.child); }, x => { x.child.pass.tiers[0].state = true; },
    x => { delete x.child.pass; }, x => { x.groups.length = 0; },
  ]) {
    const x = setup(t);
    const { stamp } = (await x.api.panel()).travel;
    change(x);
    assert.equal((await x.api.action({ action: 'pass', stamp })).failed, true);
    assert.equal(x.writes.length, 0);
  }
});

test('partial free claim retains missing targets through stale reads, errors, reload and a new tier', async t => {
  const f = setup(t);
  f.result = () => direct([1]);
  const first = await f.claim();
  assert.equal(first.pending, true);
  assert.deepEqual(f.record().holds.pass.ids, [2]);
  assert.deepEqual(f.record().finished.pass, [1]);
  assert.equal(f.events.length, 1);
  f.child.pass.tiers[2].state = 2;
  for (const delta of [90, 120, 1801]) {
    f.now += delta;
    f.api = f.make();
    f.onRead = k => { if (k === 'List' && delta !== 120) throw new Error('offline'); };
    const view = await f.api.panel();
    assert.equal(view.travel.progress.passReady, 0);
    assert.deepEqual(f.record().holds.pass.ids, [2]);
    assert.deepEqual(f.record().finished.pass, [1]);
    assert.equal(await f.api.tick(() => true), null);
  }
  f.onRead = null;
  f.child.pass.tiers[0].claimed = f.child.pass.tiers[1].claimed = true;
  f.now += 61;
  const real = await f.api.panel();
  assert.equal(real.travel.progress.passReady, 1);
  assert.equal(f.record().holds.pass, undefined);
  assert.equal(f.events.length, 1);
  assert.equal(f.writes.length, 1);
});

test('timeout, empty, unrelated, duplicate, invalid and mismatched receipts never credit or replay', async t => {
  for (const reply of [null, {}, { ...direct(), command: 1 }, { ...direct(), id: base }, direct([1, 1]), direct([1, 3]),
    { ...direct(), rewards: { ids: [1, 2], items: [] } }, { ...direct(), rewards: { ids: [1, 2], items: [item(9)] } },
    { ...direct(), rewards: { ids: [1, 2], items: [item(10, 1001)] } }]) {
    const f = setup(t);
    await f.configure({ autoRewards: true });
    f.result = () => { if (!reply) throw new Error('timeout'); return reply; };
    const first = await f.api.tick(() => true);
    assert.equal(first?.pending, true);
    for (const elapsed of [31, 126, 1801, 7200]) {
      f.now += elapsed;
      await f.make().tick(() => true);
    }
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.record().holds.pass.ids, [1, 2]);
    assert.deepEqual(f.record().finished.pass, []);
    assert.equal(f.events.length, 0);
  }
});

test('album uncertainty is independent of the pass, and a confirmed later observation is not new income', async t => {
  const f = setup(t, 5);
  await f.configure({ autoRewards: true });
  f.result = () => ({ album: { book: 2, claimed: [1] }, items: [item()] });
  assert.equal((await f.api.tick(() => true))?.pending, true);
  assert.deepEqual(f.record().holds.album.ids, [1]);
  f.result = () => direct();
  f.now += 30;
  await f.make().tick(() => true);
  assert.deepEqual(f.writes.map(r => r.method), ['ClaimBookProgressReward', 'Operate']);
  assert.equal(f.events.length, 1);
  f.album.albums[0].claimed.push(1);
  f.now += 1801;
  await f.make().tick(() => true);
  assert.deepEqual(f.record().holds, {});
  assert.equal(f.events.length, 1);
});

test('old policies stay off, explicit free-only settings wake the existing timer without buying or departing', async t => {
  const f = setup(t);
  const initial = await f.api.panel();
  const legacy = f.record();
  delete legacy.policy.autoRewards;
  fs.writeFileSync(f.file(), JSON.stringify(legacy));
  assert.equal((await f.make().panel()).policy.autoRewards, false);
  await assert.rejects(f.configure({ autoRewards: 'yes' }), /检查/);
  const logs = [];
  const now = () => f.now * 1000;
  const timer = createShopTravelActions({ tick: async () => null }, f.make(), (...args) => logs.push(args), now, f.owner);
  f.now += 2;
  await timer.tick(() => true);
  assert.equal(timer.nextAt(), Infinity);
  const policy = { ...initial.policy, autoRewards: true };
  await timer.invoke('setPetTravelPolicy', { policy, revision: initial.revision });
  assert.equal(timer.nextAt(), now() + 1000);
  f.now++;
  await timer.tick(() => false);
  assert.equal(f.writes.length, 0);
  f.now += 5;
  await timer.tick(() => true);
  assert.equal(f.events.length, 1);
  assert.equal(logs.length, 1);
  assert.equal(observeAutomationLog('', ...logs[0].slice(0, 2), false, logs[0][2], () => assert.fail('duplicate')).meta.event, 'pet_travel');
  f.now += 5;
  await timer.tick(() => true);
  assert.deepEqual(f.writes.map(r => r.method), ['Operate']);
  assert.equal(f.record().spent, 0);
  const off = await f.configure({ autoRewards: false });
  assert.equal(off.policy.autoRewards, false);
  assert.equal(await f.make().tick(() => true), null);
});

test('an explicit refusal pauses the same reward, a local unsent response grants no credit', async t => {
  for (const rejected of [true, false]) {
    const f = setup(t);
    f.result = () => { throw Object.assign(new Error('refused'), rejected
      ? { isServerBusinessError: true, serverErrorCode: 1000026 } : { isLocalRequestRejection: true, outcome: 'not_sent' }); };
    const result = await f.claim();
    assert.equal(result.failed, true);
    assert.deepEqual(f.record().holds, {});
    assert.equal(f.events.length, 0);
    if (rejected) {
      assert.equal(result.travel.progress.pass.status, 'cooldown');
      assert.equal((await f.claim()).failed, true);
      assert.equal(f.writes.length, 1);
    }
  }
});

test('a source failure is different from an absent season, an empty album and a zero score', async t => {
  const f = setup(t);
  const first = await f.api.panel();
  assert.equal(first.travel.progress.cards, 0);
  assert.equal(first.travel.progress.pass?.score, '0');
  delete f.child.pass.score;
  delete f.child.pass.level;
  f.now += 61;
  const omitted = (await f.api.panel()).travel.progress;
  assert.equal(omitted.pass.score, null);
  assert.equal(omitted.level, null);
  f.onRead = key => { if (['List', 'GetCardBook'].includes(key)) throw new Error('no response'); };
  f.now += 61;
  const failed = (await f.api.panel()).travel.progress;
  assert.equal(failed.pass.status, 'error');
  assert.equal(failed.album.status, 'error');
  assert.equal(failed.cards, null);
  assert.equal(failed.passReady + failed.bookReady, 0);
  f.groups = [];
  f.onRead = null;
  f.album.albums = [];
  f.now += 61;
  const absent = (await f.api.panel()).travel.progress;
  assert.equal(absent.pass.status, 'unlisted');
  assert.equal(absent.album.status, 'unavailable');
  assert.equal(absent.cards, null);
});

test('the wire adapter keeps the known free claim selector and rejects a paid selector locally', async () => {
  await rpc('Operate', { id: season, command: 76 }, async (_, method, bytes) => {
    assert.equal(method, 'Operate');
    const input = type('FreeClaim').decode(bytes);
    assert.equal(Number(input.id), season);
    assert.equal(Number(input.command), 76);
    return { body: type('PassReceipt').encode(type('PassReceipt').fromObject(direct())).finish() };
  });
  await assert.rejects(rpc('Operate', { id: season, command: 75 }, () => assert.fail('not free')), /不支持/);
});

test('only unambiguous free batches can proceed, including on the very first read', async t => {
  for (const bad of [true, [], -1, '2.0', undefined, 9]) {
    const f = setup(t);
    f.child.pass.tiers[0].state = bad;
    const initial = await f.api.panel();
    assert.equal(initial.travel.progress.passReady, 0);
    await f.configure({ autoRewards: true });
    await f.make().tick(() => true);
    assert.equal(f.writes.length, 0);
  }
});

test('free-only policy checks an open pass before the starter pack without touching the pack, album or map', async t => {
  const f = setup(t, 10);
  f.data.starter = { pending: true, items: [item()] };
  await f.configure({ autoRewards: true });
  assert.equal(f.reads.includes('GetCardBook'), false);
  assert.equal(f.reads.includes('GetMap'), false);
  const result = await f.api.tick(() => true);
  assert.ok(result?.attempted);
  assert.deepEqual(f.writes.map(r => r.method), ['Operate']);
  assert.equal(result.travel.progress.album.status, 'starter');
  assert.equal(f.record().spent, 0);
  assert.equal(f.events.length, 1);
});

test('account loss during recheck cannot write and a late success cannot clear the original declaration', async t => {
  const f = setup(t);
  await f.configure({ autoRewards: true });
  assert.equal(f.record().policy.autoRewards, true);
  f.onRead = method => { if (method === 'List') f.socket = {}; };
  await assert.rejects(f.api.tick(() => true), /变化/);
  assert.equal(f.writes.length, 0);
  f.onRead = null;
  f.result = () => { f.socket = {}; return direct(); };
  await assert.rejects(f.api.tick(() => true), /变化/);
  assert.deepEqual(f.record().holds.pass.ids, [1, 2]);
  assert.equal(f.events.length, 0);
  f.now += 2000;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  assert.equal(f.events.length, 0);
});

test('manual submission and policy changes cannot race an automatic claim, even across service instances', async t => {
  const f = setup(t);
  const settings = await f.configure({ autoRewards: true });
  assert.equal(settings.policy.autoRewards, true);
  const { stamp } = (await f.api.panel()).travel;
  let release;
  f.result = () => new Promise(resolve => { release = resolve; });
  const first = f.api.tick(() => true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.writes.length, 1);
  try {
    await assert.rejects(f.make().action({ action: 'pass', stamp }), { code: 'COMMERCE_BUSY' });
    await assert.rejects(f.make().configure({ ...settings, policy: { ...settings.policy, autoRewards: false } }), { code: 'COMMERCE_BUSY' });
  } finally {
    release(direct());
    await first;
  }
  assert.equal(f.events.length, 1);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.record().holds, {});
});

test('duplicate albums, invalid counts and lost card eligibility do not submit the old target', async t => {
  for (const change of [
    x => { x.album.albums.push(x.album.albums[0]); }, x => { x.album.cards.pop(); },
    x => { x.album.albums[0].claimed = [1]; }, x => { x.album.cards[0].count = 'invalid'; },
    x => { x.album.albums[0].claimed = [true]; }, x => { x.album.albums[0].book = 2; },
  ]) {
    const x = setup(t, 5);
    const { travel } = await x.api.panel();
    assert.equal(travel.progress.album?.status, 'available');
    change(x);
    const result = await x.api.action({ action: 'album', stamp: travel.stamp });
    assert.equal(result.failed, true);
    assert.equal(x.writes.length + x.events.length, 0);
  }
});

test('a settings revision belongs to the original connection and a canceled task cannot submit', async t => {
  const f = setup(t);
  const first = await f.api.panel();
  assert.equal(first.policy.autoRewards, false);
  f.socket = {};
  await assert.rejects(f.api.configure({ revision: first.revision, policy: { ...first.policy, autoRewards: true } }), /变化/);
  await f.configure({ autoRewards: true });
  let current = true;
  f.onRead = key => { if (key === 'List') current = false; };
  await assert.rejects(f.api.tick(() => current), /变化/);
  assert.equal(f.writes.length + f.events.length, 0);
});

test('a different socket within the read window rechecks personal eligibility, including a previous read failure', async t => {
  const f = setup(t, 5);
  const first = await f.api.panel();
  assert.equal(first.policy.autoRewards, false);
  assert.equal(first.travel.progress.passReady, 2);
  assert.equal(first.travel.progress.bookReady, 1);
  f.child.pass.tiers[0].claimed = f.child.pass.tiers[1].claimed = true;
  f.album.albums[0].claimed = [1];
  await f.api.panel();
  assert.equal(f.reads.filter(method => method === 'List').length, 1);
  f.socket = {};
  f.onRead = method => { if (method === 'List') throw new Error('read failed'); };
  const after = await f.api.panel();
  assert.equal(after.travel.progress.bookReady, 0);
  assert.equal(after.travel.progress.pass.status, 'error');
  f.socket = {};
  f.onRead = null;
  const latest = await f.api.panel();
  assert.equal(latest.travel.progress.pass.status, 'available');
  assert.equal(latest.travel.progress.passReady, 0);
  assert.equal(f.reads.filter(method => method === 'List').length, 3);
  assert.equal(f.writes.length + f.events.length, 0);
});

test('a book reply with additional new tiers cannot attribute the entire gain to one milestone', async t => {
  const f = setup(t, 5);
  f.result = () => ({ album: { book: 1, claimed: [1, 2] }, items: [item(400)] });
  const outcome = await f.claim('album');
  assert.equal(outcome.pending, true);
  assert.equal(f.events.length, 0);
  assert.deepEqual(f.record().holds.album.ids, [1]);
  f.now += 61;
  f.album.albums[0].claimed = [1];
  await f.make().panel();
  assert.equal(f.record().holds.album, undefined);
  assert.equal(f.events.length, 0);
});

test('a verified free receipt survives a stale list without replaying the whole batch', async t => {
  const f = setup(t);
  await f.claim();
  f.api = f.make();
  f.now += 65;
  const stale = (await f.api.panel()).travel.progress;
  assert.deepEqual(stale.pass.tiers.slice(0, 2).map(row => row.status), ['claimed', 'claimed']);
  assert.equal(stale.passReady, 0);
  f.child.pass.tiers[2].state = 2;
  f.now += 65;
  const mixed = (await f.api.panel()).travel.progress;
  assert.equal(mixed.pass.status, 'syncing');
  assert.equal(mixed.passReady, 0);
  assert.equal((await f.claim()).failed, true);
  assert.equal(f.writes.length, 1);
  assert.equal(f.events.length, 1);
  f.child.pass.tiers[0].claimed = f.child.pass.tiers[1].claimed = true;
  f.now += 65;
  const fresh = (await f.api.panel()).travel.progress;
  assert.equal(fresh.pass.status, 'available');
  assert.equal(fresh.passReady, 1);
});

test('a stale album never downgrades a confirmed milestone and later targets remain selectable', async t => {
  const f = setup(t, 10);
  await f.claim('album');
  f.now += 61;
  const { progress } = (await f.make().panel()).travel;
  assert.deepEqual(progress.album.tiers.slice(0, 2).map(row => row.status), ['claimed', 'ready']);
  assert.equal(progress.bookReady, 1);
  assert.equal(f.writes.length, 1);
});

test('a free-only worker wakes for an opening inside the normal read interval and rechecks eligibility', async t => {
  const { createShopTravelActions } = require('../src/services/shop-travel-actions');
  const f = setup(t);
  const opens = f.now + 90;
  f.child.info.starts = opens;
  f.child.info.ends = opens + 480;
  await f.configure({ autoRewards: true });
  const loop = createShopTravelActions({ tick: async () => null }, f.api, () => {}, () => f.now * 1000);
  f.now += 2;
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), opens * 1000);
  const reads = f.reads.length;
  f.now = opens - 1;
  await loop.tick(() => true);
  assert.equal(f.reads.length, reads);
  assert.equal(f.writes.length, 0);
  f.now = opens;
  await loop.tick(() => true);
  assert.deepEqual(f.writes.map(row => row.method), ['Operate']);
  assert.equal(f.events.length, 1);
  assert.equal(f.record().spent, 0);
});

test('an uncertain free claim is checked again before the quiet interval without repeating a write', async t => {
  const f = setup(t);
  await f.configure({ autoRewards: true });
  f.result = () => { throw new Error('lost response'); };
  const result = await f.api.tick(() => true);
  assert.equal(result.pending, true);
  f.child.pass.tiers[0].claimed = f.child.pass.tiers[1].claimed = true;
  const calls = f.reads.length;
  f.now += 15;
  await f.api.tick(() => true);
  assert.equal(f.reads.slice(calls).includes('List'), false);
  f.now += 60;
  await f.make().tick(() => true);
  assert.equal(f.record().holds.pass, undefined);
  assert.equal(f.writes.length, 1);
  assert.equal(f.events.length, 0);
});

test('unlocked pass benefits share the zero-cost batch, including a tier with the free side already claimed', async t => {
  const f = setup(t);
  f.child.pass.unlocked = true;
  Object.assign(f.child.pass.tiers[0], { bonus: [item(2, 1008)], claimed: true });
  Object.assign(f.child.pass.tiers[1], { bonus: [item(3, 1008)] });
  f.result = () => ({ id: season, command: 76, rewards: { ids: [1, 2], items: [item(5, 1008), item(5)] } });
  await f.configure({ autoRewards: true });
  const before = (await f.api.panel()).travel.progress;
  assert.equal(before.passReady, 2);
  assert.equal(before.pass.bonusReady, 2);
  const out = await f.api.tick(() => true);
  assert.equal(out.pending, false);
  assert.equal(out.travel.progress.pass.bonusReady, 0);
  assert.deepEqual(f.record().finished.bonus, [1, 2]);
  assert.equal(f.events.length, 1);
  assert.match(f.events[0][2], /免费档和进阶档/);
  assert.deepEqual(f.writes.map(w => w.input), [{ id: season, command: 76 }]);
  f.now += 61;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
});

test('locked premium items remain visible without changing the free receipt or permitting purchases', async t => {
  const f = setup(t);
  f.child.pass.tiers[0].bonus = [item(30, 1008)];
  const model = (await f.api.panel()).travel.progress.pass;
  assert.equal(model.bonusReady, 0);
  assert.equal(model.tiers[0].bonusStatus, 'restricted');
  assert.equal(model.tiers[0].bonus[0].count, '30');
  assert.equal((await f.claim()).pending, false);
  assert.deepEqual(f.writes.map(w => w.input), [{ id: season, command: 76 }]);
  assert.deepEqual(f.record().finished.bonus || [], []);
});

test('free receipt does not hide benefits unlocked later and a change during preview is rechecked', async t => {
  const f = setup(t);
  f.child.pass.tiers[0].bonus = [item(2, 1008)];
  await f.claim();
  f.now += 63;
  f.child.pass.unlocked = true;
  f.child.pass.tiers[0].claimed = true;
  f.child.pass.tiers[1].claimed = true;
  const { travel } = await f.api.panel();
  assert.equal(travel.progress.passReady, 1);
  f.child.pass.tiers[0].bonus = [item(3, 1008)];
  const stale = await f.api.action({ action: 'pass', stamp: travel.stamp });
  assert.equal(stale.failed, true);
  assert.equal(f.writes.length, 1);
  f.result = () => ({ id: season, command: 76, rewards: { ids: [1], items: [item(3, 1008)] } });
  assert.equal((await f.claim()).pending, false);
  assert.equal(f.writes.length, 2);
  assert.equal(f.events.length, 2);
  assert.match(f.events[0][2], /免费档/);
  assert.match(f.events[1][2], /进阶档/);
  assert.doesNotMatch(f.events[1][2], /免费档/);
});

test('short receipt on a combined pass is resolved only when both eligible sides are confirmed', async t => {
  const f = setup(t);
  f.child.pass.unlocked = true;
  f.child.pass.tiers[0].bonus = [item(3, 1008)];
  f.child.pass.tiers[1].claimed = true;
  f.result = () => direct([1]);
  const out = await f.claim();
  assert.equal(out.pending, true);
  f.child.pass.tiers[0].claimed = true;
  f.now += 61;
  await f.make().panel();
  assert.deepEqual(f.record().holds.pass.ids, [1]);
  f.child.pass.tiers[0].bonusClaimed = true;
  f.now += 61;
  await f.make().panel();
  assert.equal(f.record().holds.pass, undefined);
  assert.deepEqual(f.record().finished.bonus, [1]);
  assert.equal(f.writes.length, 1);
});

test('personal tier counters keep int64 precision and never authorize a locked claim', async t => {
  const f = setup(t);
  const locked = f.child.pass.tiers[2];
  locked.conditions = [{ current: '9007199254740993', target: '9007199254740993', reached: true }];
  f.child.pass.tiers[0].conditions = [{ target: '75' }, { target: '0' }];
  const wire = type('SeasonList');
  const body = wire.encode(wire.fromObject({ groups: f.groups })).finish();
  f.groups = (await rpc('List', { scene: 1 }, async () => ({ body }))).groups;
  const progress = (await f.api.panel()).travel.progress;
  assert.equal(progress.passReady, 2);
  assert.deepEqual(progress.pass.tiers[0].conditions, [{ current: '0', target: '75', reached: false }]);
  assert.deepEqual(progress.pass.tiers[2].conditions, locked.conditions);
  assert.equal(progress.pass.tiers[2].status, 'locked');
  assert.deepEqual(f.writes, []);
});

test('an actual milestone receipt takes precedence over a preview and survives restart', async t => {
  const f = setup(t);
  const { cards } = require('../src/services/pet-travel-guide');
  f.album.cards = cards.slice(0, 20).map(({ id }) => ({ id, count: '1' }));
  f.album.albums[0].claimed = [1, 2];
  const third = result => result.travel.progress.album.tiers[2];
  assert.equal(third(await f.api.panel()).rewards[0].name, '甜心彩碟');
  f.result = () => ({ album: { book: 1, claimed: [1, 2, 3] }, items: [item(1, 610312)] });
  const claimed = await f.claim('album');
  assert.equal(third(claimed).status, 'claimed');
  assert.equal(third(claimed).rewards[0].name, '熊有成竹');
  assert.equal(third(await f.make().panel()).rewards[0].name, '熊有成竹');
  assert.equal(f.writes.length, 1);
});
test('a confirmed batch survives an interrupted event append and replays only the local event on an inactive restart', async t => {
  const f = setup(t);
  const daily = require('../src/services/daily-events');
  const previous = process.env.FARM_ACCOUNT_ID;
  process.env.FARM_ACCOUNT_ID = 'replay';
  t.after(() => {
    if (previous === undefined) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = previous;
  });
  utils.log = (tag, message, meta) => observeAutomationLog('replay', tag, message, false, meta, () => false);
  await f.claim();
  assert.deepEqual(f.record().finished.pass, [1, 2]);
  assert.equal(daily.getTodayEvents('replay').length, 0);
  const saved = fs.readFileSync(f.file());
  const traffic = f.reads.length;
  f.account = 'other';
  assert.equal(await f.make().tick(() => true), null);
  assert.equal(daily.getTodayEvents('replay').length, 0);
  f.account = 'unit';
  assert.equal(await f.make().tick(() => true), null);
  const rows = daily.getTodayEvents('replay');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].category, 'activity');
  assert.match(rows[0].message, /川蜀纪行/);
  // Losing the acknowledgement after the append must still leave a single row.
  fs.writeFileSync(f.file(), saved);
  await f.make().tick(() => true);
  assert.deepEqual(daily.readPersistedTodayEvents('replay'), rows);
  assert.equal(f.reads.length, traffic);
  assert.equal(f.writes.length, 1);
  assert.equal(f.record().pendingEvents?.length || 0, 0);
});

test('album replay keeps its receipt time and only the current day is visible', async t => {
  const f = setup(t, 5);
  const daily = require('../src/services/daily-events');
  const previous = process.env.FARM_ACCOUNT_ID;
  process.env.FARM_ACCOUNT_ID = 'album_replay';
  t.after(() => {
    if (previous === undefined) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = previous;
  });
  utils.log = (tag, message, meta) => observeAutomationLog('album_replay', tag, message, false, meta);
  await f.claim('album');
  const rows = daily.getTodayEvents('album_replay');
  assert.equal(rows.length, 1);
  assert.match(rows[0].message, /图册/);
  const pending = f.record();
  await f.make().tick(() => true);
  assert.deepEqual(daily.getTodayEvents('album_replay'), rows);
  assert.equal(pending.pendingEvents.length, 1);
  pending.pendingEvents[0].at -= 86_400_000;
  fs.writeFileSync(f.file(), JSON.stringify(pending));
  await f.make().tick(() => true);
  assert.deepEqual(daily.getTodayEvents('album_replay'), rows);
  assert.equal(f.record().pendingEvents?.length || 0, 0);
  assert.equal(f.writes.length, 1);
});
