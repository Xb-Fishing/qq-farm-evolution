'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const base = host => new URL('/compat', 'https:' + '//' + host + '.invalid').toString();
const adminConfiguredValue = () => ['synthetic', 'configured', 'value'].join('-');

function fixture({ config = {}, env = {}, fetchResult, fetchFailure } = {}) {
  const defaultConfig = { proxyApiUrl: base('default-proxy'), appId: 'fixture-default-app' };
  const serverConfig = { ...defaultConfig, ...config };
  const calls = { logs: [], network: [], native: [] };
  const routes = new Map();
  const app = {
    get: (url, ...handlers) => routes.set(url, handlers),
    post: (url, ...handlers) => routes.set(url, handlers),
  };
  const native = {
    async getQRCode(...args) { calls.native.push(['getqr', ...args]); return { Success: true }; },
    async checkQR(...args) { calls.native.push(['checkqr', ...args]); return { Success: true }; },
    async getFarmCode(...args) { calls.native.push(['jslogin', ...args]); return { Success: true }; },
  };
  const store = { getGlobalWxConfig: () => ({ ...serverConfig }) };
  function load(file) {
    const module = { exports: {} };
    const dependencies = {
      'node-fetch': async (url, init) => {
        calls.network.push({ url, init });
        if (fetchFailure) throw fetchFailure;
        const action = new URL(url).searchParams.get('action');
        const replies = {
          getqr: { uuid: 'fixture-qr', qrBase64: 'fixture-image' },
          checkqr: { wxid: 'fixture-wx' },
          jslogin: { code: 'fixture-code' },
        };
        return fetchResult || { ok: true, json: async () => ({ code: 0, data: replies[action] }) };
      },
      '../services/wx-login-adapter': native,
      '../models/store': { ...store, DEFAULT_WX_CONFIG: defaultConfig },
    };
    const source = fs.readFileSync(path.join(__dirname, '../src/controllers', file), 'utf8');
    vm.compileFunction(source, ['require', 'module', 'process', 'URL', 'URLSearchParams', 'AbortSignal'])(name => {
      assert.ok(Object.hasOwn(dependencies, name), name);
      return dependencies[name];
    }, module, { env }, URL, URLSearchParams, AbortSignal);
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
  return { calls, invoke, currentUser };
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
    ['jslogin', 'fixture-wx', { sessionId: 'fixture-session', owner: f.currentUser.username, accountId: 'fixture-account' }],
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
      [{ action: 'jslogin', wxid: 'fixture-wx', sessionId: 'fixture-panel-session' }, { wxid: 'fixture-wx', appid: expectedApp }],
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

test('legacy transport, redirect and malformed responses do not expose wire diagnostics', async () => {
  const configured = adminConfiguredValue();
  const proxyApiUrl = base('private-proxy');
  const config = { apiKey: configured, proxyApiUrl };
  const transport = new Error(proxyApiUrl + ' ' + configured);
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
    const f = fixture({ config, fetchResult: { ok: true, async json() { return raw; } } });
    const r = await f.invoke('/api/proxy', { headers: {}, currentUser: f.currentUser,
      body: { action: 'checkqr', uuid: 'fixture-qr' } });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, expected);
    assert.equal(JSON.stringify([r.body, f.calls.logs]).includes(hidden), false);
  }
});
