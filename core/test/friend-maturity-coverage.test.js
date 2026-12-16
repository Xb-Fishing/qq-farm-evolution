'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFriendSummarySchedule, STEAL_OVERDUE_GRACE_MS } = require('../src/services/friend-summary-schedule');

const start = Date.UTC(2026, 11, 1);
const context = { myGid: 1, blacklist: new Set(), watchlistSet: new Set(), snapshots: [], rediscoveryMinutes: 6 };
const targets = (schedule, now, overrides) => schedule.collectTargets({ ...context, now, ...overrides }).map(row => row.gid);
const update = (schedule, now, rows, options) => schedule.update(rows, { ...context, now, ...options });

test('first visit without a summary survives partial and sparse pages, then dispatches once at the observed time', () => {
  const s = createFriendSummarySchedule();
  const due = start + 27000;
  s.visit(2, { ripeAtMs: due }, start, 0);
  assert.equal(s.nearest(start), due);
  update(s, start + 1000, [{ gid: 3, plant: { ripe_time_sec: 400 } }], { partial: true });
  update(s, start + 2000, [{ gid: 2 }, { gid: 3 }]);
  assert.equal(s.nearest(start + 2000), due);
  const restored = createFriendSummarySchedule();
  restored.restore(s.capture(), (map, rows) => { for (const [k, v] of rows) map.set(k, v); });
  update(restored, due - 1, [{ gid: 2, plant: { ripeTimeSec: 0 } }], { partial: true });
  assert.deepEqual(targets(restored, due - 1), []);
  assert.deepEqual(targets(restored, due), [2]);
  assert.deepEqual(targets(restored, due, { snapshots: [{ gid: 2, dueAt: due, source: 'lands' }] }), [2]);
  restored.visit(2, { stealSettled: true }, due, 300000);
  assert.deepEqual(targets(restored, due + 1), []);
  assert.equal(restored.nearest(due), start + 401000);
});

test('a repeated count and retries cannot move the grace window, even with another distant friend', () => {
  const s = createFriendSummarySchedule();
  const friend = { gid: 2, plant: { steal_plant_num: 2, ripe_fruit_id: 30 } };
  const later = { gid: 3, plant: { ripe_time_sec: 3600 } };
  update(s, start, [friend, later]);
  const edge = start + STEAL_OVERDUE_GRACE_MS;
  s.visit(2, { retryNeeded: true }, edge - 1, 0);
  update(s, edge, [friend, { gid: 3 }]);
  assert.deepEqual(targets(s, edge), [2]);
  update(s, edge + 1, [friend, { gid: 3 }]);
  assert.equal(s.nearest(edge + 1), start + 3600000);
  assert.equal(s.available(2), 0);
  assert.equal(s.partial(), true);
  update(s, edge + 1000, [friend], { partial: true });
  assert.deepEqual(targets(s, edge + 1000), []);
  assert.equal(s.nearest(edge + 1000, new Set([2])), 0);
});

for (const [label, plant] of [
  ['different fruit', { stealPlantNum: 1, ripeFruitId: 31 }],
  ['higher count', { steal_plant_num: 2, ripe_fruit_id: 30 }],
]) test(label + ' is fresh evidence for that friend alone', () => {
  const s = createFriendSummarySchedule();
  const old = { steal_plant_num: 1, ripe_fruit_id: 30 };
  const next = start + STEAL_OVERDUE_GRACE_MS + 1000;
  update(s, start, [{ gid: 2, plant: old }, { gid: 3, plant: old }]);
  assert.equal(s.nearest(next), 0);
  update(s, next, [{ gid: 2, plant }, { gid: 3, plant: old }]);
  assert.deepEqual(targets(s, next), [2]);
  assert.equal(s.nearest(next), next);
  assert.equal(s.available(3), 0);
  update(s, next + 1, [{ gid: 2, plant }], { blacklist: new Set([2]) });
  assert.deepEqual(s.entries(), []);
  assert.equal(s.nearest(next + 1), 0);
});

test('missing or invalid land times create no targets, an authoritative removal and reset retire visits', () => {
  const s = createFriendSummarySchedule();
  for (const invalid of [NaN, Infinity, undefined, -1, start, start + 0.5, [start + 1], '1e18', '9007199254740992'])
    s.visit(2, { ripeAtMs: invalid }, start, 0);
  assert.equal(s.nearest(start), 0);
  s.visit(2, { ripeAtMs: String(start + 1) }, start, 0);
  assert.equal(s.nearest(start), start + 1);
  for (const id of [1, 2, 3]) s.visit(id, { ripeAtMs: start + 1 }, start, 0);
  update(s, start, [], { partial: true, completeGids: [1, 3] });
  assert.deepEqual(targets(s, start + 1), [3]);
  s.reset();
  assert.deepEqual(targets(s, start + 1), []);
});

test('missing plants pause an immediate count but cannot turn an expired one into a new crop', () => {
  const s = createFriendSummarySchedule();
  const same = { gid: 2, plant: { steal_plant_num: 2, ripe_fruit_id: 30 } };
  update(s, start, [same]);
  update(s, start + 5, [{ gid: 2 }]);
  assert.deepEqual(targets(s, start + 6), []);
  assert.equal(s.available(2), 0);
  update(s, start + 10, [same]);
  assert.equal(s.nearest(start + 10), start);
  const expired = start + STEAL_OVERDUE_GRACE_MS + 1000;
  update(s, expired, [same]);
  update(s, expired + 1, [{ gid: 2 }]);
  update(s, expired + 2, [same]);
  assert.deepEqual(targets(s, expired + 2), []);
  update(s, expired + 3, [{ gid: 2, plant: { steal_plant_num: 0 } }]);
  update(s, expired + 4, [same]);
  assert.deepEqual(targets(s, expired + 4), [2]);
});
