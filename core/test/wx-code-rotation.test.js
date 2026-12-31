const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const scanRefresh = 'scan-refresh';
const scanAccess = 'scan-access';

function fixture({ failSave = false, refreshError, refreshResult, scanCode, issueCode } = {}) {
  let stored = { id: 'fixture-account', wxid: 'fixture-openid', loginBuffer: 'old-buffer',
    platform: 'wx', autoLogin: true, credentialGeneration: 'fixture-original',
    refreshtoken: 'old-refresh', accesstoken: 'aold' };
  const calls = { buffers: [], refresh: 0, saves: [], logs: [] };
  let failNewCode = true;
  class Service {
    async createQrSession() {
      return { session: { loginBuffer: 'scan-buffer', refreshtoken: scanRefresh, accesstoken: scanAccess },
        qr: Buffer.from('fixture-image') };
    }
    async poll() { return 'authorized'; }
    async confirm() { return { openid: stored.wxid }; }
    async fetchUserInfo() { return {}; }
    async issueCode({ loginBuffer }, appId, isCurrent) {
      calls.buffers.push(loginBuffer);
      if (issueCode) return issueCode(loginBuffer, isCurrent);
      if (loginBuffer === 'scan-buffer') return scanCode();
      if (loginBuffer === 'old-buffer') throw new Error('ManualAuth rejected');
      if (failNewCode) throw new Error('socket read timeout');
      return 'fixture-code';
    }
    async refreshLoginBuffer({ refreshtoken }, options) {
      calls.refresh += 1;
      assert.equal(refreshtoken, 'old-refresh');
      if (refreshError) throw refreshError;
      if (refreshResult) return refreshResult(options);
      return { loginBuffer: 'new-buffer', refreshtoken: 'new-refresh', accesstoken: 'anew',
        credentialExpiresIn: 7200, credentialExpiresAt: Date.now() + 7200000, refreshTokenRotated: true };
    }
  }
  const modules = {
    'node:crypto': require('node:crypto'),
    './logger': { createModuleLogger: () => ({ info: (...args) => calls.logs.push(args),
      warn: (...args) => calls.logs.push(args) }) },
    './wx-login/service': { WxLoginService: Service },
    '../models/store': {
      getAccounts: () => ({ accounts: [{ ...stored }] }),
      addOrUpdateAccount: patch => {
        calls.saves.push(patch);
        if (failSave) throw new Error('fixture-private-path/new-refresh');
        stored = { ...stored, ...patch };
      },
    },
  };
  const filename = path.join(__dirname, '../src/services/wx-login-adapter.js');
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, Error, Buffer, setTimeout, clearTimeout,
    require: name => { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
  }, { filename });
  return { calls, adapter: module.exports, read: () => stored, recover: () => { failNewCode = false; },
    definitive: module.exports.isDefinitiveWxCredentialError,
    run: () => module.exports.getFarmCode(stored.wxid, { accountId: stored.id }),
    keep: options => module.exports.keepWxCredentialAlive(stored, options),
    patch: fields => { stored = { ...stored, ...fields }; } };
}

test('scan exchange shares a pending request only for the confirmed owner, session and intent', async () => {
  const finish = [];
  const { adapter, calls } = fixture({ scanCode: () => new Promise(resolve => finish.push(resolve)) });
  const owner = 'fixture-owner';
  const openid = 'fixture-openid';
  const qr = await adapter.getQRCode(owner);
  const sessionId = qr.Data.Uuid;
  assert.equal((await adapter.getFarmCode(openid, { sessionId, owner })).Success, false);
  await adapter.checkQR(sessionId, owner);
  const options = { sessionId, owner, intentKey: 'fixture-first' };
  const one = adapter.getFarmCode(openid, options);
  const same = adapter.getFarmCode(openid, options);
  const next = adapter.getFarmCode(openid, { ...options, intentKey: 'fixture-second' });
  assert.equal((await adapter.getFarmCode(openid, { ...options, owner: 'fixture-other' })).Success, false);
  assert.equal(calls.buffers.length, 2);
  finish[0]('fixture-code-one');
  finish[1]('fixture-code-two');
  assert.equal((await one).Data.code, 'fixture-code-one');
  assert.equal((await same).Data.code, 'fixture-code-one');
  assert.equal((await next).Data.code, 'fixture-code-two');
});

test('paused or withdrawn keepalive does not start credential transport', async () => {
  const f = fixture();
  assert.equal((await f.keep({ shouldStart: () => false })).superseded, true);
  f.patch({ autoLogin: false });
  assert.equal((await f.keep()).superseded, true);
  assert.equal(f.calls.refresh, 0);
  assert.deepEqual(f.calls.saves, []);
});

test('a pause or authorization change while awaiting the buffer stops late credential writes', async () => {
  for (const change of [{ autoLogin: false }, { credentialGeneration: 'fixture-replaced' }]) {
    let finish;
    let began;
    const reached = new Promise(resolve => { began = resolve; });
    const f = fixture({ refreshResult: options => {
      began(options);
      return new Promise(resolve => { finish = resolve; });
    } });
    const running = f.keep();
    const options = await reached;
    f.patch(change);
    finish({ loginBuffer: 'late-buffer', refreshtoken: 'fixture-late-refresh' });
    assert.equal((await running).superseded, true);
    assert.equal(options.shouldContinue(), false);
    assert.equal(f.read().loginBuffer, 'old-buffer');
    assert.deepEqual(f.calls.saves, []);
  }
});

test('same-authorization token rotation may finish its checkpoint while a pause stops the next buffer step', async () => {
  const checkpointRefresh = 'checkpoint-refresh';
  const checkpointAccess = 'checkpoint-access';
  let f;
  f = fixture({ refreshResult: async options => {
    f.patch({ autoLogin: false });
    await options.onCredentialsRefreshed({ refreshtoken: checkpointRefresh, accesstoken: checkpointAccess });
    assert.equal(options.shouldContinue(), false);
    return { loginBuffer: 'late-buffer', refreshtoken: checkpointRefresh };
  } });
  assert.equal((await f.keep()).superseded, true);
  assert.equal(f.read().refreshtoken, checkpointRefresh);
  assert.equal(f.read().loginBuffer, 'old-buffer');
  assert.equal(f.calls.saves.length, 1);
});

test('续期成功后换 Code 超时仍落盘完整新凭据，重试直接复用新 buffer', async () => {
  const f = fixture();
  assert.equal((await f.run()).Success, false);
  assert.equal(f.read().refreshtoken, 'new-refresh');
  assert.equal(f.read().accesstoken, 'anew');
  assert.equal(f.read().loginBuffer, 'new-buffer');
  assert.equal(f.read().wxCredentialExpiresIn, 7200);
  assert.ok(f.read().wxCredentialLastSuccessAt > 0);
  f.recover();
  assert.equal((await f.run()).Success, true);
  assert.equal(f.calls.refresh, 1);
  assert.deepEqual(f.calls.buffers, ['old-buffer', 'new-buffer', 'new-buffer']);
});

test('结构异常和 HTTP 错误不是授权撤销，明确凭据错误仍需重新授权', () => {
  const f = fixture();
  for (const message of ['WeChat token refresh failed: code=500 msg=invalid response',
    'WeChat token refresh failed: HTTP 503', 'login buffer refresh failed: invalid JSON',
    'Unable to obtain WeChat login buffer (HTTP 401)', 'fixture transport timeout']) {
    assert.equal(f.definitive(message), false, message);
  }
  for (const message of ['code=40188', 'code=40030', 'code=42007',
    'RefreshToken empty token code=-109', 'WeChat refresh_token failed: code=-109 credential response rejected',
    'refresh token expired', 'invalid refresh_token',
    '微信授权范围已失效', '凭证已失效']) {
    assert.equal(f.definitive(message), true, message);
  }
});

test('续期阶段诊断只记录白名单阶段、整数错误码和是否已刷新', async () => {
  const error = Object.assign(new Error('fixture transport timeout'), {
    wxStage: 'login_buffer', wxCode: 40188, tokenRefreshSucceeded: true,
    refreshtoken: 'fixture-private-refresh', accesstoken: 'afail',
  });
  const f = fixture({ refreshError: error });
  await f.run();
  const diagnostic = f.calls.logs[0][1];
  assert.equal(diagnostic.stage, 'login_buffer');
  assert.equal(diagnostic.upstreamStatus, 40188);
  assert.equal(diagnostic.refreshStageCompleted, true);
  assert.doesNotMatch(JSON.stringify(f.calls.logs), /fixture-private/);
  const unsafe = fixture({ refreshError: Object.assign(new Error('fixture transport timeout'), {
    wxStage: 'fixture-private-stage', wxCode: 'fixture-private-code', tokenRefreshSucceeded: 'fixture-private-value',
  }) });
  await unsafe.run();
  assert.equal(unsafe.calls.logs[0][1].stage, 'unknown');
  assert.equal(unsafe.calls.logs[0][1].upstreamStatus, null);
  assert.equal(unsafe.calls.logs[0][1].refreshStageCompleted, false);
  assert.doesNotMatch(JSON.stringify(unsafe.calls.logs), /fixture-private/);
});

test('新凭据落盘失败时不继续申请 Code、不返回成功或泄露存储异常', async () => {
  const f = fixture({ failSave: true });
  f.recover();
  const result = await f.run();
  assert.equal(result.Success, false);
  assert.match(result.Message, /凭据保存失败/);
  assert.deepEqual(f.calls.buffers, ['old-buffer']);
  assert.doesNotMatch(JSON.stringify([result, f.calls.logs]), /fixture-private-path|new-refresh/);
});

function discoveryError(fields = {}) {
  const privateValue = 'fixture-private-value';
  return Object.assign(new Error('ManualAuth rejected: fixture-private-address code=40188'), {
    wxStage: 'node_discovery', discoveryKind: 'short', discoveryFailure: 'http_status', httpStatus: 403,
    refreshtoken: privateValue, accesstoken: privateValue,
    ...fields,
  });
}

function assertDiscoveryFailure(f, result, diagnostic) {
  assert.equal(result.Success, false);
  assert.equal(result.definitive, false);
  assert.equal(f.definitive(result.Message), false);
  if (diagnostic.httpStatus === null) {
    assert.equal(result.Message, diagnostic.failure === 'unsupported_proxy'
      ? '微信登录节点查询需要 HTTP 或 HTTPS 代理，请检查服务的代理设置'
      : '获取 Code 失败，微信登录节点发现遇到网络问题，请稍后重试');
    assert.equal(result.wxStage, 'node_discovery');
    assert.equal(result.wxFailure, diagnostic.failure);
    assert.equal(Object.hasOwn(result, 'httpStatus'), false);
  } else {
    assert.equal(result.Message, diagnostic.httpStatus === 403
      ? '微信登录节点查询被拒绝（HTTP 403）'
      : `微信登录节点查询失败（HTTP ${diagnostic.httpStatus}）`);
    assert.equal(result.wxStage, 'node_discovery');
    assert.equal(result.httpStatus, diagnostic.httpStatus);
  }
  assert.equal(f.calls.logs.length, 1);
  assert.deepEqual(structuredClone(f.calls.logs[0][1]), { stage: 'node_discovery', ...diagnostic });
  assert.doesNotMatch(JSON.stringify([result, f.calls.logs]), /fixture-private|40188|ManualAuth/);
}

test('账号换 Code 发现被拒绝后保留凭据且不刷新，下次可继续换 Code', async () => {
  let unavailable = true;
  const f = fixture({ issueCode: () => {
    if (unavailable) throw discoveryError();
    return 'fixture-code';
  } });
  const before = { ...f.read() };
  assertDiscoveryFailure(f, await f.run(), {
    kind: 'short', failure: 'http_status', httpStatus: 403, refreshStageCompleted: false,
  });
  assert.deepEqual(f.read(), before);
  assert.deepEqual(f.calls.saves, []);
  unavailable = false;
  assert.equal((await f.run()).Data.code, 'fixture-code');
  assert.equal(f.calls.refresh, 0);
  assert.deepEqual(f.calls.buffers, ['old-buffer', 'old-buffer']);
});

for (const [name, fields, diagnostic] of [
  ['HTTP 403', {}, { kind: 'short', failure: 'http_status', httpStatus: 403 }],
  ['HTTP 503', { httpStatus: 503 }, { kind: 'short', failure: 'http_status', httpStatus: 503 }],
  ['不支持的代理', { discoveryFailure: 'unsupported_proxy', httpStatus: undefined },
    { kind: 'short', failure: 'unsupported_proxy', httpStatus: null }],
  ['网络中断', { discoveryFailure: 'transient_network', httpStatus: undefined },
    { kind: 'short', failure: 'transient_network', httpStatus: null }],
  ['非法状态', { discoveryKind: 'fixture-private-direction', httpStatus: 40188 },
    { kind: 'unknown', failure: 'http_status', httpStatus: null }],
  ['未知诊断', { discoveryKind: 'fixture-private-direction', discoveryFailure: 'fixture-private-failure', httpStatus: 403 },
    { kind: 'unknown', failure: 'unknown', httpStatus: null }],
]) {
  test(`扫码换 Code 遇到${name}后保留已确认会话并可继续换 Code`, async () => {
    let unavailable = true;
    const f = fixture({ issueCode: () => {
      if (unavailable) throw discoveryError(fields);
      return 'fixture-code';
    } });
    const owner = 'fixture-owner';
    const openid = f.read().wxid;
    const sessionId = (await f.adapter.getQRCode(owner)).Data.Uuid;
    assert.equal((await f.adapter.checkQR(sessionId, owner)).Success, true);
    const options = { sessionId, owner };
    const pending = () => f.adapter.peekPendingWxInfo(sessionId, openid, owner);
    const before = pending();
    assert.equal(before.loginBuffer, 'scan-buffer');
    assert.equal(before.refreshtoken, scanRefresh);
    assert.equal(before.accesstoken, scanAccess);
    assertDiscoveryFailure(f, await f.adapter.getFarmCode(openid, options), {
      ...diagnostic, refreshStageCompleted: false,
    });
    assert.deepEqual(pending(), before);
    unavailable = false;
    assert.equal((await f.adapter.getFarmCode(openid, options)).Data.code, 'fixture-code');
    assert.equal(f.calls.refresh, 0);
    assert.deepEqual(f.calls.saves, []);
    assert.deepEqual(f.calls.buffers, ['scan-buffer', 'scan-buffer']);
  });
}

test('已轮换的账号凭据在后续发现超时后仍保留，下次换 Code 不再刷新', async () => {
  let unavailable = true;
  const f = fixture({ issueCode: loginBuffer => {
    if (loginBuffer === 'old-buffer') throw new Error('ManualAuth rejected');
    if (unavailable) throw discoveryError({ discoveryKind: 'long', discoveryFailure: 'timeout' });
    return 'fixture-code';
  } });
  assertDiscoveryFailure(f, await f.run(), {
    kind: 'long', failure: 'timeout', httpStatus: null, refreshStageCompleted: true,
  });
  assert.equal(f.read().loginBuffer, 'new-buffer');
  assert.equal(f.read().refreshtoken, 'new-refresh');
  assert.equal(f.read().accesstoken, 'anew');
  assert.equal(f.calls.saves.length, 1);
  unavailable = false;
  assert.equal((await f.run()).Data.code, 'fixture-code');
  assert.equal(f.calls.refresh, 1);
  assert.deepEqual(f.calls.buffers, ['old-buffer', 'new-buffer', 'new-buffer']);
});

test('扫码、手动和自动取码共用同一意图的在途请求，取消后不再继续连接或保存', async () => {
  for (const intentKey of ['browser-scan', 'manual', 'auto']) {
    let guard;
    let finish;
    let began;
    let current = true;
    const reached = new Promise(resolve => { began = resolve; });
    const f = fixture({ issueCode: (_, isCurrent) => {
      guard = isCurrent;
      began();
      return new Promise(resolve => { finish = resolve; });
    } });
    const owner = 'fixture-owner';
    const options = { intentKey };
    if (intentKey === 'browser-scan') {
      options.owner = owner;
      options.sessionId = (await f.adapter.getQRCode(owner)).Data.Uuid;
      await f.adapter.checkQR(options.sessionId, owner);
    } else {
      options.guard = () => current;
      options.accountId = f.read().id;
    }
    const requests = Array.from({ length: 8 }, () => f.adapter.getFarmCode(f.read().wxid, options));
    await reached;
    assert.equal(f.calls.buffers.length, 1);
    assert.equal(guard(), true);
    if (options.sessionId) assert.equal(f.adapter.cancelWxSession(options.sessionId, owner), true);
    else current = false;
    assert.equal(guard(), false);
    finish('late-code');
    const results = await Promise.all(requests);
    assert.ok(results.every(result => result.superseded && !result.Success && !result.Data));
    assert.equal(f.calls.refresh, 0);
    assert.deepEqual(f.calls.saves, []);
  }
});

test('取码连接异常不触发凭据刷新，续期后中断仍保留已落盘的凭据', async () => {
  for (const [wxStage, wxFailure, status] of [
    ['long_link', 'timeout'], ['short_link', 'network'], ['manual_auth', 'unconfirmed'],
    ['code_exchange', 'unconfirmed'], ['code_exchange', 'http_status', 403], ['code_exchange', 'http_status', 503],
    ['long_link', 'fixture-private-reason', 40188],
  ]) {
    for (const rotate of [false, true]) {
      const f = fixture({ issueCode: buffer => {
        if (rotate && buffer === 'old-buffer') throw new Error('ManualAuth rejected');
        throw Object.assign(new Error('ManualAuth rejected: fixture-private-address code=40188'), {
          wxStage, wxFailure, httpStatus: status, refreshtoken: 'fixture-private-refresh',
        });
      } });
      const result = await f.run();
      assert.equal(result.Success, false);
      assert.equal(result.definitive, false);
      assert.equal(result.wxStage, wxStage);
      assert.equal(result.wxFailure, status === 40188 ? 'unknown' : wxFailure);
      assert.equal(result.httpStatus, status === 40188 ? undefined : status);
      assert.equal(f.definitive(result.Message), false);
      assert.equal(f.calls.logs.length, 1);
      assert.equal(f.calls.logs[0][1].refreshStageCompleted, rotate);
      assert.doesNotMatch(JSON.stringify([result, f.calls.logs]), /fixture-private|40188|ManualAuth/);
      assert.equal(f.calls.refresh, Number(rotate));
      assert.equal(f.calls.buffers.length, rotate ? 2 : 1);
      assert.equal(f.read().loginBuffer, rotate ? 'new-buffer' : 'old-buffer');
    }
  }
});
