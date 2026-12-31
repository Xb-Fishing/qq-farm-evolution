'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { planIdleProtection } = require('../src/utils/idle-protection');
const { createSessionScheduler } = require('../src/services/session-scheduler');

const worker = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
function section(start, end) {
  const from = worker.indexOf(start);
  const to = worker.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return worker.slice(from, to);
}
const source = new vm.Script([
  section('function canRunRanchAutomation(', 'let unifiedTickActive'),
  section('function retireRanchInterval()', 'function quietTravelDue('),
  section('let restaurantWakeAt =', 'function stopMysteryShopAutoBuyTimer('),
  section('async function runUnifiedTick(', '// ==================== 配置同步'),
  section('const FRIEND_PANEL_ENTRY_METHODS =', '// ==================== 每日礼包总览'),
  section('async function onLoginReady()', 'function scheduleMysteryShopCheck('),
  section('async function onTimer_unified_next_tick()', 'function onTimer_ranch_next_tick'),
  `globalThis.refreshRewardsSchedule = ${worker.match(/refreshRewardsSchedule: (\(\) => \{[\s\S]*?\}),\n\s*send:/)[1]}`,
].join('\n'));

function fixture() {
  const now = 1800000000000;
  const f = { now, due: Infinity, activity: Infinity, farm: now + 600000, socket: { readyState: 1 },
    auto: {}, scene: {}, calls: [], responses: [], reads: 0, idle: 0, manual: 0, own: 0, steal: 0 };
  const service = {
    getRestaurantNextAt() { f.reads++; return f.due; },
    setRestaurantAutomation(at) {
      if (at === 'stale') return { ok: false };
      f.due = at;
      return { ok: true };
    },
    async runRestaurantAutomation(ready) {
      f.calls.push('restaurant');
      f.ready = ready;
      f.due = f.now + 60000;
      return { ok: true };
    },
  };
  // Leave the session scheduler paused. Fire the exact worker callback on a synthetic clock.
  const timers = new Map();
  const scheduler = createSessionScheduler('worker', { timers }, { warn: assert.fail }, { now: () => f.now });
  const noop = () => {};
  const ctx = {
    isRunning: true, loginReady: false, unifiedSchedulerRunning: false, unifiedTickActive: false, friendSyncPaused: false,
    ownHarvestStrikeRunning: false, farmTaskRunning: false, stealTaskRunning: false, helpTaskRunning: false,
    harvestSellRunning: false, sentinelPreEnter: null, OWN_HARVEST_RESERVE_MS: 10000, lastPauseAnnounceAt: now,
    nextFarmRunAt: f.farm, nextHelpRunAt: f.farm, nextStealRunAt: f.farm, process: { env: {} },
    Date: { now: () => f.now }, getWs: () => f.socket, getAutomation: () => f.auto,
    getIdleProtectionUntil: () => f.idle > f.now ? f.idle : 0, setIdleProtectionUntil: at => { f.idle = at; },
    getFriendQuietHours: () => ({ idleProtectionEnabled: !!f.protected }), planIdleProtection,
    pauseRemainMsNow: () => Math.max(0, f.manual - f.now, f.idle - f.now),
    ownHarvestDueAt: () => f.own, getStealDueAt: () => f.steal, ownHarvestIsDue: () => f.own <= f.now,
    ownHarvestIsImminent: lead => f.own - f.now <= lead, armOwnHarvestGuard: noop, clearOwnHarvestGuard: noop,
    markStealDueAt: noop, isFarmSummaryReadActive: () => !!f.reading, getRanchSceneState: () => f.scene,
    nextIdleHorizonMs: () => 0, effectiveWakeBeforeMs: () => 0, formatIdleRemain: noop,
    markIdleQuietUntil: noop, pauseAceReports: noop, resumeAceReports: noop, resetUnifiedSchedule: noop,
    farmCheckTimes: () => ({ farmAt: f.farm, stealAt: Infinity, dogAt: Infinity, knownStealAt: Infinity }),
    nextHelpDispatchAt: () => Infinity, nextActivityRewardsAt: () => f.activity,
    onTimer_shop_travel() { f.calls.push('activity'); f.activity = Infinity; },
    runFarmTick() { f.calls.push('farm'); f.farm = f.now + 600000; },
    ranchScheduler: { stop: noop, start: noop, farmTurnEnded: noop, isRunning: () => !!f.ranch,
      getRanchSchedule: () => ({ farmAt: Infinity, helpAt: Infinity, stealAt: Infinity }) },
    workerScheduler: scheduler, refreshScheduledRipen: noop, bindWorkerReadyEvents: noop,
    getBag: noop, getBagItems: () => [], getUserState: () => ({}), initStatsWithPersistence: noop,
    resetSessionGains: noop, processInviteCodes: noop, onTimer_bad_startup_once: noop, startFarmCheckLoop: noop,
    startFriendCheckLoop: noop, setArmStealWakeCallback: noop, onFarmStealEvidence: noop, startDailyRoutineTimer: noop,
    startMysteryShopAutoBuyTimer: noop, onRanchScheduleChanged: noop,
    syncStatus: noop, log: noop, networkEvents: new EventEmitter(), onWsError: null, onDisconnectHandler: null,
    onReconnectFailed: noop, onKickout: noop, onFriendLandsChanged: noop, onWalletNotify: noop,
    onOwnLandsPanelChanged: noop, onClientVersionUpdate: null, ripenClock: null,
    sendToMaster: msg => f.responses.push(msg),
    require(name) {
      if (name === '../services/restaurant-service' && !f.missing) return service;
      if (name === '../services/ranch-service') return { bindRanchAutomation: noop };
      if (name === '../services/golden-fruit-sale') return { reviewStock: noop };
      if (name === '../services/fertilizer-watch') return { retireFertilizerWatchMode: noop };
      throw new Error(`unavailable ${name}`);
    },
  };
  source.runInNewContext(ctx);
  ctx.bindWorkerNetworkEvents();
  const task = () => timers.get('unified_next_tick');
  return Object.assign(f, { ctx, service, timers, next: () => task().nextRunAt,
    fire() { f.now = task().nextRunAt; return task().callback(); },
    async save(at) {
      await ctx.handleApiCall({ id: 1, method: 'setRestaurantAutomation', args: [at] });
      return f.responses.at(-1).result.ok;
    },
  });
}

test('餐厅开关随登录和成功保存生效，关闭后恢复原长睡且不反复读盘', async () => {
  const f = fixture();
  f.protected = true;
  await f.ctx.onLoginReady();
  assert.equal(f.next(), f.farm);
  assert.equal(f.timers.has('restaurant_tick'), false);
  assert.equal(await f.save(f.now + 60000), true);
  assert.equal(f.next(), f.due);
  assert.equal(f.idle, f.due);
  const reads = f.reads;
  f.ctx.scheduleUnifiedNextTick();
  assert.equal(await f.save('stale'), false);
  assert.equal(f.reads, reads);
  assert.equal(f.next(), f.due);
  assert.equal(await f.save(Infinity), true);
  assert.equal(f.next(), f.farm);
  assert.equal(f.idle, f.farm);
  assert.deepEqual(f.calls, []);
});

test('旧快照热更时补排餐厅，清除旧间隔，缺少模块仍保留原业务时钟', async () => {
  const f = fixture();
  f.ctx.loginReady = f.ctx.unifiedSchedulerRunning = true;
  f.ctx.workerScheduler.setIntervalTask('restaurant_tick', 60000, assert.fail);
  f.due = f.now + 72000;
  f.ctx.refreshRewardsSchedule();
  assert.equal(f.timers.has('restaurant_tick'), false);
  assert.equal(f.next(), f.due);
  f.missing = true;
  f.ctx.refreshRewardsSchedule();
  assert.equal(f.next(), f.farm);
  f.missing = false;
  f.ctx.refreshRewardsSchedule();
  await f.fire();
  assert.deepEqual(f.calls, ['restaurant']);
  assert.equal(f.next(), f.now + 60000);
  f.ctx.isRunning = f.ctx.loginReady = false;
  f.ctx.stopUnifiedScheduler();
  assert.equal(f.timers.has('unified_next_tick'), false);
});

test('同刻先巡田再执行活动和餐厅，分别到期互不触发', async () => {
  const f = fixture();
  f.activity = f.now + 10000;
  f.due = f.now + 20000;
  await f.ctx.onLoginReady();
  await f.fire();
  assert.deepEqual(f.calls, ['activity']);
  await f.fire();
  assert.deepEqual(f.calls, ['activity', 'restaurant']);
  f.activity = f.farm = f.due;
  await f.fire();
  assert.deepEqual(f.calls, ['activity', 'restaurant', 'farm', 'activity', 'restaurant']);
});

test('手动暂停不被餐厅截短，好友同步完成后重新安排已到期的餐厅', async () => {
  const f = fixture();
  f.protected = true;
  f.manual = f.now + 120000;
  f.due = f.now + 60000;
  await f.ctx.onLoginReady();
  assert.equal(f.next(), f.manual);
  let done;
  f.ctx.fetchFriendsDogInfo = () => new Promise(resolve => { done = resolve; });
  const sync = f.ctx.handleApiCall({ id: 2, method: 'fetchFriendsDogInfo', args: [] });
  await f.fire();
  assert.deepEqual(f.calls, []);
  assert.equal(f.next(), f.farm);
  done();
  await sync;
  assert.equal(f.next(), f.now + 100);
  await f.fire();
  assert.deepEqual(f.calls, ['restaurant']);
});

test('进行中的业务、断线、场景恢复和收获保护窗都暂缓餐厅，停用或早已过期的时刻不永久饿死巡查', async () => {
  const f = fixture();
  f.due = f.now;
  await f.ctx.onLoginReady();
  f.auto = { farm: true, harvest: true, friend: true, friend_steal: true };
  const block = async () => {
    await f.fire();
    assert.deepEqual(f.calls, []);
    assert.ok(f.next() >= f.now + 1000);
  };
  for (const key of ['ownHarvestStrikeRunning', 'farmTaskRunning', 'helpTaskRunning', 'stealTaskRunning', 'harvestSellRunning']) {
    f.ctx[key] = true;
    await block();
    f.ctx[key] = false;
  }
  f.scene.busy = true; await block();
  f.scene = { recoveryRequired: true }; await block();
  f.scene = {};
  f.ranch = true; await block(); f.ranch = false;
  f.reading = true; await block(); f.reading = false;
  f.socket.readyState = 3; await block(); f.socket.readyState = 1;
  f.own = f.next() + 9500; await block();
  f.own = f.next() - 900; await block();
  f.steal = f.next() + 1200; await block();
  f.steal = f.next() - 100; await block();
  await f.fire();
  assert.deepEqual(f.calls, ['restaurant']);
  f.auto = { farm: false, harvest: true, friend: false, friend_steal: true };
  f.own = f.steal = f.next();
  await f.fire();
  assert.deepEqual(f.calls, ['restaurant', 'restaurant']);
});

test('餐厅执行中每次复核连接、开关和抢收，断线重登不复用旧任务或覆盖新截止时间', async () => {
  const f = fixture();
  f.due = f.now;
  await f.ctx.onLoginReady();
  let release;
  let ready;
  let entries = 0;
  f.service.runRestaurantAutomation = guard => {
    entries++;
    ready = guard;
    return new Promise(resolve => { release = resolve; });
  };
  const pending = f.fire();
  await f.ctx.onTimer_unified_next_tick();
  assert.equal(entries, 1);
  f.scene = { busy: true, scene: 3 };
  assert.equal(ready(), true);
  f.ctx.friendSyncPaused = true; assert.equal(ready(), false); f.ctx.friendSyncPaused = false;
  f.idle = f.now + 1000; assert.equal(ready(), false); f.idle = 0;
  f.ctx.ownHarvestStrikeRunning = true; assert.equal(ready(), false); f.ctx.ownHarvestStrikeRunning = false;
  const original = f.socket;
  f.socket = { readyState: 1 }; assert.equal(ready(), false); f.socket = original;
  assert.equal(await f.save(Infinity), true);
  assert.equal(ready(), false);
  f.ctx.networkEvents.emit('disconnect');
  f.due = f.now + 90000;
  await f.ctx.onLoginReady();
  assert.equal(ready(), false);
  const reads = f.reads;
  release({ ok: true });
  await pending;
  assert.equal(f.reads, reads);
  assert.equal(f.next(), f.due);
});

test('空跑、异常或仍过期时限制重试频率，其他业务仍能先到期', async () => {
  const f = fixture();
  f.due = f.now;
  await f.ctx.onLoginReady();
  f.service.runRestaurantAutomation = async () => ({ ok: true });
  await f.fire();
  assert.ok(f.next() >= f.now + 1000);
  f.service.runRestaurantAutomation = async () => { throw new Error('fixture'); };
  f.activity = f.next() + 500;
  await f.fire();
  assert.equal(f.next(), f.activity);
  await f.fire();
  assert.deepEqual(f.calls, ['activity']);
  assert.ok(f.next() >= f.now + 1000);
});

test('实际服务按本机时间唤醒，读取任务后重新安排下次巡查', async t => {
  const { createRestaurantService } = require('../src/services/restaurant-service');
  const { encode } = require('../src/services/restaurant-codec');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-clock-'));
  const file = path.join(dir, 'policy.json');
  t.after(() => { fs.rmSync(file, { force: true }); fs.rmdirSync(dir); });
  const f = fixture();
  const bot = createRestaurantService({
    account: 'clock', now: () => f.now + 300000, wall: () => f.now, file: () => file,
    network: {
      getWs: () => f.socket, getUserState: () => ({ gid: '101' }), isConnected: () => true,
      async withRestaurantScene(run) {
        f.scene = { busy: true, scene: 3 };
        try { return await run({ assertCurrent() {} }); } finally { f.scene = {}; }
      },
      async sendMsgAsync(_service, method, request) {
        f.calls.push(method);
        if (method === 'GetRestaurant') return { body: encode('GetRestaurantReply', { restaurant: { profile: { level: 1 } } }) };
        if (method === 'TaskInfo') {
          f.taskRequest = [...request];
          return { body: encode('TaskInfoReply', { task_info: {} }) };
        }
        throw new Error('unexpected request');
      },
    },
  });
  const current = bot.automation();
  bot.automation({ revision: current.revision, policy: { ...current.policy, enabled: true, tasks: true } });
  f.service.getRestaurantNextAt = bot.nextAt;
  f.service.runRestaurantAutomation = bot.tick;
  await f.ctx.onLoginReady();
  assert.equal(f.next(), f.now + 60000);
  await f.fire();
  assert.deepEqual(f.calls, ['GetRestaurant', 'TaskInfo']);
  assert.deepEqual(f.taskRequest, [8, 3]);
  assert.equal(f.next(), f.now + 60000);
});

test('只开总托管时，手动操作的空回执从统一时钟唤醒核对，核实进度后不重发', async t => {
  const { createRestaurantService } = require('../src/services/restaurant-service');
  const { encode } = require('../src/services/restaurant-codec');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fixture();
  let claimed = false;
  let taskId = 7;
  const bot = createRestaurantService({
    account: 'clock', now: () => f.now, wall: () => f.now, file: () => path.join(dir, 'policy.json'),
    network: {
      getWs: () => f.socket, getUserState: () => ({ gid: '101' }), isConnected: () => true,
      withRestaurantScene: run => run({ assertCurrent() {} }),
      async sendMsgAsync(_service, method) {
        f.calls.push(method);
        if (method === 'GetRestaurant') return { body: encode('GetRestaurantReply', { restaurant: { profile: { level: 1 } } }) };
        if (method === 'TaskInfo') return { body: encode('TaskInfoReply', { task_info: { daily_tasks: [
          { id: taskId, task_type: 8, progress: 1, total_progress: 1, is_unlocked: true, is_claimed: claimed },
        ] } }) };
        if (method === 'ClaimTaskReward') return { body: Buffer.alloc(0) };
        throw new Error('unexpected request');
      },
    },
  });
  const current = bot.automation();
  bot.automation({ revision: current.revision, policy: { ...current.policy, enabled: true } });
  f.service.getRestaurantNextAt = bot.nextAt;
  f.service.runRestaurantAutomation = bot.tick;
  f.service.operateRestaurant = async id => ({ ok: true, data: await bot.operate(id) });
  await f.ctx.onLoginReady();
  assert.equal(f.next(), f.farm);
  const quote = (await bot.state('tasks')).actions[0];
  await f.ctx.handleApiCall({ id: 2, method: 'operateRestaurant', args: [quote.quoteId] });
  assert.equal(f.responses.at(-1).result.data.confirmed, false);
  assert.equal(bot.automation().pending, 1);
  assert.equal(f.next(), f.now + 60000);
  assert.equal(f.next(), bot.nextAt());
  claimed = true;
  await f.fire();
  assert.equal(bot.automation().pending, 0);
  assert.deepEqual(f.calls, ['GetRestaurant', 'TaskInfo', 'GetRestaurant', 'TaskInfo', 'ClaimTaskReward', 'GetRestaurant', 'TaskInfo']);
  assert.equal(f.next(), f.farm);
  assert.equal(f.timers.has('restaurant_tick'), false);

  // 上一次核对成功后的间隔不适用于另一项手动领取。
  f.now += 1000;
  taskId++;
  claimed = false;
  const another = (await bot.state('tasks')).actions[0];
  await f.ctx.handleApiCall({ id: 3, method: 'operateRestaurant', args: [another.quoteId] });
  assert.equal(bot.automation().pending, 1);
  assert.equal(f.next(), f.now + 60000);
  claimed = true;
  await f.fire();
  assert.equal(bot.automation().pending, 0);
  assert.equal(f.calls.filter(method => method === 'ClaimTaskReward').length, 2);
});

test('操作异常或尚待恢复场景也重新读取核对时间，场景恢复前只退避', async () => {
  for (const outcome of ['recovery', 'failure', 'throw']) {
    const f = fixture();
    f.protected = true;
    await f.ctx.onLoginReady();
    f.service.operateRestaurant = () => {
      f.due = f.now + 60000;
      f.scene.recoveryRequired = true;
      if (outcome === 'throw') throw new Error('fixture');
      return outcome === 'failure' ? { ok: false } : { ok: true, data: { confirmed: false, sceneRecoveryRequired: true } };
    };
    await f.ctx.handleApiCall({ id: 2, method: 'operateRestaurant', args: [] });
    assert.equal(f.next(), f.due, outcome);
    await f.fire();
    assert.deepEqual(f.calls, []);
    const retryAt = f.next();
    assert.equal(retryAt, f.now + 5000);
    f.service.operateRestaurant = () => ({ ok: false });
    await f.ctx.handleApiCall({ id: 3, method: 'operateRestaurant', args: ['stale'] });
    assert.equal(f.next(), retryAt);
    f.scene.recoveryRequired = false;
    await f.fire();
    assert.deepEqual(f.calls, ['restaurant']);
  }
});

test('普通查看不刷新时钟，已核对最后一项恢复原长睡，操作冲突不取消在途巡查', async () => {
  const f = fixture();
  f.protected = true;
  f.due = f.now + 60000;
  await f.ctx.onLoginReady();
  f.service.getRestaurantState = changed => ({ ok: true, data: { pendingChanged: changed } });
  const reads = f.reads;
  await f.ctx.handleApiCall({ id: 2, method: 'getRestaurantState', args: [false] });
  assert.equal(f.reads, reads);
  assert.equal(f.idle, f.due);
  f.due = Infinity;
  await f.ctx.handleApiCall({ id: 3, method: 'getRestaurantState', args: [true] });
  assert.equal(f.next(), f.farm);
  assert.equal(f.idle, f.farm);
  f.service.operateRestaurant = () => ({ ok: false });
  let active;
  f.service.runRestaurantAutomation = async ready => {
    await f.ctx.handleApiCall({ id: 4, method: 'operateRestaurant', args: [] });
    active = ready();
    f.due = Infinity;
  };
  await f.save(f.now + 60000);
  await f.fire();
  assert.equal(active, true);
  assert.equal(f.next(), f.farm);
});
