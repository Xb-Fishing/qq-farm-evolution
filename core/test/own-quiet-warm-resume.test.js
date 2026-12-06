'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ripenClock = require('../src/services/scheduled-ripen-clock');
const source = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
function actual(name) {
  const begin = new RegExp(`function ${name}\\(`).exec(source).index;
  return source.slice(begin, source.indexOf('\n}', begin) + 2);
}
const refresh = source.match(/refreshRewardsSchedule: (\(\) => \{[\s\S]*?\}),\n\s*send:/)[1];
test('warm activation replaces a restored quiet-until timer with the preserved own maturity deadline', () => {
  const now = Date.now();
  const dueAt = now + 60_000;
  const quietUntil = now + 4 * 3600_000;
  const tasks = new Map([['own_harvest_guard', { dueAt: quietUntil }]]);
  let marked = 0;
  let unifiedCalls = 0;
  let watchClears = 0;
  let ranchStarts = 0;
  const ripenTasks = new Map();
  let ripenScope;
  const socket = { readyState: 1 };
  const ripenAt = dueAt + 180_000;
  const sandbox = vm.createContext({ require: name => {
    if (name === '../services/scheduled-ripen-clock') return ripenClock;
    if (name === '../services/scheduled-ripen-state') return { getPlan: id => {
      assert.equal(id, 'synthetic-warm-account');
      return { revision: 'synthetic-revision', runAt: ripenAt };
    } };
    assert.equal(name, '../services/fertilizer-watch');
    return { retireFertilizerWatchMode: () => { watchClears++; } };
  }, Date, process: { env: { FARM_SESSION_BUSINESS: '1', FARM_ACCOUNT_ID: 'synthetic-warm-account' } },
    isRunning: true, loginReady: true, unifiedSchedulerRunning: true,
    getWs: () => socket, getUserState: () => ({ gid: 10 }),
    createScheduler: name => {
      assert.equal(name, 'scheduled-ripen');
      return { bindCheckpointScope: scope => { ripenScope = scope; },
        has: key => ripenTasks.has(key), clear: key => ripenTasks.delete(key),
        setTimeoutTask: (key, _delay, callback) => ripenTasks.set(key, callback) };
    },
    ownHarvestArmedFor: dueAt, ownHarvestRetryAttempt: 4, ownHarvestDueAt: () => dueAt,
    getAutomation: () => ({ farm: true, harvest: true }), OWN_HARVEST_ACT_DELAY_MS: [30, 80],
    randInt: min => min, markOwnHarvestDueAt: value => { marked = value; }, onTimer_own_harvest_guard() {},
    scheduleUnifiedNextTick: () => { unifiedCalls++; },
    startRanchAutomationTimer: () => { ranchStarts++; },
    workerScheduler: { bindCheckpointScope() {}, has: name => tasks.has(name), clear: name => tasks.delete(name),
      setTimeoutTask: (name, delay) => tasks.set(name, { dueAt: now + delay }) },
  });
  vm.runInContext(['let ripenClock;', actual('initializeScheduledRipen'), actual('refreshScheduledRipen'),
    actual('setOwnHarvestGuardTimer'), actual('armOwnHarvestGuard'), `const refresh = ${refresh};`].join('\n'), sandbox);
  vm.runInContext('refresh()', sandbox);
  assert.equal(marked, dueAt);
  assert.equal(ranchStarts, 1);
  assert.ok(Math.abs(tasks.get('own_harvest_guard').dueAt - (dueAt + 30)) < 100);
  assert.ok(tasks.get('own_harvest_guard').dueAt < quietUntil);
  assert.equal(ripenScope.shouldCapture(), false);
  assert.equal(typeof ripenTasks.get('daily-ripen'), 'function');
  assert.equal(sandbox.ownHarvestRetryAttempt, 0); assert.equal(unifiedCalls, 1);
  sandbox.getAutomation = () => ({ farm: false, harvest: false });
  vm.runInContext('refresh()', sandbox); assert.equal(tasks.has('own_harvest_guard'), false);
  assert.equal(watchClears, 2);
});

test('legacy status ticks run an armed ripening occurrence through business authority only once', async () => {
  const targetAt = Date.parse('2026-12-06T12:00:00+08:00');
  let now = targetAt - 5_000;
  let allowed = false;
  let claims = 0;
  let completed = 0;
  const socket = {};
  const clock = ripenClock.createRipenClock({
    scheduler: null,
    runDue: callback => {
      if (!allowed) throw new Error('Business is quiescing');
      return callback();
    },
    state: {
      getPlan: () => ({ revision: 'synthetic-revision', runAt: now <= targetAt ? targetAt : targetAt + 86_400_000 }),
      claim: (_id, _revision, runAt) => { assert.equal(runAt, targetAt); return { runAt, attempt: ++claims }; },
      isClaimCurrent: () => true,
      finish: () => { completed++; },
    },
    accountId: () => 'synthetic-warm-account', connection: () => ({ socket, gid: 10 }), paused: () => false,
    run: async () => ({ fertilized: 1, harvested: 1, stillGrowing: 0, linkedWaiting: 0 }), report() {}, now: () => now,
  });

  clock.refresh();
  now = targetAt + 5_000;
  clock.refresh(true);
  await new Promise(setImmediate);
  assert.equal(claims, 0);
  allowed = true;
  clock.refresh(true);
  clock.refresh(true);
  await new Promise(setImmediate);
  assert.equal(claims, 1);
  assert.equal(completed, 1);
  clock.stop();
  clock.refresh(true);
  await new Promise(setImmediate);
  assert.equal(claims, 1);
});
