const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');

const { registerAdminAccountRoutes, stripProtectedWxCredentials } = require('../src/controllers/admin-account-routes');
const { createAdminAccountAccess } = require('../src/controllers/admin-account-access');
const { getDefaultSystemConfig } = require('../src/config/config');
const { findAccountByRef } = require('../src/services/account-resolver');
const { createDataProvider } = require('../src/runtime/data-provider');

test('账号请求体不能直接注入微信滚动凭据', () => {
  const sanitized = stripProtectedWxCredentials({
    id: '1', wxid: 'wx-new', code: 'farm-code',
    loginBuffer: 'forged-buffer', refreshtoken: 'forged-refresh',
    accesstoken: 'forged-access', refreshToken: 'forged-refresh-camel',
    accessToken: 'forged-access-camel',
    wxCredentialExpiresAt: 123,
    wxCredentialExpiresIn: 456,
    wxRefreshTokenObservedAt: 789,
    wxCredentialLastSuccessAt: 999,
  });
  assert.deepEqual(sanitized, { id: '1', wxid: 'wx-new', code: 'farm-code' });
});

test('凭据过滤不会修改原始请求对象', () => {
  const source = { id: '1', loginBuffer: 'secret' };
  stripProtectedWxCredentials(source);
  assert.equal(source.loginBuffer, 'secret');
});

const owner = { username: 'fixture-owner', role: 'user' };
const otherOwner = 'fixture-other';
const ownerAccount = { id: '1', username: owner.username, platform: 'qq', qq: '10001', name: 'First', code: 'fixture-one' };
const otherAccount = { id: '2', username: otherOwner, platform: 'wx', name: 'Second', code: 'fixture-two' };
const protectedFields = {
  loginBuffer: randomUUID(),
  refreshtoken: randomUUID(),
  accesstoken: randomUUID(),
  refreshToken: randomUUID(),
  accessToken: randomUUID(),
  wxCredentialExpiresAt: 123,
  wxCredentialExpiresIn: 456,
  wxRefreshTokenObservedAt: 789,
  wxCredentialLastSuccessAt: 999,
};

function accountRoutes({ beforeLockedSave = () => {}, logFixture, userIsolation = false } = {}) {
  const filename = require.resolve('../src/controllers/admin-account-routes');
  const routeModule = { exports: {} };
  const routeRequire = createRequire(filename);
  const events = [];
  const adapter = {
    async withAccountCredentialLock(_wxid, id, save) {
      events.push(['lock', id]);
      await beforeLockedSave(accounts);
      return save();
    },
    peekPendingWxInfo: (session, wxid, username) =>
      session === 'fixture-scan' && wxid === 'fixture-wxid' && username === owner.username
        ? protectedFields : null,
    consumePendingWxInfo: session => events.push(['consume', session]),
  };
  const reminder = {
    getSharedWxLoginReminder: () => ({ noteAcceptedScan: async () => {} }),
  };
  const imports = {
    '../services/wx-login-adapter': adapter,
    '../services/wx-login-reminder': reminder,
  };
  const load = compileFunction(readFileSync(filename, 'utf8'), ['module', 'require'], { filename });
  load(routeModule, name => imports[name] ?? routeRequire(name));

  const accounts = [ownerAccount, otherAccount].map(account => ({ ...account, ...protectedFields }));
  const running = new Set(['1']);
  let nextId = 3;
  let systemConfig = { clientVersion: '1.0.0_20260101' };
  const snapshot = () => ({ accounts: accounts.map(account => ({ ...account })), nextId });
  const store = {
    getGlobalWxConfig: () => ({ userIsolation }),
    getSystemConfig: () => systemConfig,
    setSystemConfig: value => { systemConfig = value; return value; },
    addOrUpdateAccount(patch, options = {}) {
      events.push(['save', { ...patch }]);
      const existing = accounts.find(account => account.id === patch.id);
      const saved = existing || { id: String(nextId++) };
      Object.assign(saved, patch);
      if (options.newAuthorization) saved.credentialGeneration = randomUUID();
      if (!existing) accounts.push(saved);
      return snapshot();
    },
    deleteAccount(id) {
      events.push(['delete', id]);
      const index = accounts.findIndex(account => account.id === id);
      if (index !== -1) accounts.splice(index, 1);
      return snapshot();
    },
  };
  const provider = {
    getAccounts: () => ({
      nextId,
      accounts: accounts.map(account => ({
        ...account,
        running: running.has(account.id),
        autoLogin: account.autoLogin !== false,
        hasWxCredential: Boolean(account.loginBuffer),
        needsWxRescan: account.id === '2',
        nick: `runtime-${account.name}`,
      })),
    }),
    isAccountRunning: id => running.has(id),
    recoverAccountConnection: async () => ({ state: 'restored' }),
    startAccount: id => { events.push(['start', id]); running.add(id); },
    startAccountFromSavedWxCode: (id, code, generation) => {
      const account = accounts.find(entry => entry.id === id);
      assert.equal(code, account.code);
      assert.equal(generation, account.credentialGeneration);
      events.push(['start saved scan', id]);
      running.add(id);
      return true;
    },
    restartAccount: async id => { events.push(['restart', id]); },
    stopAccount: async id => { events.push(['stop', id]); running.delete(id); },
    setRuntimeAccountName: (id, name) => events.push(['remark', id, name]),
    addAccountLog: (action, _message, id) => events.push(['log', action, id]),
    saveAutoCodeRefresh: async (id, settings) => events.push(['refresh', id, settings]),
    ...logFixture?.createProvider(snapshot),
  };
  const routes = new Map();
  const app = {
    get: (path, handler) => routes.set(`GET ${path}`, handler),
    post: (path, handler) => routes.set(`POST ${path}`, handler),
    delete: (path, handler) => routes.set(`DELETE ${path}`, handler),
  };
  const register = logFixture ? registerAdminAccountRoutes : routeModule.exports.registerAdminAccountRoutes;
  const initialSnapshot = register({
    app, provider, store, findAccountByRef,
    addOrUpdateAccount: store.addOrUpdateAccount,
    deleteAccount: store.deleteAccount,
    userStore: { DEFAULT_ACCOUNT_LIMIT: 3 },
    updateRuntimeConfig: config => events.push(['version', config.clientVersion]),
    getIo: () => logFixture?.io,
    getSocketSession: socket => logFixture?.sessions.get(socket.data.adminToken),
    sendProviderError: (res, error) => res.status(500).json({ ok: false, error: error.code }),
    ...createAdminAccountAccess({ store, getProvider: () => provider }),
  });
  async function invoke(route, currentUser, req = {}) {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; },
    };
    await routes.get(route)({ currentUser, headers: {}, query: {}, ...req }, res);
    return { status: res.statusCode, body: res.body };
  }
  return { invoke, accounts, events, initialSnapshot };
}

const secondOwner = { username: otherOwner, role: 'user' };
const administrator = { username: 'fixture-admin', role: 'admin' };
const superAdministrator = { username: 'fixture-super-admin', role: 'super_admin' };

function fixtureLogs() {
  const globalLogs = [
    { accountId: '1', time: 3, msg: 'first runtime' },
    { accountId: '2', time: 2, msg: 'second runtime' },
    { time: 1, msg: 'system runtime' },
  ];
  const accountLogs = [
    { msg: 'unattributed history' },
    { id: '2', msg: 'second history' },
    { accountId: '1', msg: 'first history' },
  ];
  const sockets = new Map();
  const sessions = new Map();
  const reads = [];
  const io = {
    sockets: { sockets },
    // Handle legacy room emissions so regressions appear as leaked payloads.
    to(room) {
      return {
        emit(event, payload) {
          for (const socket of sockets.values()) {
            if (room === `account:${socket.data.accountId || 'all'}`) socket.emit(event, payload);
          }
        },
      };
    },
  };
  const fixture = {
    io, sessions, reads,
    connect(user, accountId = '') {
      const token = randomUUID();
      if (user) sessions.set(token, user);
      const received = [];
      const socket = {
        data: { accountId, adminToken: user ? token : undefined, user },
        emit: (event, payload) => received.push([event, payload.accountId, payload.logs.map(log => log.msg)]),
        received,
      };
      sockets.set(token, socket);
      return socket;
    },
    createProvider(getAccounts) {
      const provider = createDataProvider({
        getAccounts, globalLogs, accountLogs,
        filterLogs: logs => logs,
        persistLogHistory: () => !fixture.failSave,
      });
      return {
        clearLogs: provider.clearLogs,
        getLogs(accountId, query) {
          reads.push(['runtime', accountId, query.limit]);
          return provider.getLogs(accountId, query);
        },
        getAccountLogs(limit) {
          reads.push(['history', limit]);
          return provider.getAccountLogs(limit);
        },
      };
    },
  };
  return fixture;
}

test('聚合运行日志按当前属主过滤，保留管理员范围和每账号查询上限', async () => {
  const logs = fixtureLogs();
  const f = accountRoutes({ logFixture: logs });
  const query = { accountId: 'all', limit: '4' };
  for (const [user, expected] of [
    [owner, ['first runtime']], [secondOwner, ['second runtime']],
    [administrator, ['first runtime', 'second runtime']],
    [superAdministrator, ['first runtime', 'second runtime']],
  ]) {
    const result = await f.invoke('GET /api/logs', user, { query });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data.map(log => log.msg), expected);
  }
  assert.deepEqual(logs.reads, ['1', '2', '1', '2', '1', '2'].map(id => ['runtime', id, 4]));
  for (const user of [undefined, { role: 'user' }, { role: 'admin' }]) {
    assert.equal((await f.invoke('GET /api/logs', user, { query })).status, 401);
  }
  assert.equal((await f.invoke('GET /api/logs', owner, { query: { accountId: '2' } })).status, 403);
  assert.equal((await f.invoke('GET /api/logs', administrator, { query: { accountId: '2' } })).status, 200);
});

test('账号历史按当前属主过滤且无有效主体时拒绝读取', async () => {
  const f = accountRoutes({ logFixture: fixtureLogs() });
  for (const [user, expected] of [
    [owner, ['first history']], [secondOwner, ['second history']],
    [administrator, ['first history', 'second history']],
    [superAdministrator, ['first history', 'second history']],
  ]) {
    const result = await f.invoke('GET /api/account-logs', user);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.map(log => log.msg), expected);
  }
  for (const user of [undefined, { role: 'user' }, { role: 'super_admin' }]) {
    assert.equal((await f.invoke('GET /api/account-logs', user)).status, 401);
  }
  const target = { headers: { 'x-account-id': '2' } };
  assert.equal((await f.invoke('GET /api/account-logs', owner, target)).status, 403);
  assert.deepEqual((await f.invoke('GET /api/account-logs', administrator, target)).body.map(log => log.msg), ['second history']);
});

test('首次订阅与清除后的快照核对当前授权，保存失败时不广播', async () => {
  const logs = fixtureLogs();
  const f = accountRoutes({ logFixture: logs, userIsolation: true });
  const ownerAll = logs.connect(owner);
  const secondAll = logs.connect(secondOwner);
  const adminAll = logs.connect(administrator);
  const superAll = logs.connect(superAdministrator);
  f.accounts[0].username = otherOwner;
  const oldTarget = logs.connect(secondOwner, '1');
  f.accounts[0].username = owner.username;
  const ownTarget = logs.connect(owner, '1');
  const adminTarget = logs.connect(administrator, '1');
  const unaffected = logs.connect(secondOwner, '2');
  const unsigned = logs.connect();
  const expired = logs.connect(administrator);
  logs.sessions.delete(expired.data.adminToken);
  const req = { headers: { 'x-account-id': '1' } };

  logs.failSave = true;
  assert.equal((await f.invoke('DELETE /api/logs', owner, req)).status, 500);
  for (const socket of logs.io.sockets.sockets.values()) assert.deepEqual(socket.received, []);
  assert.deepEqual(logs.reads, []);
  assert.deepEqual((await f.invoke('GET /api/logs', owner)).body.data.map(log => log.msg), ['first runtime']);
  assert.deepEqual((await f.invoke('GET /api/account-logs', owner)).body.map(log => log.msg), ['first history']);
  logs.reads.length = 0;

  logs.failSave = false;
  assert.equal((await f.invoke('DELETE /api/logs', owner, req)).status, 200);
  assert.deepEqual(ownerAll.received, [
    ['logs:snapshot', 'all', ['system runtime']],
    ['account-logs:snapshot', 'all', []],
  ]);
  for (const socket of [secondAll, adminAll, superAll]) {
    assert.deepEqual(socket.received, [
      ['logs:snapshot', 'all', ['second runtime', 'system runtime']],
      ['account-logs:snapshot', 'all', ['second history']],
    ]);
  }
  for (const socket of [ownTarget, adminTarget]) {
    assert.deepEqual(socket.received, [
      ['logs:snapshot', '1', []],
      ['account-logs:snapshot', '1', []],
    ]);
  }
  for (const socket of [oldTarget, unaffected, unsigned, expired]) assert.deepEqual(socket.received, []);
  assert.deepEqual(logs.reads, [['runtime', '', 100], ['history', 300], ['runtime', '1', 100]]);

  {
    // Build a fresh subscription view with the same authorization rules.
    const logs = fixtureLogs();
    const f = accountRoutes({ logFixture: logs });
    const aggregate = logs.connect(owner);
    const targeted = logs.connect(secondOwner, '2');
    const unsigned = logs.connect();
    const expired = logs.connect(administrator);
    logs.sessions.delete(expired.data.adminToken);
    const revoked = logs.connect(owner, '1');
    f.accounts[0].username = otherOwner;
    for (const socket of [aggregate, targeted, unsigned, expired, revoked]) f.initialSnapshot(socket);
    assert.deepEqual(aggregate.received, [
      ['logs:snapshot', 'all', ['system runtime']],
      ['account-logs:snapshot', undefined, []],
    ]);
    assert.deepEqual(targeted.received, [
      ['logs:snapshot', '2', ['second runtime']],
      ['account-logs:snapshot', undefined, ['second history']],
    ]);
    for (const socket of [unsigned, expired, revoked]) assert.deepEqual(socket.received, []);

    const departed = logs.connect(administrator, '2');
    f.accounts.pop();
    f.initialSnapshot(departed);
    assert.deepEqual(departed.received, [
      ['logs:snapshot', '2', []],
      ['account-logs:snapshot', undefined, []],
    ]);
  }
});

function assertAccountView(data, ids, nextId) {
  assert.equal(data.nextId, nextId);
  assert.deepEqual(data.accounts.map(account => account.id), ids);
  for (const account of data.accounts) {
    for (const field of Object.keys(protectedFields)) {
      assert.equal(Object.hasOwn(account, field), false, field);
    }
    assert.equal(typeof account.running, 'boolean');
    assert.equal(typeof account.autoLogin, 'boolean');
    assert.equal(typeof account.hasWxCredential, 'boolean');
    assert.equal(typeof account.needsWxRescan, 'boolean');
    assert.equal(account.nick, `runtime-${account.name}`);
  }
}

test('账号读取保留可见账号的 Code、运行时字段和未知用户空视图', async () => {
  const f = accountRoutes();
  const result = await f.invoke('GET /api/accounts', owner);
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assertAccountView(result.body.data, ['1'], 3);
  assert.deepEqual(result.body.data.accounts[0], {
    ...ownerAccount, running: true, autoLogin: true, hasWxCredential: true, needsWxRescan: false, nick: 'runtime-First',
  });
  assert.deepEqual(await f.invoke('GET /api/accounts'), {
    status: 200, body: { ok: true, data: { accounts: [], nextId: 1 } },
  });
  assert.deepEqual(f.accounts[0].refreshToken, protectedFields.refreshToken);
});

for (const role of ['user', 'admin', 'super_admin']) {
  test(`${role} 的读取、新建、编辑、备注、删除共用最新账号视图`, async () => {
    const f = accountRoutes();
    const user = { ...owner, role };
    const isAdmin = role !== 'user';
    const initialIds = isAdmin ? ['1', '2'] : ['1'];
    const targetId = isAdmin ? '2' : '1';
    const visibleIds = [...initialIds, '3'];

    const read = await f.invoke('GET /api/accounts', user);
    assert.equal(read.status, 200);
    assertAccountView(read.body.data, initialIds, 3);

    const gateway = new URL(getDefaultSystemConfig().serverUrl);
    const gatewayVersion = '1.18.1.1_20261210';
    gateway.searchParams.set('code', 'fixture-new');
    gateway.searchParams.set('ver', gatewayVersion);
    const create = await f.invoke('POST /api/accounts', user, {
      body: { name: 'New', platform: 'qq', username: otherOwner,
        gatewayUrl: gateway.toString() },
    });
    assert.equal(create.status, 200);
    assert.deepEqual(create.body.startup, { queued: true, autoRefreshEnabled: false });
    assert.equal(create.body.clientVersion, gatewayVersion);
    assert.equal(create.body.clientVersionUpdated, true);
    assertAccountView(create.body.data, visibleIds, 4);
    assert.equal(create.body.data.accounts.at(-1).username, owner.username);
    assert.equal(create.body.data.accounts.at(-1).code, 'fixture-new');
    assert.equal(create.body.data.accounts.at(-1).running, true);
    assert.ok(f.events.some(event => event[0] === 'version' && event[1] === create.body.clientVersion));

    const edit = await f.invoke('POST /api/accounts', user, {
      body: { id: targetId, username: isAdmin ? owner.username : otherOwner, code: 'fixture-edited', autoLogin: false },
    });
    assert.equal(edit.status, 200);
    assert.deepEqual(edit.body.startup, { queued: false, autoRefreshEnabled: false });
    assert.equal(edit.body.clientVersion, '');
    assert.equal(edit.body.clientVersionUpdated, false);
    assertAccountView(edit.body.data, visibleIds, 4);
    const edited = edit.body.data.accounts.find(account => account.id === targetId);
    assert.equal(edited.username, owner.username);
    assert.equal(edited.code, 'fixture-edited');
    assert.equal(edited.autoLogin, false);

    const remark = await f.invoke('POST /api/account/remark', user, {
      body: { accountId: isAdmin ? targetId : ownerAccount.qq, remark: ' Renamed ' },
    });
    assert.equal(remark.status, 200);
    assert.equal(remark.body.ok, true);
    assertAccountView(remark.body.data, visibleIds, 4);
    const remarked = remark.body.data.accounts.find(account => account.id === targetId);
    assert.equal(remarked.name, 'Renamed');
    assert.equal(remarked.code, 'fixture-edited');
    assert.ok(f.events.some(event => event[0] === 'remark' && event[1] === targetId && event[2] === 'Renamed'));

    const deleted = await f.invoke('DELETE /api/accounts/:id', user, { params: { id: targetId } });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.ok, true);
    assertAccountView(deleted.body.data, visibleIds.filter(id => id !== targetId), 4);
    assert.deepEqual(f.events.slice(-3), [['stop', targetId], ['delete', targetId], ['log', 'delete', targetId]]);
  });
}

test('不可见或不存在的备注返回同一 404，拒绝路径无副作用', async () => {
  const f = accountRoutes();
  const notFound = { status: 404, body: { ok: false, error: 'Account not found' } };
  assert.deepEqual(await f.invoke('POST /api/account/remark', owner, { body: { id: '404', remark: 'Unused' } }), notFound);
  assert.deepEqual(await f.invoke('POST /api/account/remark', owner, { body: { id: '2', remark: 'Unused' } }), notFound);
  assert.deepEqual(await f.invoke('POST /api/account/remark', owner, { body: { id: '1', remark: ' ' } }), {
    status: 400, body: { ok: false, error: 'Missing remark' },
  });
  const forbidden = { status: 403, body: { ok: false, error: '无权访问此账号' } };
  assert.deepEqual(await f.invoke('POST /api/accounts', owner, { body: { id: '2', name: 'Unused' } }), forbidden);
  assert.deepEqual(await f.invoke('DELETE /api/accounts/:id', owner, { params: { id: '2' } }), forbidden);
  assert.deepEqual(f.events, []);
});

test('普通编辑忽略客户端属主，保留纯备注更新和现有运行状态', async () => {
  const f = accountRoutes();
  const edit = await f.invoke('POST /api/accounts', owner, {
    body: { id: '1', name: 'Renamed', username: otherOwner },
  });
  assert.equal(edit.status, 200);
  assert.equal(f.accounts[0].username, owner.username);
  assert.equal(f.accounts[0].name, 'Renamed');
  assert.deepEqual(f.events, [['lock', '1'], ['save', { id: '1', name: 'Renamed' }], ['log', 'update', '1']]);
});

test('普通编辑在凭据锁等待期间失去归属时拒绝保存', async () => {
  const f = accountRoutes({ beforeLockedSave: accounts => { accounts[0].username = otherOwner; } });
  const edit = await f.invoke('POST /api/accounts', owner, { body: { id: '1', name: 'Late edit' } });
  assert.deepEqual(edit, { status: 403, body: { ok: false, error: '无权访问此账号' } });
  assert.equal(f.accounts[0].name, ownerAccount.name);
  assert.deepEqual(f.events, [['lock', '1']]);
});

test('桥接重复提交保持启动结果并返回安全账号视图', async () => {
  const f = accountRoutes();
  const duplicate = await f.invoke('POST /api/accounts', owner, {
    mengkaNtBridge: true,
    body: { ...ownerAccount },
  });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body.bridge, { source: 'mengka_nt', state: 'unchanged', startPolicy: 'new_or_confirmed_offline' });
  assert.deepEqual(duplicate.body.startup, { queued: false, autoRefreshEnabled: false });
  assertAccountView(duplicate.body.data, ['1'], 3);
  assert.deepEqual(f.events, []);

  const updated = await f.invoke('POST /api/accounts', owner, {
    mengkaNtBridge: true,
    body: { ...ownerAccount, code: 'fixture-bridge-update' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.bridge.state, 'saved_online');
  assert.deepEqual(updated.body.startup, duplicate.body.startup);
  assertAccountView(updated.body.data, ['1'], 3);
  assert.equal(updated.body.data.accounts[0].code, 'fixture-bridge-update');
  assert.deepEqual(f.events.map(([action]) => action), ['lock', 'save', 'log']);
});

test('微信扫码新建保留启动和自动刷新状态，响应隐藏滚动凭据', async () => {
  const f = accountRoutes();
  const body = { platform: 'wx', loginType: 'wx_qr', wxid: 'fixture-wxid', code: 'fixture-scan-code' };
  const invalid = await f.invoke('POST /api/accounts', owner, { body: { ...body, wxSessionId: 'expired' } });
  assert.deepEqual(invalid, {
    status: 400, body: { ok: false, error: '微信扫码会话无效或已过期，请重新扫码' },
  });
  assert.deepEqual(f.events, []);
  const created = await f.invoke('POST /api/accounts', owner, { body: { ...body, wxSessionId: 'fixture-scan' } });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body.startup, { queued: true, autoRefreshEnabled: true, state: 'submitted', accountId: '3' });
  assertAccountView(created.body.data, ['1', '3'], 4);
  assert.equal(created.body.data.accounts[1].code, body.code);
  assert.equal(created.body.data.accounts[1].hasWxCredential, true);
  assert.equal(f.accounts[2].loginBuffer, protectedFields.loginBuffer);
  assert.deepEqual(f.events.slice(-2), [['refresh', '3', { enabled: true, intervalMinutes: 60 }], ['start saved scan', '3']]);
});

test('既有微信账号重新扫码保留属主、自动登录和启动状态，返回新 Code', async () => {
  const f = accountRoutes();
  Object.assign(f.accounts[0], { platform: 'wx', wxid: 'fixture-wxid' });
  const result = await f.invoke('POST /api/accounts', owner, {
    body: {
      id: '1', platform: 'wx', wxid: 'fixture-wxid', wxSessionId: 'fixture-scan',
      username: otherOwner, autoLogin: false, code: 'fixture-rescan-code',
    },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.startup, { queued: true, autoRefreshEnabled: false, state: 'submitted' });
  assertAccountView(result.body.data, ['1'], 3);
  assert.equal(result.body.data.accounts[0].username, owner.username);
  assert.equal(result.body.data.accounts[0].autoLogin, true);
  assert.equal(result.body.data.accounts[0].code, 'fixture-rescan-code');
  assert.deepEqual(f.events.map(([action]) => action), ['lock', 'save', 'consume', 'log', 'restart']);
});
