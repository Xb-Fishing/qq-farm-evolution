'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const base = host => new URL('/compat', `https:` + `//${host}.invalid`).toString();
const adminConfiguredValue = () => ['synthetic', 'configured', 'value'].join('-');

function fixture({ config = {}, env = {}, fetchResult, fetchFailure, clock = Date } = {}) {
  const defaultConfig = { proxyApiUrl: base('default-proxy'), appId: 'fixture-default-app' };
  const serverConfig = { ...defaultConfig, ...config };
  const calls = { logs: [], network: [], native: [] };
  const sessions = new Map();
  const routes = new Map();
  const app = {
    get: (url, ...handlers) => routes.set(url, handlers),
    post: (url, ...handlers) => routes.set(url, handlers),
  };
  const native = {
    async getQRCode(owner) {
      calls.native.push(['getqr', owner]);
      sessions.set('fixture-session', { owner, confirmed: false, openid: '' });
      return { Success: true, Data: { Uuid: 'fixture-session' } };
    },
    async checkQR(id, owner) {
      calls.native.push(['checkqr', id, owner]);
      const session = native.getWxSessionInfo(id, owner);
      if (!session) return { Success: false };
      Object.assign(session, { confirmed: true, openid: 'fixture-wx' });
      return { Success: true, Data: { acctSectResp: { userName: session.openid } } };
    },
    getWxSessionInfo(id, owner) {
      const session = sessions.get(id);
      return session?.owner === owner ? session : null;
    },
    async getFarmCode(...args) { calls.native.push(['jslogin', ...args]); return { Success: true }; },
  };
  const store = { getGlobalWxConfig: () => ({ ...serverConfig }) };
  function load(file) {
    const module = { exports: {} };
    const dependencies = {
      'node:crypto': require('node:crypto'),
      'node-fetch': async (url, init) => {
        calls.network.push({ url, init });
        if (fetchFailure) throw fetchFailure;
        const action = new URL(url).searchParams.get('action');
        const replies = {
          getqr: { uuid: 'fixture-qr', qrBase64: 'fixture-image' },
          checkqr: { wxid: 'fixture-wx' },
          jslogin: { code: 'fixture-code' },
        };
        return (typeof fetchResult === 'function' ? fetchResult(action) : fetchResult)
          || { ok: true, json: async () => ({ code: 0, data: replies[action] }) };
      },
      '../services/wx-login-adapter': native,
      '../models/store': { ...store, DEFAULT_WX_CONFIG: defaultConfig },
    };
    const source = fs.readFileSync(path.join(__dirname, '../src/controllers', file), 'utf8');
    vm.compileFunction(source, ['require', 'module', 'process', 'URL', 'URLSearchParams', 'AbortSignal', 'Date'])(name => {
      assert.ok(Object.hasOwn(dependencies, name), name);
      return dependencies[name];
    }, module, { env }, URL, URLSearchParams, AbortSignal, clock);
    return module.exports;
  }
  const log = (...args) => calls.logs.push(args);
  load('admin-proxy-routes.js').registerAdminProxyRoutes({ app, logger: { info: log, error: log, warn: log } });
  load('admin-current-user-routes.js').registerAdminCurrentUserRoutes({
    app, store, requireAdminToken(_req, _res, next) { next(); }, requireAdminRole() {}, userStore: {},
  });
  async function invoke(url, req) {
    const response = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    const handlers = routes.get(url);
    let index = 0;
    const next = () => handlers[index++](req, response, next);
    await next();
    return response;
  }
  const currentUser = { username: 'synthetic-owner', role: 'user' };
  return { calls, invoke, currentUser, native, serverConfig };
}

test('ordinary configuration sends only login capabilities', async () => {
  const f = fixture({ config: { apiKey: adminConfiguredValue(), apiBase: base('private-config'),
    enabled: false, autoAddAccount: false, userIsolation: true } });
  const r = await f.invoke('/api/user/wxlogin-config', { currentUser: f.currentUser });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.config, { enabled: false, autoAddAccount: false, userIsolation: true });
});

test('built-in login retains the authenticated owner and does not use old client-side proxy headers', async () => {
  const f = fixture();
  const headers = { 'x-proxy-api-url': base('old-ui'), 'x-proxy-api-key': adminConfiguredValue() };
  const input = [
    { action: 'getqr' },
    { action: 'checkqr', uuid: 'fixture-session' },
    { action: 'jslogin', wxid: 'fixture-wx', sessionId: 'fixture-session', accountId: 'fixture-account' },
  ];
  for (const body of input) {
    assert.equal((await f.invoke('/api/proxy', { currentUser: f.currentUser, headers, body })).body.Success, true);
  }
  assert.equal(f.calls.network.length, 0);
  assert.deepEqual(f.calls.native, [
    ['getqr', f.currentUser.username],
    ['checkqr', 'fixture-session', f.currentUser.username],
    ['jslogin', 'fixture-wx', { sessionId: 'fixture-session', owner: f.currentUser.username, intentKey: 'browser-scan' }],
  ]);
});

test('server-owned environments and saved settings each select their own legacy endpoint and application', async () => {
  const configured = adminConfiguredValue();
  const saved = { apiKey: configured, proxyApiUrl: base('saved-proxy'), appId: 'fixture-saved-app' };
  const env = { WX_PROXY_API_KEY: configured, WX_PROXY_API_URL: base('configured-proxy'), WX_PROXY_APP_ID: 'fixture-env-app' };
  const headers = { 'x-proxy-api-url': base('old-ui'), 'x-proxy-app-id': 'fixture-client-app' };
  for (const [f, expectedUrl, expectedApp] of [
    [fixture({ config: saved }), saved.proxyApiUrl, saved.appId],
    [fixture({ config: saved, env }), env.WX_PROXY_API_URL, env.WX_PROXY_APP_ID],
  ]) {
    const currentUser = f.currentUser;
    for (const [input, payload] of [
      [{ action: 'getqr' }, {}],
      [{ action: 'checkqr', uuid: 'fixture-qr' }, { uuid: 'fixture-qr' }],
      [{ action: 'jslogin', wxid: 'fixture-wx', sessionId: 'fixture-qr' }, { wxid: 'fixture-wx', appid: expectedApp }],
    ]) {
      const r = await f.invoke('/api/proxy', { currentUser, headers, body: input });
      assert.equal(r.statusCode, 200);
      assert.equal(r.body.code, 0);
      const sent = f.calls.network.at(-1);
      assert.ok(sent);
      const url = new URL(sent.url);
      assert.equal(url.origin + url.pathname, expectedUrl);
      assert.equal(url.searchParams.get('api_key') === configured, true);
      assert.equal(url.searchParams.get('action'), input.action);
      assert.deepEqual(JSON.parse(sent.init.body), payload);
      assert.equal(sent.init.redirect, 'error');
      assert.ok(sent.init.signal instanceof AbortSignal);
    }
    assert.equal(f.calls.native.length, 0);
  }
  const unpaired = fixture({ config: saved, env: { WX_PROXY_API_KEY: configured } });
  const r = await unpaired.invoke('/api/proxy', { currentUser: unpaired.currentUser, headers, body: { action: 'getqr' } });
  assert.equal(r.statusCode, 502);
  assert.equal(unpaired.calls.network.length, 0);
  assert.equal(unpaired.calls.native.length, 0);
});

test('unsupported actions and unauthenticated requests have no network or native effects', async () => {
  const f = fixture();
  const headers = {};
  assert.equal((await f.invoke('/api/proxy', { headers, body: { action: 'getqr' } })).statusCode, 401);
  for (const body of [{ action: 'fixture-other' }, null, [], { action: [] }]) {
    assert.equal((await f.invoke('/api/proxy', { headers, currentUser: f.currentUser, body })).statusCode, 400);
  }
  assert.equal(f.calls.network.length, 0);
  assert.equal(f.calls.native.length, 0);
});

test('browser code exchange requires a nonempty scan session before invoking the native adapter', async () => {
  const f = fixture();
  const ask = (body, currentUser = f.currentUser) => f.invoke('/api/proxy', { currentUser, body });
  const code = { action: 'jslogin', wxid: 'fixture-wx', sessionId: '', accountId: 'fixture-account' };
  const r = await ask(code);
  assert.equal(r.body.Success, false);
  assert.equal(f.calls.native.length, 0);
  const qrReply = await ask({ action: 'getqr' });
  const sessionId = qrReply.body.Data.Uuid;
  assert.equal((await ask({ ...code, sessionId })).body.Success, false);
  assert.equal((await ask({ action: 'checkqr', uuid: sessionId })).body.Success, true);
  const other = { ...f.currentUser, username: 'fixture-other' };
  assert.equal((await ask({ ...code, sessionId }, other)).body.Success, false);
  assert.equal((await ask({ ...code, sessionId, wxid: 'fixture-other-wx' })).body.Success, false);
  assert.deepEqual(f.calls.native.map(([action]) => action), ['getqr', 'checkqr']);
});

test('legacy code exchange requires the same owner, live session and confirmed identity', async t => {
  let at = 1800000000000;
  t.mock.method(Date, 'now', () => at);
  const f = fixture({ config: { apiKey: adminConfiguredValue() } });
  const ask = (body, currentUser = f.currentUser) => f.invoke('/api/proxy', { currentUser, body });
  const other = { ...f.currentUser, username: 'fixture-other' };
  const check = { action: 'checkqr', uuid: 'fixture-qr' };
  const exchange = { action: 'jslogin', sessionId: 'fixture-qr', wxid: 'fixture-wx' };
  assert.equal((await ask(check)).body.Success, false);
  assert.equal((await ask({ action: 'getqr' })).body.code, 0);
  assert.equal((await ask(check, other)).body.Success, false);
  assert.equal((await ask(exchange)).body.Success, false);
  assert.equal(f.calls.network.length, 1);
  assert.equal((await ask(check)).body.code, 0);
  assert.equal((await ask(exchange, other)).body.Success, false);
  assert.equal((await ask({ ...exchange, wxid: 'fixture-mismatch' })).body.Success, false);
  assert.equal((await ask(exchange)).body.code, 0);
  assert.equal((await ask(exchange)).body.Success, false);
  await ask({ action: 'getqr' });
  await ask(check);
  at += 300001;
  assert.equal((await ask(exchange)).body.Success, false);
  assert.equal(f.calls.network.length, 5);
});

test('compatibility scan discards an exchange when the service is disabled in flight', async () => {
  const f = fixture({ config: { apiKey: adminConfiguredValue() }, fetchResult(action) {
    if (action === 'jslogin') f.serverConfig.enabled = false;
  } });
  const ask = body => f.invoke('/api/proxy', { currentUser: f.currentUser, body });
  await ask({ action: 'getqr' });
  await ask({ action: 'checkqr', uuid: 'fixture-qr' });
  const input = { action: 'jslogin', sessionId: 'fixture-qr', wxid: 'fixture-wx' };
  const reply = await ask(input);
  assert.equal(reply.body.Success, false);
  assert.equal(reply.body.data, undefined);
  f.serverConfig.enabled = true;
  assert.equal((await ask(input)).body.Success, false);
  assert.equal(f.calls.network.length, 3);
});

test('legacy transport, redirect and malformed responses do not expose wire diagnostics', async () => {
  const configured = adminConfiguredValue();
  const proxyApiUrl = base('private-proxy');
  const config = { apiKey: configured, proxyApiUrl };
  const transport = new Error(`${proxyApiUrl} ${configured}`);
  for (const f of [fixture({ config, fetchFailure: transport }),
    fixture({ config, fetchResult: { ok: false, status: 302 } }),
    fixture({ config, fetchResult: { ok: true, async json() { throw transport; } } }),
    fixture({ config, fetchResult: { ok: true, async json() { return []; } } }),
    fixture({ config: { ...config, proxyApiUrl: 'file:' + '/fixture' } })]) {
    const r = await f.invoke('/api/proxy', { currentUser: f.currentUser, headers: {}, body: { action: 'getqr' } });
    assert.equal(r.statusCode, 502);
    const publicOutput = JSON.stringify([f.calls.logs, r.body]);
    assert.equal(publicOutput.includes(configured), false);
    assert.equal(publicOutput.includes(proxyApiUrl), false);
  }
});

test('legacy rejected replies expose only a safe message or a recognized waiting state', async () => {
  const hidden = adminConfiguredValue();
  const config = { apiKey: hidden, proxyApiUrl: base('private-proxy') };
  for (const [raw, expected] of [
    [{ code: -2, detail: hidden }, { code: -2 }],
    [{ code: 0, data: { remoteConfiguration: hidden } }, { code: -1 }],
    [{ Success: true, Data: { status: 1, remoteConfiguration: hidden } }, { Success: true, Data: { status: 1 } }],
    [{ code: 0, data: { Wxid: 'fixture-wx', NickName: 'Fixture', remoteConfiguration: hidden } },
      { code: 0, data: { wxid: 'fixture-wx', nickname: 'Fixture', avatar: '' } }],
    [{ code: 7, msg: hidden, definitive: true, data: { privateDetails: hidden } },
      { Success: false, Message: '兼容微信登录服务未完成操作，请重试', definitive: true }],
    [{ Success: false, Message: hidden, data: {}, definitive: 'yes' },
      { Success: false, Message: '兼容微信登录服务未完成操作，请重试', definitive: false }],
  ]) {
    const f = fixture({ config, fetchResult: action => action === 'checkqr' ? { ok: true, async json() { return raw; } } : undefined });
    await f.invoke('/api/proxy', { currentUser: f.currentUser, body: { action: 'getqr' } });
    const r = await f.invoke('/api/proxy', { headers: {}, currentUser: f.currentUser,
      body: { action: 'checkqr', uuid: 'fixture-qr' } });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, expected);
    assert.equal(JSON.stringify([r.body, f.calls.logs]).includes(hidden), false);
  }
});

test('微信登录诊断不会把其他错误编号误标为授权失效', async () => {
  const f = fixture();
  f.native.isWxScopeError = require('../src/services/wx-login-adapter').isWxScopeError;
  for (const [message, reason] of [['code=401880', 'unknown'], ['code=-40188', 'unknown'],
    ['code=40188', 'authorization_invalid'], ['微信授权兑换失败（HTTP 403）', 'oauth_callback']]) {
    f.native.checkQR = async () => ({ Success: false, Message: message });
    await f.invoke('/api/proxy', { currentUser: f.currentUser, body: { action: 'checkqr', uuid: 'fixture-session' } });
    assert.equal(f.calls.logs.at(-1)[1].reason, reason, message);
  }
});

test('浏览器内置换码只记录已验证的节点 HTTP 失败', async t => {
  const stage = 'node_discovery';
  const networkMessage = '获取 Code 失败，微信登录节点发现遇到网络问题，请稍后重试';
  for (const [name, fields, Message, diagnostic] of [
    ['HTTP 403', { wxStage: stage, httpStatus: 403 }, '微信登录节点查询被拒绝（HTTP 403）',
      { reason: 'upstream_http_refused', stage, httpStatus: 403 }],
    ['HTTP 503', { wxStage: stage, httpStatus: 503 }, '微信登录节点查询失败（HTTP 503）',
      { reason: 'upstream_http_error', stage, httpStatus: 503 }],
    ['节点网络', { wxStage: stage, wxFailure: 'transient_network' }, networkMessage,
      { reason: 'transient_network', stage }],
    ['代理配置', { wxStage: stage, wxFailure: 'unsupported_proxy' }, networkMessage,
      { reason: 'unsupported_proxy', stage }],
    ['连接超时', { wxStage: 'long_link', wxFailure: 'timeout' }, networkMessage,
      { reason: 'timeout', stage: 'long_link' }],
    ['取码中断', { wxStage: 'code_exchange', wxFailure: 'unconfirmed' }, networkMessage,
      { reason: 'unconfirmed', stage: 'code_exchange' }],
    ['取码被拒', { wxStage: 'code_exchange', httpStatus: 403 }, networkMessage,
      { reason: 'upstream_http_refused', stage: 'code_exchange', httpStatus: 403 }],
    ['阶段未知', { wxStage: 'fixture-private-stage', wxFailure: 'network' }, networkMessage, { reason: 'transport' }],
    ['原因未知', { wxStage: stage, wxFailure: 'fixture-private-reason' }, networkMessage, { reason: 'transport' }],
    ['网络故障', {}, networkMessage, { reason: 'transport' }],
    ['字符串状态', { wxStage: stage, httpStatus: '403' }, networkMessage, { reason: 'transport' }],
    ['小数状态', { wxStage: stage, httpStatus: 403.5 }, networkMessage, { reason: 'transport' }],
    ['成功状态', { wxStage: stage, httpStatus: 200 }, networkMessage, { reason: 'transport' }],
    ['越界状态', { wxStage: stage, httpStatus: 600 }, networkMessage, { reason: 'transport' }],
    ['未知阶段', { wxStage: 'fixture-private-stage', httpStatus: 403 }, networkMessage, { reason: 'transport' }],
  ]) {
    await t.test(name, async () => {
      const f = fixture();
      const sessionId = 'fixture-private-session';
      const wxid = 'fixture-private-identity';
      const reply = { Success: false, definitive: false, Message, ...fields };
      f.native.getWxSessionInfo = (id, owner) => id === sessionId && owner === f.currentUser.username
        ? { confirmed: true, openid: wxid } : null;
      f.native.getFarmCode = async (...args) => {
        f.calls.native.push(args);
        return reply;
      };
      f.native.isWxScopeError = () => false;
      const response = await f.invoke('/api/proxy', {
        currentUser: f.currentUser, body: { action: 'jslogin', sessionId, wxid },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.body, reply);
      assert.deepEqual(f.calls.native, [[wxid, { sessionId, owner: f.currentUser.username, intentKey: 'browser-scan' }]]);
      assert.deepEqual(f.calls.network, []);
      assert.deepEqual(f.calls.logs, [['微信登录阶段未完成', {
        event: 'wx_login_stage_failure', phase: 'jslogin', ...diagnostic,
      }]]);
      assert.doesNotMatch(JSON.stringify(f.calls.logs), /fixture-private|synthetic-owner|https?:/);
    });
  }
});

test('关闭普通用户扫码后，内置与兼容入口都在转发前拒绝，管理员仍能使用', async () => {
  for (const options of [{}, { config: { apiKey: adminConfiguredValue(), proxyApiUrl: base('configured') } }]) {
    const f = fixture({ config: { ...options.config, enabled: false } });
    for (const action of ['getqr', 'checkqr', 'jslogin']) {
      const response = await f.invoke('/api/proxy', { currentUser: f.currentUser, body: { action } });
      assert.equal(response.statusCode, 403);
      assert.equal(response.body.Success, false);
      assert.match(response.body.Message, /已关闭/);
    }
    assert.equal(f.calls.native.length + f.calls.network.length, 0);
    for (const role of ['admin', 'super_admin']) {
      const response = await f.invoke('/api/proxy', { currentUser: { ...f.currentUser, role }, body: { action: 'getqr' } });
      assert.equal(response.statusCode, 200);
    }
    assert.equal(f.calls.native.length + f.calls.network.length, 2);
  }
});

test('cancelling a native QR only retires an unconfirmed session owned by the authenticated user', async () => {
  const f = fixture();
  let confirmed = false;
  const cancelled = [];
  f.native.getWxSessionInfo = (id, owner) => id === 'fixture' && owner === f.currentUser.username ? { confirmed } : null;
  f.native.cancelWxSession = (...args) => cancelled.push(args);
  const cancel = currentUser => f.invoke('/api/proxy', { currentUser, body: { action: 'cancelqr', uuid: 'fixture' } });
  assert.equal((await cancel({ username: 'other' })).body.Success, true);
  await cancel(f.currentUser);
  confirmed = true;
  await cancel(f.currentUser);
  assert.deepEqual(cancelled, [['fixture', f.currentUser.username]]);
  assert.equal(f.calls.network.length, 0);
});


function cancellationFixture() {
  let now = 50000;
  const f = fixture({ clock: { now: () => now } });
  f.native.isWxScopeError = require('../src/services/wx-login-adapter').isWxScopeError;
  const run = f.invoke;
  const invoke = (action, uuid, currentUser = f.currentUser) => run('/api/proxy', { currentUser, body: { action, uuid } });
  const live = new Set();
  f.native.getWxSessionInfo = (id, owner) => owner === f.currentUser.username && live.has(id) ? { confirmed: false } : null;
  f.native.cancelWxSession = id => live.delete(id);
  f.native.checkQR = async () => ({ Success: false, Message: '二维码已过期，请重新获取' });
  return Object.assign(f, {
    elapsed: ms => { now += ms; },
    cancel: async id => { live.add(id); await invoke('cancelqr', id); },
    poll: async (id, user) => {
      const before = f.calls.logs.length;
      const result = await invoke('checkqr', id, user);
      assert.equal(result.statusCode, 200);
      assert.equal(result.body.Success, false);
      assert.equal(f.calls.logs.length, before + 1);
      return f.calls.logs.at(-1)[1];
    },
    invoke,
  });
}

test('active cancellation classifies one matching stale poll without changing the rejected response', async () => {
  const f = cancellationFixture();
  const id = 'synthetic-qr-a';
  await f.cancel(id);
  assert.equal((await f.poll(id, { username: 'different-user' })).event, 'wx_login_stage_failure');
  assert.equal((await f.poll('synthetic-qr-b')).event, 'wx_login_stage_failure');
  assert.deepEqual(await f.poll(id), { event: 'wx_scan_cancelled', phase: 'checkqr' });
  assert.equal((await f.poll(id)).reason, 'session_expired');
  const logged = JSON.stringify(f.calls.logs);
  for (const detail of [id, f.currentUser.username, 'different-user', '二维码已过期']) assert(!logged.includes(detail));
  assert.equal(f.calls.network.length, 0);
});

test('failed cancellation, confirmed sessions, unrelated errors, reuse and old markers cannot mask failures', async () => {
  const id = 'fixture-session';
  for (const mode of ['expired', 'failed', 'confirmed', 'transport', 'reissued', 'unowned', 'clock-back']) {
    const f = cancellationFixture();
    if (mode === 'failed') f.native.cancelWxSession = () => false;
    if (mode === 'confirmed') f.native.getWxSessionInfo = () => ({ confirmed: true });
    if (mode === 'unowned') f.native.getWxSessionInfo = () => null;
    await f.cancel(id);
    if (mode === 'expired') f.elapsed(30000);
    if (mode === 'clock-back') f.elapsed(-1);
    if (mode === 'transport') f.native.checkQR = async () => ({ Success: false, Message: '网络超时' });
    if (mode === 'reissued') await f.invoke('getqr');
    const entry = await f.poll(id);
    assert.equal(entry.event, 'wx_login_stage_failure', mode);
    assert.equal(entry.reason, mode === 'transport' ? 'transport' : 'session_expired', mode);
  }
});

test('recent cancellation history is bounded even when nobody polls the old code', async () => {
  const f = cancellationFixture();
  for (let n = 0; n <= 512; n++) await f.cancel('sample-' + n);
  assert.equal((await f.poll('sample-0')).reason, 'session_expired');
  assert.equal((await f.poll('sample-512')).event, 'wx_scan_cancelled');
});
