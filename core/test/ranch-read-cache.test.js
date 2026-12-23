'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ordinaryFailure = {
  ok: false, code: 'RANCH_READ_FAILED', error: '牧场背包失败，请稍后重试',
  failureStage: 'bag', failureKind: 'request', sceneRecoveryRequired: false,
};
const success = { ok: true, data: { unlocked: true } };
function deferred() {
  let resolve, reject;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

function registerFixture(t, load) {
  const base = fs.realpathSync(os.tmpdir());
  const prefix = path.join(base, 'farm-ranch-read-cache-');
  assert.equal(path.dirname(prefix), base);
  const root = fs.mkdtempSync(prefix);
  const overrides = {
    FARM_DATA_DIR: root,
    FARM_LOG_DIR: path.join(root, 'logs'),
    FARM_PRIVATE_CONFIG_FILE: path.join(root, 'private-config.json'),
    FARM_SESSION_LOG_DIR: path.join(root, 'session-logs'),
  };
  const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  t.after(() => {
    try {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    } finally {
      assert.equal(fs.realpathSync(root), root);
      fs.rmSync(root, { recursive: true, force: true });
      assert.equal(fs.existsSync(root), false);
    }
  });
  assert.equal(fs.realpathSync(root), root);
  assert.equal(path.dirname(root), base);
  for (const target of [overrides.FARM_LOG_DIR, overrides.FARM_PRIVATE_CONFIG_FILE, overrides.FARM_SESSION_LOG_DIR]) {
    assert.equal(path.dirname(target), root);
    assert.equal(fs.existsSync(target), false);
  }
  Object.assign(process.env, overrides);

  const { createActivityReadCache } = require('../src/controllers/activity-read-cache');
  const { createAdminRouteHelpers } = require('../src/controllers/admin-route-helpers');
  const { registerAdminRanchRoutes } = require('../src/controllers/admin-ranch-routes');
  const routes = new Map();
  const reads = [];
  const actions = [];
  const cancellations = [];
  let time = 1000;
  const status = { authorized: true, connected: true, running: true };
  const scopes = new Map(['fixture-a', 'fixture-b'].map(id => [id, JSON.stringify([id, 'binding', 1, 'host', 1, 1, 1])]));
  let resolveScope = id => scopes.get(id);
  let cancelAction = () => ({ ok: true, data: { cancelled: true } });
  registerAdminRanchRoutes({
    app: {
      get: (route, handler) => routes.set('GET ' + route, handler),
      post: (route, handler) => routes.set('POST ' + route, handler),
    },
    getAccountIdFromRequest: req => req.accountId,
    canAccessAccount: (_req, id) => status.authorized && ['fixture-a', 'fixture-b'].includes(id),
    provider: {
      getStatus: id => ({ connection: { connected: status.connected }, ranchClaimedGiftDay: status.claimed,
        ranchStateRevision: status.revisions?.[id] }),
      isAccountRunning: () => status.running,
      getGamePanelReadScope: id => resolveScope(id),
      getRanchFriend: (...args) => {
        reads.push(args);
        return load(...args);
      },
      getRanchState: (...args) => {
        reads.push(args);
        return load(...args);
      },
      operateRanch: (id, quoteId) => {
        actions.push([id, quoteId]);
        return success;
      },
      cancelRanchAction: (id, quoteId) => {
        cancellations.push([id, quoteId]);
        return cancelAction();
      },
    },
    activityReader: createActivityReadCache({ now: () => time }),
    sendProviderError: createAdminRouteHelpers({}).sendProviderError,
  });
  async function call(route, req) {
    const response = { status: 200 };
    const res = {
      status(code) { response.status = code; return this; },
      json(body) { response.body = body; return this; },
    };
    const handler = routes.get(route);
    if (!handler) return { status: 404 };
    await handler(req, res);
    return response;
  }
  return {
    reads, actions, cancellations, status, scopes,
    scopeLookup: fn => { resolveScope = fn; },
    cancelAction: fn => { cancelAction = fn; },
    advance: ms => { time += ms; },
    state: (accountId = 'fixture-a', query) => call('GET /api/ranch/state', { accountId, query }),
    friend: (accountId, query) => call('GET /api/ranch/friend', { accountId, query }),
    operate: (accountId, quoteId) => call('POST /api/ranch/operate', { accountId, body: { quoteId } }),
    cancel: (accountId, quoteId) => call('POST /api/ranch/cancel', { accountId, body: { quoteId } }),
  };
}

test('automatic detail lookup carries the exact friend ID and checks the account through completion', async t => {
  const pending = deferred(), started = deferred();
  const gid = '9007199254740999';
  const f = registerFixture(t, (_account, _gid, lookup) => {
    if (!lookup) return success;
    started.resolve();
    return pending.promise;
  });
  assert.equal((await f.friend('fixture-a', { gid })).status, 200);
  const result = f.friend('fixture-a', { gid, lookup: '1' });
  await started.promise;
  f.status.authorized = false;
  pending.resolve(success);
  assert.equal((await result).status, 403);
  assert.deepEqual(f.reads, [['fixture-a', gid, false], ['fixture-a', gid, true]]);
  assert.equal((await f.friend('fixture-a', { gid, lookup: '1' })).status, 403);
  assert.equal(f.reads.length, 2);
});

function expectFailure(response, cached, failure = ordinaryFailure, status = 502) {
  assert.deepEqual(response, { status, body: { ...failure, upstreamCached: cached } });
}

test('daily gift cache crosses Beijing midnight without serving or recaching the old offer', async t => {
  const cutoff = Date.parse('2026-12-05T00:00:00+08:00');
  let clock = cutoff - 1;
  t.mock.method(Date, 'now', () => clock);
  const oldGift = { ok: true, data: { serverTime: clock, mallGift: { status: 'ready', reward: { count: '1' } } } };
  const newGift = { ok: true, data: { serverTime: cutoff, mallGift: { status: 'ready', reward: { count: '5' } } } };
  const oldFlight = deferred();
  const gift = { view: 'mallGift' };
  const f = registerFixture(t, (_id, view, shop) => view !== 'mallGift' ? success
    : clock >= cutoff ? newGift : shop === '6' ? oldFlight.promise : oldGift);
  assert.equal((await f.state()).status, 200);
  assert.equal((await f.state('fixture-a', gift)).body.data.mallGift.reward.count, '1');
  const late = f.state('fixture-a', { ...gift, shopId: '6' });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.reads.length, 3);
    clock = cutoff;
    const [newRead, joined] = await Promise.all([f.state('fixture-a', gift), f.state('fixture-a', gift)]);
    assert.deepEqual(newRead.body, { ...newGift, upstreamCached: false });
    assert.deepEqual(joined.body, { ...newGift, upstreamCached: true });
  } finally {
    oldFlight.resolve(oldGift);
    await late;
  }
  assert.equal((await late).body.code, 'RANCH_STATE_CHANGED');
  assert.deepEqual((await f.state('fixture-a', { ...gift, shopId: '6' })).body, { ...newGift, upstreamCached: false });
  assert.equal((await f.state()).body.upstreamCached, true);
  assert.equal(f.reads.length, 5);
  assert.deepEqual(f.actions, []);
});

test('three ordinary failures share one read until the 60-second TTL permits recovery', async t => {
  let upstream = ordinaryFailure;
  const f = registerFixture(t, () => upstream);
  const first = await f.state();
  const second = await f.state();
  f.advance(59_999);
  const third = await f.state();
  assert.deepEqual(f.reads, [['fixture-a', 'animals', '5']]);
  expectFailure(first, false);
  expectFailure(second, true);
  expectFailure(third, true);
  assert.deepEqual(f.actions, []);

  f.advance(1);
  upstream = success;
  assert.deepEqual(await f.state(), { status: 200, body: { ...success, upstreamCached: false } });
  assert.deepEqual(await f.state(), { status: 200, body: { ...success, upstreamCached: true } });
  assert.equal(f.reads.length, 2);
});

test('transient scene deferrals are never reused from the fragment cache', async t => {
  // 农场到点收获/预算/场景占用都只在发送前本地拒绝，没有上游读——
  // 面板 5s 重试若命中 60s 缓存会一直看到同一条错误，牧场页表现为不可用。
  let upstream = { ok: false, code: 'RANCH_FARM_PRIORITY', error: '农场收获或好友抢收优先，请稍后重试',
    failureStage: 'scene', failureKind: 'request', sceneRecoveryRequired: false };
  const f = registerFixture(t, () => upstream);
  expectFailure(await f.state(), false, upstream, 409);
  expectFailure(await f.state(), false, upstream, 409);
  assert.equal(f.reads.length, 2);
  upstream = { ok: false, code: 'RANCH_BUDGET_BUSY', error: '本轮请求预算不足，已为农场与场景恢复保留额度', sceneRecoveryRequired: false };
  expectFailure(await f.state(), false, upstream, 409);
  assert.equal(f.reads.length, 3);
  upstream = success;
  assert.deepEqual(await f.state(), { status: 200, body: { ...success, upstreamCached: false } });
  assert.deepEqual(await f.state(), { status: 200, body: { ...success, upstreamCached: true } });
  assert.equal(f.reads.length, 4);
});

test('concurrent ordinary failures coalesce and later reads reuse the settled result', async t => {
  const failure = { ok: false, code: 'RANCH_OFFLINE', error: '账号尚未连接' };
  let release;
  const deferred = new Promise(resolve => { release = resolve; });
  const f = registerFixture(t, () => deferred);
  const requests = [f.state(), f.state(), f.state()];
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.reads.length, 1);
  } finally {
    release(failure);
    await Promise.all(requests);
  }
  const [first, second, third] = await Promise.all(requests);
  expectFailure(first, false, failure, 409);
  expectFailure(second, true, failure, 409);
  expectFailure(third, true, failure, 409);
  expectFailure(await f.state(), true, failure, 409);
  assert.equal(f.reads.length, 1);
  assert.deepEqual(f.actions, []);
});

test('thrown provider errors retain their negative-cache TTL and response', async t => {
  let throwError = true;
  const f = registerFixture(t, () => {
    if (throwError) throw new Error('synthetic provider error');
    return success;
  });
  const expected = { status: 500, body: { ok: false, error: 'synthetic provider error' } };
  assert.deepEqual(await f.state(), expected);
  assert.deepEqual(await f.state(), expected);
  assert.equal(f.reads.length, 1);
  throwError = false;
  f.advance(60_000);
  assert.deepEqual(await f.state(), { status: 200, body: { ...success, upstreamCached: false } });
  assert.equal(f.reads.length, 2);
});

test('state checks account, authorization, connection, running state and query before using cached reads', async t => {
  const f = registerFixture(t, () => ordinaryFailure);
  assert.equal((await f.state('')).status, 400);
  for (const query of [{ view: 'unknown' }, { shopId: '7' }, { shopId: ['5', '6'] }]) {
    assert.equal((await f.state('fixture-a', query)).status, 400);
  }
  assert.deepEqual(f.reads, []);
  expectFailure(await f.state(), false);

  f.status.authorized = false;
  assert.equal((await f.state()).status, 403);
  f.status.authorized = true;
  f.status.connected = false;
  assert.deepEqual(await f.state(), { status: 200, body: { ok: false, error: '账号未连接，暂时无法读取牧场' } });
  f.status.connected = true;
  f.status.running = false;
  assert.equal((await f.state()).status, 409);
  f.status.running = true;
  expectFailure(await f.state(), true);
  assert.deepEqual(f.reads, [['fixture-a', 'animals', '5']]);
  assert.deepEqual(f.actions, []);
});

test('account, view and shop isolate failures and actions invalidate only the selected account', async t => {
  const f = registerFixture(t, (id, view, shop) => ({ ...ordinaryFailure, error: [id, view, shop].join('/') }));
  const keys = [
    ['fixture-a', 'animals', '5'],
    ['fixture-a', 'shop', '5'],
    ['fixture-a', 'shop', '6'],
    ['fixture-b', 'animals', '5'],
  ];
  async function check(key, cached) {
    const [id, view, shopId] = key;
    expectFailure(await f.state(id, { view, shopId }), cached, { ...ordinaryFailure, error: key.join('/') });
  }
  for (const key of keys) {
    await check(key, false);
    await check(key, true);
  }
  assert.deepEqual(f.reads, keys);

  const quote = '00000000-0000-0000-0000-000000000001';
  assert.deepEqual(await f.operate('fixture-a', quote), { status: 200, body: success });
  for (const key of keys) await check(key, key[0] === 'fixture-b');
  assert.deepEqual(f.reads, [...keys, ...keys.slice(0, 3)]);
  assert.deepEqual(f.actions, [['fixture-a', quote]]);
});

test('both scene recovery response shapes clear the current key immediately', async t => {
  const recovering = { ok: true, data: { sceneRecoveryRequired: true } };
  const failed = { ...ordinaryFailure, sceneRecoveryRequired: true };
  const f = registerFixture(t, () => [recovering, failed, success][f.reads.length - 1]);
  assert.deepEqual(await f.state(), { status: 200, body: { ...recovering, upstreamCached: false } });
  expectFailure(await f.state(), false, failed);
  assert.deepEqual(await f.state(), { status: 200, body: { ...success, upstreamCached: false } });
  assert.deepEqual(await f.state(), { status: 200, body: { ...success, upstreamCached: true } });
  assert.equal(f.reads.length, 3);
});

test('a changed connection generation reloads every ranch view for that account within the TTL', async t => {
  let level = 1;
  const f = registerFixture(t, () => ({ ok: true, data: { level } }));
  const views = ['animals', 'tasks', 'shop'];
  for (const view of views) assert.equal((await f.state('fixture-a', { view })).body.data.level, 1);
  await f.state('fixture-b');
  level = 2;
  f.scopes.set('fixture-a', JSON.stringify(['fixture-a', 'binding', 1, 'host', 2, 2, 2]));
  for (const view of views) {
    const next = await f.state('fixture-a', { view });
    assert.equal(next.body.data.level, 2);
    assert.equal(next.body.upstreamCached, false);
    assert.equal((await f.state('fixture-a', { view })).body.upstreamCached, true);
  }
  assert.equal((await f.state('fixture-b')).body.data.level, 1);
  assert.equal(f.reads.length, 7);
});

for (const oldReply of ['success', 'ordinary failure', 'throw']) {
  test(`a late old-generation ${oldReply} cannot return or disturb the newer in-flight read`, async t => {
    const old = deferred(); const next = deferred();
    const oldStarted = deferred();
    let calls = 0;
    const f = registerFixture(t, () => {
      if (++calls === 1) { oldStarted.resolve(); return old.promise; }
      return next.promise;
    });
    const first = f.state();
    await oldStarted.promise;
    f.scopes.set('fixture-a', JSON.stringify(['fixture-a', 'binding', 2, 'host', 2, 2, 2]));
    const fresh = f.state();
    // Give the new loader a turn before settling the old promise.
    await new Promise(resolve => setImmediate(resolve));
    if (oldReply === 'throw') old.reject(new Error('old upstream exception'));
    else old.resolve(oldReply === 'success' ? success : ordinaryFailure);
    assert.equal((await first).status, 409);
    assert.equal(calls, 2);
    const joined = f.state();
    next.resolve({ ok: true, data: { level: 2 } });
    assert.equal((await fresh).body.data.level, 2);
    assert.equal((await joined).body.upstreamCached, true);
    assert.equal((await f.state()).body.upstreamCached, true);
    assert.equal(f.reads.length, 2);
  });
}

test('missing or unready scope and a change before dispatch allow no upstream read', async t => {
  const f = registerFixture(t, () => success);
  const scope = f.scopes.get('fixture-a');
  f.scopeLookup(() => undefined);
  assert.equal((await f.state()).status, 409);
  f.scopeLookup(() => { throw new Error('账号业务尚未就绪'); });
  assert.equal((await f.state()).status, 409);
  let calls = 0;
  f.scopeLookup(() => ++calls === 1 ? scope : scope + ':new');
  assert.equal((await f.state()).status, 409);
  assert.deepEqual(f.reads, []);
});

test('authorization is checked before dispatch and again for in-flight and cached results', async t => {
  const pending = deferred(); const started = deferred();
  let waitForRead = false;
  const f = registerFixture(t, () => {
    if (!waitForRead) return success;
    started.resolve(); return pending.promise;
  });
  f.scopeLookup(id => { f.status.authorized = false; return f.scopes.get(id); });
  assert.equal((await f.state()).status, 403);
  assert.deepEqual(f.reads, []);
  f.scopeLookup(id => f.scopes.get(id));
  f.status.authorized = true;
  waitForRead = true;
  const request = f.state();
  await started.promise;
  f.status.authorized = false;
  pending.resolve(success);
  assert.equal((await request).status, 403);
  f.status.authorized = true;
  assert.deepEqual(await f.state(), { status: 200, body: { ...success, upstreamCached: true } });
  assert.equal(f.reads.length, 1);
});

test('cancel validates the account and confirmation and delegates only to its running offline worker', async t => {
  const f = registerFixture(t, () => success);
  const id = 'fixture-a'; const quote = '00000000-0000-0000-0000-000000000001';
  assert.equal((await f.cancel('', quote)).status, 400);
  for (const invalid of [undefined, {}, '-'.repeat(36), quote + ' ', quote.replaceAll('-', '')]) {
    assert.equal((await f.cancel(id, invalid)).status, 400);
  }
  assert.equal((await f.cancel('other-account', quote)).status, 403);
  f.status.running = false;
  assert.equal((await f.cancel(id, quote)).status, 409);
  assert.deepEqual(f.cancellations, []);

  f.status.running = true;
  await f.state('fixture-b');
  await f.state(id);
  f.status.connected = false;
  assert.deepEqual(await f.cancel(id, quote), { status: 200, body: { ok: true, data: { cancelled: true } } });
  f.cancelAction(() => ({ ok: true, data: { cancelled: false, alreadyDispatched: true } }));
  assert.equal((await f.cancel(id, quote)).status, 409);
  f.cancelAction(() => { throw new Error('synthetic cancel exception'); });
  assert.match((await f.cancel(id, quote)).body.error, /synthetic cancel exception/);
  assert.deepEqual(f.cancellations, [[id, quote], [id, quote], [id, quote]]);
  assert.deepEqual(f.actions, []);
  assert.equal(f.reads.length, 2);
  f.status.connected = true;
  assert.equal((await f.state(id)).body.upstreamCached, false);
  assert.equal((await f.state('fixture-b')).body.upstreamCached, true);
});

test('current owner claim immediately supersedes a ready cache without changing the cached snapshot', async t => {
  const { ranchDay } = require('../src/services/ranch-model');
  const offer = { ok: true, data: { serverTime: Date.now(), mallGift: { status: 'ready', reward: { count: '5' } } } };
  const f = registerFixture(t, () => offer);
  const read = () => f.state('fixture-a', { view: 'mallGift' });
  assert.equal((await read()).body.data.mallGift.status, 'ready');
  f.status.claimed = ranchDay(offer.data.serverTime);
  assert.equal((await read()).body.data.mallGift.status, 'claimed');
  f.status.claimed = ranchDay(offer.data.serverTime - 86400000);
  assert.equal((await read()).body.data.mallGift.status, 'ready');
  assert.equal(f.reads.length, 1);
});

test('automatic stocking retires stale lists and in-flight results for only the updated account', async t => {
  const started = deferred();
  const pending = deferred();
  let delay = false;
  const f = registerFixture(t, async (id) => {
    if (delay) {
      delay = false;
      started.resolve();
      return pending.promise;
    }
    return { ok: true, data: { count: f.status.revisions?.[id] ? 5 : 0 } };
  });
  const read = (id = 'fixture-a', view = 'animals') => f.state(id, { view });
  assert.equal((await read()).body.data.count, 0);
  assert.equal((await read('fixture-b')).body.data.count, 0);
  assert.equal((await read()).body.upstreamCached, true);
  delay = true;
  const old = read('fixture-a', 'shop');
  await started.promise;
  f.status.revisions = { 'fixture-a': 12345 };
  assert.equal((await read()).body.data.count, 5);
  assert.equal((await read('fixture-a', 'shop')).body.data.count, 5);
  pending.resolve({ ok: true, data: { count: 0 } });
  assert.equal((await old).status, 409);
  assert.equal((await read('fixture-a', 'shop')).body.data.count, 5);
  assert.equal((await read()).body.upstreamCached, true);
  assert.equal((await read('fixture-b')).body.upstreamCached, true);
  assert.equal(f.reads.length, 5);
});

test('闪耀页缓存按同一只动物最近的服务端阶段到期，不推迟到下一分钟', async t => {
  let now = 3000;
  t.mock.method(Date, 'now', () => now);
  const base = 1797711722590;
  const load = () => ({ ok: true, data: { serverTime: base + now - 3000, shine: { unlocked: true }, animals: [
    { shineCubId: '67002', growReadyAtMs: String(base + 8000), infantReadyAtMs: String(base - 1) },
    { mutation: { mutation_type: 2 }, produceReadyAtMs: String(base + 12000) },
    { produceReadyAtMs: String(base + 1000) },
    { shineCubId: '67003', grassBlocked: true, growReadyAtMs: String(base + 2000) },
    { shineCubId: '67004', canHarvest: true, growReadyAtMs: String(base + 3000) },
  ] } });
  const f = registerFixture(t, load);
  const read = () => f.state('fixture-a', { view: 'shine' });
  const first = await read();
  assert.deepEqual(first.body.data.shine.nextChange, { at: base + 8000, remainingMs: 8000 });
  assert.equal(first.body.upstreamCached, false);
  now += 6000;
  const second = await read();
  assert.equal(second.body.data.shine.nextChange.remainingMs, 2000);
  assert.equal(second.body.upstreamCached, true);
  assert.equal(first.body.data.shine.nextChange.remainingMs, 8000);
  now += 2000;
  const [fresh, other] = await Promise.all([read(), read()]);
  assert.equal(f.reads.length, 2);
  assert.deepEqual(fresh.body.data.shine.nextChange, { at: base + 12000, remainingMs: 4000 });
  assert.equal(other.body.data.shine.nextChange.at, base + 12000);
  now += 4000;
  assert.equal((await read()).body.data.shine.nextChange, undefined);
  assert.equal((await read()).body.upstreamCached, true);
});

test('闪耀阶段缓存只对本页、本账号、本店生效，预览不产生额外牧场动作', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const f = registerFixture(t, (id, view, shop) => {
    const at = id === 'fixture-a' && shop === '5' ? 2000 : 9000;
    return { ok: true, data: { serverTime: 1000, shine: { unlocked: true }, animals: [
      { shineCubId: '67002', matureReadyAtMs: at, growReadyAtMs: 'invalid' },
    ] } };
  });
  for (const round of [0, 1]) {
    now += round * 2000;
    const cache = async (id, view, shopId) => (await f.state(id, { view, shopId })).body;
    assert.equal((await cache('fixture-a', 'animals', '5')).data.shine.nextChange, undefined);
    assert.equal((await cache('fixture-a', 'shine', '5')).upstreamCached, false);
    assert.equal((await cache('fixture-a', 'shine', '6')).upstreamCached, !!round);
    assert.equal((await cache('fixture-b', 'shine', '5')).upstreamCached, !!round);
  }
  assert.equal(f.actions.length + f.cancellations.length, 0);
});

test('展示位先到时，缓存提前失效，满产后恢复成长计时；空窝同样刷新', async t => {
  let now = 3000;
  t.mock.method(Date, 'now', () => now);
  const base = 1797711722590;
  const load = id => {
    const full = now >= 41000;
    const timer = { count: full ? 2 : 1, nextAt: full ? null : base + 38000, intervalMs: 14400000 };
    return { ok: true, data: { serverTime: base + now - 3000, shine: {
      unlocked: true, gifts: '0', display: { entries: [{ slot: 1, production: timer }, { slot: 0, production: { nextAt: base + 900 } }] },
    }, animals: id === 'fixture-a' ? [{ shineCubId: '67004', infantReadyAtMs: String(base + 10800000) }] : [] } };
  };
  const f = registerFixture(t, load);
  const read = (id = 'fixture-a') => f.state(id, { view: 'shine' });
  const first = await read();
  assert.deepEqual(first.body.data.shine.nextChange, { at: base + 38000, remainingMs: 38000 });
  now += 36000;
  for (const id of ['fixture-a', 'fixture-b'])
    assert.equal((await read(id)).body.data.shine.nextChange.remainingMs, 2000);
  now += 2000;
  const [fresh, other, empty] = await Promise.all([read(), read(), read('fixture-b')]);
  assert.equal(f.reads.length, 4);
  for (const response of [fresh, other, empty]) {
    assert.equal(response.body.data.shine.display.entries[0].production.count, 2);
    assert.equal(response.body.data.shine.gifts, '0');
  }
  assert.equal(fresh.body.data.shine.nextChange.at, base + 10800000);
  assert.equal(empty.body.data.shine.nextChange, undefined);
  assert.equal((await read()).body.upstreamCached, true);
});

test('闪耀培育次数先重置，缓存只读回新次数，随后继续等待动物生产', async t => {
  const start = Date.UTC(2026, 11, 24, 15, 59, 30);
  let elapsed = 0;
  t.mock.method(Date, 'now', () => 3000 + elapsed);
  const f = registerFixture(t, id => {
    const reset = elapsed >= 30000;
    return { ok: true, data: { serverTime: start + elapsed, shine: {
      unlocked: true, remaining: { pine: reset ? 2 : 0, pineTotal: 3, coupons: reset ? 1 : 0,
        resetAt: start + 30000 + (reset ? 86400000 : 0) },
      gifts: '0', display: { entries: [{ slot: 1, production: { count: 2, nextAt: null } }] },
    }, animals: id === 'fixture-a' ? [{ shineCubId: '67004', produceReadyAtMs: String(start + 10800000) }] : [] } };
  });
  const read = (id = 'fixture-a') => f.state(id, { view: 'shine' });
  const first = await read();
  assert.deepEqual(first.body.data.shine.nextChange, { at: start + 30000, remainingMs: 30000 });
  elapsed += 29000;
  for (const id of ['fixture-a', 'fixture-b'])
    assert.equal((await read(id)).body.data.shine.nextChange.remainingMs, 1000);
  elapsed += 1000;
  const [fresh, other, empty] = await Promise.all([read(), read(), read('fixture-b')]);
  assert.equal(f.reads.length, 4);
  assert.equal(first.body.data.shine.remaining.pine, 0);
  for (const response of [fresh, other, empty]) {
    const { remaining, gifts } = response.body.data.shine;
    assert.equal(remaining.pine, 2);
    assert.equal(remaining.coupons, 1);
    assert.equal(gifts, '0');
  }
  assert.equal(fresh.body.data.shine.nextChange.at, start + 10800000);
  assert.equal(empty.body.data.shine.nextChange.remainingMs, 86400000);
  assert.equal((await read()).body.upstreamCached, true);
  assert.equal(f.actions.length + f.cancellations.length, 0);
});

test('闪耀次数重置时间无效、过期或超出计时范围时忽略，展示产出更早时先读展示位', async t => {
  const start = Date.UTC(2026, 11, 24, 10);
  const due = start + 8640000;
  const f = registerFixture(t, () => ({ ok: true, data: { serverTime: start, animals: [], shine: {
    unlocked: true, remaining: { resetAt }, display: { entries: [{ slot: 1, production: { nextAt } }] },
  } } }));
  let resetAt, nextAt = null;
  f.status.revisions = { 'fixture-a': 0 };
  const read = async () => {
    f.status.revisions['fixture-a']++;
    return (await f.state('fixture-a', { view: 'shine' })).body.data.shine.nextChange;
  };
  for (resetAt of [null, start, start - 1, start + 7 * 86400000 + 1, String(due), NaN, 0])
    assert.equal(await read(), undefined);
  resetAt = due;
  nextAt = due - 3000;
  assert.equal((await read()).at, nextAt);
  nextAt = due + 3000;
  assert.equal((await read()).at, due);
});

function grassSnapshot(now, ends, amount = 12) {
  const animals = [{ ranchId: '8', shineCubId: '67003', grassBlocked: true, stage: 3 }];
  const room = { id: '8', moduleType: 6, active: true, ranch: { count: 1, animals, grass: { amount: String(amount), emptyAtMs: ends } } };
  const machine = { id: '1', moduleType: 8, active: true, capacity: 50, feed: { count: amount, status: 2 } };
  return { serverTime: now, animals, facilities: [room, machine], shine: {
    unlocked: true, display: { entries: [{ slot: 1, production: { nextAt: now + 7200000 } }] },
  } };
}

test('供草已受限但机器尚有余草，耗尽时两页各合并为一次只读刷新，随后接续展示计时', async t => {
  const start = Date.UTC(2026, 10, 4, 0);
  let elapsed = 0;
  t.mock.method(Date, 'now', () => 10000 + elapsed);
  const f = registerFixture(t, () => ({ ok: true, data: grassSnapshot(start + elapsed, String(start + 35000), elapsed < 35000 ? 12 : 0) }));
  const read = async view => (await f.state('fixture-a', { view })).body;
  const views = ['animals', 'shine'];
  const first = await Promise.all(views.map(read));
  for (const item of first)
    assert.deepEqual(item.data.feedChange, { at: start + 35000, remainingMs: 35000 });
  assert.deepEqual(first[1].data.shine.nextChange, first[1].data.feedChange);
  assert.equal(first[0].data.shine.nextChange, undefined);
  elapsed = 33700;
  for (const view of views) {
    const item = await read(view);
    assert.equal(item.upstreamCached, true);
    assert.equal(item.data.feedChange.remainingMs, 1300);
  }
  assert.equal(first[1].data.feedChange.remainingMs, 35000);
  elapsed = 35000;
  const fresh = await Promise.all([...views, ...views].map(read));
  assert.equal(f.reads.length, 4);
  for (const item of fresh) {
    assert.equal(item.data.facilities[1].feed.count, 0);
    assert.equal(item.data.feedChange, undefined);
  }
  assert.equal(fresh[1].data.shine.nextChange.remainingMs, 7200000);
  assert.equal((await read('animals')).upstreamCached, true);
  assert.equal(f.actions.length + f.cancellations.length, 0);
});

test('多栏共享草量与展示同一时刻不重复失效，按页面、商店和账号隔离', async t => {
  let elapsed = 0;
  t.mock.method(Date, 'now', () => 9000 + elapsed);
  const f = registerFixture(t, (id, view, shop) => {
    const early = id === 'fixture-a' && shop === '5';
    const data = grassSnapshot(30000 + elapsed, 50000);
    const extra = { id: '9', moduleType: 7, active: true, ranch: { count: 1, grass: { amount: '12', emptyAtMs: early ? '34000' : '42000' } } };
    data.facilities.push(extra, { ...extra, id: '10' });
    if (early) data.shine.display.entries[0].production.nextAt = 34000;
    return { ok: true, data };
  });
  const read = async (id, view, shopId) => (await f.state(id, { view, shopId })).body;
  const first = await read('fixture-a', 'shine', '5');
  assert.equal(first.data.feedChange.at, 34000);
  assert.deepEqual(first.data.feedChange, first.data.shine.nextChange);
  assert.equal((await read('fixture-a', 'shine', '6')).data.shine.nextChange.at, 42000);
  assert.equal((await read('fixture-b', 'animals', '5')).data.feedChange.at, 42000);
  assert.equal((await read('fixture-a', 'shop', '5')).data.feedChange, undefined);
  elapsed = 4000;
  const [second, duplicate] = await Promise.all([read('fixture-a', 'shine', '5'), read('fixture-a', 'shine', '5')]);
  assert.equal(second.data.shine.nextChange.at, 50000);
  assert.equal(duplicate.data.feedChange.at, 50000);
  assert.equal((await read('fixture-a', 'shine', '6')).upstreamCached, true);
  assert.equal((await read('fixture-b', 'animals', '5')).upstreamCached, true);
  assert.equal((await read('fixture-a', 'shop', '5')).upstreamCached, true);
  assert.equal(f.reads.length, 5);
  assert.equal(f.actions.length + f.cancellations.length, 0);
});

test('空栏、停机、空机、过期或非法的耗尽时间不触发补读，展示较早时仍优先展示', async t => {
  t.mock.method(Date, 'now', () => 10000);
  let input;
  const f = registerFixture(t, () => ({ ok: true, data: input }));
  f.status.revisions = { 'fixture-a': 0 };
  async function read(change) {
    input = grassSnapshot(10000, '15000');
    change(input.facilities[0], input.facilities[1], input);
    f.status.revisions['fixture-a']++;
    return (await f.state('fixture-a', { view: 'shine' })).body.data;
  }
  for (const mutate of [
    room => { room.active = false; }, room => { room.ranch.count = 0; }, room => { room.ranch.grass.amount = '0'; },
    (_, machine) => { machine.active = false; }, (_, machine) => { machine.feed.count = 0; },
    (_, machine) => { machine.feed.count = '12'; }, (_, machine) => { machine.feed = null; },
    (_, __, data) => { data.facilities = []; }, (_, __, data) => { data.animals = []; },
    ...[null, 0, 10000, 9999, 10001 + 7 * 86400000, '2e4', '15000.0', ' 15000', [15000], true]
      .map(time => room => { room.ranch.grass.emptyAtMs = time; }),
  ]) {
    const data = await read(mutate);
    assert.equal(data.feedChange, undefined);
    assert.equal(data.shine.nextChange.remainingMs, 7200000);
  }
  const first = await read((_, __, data) => { data.shine.display.entries[0].production.nextAt = 12000; });
  assert.equal(first.shine.nextChange.at, 12000);
  assert.equal(first.feedChange.at, 15000);
  assert.equal(f.actions.length + f.cancellations.length, 0);
});

test('动物页实际使用的总览同时保留牧草计时和本日礼包回执，商城本身不增加定时器', async t => {
  const { ranchDay } = require('../src/services/ranch-model');
  const start = Date.UTC(2026, 10, 5, 8);
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const f = registerFixture(t, () => ({ ok: true, data: {
    ...grassSnapshot(now, String(start + 31000), now >= start + 31000 ? 0 : 12),
    mallGift: { status: 'ready' },
  } }));
  const read = async view => (await f.state('fixture-a', { view })).body;
  const first = await read('overview');
  assert.equal(first.data.feedChange.remainingMs, 31000);
  assert.equal(first.data.mallGift.status, 'ready');
  f.status.claimed = ranchDay(now);
  now += 30000;
  const cached = await read('overview');
  assert.equal(cached.upstreamCached, true);
  assert.equal(cached.data.feedChange.remainingMs, 1000);
  assert.equal(cached.data.mallGift.status, 'claimed');
  assert.equal(first.data.mallGift.status, 'ready');
  const gift = await read('mallGift');
  assert.equal(gift.data.feedChange, undefined);
  assert.equal(gift.data.mallGift.status, 'claimed');
  now += 1000;
  const result = await read('overview');
  assert.equal(result.data.feedChange, undefined);
  assert.equal(result.data.mallGift.status, 'claimed');
  assert.equal(result.data.facilities[1].feed.count, 0);
  assert.equal(f.reads.length, 3);
  assert.equal(f.actions.length + f.cancellations.length, 0);
});

test('同一账号的总览和闪耀页共用场景，分别排队读取；同页合并且其他账号不等待', async t => {
  const first = deferred();
  const started = deferred();
  let busy = false;
  const f = registerFixture(t, async (id, view) => {
    if (id === 'fixture-a' && view === 'overview') {
      busy = true;
      started.resolve();
      await first.promise;
      busy = false;
    } else if (id === 'fixture-a' && busy) {
      return { ok: false, code: 'RANCH_BUSY' };
    }
    return { ok: true, data: { view, serverTime: Date.now() } };
  });
  const one = f.state('fixture-a', { view: 'overview' });
  await started.promise;
  const second = f.state('fixture-a', { view: 'shine' });
  const joined = f.state('fixture-a', { view: 'shine' });
  const third = f.state('fixture-a', { view: 'animals' });
  try {
    const separate = await f.state('fixture-b', { view: 'shine' });
    assert.equal(separate.status, 200);
    assert.equal(f.reads.length, 2);
  } finally { first.resolve(); }
  const rows = await Promise.all([one, second, joined, third]);
  assert.deepEqual(rows.map(row => row.status), [200, 200, 200, 200]);
  assert.deepEqual(rows.map(row => row.body.data.view), ['overview', 'shine', 'shine', 'animals']);
  assert.equal(rows[2].body.upstreamCached, true);
  assert.equal(f.reads.length, 4);
  assert.equal(f.actions.length + f.cancellations.length, 0);
});

test('等待另一页结束时账号或权限变化，不再发出旧读取；前一页失败不锁住后续查询', async t => {
  for (const mode of ['auth', 'connection', 'owner', 'stopped', 'revision', 'failure']) {
    const first = deferred();
    const busy = deferred();
    const f = registerFixture(t, async (id, view) => {
      if (view === 'shine') { busy.resolve(); return first.promise; }
      return success;
    });
    const firstRead = f.state('fixture-a', { view: 'shine' });
    await busy.promise;
    const other = f.state('fixture-a', { view: 'animals' });
    await new Promise(resolve => setImmediate(resolve));
    if (mode === 'auth') f.status.authorized = false;
    if (mode === 'connection') f.status.connected = false;
    if (mode === 'owner') f.scopes.set('fixture-a', 'other worker');
    if (mode === 'stopped') f.status.running = false;
    if (mode === 'revision') f.status.revisions = { 'fixture-a': 3 };
    if (mode === 'failure') first.reject(new Error('simulated read failure'));
    else first.resolve(success);
    const [, settled] = await Promise.all([firstRead, other]);
    if (mode === 'failure') {
      assert.equal(settled.status, 200);
      assert.equal(f.reads.length, 2);
      continue;
    }
    assert.equal(f.reads.length, 1, mode);
    assert.equal(settled.status, mode === 'auth' ? 403 : 409, mode);
    Object.assign(f.status, { connected: true, authorized: true, running: true });
    assert.equal((await f.state('fixture-a', { view: 'animals' })).status, 200);
    assert.equal(f.reads.length, 2, mode);
    assert.equal(f.actions.length + f.cancellations.length, 0);
  }
});
