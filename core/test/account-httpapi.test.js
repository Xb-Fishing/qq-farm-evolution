'use strict';
const fixtureOrigin = (host = 'login.example', protocol = 'https:') => `${protocol}//${host}`;
function packetUrl(value = 'mock') {
  const target = new URL('/send_packet', fixtureOrigin());
  target.searchParams.set('access_token', value);
  target.searchParams.set('cmd', 'LightAppSvc.mini_program_auth.GetCode');
  target.searchParams.set('data', '0803');
  return target.href;
}
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerAdminAccountRoutes } = require('../src/controllers/admin-account-routes');
const { createAutoCodeRefreshService } = require('../src/runtime/auto-code-refresh');

const TARGET_URL = packetUrl();
const NEW_CODE = 'x'.repeat(32);

function routeFixture(httpApiClient) {
  const accounts = [
    { id: 'qq-1', username: 'fixture', name: 'QQ Bot', platform: 'qq', code: 'old-code',
      httpApiEnabled: false, httpApiUrl: '' },
    { id: 'wx-1', username: 'fixture', name: 'WX Account', platform: 'wx', code: 'wx-code' },
  ];
  const routes = new Map();
  const logs = [];
  const starts = [];
  const restarts = [];
  const state = { running: false, startResult: true, restartResult: undefined };
  const provider = {
    isAccountRunning: id => String(id) === 'qq-1' && state.running,
    startAccount: async (id) => { starts.push(String(id)); return state.startResult; },
    restartAccount: async (id) => { restarts.push(String(id)); return state.restartResult; },
    addAccountLog: (...args) => { logs.push(args); },
    getAccounts: () => ({ accounts: accounts.map(item => ({ ...item })) }),
  };
  registerAdminAccountRoutes({
    app: Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (url, handler) => routes.set(`${method} ${url}`, handler)])),
    provider,
    getIo: () => null,
    getSocketSession: () => null,
    addOrUpdateAccount: (update) => {
      const row = accounts.find(item => String(item.id) === String(update.id));
      assert.ok(row, `account ${update.id} exists`);
      Object.assign(row, update);
      return { accounts: accounts.map(item => ({ ...item })) };
    },
    deleteAccount: () => ({ accounts }),
    findAccountByRef: (list, id) => list.find(item => String(item.id) === String(id)),
    getAccountsForUser: () => accounts,
    getAccountIdFromRequest: () => '',
    resolveAccountReference: id => String(id || ''),
    canAccessAccount: (req, id) => {
      const row = accounts.find(item => String(item.id) === String(id));
      return !!row && (req.currentUser?.role === 'admin' || row.username === req.currentUser?.username);
    },
    getAccessibleAccountIdsFromRequest: () => accounts.map(item => item.id),
    getAccessibleAccountIdsForUser: () => accounts.map(item => item.id),
    sendProviderError: () => {},
    store: { getAccounts: () => ({ accounts }) },
    requireAdminToken: (_req, _res, next) => next(),
    updateRuntimeConfig: () => {},
    httpApiClient,
  });
  async function invoke(path, { body = {}, currentUser = { username: 'fixture', role: 'admin' }, method = 'post', id = 'qq-1' } = {}) {
    const route = routes.get(`${method} ${path}`);
    assert.ok(route, `route ${method} ${path} is registered`);
    const req = { adminToken: 'mock', params: { id }, body, currentUser, query: {}, headers: {}, once() {}, removeListener() {} };
    const res = {
      statusCode: 200,
      destroy() {},
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    await route(req, res);
    return res;
  }
  return { accounts, logs, starts, restarts, state, invoke };
}

test('单账号 HTTPAPI 配置按账号保存，校验地址并拒绝微信账号和越权访问', async () => {
  const h = routeFixture({ getHttpApiCode: async () => NEW_CODE });
  const saved = await h.invoke('/api/accounts/:id/httpapi', {
    body: { httpApiEnabled: true, httpApiUrl: TARGET_URL },
  });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.body, {
    ok: true,
    data: { id: 'qq-1', httpApiEnabled: true, httpApiConfigured: true },
  });
  assert.equal(h.accounts[0].httpApiEnabled, true);
  assert.equal(h.accounts[0].httpApiUrl, new URL(TARGET_URL).href);

  assert.equal((await h.invoke('/api/accounts/:id/httpapi', {
    body: { httpApiEnabled: true, httpApiUrl: 'file:///tmp/send_packet' },
  })).statusCode, 400);
  assert.equal((await h.invoke('/api/accounts/:id/httpapi', {
    body: { httpApiEnabled: true, httpApiUrl: '' },
  })).statusCode, 400);
  assert.equal((await h.invoke('/api/accounts/:id/httpapi', {
    body: { httpApiEnabled: true, httpApiUrl: TARGET_URL, extra: 'no' },
  })).statusCode, 400);
  assert.equal((await h.invoke('/api/accounts/:id/httpapi', {
    body: { httpApiEnabled: true, httpApiUrl: TARGET_URL },
    currentUser: { username: 'someone-else', role: 'user' },
  })).statusCode, 403);

  const wx = await h.invoke('/api/accounts/:id/httpapi', {
    id: 'wx-1',
    body: { httpApiEnabled: true, httpApiUrl: TARGET_URL },
  });
  assert.equal(wx.statusCode, 400);
  assert.match(wx.body.error, /仅 QQ 账号支持 HTTPAPI 取码/);
});

test('HTTPAPI 取码成功后写回当前账号并自动启动或重启', async () => {
  const calls = [];
  let nextCode = NEW_CODE;
  const h = routeFixture({
    getHttpApiCode: async (config) => { calls.push(config); return nextCode; },
  });
  await h.invoke('/api/accounts/:id/httpapi', {
    body: { httpApiEnabled: true, httpApiUrl: TARGET_URL },
  });

  const started = await h.invoke('/api/accounts/:id/httpapi-code', { body: {} });
  assert.equal(started.statusCode, 200);
  assert.equal(started.body.ok, true);
  assert.equal(started.body.data.code, undefined);
  assert.equal(started.body.data.started, true);
  assert.equal(started.body.data.queued, false);
  assert.equal(started.body.data.restarted, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].httpApiEnabled, true);
  assert.equal(calls[0].httpApiUrl, new URL(TARGET_URL).href);
  assert.equal(h.accounts[0].code, NEW_CODE);
  assert.deepEqual(h.starts, ['qq-1']);
  assert.deepEqual(h.restarts, []);

  nextCode = 'second-code-fixture';
  h.state.running = true;
  h.state.restartResult = undefined;
  const restarted = await h.invoke('/api/accounts/:id/httpapi-code', { body: {} });
  assert.equal(restarted.statusCode, 200);
  assert.equal(restarted.body.data.code, undefined);
  assert.equal(restarted.body.data.started, true);
  assert.equal(restarted.body.data.queued, true);
  assert.equal(restarted.body.data.restarted, true);
  assert.equal(h.accounts[0].code, 'second-code-fixture');
  assert.deepEqual(h.restarts, ['qq-1']);
  assert.ok(h.logs.some(entry => /HTTPAPI 取码成功/.test(entry[1])));
});

test('HTTPAPI 取码未启用拒绝、配置在请求期间变化拒绝覆盖，启动失败如实返回', async () => {
  let calls = 0;
  let mutateDuringFetch = false;
  const h = routeFixture({
    getHttpApiCode: async () => {
      calls += 1;
      if (mutateDuringFetch) h.accounts[0].httpApiUrl = packetUrl('changed');
      return 'fresh-code';
    },
  });
  assert.equal((await h.invoke('/api/accounts/:id/httpapi-code', { body: {} })).statusCode, 400);
  assert.equal(calls, 0);

  await h.invoke('/api/accounts/:id/httpapi', { body: { httpApiEnabled: true, httpApiUrl: TARGET_URL } });
  mutateDuringFetch = true;
  const conflict = await h.invoke('/api/accounts/:id/httpapi-code', { body: {} });
  assert.equal(conflict.statusCode, 409);
  assert.equal(h.accounts[0].code, 'old-code');
  assert.equal(calls, 1);

  mutateDuringFetch = false;
  await h.invoke('/api/accounts/:id/httpapi', { body: { httpApiEnabled: true, httpApiUrl: TARGET_URL } });
  h.state.startResult = false;
  const failed = await h.invoke('/api/accounts/:id/httpapi-code', { body: {} });
  assert.equal(failed.statusCode, 500);
  assert.equal(failed.body.ok, false);
  assert.match(failed.body.error, /Code 已更新，但账号自动启动失败/);
  assert.equal(h.accounts[0].code, 'fresh-code');
  assert.equal((await h.invoke('/api/accounts/:id/httpapi-code', { body: { extra: 1 } })).statusCode, 400);
});

test('QQ 账号配置 HTTPAPI 后，Code 失效会自动取码、写回并重启 Worker', async () => {
  const account = {
    id: 'qq-auto-1', username: 'fixture', name: 'Auto QQ', platform: 'qq', code: 'expired-code',
    autoLogin: true, sessionGeneration: 'session-1', credentialGeneration: 'credential-1',
    httpApiEnabled: true, httpApiUrl: TARGET_URL,
  };
  const calls = [];
  const restarts = [];
  const logs = [];
  const svc = createAutoCodeRefreshService({
    store: {
      isAccountAutoLogin: row => row.autoLogin !== false,
      getAutoCodeRefresh: () => ({ enabled: false, intervalMinutes: 60 }),
      getKickoutRelogin: () => null,
    },
    getAccounts: () => ({ accounts: [account] }),
    addOrUpdateAccount: (update) => { Object.assign(account, update); },
    resolveWorkerControls: () => ({
      restartWorker: async (persisted, options) => {
        restarts.push({ code: persisted.code, preserveRecovery: options.preserveRecovery });
        return true;
      },
    }),
    getAccountHttpApiCode: async (config) => { calls.push(config); return 'auto-new-code'; },
    log: () => {},
    addAccountLog: (...args) => { logs.push(args); },
  });
  try {
    assert.equal(svc.scheduleInvalidCodeRecovery('qq-auto-1', () => false), true);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].httpApiUrl, TARGET_URL);
    assert.equal(account.code, 'auto-new-code');
    assert.deepEqual(restarts, [{ code: 'auto-new-code', preserveRecovery: true }]);
    assert.equal(svc.getRecovery('qq-auto-1'), null);
    assert.ok(logs.some(entry => entry[0] === 'auto_code_refresh'));
  } finally {
    svc.stopAccount('qq-auto-1');
  }
});

test('手动取码拒绝普通用户、重复提交和过期的返回值', async () => {
  let finish;
  const h = routeFixture({ getHttpApiCode: () => new Promise(resolve => { finish = resolve; }) });
  const path = '/api/accounts/:id/httpapi-code';
  const body = { httpApiEnabled: true, httpApiUrl: TARGET_URL };
  const currentUser = { username: 'fixture', role: 'user' };
  assert.equal((await h.invoke('/api/accounts/:id/httpapi', { body, currentUser })).statusCode, 403);
  await h.invoke('/api/accounts/:id/httpapi', { body });
  assert.equal((await h.invoke(path, { currentUser })).statusCode, 403);
  const pending = h.invoke(path);
  assert.equal((await h.invoke(path)).statusCode, 409);
  h.accounts[0].code = 'manual-replacement';
  finish(NEW_CODE);
  assert.equal((await pending).statusCode, 409);
  assert.equal(h.accounts[0].code, 'manual-replacement');
  assert.deepEqual(h.starts, []);
});

test('已取码直接启动只用保存的 Code，常规取码失败不能回落到旧码', async () => {
  const { createDataProvider } = require('../src/runtime/data-provider');
  const account = { id: 'qq-1', platform: 'qq', httpApiEnabled: true, httpApiUrl: TARGET_URL, code: NEW_CODE };
  let exchanges = 0;
  const starts = [];
  const provider = createDataProvider({
    workers: {}, store: { addOrUpdateAccount: patch => Object.assign(account, patch), isAccountAutoLogin: () => true },
    getAccounts: () => ({ accounts: [account] }),
    startWorker: row => { starts.push(row.code); return true; },
    refreshAccountCode: () => { exchanges++; return false; },
  });
  assert.equal(await provider.startAccount(account.id, { savedHttpApiCode: NEW_CODE, isCurrent: () => true }), true);
  assert.equal(exchanges, 0);
  assert.equal(await provider.startAccount(account.id), false);
  assert.equal(exchanges, 1);
  assert.deepEqual(starts, [NEW_CODE]);
  const [visible] = provider.getAccounts().accounts;
  assert.equal(visible.httpApiUrl, undefined);
  assert.equal(visible.httpApiConfigured, true);
});

test('自动恢复时换地址、保持离线或换码都会取消旧的取码结果', async () => {
  for (const update of [{ httpApiUrl: packetUrl('other') }, { autoLogin: false }, { code: 'changed' }]) {
    const account = { id: 'qq-1', platform: 'qq', httpApiEnabled: true, httpApiUrl: TARGET_URL, code: 'old' };
    const writes = [];
    const svc = createAutoCodeRefreshService({
      store: { isAccountAutoLogin: row => row.autoLogin !== false },
      getAccounts: () => ({ accounts: [account] }),
      addOrUpdateAccount: data => writes.push(data),
      getAccountHttpApiCode: async () => { Object.assign(account, update); return NEW_CODE; },
    });
    assert.equal(await svc.refreshAccountCode(account.id, 'manual_start'), false);
    assert.deepEqual(writes, []);
  }
});
