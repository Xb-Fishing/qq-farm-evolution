'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-ripen-clock-'));
process.env.FARM_DATA_DIR = data;
process.env.FARM_PRIVATE_CONFIG_FILE = path.join(data, 'private.json');
test.after(() => fs.rmSync(data, { recursive: true, force: true }));
const state = require('../src/services/scheduled-ripen-state');
const store = require('../src/models/store');
const { createRipenClock } = require('../src/services/scheduled-ripen-clock');

function fixture(name, customRun) {
  const id = store.addOrUpdateAccount({ name, username: 'fixture-owner', platform: 'qq', gid: '207', qq: name }).accounts.at(-1).id;
  let now = Date.parse('2026-12-04T15:57:00Z');
  const socket = {}; const session = { socket, gid: '207' };
  let paused = false, online = true, pending;
  const writes = [], reports = [];
  const scheduler = {
    clear() { pending = null; },
    setTimeoutTask(_name, delay, fn) { pending = { at: now + delay, fn }; },
    bindTimeoutTask() {},
    bindCheckpointScope(scope) { assert.equal(scope.shouldCapture(), false); },
  };
  const clock = createRipenClock({ scheduler, state, accountId: () => id, now: () => now,
    connection: () => online ? session : null, paused: () => paused, report: r => reports.push(r),
    run: customRun || (async ({ isCurrent, beforeWrite }) => {
      assert.equal(isCurrent(), true); beforeWrite(); writes.push('fertilize'); beforeWrite(); writes.push('harvest');
      return { fertilized: 1, fertilizerApplications: 1, harvested: 1, stillGrowing: 0, linkedWaiting: 0, stopped: null };
    }),
  });
  return { clock, reports, writes, get pending() { return pending; }, id,
    get now() { return now; }, set now(n) { now = n; }, set paused(b) { paused = b; }, set online(b) { online = b; },
    save(enabled, time) { return state.saveSettings(id, { enabled, time }, now); } };
}

test('a saved daily time arms the right Beijing minute; an eligible late callback executes once and survives restart', async () => {
  const f = fixture('first');
  f.clock.refresh(); assert.equal(f.pending, null);
  f.save(true, '23:58'); f.clock.refresh();
  const scheduled = f.pending; assert.equal(scheduled.at, Date.parse('2026-12-04T15:58:00Z'));
  f.now = scheduled.at + 1000; f.clock.refresh(true);
  assert.equal(f.pending, scheduled);
  await scheduled.fn();
  assert.deepEqual(f.writes, ['fertilize','harvest']); assert.equal(f.reports[0].status, 'success');
  const next = scheduled.at + 86400000; assert.equal(f.pending.at,next);
  f.clock.stop(); f.clock.refresh(); assert.equal(f.pending.at,next);
  f.save(false, '23:58'); await f.pending.fn();
  assert.deepEqual(f.writes,['fertilize','harvest']); assert.equal(f.pending,null);
});

test('a disconnected worker omits missed slots; a scheduled quiet-period tick records a skip with zero writes', async () => {
  const f = fixture('second'); f.save(true,'23:58'); f.clock.refresh(); const first = f.pending.at;
  f.online=false; f.clock.stop(); f.now=first+10000;
  f.online=true; f.clock.refresh(); assert.equal(f.pending.at,first+86400000);
  f.paused=true; f.now=f.pending.at; await f.pending.fn();
  assert.equal(f.reports[0].status,'skipped'); assert.deepEqual(f.writes,[]);
});

test('revoking the setting while an attempt is active stops the next write and never replays the claimed day', async () => {
  let f;
  const writes=[];
  f=fixture('third',async ({beforeWrite,isCurrent})=>{
    beforeWrite();writes.push('fertilize');
    f.save(false,'23:58'); assert.equal(isCurrent(),false);
    beforeWrite();writes.push('harvest');
  });
  f.save(true,'23:58'); f.clock.refresh(); f.now=f.pending.at; await f.pending.fn();
  assert.deepEqual(writes,['fertilize']); assert.equal(f.reports[0].status,'unknown');
  f.save(true,'23:59');f.clock.refresh();assert.equal(f.pending.at,Date.parse('2026-12-05T15:59:00Z'));
});
