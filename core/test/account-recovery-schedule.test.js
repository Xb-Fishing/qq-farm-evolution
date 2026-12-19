'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-recovery-'));
process.env.FARM_DATA_DIR = directory;
process.env.FARM_PRIVATE_CONFIG_FILE = path.join(directory, 'private.json');
const store = require('../src/models/store');
const adapter = require('../src/services/wx-login-adapter');
const localScheduler = require('../src/services/scheduler');
const { registerAdminSettingsRoutes } = require('../src/controllers/admin-settings-routes');
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

const minute = 60000;
const flush = () => new Promise(setImmediate);
const fixtureValue = n => Buffer.from([n]).toString('hex');

async function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(options.now ?? Date.UTC(2026, 4, 12, 2)) });
  const workers = [];
  const codeCalls = [];
  const starts = [];
  const account = store.addOrUpdateAccount({
    name: 'Synthetic account', username: 'fixture', platform: 'wx', wxid: fixtureValue(1),
    loginBuffer: options.noBuffer ? '' : fixtureValue(2), wxDefaultsApplied: true,
    refreshtoken: options.keepalive ? fixtureValue(3) : '',
    wxCredentialExpiresAt: Date.now() + (options.keepalive ? 46 : 480) * minute,
  }).accounts.at(-1);
  const id = String(account.id);
  store.setAutoCodeRefresh(id, { enabled: options.enabled !== false, intervalMinutes: 2 });
  store.applyConfigSnapshot({ kickoutRelogin: { delayMinutes: 2, maxAttempts: options.maxAttempts || 0 } }, { accountId: id });
  const original = adapter.getFarmCode;
  const originalKeepalive = adapter.keepWxCredentialAlive;
  adapter.keepWxCredentialAlive = options.keepalive || (() => assert.fail('no long credential renewal expected'));
  adapter.getFarmCode = async () => {
    codeCalls.push(Date.now());
    return options.codeReply ? options.codeReply(codeCalls.length) : { Success: true, Data: { code: fixtureValue(codeCalls.length + 10) } };
  };

  class FakeWorker extends EventEmitter {
    send(message) {
      if (message.type === 'start') {
        if (options.rejectDispatch?.(workers.length)) throw new Error('fixture dispatch failure');
        starts.push(message.type);
      }
      if (message.type === 'watchdog_ping') this.emit('message', { type: 'watchdog_pong' });
      if (message.type === 'stop') this.kill();
    }

    kill() {
      if (this.exitCode === undefined) {
        this.exitCode = 0;
        this.emit('exit', 0);
      }
    }
  }
  let replayCount = 0;
  const makeWorker = () => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker;
  };
  const filename = path.resolve(__dirname, '../src/runtime/runtime-engine.js');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  vm.compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', '__dirname'], { filename })(module, spec => {
    if (spec === 'node:child_process') return { fork: makeWorker };
    if (spec === '../services/wx-login-reminder') return { getSharedWxLoginReminder: () => ({
      needsRescan: () => false, startMaintenanceSweep() {}, stopMaintenanceSweep() {},
    }) };
    if (spec === './auto-code-refresh') {
      const serviceFile = localRequire.resolve(spec);
      const serviceRequire = createRequire(serviceFile);
      const serviceModule = { exports: {} };
      vm.compileFunction(fs.readFileSync(serviceFile, 'utf8'), ['module', 'require'], { filename: serviceFile })(serviceModule, name => {
        if (name === 'node-fetch') return options.proxyReply || (() => assert.fail('no proxy transport expected'));
        if (name === '../services/evolution-issue-inbox') return { recordRuntimeIssue() {} };
        return serviceRequire(name);
      });
      return serviceModule.exports;
    }
    if (options.replay && spec === './worker-manager') {
      const workerFile = localRequire.resolve(spec);
      const workerRequire = createRequire(workerFile);
      const workerModule = { exports: {} };
      const registry = workerRequire('./session-registry');
      vm.compileFunction(fs.readFileSync(workerFile, 'utf8'), ['module', 'require'], { filename: workerFile })(workerModule, name => {
        if (name === './session-registry') return {
          ...registry, connectSession: async () => options.probe?.() || { state: 'absent' },
        };
        if (name === './session-worker-proxy') return {
          async replayLifecycle({ account: row, onLifecycle }) {
            if (options.cleanBoot || replayCount++) return;
            await onLifecycle({
              kind: 'reconnect_failed', ...options.event, accountId: id, credentialGeneration: row.credentialGeneration,
              binding: registry.bindingIdentity(row), observedAt: Date.now(),
            });
          },
          createSessionWorkerProxy({ adoptOnly }) {
            return Object.assign(makeWorker(), { persistentSession: true, ready: Promise.resolve(),
              adoptOnly, sessionFacts: options.facts });
          },
        };
        return workerRequire(name);
      });
      return workerModule.exports;
    }
    if (spec === './relogin-reminder') return { createReloginReminderService: () => ({
      getOfflineAutoDeleteMs: () => Infinity, triggerOfflineReminder() {},
    }) };
    return localRequire(spec);
  }, path.dirname(filename));
  const engine = module.exports.createRuntimeEngine({ runtimeMode: options.replay ? 'persistent' : 'fork', processRef: { env: {} } });
  const provider = engine.dataProvider;
  t.after(async () => {
    await Promise.all(Object.keys(engine.workers).map(id => engine.stopWorker(id)));
    engine.stopAllAccounts();
    localScheduler.createScheduler('worker_manager').clearAll();
    localScheduler.createScheduler('auto_code_refresh').clearAll();
    adapter.getFarmCode = original;
    adapter.keepWxCredentialAlive = originalKeepalive;
    store.deleteAccount(id);
  });
  if (options.start !== false)
    assert.equal(engine.startWorker(account), true);
  return {
    id, provider, starts, codeCalls, workers, engine,
    state: () => provider.getAccounts().accounts.find(row => String(row.id) === id),
    async tick(ms) {
      t.mock.timers.tick(ms);
      await flush();
    },
    disconnect() {
      workers.at(-1).emit('message', { type: 'ws_reconnect_failed', reason: 'fixture' });
    },
    kickout() {
      workers.at(-1).emit('message', { type: 'account_kicked', reason: 'fixture' });
    },
  };
}

test('ordinary recovery survives saving the same automation settings and starts at the original deadline', async t => {
  const f = await fixture(t);
  f.disconnect();
  await f.tick(30000);
  await f.provider.saveSettings(f.id, { autoCodeRefresh: { enabled: true, intervalMinutes: 2 } });
  await f.tick(89999);
  assert.equal(f.codeCalls.length, 0);
  await f.tick(1);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 2);
  assert.equal(f.state().connected, false);
  assert.equal(f.state().recovery?.state, 'retrying');
  f.workers.at(-1).emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
  assert.equal(f.state().recovery, undefined);
  assert.equal(f.state().connected, true);
});

test('kickout keeps its deadline through the separate save endpoint', async t => {
  const f = await fixture(t);
  f.kickout();
  await f.tick(30000);
  await f.provider.saveAutoCodeRefresh(f.id, { enabled: true, intervalMinutes: 2 });
  await f.tick(90000);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 2);
});

test('stopping after worker exit cancels the pending login without changing the next startup', async t => {
  const f = await fixture(t);
  f.disconnect();
  assert.equal(await f.provider.stopAccount(f.id), true);
  await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 0);
  assert.equal(f.starts.length, 1);
  assert.equal(f.state().autoLogin, true);
  assert.equal(f.state().recovery, undefined);
});

test('hold offline cancels the same pending login and persists across startup', async t => {
  const f = await fixture(t);
  f.disconnect();
  assert.equal(await f.provider.holdAccountOffline(f.id), true);
  await f.engine.startAllAccounts();
  await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 0);
  assert.equal(f.starts.length, 1);
  assert.equal(store.getAccounts().accounts.find(account => account.id === f.id).autoLogin, false);
});

test('a disabled recovery switch prevents automatic kickout takeover', async t => {
  const f = await fixture(t, { enabled: false });
  f.kickout();
  await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 0);
  assert.equal(f.starts.length, 1);
});

test('saved interval changes use the first waiting instant and retain an in-flight retry', async t => {
  let finish;
  const reply = new Promise(resolve => { finish = resolve; });
  const f = await fixture(t, { codeReply: () => reply });
  f.disconnect();
  await f.tick(30000);
  await f.provider.saveAutoCodeRefresh(f.id, { enabled: true, intervalMinutes: 1 });
  await f.tick(29999);
  assert.equal(f.codeCalls.length, 0);
  await f.tick(1);
  assert.equal(f.codeCalls.length, 1);
  await f.provider.saveSettings(f.id, { autoCodeRefresh: { enabled: true, intervalMinutes: 1 } });
  finish({ Success: true, Data: { code: fixtureValue(20) } });
  await flush();
  assert.equal(f.starts.length, 2);
});

test('a late failure after stopping a 400 recovery does not rearm it', async t => {
  let finish;
  const reply = new Promise(resolve => { finish = resolve; });
  const f = await fixture(t, { codeReply: () => reply });
  f.workers.at(-1).emit('message', { type: 'ws_error', code: 400 });
  await f.tick(1);
  assert.equal(f.codeCalls.length, 1);
  await f.provider.stopAccount(f.id);
  finish({ Success: false, Message: 'temporary failure' });
  await flush();
  await f.tick(3 * minute);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 1);
});

test('scan recovery keeps the deadline through applying the saved default plan', async t => {
  const f = await fixture(t, { start: false });
  const routes = new Map();
  registerAdminSettingsRoutes({
    app: { get() {}, put() {}, post: (url, handler) => routes.set(url, handler) },
    provider: f.provider, store, getAccountIdFromRequest: () => f.id, canAccessAccount: () => true,
  });
  store.setUserDefaultAccountPlan('fixture', store.getConfigSnapshot(f.id));
  assert.equal(f.provider.scheduleRescanRecovery(f.id, 'code_temporary'), true);
  await f.tick(30000);
  const result = { status() { return this; }, json(body) { this.body = body; } };
  await routes.get('/api/settings/default-plan/apply')({ currentUser: { username: 'fixture' } }, result);
  assert.equal(result.body.ok, true);
  await f.tick(90000);
  assert.equal(f.codeCalls.length, 1);
});

test('real temporary failures stop at the consecutive budget during scan recovery', async t => {
  const f = await fixture(t, { start: false, codeReply: () => ({ Success: false, Message: 'temporary failure' }) });
  assert.equal(f.provider.scheduleRescanRecovery(f.id), true);
  for (let index = 0; index < 5; index++)
    await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 3);
  assert.equal(f.state().recovery, undefined);
});

test('kickout retries use the account limit through the normal worker message', async t => {
  const f = await fixture(t, { maxAttempts: 1, codeReply: () => ({ Success: false, Message: 'temporary failure' }) });
  f.kickout();
  await f.tick(2 * minute);
  await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 1);
});

test('startup replay keeps the genuine offline event and does not start with the previous code', async t => {
  const f = await fixture(t, { start: false, replay: true });
  store.addOrUpdateAccount({ id: f.id, code: fixtureValue(24) });
  await f.engine.start({ startAdminServer: false });
  assert.equal(f.starts.length, 0);
  assert.equal(f.codeCalls.length, 0);
  await f.tick(2 * minute - 1);
  assert.equal(f.codeCalls.length, 0);
  await f.tick(1);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 1);
});

test('a replacement authorization fences a late successful automatic exchange', async t => {
  let finish;
  const reply = new Promise(resolve => { finish = resolve; });
  const f = await fixture(t, { codeReply: () => reply });
  f.disconnect();
  await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 1);
  store.addOrUpdateAccount({ id: f.id, loginBuffer: fixtureValue(25) }, { newAuthorization: true });
  f.provider.invalidateAccountCredentialTasks(f.id);
  finish({ Success: true, Data: { code: fixtureValue(26) } });
  await flush();
  await f.tick(2 * minute);
  assert.equal(f.starts.length, 1);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.state().recovery, undefined);
});

test('an undelivered start retries on the same schedule without reporting the account online', async t => {
  const f = await fixture(t, { rejectDispatch: index => index === 2 });
  f.disconnect();
  await f.tick(2 * minute);
  assert.equal(f.starts.length, 1);
  assert.equal(f.state().connected, false);
  assert.equal(f.state().recovery?.state, 'waiting');
  await f.tick(2 * minute);
  assert.equal(f.starts.length, 2);
  assert.equal(f.codeCalls.length, 2);
  assert.equal(f.state().connected, false);
});

test('a normal stop while startup is exchanging credentials also blocks its legacy fallback', async t => {
  let finish;
  const f = await fixture(t, { start: false, codeReply: () => new Promise(resolve => { finish = resolve; }) });
  store.addOrUpdateAccount({ id: f.id, code: fixtureValue(32) });
  const startup = f.engine.startAllAccounts();
  await flush();
  assert.equal(f.codeCalls.length, 1);
  await f.provider.stopAccount(f.id);
  finish({ Success: false, Message: 'temporary failure' });
  await startup;
  await f.tick(2 * minute);
  assert.equal(f.starts.length, 0);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.state().autoLogin, true);
});

test('manual login during automatic exchange does not request or dispatch a second code', async t => {
  let finish;
  const f = await fixture(t, { codeReply: n => n === 1
    ? new Promise(resolve => { finish = resolve; }) : { Success: false, Message: 'duplicate' } });
  f.disconnect();
  await f.tick(2 * minute);
  const result = await f.provider.refreshAccountCode(f.id, 'manual_relogin', {
    isCurrent: () => true, confirmConnection: async () => ({ state: 'offline' }),
  });
  finish({ Success: true, Data: { code: fixtureValue(33) } });
  await flush();
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 2);
  assert.equal(result.recoveryPending, true);
});

test('automatic recovery rechecks the local host before using a newly issued code', async t => {
  let host = { state: 'absent' };
  const f = await fixture(t, { start: false, replay: true, probe: () => host, codeReply: () => {
    host = { state: 'unknown' };
    return { Success: true, Data: { code: fixtureValue(34) } };
  } });
  await f.engine.startAllAccounts();
  await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 0);
  assert.notEqual(store.getAccounts().accounts.find(row => row.id === f.id).code, fixtureValue(34));
  for (let i = 0; i < 4; i++) await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.state().recovery, undefined);
});

test('missing connection state cannot authorize an automatic exchange', async t => {
  let checks = 0;
  const f = await fixture(t, { start: false, replay: true, probe: () => {
    if (!checks++) return { state: 'absent' };
    return { state: 'present', client: {
      call: async () => ({ facts: { game: {}, business: { ready: false } } }), close() {},
    } };
  } });
  await f.engine.startAllAccounts();
  for (let i = 0; i < 6; i++) await f.tick(2 * minute);
  assert.ok(checks > 1);
  assert.equal(f.codeCalls.length, 0);
  assert.equal(f.starts.length, 0);
  assert.equal(f.state().recovery, undefined);
});

test('direct start joins the pending automatic exchange instead of invalidating it', async t => {
  let finish;
  const f = await fixture(t, { codeReply: n => n === 1
    ? new Promise(resolve => { finish = resolve; }) : { Success: false, Message: 'duplicate' } });
  f.disconnect();
  await f.tick(2 * minute);
  const start = f.provider.startAccount(f.id);
  await flush();
  finish({ Success: true, Data: { code: fixtureValue(35) } });
  await start;
  await flush();
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 2);
});

test('revoking the physical session during exchange cannot write or restart from the old intent', async t => {
  let finish;
  const f = await fixture(t, { codeReply: () => new Promise(resolve => { finish = resolve; }) });
  f.disconnect();
  await f.tick(2 * minute);
  store.addOrUpdateAccount({ id: f.id }, { revokeSession: true });
  finish({ Success: true, Data: { code: fixtureValue(36) } });
  await flush();
  await f.tick(2 * minute);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 1);
  assert.notEqual(store.getAccounts().accounts.find(row => row.id === f.id).code, fixtureValue(36));
});

test('a second startup check with unknown session state cannot fall back to an old code', async t => {
  let checks = 0;
  const f = await fixture(t, { start: false, replay: true, cleanBoot: true,
    probe: () => ({ state: ++checks === 1 ? 'absent' : 'unknown' }) });
  store.addOrUpdateAccount({ id: f.id, code: fixtureValue(37) });
  await f.engine.startAllAccounts();
  await f.tick(6 * minute);
  assert.ok(checks >= 2);
  assert.equal(f.codeCalls.length, 0);
  assert.equal(f.workers.length, 0);
});

test('startup cannot replace a session discovered while exchanging credentials', async t => {
  let restored = false;
  const facts = { game: { connected: true, terminal: false }, business: { ready: true } };
  const f = await fixture(t, { start: false, replay: true, cleanBoot: true, facts,
    probe: () => restored ? { state: 'present', client: {
      async call(method) { assert.equal(method, 'status'); return { facts }; }, close() {},
    } } : { state: 'absent' },
    codeReply: () => {
      restored = true;
      return { Success: true, Data: { code: fixtureValue(38) } };
    },
  });
  facts.game.loginCredentialGeneration = store.getAccounts().accounts.find(row => row.id === f.id).credentialGeneration;
  await f.engine.startAllAccounts();
  assert.equal(f.codeCalls.length, 1);
  assert.notEqual(store.getAccounts().accounts.find(row => row.id === f.id).code, fixtureValue(38));
  assert.deepEqual(f.workers.map(worker => worker.adoptOnly), [true]);
});

test('a compatibility account can still make its one enabled 400 attempt without a local buffer', async t => {
  let calls = 0;
  const f = await fixture(t, {
    noBuffer: true, proxyReply: async () => {
      calls++;
      return { ok: true, json: async () => ({ Success: true, Data: { code: fixtureValue(39) } }) };
    },
  });
  f.workers.at(-1).emit('message', { type: 'ws_error', code: 400 });
  await f.tick(1);
  for (let i = 0; i < 6; i++) await f.tick(minute / 2);
  assert.equal(calls, 1);
  assert.equal(f.codeCalls.length, 0);
  assert.equal(f.starts.length, 2);
});

test('turning recovery off and back on during exchange never revives the old intent', async t => {
  let finish;
  const f = await fixture(t, { codeReply: () => new Promise(resolve => { finish = resolve; }) });
  f.disconnect();
  await f.tick(2 * minute);
  for (const enabled of [false, true]) await f.provider.saveAutoCodeRefresh(f.id, { enabled, intervalMinutes: 2 });
  finish({ Success: true, Data: { code: fixtureValue(40) } });
  await flush();
  await f.tick(3 * minute);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 1);
  assert.equal(f.state().recovery, undefined);
  assert.notEqual(store.getAccounts().accounts.find(row => row.id === f.id).code, fixtureValue(40));
});

test('reconnected 400 worker cancels the exchange before the late code returns', async t => {
  let finish;
  const f = await fixture(t, { codeReply: () => new Promise(resolve => { finish = resolve; }) });
  const worker = f.workers[0];
  worker.emit('message', { type: 'ws_error', code: 400 });
  await f.tick(1);
  worker.emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
  finish({ Success: true, Data: { code: fixtureValue(41) } });
  await flush();
  for (let i = 0; i < 6; i++) await f.tick(minute / 2);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 1);
  assert.equal(f.state().recovery, undefined);
  assert.notEqual(store.getAccounts().accounts.find(row => row.id === f.id).code, fixtureValue(41));
});

for (const event of [{ type: 'ws_error', code: -4201 }, { type: 'account_kicked', code: 10 }]) {
  test('a terminal login failure never becomes ordinary recovery ' + event.type, async t => {
    const f = await fixture(t);
    f.disconnect();
    await f.tick(2 * minute);
    f.workers.at(-1).emit('message', event);
    await f.tick(10 * minute);
    assert.equal(f.codeCalls.length, 1);
    assert.equal(f.starts.length, 2);
    assert.equal(f.state().recovery, undefined);
  });
}

test('healthy workers renew once at real expiry without changing code or starting again', async t => {
  let renewals = 0;
  const f = await fixture(t, { keepalive: async account => {
    renewals++;
    store.addOrUpdateAccount({ id: account.id, wxCredentialExpiresAt: Date.now() + 240 * minute });
    return { Success: true };
  } });
  const scheduled = () => localScheduler.getSchedulerRegistrySnapshot('auto_code_refresh').schedulers
    .flatMap(s => s.tasks).filter(row => row.name === 'wx_keepalive_' + f.id).map(row => row.nextRunAt);
  const [due] = scheduled();
  assert.ok(due >= Date.now() + minute && due <= Date.now() + 11 * minute);
  await f.provider.saveAutoCodeRefresh(f.id, { enabled: false, intervalMinutes: 1 });
  await f.provider.saveSettings(f.id, { autoCodeRefresh: { enabled: false, intervalMinutes: 1 } });
  assert.deepEqual(scheduled(), [due]);
  while (due - Date.now() > 30000) await f.tick(30000);
  await f.tick(due - Date.now() - 1);
  assert.equal(renewals, 0);
  await f.tick(1);
  assert.equal(renewals, 1);
  assert.equal(f.codeCalls.length, 0);
  assert.equal(f.starts.length, 1);
  assert.equal(scheduled().length, 1);
  assert.ok(scheduled()[0] >= Date.now() + 195 * minute);
  await f.provider.stopAccount(f.id);
  assert.deepEqual(scheduled(), []);
});

test('pausing a waiting account does not cancel another account recovering at the same deadline', async t => {
  const f = await fixture(t);
  const second = store.addOrUpdateAccount({
    name: 'Another synthetic account', username: 'fixture', platform: 'wx', wxid: fixtureValue(4),
    loginBuffer: fixtureValue(5), wxDefaultsApplied: true, wxCredentialExpiresAt: Date.now() + 480 * minute,
  }).accounts.at(-1);
  const other = String(second.id);
  assert.notEqual(other, f.id);
  t.after(() => store.deleteAccount(other));
  store.setAutoCodeRefresh(other, { enabled: true, intervalMinutes: 2 });
  assert.equal(f.engine.startWorker(second), true);
  for (const worker of f.workers) worker.emit('message', { type: 'ws_reconnect_failed', reason: 'fixture' });
  await f.tick(minute);
  await f.provider.holdAccountOffline(f.id);
  await f.provider.saveAutoCodeRefresh(other, { enabled: true, intervalMinutes: 2 });
  await f.tick(minute);
  assert.equal(f.codeCalls.length, 1);
  assert.equal(f.starts.length, 3);
  assert.equal(f.engine.workers[f.id], undefined);
  assert.ok(f.engine.workers[other]);
  assert.equal(f.state().recovery, undefined);
  assert.equal(f.state().autoLogin, false);
});

test('expiry of a custom kickout delay does not postpone a pending takeover and the next attempt uses backoff', async t => {
  // First attempt 07:42, second 08:12 Beijing time: crossing UTC midnight
  // must neither replenish the account's daily quota nor reset its backoff.
  const f = await fixture(t, { now: Date.UTC(2026, 4, 12, 23, 40),
    codeReply: () => ({ Success: false, Message: 'temporary failure' }) });
  const kickoutRelogin = { delayMinutes: 2, maxAttempts: 2, validUntil: new Date(Date.now() + minute).toISOString() };
  await f.provider.saveSettings(f.id, { kickoutRelogin });
  f.kickout();
  await f.tick(minute + 1);
  await f.provider.saveSettings(f.id, { kickoutRelogin });
  await f.tick(minute - 1);
  assert.equal(f.codeCalls.length, 1);
  await f.tick(30 * minute - 1);
  assert.equal(f.codeCalls.length, 1);
  await f.tick(1);
  assert.equal(f.codeCalls.length, 2);
  assert.equal(f.state().recovery, undefined);
});

test('跨北京时间午夜按实际执行日计次数，不提前触发接管，也不沿用昨天的已用额度', async t => {
  const start = Date.UTC(2026, 4, 12, 15, 57);
  const f = await fixture(t, { now: start, maxAttempts: 2,
    codeReply: () => ({ Success: false, Message: 'temporary failure' }) });
  f.kickout();
  await f.tick(2 * minute);
  assert.deepEqual(f.codeCalls, [start + 2 * minute]);
  await f.tick(2 * minute - 1);
  assert.equal(f.codeCalls.length, 1);
  await f.tick(1);
  assert.equal(f.state().recovery?.nextAt, start + 6 * minute);
  await f.tick(2 * minute);
  assert.deepEqual(f.codeCalls, [2, 4, 6].map(elapsed => start + elapsed * minute));
  assert.equal(f.state().recovery, undefined);
});

test('a failed compatibility 400 request has no automatic follow-up without a local authorization', async t => {
  let calls = 0;
  const f = await fixture(t, { noBuffer: true, proxyReply: async () => {
    calls++;
    return { json: async () => ({ Success: false, Message: 'temporary failure' }) };
  } });
  f.workers[0].emit('message', { type: 'ws_error', code: 400 });
  await f.tick(1);
  for (let i = 0; i < 12; i++) await f.tick(minute / 2);
  assert.equal(calls, 1);
  assert.equal(f.starts.length, 1);
  assert.equal(f.state().recovery, undefined);
});
