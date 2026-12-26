'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-wish-runtime-'));
process.env.FARM_DATA_DIR = dir;
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { createWorkerManager } = require('../src/runtime/worker-manager');
const { createDataProvider } = require('../src/runtime/data-provider');
const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
const { createScheduler } = require('../src/services/scheduler');

const worker = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
function section(start, end) {
  const a = worker.indexOf(start);
  const b = worker.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return worker.slice(a, b);
}
const source = [
  section('function canRunRanchAutomation(', 'let unifiedTickActive'),
  section('async function onTimer_shop_travel()', 'function startRanchAutomationTimer'),
  section('function nextActivityRewardsAt(', 'function startUnifiedScheduler('),
  section('const FRIEND_PANEL_ENTRY_METHODS =', '// ==================== 每日礼包总览'),
  section('async function onTimer_unified_next_tick()', 'function onTimer_ranch_next_tick'),
].join('\n');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { resolve, promise };
}

function fixture(t) {
  const now = Date.parse('2026-12-26T05:00:00Z');
  const state = { ws: { readyState: 1 }, pause: 0, allowed: true, due: Infinity, now, ticks: 0 };
  t.mock.method(Date, 'now', () => state.now);
  const account = { id: 'snow', platform: 'qq', name: 'fixture', code: 'fixture' };
  const getAccounts = () => ({ accounts: [account] });
  const workers = {};
  const proc = Object.assign(new EventEmitter(), { send() {}, exitCode: null, signalCode: null });
  const manager = createWorkerManager({
    workers, getAccounts, fork: () => proc, runtimeMode: 'fork', processRef: { env: {} },
    globalLogs: [], workerScriptPath: '', mainEntryPath: '', log() {}, addAccountLog() {},
    normalizeStatusForPanel: x => x, buildConfigSnapshotForAccount: () => ({}),
    getOfflineAutoDeleteMs: () => Infinity, triggerOfflineReminder() {}, addOrUpdateAccount() {}, deleteAccount() {},
  });
  t.after(() => createScheduler('worker_manager').clearAll());
  assert.equal(manager.startWorker(account), true);
  workers.snow.status = { connection: { connected: true } };
  const calls = [];
  const replies = [];
  const timers = [];
  const logs = [];
  const service = {
    panel: async () => ({ tickets: 20 }),
    configure: async request => { state.due = now + 2500; return { policy: request }; },
    action: async request => { state.due = now + 4000; return { applied: request.action }; },
    tick: async current => { assert.ok(current()); state.ticks++; state.due = Infinity; },
    nextAt: () => state.due,
  };
  const ctx = {
    isRunning: true, loginReady: true, unifiedSchedulerRunning: true, unifiedTickActive: false,
    friendSyncPaused: false, farmTaskRunning: false, stealTaskRunning: false, lastPauseAnnounceAt: now,
    Date, getWs: () => state.ws, getAutomation: () => ({}), pauseRemainMsNow: () => state.pause,
    getFriendQuietHours: () => ({}), getIdleProtectionUntil: () => 0, isFarmSummaryReadActive: () => false,
    armOwnHarvestGuard() {}, ownHarvestDueAt: () => 0, markIdleQuietUntil() {}, pauseAceReports() {}, resumeAceReports() {},
    farmCheckTimes: () => ({ stealEnabled: true, farmAt: now + 120000, stealAt: Infinity, dogAt: Infinity }),
    nextHelpDispatchAt: () => Infinity, ranchScheduler: { farmTurnEnded() {} },
    workerScheduler: { clear() {}, setTimeoutTask: (key, delay, run) => timers.push({ key, delay, run }) },
    require(name) {
      if (name === '../services/snowy-wish') return service;
      if (name === '../services/shop-travel-actions') return { tick: async () => {} };
      if (name === '../services/qingmei-activity' || name === '../services/solar-calendar') return { patrol: async () => {} };
      throw new Error(`意外依赖 ${  name}`);
    },
    log(...args) { logs.push(args); },
    sendToMaster(message) { replies.push(message); proc.emit('message', structuredClone(message)); },
  };
  vm.runInNewContext(source, ctx);
  proc.send = msg => {
    if (msg.type !== 'api_call') return;
    calls.push(msg);
    return ctx.handleApiCall(structuredClone(msg));
  };
  const provider = createDataProvider({ getAccounts, workers, callWorkerApi: manager.callWorkerApi,
    buildDefaultStatus: () => ({}), normalizeStatusForPanel: x => x });
  const routes = new Map();
  registerAdminGameUpdateRoutes({
    app: { get: (url, fn) => routes.set(`get${  url}`, fn), post: (url, fn) => routes.set(`post${  url}`, fn) },
    provider, getAccountIdFromRequest: req => req.id, canAccessAccount: (_, id) => state.allowed && id === account.id,
    sendProviderError: (_, error) => { throw error; },
  });
  async function request(endpoint, body, id = 'snow') {
    const key = `${body === undefined ? 'get' : 'post'  }/api/activity/snowy-wish${  endpoint}`;
    const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
    await routes.get(key)({ id, body }, response);
    return { status: response.statusCode, ...response.body };
  }
  return { ctx, service, state, workers, provider, calls, replies, request, timers, logs };
}

test('雪乡面板经账号路由、Provider、Worker 读取，策略和动作都重新设置统一定时器', async t => {
  const { ctx, calls, request, timers, state } = fixture(t);
  assert.deepEqual(await request('/panel'), { status: 200, ok: true, data: { tickets: 20 } });
  assert.equal(timers.length, 0);
  const policy = { daily: true };
  assert.deepEqual((await request('/policy', policy)).data, { policy });
  assert.equal(timers.at(-1).key, 'unified_next_tick');
  assert.equal(timers.at(-1).delay, 2500);
  assert.deepEqual((await request('/action', { action: 'daily' })).data, { applied: 'daily' });
  assert.equal(timers.at(-1).delay, 4000);
  assert.deepEqual(calls.map(c => [c.method, c.args]), [
    ['getSnowyWishPanel', []], ['setSnowyWishPolicy', [policy]], ['runSnowyWishAction', [{ action: 'daily' }]],
  ]);
  await timers.at(-1).run();
  assert.equal(state.ticks, 0);
  state.due = state.now;
  await timers.at(-1).run();
  assert.equal(state.ticks, 1);
  assert.equal(ctx.unifiedTickActive, false);
  assert.equal(timers.at(-1).delay, 120000);
});

test('账号授权、连接代次和 Worker 就绪分别检查，过期的操作结果不能交给新会话', async t => {
  const { ctx, request, service, state, calls, workers } = fixture(t);
  assert.equal((await request('/panel', undefined, '')).status, 400);
  assert.equal((await request('/action', {}, 'foreign')).status, 403);
  for (const body of [null, 1, 'bad', []])
    assert.equal((await request('/action', body)).status, 400);
  workers.snow.status.connection.connected = false;
  assert.equal((await request('/policy', {})).ok, false);
  assert.equal(calls.length, 0);
  workers.snow.status.connection.connected = true;
  ctx.loginReady = false;
  for (const [path, body] of [['/panel'], ['/action', {}], ['/policy', {}]])
    assert.equal((await request(path, body)).ok, false);
  ctx.loginReady = true;
  const wait = deferred();
  service.action = () => wait.promise;
  const first = request('/action', {});
  workers.snow = { ...workers.snow };
  wait.resolve({ tickets: 12 });
  assert.equal((await first).status, 409);
  service.panel = async () => { state.allowed = false; throw new Error('私有回包'); };
  assert.equal((await request('/panel')).status, 403);
});

test('手动、自动互斥，暂停及好友同步阻止动作，换连接立刻撤销巡查许可', async t => {
  const { ctx, request, service, state, timers } = fixture(t);
  state.due = state.now;
  state.pause = 12000;
  assert.equal((await request('/action', {})).status, 409);
  await ctx.onTimer_unified_next_tick();
  assert.equal(timers.at(-1).delay, 12000);
  state.pause = 0;
  ctx.friendSyncPaused = true;
  assert.equal((await request('/action', {})).status, 409);
  await ctx.onTimer_unified_next_tick();
  ctx.friendSyncPaused = false;
  ctx.farmTaskRunning = true;
  await ctx.onTimer_unified_next_tick();
  ctx.farmTaskRunning = false;
  assert.equal(state.ticks, 0);
  const wait = deferred();
  service.action = () => wait.promise;
  const writing = request('/action', {});
  assert.equal((await request('/action', {})).status, 409);
  await ctx.onTimer_unified_next_tick();
  assert.equal(state.ticks, 0);
  wait.resolve({ saved: true });
  assert.equal((await writing).ok, true);
  const entered = deferred(); const release = deferred();
  service.tick = async current => { entered.resolve(current); await release.promise; };
  const running = ctx.onTimer_unified_next_tick();
  const current = await entered.promise;
  assert.equal(current(), true);
  assert.equal((await request('/action', {})).status, 409);
  assert.equal((await request('/policy', {})).status, 409);
  state.ws = { readyState: 1 };
  assert.equal(current(), false);
  release.resolve();
  await running;
  assert.equal((await request('/policy', {})).ok, true);
});

test('只转发白名单业务文案，写入结果不明时不重发，失败巡查不忙等、不记录分享码', async t => {
  const { request, service, provider, calls, replies, state, ctx, timers, logs } = fixture(t);
  const failure = Object.assign(new Error('secret-code 参数不合法'), { publicMessage: '请先选择可用礼包' });
  service.action = async () => { throw failure; };
  assert.deepEqual(await request('/action', { action: 'resolve', code: 'secret-code' }), { status: 400, ok: false, error: '请先选择可用礼包' });
  failure.publicMessage = 'x'.repeat(101);
  const unknown = await request('/action', { action: 'resolve', code: 'secret-code' });
  assert.equal(unknown.status, 502);
  assert.match(unknown.error, /刷新核对/);
  assert.equal(calls.length, 2);
  assert.equal(timers.length, 1);
  service.panel = async () => null;
  assert.equal((await request('/panel')).status, 502);
  provider.getSnowyWishPanel = async () => { throw failure; };
  assert.equal((await request('/panel')).status, 502);
  service.tick = async () => { throw failure; };
  state.due = state.now;
  await ctx.onTimer_unified_next_tick();
  assert.equal(timers.at(-1).delay, 60000);
  await request('/policy', { daily: true });
  assert.equal(timers.at(-1).delay, 2500);
  assert.doesNotMatch(JSON.stringify({ replies, logs, unknown }), /secret-code|xxx/);
});

test('旧雪乡进度仍合并读取，写入使缓存和先前未返回的读取失效', async t => {
  const { request, provider } = fixture(t);
  let reads = 0;
  provider.getActivityDiscoveryList = async () => { reads++; return []; };
  assert.equal((await request('')).state.available, false);
  assert.equal((await request('')).upstreamCached, true);
  assert.equal(reads, 1);
  await request('/action', {});
  assert.equal((await request('')).upstreamCached, false);
  assert.equal(reads, 2);
  await request('/policy', {});
  const wait = deferred(); const entered = deferred();
  provider.getActivityDiscoveryList = () => { entered.resolve(); return wait.promise; };
  const old = request('');
  await entered.promise;
  await request('/action', {});
  wait.resolve([]);
  assert.equal((await old).status, 409);
});

test('真实服务在关闭托管时支持手动领取，重新读取前检查暂停，启用托管后按统一定时器执行', async t => {
  const { createSnowyWish } = require('../src/services/snowy-wish');
  const { request, service, state, timers } = fixture(t);
  const writes = [];
  let snapshots = 0;
  let pausedOnRead = false;
  let claimed = false;
  Object.assign(service, createSnowyWish({
    dir, now: Date.now, log() {},
    ownership: () => ({ account: 'synthetic-wish', key: 'fixture', connection: state.ws, valid: () => true }),
    async rpc(method) {
      if (method === 'snapshot') {
        snapshots++;
        if (pausedOnRead) state.pause = 1000;
        return { phase: 'main', tickets: 20, starDust: 10, share: {
          canDaily: !claimed, dailyClaimed: claimed, tiers: [], links: [],
        } };
      }
      writes.push(method);
      claimed = true;
      return { costs: [], rewards: [{ id: 1056, count: 2 }] };
    },
  }));
  const { data: initial } = await request('/panel');
  assert.ok(initial.stamp);
  assert.equal(initial.policy.claim, false);
  pausedOnRead = true;
  assert.equal((await request('/action', { stamp: initial.stamp, action: 'daily' })).ok, false);
  assert.deepEqual(writes, []);
  pausedOnRead = false;
  state.pause = 0;
  const { data: before } = await request('/panel');
  const manual = await request('/action', { stamp: before.stamp, action: 'daily' });
  assert.equal(manual.ok, true);
  assert.equal(manual.data.share.dailyClaimed, true);
  assert.deepEqual(writes, ['daily']);
  assert.equal((await request('/action', { stamp: before.stamp, action: 'daily' })).status, 400);
  claimed = false;
  const reads = snapshots;
  const { data: fresh } = await request('/panel');
  assert.equal(snapshots, reads + 1);
  assert.equal(fresh.share.canDaily, true);
  const auto = await request('/policy', { policy: { ...fresh.policy, claim: true }, revision: fresh.revision });
  assert.equal(auto.ok, true);
  assert.equal(timers.at(-1).delay, 5000);
  state.now += 5000;
  await timers.at(-1).run();
  assert.deepEqual(writes, ['daily', 'daily']);
  assert.equal((await request('/panel')).data.share.dailyClaimed, true);
});

test('关闭托管时写入后断线，恢复调度只读回核对，绝不重复领奖', async t => {
  const { createSnowyWish } = require('../src/services/snowy-wish');
  const { request, service, state, timers } = fixture(t);
  let writes = 0;
  let reads = 0;
  Object.assign(service, createSnowyWish({
    dir, now: Date.now, log() {},
    ownership: () => ({ account: 'synthetic-disconnect', key: 'fixture', connection: state.ws, valid: () => true }),
    async rpc(method) {
      if (method === 'snapshot') {
        reads++;
        return { phase: 'main', share: { canDaily: !writes, dailyClaimed: Boolean(writes), tiers: [], links: [] } };
      }
      writes++;
      state.ws = { readyState: 1 };
      return { costs: [], rewards: [{ id: 1056, count: 2 }] };
    },
  }));
  await service.tick();
  assert.equal(service.nextAt(), Infinity);
  const { data } = await request('/panel');
  const unknown = await request('/action', { stamp: data.stamp, action: 'daily' });
  assert.equal(unknown.status, 502);
  assert.equal(writes, 1);
  assert.equal(timers.at(-1).delay, 60000);
  const before = reads;
  state.now += 60000;
  await timers.at(-1).run();
  assert.equal(reads, before + 1);
  assert.equal(writes, 1);
  assert.equal(service.nextAt(), Infinity);
  assert.deepEqual((await request('/panel')).data.pending, []);
});
