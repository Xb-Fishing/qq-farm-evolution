const assert = require('node:assert/strict');
const { test, after, afterEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const crypto = require('node:crypto');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-idle-protection-'));
process.env.FARM_DATA_DIR = fixture;
process.env.FARM_ACCOUNT_ID = 'synthetic-idle-account';
const files = ['core/worker.js', 'utils/network.js', 'utils/behavior.js', 'utils/idle-protection.js',
  'models/store.js', 'services/friend-visit.js'];
const sourceRoot = path.resolve(__dirname, '../src');
const fingerprint = () => files.map(file => {
  const absolute = path.resolve(sourceRoot, file);
  assert.ok(absolute.startsWith(sourceRoot + path.sep));
  return [file, fs.statSync(absolute).mode & 0o777, crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')];
});
const original = fingerprint();
const protection = require('../src/utils/idle-protection');
const { idleNapMs } = require('../src/utils/behavior');
const store = require('../src/models/store');
afterEach(() => { protection.setIdleProtectionUntil(0); assert.deepEqual(fingerprint(), original); });
after(() => {
  try { assert.deepEqual(fingerprint(), original); }
  finally { assert.equal(path.dirname(fixture), os.tmpdir()); fs.rmSync(fixture, { recursive: true, force: true }); }
});

function actualFunction(relative, name) {
  const source = fs.readFileSync(path.join(sourceRoot, relative), 'utf8');
  const start = new RegExp(`(?:async )?function ${name}\\(`).exec(source);
  assert.ok(start, `existing production function ${name}`);
  const end = source.indexOf('\n}', start.index);
  assert.ok(end > start.index);
  return source.slice(start.index, end + 2);
}

test('configured nap range is honored above ten minutes and leaves the active window', () => {
  for (let i = 0; i < 100; i++) {
    const delay = idleNapMs(3600_000, 8000, { minSleepMs: 12 * 60_000, maxSleepMs: 20 * 60_000, activeMs: 10 * 60_000 });
    assert.ok(delay >= 12 * 60_000 && delay <= 20 * 60_000);
  }
  assert.equal(idleNapMs(14 * 60_000, 8000, { minSleepMs: 5 * 60_000, maxSleepMs: 20 * 60_000, activeMs: 10 * 60_000 }), 8000);
  assert.equal(idleNapMs(0, 8000, { minSleepMs: 15 * 60_000, maxSleepMs: 15 * 60_000 }), 15 * 60_000);
});

test('protection only covers idle time, never an already due target or known harvest', () => {
  const now = Date.now();
  const base = { enabled: true, now, farmAt: now + 180_000, helpAt: now + 240_000, horizonMs: 3600_000, activeMs: 600_000 };
  assert.equal(protection.planIdleProtection(base), now + 180_000);
  assert.equal(protection.planIdleProtection({ ...base, enabled: false }), 0);
  assert.equal(protection.planIdleProtection({ ...base, horizonMs: 60_000 }), 0);
  assert.equal(protection.planIdleProtection({ ...base, stealDueAt: now - 1 }), 0);
  assert.equal(protection.planIdleProtection({ ...base, ownDueAt: now + 120_000 }), now + 110_000);
  assert.equal(protection.planIdleProtection({ ...base, stealDueAt: now + 90_000 }), now + 88_500);
});

test('rediscovery minutes apply only to the selected account, survive partial saves and clear explicitly', () => {
  const save = (accountId, intervals) => store.applyConfigSnapshot({ intervals }, { persist: false, accountId });
  const id = 'fixture-discovery';
  assert.equal(store.getIntervals(id).stealRediscoveryMinutes, null);
  save(id, { stealRediscoveryMinutes: 1 });
  save(id, { helpMin: 11 });
  assert.equal(store.getIntervals(id).stealRediscoveryMinutes, 1);
  assert.equal(store.getIntervals('other-fixture-discovery').stealRediscoveryMinutes, null);
  save(id, { stealRediscoveryMinutes: null });
  assert.equal(store.getIntervals(id).stealRediscoveryMinutes, null);
  assert.equal(store.getIntervals(id).helpMin, 11);
});

test('saved setting defaults off, roundtrips the range and preserves a longer manual pause', () => {
  const id = process.env.FARM_ACCOUNT_ID;
  store.applyConfigSnapshot({ friendQuietHours: {} }, { persist: false, accountId: id });
  assert.equal(store.getFriendQuietHours(id).idleProtectionEnabled, false);
  store.applyConfigSnapshot({ friendQuietHours: { idleProtectionEnabled: true, minSleepMinutes: 12, maxSleepMinutes: 20 } }, { persist: false, accountId: id });
  assert.equal(store.getFriendQuietHours(id).minSleepMinutes, 12);
  assert.equal(store.getFriendQuietHours(id).maxSleepMinutes, 20);
  const now = Date.now();
  protection.setIdleProtectionUntil(now + 180_000);
  assert.ok(store.getPauseRemainMs(id) > 179_000);
  const manual = new Date(now + 600_000).toISOString();
  store.applyConfigSnapshot({ friendQuietHours: { pauseUntil: manual, idleProtectionEnabled: false } }, { persist: false, accountId: id });
  assert.equal(store.getFriendQuietHours(id).pauseUntil, manual);
  assert.ok(store.getPauseRemainMs(id) > 599_000);
  store.applyConfigSnapshot({ friendQuietHours: { pauseUntil: '' } }, { persist: false, accountId: id });
  assert.equal(store.getPauseRemainMs(id), 0);
  protection.setIdleProtectionUntil(now - 1);
  store.applyConfigSnapshot({ friendQuietHours: { idleProtectionEnabled: true } }, { persist: false, accountId: id });
  assert.equal(store.getPauseRemainMs(id), 0);
});

function wireHarness() {
  let paused = 0; let sent = 0; let governed = 0; let recorded = 0; let release;
  const timers = new Map();
  const context = {
    process: { env: { FARM_ACCOUNT_ID: 'synthetic-idle-account' } },
    getStoreModule: () => ({ getWirePauseRemainMs: () => paused }),
    ws: { readyState: 1, send: () => { sent++; } }, WebSocket: { OPEN: 1 },
    clientSeq: 1, nextRequestId: 0, requestGeneration: 0, requestsStopping: false, networkStopped: false,
    activeRequests: new Map(), performance: { now: () => 0 }, pendingCallbacks: new Map(),
    prepareMsgBody: async () => Buffer.from('synthetic'), encodeMsg: (_service, _method, encoded) => encoded,
    userState: { gid: 42 }, requestGovernor: { getRosterReadLane: () => undefined, isFriendRequest: () => false, checkRequest: () => { governed++; return { allowed: true }; }, recordSent: () => { recorded++; } },
    networkScheduler: { setTimeoutTask: (key, delay, fn) => timers.set(key, fn), clear: key => timers.delete(key) },
    isConnected: () => true, log() {}, GOVERNED_BUDGET_REASONS: new Set(), sessionTransportHooks: null,
  };
  vm.createContext(context);
  vm.runInContext(['sessionAuthorityError', 'businessPauseError', 'createSendContext', 'sendWithContext', 'sendMsg', 'sendMsgAsync'].map(n => actualFunction('utils/network.js', n)).join('\n'), context);
  return { context, timers, pause: n => { paused = n; }, counters: () => ({ sent, governed, recorded }),
    blockEncoding() { context.prepareMsgBody = () => new Promise(r => { release = r; }); }, release() { release(Buffer.from('synthetic')); } };
}

test('wire guard blocks all business paths without budget accounting, heartbeat and login remain available', async () => {
  const h = wireHarness(); h.pause(60_000);
  for (const [service, method] of [['gamepb.plantpb.PlantService', 'Harvest'], ['gamepb.visitpb.VisitService', 'Enter'],
    ['gamepb.friendpb.FriendService', 'GetAll'], ['synthetic.service', 'Heartbeat']]) {
    await assert.rejects(h.context.sendMsgAsync(service, method, Buffer.alloc(0)), { code: 'LOCAL_BUSINESS_PAUSED' });
  }
  assert.deepEqual(h.counters(), { sent: 0, governed: 0, recorded: 0 });
  assert.equal(await h.context.sendMsg('gamepb.userpb.UserService', 'Heartbeat', Buffer.alloc(0)), true);
  assert.equal(await h.context.sendMsg('gamepb.userpb.UserService', 'Login', Buffer.alloc(0)), true);
  assert.equal(h.counters().sent, 2);
  h.pause(0);
  assert.equal(await h.context.sendMsg('gamepb.plantpb.PlantService', 'Harvest', Buffer.alloc(0)), true);
  assert.equal(h.counters().sent, 3);
});

test('a pause beginning during encoding cancels the queued send and clears callbacks and timeouts', async () => {
  const h = wireHarness(); h.blockEncoding();
  const pending = h.context.sendMsgAsync('gamepb.plantpb.PlantService', 'Harvest', Buffer.alloc(0));
  h.pause(60_000); h.release();
  await assert.rejects(pending, { code: 'LOCAL_BUSINESS_PAUSED' });
  assert.deepEqual(h.counters(), { sent: 0, governed: 1, recorded: 0 });
  assert.equal(h.context.pendingCallbacks.size, 0); assert.equal(h.timers.size, 0);
});

test('real unified scheduling converts a long nap to protection and resumes at its deadline', async () => {
  let now = Date.now(); let scheduled; let ran = 0; let protectedUntil = 0; let ranchBusy = true;
  const ctx = {
    unifiedSchedulerRunning: true, loginReady: true, Date: { now: () => now },
    nextFarmRunAt: now + 180_000, helpRetryAt: 0, nextHelpRunAt: now + 240_000,
    nextActivityRewardsAt: () => now + 86400_000, getAutomation: () => ({ friend_steal: true }), stealIsImminent: () => false,
    unifiedTickActive: false, hasPartialFriendStealTimes: () => false,
    ranchScheduler: { isRunning: () => ranchBusy, getRanchSchedule: () => ({ farmAt: Infinity, helpAt: Infinity, stealAt: Infinity }), farmTurnEnded() {} },
    pauseRemainMsNow: () => Math.max(0, protectedUntil - now),
    getFriendQuietHours: () => ({ idleProtectionEnabled: true }),
    getRanchSceneState: () => ({ busy: false, recoveryRequired: false }),
    getIdleProtectionUntil: () => protectedUntil, friendSyncPaused: false,
    setIdleProtectionUntil: n => { protectedUntil = n; }, planIdleProtection: protection.planIdleProtection,
    ownHarvestDueAt: () => 0, resolveStealDueAt: () => now + 3600_000,
    nextIdleHorizonMs: () => 3600_000, effectiveWakeBeforeMs: () => 600_000,
    workerScheduler: { clear() {}, setTimeoutTask: (key, delay, fn) => { scheduled = { delay, fn }; } },
    markIdleQuietUntil() {}, pauseAceReports() {}, resumeAceReports() {}, formatIdleRemain: () => '3分', log() {},
    nextScheduledStealAt: () => now + 30_000,
    runUnifiedTick: async () => { ran++; ctx.nextFarmRunAt = now + 8000; ctx.nextHelpRunAt = now + 30_000; },
  };
  vm.createContext(ctx); vm.runInContext(['helpExperienceCapped', 'farmCheckTimes', 'nextHelpDispatchAt', 'scheduleUnifiedNextTick', 'onTimer_unified_next_tick'].map(name => actualFunction('core/worker.js', name)).join('\n'), ctx);
  ctx.scheduleUnifiedNextTick();
  assert.equal(protectedUntil, 0, "an in-flight ranch turn must finish before an account-wide idle pause");
  ranchBusy = false;
  const readyScene = ctx.getRanchSceneState;
  for (const scene of [{ busy: true }, { recoveryRequired: true }]) {
    ctx.getRanchSceneState = () => scene;
    ctx.scheduleUnifiedNextTick();
    assert.equal(protectedUntil, 0, 'wait for the farm scene before starting a new protection window');
  }
  ctx.getRanchSceneState = readyScene;
  ctx.scheduleUnifiedNextTick();
  assert.equal(scheduled.delay, 180_000); assert.equal(protectedUntil, now + 180_000);
  assert.equal(ran, 0); now += 180_000;
  await scheduled.fn(); assert.equal(ran, 1); assert.equal(scheduled.delay, 8000);
  let trip = 0;
  protectedUntil = now + 180000;
  const arrival = now + 3000;
  ctx.nextActivityRewardsAt = () => trip ? Infinity : arrival;
  ctx.onTimer_shop_travel = async () => { trip++; };
  ctx.scheduleUnifiedNextTick();
  assert.equal(scheduled.delay, 3000);
  now = arrival;
  await scheduled.fn();
  assert.equal(trip, 1);
  assert.equal(scheduled.delay, 8000);
});

test('auto feeding wakes idle protection at its own deadline and waits for a manual pause', async () => {
  let now = Date.now(); let alarm; let fed = 0;
  let due = now + 120_000;
  let idleUntil = now + 600_000;
  const manualUntil = now + 150_000;
  const ctx = {
    unifiedSchedulerRunning: true, loginReady: true, friendSyncPaused: false, unifiedTickActive: false,
    Date: { now: () => now }, getAutomation: () => ({ friend: false, dog_auto_feed: true }),
    nextFarmRunAt: now + 900_000, nextHelpRunAt: now + 900_000, helpRetryAt: 0,
    nextActivityRewardsAt: () => Infinity, getFriendQuietHours: () => ({ idleProtectionEnabled: true }),
    pauseRemainMsNow: () => Math.max(0, idleUntil - now, manualUntil - now), getIdleProtectionUntil: () => Math.max(0, idleUntil > now ? idleUntil : 0),
    getRanchSceneState: () => ({ busy: false, recoveryRequired: false }),
    setIdleProtectionUntil: value => { idleUntil = value; }, planIdleProtection: protection.planIdleProtection,
    ownHarvestDueAt: () => 0, ownHarvestIsDue: () => false, armOwnHarvestGuard() {}, markStealDueAt() {},
    nextIdleHorizonMs: () => 0, effectiveWakeBeforeMs: () => 0,
    hasPartialFriendStealTimes: () => false, markIdleQuietUntil() {}, pauseAceReports() {}, resumeAceReports() {}, log() {}, formatIdleRemain() {},
    ranchScheduler: { isRunning: () => false, getRanchSchedule: () => ({ farmAt: Infinity, stealAt: Infinity, helpAt: Infinity }), farmTurnEnded() {} },
    workerScheduler: { clear() {}, setTimeoutTask: (_key, delay, fn) => { alarm = { at: now + delay, fn }; } },
    require: name => {
      assert.equal(name, '../services/manual-commerce');
      return { getDogAutoFeedingAt: at => Math.max(at, due), runDogAutoFeeding: async () => { fed++; due = now + 720_000; } };
    },
  };
  vm.createContext(ctx);
  const names = ['farmCheckTimes', 'nextHelpDispatchAt', 'helpExperienceCapped', 'runUnifiedTick', 'scheduleUnifiedNextTick', 'onTimer_unified_next_tick'];
  vm.runInContext(names.map(name => actualFunction('core/worker.js', name)).join('\n'), ctx);
  ctx.scheduleUnifiedNextTick();
  assert.equal(idleUntil, due);
  assert.equal(alarm.at, manualUntil);
  assert.equal(fed, 0);
  now = alarm.at;
  await alarm.fn();
  assert.equal(fed, 1);
  assert.equal(alarm.at, due);
});

test('farm and help rearming cannot postpone the shared unknown-maturity discovery', () => {
  let now = 100000;
  let marked = 0;
  const ctx = {
    Date: { now: () => now }, CONFIG: {}, nextStealRunAt: 0, stealOverdueStrikes: 0, farmStealRetryAt: 0, farmDiscoveryAt: 0, hasPartialFriendStealTimes: () => false,
    getNextFarmSummaryWakeAt: () => 0, getNextStealDueAtMs: () => 0, getNextWatchDueAt: () => 0, getNextWatchlistStealDueAtMs: () => 0,
    mergeDueAt: require('../src/services/steal-schedule').mergeDueAt, armMaturitySentinel() {},
    getStealDueAt: () => marked, markStealDueAt: value => { marked = value; }, stealRediscoveryDelayMs: () => 350000,
  };
  vm.createContext(ctx); vm.runInContext(actualFunction('core/worker.js', 'armStealWake'), ctx);
  ctx.armStealWake(now, true);
  const due = ctx.nextStealRunAt;
  for (const at of [now + 32000, due - 1, due, due + 1000]) {
    now = at; ctx.armStealWake();
    assert.equal(ctx.nextStealRunAt, due);
  }
  ctx.armStealWake(now, true);
  assert.equal(ctx.nextStealRunAt, now + 350000);
  ctx.nextStealRunAt = now + 86400000;
  ctx.armStealWake();
  assert.equal(ctx.nextStealRunAt, now + 350000);
});

test('the farm help countdown follows both friend switches while ranch help keeps its own status', () => {
  const now = Date.UTC(2026, 11, 10, 14);
  const automation = { friend: true, friend_help: true };
  const ranch = { getRanchSchedule: () => ({ help: true }) };
  const ctx = vm.createContext({
    getAutomation: () => automation,
    nextFarmRunAt: now + 120000,
    nextHelpRunAt: now + 60000,
    helpRetryAt: 0,
  });
  const names = ['helpExperienceCapped', 'farmCheckTimes', 'sharedCheckTimes', 'nextCheckStatus'];
  vm.runInContext(names.map(name => actualFunction('core/worker.js', name)).join('\n'), ctx);

  function helpStatus() {
    const checks = ctx.sharedCheckTimes(now, ranch);
    const farmStatus = ctx.nextCheckStatus(now, checks, 0);
    const ranchStatus = ctx.nextCheckStatus(now, checks.ranch, 0);
    return [
      [farmStatus.helpEnabled, farmStatus.helpRemainSec],
      [ranchStatus.helpEnabled, ranchStatus.helpRemainSec],
    ];
  }

  const enabled = helpStatus();
  automation.friend_help = false;
  const helpOff = helpStatus();
  automation.friend_help = true;
  automation.friend = false;
  const friendsOff = helpStatus();
  automation.friend = true;
  const restored = helpStatus();
  assert.deepEqual({ enabled, helpOff, friendsOff, restored }, {
    enabled: [[true, 60], [true, 60]],
    helpOff: [[false, 60], [true, 60]],
    friendsOff: [[false, 60], [true, 60]],
    restored: [[true, 60], [true, 60]],
  });
});

test('the scheduler dispatches the farm and ranch clocks separately and shares help opportunities while only farm help observes the farm XP cap', async t => {
  let now = Date.UTC(2026, 11, 10, 14);
  const start = now;
  const calls = [];
  const runtimeLogs = [];
  const timers = new Map();
  let holdRanch;
  let holdFarm;
  let deferHelp = false;
  let ranchHelp = true;
  let capped = false;
  let farmMaturity = now + 32000;
  let friendMaturity = now + 266000;
  let cropMaturity = 0;
  const automation = { farm: true, friend: true, friend_steal: true, friend_help: true, friend_help_exp_limit: true };
  const ranch = {
    getRanchSchedule: () => ({ farm: true, help: ranchHelp, steal: true, farmAt: farmMaturity, stealAt: friendMaturity, knownStealAt: friendMaturity, partial: true }),
    async runRanchAutomation(lane) {
      calls.push(`ranch-${  lane}`);
      if (lane === 'farm') farmMaturity = Infinity;
      if (lane === 'steal') { friendMaturity = Infinity; await holdRanch; }
    },
  };
  const limits = { checkDailyReset() { if (now >= start + 7200000) capped = false; }, getCanGetHelpExp: () => !capped };
  const ctx = {
    require: name => name.endsWith('ranch-scheduler') ? {
      createRanchScheduler: options => require('../src/services/ranch-scheduler').createRanchScheduler({ ...options, now: () => now }),
    } : name.endsWith('ranch-service') ? ranch : name.endsWith('friend-operation-limits') ? limits
      : { getServerTimeSec: () => now / 1000 },
    Date: class extends Date { static now() { return now; } }, formatLocalDateTime24: date => date.toISOString(),
    log(tag, msg, meta) { runtimeLogs.push({ tag, msg, meta }); },
    CONFIG: { farmCheckIntervalMin: 550000, farmCheckIntervalMax: 650000,
      helpCheckIntervalMin: 400000, helpCheckIntervalMax: 500000 },
    nextFarmRunAt: now + 430000, helpRetryAt: 0, nextHelpRunAt: now + 410000, nextStealRunAt: now + 450000,
    nextScheduledStealAt: () => ctx.nextStealRunAt, resolveStealDueAt: () => cropMaturity, getStealDueAt: () => cropMaturity,
    unifiedSchedulerRunning: true, loginReady: true, isRunning: true, unifiedTickActive: false, ownHarvestStrikeRunning: false,
    hasPartialFriendStealTimes: () => false, randInt: min => min, getIdleProtectionUntil: () => 0,
    farmTaskRunning: false, helpTaskRunning: false, stealTaskRunning: false, friendSyncPaused: false,
    getAutomation: () => automation, nextActivityRewardsAt: () => Infinity, pauseRemainMsNow: () => 0,
    getFriendQuietHours: () => ({}), planIdleProtection: protection.planIdleProtection,
    workerScheduler: { clear(key) { timers.delete(key); }, setTimeoutTask(key, delay, fn) { timers.set(key, { at: now + delay, fn }); } },
    ownHarvestDueAt: () => 0, ownHarvestIsDue: () => false, ownHarvestIsImminent: () => false,
    stealIsDue: () => false, stealIsImminent: () => false, armOwnHarvestGuard() {}, markStealDueAt() {},
    markIdleQuietUntil() {}, pauseAceReports() {}, resumeAceReports() {}, getNextMatureInMs: () => 0,
    nextIdleHorizonMs: () => 0, effectiveWakeBeforeMs: () => 0, ordinarySlowdownFloorMs: () => 0,
    idleMaxSleepMs: () => 0, idleMinSleepMs: () => 0, idleNapMs: (_, patrol) => patrol,
    capDelayByMatureInMs: value => value, maybeStretchDelay: value => value, logIdleSleep() {},
    randomIntervalMs: (min, max) => (min + max) / 2, stealRediscoveryDelayMs: () => 400000, isTransientNetworkError: () => false,
    checkFarm() { calls.push('farm'); }, flushOwnPriorityDeferred() {},
    async checkFriends({ onlyHelp, onDeferred }) {
      calls.push(onlyHelp ? 'help' : 'steal');
      if (onlyHelp && deferHelp) onDeferred();
      if (!onlyHelp) await holdFarm;
    },
    armStealWake(_now, checked) { if (checked) { ctx.nextStealRunAt = now + 400000; cropMaturity = 0; } },
  };
  vm.createContext(ctx);
  const source = fs.readFileSync(path.join(sourceRoot, 'core/worker.js'), 'utf8');
  vm.runInContext(source.slice(source.indexOf('const ranchScheduler ='), source.indexOf('function helpExperienceCapped')), ctx);
  const scheduler = vm.runInContext('ranchScheduler', ctx);
  const names = ['onTimer_ranch_next_tick', 'onRanchScheduleChanged', 'helpExperienceCapped', 'farmCheckTimes', 'nextHelpDispatchAt', 'sharedCheckTimes', 'nextCheckStatus',
    'runUnifiedTick', 'runFarmTick', 'runHelpTick', 'runStealTick', 'scheduleUnifiedNextTick', 'onTimer_unified_next_tick'];
  vm.runInContext(names.map(name => actualFunction('core/worker.js', name)).join('\n'), ctx);
  const status = (page = 'farm') => {
    const checks = ctx.sharedCheckTimes(now, scheduler);
    return ctx.nextCheckStatus(now, page === 'ranch' ? checks.ranch : checks, 0);
  };
  const farmKey = 'unified_next_tick'; const ranchKey = 'ranch_next_tick';
  function fire(key, at) {
    const task = timers.get(key);
    assert.equal(task?.at, at, key);
    assert.ok(at >= now);
    now = at;
    timers.delete(key);
    return task.fn();
  }
  async function step(key, at, expected) {
    await fire(key, start + at);
    assert.deepEqual(calls.splice(0), expected);
  }
  const summary = page => {
    const v = status(page);
    return [v.farmRemainSec, v.helpRemainSec, v.stealRemainSec, v.stealKnownRemainSec, v.stealTimePartial];
  };
  assert.deepEqual(summary('farm'), [430, 410, 450, 0, false]);
  assert.deepEqual(summary('ranch'), [430, 410, 266, 266, true]);
  scheduler.start();
  ctx.scheduleUnifiedNextTick();
  const originalFarmTimer = timers.get(farmKey);
  await step(ranchKey, 32000, ['ranch-farm']);
  assert.equal(timers.get(farmKey), originalFarmTimer);
  await step(ranchKey, 266000, ['ranch-steal']);
  await step(farmKey, 410000, ['help']);
  await step(ranchKey, 410001, ['ranch-help']);
  await step(farmKey, 430000, ['farm']);
  await step(ranchKey, 430001, ['ranch-farm']);
  await step(farmKey, 450000, ['steal']);

  automation.friend_steal = false;
  friendMaturity = now + 3000;
  ctx.onRanchScheduleChanged();
  assert.equal(status().stealEnabled, false);
  assert.equal(status('ranch').stealEnabled, true);
  await step(ranchKey, 453000, ['ranch-steal']);
  automation.friend_steal = true;
  capped = true;
  ctx.nextHelpRunAt = now;
  ranchHelp = false;
  // 只限制普通帮助。保留原有帮助间隔，不启用新的调度器。
  assert.equal(status().helpExpCapped, true);
  assert.equal(status().helpRemainSec, 0);
  await ctx.runUnifiedTick(scheduler.offer);
  assert.deepEqual(calls.splice(0), ['help']);
  assert.equal(status().helpRemainSec, 450);
  await ctx.runUnifiedTick(scheduler.offer);
  assert.deepEqual(calls, []);
  automation.friend_help = false;
  ctx.nextHelpRunAt = now;
  ctx.scheduleUnifiedNextTick();
  assert.ok(timers.get(farmKey).at > now + 100);
  ranchHelp = true;
  let previousProtection = now + 3600000;
  ctx.getIdleProtectionUntil = () => previousProtection;
  ctx.setIdleProtectionUntil = value => { previousProtection = value; };
  ctx.onRanchScheduleChanged();
  assert.equal(previousProtection, 0);
  assert.equal(timers.get(farmKey).at, now + 100);
  assert.equal(status().helpExpCapped, true);
  assert.equal(status('ranch').helpExpCapped, false);
  assert.equal(status('ranch').helpRemainSec, 0);
  assert.equal(status().helpRemainSec, (start + 7200000 - now) / 1000);
  await ctx.runUnifiedTick(scheduler.offer);
  assert.deepEqual(calls, [], 'no farm help RPC while farm experience is capped');
  await step(ranchKey, 453001, ['ranch-help']);
  assert.ok(status('ranch').helpRemainSec > 0);
  ctx.scheduleUnifiedNextTick();
  assert.ok(timers.get(farmKey).at <= ctx.nextHelpRunAt);
  automation.friend_help = true;
  now = start + 7200000;
  ctx.nextStealRunAt = now + 400000;
  ctx.nextFarmRunAt = now + 32000;
  assert.equal(status().helpExpCapped, false);
  await ctx.runUnifiedTick(scheduler.offer);
  assert.deepEqual(calls.splice(0), ['help']);
  await step(ranchKey, 7200001, ['ranch-help']);

  const tiedAt = now + 2000;
  ctx.nextStealRunAt = cropMaturity = friendMaturity = tiedAt;
  ctx.onRanchScheduleChanged();
  ctx.scheduleUnifiedNextTick();
  const beforeTie = runtimeLogs.length;
  await fire(ranchKey, tiedAt); // Both are due, even if the ranch callback wins the event loop.
  assert.deepEqual(calls, []);
  assert.ok(runtimeLogs.slice(beforeTie).some(row => row.meta.result === 'farm_priority'));
  await fire(farmKey, tiedAt);
  assert.deepEqual(calls.splice(0), ['steal']);
  await fire(ranchKey, tiedAt + 1);
  assert.deepEqual(calls.splice(0), ['ranch-steal']);
  assert.equal(status('ranch').stealScheduled, false);
  assert.equal(status().stealScheduled, true);

  // An already-running ranch turn cannot own the farm timer or prevent its dispatch.
  let releaseRanch;
  holdRanch = new Promise(resolve => { releaseRanch = resolve; });
  friendMaturity = now + 1000;
  ctx.nextStealRunAt = now + 1500;
  ctx.onRanchScheduleChanged();
  ctx.scheduleUnifiedNextTick();
  const farmAt = ctx.nextStealRunAt;
  const pendingRanch = fire(ranchKey, friendMaturity);
  await fire(farmKey, farmAt);
  assert.deepEqual(calls.splice(0), ['ranch-steal', 'steal']);
  releaseRanch();
  await pendingRanch;

  // Farm I/O may still be in progress. Ranch keeps its maturity and resumes on release.
  let releaseFarm;
  holdFarm = new Promise(resolve => { releaseFarm = resolve; });
  ctx.nextStealRunAt = cropMaturity = now + 1000;
  friendMaturity = now + 1500;
  ctx.scheduleUnifiedNextTick();
  ctx.onRanchScheduleChanged();
  const held = fire(farmKey, ctx.nextStealRunAt);
  await fire(ranchKey, friendMaturity);
  assert.deepEqual(calls.splice(0), ['steal']);
  assert.equal(status('ranch').stealPending, true);
  releaseFarm();
  await held;
  await fire(ranchKey, now + 1);
  assert.deepEqual(calls.splice(0), ['ranch-steal']);

  // Ordinary discovery does not own the scene between requests.
  holdFarm = new Promise(resolve => { releaseFarm = resolve; });
  ctx.nextStealRunAt = now + 1000;
  friendMaturity = now + 1500;
  ctx.scheduleUnifiedNextTick();
  ctx.onRanchScheduleChanged();
  const discovery = fire(farmKey, ctx.nextStealRunAt);
  await fire(ranchKey, friendMaturity);
  assert.deepEqual(calls.splice(0), ['steal', 'ranch-steal']);
  assert.equal(status('ranch').stealPending, false);
  releaseFarm();
  await discovery;

  // A deferred farm help opportunity does not duplicate the shared ranch cleaning turn.
  ctx.nextHelpRunAt = now + 1000;
  deferHelp = true;
  ctx.scheduleUnifiedNextTick();
  await fire(farmKey, ctx.nextHelpRunAt);
  await fire(ranchKey, now + 1);
  assert.deepEqual(calls.splice(0), ['help', 'ranch-help']);
  deferHelp = false;
  assert.equal(status('ranch').helpRemainSec, status().helpRemainSec);
  assert.ok(ctx.helpRetryAt < ctx.nextHelpRunAt);
  await fire(farmKey, ctx.helpRetryAt);
  assert.deepEqual(calls.splice(0), ['help']);
  assert.equal(timers.has(ranchKey), false);
  ctx.nextFarmRunAt = 0;
  ctx.nextHelpRunAt = 0;
  const restored = ctx.sharedCheckTimes(now, scheduler);
  assert.deepEqual([restored.farmAt, restored.helpAt], [now, now], 'missing warm clocks recover on the next turn');

  await t.test('one-second patrols keep ranch production, cleaning and a friend maturity on separate turns', async () => {
    Object.assign(ctx.CONFIG, { farmCheckIntervalMin: 1000, farmCheckIntervalMax: 1000,
      helpCheckIntervalMin: 1000, helpCheckIntervalMax: 1000 });
    ctx.nextFarmRunAt = ctx.nextHelpRunAt = ctx.nextStealRunAt = now + 1000;
    ctx.armStealWake = (_time, checked) => { if (checked) ctx.nextStealRunAt = now + 1000; };
    friendMaturity = now + 4000;
    const until = now + 8500;
    ctx.onRanchScheduleChanged();
    ctx.scheduleUnifiedNextTick();
    for (let n = 0; n < 60; n++) {
      const [key, task] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (task.at > until) break;
      await fire(key, task.at);
    }
    assert.equal(calls.filter(x => x === 'ranch-steal').length, 1);
    for (const lane of ['farm', 'help', 'steal', 'ranch-farm', 'ranch-help'])
      assert.equal(calls.filter(x => x === lane).length, 8, lane);
  });
});

test('queued push fast-lane rechecks protection before harvest, with normal behavior restored afterward', async () => {
  let paused = 0; let calls = 0; let release;
  const oldRun = new Promise(resolve => { release = resolve; });
  const ctx = {
    process: { env: { FARM_ACCOUNT_ID: 'synthetic-idle-account' } }, Date,
    getPauseRemainMs: () => paused, toNum: Number, isPriorityGid: () => true,
    getWs: () => oldRun, isConnected: () => true, getUserState: () => ({ gid: 19 }),
    isAutomationOn: () => true, getFriendBlacklist: () => [], rememberHarvest() {},
    friendActivity: { isFriendOnlineRecently: () => true }, fastLaneRipeLandIds: () => [1],
    fastLaneRecent: new Map(), fastLaneInFlight: new Map([[42, oldRun]]),
    stealHarvest: async () => { calls++; return {}; }, sumHarvestItemCount: () => ({ total: 1 }),
    recordOperation() {}, log() {}, recordEvent() {}, fastLaneDailyText: () => '', sellAllFruits: async () => {},
  };
  Object.assign(ctx, require('../src/services/harvest-capacity'), { harvestHold: null, capacityStop: Symbol('capacity') });
  vm.createContext(ctx);
  for (const name of ['harvestOwner', 'capacityRetryAt', 'collectFromFriend', 'fastLaneSteal'])
    vm.runInContext(actualFunction('services/friend-visit.js', name), ctx);
  await ctx.fastLaneSteal(42, []); const queued = ctx.fastLaneInFlight.get(42);
  paused = 60_000; release(); await queued; assert.equal(calls, 0);
  ctx.fastLaneRecent.clear(); ctx.fastLaneInFlight.clear(); paused = 0;
  await ctx.fastLaneSteal(42, []); await ctx.fastLaneInFlight.get(42); assert.equal(calls, 1);
});

test('already armed pre-entry timer does not enter a friend farm after protection begins', async () => {
  let callback; let calls = 0;
  const now = Date.now();
  const ctx = { Date, Number, sentinelArmedFor: { gid: 42 }, sentinelPreEnterTimer: null, sentinelPendingPreEnter: null, sentinelEntrySeq: 0,
    clearSentinelPreEnter() {}, SENTINEL_PRE_ENTER_AHEAD_MS: 500,
    setTimeout: fn => { callback = fn; return { unref() {} }; }, pauseRemainMsNow: () => 60_000,
    require: () => { calls++; throw new Error('must not dispatch'); } };
  vm.createContext(ctx); vm.runInContext(['armSentinelPreEnter', 'scheduleSentinelTimer', 'onSentinelPreEnterTimer'].map(name => actualFunction('core/worker.js', name)).join('\n'), ctx);
  ctx.armSentinelPreEnter({ gid: 42, dueAt: now + 1000 }); await callback(); assert.equal(calls, 0);
});

for (const pausedAtStartup of [false, true]) test(`daily routines catch up after ${pausedAtStartup ? 'paused startup' : 'midnight during pause'}`, async () => {
  let paused = pausedAtStartup; let day = 'synthetic-day-one'; let tick;
  const runs = [];
  const ctx = {
    loginReady: true, friendSyncPaused: false, lastDailyRunDate: '', lastDailyAttemptAt: 0, DAILY_ROUTINE_RETRY_MS: 900_000, stopDailyRoutineTimer() {},
    require: name => { assert.equal(name, '../services/manual-commerce'); return { runDogAutoFeeding: async () => {} }; },
    getLocalDateKey: () => day, pauseRemainMsNow: () => paused ? 60_000 : 0,
    runDailyRoutines: async () => { if (!paused) runs.push(day); },
    runBadOnceOnStartup: async () => {},
    workerScheduler: { setIntervalTask: (_key, _ms, fn) => { tick = fn; } },
  };
  vm.createContext(ctx); vm.runInContext(['startDailyRoutineTimer', 'onTimer_daily_routine_interval'].map(name => actualFunction('core/worker.js', name)).join('\n'), ctx);
  ctx.startDailyRoutineTimer(); await Promise.resolve();
  if (!pausedAtStartup) { paused = true; day = 'synthetic-day-two'; }
  tick(); await Promise.resolve();
  assert.equal(runs.length, pausedAtStartup ? 0 : 1);
  paused = false; tick(); await Promise.resolve();
  assert.equal(runs.length, pausedAtStartup ? 1 : 2);
  assert.equal(runs.at(-1), day);
  tick(); await Promise.resolve();
  assert.equal(runs.length, pausedAtStartup ? 1 : 2, 'same-day completion is not replayed');
});

test('ranch retries retain an interrupted help turn across a warm reload and discard old-session completions', async () => {
  let now = 1000; let pause = 0; let armed = 0; let execute;
  const calls = [];
  const opts = {
    now: () => now, ready: () => true, pauseMs: () => pause, farmStrikeDue: () => false,
    read: () => ({ help: true }), retryMs: () => 4000,
    arm: delay => { armed = now + delay; }, cancel: () => { armed = 0; },
    run: async lane => { calls.push(lane); return execute(); }, onError: assert.fail,
  };
  const { createRanchScheduler } = require('../src/services/ranch-scheduler');
  const clock = createRanchScheduler(opts);
  clock.start();
  clock.offer('help');
  execute = () => ({ ok: false, code: 'RANCH_FARM_BUSY' });
  now = armed;
  await clock.tick();
  assert.equal(armed, now + 4000);
  const saved = clock.snapshot();
  clock.stop();
  assert.equal(armed, 0);
  pause = 9000;
  const resumed = createRanchScheduler(opts);
  resumed.restore(saved);
  resumed.start();
  assert.equal(armed, now + 9000);
  now = armed;
  pause = 0;
  let finishOld;
  execute = () => new Promise(resolve => { finishOld = resolve; });
  const old = resumed.tick();
  resumed.stop();
  resumed.start();
  resumed.offer('help');
  let finishNew;
  execute = () => new Promise(resolve => { finishNew = resolve; });
  now = armed;
  const current = resumed.tick();
  finishOld({ ok: false, code: 'RANCH_BUDGET_BUSY' });
  await old;
  assert.equal(resumed.isRunning(), true);
  assert.equal(resumed.snapshot().retryAt.help, 0);
  finishNew({ ok: true, data: { skipped: true } });
  await current;
  assert.equal(resumed.isRunning(), false);
  assert.deepEqual(calls, ['help', 'help', 'help']);
});

test('friend ranch clock logs one transition to ready even as the due timestamp advances', () => {
  const { createRanchScheduler } = require('../src/services/ranch-scheduler');
  let now = 1000;
  let knownAt = 5000;
  const reports = [];
  const clock = createRanchScheduler({ now: () => now, ready: () => true, pauseMs: () => 0,
    read: () => ({ steal: true, knownStealAt: knownAt, stealAt: knownAt }), arm() {}, cancel() {},
    onStatus: (reason, lane, at) => reports.push({ reason, lane, at }) });
  clock.start();
  now = knownAt;
  clock.refresh();
  knownAt = now += 3000;
  clock.refresh();
  knownAt = now += 4000;
  clock.refresh();
  assert.deepEqual(reports.map(row => row.at), [5000, 5000]);
  knownAt += 20_000;
  clock.refresh();
  assert.equal(reports.at(-1).at, knownAt);
});

test('每日静默中独立唤醒自己的游历，手动暂停、成熟保护和断线优先，原静默期限保留', async () => {
  const { getDailyQuietRemainMs } = require('../src/utils/pause-until');
  const hours = { enabled: true, start: '23:00', end: '08:30', pauseUntil: '2026-12-20T07:01' };
  let now = Date.parse('2026-12-20T07:00:00+08:00');
  const end = now + 90 * 60000;
  let scheduled;
  let next = now + 2000;
  let harvest = true;
  let currentSocket = { readyState: 1 };
  let trips = 0;
  let quietUntil;
  const actions = {
    nextQuietAt: () => next,
    async tickQuiet(current) {
      if (!current()) { next = now + 5000; return; }
      trips++;
      next = Infinity;
      currentSocket = { readyState: 1 };
      assert.equal(current(), false, '同一个账号换连接后停止');
    },
  };
  const ctx = {
    unifiedSchedulerRunning: true, isRunning: true, loginReady: true, friendSyncPaused: false, unifiedTickActive: false,
    farmTaskRunning: false, stealTaskRunning: false, ownHarvestStrikeRunning: false, lastPauseAnnounceAt: now,
    getWs: () => currentSocket, Date: { now: () => now }, getFriendQuietHours: () => hours,
    getAutomation: () => ({ farm: true, harvest: true }), ownHarvestIsImminent: () => harvest,
    OWN_HARVEST_RESERVE_MS: 10000, armOwnHarvestGuard() {}, isFarmSummaryReadActive: () => false,
    nextActivityRewardsAt: () => now - 1000, getIdleProtectionUntil: () => 0,
    pauseRemainMsNow: () => getDailyQuietRemainMs(hours, now),
    onTimer_shop_travel: () => assert.fail('常规商店和活动仍应静默'),
    farmCheckTimes: () => ({ dogAt: Infinity }), nextHelpDispatchAt: () => Infinity,
    setIdleProtectionUntil() {}, markIdleQuietUntil: value => { quietUntil = value; }, pauseAceReports() {},
    ranchScheduler: { offer() {}, farmTurnEnded() {} },
    workerScheduler: { clear() {}, setTimeoutTask: (_key, delay, fn) => { scheduled = { delay, fn }; } },
    require(name) {
      if (name === '../services/pet-travel-timing') return require('../src/services/pet-travel-timing');
      assert.equal(name, '../services/shop-travel-actions');
      return actions;
    },
  };
  vm.createContext(ctx);
  const names = ['quietTravelDue', 'runQuietTravel', 'runUnifiedTick', 'scheduleUnifiedNextTick', 'onTimer_unified_next_tick'];
  vm.runInContext(names.map(name => actualFunction('core/worker.js', name)).join('\n'), ctx);
  ctx.scheduleUnifiedNextTick();
  assert.equal(scheduled.delay, 60000);
  now += scheduled.delay;
  await scheduled.fn();
  assert.equal(trips, 0);
  assert.equal(scheduled.delay, 5000);
  harvest = false;
  now += scheduled.delay;
  await scheduled.fn();
  assert.equal(trips, 1);
  assert.equal(quietUntil, end);
  assert.equal(now + scheduled.delay, end);
});
