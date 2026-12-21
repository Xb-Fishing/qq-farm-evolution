const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-qr-rescan-'));
process.env.FARM_DATA_DIR = dataDir;
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function load(relative, overrides = {}, globals = {}) {
  const filename = path.join(__dirname, '../src', relative);
  const module = { exports: {} };
  const nativeRequire = createRequire(filename);
  const context = { module, exports: module.exports, Error, Buffer, URL, URLSearchParams, Headers,
    AbortController, setTimeout, clearTimeout, console, ...globals,
    require: name => Object.hasOwn(overrides, name) ? overrides[name] : nativeRequire(name) };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return module.exports;
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function reply(body, status = 200, cookiePairs = []) {
  const headers = new Headers();
  for (const value of cookiePairs) headers.append('set-cookie', value);
  return new Response(JSON.stringify(body), { status, headers });
}
function service(fetch) {
  return new (load('services/wx-login/service.js', {
    './native-protocol': { getNativeWxLoginCode: () => assert.fail('unexpected native request') },
  }, { fetch }).WxLoginService)();
}

test('扫码 confirm 缓冲阶段临时失败重试不重放 OAuth，成功后重复 confirm 零请求', async () => {
  let callbacks = 0;
  let buffers = 0;
  const svc = service(async url => {
    if (String(url).includes('pcyyb_oauth?')) {
      callbacks += 1;
      return reply({}, 200, ['openid=fixture-openid', 'accesstoken=fixture-access', 'refreshtoken=fixture-refresh']);
    }
    buffers += 1;
    return buffers === 1 ? reply({}, 503)
      : reply({ code: 0, ext_info: { list_s: { login_buffer: { value: ['fixture-buffer'] } } } });
  });
  const session = { guid: 'a'.repeat(32), cookies: new Map(), oauthCode: 'fixture-oauth' };
  await assert.rejects(svc.confirm(session), /HTTP 503/);
  assert.equal(session.oauthCallbackComplete, true);
  const result = await svc.confirm(session);
  assert.equal(result.loginBuffer, 'fixture-buffer');
  await svc.confirm(session);
  assert.equal(callbacks, 1);
  assert.equal(buffers, 2);
});

test('OAuth 回调结果未知时不得重复消费一次性 code', async () => {
  let calls = 0;
  const svc = service(async () => { calls += 1; throw new Error('fixture transport timeout'); });
  const session = { guid: 'a'.repeat(32), cookies: new Map(), oauthCode: 'fixture-oauth' };
  await assert.rejects(svc.confirm(session), /网络异常/);
  await assert.rejects(svc.confirm(session), /重新获取二维码/);
  assert.equal(calls, 1);
});

test('OAuth 回调在 302 已设置凭据时直接换取缓冲，不访问会返回 403 的落地页', async () => {
  const calls = [];
  const svc = service(async (url, options) => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    if (pathname.endsWith('/pcyyb_oauth')) {
      assert.equal(options.headers.get('Cookie'), `guid=${'a'.repeat(32)}`);
      const response = reply({}, 302, ['openid=fixture-openid', 'accesstoken=fixture-access']);
      response.headers.set('Location', '/forbidden');
      return response;
    }
    if (pathname === '/forbidden') return reply({}, 403);
    assert.match(options.headers.get('Cookie'), /openid=fixture-openid/);
    return reply({ code: 0, ext_info: { list_s: { login_buffer: { value: ['fixture-buffer'] } } } });
  });
  const session = { guid: 'a'.repeat(32), cookies: new Map(), oauthCode: 'fixture-oauth' };
  assert.deepEqual({ ...await svc.confirm(session) }, { openid: 'fixture-openid', loginBuffer: 'fixture-buffer' });
  assert.deepEqual(calls, ['/pc_yyb/pcyyb_oauth', '/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth']);
});

test('真正拒绝或缺少新凭据的 OAuth 回调不会发送换缓冲请求', async () => {
  for (const status of [302, 403]) {
    let calls = 0;
    const svc = service(async () => {
      calls++;
      return reply({ msg: 'fixture-private-upstream' }, status, status === 403
        ? ['openid=fixture-openid', 'accesstoken=fixture-access'] : []);
    });
    const session = { guid: 'a'.repeat(32), cookies: new Map([['openid', 'stale'], ['accesstoken', 'stale']]), oauthCode: 'fixture-oauth' };
    await assert.rejects(svc.confirm(session), error => error.wxStage === 'oauth_callback'
      && error.wxCode === status && /重新获取二维码/.test(error.message) && !error.message.includes('fixture-private'));
    await assert.rejects(svc.confirm(session), /重新获取二维码/);
    assert.equal(calls, 1);
  }
});

async function setup(createManager) {
  const account = { id: 'fixture-account', username: 'fixture-owner', platform: 'wx',
    loginType: 'wx_qr', wxid: 'fixture-openid', loginBuffer: 'old-buffer', refreshtoken: 'old-refresh' };
  account.credentialGeneration = 'original-test-generation';
  const accounts = [account];
  const calls = { starts: 0, genericStarts: 0, refreshSettings: 0, invalidations: [], writes: [], issue: 0, poll: 0,
    checkpoints: [], recoveries: [], savedCode: [], restarts: [], accepted: [], refreshIds: [] };
  const behavior = { startResult: true, issue: async () => 'fixture-code', refresh: async () => ({
    loginBuffer: 'scan-rotated-buffer', refreshtoken: 'scan-rotated-refresh', accesstoken: 'anew',
  }) };
  class FixtureService {
    async createQrSession() { return { session: { uuid: 'fixture-qr' }, qr: Buffer.from('fixture') }; }
    async poll() { calls.poll += 1; return 'authorized'; }
    async confirm(session) {
      Object.assign(session, { openid: 'fixture-openid', loginBuffer: 'scan-buffer', refreshtoken: 'scan-refresh', accesstoken: 'ascan' });
      return { openid: session.openid };
    }
    async fetchUserInfo() { return {}; }
    async issueCode() { calls.issue += 1; return behavior.issue(); }
    async refreshLoginBuffer() { return behavior.refresh(); }
  }
  let nextId = 1;
  const save = (patch, options) => {
    const target = patch.id ? accounts.find(item => item.id === patch.id) : { id: String(nextId++) };
    if (!patch.id) accounts.push(target);
    Object.assign(target, patch);
    if (options?.newAuthorization) target.credentialGeneration = 'scan-test-generation';
    calls.writes.push(target.loginBuffer);
    return { accounts: accounts.map(item => ({ ...item })) };
  };
  const adapter = load('services/wx-login-adapter.js', {
    './wx-login/service': { WxLoginService: FixtureService },
    './logger': { createModuleLogger: () => ({ info() {}, warn() {}, error() {} }) },
    '../models/store': { getAccounts: () => ({ accounts }), addOrUpdateAccount: save },
  });
  const qr = await adapter.getQRCode('fixture-owner');
  const sessionId = qr.Data.Uuid;
  assert.equal((await adapter.checkQR(sessionId, 'fixture-owner')).Success, true);
  const { createDataProvider } = require('../src/runtime/data-provider');
  const workers = {};
  const manager = createManager?.({ accounts, workers });
  const runtime = createDataProvider({
    workers, getAccounts: () => ({ accounts }),
    store: { addOrUpdateAccount: patch => Object.assign(accounts.find(item => item.id === patch.id), patch) },
    tryAdoptAccountSession: manager?.tryAdoptAccountSession,
    startWorker: (attempted, options) => {
      assert.equal(attempted.credentialGeneration, 'scan-test-generation');
      assert.equal(attempted.code, 'fixture-new-code');
      calls.starts += 1;
      if (manager) return manager.startWorker(attempted, options);
      if (behavior.startError) throw behavior.startError;
      return behavior.startResult;
    },
  });
  const routes = new Map();
  const app = { get() {}, post: (route, handler) => routes.set(route, handler), put() {}, delete() {}, patch() {} };
  const reminder = {
    noteAcceptedScan: async (id, options) => {
      calls.accepted.push({ id, owner: options.owner, wxid: options.wxid });
      await behavior.beforeAccept?.();
      return options.guard?.() ? 7 : false;
    },
    noteScanCodePending: async (id, options) => {
      await behavior.beforeCheckpoint?.();
      if (!options.guard() || behavior.checkpointUnavailable) return false;
      calls.checkpoints.push({ id, generation: options.generation, stage: options.stage });
      return options.generation;
    },
  };
  load('controllers/admin-account-routes.js', {
    '../services/wx-login-adapter': adapter,
    '../services/wx-login-reminder': { getSharedWxLoginReminder: () => reminder },
  }).registerAdminAccountRoutes({
    app,
    provider: {
      getAccounts: () => ({ accounts: accounts.map(({ id, platform, username }) => ({ id, platform, username })) }),
      isAccountRunning: id => behavior.running?.has(id) === true || runtime.isAccountRunning(id),
      invalidateAccountCredentialTasks: () => { calls.invalidations.push(account.loginBuffer); },
      saveAutoCodeRefresh: async (id) => {
        calls.refreshSettings += 1;
        calls.refreshIds.push(id);
        await behavior.beforeRefresh?.();
      },
      startAccount: async () => { calls.genericStarts += 1; },
      startAccountFromSavedWxCode: (...args) => {
        calls.savedCode.push(args.slice(0, 3));
        return runtime.startAccountFromSavedWxCode(...args);
      },
      restartAccount: async (id, options) => {
        calls.restarts.push(id);
        await behavior.beforeRestart?.();
        return options.isCurrent() ? behavior.restartResult : false;
      },
      scheduleRescanRecovery: (id, reason) => {
        calls.recoveries.push({ id, reason });
        return behavior.recoveryResult !== false;
      },
    },
    getAccountsForUser: () => accounts, resolveAccountReference: value => value,
    canAccessAccount: (req, id) => !behavior.accessRevoked
      && accounts.some(item => item.id === id && req.currentUser.username === item.username),
    addOrUpdateAccount: save,
  });
  const invoke = async (body, owner = 'fixture-owner', options = {}) => {
    const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
    await routes.get('/api/accounts')({ body, currentUser: { username: owner, role: 'user' }, ...options }, response);
    return response;
  };
  const scanBody = { id: account.id, platform: 'wx', wxid: account.wxid, wxSessionId: sessionId, code: 'fixture-new-code' };
  const { id: _id, ...newScanBody } = scanBody;
  return { account, accounts, calls, behavior, adapter, sessionId, invoke, scanBody, newScanBody, workers };
}

test('扫码会话刷新部分失败保留已轮换 token，临时错误不强迫重扫码', async () => {
  const f = await setup();
  f.behavior.issue = async () => { throw new Error('ManualAuth rejected'); };
  f.behavior.refresh = async () => {
    const error = new Error('fixture transport timeout');
    Object.assign(error, { refreshtoken: 'rolled-refresh', accesstoken: 'aroll', credentialExpiresAt: 999999 });
    throw error;
  };
  const result = await f.adapter.getFarmCode(f.account.wxid, { sessionId: f.sessionId, owner: 'fixture-owner' });
  assert.equal(result.Success, false);
  assert.equal(result.definitive, false);
  assert.match(result.Message, /稍后重试/);
  assert.doesNotMatch(result.Message, /请重新扫码登录/);
  const pending = f.adapter.peekPendingWxInfo(f.sessionId, f.account.wxid, 'fixture-owner');
  assert.equal(pending.refreshtoken, 'rolled-refresh');
  assert.equal(pending.accesstoken, 'aroll');
  assert.equal(pending.wxCredentialExpiresAt, 999999);
  assert.equal(f.account.refreshtoken, 'old-refresh');
});

test('旧续期先完成，新扫码保存锁内重读最新凭据并仅启动一次', async () => {
  const f = await setup();
  const release = deferred();
  const entered = deferred();
  const renewal = f.adapter.withAccountCredentialLock(f.account.wxid, f.account.id, async () => {
    entered.resolve();
    await release.promise;
    f.account.loginBuffer = 'old-rotated-buffer';
    f.calls.writes.push(f.account.loginBuffer);
  });
  await entered.promise;
  const saving = f.invoke(f.scanBody);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.writes.length, 0);
  // 保存排队期间扫码会话自己发生滚动，保存不能使用锁外旧快照。
  let issueCalls = 0;
  f.behavior.issue = async () => {
    issueCalls += 1;
    if (issueCalls === 1) throw new Error('ManualAuth rejected');
    return 'fixture-new-code';
  };
  assert.equal((await f.adapter.getFarmCode(f.account.wxid, { sessionId: f.sessionId, owner: 'fixture-owner' })).Success, true);
  release.resolve();
  await renewal;
  const response = await saving;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.ok, true);
  assert.deepEqual(f.calls.writes, ['old-rotated-buffer', 'scan-rotated-buffer']);
  assert.equal(f.account.refreshtoken, 'scan-rotated-refresh');
  assert.equal(f.calls.starts, 1);
  assert.equal(f.calls.genericStarts, 0);
  assert.equal(response.body.startup.state, 'submitted');
  assert.deepEqual(f.calls.invalidations, ['scan-rotated-buffer']);
  assert.equal(f.calls.refreshSettings, 1);
  assert.equal(response.body.startup.queued, true);
  assert.deepEqual(f.calls.checkpoints, []);
  assert.deepEqual(f.calls.recoveries, []);
  assert.equal(f.adapter.peekPendingWxInfo(f.sessionId, f.account.wxid, 'fixture-owner'), null);
});

test('离线账号普通改备注或手动编辑不自动启动、不改刷新配置', async () => {
  const f = await setup();
  for (const body of [{ id: f.account.id, name: 'Fixture' }, { id: f.account.id, platform: 'wx', code: 'fixture-code' }]) {
    const response = await f.invoke(body);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.startup.queued, false);
  }
  assert.equal(f.calls.starts, 0);
  assert.equal(f.calls.refreshSettings, 0);
});

test('其他用户不能轮询或消费扫码会话，也不能更新目标账号', async () => {
  const f = await setup();
  const polls = f.calls.poll;
  assert.equal((await f.adapter.checkQR(f.sessionId, 'another-fixture-owner')).Success, false);
  assert.equal(f.calls.poll, polls);
  assert.equal(f.adapter.peekPendingWxInfo(f.sessionId, f.account.wxid, 'another-fixture-owner'), null);
  assert.equal(f.adapter.consumePendingWxInfo(f.sessionId, f.account.wxid, 'another-fixture-owner'), false);
  const code = await f.adapter.getFarmCode(f.account.wxid, { sessionId: f.sessionId, owner: 'another-fixture-owner' });
  assert.equal(code.Success, false);
  assert.equal(f.calls.issue, 0);
  const response = await f.invoke(f.scanBody, 'another-fixture-owner');
  assert.equal(response.statusCode, 403);
  assert.equal(f.calls.writes.length, 0);
  assert.equal(f.calls.starts, 0);
  assert.ok(f.adapter.peekPendingWxInfo(f.sessionId, f.account.wxid, 'fixture-owner'));
});

test('扫码失败阶段只记录固定原因，不记录凭据或身份原文', async () => {
  let handler;
  const events = [];
  const marker = ['private', 'fixture', 'value'].join('-');
  load('controllers/admin-proxy-routes.js', {
    'node-fetch': async () => { throw new Error('Unexpected network'); },
    '../services/wx-login-adapter': { ...require('../src/services/wx-login-adapter'), checkQR: async () => ({ Success: false, Message: `timeout ${marker}` }) },
  }, { process: { env: {} } }).registerAdminProxyRoutes({
    app: { post: (_route, fn) => { handler = fn; } },
    logger: { info() {}, error() {}, warn: (message, meta) => events.push({ message, meta }) },
  });
  const res = { json(value) { this.body = value; }, status() { return this; } };
  await handler({ body: { action: 'checkqr', uuid: marker }, headers: {}, currentUser: { username: marker } }, res);
  assert.equal(res.body.Success, false);
  assert.equal(events.length, 1);
  assert.equal(events[0].meta.reason, 'transport');
  assert.equal(events[0].meta.phase, 'checkqr');
  assert.equal(JSON.stringify(events).includes(marker), false);
});


test('same confirmed scan cannot save or request startup twice, and refused startup is shown as not submitted', async () => {
  const f = await setup();
  f.behavior.startResult = false;
  const responses = await Promise.all([f.invoke(f.scanBody), f.invoke(f.scanBody)]);
  const saved = responses.find(response => response.body.ok);
  assert.ok(saved);
  assert.equal(saved.body.startup.state, 'not_started');
  assert.equal(saved.body.startup.queued, false);
  assert.equal(saved.body.startup.retryAvailable, true);
  assert.equal(saved.body.startup.recoveryQueued, true);
  assert.deepEqual(f.calls.checkpoints, [{ id: f.account.id, generation: 7, stage: 'start_pending' }]);
  assert.deepEqual(f.calls.recoveries, [{ id: f.account.id, reason: 'start_refused' }]);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.starts, 1);
  assert.equal(f.calls.genericStarts, 0);
});

test('interactive scan updates authorization but keeps an explicitly held account offline', async () => {
  const f = await setup();
  f.account.autoLogin = false;
  const response = await f.invoke({ ...f.scanBody, autoLogin: true, username: 'other-fixture-owner' });
  assert.equal(response.body.ok, true);
  assert.equal(response.body.startup.state, 'held_offline');
  assert.equal(response.body.startup.queued, false);
  assert.equal(f.account.autoLogin, false);
  assert.equal(f.account.username, 'fixture-owner');
  assert.equal(f.calls.starts, 0);
  assert.equal(f.calls.refreshSettings, 0);
  assert.deepEqual(f.calls.checkpoints, []);
  assert.deepEqual(f.calls.recoveries, []);
});

test('new panel scan submits the saved Code once for the exact created account', async () => {
  const f = await setup();
  f.behavior.issue = async () => f.newScanBody.code;
  const code = await f.adapter.getFarmCode(f.account.wxid, { sessionId: f.sessionId, owner: f.account.username });
  assert.equal(code.Success, true);
  f.behavior.beforeAccept = () => {
    f.accounts.push({ id: 'unrelated', username: f.account.username, platform: 'qq' });
  };
  const responses = await Promise.all([
    f.invoke({ ...f.newScanBody, username: 'untrusted-owner' }), f.invoke(f.newScanBody),
  ]);
  const saved = responses.find(response => response.body.ok);
  assert.ok(saved);
  assert.equal(f.calls.genericStarts, 0);
  assert.equal(saved.body.startup.state, 'submitted');
  assert.equal(saved.body.startup.queued, true);
  assert.equal(saved.body.startup.accountId, '1');
  assert.equal(saved.body.data.accounts.at(-1).id, 'unrelated');
  assert.equal(responses.filter(response => !response.body.ok).length, 1);
  assert.equal(f.accounts[1].username, f.account.username);
  assert.equal(f.accounts[1].loginBuffer, 'scan-buffer');
  assert.equal(f.calls.writes.length, 1);
  assert.deepEqual(f.calls.accepted, [{ id: '1', owner: f.account.username, wxid: f.account.wxid }]);
  assert.deepEqual(f.calls.refreshIds, ['1']);
  assert.deepEqual(f.calls.savedCode, [['1', f.newScanBody.code, f.accounts[1].credentialGeneration]]);
  assert.equal(f.calls.starts, 1);
  assert.equal(f.calls.issue, 1);
  assert.deepEqual(f.calls.restarts, []);
  assert.deepEqual(f.calls.checkpoints, []);
  assert.deepEqual(f.calls.recoveries, []);
});

for (const [outcome, options] of [
  ['refused', { startResult: false }],
  ['threw', { startError: new Error('fixture startup failed') }],
  ['checkpoint unavailable', { startResult: false, checkpointUnavailable: true }],
  ['recovery declined', { startResult: false, recoveryResult: false }],
]) {
  test(`new scan preserves saved authorization when startup is incomplete (${outcome})`, async () => {
    const f = await setup();
    Object.assign(f.behavior, options);
    const response = await f.invoke(f.newScanBody);
    assert.equal(response.body.ok, true);
    const startup = response.body.startup;
    assert.equal(startup.state, 'not_started');
    assert.equal(startup.accountId, '1');
    assert.equal(startup.queued, false);
    assert.equal(f.accounts[1].loginBuffer, 'scan-buffer');
    assert.equal(f.accounts[1].code, f.newScanBody.code);
    assert.equal(f.calls.writes.length, 1);
    assert.equal(f.calls.starts, 1);
    assert.equal(f.calls.genericStarts, 0);
    assert.equal(f.adapter.peekPendingWxInfo(f.sessionId, f.account.wxid, f.account.username), null);
    assert.equal(startup.retryAvailable, options.checkpointUnavailable ? undefined : true);
    assert.equal(startup.recoveryQueued, options.checkpointUnavailable ? undefined : options.recoveryResult !== false);
    assert.deepEqual(f.calls.checkpoints, options.checkpointUnavailable ? [] : [
      { id: '1', generation: 7, stage: 'start_pending' },
    ]);
    assert.deepEqual(f.calls.recoveries, options.checkpointUnavailable ? [] : [
      { id: '1', reason: 'start_refused' },
    ]);
  });
}

for (const [change, state, mutate] of [
  ['pause', 'held_offline', f => { f.accounts[1].autoLogin = false; }],
  ['delete', 'superseded', f => { f.accounts.splice(1, 1); }],
  ['rebind wxid', 'superseded', f => { f.accounts[1].wxid = 'other-wxid'; }],
  ['rebind owner', 'superseded', f => { f.accounts[1].username = 'other-owner'; }],
  ['switch platform', 'superseded', f => { f.accounts[1].platform = 'qq'; }],
  ['new generation', 'superseded', f => { f.accounts[1].credentialGeneration = 'newer-generation'; }],
  ['replace code', 'superseded', f => { f.accounts[1].code = 'newer-code'; }],
  ['revoke access', 'superseded', f => { f.behavior.accessRevoked = true; }],
  ['concurrent start', 'not_started', f => { f.behavior.running = new Set(['1']); }],
]) {
  for (const stage of ['beforeAccept', 'beforeRefresh']) {
    test(`new scan skips startup and recovery after ${change} during ${stage}`, async () => {
      const f = await setup();
      f.behavior[stage] = () => mutate(f);
      const response = await f.invoke(f.newScanBody);
      assert.equal(response.body.ok, true);
      assert.equal(response.body.startup.state, state);
      assert.equal(response.body.startup.accountId, state === 'superseded' ? undefined : '1');
      assert.equal(response.body.startup.queued, false);
      assert.equal(response.body.startup.retryAvailable, undefined);
      assert.equal(f.calls.writes.length, 1);
      assert.equal(f.calls.genericStarts, 0);
      assert.deepEqual(f.calls.savedCode, []);
      assert.deepEqual(f.calls.restarts, []);
      assert.deepEqual(f.calls.checkpoints, []);
      assert.deepEqual(f.calls.recoveries, []);
    });
  }
}

test('new scan refuses a late recovery checkpoint once another entry has started the account', async () => {
  const f = await setup();
  f.behavior.startResult = false;
  f.behavior.beforeCheckpoint = () => { f.behavior.running = new Set(['1']); };
  const response = await f.invoke(f.newScanBody);
  assert.equal(response.body.startup.state, 'not_started');
  assert.equal(response.body.startup.retryAvailable, undefined);
  assert.equal(f.calls.starts, 1);
  assert.deepEqual(f.calls.checkpoints, []);
  assert.deepEqual(f.calls.recoveries, []);
  assert.deepEqual(f.calls.restarts, []);
});

test('existing running scan still queues a guarded restart without using the offline start path', async () => {
  const f = await setup();
  f.behavior.running = new Set([f.account.id]);
  const response = await f.invoke(f.scanBody);
  assert.equal(response.body.startup.state, 'submitted');
  assert.equal(response.body.startup.queued, true);
  assert.deepEqual(f.calls.restarts, [f.account.id]);
  assert.deepEqual(f.calls.savedCode, []);
  assert.deepEqual(f.calls.recoveries, []);
});

test('ordinary manual and shared binding creation keeps the generic background path', async () => {
  const f = await setup();
  for (const platform of ['wx', 'qq']) {
    const response = await f.invoke({ platform, loginType: 'manual', code: 'manual-code' });
    assert.equal(response.body.ok, true);
    assert.equal(response.body.startup.queued, true);
    assert.equal(response.body.startup.state, undefined);
  }
  const bridge = await f.invoke(
    { platform: 'qq', qq: '12345678', code: 'shared-code' },
    f.account.username,
    { mengkaNtBridge: true },
  );
  assert.equal(bridge.body.ok, true);
  assert.equal(bridge.body.bridge.state, 'created');
  assert.equal(bridge.body.startup.queued, true);
  assert.equal(f.calls.genericStarts, 3);
  assert.deepEqual(f.calls.accepted, []);
  assert.deepEqual(f.calls.savedCode, []);
  assert.deepEqual(f.calls.refreshIds, []);
});

for (const failure of ['fork start IPC', 'fork config IPC', 'fork exit unconfirmed',
  'persistent absent', 'persistent unknown', 'persistent lock held', 'persistent worker replaced']) {
  test(`new scan keeps recovery scoped after real manager failure (${failure})`, async () => {
    const persistent = failure.startsWith('persistent');
    const events = [];
    const replacement = { process: new EventEmitter() };
    const f = await setup(({ accounts, workers }) => {
      const proc = new EventEmitter();
      const readiness = deferred();
      proc.send = msg => {
        events.push(msg.type);
        if (persistent) {
          if (msg.type === 'start') queueMicrotask(() => {
            proc.attachFailed = true;
            proc.emit('error', new Error('fixture attach refused'));
            readiness.resolve(Promise.reject(new Error('fixture attach refused')));
          });
        } else if (msg.type === (failure === 'fork config IPC' ? 'config_sync' : 'start')) {
          throw new Error('fixture IPC refused');
        }
      };
      proc.kill = () => {
        events.push('kill');
        if (failure !== 'fork exit unconfirmed') queueMicrotask(() => proc.emit('exit', 0, null));
      };
      if (persistent) {
        proc.persistentSession = true;
        proc.businessInitialized = false;
        proc.ready = readiness.promise;
        proc.detach = async () => { events.push('detach'); };
      }
      const { createWorkerManager } = load('runtime/worker-manager.js', {
        '../services/scheduler': { createScheduler: () => ({ setIntervalTask() {}, clear() {} }) },
        './session-worker-proxy': { createSessionWorkerProxy: () => proc, replayLifecycle: async () => {} },
        './session-registry': {
          bindingIdentity: acc => acc.wxid,
          connectSession: async () => {
            events.push('discover');
            if (failure === 'persistent worker replaced') workers['1'] = replacement;
            return { state: failure === 'persistent unknown' ? 'unknown' : 'absent', paths: { lock: 'fixture-lock' } };
          },
          lockIsHeld: () => failure === 'persistent lock held',
        },
      });
      return createWorkerManager({ workers, runtimeMode: persistent ? 'persistent' : 'fork',
        store: { ensureAccountSessionMetadata: id => accounts.find(value => value.id === id) },
        getAccounts: () => ({ accounts }), fork: () => proc,
        processRef: { env: {} }, mainEntryPath: __filename,
        globalLogs: [], log() {}, addAccountLog() {}, buildConfigSnapshotForAccount: () => ({}),
      });
    });
    const response = await f.invoke(f.newScanBody);
    const absent = ['fork start IPC', 'fork config IPC', 'persistent absent'].includes(failure);
    const replaced = failure === 'persistent worker replaced';
    assert.equal(response.body.ok, true);
    assert.equal(response.body.startup.state, 'not_started');
    assert.equal(response.body.startup.queued, false);
    assert.equal(response.body.startup.accountId, '1');
    assert.equal(response.body.startup.statusCheckRequired, !absent && !replaced ? true : undefined);
    assert.equal(response.body.startup.retryAvailable, absent ? true : undefined);
    assert.equal(response.body.startup.recoveryQueued, absent ? true : undefined);
    assert.deepEqual(f.calls.checkpoints, replaced ? [] : [{ id: '1', generation: 7, stage: 'start_pending' }]);
    assert.deepEqual(f.calls.recoveries, absent ? [{ id: '1', reason: 'start_refused' }] : []);
    assert.equal(f.calls.writes.length, 1);
    assert.equal(f.calls.genericStarts, 0);
    assert.deepEqual(f.calls.restarts, []);
    assert.equal(events.filter(event => event === 'start').length, 1);
    assert.equal(events.includes('kill'), !persistent);
    assert.equal(events.includes('discover'), persistent);
    assert.equal(events.includes('detach'), failure === 'persistent absent');
    if (absent) assert.equal(f.workers['1'], undefined);
    else if (replaced) assert.ok(f.workers['1'] === replacement, 'the competing worker keeps ownership');
    else assert.ok(f.workers['1']);
  });
}

test('每次扫码先注册独立会话，完成后主动关闭，断线、超时与迟到响应都不放行', async () => {
  const { registerQrSession } = require('../src/services/wx-login/qr-registration');
  const ids = new Set();
  for (const event of ['pong', 'pong', 'close', 'error', 'timeout', 'early']) {
    const socket = new EventEmitter();
    let sent;
    let stops = 0;
    socket.terminate = () => { stops++; };
    socket.ping = (body) => { sent = JSON.parse(body); };
    const next = registerQrSession({ connect(url) {
      assert.equal(new URL(url).hostname, 'yybadaccessuse.3g.qq.com');
      return socket;
    }, timeoutMs: event === 'timeout' ? 8 : 1000 });
    if (event === 'early') socket.emit('pong');
    socket.emit('open');
    if (event !== 'timeout' && event !== 'early') socket.emit(event);
    if (event === 'pong') {
      const registration = await next;
      const id = registration.guid;
      assert.equal(stops, 0);
      registration.release();
      registration.release();
      assert.match(id, /^[a-f0-9]{32}$/);
      assert.deepEqual(sent, { guid: id, type: 2 });
      ids.add(id);
    } else {
      await assert.rejects(next, error => error.wxStage === 'qr_registration');
    }
    socket.emit('pong');
    assert.equal(stops, 1);
  }
  assert.equal(ids.size, 2);
});

test('游戏版本切换不修改微信扫码链接或回调，注册会话与 Cookie 保持隔离', async t => {
  const runtime = require('../src/config/config');
  const { platformVersion } = require('../src/runtime/client-runtime-version');
  const original = { ...runtime.CONFIG };
  t.after(() => Object.assign(runtime.CONFIG, original));
  runtime.updateRuntimeConfig({ platform: 'wx', clientVersion: '1.18.1.14_20261210' });
  const guid = 'b'.repeat(32);
  const phases = [];
  const svc = new (load('services/wx-login/service.js', {
    './qr-registration': { async registerQrSession() { phases.push('register'); return { guid, active: () => true, async check() { phases.push('pong'); }, release() {} }; } },
  }, { fetch: async (url, { headers }) => {
    const { pathname, searchParams } = new URL(url);
    phases.push(pathname);
    const address = new URL(url);
    assert.equal(address.protocol, 'https:');
    assert.ok(!address.href.includes(runtime.CONFIG.clientVersion));
    if (pathname === '/connect/qrconnect') {
      assert.equal(address.hostname, 'open.weixin.qq.com');
      // A valid QR for another application would still render and poll.
      assert.deepEqual([...searchParams.keys()].sort(), [
        'appid', 'fast_login', 'redirect_uri', 'response_type', 'scope', 'self_redirect', 'state',
      ]);
      assert.equal(searchParams.get('appid'), 'wxd44977328b36e647');
      assert.equal(searchParams.get('fast_login'), '1');
      assert.equal(searchParams.get('self_redirect'), 'true');
      const callback = new URL(searchParams.get('redirect_uri'));
      assert.equal(callback.protocol, 'https:');
      assert.equal(callback.hostname, 'yybadaccess.3g.qq.com');
      assert.equal(callback.port, '');
      assert.equal(callback.username + callback.password + callback.hash, '');
      assert.equal(callback.pathname, '/pc_yyb/pcyyb_oauth');
      assert.deepEqual([...callback.searchParams], [['login_type', 'WX']]);
      assert.equal(searchParams.get('response_type'), 'code');
      assert.equal(searchParams.get('scope'), 'snsapi_login,snsapi_runtime_pcsdk');
      assert.equal(searchParams.get('state'), guid);
      return reply('/connect/qrcode/fixture-image', 200, ['wx=private-cookie']);
    }
    if (pathname === '/connect/qrcode/fixture-image') {
      assert.equal(address.hostname, 'open.weixin.qq.com');
      assert.equal(address.search, '');
      return reply('image');
    }
    if (pathname === '/connect/l/qrconnect') {
      assert.equal(address.hostname, 'long.open.weixin.qq.com');
      assert.equal(searchParams.get('uuid'), 'fixture-image');
    }
    if (pathname === '/connect/l/qrconnect') return new Response('window.wx_errcode=405;window.wx_code="fixture";');
    if (pathname.endsWith('/pcyyb_oauth')) {
      assert.equal(headers.get('Cookie'), `guid=${guid}`);
      assert.equal(headers.get('Ual-Access-Guid'), guid);
      assert.match(headers.get('User-Agent'), /^YYBAppClient\//);
      assert.equal(new URL(headers.get('Referer')).hostname, 'open.weixin.qq.com');
      assert.equal(searchParams.get('state'), guid);
      assert.equal(searchParams.get('code'), 'fixture');
      return reply({}, 302, ['openid="fresh"', 'accesstoken="fresh"']);
    }
    assert.equal(headers.get('Cookie').includes('wx='), false);
    return reply({ code: 0, ext_info: { list_s: { login_buffer: { value: ['fixture-buffer'] } } } });
  } }).WxLoginService)();
  const { session } = await svc.createQrSession();
  runtime.updateRuntimeConfig({ clientVersion: platformVersion('wx') });
  assert.equal(await svc.poll(session), 'authorized');
  runtime.updateRuntimeConfig({ platform: 'qq', clientVersion: platformVersion('qq') });
  assert.equal((await svc.confirm(session)).openid, 'fresh');
  assert.equal(await svc.poll(session), 'authorized');
  assert.equal(session.oauthCode, undefined);
  assert.deepEqual(phases, ['register', '/connect/qrconnect', '/connect/qrcode/fixture-image',
    '/connect/l/qrconnect', 'pong', '/pc_yyb/pcyyb_oauth', '/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth']);
  svc.destroy(session);
  assert.equal(session.guid, undefined);
});

test('未注册扫码会话不发回调，回调拒绝时只保留状态和数字业务码', async () => {
  let callbackCount = 0;
  const svc = service(async () => {
    callbackCount++;
    return reply({ code: -107, msg: 'private-fixture' }, 403);
  });
  await assert.rejects(svc.confirm({ cookies: new Map(), oauthCode: 'fixture' }), /重新获取二维码/);
  assert.equal(callbackCount, 0);
  await assert.rejects(svc.confirm({ cookies: new Map(), oauthCode: 'fixture', guid: 'c'.repeat(32) }),
    e => e.upstreamCode === -107 && e.wxCode === 403 && !e.message.includes('private-fixture'));
  assert.equal(callbackCount, 1);
});

test('同二维码并发检查只产生一次轮询与兑换，取消后不再使用迟到的授权', async () => {
  for (const cancel of [false, true]) {
    let polls = 0;
    let confirms = 0;
    const gate = deferred();
    class Fake {
      async createQrSession() { return { session: {}, qr: Buffer.from('fixture') }; }
      async poll() { polls++; await gate.promise; return 'authorized'; }
      async confirm(s) { confirms++; s.loginBuffer = 'fixture'; return { openid: 'fixture' }; }
      async fetchUserInfo() { return {}; }
    }
    const adapter = load('services/wx-login-adapter.js', {
      './wx-login/service': { WxLoginService: Fake },
      './logger': { createModuleLogger: () => ({ warn() {} }) },
      '../models/store': {},
    });
    const { Data: { Uuid: id } } = await adapter.getQRCode('fixture');
    const pending = Promise.all([adapter.checkQR(id, 'fixture'), adapter.checkQR(id, 'fixture')]);
    assert.equal(polls, 1);
    if (cancel) adapter.cancelWxSession(id, 'fixture');
    gate.resolve();
    assert.equal((await pending).every(item => item.Success === !cancel), true);
    assert.equal((await adapter.checkQR(id, 'fixture')).Success, !cancel);
    assert.equal(confirms, cancel ? 0 : 1);
    assert.equal(polls, 1);
  }
});

test('a delayed phone confirmation uses the original live registration and retires it at callback completion', async () => {
  for (const mode of ['ok', 'rejected', 'network', 'closed', 'cancel', 'image', 'expired']) {
    const socket = new EventEmitter();
    let ended = 0;
    let callbacks = 0;
    let exchanges = 0;
    let polls = 0;
    let clock = 1000;
    const closed = () => { socket.readyState = 3; socket.emit('close'); };
    socket.terminate = () => { ended++; closed(); };
    socket.ping = () => queueMicrotask(() => socket.emit('pong'));
    function connect() {
      queueMicrotask(() => { socket.readyState = 1; socket.emit('open'); });
      return socket;
    }
    const { registerQrSession } = require('../src/services/wx-login/qr-registration');
    const wx = load('services/wx-login/service.js', {
      './qr-registration': { registerQrSession: () => registerQrSession({ connect }) },
    }, { fetch: async url => {
      const { pathname } = new URL(url);
      if (pathname === '/connect/qrconnect') {
        assert.equal(ended, 0, 'the registration must not be dropped before QR display');
        return reply('/connect/qrcode/test-image');
      }
      if (pathname === '/connect/qrcode/test-image') return reply('image', mode === 'image' ? 503 : 200);
      if (pathname === '/connect/l/qrconnect') return new Response(++polls === 1
        ? 'window.wx_errcode=404;' : 'window.wx_errcode=405;window.wx_code="one-use";');
      if (pathname.endsWith('/pcyyb_oauth')) {
        callbacks++;
        assert.equal(ended, 0);
        if (mode === 'network') throw new Error('connection interrupted');
        if (mode === 'rejected') return reply({ code: -107 }, 403);
        return reply({}, 302, ['openid', 'accesstoken'].map(name => name + '=' + require('node:crypto').randomUUID()));
      }
      if (pathname.endsWith('_auth')) {
        exchanges++;
        assert.equal(ended, 1);
        return reply({ code: 0, ext_info: { list_s: { login_buffer: { value: ['fixture'] } } } });
      }
      return reply({});
    } });
    const adapter = load('services/wx-login-adapter.js', {
      './wx-login/service': wx, './logger': { createModuleLogger: () => ({ warn() {} }) }, '../models/store': {},
    }, { Date: { now: () => clock } });
    const result = await adapter.getQRCode('user');
    assert.equal(result.Success, mode !== 'image', result.Message);
    if (mode === 'image') { assert.equal(ended, 1); continue; }
    const id = result.Data.Uuid;
    const check = () => adapter.checkQR(id, 'user');
    assert.equal((await check()).Data.status, 1);
    assert.equal(adapter.cancelWxSession(id, 'another'), false);
    clock += mode === 'expired' ? 301000 : 60000;
    if (mode === 'closed') closed();
    if (mode === 'cancel') assert.equal(adapter.cancelWxSession(id, 'user'), true);
    const pair = await Promise.all([check(), check()]);
    assert.ok(pair.every(r => r.Success === (mode === 'ok')));
    if (mode === 'rejected') assert.match(pair[0].Message, /HTTP 403/);
    await check();
    assert.equal(callbacks, ['ok', 'rejected', 'network'].includes(mode) ? 1 : 0);
    assert.equal(exchanges, mode === 'ok' ? 1 : 0);
    assert.equal(ended, mode === 'closed' ? 0 : 1);
  }
});

test('微信 HTTP 403 按实际阶段计入运行反馈，拒绝后不改账号，后续正常续期可恢复', async () => {
  const { randomUUID } = require('node:crypto');
  const renewed = { accessToken: randomUUID(), refreshToken: randomUUID() };
  const incidents = [];
  const account = { id: 'one', wxid: 'wx', platform: 'wx', username: 'owner', credentialGeneration: 'generation',
    loginBuffer: 'prior', accesstoken: randomUUID(), refreshtoken: randomUUID() };
  const original = { ...account };
  const logs = [];
  const logger = {
    info() {},
    warn(_message, meta) { logs.push(meta); },
  };
  let failure = 'oauth_callback';
  let callbacks = 0;
  const serviceModule = load('services/wx-login/service.js', {}, { fetch: async url => {
    const pathname = new URL(url).pathname;
    const stage = pathname.endsWith('pcyyb_oauth') ? 'oauth_callback'
      : pathname.endsWith('refresh_token_auth') ? 'refresh_token' : 'login_buffer';
    if (stage === 'oauth_callback') callbacks++;
    if (stage === failure) return reply({ code: -107, msg: 'private-response' }, 403);
    if (stage === 'refresh_token') return reply({ code: 0, userInfo: renewed });
    return reply({ code: 0, ext_info: { list_s: { login_buffer: { value: ['next'] } } } });
  } });
  class Scan extends serviceModule.WxLoginService {
    async createQrSession() {
      return { session: { guid: 'a'.repeat(32), cookies: new Map(), oauthCode: 'one-use' }, qr: Buffer.from('image') };
    }
  }
  const adapter = load('services/wx-login-adapter.js', {
    './wx-login/service': { WxLoginService: Scan },
    './evolution-issue-inbox': { recordRuntimeIssue: (...args) => incidents.push(args) },
    './logger': { createModuleLogger: () => logger },
    '../models/store': { getAccounts: () => [account], addOrUpdateAccount: data => Object.assign(account, data) },
  });
  const id = (await adapter.getQRCode('owner')).Data.Uuid;
  const res = await adapter.checkQR(id, 'owner');
  assert.equal(res.definitive, true); // This QR is spent, the existing account is untouched.
  assert.match(res.Message, /HTTP 403/);
  assert.equal((await adapter.checkQR(id, 'owner')).Success, false);
  assert.equal(callbacks, 1);
  assert.deepEqual(account, original);
  for (failure of ['refresh_token', 'login_buffer']) {
    const result = await adapter.keepWxCredentialAlive(account);
    assert.equal(result.Success, false);
    assert.equal(result.definitive, false);
    assert.match(result.Message, /HTTP 403/);
    assert.doesNotMatch(result.Message, /REDACTED|私密|private-response|重新扫码/);
    assert.equal(account.loginBuffer, original.loginBuffer);
    if (failure === 'refresh_token') assert.deepEqual(account, original);
    else assert.equal(account.refreshtoken, renewed.refreshToken);
  }
  assert.deepEqual(logs.map(meta => [meta.stage, meta.httpStatus]),
    [['oauth_callback', 403], ['refresh_token', 403], ['login_buffer', 403]]);
  assert.doesNotMatch(JSON.stringify(logs), /private-response|one-use|owner/);
  for (const value of [original.accesstoken, original.refreshtoken, ...Object.values(renewed)])
    assert.equal(JSON.stringify(logs).includes(value), false);
  failure = '';
  assert.equal((await adapter.keepWxCredentialAlive(account)).Success, true);
  assert.equal(account.loginBuffer, 'next');
  assert.deepEqual(incidents, ['callback', 'refresh', 'buffer'].map(stage => [`wx_login_${stage}_http_403`, 'error']));
});
