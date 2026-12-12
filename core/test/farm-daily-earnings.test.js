'use strict';
const { test } = require('node:test');
const { strict: assert } = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const process = require('node:process');

function setup(t) {
  const previous = process.env.FARM_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-day-'));
  process.env.FARM_DATA_DIR = dir;
  delete require.cache[require.resolve('../src/services/stats')];
  const stats = require('../src/services/stats');
  const at = Date.parse('2026-12-11T15:59:59Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at });
  t.after(() => {
    if (previous == null) delete process.env.FARM_DATA_DIR;
    else process.env.FARM_DATA_DIR = previous;
    fs.rmSync(dir, { force: true, recursive: true });
  });
  return stats;
}

test('farm income observes actual credits, keeps net session changes separate and deduplicates successive snapshots', t => {
  const stats = setup(t);
  const snap = { gold: 110, exp: 105, coupon: 1, goldBean: 9, gid: 4 };
  stats.initStatsWithPersistence('a', 100, 100, 0, 4, 7);
  stats.recordGoldExp(110, 105);
  stats.getStats({}, snap, true);
  stats.getStats({}, {}, true);
  stats.getStats({}, { gold: 0, exp: 0 }, false);
  stats.getStats({}, { ...snap, gold: 95, exp: 110 }, true);
  const snapshot = stats.getStats({}, { ...snap, gold: 97, exp: 110 }, true);
  assert.deepEqual(snapshot.farmDailyEarnings, { day: '2026-12-11', amounts: { exp: 10, gold: 12, coupon: 1, goldBean: 2 }, yesterday: null });
  assert.equal(snapshot.sessionGoldGained, -3);
  assert.equal(snapshot.sessionExpGained, 10);
  stats.initStatsWithPersistence('a', 130, 156, 4, 4, 10);
  const restart = stats.getStats({}, { gid: 4, exp: 157, gold: 130, coupon: 4, goldBean: 10 }, true);
  assert.equal(restart.farmDailyEarnings.amounts.exp, 11);
  assert.equal(restart.farmDailyEarnings.amounts.gold, 12);
  assert.equal(restart.sessionExpGained, 1);
  stats.initStatsWithPersistence('a', 12, 1, 0, 5, 0);
  assert.equal(stats.getStats({}, { gid: 5, exp: 2 }, true).farmDailyEarnings.amounts.exp, 1);
  stats.initStatsWithPersistence('b', 23, 9, 0, 5, 0);
  assert.equal(stats.getStats({}, { gid: 5, exp: 9 }, true).farmDailyEarnings.amounts.exp, 0);
});

test('Beijing day survives a write delayed past midnight, rollover, restarts and gaps without inventing a missing day', t => {
  const stats = setup(t);
  stats.initStatsWithPersistence('a', 90, 100, 0, 5);
  stats.recordOperation('harvest', 3);
  stats.recordGoldExp(95, 140);
  t.mock.timers.tick(2000);
  assert.equal(stats.getTodayKey(), '2026-12-12');
  assert.equal(stats.loadPersistedStats('a').date, '2026-12-11');
  stats.recordGoldExp(95, 144);
  const after = stats.getStats({}, { gid: 5, exp: 144 }, true);
  assert.equal(after.operations.harvest, 0);
  assert.equal(after.farmDailyEarnings.amounts.exp, 4);
  assert.equal(after.farmDailyEarnings.yesterday.amounts.exp, 40);
  assert.equal(after.farmDailyEarnings.yesterday.day, '2026-12-11');
  stats.initStatsWithPersistence('a', 95, 144, 0, 5);
  assert.deepEqual(stats.getStats({}, {}, true).farmDailyEarnings, after.farmDailyEarnings);
  t.mock.timers.tick(2 * 86400000);
  assert.equal(stats.getStats({}, {}, true).farmDailyEarnings.yesterday, null);
});
