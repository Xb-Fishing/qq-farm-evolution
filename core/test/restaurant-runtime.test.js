'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-runtime-'));
process.env.FARM_DATA_DIR = dir;
process.env.FARM_ACCOUNT_ID = 'kitchen';
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { createWorkerManager } = require('../src/runtime/worker-manager');
const { createDataProvider } = require('../src/runtime/data-provider');
const { registerAdminActivityRoutes } = require('../src/controllers/admin-activity-routes');
const { createScheduler } = require('../src/services/scheduler');
const { createGameSceneCoordinator, SCENE_METHOD } = require('../src/runtime/game-scene-coordinator');
const codec = require('../src/services/restaurant-codec');
const scenes = require('../src/services/ranch-codec');
const service = require('../src/services/restaurant-service');
const network = require('../src/utils/network');
const worker = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');

async function fixture(t) {
  const account = { id: 'kitchen', platform: 'qq', name: '餐厅测试', code: 'fixture' };
  const getAccounts = () => ({ accounts: [account] });
  const workers = {};
  const proc = Object.assign(new EventEmitter(), { send() {}, exitCode: null, signalCode: null });
  const manager = createWorkerManager({
    workers, getAccounts, fork: () => proc, runtimeMode: 'fork', processRef: { env: {} },
    globalLogs: [], workerScriptPath: '', mainEntryPath: '', log() {}, addAccountLog() {},
    normalizeStatusForPanel: x => x, buildConfigSnapshotForAccount: () => ({}),
    getOfflineAutoDeleteMs: () => Infinity, triggerOfflineReminder() {}, addOrUpdateAccount() {}, deleteAccount() {},
  });
  t.after(() => createScheduler('worker_manager').clearAll());
  assert.equal(manager.startWorker(account), true);
  workers.kitchen.status = { connection: { connected: true } };
  const state = { ws: { readyState: 1 }, grant: true, claimed: false, schedule: 0, calls: [], methods: [] };
  const scene = createGameSceneCoordinator({
    identity: () => ({ key: 'test', connected: true, revision: 9, unlockedSceneIds: [1, 3] }),
    profile: () => ({ totalLimit: 90, perMethodLimit: 30, windowCount: 0 }),
    encodeScene: id => scenes.encode('PlayerSceneLoginRequest', { global_scene_id: id }),
    decodeScene: body => scenes.decode('PlayerSceneLoginReply', body),
    async send(name, method, body) {
      if (method === SCENE_METHOD) {
        const id = Number(scenes.decode('PlayerSceneLoginRequest', body).global_scene_id);
        state.calls.push(id);
        return { body: scenes.encode('PlayerSceneLoginReply', { global_scene_id: id,
          [id === 3 ? 'restaurant_scene_ext_data' : 'farm_scene_ext_data']: Buffer.from([1]) }) };
      }
      state.calls.push(method);
      if (method === 'GetRestaurant') return { body: codec.encode('GetRestaurantReply', {
        restaurant: state.missingShop ? undefined : { profile: { name: '春日餐厅', level: 8, exp: 83 } },
      }) };
      if (method === 'TaskInfo') {
        assert.deepEqual([...body], [8, 3]);
        state.beforeRead?.();
        return { body: codec.encode('TaskInfoReply', { task_info: { daily_tasks: [{
          id: 807, task_type: 8, desc: '接待两位客人', is_claimed: state.claimed, is_unlocked: true,
          progress: 2, total_progress: 2, rewards: [{ id: 1034, count: 20 }],
        }] } }) };
      }
      if (method === 'ClaimTaskReward') {
        assert.equal(name, 'gamepb.taskpb.TaskService');
        assert.deepEqual(codec.decode('ClaimTaskRewardRequest', body), { id: '807' });
        state.claimed = true;
        return { body: codec.encode('ClaimTaskRewardReply', { items: [{ id: 1034, count: 20 }] }) };
      }
      throw new Error('Unexpected game method');
    },
  });
  for (const [method, fn] of Object.entries({
    isConnected: () => true, getWs: () => state.ws, getUserState: () => ({ gid: 123, loginScene: { farmConfirmedAt: 1 } }),
    withRestaurantScene: scene.runRestaurant, sendMsgAsync: scene.send,
  })) t.mock.method(network, method, fn);
  const ctx = {
    isRunning: true, loginReady: true, getWs: () => state.ws, unifiedSchedulerRunning: true, unifiedTickActive: false,
    friendSyncPaused: false, refreshRestaurantSchedule() { state.schedule++; }, scheduleUnifiedNextTick() {},
    require(name) { assert.equal(name, '../services/restaurant-service'); return service; },
    sendToMaster(message) { proc.emit('message', structuredClone(message)); },
  };
  const start = worker.indexOf('const FRIEND_PANEL_ENTRY_METHODS =');
  const end = worker.indexOf('// ==================== 每日礼包总览', start);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(worker.slice(start, end), ctx);
  proc.send = msg => {
    if (msg.type !== 'api_call') return;
    state.methods.push(msg.method);
    return ctx.handleApiCall(structuredClone(msg));
  };
  const provider = createDataProvider({ getAccounts, workers, callWorkerApi: manager.callWorkerApi,
    buildDefaultStatus: () => ({}), normalizeStatusForPanel: x => x });
  const app = express();
  app.use(express.json());
  registerAdminActivityRoutes({
    app, provider, getAccountIdFromRequest: req => req.get('x-account-id'),
    canAccessAccount: (_, id) => state.grant && id === account.id,
    requireAdminToken: (_, res) => res.sendStatus(403),
    sendProviderError: (res, error) => res.status(503).json({ ok: false, error: error.message }),
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  function request(api, body, id = account.id) {
    const address = server.address();
    return new Promise((resolve, reject) => {
      const req = require('node:http').request({
        host: address.address, port: address.port, path: `/api/restaurant/${api}`,
        method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-account-id': id },
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, ...JSON.parse(data) }); }
          catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  }
  return { state, request, ctx, server, app, account };
}

test('餐厅经 HTTP、账号路由、Worker 和场景 3 领取一次，重放与撤权均被拦截', async t => {
  const { state, request, ctx } = await fixture(t);
  assert.equal((await request('state', undefined, 'other')).status, 403);
  assert.equal((await request('state?view=invalid')).status, 400);
  assert.deepEqual(state.methods, []);
  const settings = (await request('automation')).data;
  assert.equal(settings.policy.enabled, false);
  assert.equal((await request('automation', { revision: settings.revision, policy: {
    ...settings.policy, enabled: true, mooch: true,
  } })).ok, false);
  const saved = await request('automation', { revision: settings.revision, policy: {
    ...settings.policy, enabled: true, tasks: true,
  } });
  assert.equal(saved.ok, true);
  assert.equal(state.schedule, 1);
  assert.equal((await request('automation')).data.policy.tasks, true);
  assert.deepEqual(state.calls, []);
  state.missingShop = true;
  const preview = await request('state?view=tasks');
  assert.equal(preview.ok, true);
  assert.equal(preview.data.shopUnconfirmed, true);
  assert.equal(preview.data.profile, null);
  assert.equal(preview.data.rows[0].label, '接待两位客人');
  assert.deepEqual(preview.data.actions, []);
  assert.deepEqual(state.calls.splice(0), [3, 'GetRestaurant', 'TaskInfo', 1]);
  state.missingShop = false;
  const snapshot = await request('state?view=tasks');
  assert.equal(snapshot.data.profile.name, '春日餐厅');
  assert.deepEqual(state.calls, [3, 'GetRestaurant', 'TaskInfo', 1]);
  const action = { quoteId: snapshot.data.actions[0].quoteId };
  assert.equal((await request('operate', { ...action, id: 7 })).status, 400);
  const result = (await request('operate', action)).data;
  assert.equal(result.confirmed, true);
  assert.equal(result.rewards[0].count, '20');
  assert.equal((await request('operate', action)).ok, false);
  const updated = (await request('state')).data;
  assert.equal(updated.rows[0].status, '已领取');
  assert.deepEqual(updated.actions, []);
  assert.equal(state.calls.filter(method => method === 'ClaimTaskReward').length, 1);
  ctx.loginReady = false;
  assert.equal((await request('state')).ok, false);
  ctx.loginReady = true;
  state.beforeRead = () => { state.grant = false; };
  const denied = await request('state');
  assert.equal(denied.status, 403);
  assert.equal(denied.data, undefined);
  assert.equal(state.calls.at(-1), 1);
});
