'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friend-target-'));
process.env.FARM_DATA_DIR = dir;
const store = require('../src/models/store');
const { createRuntimeState } = require('../src/runtime/runtime-state');
const { createDataProvider } = require('../src/runtime/data-provider');
const accountId = 'synthetic-roster';
const group = target => ({ friend: true, friend_bad: true, target });
const snapshots = [];
const runtime = createRuntimeState({ store });
const provider = createDataProvider({
  ...runtime, store, getAccounts: () => ({ accounts: [{ id: accountId }] }),
  broadcastConfigToWorkers: id => snapshots.push(runtime.buildConfigSnapshotForAccount(id)),
  callWorkerApi: () => { throw new Error('Unexpected game call'); },
});

function routes() {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [
    method, (url, handler) => routes.set(method + ' ' + url, handler),
  ]));
  const options = {
    app, provider, store,
    getAccountIdFromRequest: req => req.accountId,
    canAccessAccount: (_req, id) => id === accountId,
    sendProviderError: (_res, err) => { throw err; },
  };
  require('../src/controllers/admin-farm-resource-routes').registerAdminFarmResourceRoutes(options);
  require('../src/controllers/admin-settings-routes').registerAdminSettingsRoutes(options);
  require('../src/controllers/admin-friend-routes').registerAdminFriendRoutes({
    ...options,
    provider: {
      getFriends: async (id, force) => {
        assert.equal(id, accountId);
        assert.notEqual(force, true);
        return [42, 43].map(gid => ({ gid, name: 'Demo', level: 5, plant: {} }));
      },
    },
  });
  return async (route, body, query = {}, id = accountId) => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(value) { this.value = value; } };
    await routes.get(route)({ body, query, accountId: id }, res);
    return res;
  };
}

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('指定范围按账号一次落盘、广播和读回，旧开关与默认方案都不改对象', async () => {
  const call = routes();
  assert.equal(store.getFriendBadTarget(accountId), '');
  const result = await call('post /api/automation', { friend_bad_control: group('42') });
  assert.equal(result.value.ok, true);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].friendBadTarget, '42');
  assert.equal(snapshots[0].automation.friend_bad, true);
  assert.equal((await call('get /api/settings')).value.data.friendBadTarget, '42');
  assert.equal((await call('get /api/settings', null, {}, 'another')).code, 403);
  assert.equal(store.getFriendBadTarget('another'), '');
  const plan = store.setUserDefaultAccountPlan('owner', store.getConfigSnapshot(accountId));
  assert.equal('friendBadTarget' in plan.config, false);
  store.applyUserDefaultAccountPlan('owner', 'another');
  assert.equal(store.getFriendBadTarget('another'), '');
  store.applyUserDefaultAccountPlan('owner', accountId);
  await provider.setAutomation(accountId, 'friend_bad', false);
  assert.equal(store.getFriendBadTarget(accountId), '42');
  delete require.cache[require.resolve('../src/models/store')];
  assert.equal(require('../src/models/store').getFriendBadTarget(accountId), '42');
});

test('不完整或冲突的范围在首个开关写入前被拒绝，失败不广播', async () => {
  const call = routes();
  const before = snapshots.length;
  const beforeConfig = store.getAutomation(accountId);
  for (const patch of [
    { friend_bad_control: null }, { friend_bad_control: { friend_bad: true } },
    { friend_bad_control: group('42'), friend: false },
    { friend_bad_control: group('42'), friend_bad: true }, { friendBadTarget: '' },
    ...[42, '0', ' 42', '42.0', String(Number.MAX_SAFE_INTEGER + 1), 'choose', 'invalid', null, []]
      .map(target => ({ friend_bad_control: group(target) })),
  ]) {
    assert.equal((await call('post /api/automation', { task: !beforeConfig.task, ...patch })).code, 400);
  }
  assert.equal(snapshots.length, before);
  assert.deepEqual(store.getAutomation(accountId), beforeConfig);
});

test('写盘异常时不更换目标、不广播，也不重置当日暂停', async t => {
  store.setAutomation('friend_bad_control', group('42'), accountId);
  store.saveFriendBadRetryDate('2099-01-01', accountId);
  const before = snapshots.length;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(dir, 'store.json')) throw new Error('simulated disk error');
    return rename(from, to);
  });
  await assert.rejects(provider.setAutomation(accountId, 'friend_bad_control', group('43')), /simulated disk error/);
  assert.equal(store.getFriendBadTarget(accountId), '42');
  assert.equal(store.getFriendBadRetryDate(accountId), '2099-01-01');
  assert.equal(snapshots.length, before);
});

test('沿用好友缓存，只列未拉黑对象；范围外的在线开关只允许移除', async () => {
  const call = routes();
  store.setFriendBlacklist(accountId, [43]);
  store.setAutomation('friend_bad_control', group('43'), accountId);
  store.saveFriendBadRetryDate('2099-01-01', accountId);
  store.setAutomation('friend_bad_control', group('42'), accountId);
  assert.equal(store.getFriendBadRetryDate(accountId), '2099-01-01');
  const res = await call('get /api/friends', null, { scope: 'bad' });
  assert.deepEqual(res.value.data, [{ gid: 42, name: 'Demo', level: 5 }]);
  store.setAutoBadFriendGids(accountId, [43, 42]);
  assert.equal((await call('get /api/friend-auto-bad')).value.target, '42');
  const remove = await call('post /api/friend-auto-bad/toggle', { gid: 43 });
  assert.equal(remove.value.ok, true);
  assert.equal((await call('post /api/friend-auto-bad/toggle', { gid: 43 })).code, 409);
  assert.deepEqual(store.getAutoBadFriendGids(accountId), [42]);
  store.setAutomation('friend_bad_control', group(''), accountId);
  assert.equal(store.getFriendBadTarget(accountId), '');
});
