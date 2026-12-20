'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(session) {
  const state = { organic: false, normal: false, minutes: 30, paused: false, count: 2 };
  const flags = key => key === 'fertilizer_buy_organic' ? state.organic : state.normal;
  const writes = [];
  const timers = new Set();
  let delay;
  const install = (fn, ms) => {
    const task = { fn, ms };
    timers.add(task);
    return task;
  };
  const scheduler = {
    has: () => timers.size > 0,
    bindIntervalTask() {},
    clear: () => timers.clear(),
    setIntervalTask: (key, ms, fn) => install(fn, ms),
  };
  const modules = {
    './scheduler': { createScheduler: () => scheduler },
    './business-state': { wrapBusinessFunction: (key, fn) => fn },
    '../utils/utils': { log() {}, logWarn() {} },
    '../models/store': {
      isAutomationOn: flags, getPauseRemainMs: () => state.paused ? 10000 : 0,
      getFertilizerBuyCheckIntervalMinutes: () => state.minutes,
      getFertilizerBuyOrganicCount: () => state.count, getFertilizerBuyOrganicThresholdHours: () => 10,
      getFertilizerBuyNormalCount: () => 3, getFertilizerBuyNormalThresholdHours: () => 12,
    },
    './mall': {
      checkAndBuyFertilizerBoth: async options => {
        writes.push({ ...options });
        if (delay) await delay;
      },
    },
  };
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/services/farm-scheduler'), 'utf8'), {
    module: mod, process: { env: { FARM_SESSION_BUSINESS: session ? '1' : '0' } },
    setInterval: install, clearInterval: task => timers.delete(task),
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
  });
  return {
    state, timers, writes, task: () => [...timers][0],
    refresh: () => mod.exports.startFertilizerBuyCheckTimer(),
    stop: () => mod.exports.stopFertilizerBuyCheckTimer(),
    hold: promise => { delay = promise; },
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
for (const session of [false, true]) {
  test(`fertilizer configuration takes effect online without repeating purchases (session=${session})`, async () => {
    const f = fixture(session);
    f.refresh();
    assert.equal(f.timers.size, 0);
    f.state.organic = true;
    f.refresh();
    await settle();
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].automatic, true);
    assert.equal(f.writes[0].buyOrganic, true);
    assert.equal(f.writes[0].buyNormal, false);
    const first = f.task();
    assert.equal(first.ms, 1800000);
    f.refresh();
    f.refresh();
    assert.equal(f.task(), first, 'unrelated saves preserve the existing deadline');
    assert.equal(f.writes.length, 1);
    f.state.count = 9;
    f.state.minutes = 5;
    f.refresh();
    assert.equal(f.timers.size, 1);
    assert.notEqual(f.task(), first);
    assert.equal(f.task().ms, 300000);
    assert.equal(f.writes.length, 1);
    f.task().fn();
    await settle();
    assert.equal(f.writes[1].organicCount, 9);
    f.state.normal = true;
    f.refresh();
    await settle();
    assert.deepEqual([f.writes[2].buyOrganic, f.writes[2].buyNormal], [false, true]);
    f.state.normal = false;
    f.state.organic = false;
    f.refresh();
    assert.equal(f.timers.size, 0);
    assert.equal(f.writes.length, 3);
    f.stop();
  });

  test(`fertilizer reload, quiet hours and in-flight checks cannot duplicate a purchase (session=${session})`, async () => {
    const f = fixture(session);
    f.state.normal = true;
    f.refresh();
    await settle();
    assert.equal(f.writes.length, 0, 'startup is not a setting change');
    f.state.paused = true;
    f.state.organic = true;
    f.refresh();
    f.task().fn();
    await settle();
    assert.equal(f.writes.length, 0);
    f.state.paused = false;
    let release;
    f.hold(new Promise(resolve => { release = resolve; }));
    f.task().fn();
    f.task().fn();
    await settle();
    assert.equal(f.writes.length, 1);
    release();
    await settle();
    f.task().fn();
    await settle();
    assert.equal(f.writes.length, 2);
    f.stop();
    assert.equal(f.timers.size, 0);
    f.refresh();
    await settle();
    assert.equal(f.writes.length, 2, 'reconnecting must not repeat the first check');
    f.stop();
  });
}
