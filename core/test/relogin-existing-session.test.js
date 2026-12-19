const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'relogin-existing-session-'));
process.env.FARM_DATA_DIR = root;
process.env.FARM_PRIVATE_CONFIG_FILE = path.join(root, 'private-config.json');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { createDataProvider } = require('../src/runtime/data-provider');

function fixture(adopt, options = {}) {
  const account = { id: 'synthetic-session', platform: options.platform || 'wx', autoLogin: !options.paused,
    credentialGeneration: 'synthetic-current', sessionGeneration: 'synthetic-binding', refreshtoken: 'synthetic-fixture-only' };
  let refreshes = 0; let adoptions = 0; let lastOptions;
  const writes = []; const schedules = [];
  const proc = { persistentSession: true, businessInitialized: true, businessFaultEpoch: options.fault || '' };
  const workers = { [account.id]: { process: proc } };
  const provider = createDataProvider({ workers,
    getAccounts: () => ({ accounts: [account] }),
    store: { addOrUpdateAccount: patch => { writes.push(patch); Object.assign(account, patch); } },
    scheduleAutoCodeRefresh: id => schedules.push(id), stopWorker() {},
    needsWxRescan: () => options.needScan === true,
    refreshAccountCode: async (_id, reason, admission) => {
      refreshes++; assert.equal(reason, 'manual_relogin');
      if (options.completeRefresh) return options.completeRefresh(admission);
      if (options.rotateSession) account.sessionGeneration = 'synthetic-replacement';
      return options.refreshOk !== false;
    },
    tryAdoptAccountSession: async (actual, settings) => { adoptions++; assert.equal(actual, account); lastOptions = settings;
      const result = await adopt(account, settings); proc.sessionFacts = result?.facts; return result; } });
  const routes = new Map(); const filename = path.resolve(__dirname, '../src/controllers/admin-account-runtime-routes.js');
  const native = createRequire(filename); const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports,
    require: name => name === '../models/store' ? { getAccounts: () => ({ accounts: [account] }) } : native(name) }, { filename });
  module.exports.registerAdminAccountRuntimeRoutes({ app: { post: (url, fn) => routes.set(url, fn) }, provider,
    resolveAccountReference: id => id, canAccessAccount: () => options.denied !== true });
  async function invoke(body) {
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await routes.get('/api/accounts/:id/relogin')({ params: { id: account.id }, body }, response);
    return response;
  }
  return { invoke, account, workers, provider, writes, schedules, counts: () => ({ refreshes, adoptions }), settings: () => lastOptions };
}
const online = (ready = true) => ({ state: 'adopted', facts: {
  host: { hostId: 'synthetic-host', pid: 4123, starttime: '1234' },
  game: { connected: true, terminal: false, connectionEpoch: 7, loginEpoch: 1 },
  business: { ready, epoch: 'synthetic-business', commit: 'synthetic-commit', sourceFingerprint: 'synthetic-source' } } });

test('paused accounts do not contact adoption or consume credentials without explicit WeChat resume', async () => {
  for (const [body, platform] of [[undefined, 'wx'], [{ resumeLogin: false }, 'wx'], [{ resumeLogin: true }, 'qq']]) {
    const f = fixture(() => ({ state: 'offline' }), { paused: true, platform });
    const result = await f.invoke(body);
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.needScan, false);
    assert.match(result.body.error, /立即登录/);
    assert.equal(f.account.autoLogin, false);
    assert.deepEqual(f.counts(), { refreshes: 0, adoptions: 0 });
    assert.deepEqual(f.writes, []);
  }
});

test('malformed intent and unauthorized resume cannot mutate a paused account', async () => {
  for (const resumeLogin of ['true', 1, null, {}, [], undefined]) {
    const f = fixture(() => online(), { paused: true });
    assert.equal((await f.invoke({ resumeLogin })).statusCode, 400);
    assert.deepEqual(f.counts(), { refreshes: 0, adoptions: 0 });
    assert.deepEqual(f.writes, []);
  }
  const denied = fixture(() => online(), { paused: true, denied: true });
  assert.equal((await denied.invoke({ resumeLogin: true })).statusCode, 403);
  assert.deepEqual(denied.writes, []);
  assert.deepEqual(denied.counts(), { refreshes: 0, adoptions: 0 });
});

test('explicit resume persists once before online adoption, confirmed offline login or unknown result', async () => {
  for (const [adoption, expectedStatus, expectedRefreshes] of [
    [online(), 200, 0], [{ state: 'offline' }, 200, 1], [{ state: 'unknown' }, 409, 0],
  ]) {
    const f = fixture((account, settings) => {
      assert.equal(account.autoLogin, true);
      assert.equal(settings.connectedOnly, true);
      return adoption;
    }, { paused: true, rotateSession: true });
    const result = await f.invoke({ resumeLogin: true });
    assert.equal(result.statusCode, expectedStatus);
    assert.equal(result.body.mode, adoption.state === 'adopted' ? 'existing_connection' : undefined);
    assert.deepEqual(f.writes, [{ id: f.account.id, autoLogin: true }]);
    assert.deepEqual(f.schedules, [f.account.id]);
    assert.deepEqual(f.counts(), { refreshes: expectedRefreshes, adoptions: 1 });
  }
  const expired = fixture(() => ({ state: 'offline' }), { paused: true, refreshOk: false, needScan: true });
  const result = await expired.invoke({ resumeLogin: true });
  assert.equal(result.statusCode, 409);
  assert.equal(result.body.needScan, true);
  assert.deepEqual(expired.counts(), { refreshes: 1, adoptions: 1 });
});

test('hold, stop, rebinding or renewed authorization during resumed adoption cancels late offline proof', async () => {
  for (const change of [
    f => f.provider.holdAccountOffline(f.account.id),
    f => f.provider.stopAccount(f.account.id),
    f => { f.account.platform = 'qq'; },
    f => { f.account.wxid = 'synthetic-new-binding'; },
    f => { f.account.credentialGeneration = 'synthetic-new-authorization'; },
  ]) {
    let finish;
    const f = fixture(() => new Promise(resolve => { finish = resolve; }), { paused: true });
    const pending = f.invoke({ resumeLogin: true });
    assert.equal(f.account.autoLogin, true);
    await change(f);
    finish({ state: 'offline' });
    const result = await pending;
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.needScan, false);
    assert.equal(f.settings().isCurrent(), false);
    assert.deepEqual(f.counts(), { refreshes: 0, adoptions: 1 });
  }
});

test('code refresh refuses paused accounts and discards a late code after the binding changes', async () => {
  const filename = path.resolve(__dirname, '../src/runtime/auto-code-refresh.js');
  const module = { exports: {} };
  const account = { id: 'synthetic-refresh', platform: 'wx', wxid: 'synthetic-wxid', autoLogin: false,
    credentialGeneration: 'synthetic-auth', loginBuffer: 'synthetic-buffer', refreshtoken: 'synthetic-refresh-token',
    wxCredentialExpiresAt: Date.now() + 4 * 3600000 };
  const calls = [];
  let finish;
  let returnFreshCode = false;
  let signalCodeRequest;
  const codeRequested = new Promise(resolve => { signalCodeRequest = resolve; });
  const deps = {
    'node-fetch': async () => { throw new Error('unexpected external request'); },
    '../services/scheduler': { createScheduler: () => ({ clear() {} }) },
    '../services/stats': { getTodayKey: require('../src/services/stats').getTodayKey },
    '../services/wx-login-adapter': { getFarmCode: async () => {
      calls.push('code');
      if (returnFreshCode) return { Success: true, Data: { code: 'synthetic-current-code' } };
      signalCodeRequest();
      return new Promise(resolve => { finish = resolve; });
    } },
    './session-registry': require('../src/runtime/session-registry'),
    '../services/daily-events': { recordAutomationEvent() {} },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports,
    require: name => { assert.ok(Object.hasOwn(deps, name), name); return deps[name]; } }, { filename });
  const refresh = module.exports.createAutoCodeRefreshService({
    store: { isAccountAutoLogin: current => current.autoLogin !== false },
    getAccounts: () => ({ accounts: [account] }),
    addOrUpdateAccount: patch => { calls.push('write'); Object.assign(account, patch); },
    log() {}, addAccountLog() {},
    resolveWorkerControls: () => ({
      tryAdoptAccountSession: async () => { calls.push('adopt'); return { state: 'absent' }; },
      restartWorker: () => calls.push('restart'),
    }),
  });
  assert.equal(await refresh.refreshAccountCode(account.id, 'manual_relogin'), false);
  assert.deepEqual(calls, []);
  account.autoLogin = true;
  const pending = refresh.refreshAccountCode(account.id, 'manual_relogin');
  await codeRequested;
  assert.deepEqual(calls, ['adopt', 'code']);
  account.credentialGeneration = 'synthetic-reauthorized';
  finish({ Success: true, Data: { code: 'synthetic-late-code' } });
  assert.equal(await pending, false);
  assert.deepEqual(calls, ['adopt', 'code']);
  calls.length = 0;
  returnFreshCode = true;
  assert.deepEqual(await Promise.all([
    refresh.refreshAccountCode(account.id, 'manual_relogin'),
    refresh.refreshAccountCode(account.id, 'manual_relogin'),
  ]), [true, true]);
  assert.deepEqual(calls, ['adopt', 'code', 'write', 'restart']);
  assert.equal(account.code, 'synthetic-current-code');
  calls.length = 0;
  account.platform = 'qq';
  assert.equal(await refresh.refreshAccountCode(account.id, 'manual_relogin'), false);
  assert.deepEqual(calls, []);
  account.platform = 'wx';

  for (const recovered of [true, false]) {
    calls.length = 0;
    returnFreshCode = false;
    let current = { state: 'offline', connected: false };
    const pendingRefresh = refresh.refreshAccountCode(account.id, 'manual_relogin', {
      isCurrent: () => true,
      isLoginCurrent: () => true,
      confirmConnection: async () => current,
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['adopt', 'code']);
    current = recovered
      ? { state: 'restored', connected: true, businessReady: true }
      : { state: 'unknown', connected: false };
    finish({ Success: true, Data: { code: 'synthetic-discarded-code' } });
    const result = await pendingRefresh;
    assert.equal(result.ok, recovered);
    assert.equal(recovered ? result.mode : result.recoveryPending, recovered ? 'existing_connection' : true);
    assert.deepEqual(calls, ['adopt', 'code']);
    assert.equal(account.code, 'synthetic-current-code');
  }
});

test('actual relogin route/provider adopts a verified existing session without refreshing credentials', async () => {
  const f = fixture(() => online()); const r = await f.invoke();
  assert.equal(r.statusCode, 200); assert.equal(r.body.mode, 'existing_connection'); assert.equal(r.body.businessReady, true);
  assert.deepEqual(f.counts(), { refreshes: 0, adoptions: 1 }); assert.equal(f.settings().connectedOnly, true); assert.equal(f.settings().isCurrent(), true);
});
test('an existing connection recovered during refresh is returned through the real route as ready', async () => {
  let nowOnline = false;
  const f = fixture(() => (nowOnline ? online() : { state: 'absent' }), {
    async completeRefresh(admission) {
      nowOnline = true;
      const latest = await admission.confirmConnection();
      assert.equal(latest.state, 'restored');
      return { ok: true, mode: 'existing_connection', connected: latest.connected, businessReady: latest.businessReady };
    },
  });
  const r = await f.invoke();
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.mode, 'existing_connection');
  assert.equal(r.body.businessReady, true);
  assert.deepEqual(f.counts(), { refreshes: 1, adoptions: 2 });
});
test('unhealthy, unknown, disabled and cancelled sessions never fall through to credentials or QR', async () => {
  for (const state of ['unhealthy', 'unknown', 'disabled', 'cancelled']) {
    const f = fixture(() => ({ state, facts: { game: { connected: true } } })); const r = await f.invoke();
    assert.equal(r.statusCode, 409); assert.equal(r.body.ok, false); assert.equal(r.body.needScan, false); assert.equal(r.body.recoveryPending, true);
    assert.equal(f.counts().refreshes, 0);
  }
});
test('missing connection recovery wiring cannot authorize credential refresh', async () => {
  const f = fixture(() => online()); delete f.provider.recoverAccountConnection;
  const r = await f.invoke(); assert.equal(r.statusCode, 409); assert.equal(r.body.needScan, false); assert.equal(f.counts().refreshes, 0);
});
test('readiness flags, a known local fault and thrown status cannot manufacture online recovery success', async () => {
  for (const [adopt, options] of [[() => online(false), {}], [() => online(), { fault: 'synthetic-business' }],
    [() => { throw new Error('synthetic unavailable'); }, {}], [() => ({ ...online(), facts: { game: { connected: 'true' }, business: { ready: true } } }), {}]]) {
    const f = fixture(adopt, options); const r = await f.invoke(); assert.equal(r.statusCode, 409); assert.equal(f.counts().refreshes, 0); assert.equal(r.body.needScan, false);
  }
});
test('confirmed offline permits one normal login attempt and an explicit credential failure requests QR', async () => {
  for (const state of ['absent', 'offline']) {
    const f = fixture(() => ({ state })); const r = await f.invoke(); assert.equal(r.statusCode, 200); assert.equal(r.body.ok, true); assert.equal(f.counts().refreshes, 1);
  }
  const failed = fixture(() => ({ state: 'offline' }), { refreshOk: false, needScan: true }); const r = await failed.invoke();
  assert.equal(r.statusCode, 409); assert.equal(r.body.needScan, true); assert.equal(failed.counts().refreshes, 1);
});
test('authorization rejection and rebinding during adoption cannot start login or report an old success', async () => {
  const denied = fixture(() => online(), { denied: true }); assert.equal((await denied.invoke()).statusCode, 403); assert.equal(denied.counts().adoptions, 0);
  for (const field of ['username', 'ownerId', 'userId', 'wxid', 'platform', 'sessionGeneration', 'credentialGeneration', 'autoLogin', 'uin', 'openId']) {
    const changed = fixture(account => { account[field] = field === 'autoLogin' ? false : 'synthetic-new'; return online(); });
    const r = await changed.invoke(); assert.equal(r.statusCode, 409, field); assert.equal(r.body.ok, false); assert.equal(changed.counts().refreshes, 0);
    assert.equal(changed.settings().isCurrent(), false, field);
  }
});

test('late success from a replaced or stopped proxy cannot mask a newer fault; natural sequence advances remain valid', async () => {
  for (const kind of ['new-fault', 'missing-record', 'stopping', 'uninitialized', 'host', 'connection', 'login', 'business']) {
    const old = online();
    const f = fixture(() => {
      if (kind === 'missing-record') delete f.workers[f.account.id];
      else if (kind === 'stopping') f.workers[f.account.id].stopping = true;
      else {
        const live = structuredClone(old.facts);
        if (kind === 'new-fault') { live.business.ready = false; live.business.epoch = 'synthetic-new-epoch'; }
        if (kind === 'host') live.host.hostId = 'synthetic-new-host';
        if (kind === 'connection') live.game.connectionEpoch++;
        if (kind === 'login') live.game.loginEpoch++;
        if (kind === 'business') live.business.epoch = 'synthetic-new-epoch';
        f.workers[f.account.id] = { process: { persistentSession: true, businessInitialized: kind !== 'uninitialized', sessionFacts: live,
          businessFaultEpoch: kind === 'new-fault' ? live.business.epoch : '' } };
      }
      return old;
    });
    const r = await f.invoke(); assert.equal(r.statusCode, 409, kind); assert.equal(r.body.ok, false); assert.equal(r.body.needScan, false); assert.equal(f.counts().refreshes, 0);
  }
  const old = online();
  const current = fixture(() => { current.workers[current.account.id] = { process: { persistentSession: true, businessInitialized: true,
    sessionFacts: { ...structuredClone(old.facts), sequence: 99, observedAt: 123456 } } }; return old; });
  assert.equal((await current.invoke()).body.ok, true);
});
