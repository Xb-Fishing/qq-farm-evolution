'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
const { createShopTravelActions } = require('../src/services/shop-travel-actions');

test('new panels, settings and actions require a connected, owned and still-current account', async () => {
  const routes = new Map();
  const add = (url, handler) => routes.set(url, handler);
  let connected = true;
  let access = true;
  let scope = 'one';
  let moved = false;
  const calls = [];
  const provider = { getStatus: () => ({ connection: { connected } }), getGamePanelReadScope: () => scope };
  for (const method of ['getFriendItems', 'setFriendItemPolicy', 'useFriendItem', 'getRareSeedShop', 'setRareSeedPolicy', 'getPetTravel', 'getPetDiaries', 'getTravelFriends', 'getTravelCards', 'setPetTravelPolicy', 'runPetTravelAction']) {
    provider[method] = async (id, body) => {
      calls.push({ method, id, body });
      if (moved) scope = 'two';
      return { label: 'owned' };
    };
  }
  registerAdminGameUpdateRoutes({ app: { get: add, post: add }, provider, canAccessAccount: () => access,
    getAccountIdFromRequest: req => req.id, sendProviderError: (_res, error) => assert.fail(error) });
  const request = async (handler, id = 'a') => {
    const res = {
      status(code) { this.code = code; return this; },
      json(data) { this.data = data; },
    };
    await handler({ id, body: { owner: 'different' } }, res);
    return res;
  };
  const protectedRoutes = [...routes].filter(([url]) => /\/(?:friend-items|shop\/rare|activity\/pet-travel)/.test(url));
  assert.equal(protectedRoutes.length, 11);
  for (const [, handler] of protectedRoutes) {
    scope = 'one';
    const count = calls.length;
    assert.equal((await request(handler, '')).code, 400);
    access = false;
    assert.equal((await request(handler)).code, 403);
    access = true;
    connected = false;
    assert.equal((await request(handler)).data.ok, false);
    assert.equal(calls.length, count);
    connected = true;
    assert.deepEqual((await request(handler)).data, { ok: true, data: { label: 'owned' } });
    assert.equal(calls.at(-1).id, 'a');
    scope = 'fresh-connection';
    moved = true;
    const result = await request(handler);
    assert.equal(result.code, 409);
    assert.equal(result.data.data, undefined);
    moved = false;
  }
});

test('disabled features retire their wake, settings restore it, and timed travel waits for preparation or return', async () => {
  let now = 1000000;
  const logs = [];
  let result = null;
  const trip = { stage: 'preparing', now: 1003, preparedAt: 1018, end: 2500, dogs: [] };
  let calls = 0;
  const rare = { tick: async () => null };
  const travel = { tick: async () => { calls++; return result; }, configure: async input => input };
  const loop = createShopTravelActions(rare, travel, (...args) => logs.push(args), () => now);
  assert.equal(loop.nextAt(), now + 2000);
  await loop.tick(() => true);
  assert.equal(calls, 0);
  now += 2000;
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), Infinity);
  await loop.invoke('setPetTravelPolicy', { smart: true });
  assert.equal(loop.nextAt(), now + 1000);
  result = { policy: { smart: true }, travel: trip };
  now += 1000;
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), now + 17000);
  now += 17000;
  Object.assign(trip, { stage: 'traveling', now: 1020, end: 1030 });
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), now + 12000);
  assert.equal(logs.length, 0);
  now += 12000;
  await loop.tick(() => false);
  assert.equal(calls, 3);
  assert.equal(loop.nextAt(), now + 5000);
  result = { attempted: true, message: '已结算' };
  now += 5000;
  await loop.tick(() => true);
  assert.equal(logs[0][0], '宠物游历');
  assert.equal(loop.nextAt(), now + 5000);
  await assert.rejects(loop.invoke('unknown'), /未知/);
});

test('one write per pass, bounded warnings and rotation-aware scheduling', async () => {
  const logs = [];
  let now = 2000000;
  let buy = true;
  let tries = 0;
  const rare = { tick: async () => buy ? { attempted: true, message: '已补货' }
    : { now, shop: { ends: now / 1000 + 60, slots: [] } } };
  const loop = createShopTravelActions(rare, { tick: async () => { tries++; return { notice: '无法读取' }; } },
    (...args) => logs.push(args), () => now);
  now += 2000;
  await loop.tick(() => true);
  assert.equal(tries, 0);
  buy = false;
  now += 2000;
  await loop.tick(() => true);
  assert.equal(tries, 1);
  assert.equal(loop.nextAt(), now + 3000);
  now += 3000;
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), now + 65000);
  now += 190000;
  await loop.tick(() => true);
  assert.equal(tries, 2);
  assert.equal(logs.length, 2);
});

test('unreleased travel sleeps for half an hour and the user can still disable the policy', async () => {
  let now = 10000;
  const travel = { tick: async () => ({ unavailable: true, notice: '暂未开放' }), configure: async input => input };
  const loop = createShopTravelActions({ tick: async () => null }, travel, () => {}, () => now);
  now += 2000;
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), now + 1800000);
  await loop.invoke('setPetTravelPolicy', { smart: false });
  assert.equal(loop.nextAt(), now + 1000);
});

function travelReader() {
  const h = { account: 'one', socket: {}, epoch: 1, now: 1000000, calls: [], valid: true };
  function owner() {
    const { account, socket, epoch } = h;
    return { account, connection: socket, key: String(epoch),
      valid: () => h.valid && h.socket === socket && h.account === account && h.epoch === epoch };
  }
  const travel = {
    panel: async () => {
      const call = h.calls.push('panel');
      if (h.load) return h.load();
      return { call, travel: { now: 1000, progress: { passReady: 1, pass: { status: 'available', ends: h.ends || 1040 } } } };
    },
    diaries: async ({ cursor }) => {
      h.calls.push('diary');
      return h.diaryLoad ? h.diaryLoad(cursor) : { entries: [] };
    },
    configure: () => h.save?.(),
    action: () => h.save?.(),
    tick: () => h.tick?.(),
  };
  h.loop = createShopTravelActions({ tick: async () => null }, travel, () => {}, () => h.now, owner);
  h.panel = () => h.loop.invoke('getPetTravel');
  h.diaries = () => h.loop.invoke('getPetDiaries');
  return h;
}

test('historical diary pages coalesce by cursor without reviving replaced pages or sessions', async () => {
  const h = travelReader();
  const page = cursor => h.loop.invoke('getPetDiaries', { cursor });
  h.diaryLoad = cursor => ({ entries: [{ cursor }] });
  const [a, b] = await Promise.all([page('3'), page(3)]);
  assert.deepEqual(a, b);
  assert.equal(a.entries[0].cursor, '3');
  assert.equal(h.calls.length, 1);
  await h.diaries();
  await page('3');
  assert.equal(h.calls.length, 2, 'first page and one historical page can coexist');
  let resume;
  h.diaryLoad = () => new Promise(resolve => { resume = resolve; });
  const late = page('2');
  await new Promise(resolve => setImmediate(resolve));
  h.diaryLoad = cursor => ({ entries: [{ cursor }] });
  await page('3');
  await page('2');
  resume({ entries: [{ cursor: 'old' }] });
  await assert.rejects(late, /变化/);
  assert.equal((await page('2')).entries[0].cursor, '2');
  assert.equal(h.calls.length, 5);
  await h.loop.invoke('runPetTravelAction');
  await page('2');
  h.socket = {};
  await page('2');
  assert.equal(h.calls.length, 7);
  await assert.rejects(page('1.2'), /无效/);
  assert.equal(h.calls.length, 7);
});

test('travel and diary reads coalesce by operation, expire promptly and bypass a new session', async () => {
  const h = travelReader();
  const [a, b] = await Promise.all([h.panel(), h.panel(), h.diaries(), h.diaries()]);
  assert.equal(a.call, b.call);
  assert.deepEqual(h.calls, ['panel', 'diary']);
  h.now += 10000;
  const ending = (await h.panel()).travel;
  assert.equal(ending.now, 1010);
  assert.equal(ending.progress.passReady, 0);
  assert.equal(ending.progress.pass.status, 'ending');
  assert.equal(a.travel.progress.passReady, 1);
  h.now += 5000;
  h.ends = 1010;
  await h.panel();
  await h.diaries();
  assert.deepEqual(h.calls, ['panel', 'diary', 'panel', 'diary']);
  h.now += 10000;
  assert.equal((await h.panel()).travel.progress.pass.status, 'ended');
  h.socket = {};
  assert.equal((await h.panel()).call, 5);
  h.epoch++;
  assert.equal((await h.panel()).call, 6);
  h.account = 'two';
  assert.equal((await h.panel()).call, 7);
  h.valid = false;
  await assert.rejects(h.panel(), /变化/);
  assert.equal(h.calls.length, 7);
});

test('travel read errors expire, and old responses cannot replace new entries after a session switch', async () => {
  const h = travelReader();
  h.load = () => { throw new Error('deferred'); };
  await Promise.all([assert.rejects(h.panel(), /deferred/), assert.rejects(h.panel(), /deferred/)]);
  h.load = null;
  h.now += 14999;
  await assert.rejects(h.panel(), /deferred/);
  assert.equal(h.calls.length, 1);
  h.now++;
  assert.equal((await h.panel()).call, 2);
  h.now += 15000;
  let resume;
  h.load = () => new Promise(resolve => { resume = resolve; });
  const late = h.panel();
  await new Promise(resolve => setImmediate(resolve));
  h.load = null;
  h.socket = {};
  assert.equal((await h.panel()).call, 4);
  resume({ call: -1 });
  await assert.rejects(late, /变化/);
  assert.equal((await h.panel()).call, 4);
});

test('settings, failed actions and automation invalidate the panel and diary including a pending read', async () => {
  for (const mode of ['setPetTravelPolicy', 'runPetTravelAction', 'tick']) {
    const h = travelReader();
    await h.diaries();
    let resume;
    h.load = () => new Promise(resolve => { resume = resolve; });
    const late = h.panel();
    await new Promise(resolve => setImmediate(resolve));
    if (mode === 'tick') {
      h.now += 2001;
      h.tick = () => ({ attempted: true, travel: { reviews: [] } });
      await h.loop.tick(() => true);
    } else if (mode === 'runPetTravelAction') {
      h.save = () => { throw new Error('uncertain'); };
      await assert.rejects(h.loop.invoke(mode), /uncertain/);
    } else {
      await h.loop.invoke(mode);
    }
    h.load = null;
    await h.diaries();
    assert.equal((await h.panel()).call, 4);
    resume({ call: -1 });
    await assert.rejects(late, /变化/);
    assert.equal((await h.panel()).call, 4);
    assert.deepEqual(h.calls, ['diary', 'panel', 'diary', 'panel']);
  }
});

test('互动道具和普通稀有货架按账号、入口与连接复用读取，写后晚到结果、失败和撤权不串号', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const routes = new Map();
  const add = (url, handler) => routes.set(url, handler);
  const calls = [];
  let loader = async () => ({ view: 'first' });
  let connected = true;
  let permitted = true;
  let scope = 'current';
  const provider = { getStatus: () => ({ connection: { connected } }), getGamePanelReadScope: () => scope,
    getFriendItems: id => { calls.push(['friend', id]); return loader(); },
    getRareSeedShop: id => { calls.push(['rare', id]); return loader(); },
    setFriendItemPolicy: async () => ({}), useFriendItem: async () => ({}), setRareSeedPolicy: async () => ({}) };
  registerAdminGameUpdateRoutes({ app: { get: add, post: add }, provider, canAccessAccount: () => permitted,
    getAccountIdFromRequest: req => req.id, sendProviderError: res => res.status(503).json({ ok: false }) });
  const request = async (path, id = 'a') => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
    await routes.get('/api/' + path)({ id, body: {} }, res);
    return res;
  };
  const start = async (path, id = 'a') => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    loader = () => gate;
    const first = request(path, id);
    await new Promise(resolve => setImmediate(resolve));
    return { release, first };
  };
  const friend = 'friend-items';
  const rare = 'shop/rare';
  const concurrent = await start(friend);
  const another = request(friend);
  concurrent.release({ view: 'shared' });
  for (const res of await Promise.all([concurrent.first, another, request(friend)])) assert.equal(res.data.data.view, 'shared');
  assert.equal(calls.length, 1);
  loader = async () => ({ view: 'other' });
  await request(friend, 'b');
  await request(rare);
  await request(rare);
  assert.deepEqual(calls, [['friend', 'a'], ['friend', 'b'], ['rare', 'a']]);
  scope = 'next';
  for (const write of [friend + '/use', friend + '/policy', rare + '/policy']) {
    const path = write.startsWith(friend) ? friend : rare;
    scope += 'x';
    const old = await start(path);
    await request(write);
    loader = async () => ({ view: 'new' });
    assert.equal((await request(path)).data.data.view, 'new');
    old.release(write.endsWith('/use') ? { view: 'old' } : Promise.reject(new Error('old failure')));
    const result = await old.first;
    assert.equal(result.code, 409);
    assert.equal(result.data.data, undefined);
    const reads = calls.length;
    assert.equal((await request(path)).data.data.view, 'new');
    assert.equal(calls.length, reads);
  }
  scope = 'failure';
  loader = () => { throw new Error('synthetic'); };
  const before = calls.length;
  assert.equal((await request(friend)).code, 503);
  assert.equal((await request(friend)).code, 503);
  assert.equal(calls.length, before + 1);
  scope = 'revoked';
  const old = await start(friend);
  permitted = false;
  old.release({ view: 'stale' });
  assert.equal((await old.first).code, 403);
  permitted = true;
  connected = false;
  assert.equal((await request(friend)).data.ok, false);
  connected = true;
  scope = 'replaced';
  loader = async () => ({ view: 'latest' });
  assert.equal((await request(friend)).data.data.view, 'latest');
  now += 59999;
  loader = async () => ({ view: 'expired' });
  assert.equal((await request(friend)).data.data.view, 'latest');
  now++;
  assert.equal((await request(friend)).data.data.view, 'expired');
  let releaseWrite;
  provider.useFriendItem = () => new Promise(resolve => { releaseWrite = resolve; });
  const writing = request(friend + '/use');
  const during = await start(friend);
  releaseWrite({});
  await writing;
  during.release({ view: 'during' });
  assert.equal((await during.first).code, 409);
  loader = async () => ({ view: 'saved' });
  assert.equal((await request(friend)).data.data.view, 'saved');
  scope = 'precheck';
  const revoked = request(friend);
  permitted = false;
  assert.equal((await revoked).code, 403);
  permitted = true;
  assert.equal((await request(friend)).data.data?.view, 'saved', 'local revocation must not poison the shared read');
});

test('同时开启领奖和看家时在首选归家后两秒检查，不沿用仅领奖的半小时', async () => {
  let now = 1797057000000;
  const attempts = [];
  const travel = { tick: async () => {
    attempts.push(now);
    return { policy: { rotateGuard: true, guardPriority: [90031], autoRewards: true },
      travel: { stage: 'traveling', end: now / 1000 + 45, now: now / 1000, dogs: [] } };
  } };
  const loop = createShopTravelActions({ tick: async () => null }, travel, () => {}, () => now);
  now += 2000;
  await loop.tick(() => true);
  assert.equal(loop.nextAt(), now + 47000);
  now += 46999;
  await loop.tick(() => true);
  assert.equal(attempts.length, 1);
  now += 1;
  await loop.tick(() => true);
  assert.equal(attempts.length, 2);
});

test('守卫时间与缓存的行程使用同一时钟，连续刷新不延长保护或重复扣秒', async () => {
  const h = travelReader();
  const first = { now: 1000, guard: { current: 90031, seconds: 13, known: true }, dogs: [] };
  h.load = () => ({ travel: first });
  assert.equal((await h.panel()).travel.guard.seconds, 13);
  for (const s of [1, 9, 9, 12, 13, 14]) {
    h.now = (1000 + s) * 1000;
    const { travel } = await h.panel();
    assert.equal(travel.now, 1000 + s);
    assert.equal(travel.guard.seconds, Math.max(0, 13 - s));
    if (s < 13) assert.equal(travel.now + travel.guard.seconds, 1013);
  }
  assert.equal(first.guard.seconds, 13);
  assert.equal(h.calls.length, 1);
  for (const guard of [{ current: 0, known: true, seconds: 10 }, { known: false, seconds: null }]) {
    h.socket = {};
    h.load = () => ({ travel: { now: h.now / 1000, guard } });
    await h.panel();
    h.now += 8000;
    assert.deepEqual((await h.panel()).travel.guard, guard);
  }
});
