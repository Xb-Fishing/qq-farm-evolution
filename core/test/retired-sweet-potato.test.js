const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = fs.realpathSync(os.tmpdir());
const prefix = path.resolve(root, 'farm-retired-sweet-potato-');
assert.ok(prefix.startsWith(root + path.sep));
const dataDir = fs.mkdtempSync(prefix);
process.env.FARM_DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const {
  createSessionScheduler, pauseSessionSchedulers, resumeSessionSchedulers,
  captureSessionSchedulers, restoreSessionSchedulers,
} = require('../src/services/session-scheduler');
const workerSource = fs.readFileSync(path.resolve(__dirname, '../src/core/worker.js'), 'utf8');
const retiredMethods = ['getSweetPotatoReadScope', 'getSweetPotatoActivity', 'runSweetPotatoTrade'];
const retiredInterval = 'sweet_potato_automation';
const noop = () => {};

function workerFunction(declaration) {
  const start = workerSource.indexOf(declaration);
  const end = workerSource.indexOf('\n}', start);
  assert.ok(start >= 0 && end > start, declaration);
  return workerSource.slice(start, end + 2);
}

test('the provider and Worker reject old activity calls while calendar traffic still forwards', async () => {
  const { createDataProvider } = require('../src/runtime/data-provider');
  const calls = [];
  const replies = [];
  const socket = { readyState: 1 };
  const worker = vm.createContext({
    isRunning: true, loginReady: false,
    getWs: () => assert.fail('retired methods must not inspect the connection'),
    FRIEND_PANEL_ENTRY_METHODS: new Set(), BAG_PANEL_ENTRY_METHODS: new Set(),
    sendToMaster: reply => replies.push(reply),
    require: name => {
      assert.equal(name, '../services/solar-calendar');
      return { getSolarCalendar: ({ getConnection }) => {
        assert.equal(getConnection(), socket);
        return { current: true };
      } };
    },
  });
  vm.runInContext(workerFunction('async function handleApiCall(msg)'), worker);
  const provider = createDataProvider({
    getAccounts: () => ({ accounts: [{ id: 'synthetic' }] }),
    async callWorkerApi(account, method, ...args) {
      calls.push([account, method]);
      await worker.handleApiCall({ method, id: replies.length, args });
      return replies.at(-1).result;
    },
  });
  for (const loginReady of [false, true]) {
    worker.loginReady = loginReady;
    for (const method of retiredMethods) {
      assert.equal(provider[method], undefined, method);
      await worker.handleApiCall({ id: method, method, args: [] });
      assert.equal(replies.at(-1).error, 'Unknown method');
    }
  }
  assert.deepEqual(calls, []);
  worker.getWs = () => socket;
  assert.deepEqual(await provider.getSolarCalendar('synthetic'), { current: true });
  assert.deepEqual(calls, [['synthetic', 'getSolarCalendar']]);
});

test('the production proto root keeps shared activity messages and drops trade types', async () => {
  const { loadProto, getRoot, types } = require('../src/utils/proto');
  await loadProto();
  assert.equal(typeof types.ActivityGetGroupReply.decode, 'function');
  assert.equal(typeof types.ActivityOperateRequest.encode, 'function');
  assert.throws(() => getRoot().lookupType('gamepb.activitypb.sweetpotato.TradeRequest'));
  assert.throws(() => getRoot().lookupType('gamepb.activitypb.SweetPotatoState'));
  assert.equal(getRoot().lookupType('gamepb.activitypb.ActivityNode').fieldsById[130], undefined);
});

function bindWorkerTimers(workerScheduler) {
  const worker = vm.createContext({
    workerScheduler, loginReady: false,
    require: name => {
      assert.equal(name, '../services/ranch-service');
      return { bindRanchAutomation: noop };
    },
    __farmSessionBridge: { setLoginCallback: noop },
    initializeScheduledRipen: noop, canRunRanchAutomation: noop, onRanchScheduleChanged: noop,
    onTimer_ranch_next_tick: noop, runSentinelStrike: noop, onSentinelPreEnterTimer: noop,
    bindWorkerNetworkEvents: noop, onLoginReady: noop, setArmStealWakeCallback: noop, onFarmStealEvidence: noop,
    onTimer_daily_routine_interval: noop, onTimer_own_harvest_guard: noop, onTimer_unified_next_tick: noop,
    onTimer_mystery_shop_auto_buy_after_save: noop, onTimer_daily_routine_immediate: noop,
    onTimer_fertilizer_immediate_after_save: noop, onTimer_friend_bad_immediate: noop,
    onTimer_friend_golden_bug_immediate: noop, syncStatus: noop, onTimer_kickout_stop: noop,
    onTimer_bad_startup_once: noop, onTimer_ws_error_cleanup: noop, onMysteryShopTimer: noop,
  });
  vm.runInContext([
    workerSource.slice(workerSource.indexOf('function retireRanchInterval()'), workerSource.indexOf('async function onTimer_shop_travel()')),
    workerFunction('function bindWorkerSessionState()'),
    'bindWorkerSessionState();',
  ].join('\n'), worker);
}

test('strict restore accepts the exact old Worker interval and its first due callback clears only that task', async t => {
  pauseSessionSchedulers();
  const pending = new Map();
  let now = 1_000;
  const schedule = (callback, delay) => {
    const handle = Symbol('scheduled interval');
    pending.set(handle, { callback, at: now + delay });
    return handle;
  };
  const timing = {
    now: () => now, setTimeout: schedule, setInterval: schedule,
    clearTimeout: handle => pending.delete(handle), clearInterval: handle => pending.delete(handle),
  };
  const createWorkerScheduler = () => createSessionScheduler(
    'worker', { namespace: 'worker', createdAt: now, timers: new Map() },
    { warn: (...args) => assert.fail(args[0]) }, timing,
  );
  const old = createWorkerScheduler();
  old.setIntervalTask(retiredInterval, 30_000, () => assert.fail('old automation callback ran'));
  old.setIntervalTask('status_sync', 60_000, noop);
  const saved = captureSessionSchedulers();
  const next = createWorkerScheduler();
  t.after(() => { pauseSessionSchedulers(); next.clearAll(); });
  bindWorkerTimers(next);
  assert.deepEqual(next.getTaskNames(), [], 'binding must not start tasks');
  for (const override of [{ name: `${retiredInterval}_other` }, { kind: 'timeout' }, { running: true }]) {
    const invalid = structuredClone(saved);
    Object.assign(invalid.namespaces[0].timers[0], override);
    assert.throws(() => restoreSessionSchedulers(invalid), /binding unavailable/);
    assert.deepEqual(next.getTaskNames(), []);
  }
  now += 40_000;
  restoreSessionSchedulers(saved);
  const other = next.getSnapshot().tasks.find(task => task.name === 'status_sync');
  assert.deepEqual(other, saved.namespaces[0].timers[1]);
  resumeSessionSchedulers();
  const due = [...pending].filter(([, task]) => task.at <= now);
  assert.equal(due.length, 1);
  const [handle, { callback }] = due[0];
  pending.delete(handle);
  callback();
  await Promise.resolve();
  assert.deepEqual(next.getSnapshot().tasks, [other]);
  assert.deepEqual([...pending.values()].map(task => task.at), [other.nextRunAt]);
});
