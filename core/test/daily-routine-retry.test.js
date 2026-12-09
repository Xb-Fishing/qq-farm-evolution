const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourceRoot = path.resolve(__dirname, '../src');

function actualFunction(relative, name) {
  const source = fs.readFileSync(path.join(sourceRoot, relative), 'utf8');
  const start = new RegExp(`(?:async )?function ${name}\\(`).exec(source);
  assert.ok(start, `existing production function ${name}`);
  const end = source.indexOf('\n}', start.index);
  assert.ok(end > start.index);
  return source.slice(start.index, end + 2);
}

test('a failed daily gift is retried during the day instead of waiting for the next date', async () => {
  let now = Date.parse('2026-12-09T08:00:00Z');
  let day = 'synthetic-day-one';
  let pending = true;
  let runs = 0; let inboxChecks = 0;
  let tick;
  class ClockDate extends Date { static now() { return now; } }
  const ctx = {
    Date: ClockDate, process: { env: { FARM_ACCOUNT_ID: 'synthetic-daily-retry' } },
    loginReady: true, friendSyncPaused: false, lastDailyRunDate: '', lastDailyAttemptAt: 0,
    DAILY_ROUTINE_RETRY_MS: 15 * 60 * 1000,
    hasPendingDailyRoutine: () => pending,
    getLocalDateKey: () => day, pauseRemainMsNow: () => 0,
    runDailyRoutines: async () => { runs += 1; },
    checkAndClaimEmails: async () => { inboxChecks++; },
    runBadOnceOnStartup: async () => {},
    stopDailyRoutineTimer() {},
    require: () => ({ runDogAutoFeeding: async () => {} }),
    workerScheduler: { setIntervalTask: (_key, _ms, fn) => { tick = fn; } },
  };
  vm.createContext(ctx);
  vm.runInContext(['startDailyRoutineTimer', 'onTimer_daily_routine_interval']
    .map(name => actualFunction('core/worker.js', name)).join('\n'), ctx);

  ctx.startDailyRoutineTimer();
  await Promise.resolve();
  assert.equal(runs, 1, 'startup run happens once');

  now += 5 * 60 * 1000;
  tick();
  await Promise.resolve();
  assert.equal(runs, 1, 'retry waits for the 15 minute interval');

  now += 16 * 60 * 1000;
  tick();
  await Promise.resolve();
  assert.equal(runs, 2, 'an unfinished daily gift is retried the same day');
  assert.equal(ctx.lastDailyAttemptAt, now);

  pending = false;
  now += 16 * 60 * 1000;
  tick();
  await Promise.resolve();
  assert.equal(runs, 2, 'a fully completed day is not replayed');
  assert.equal(inboxChecks, 1, 'later arrivals still trigger a mailbox check');

  day = 'synthetic-day-two';
  now += 60 * 1000;
  tick();
  await Promise.resolve();
  assert.equal(runs, 3, 'the next date still runs immediately');
});
