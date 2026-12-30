'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-scene-'));
process.env.FARM_DATA_DIR = temporary;
process.env.FARM_ACCOUNT_ID = 'synthetic-scene';
after(() => fs.rmSync(temporary, { recursive: true, force: true }));

const { createGameSceneCoordinator, SCENE_METHOD, SCENE_SERVICE } = require('../src/runtime/game-scene-coordinator');
const codec = require('../src/services/ranch-codec');
const { loadProto, types } = require('../src/utils/proto');
const task = 'gamepb.taskpb.TaskService';
const restaurant = 'gamepb.restaurantpb.RestaurantService';
const heartbeat = 'gamepb.userpb.UserService';
const empty = Buffer.alloc(0);
const profile = { totalLimit: 80, perMethodLimit: 30, windowCount: 0 };
const sceneId = (method, body) => method === SCENE_METHOD
  ? codec.decode('PlayerSceneLoginRequest', body).global_scene_id : method;
const reply = id => ({ body: typeof id === 'number' ? codec.encode('PlayerSceneLoginReply', {
  global_scene_id: id, [({ 1: 'farm_scene_ext_data', 2: 'big_farm_scene_ext_data', 3: 'restaurant_scene_ext_data' })[id]]: Buffer.from([id]),
}) : empty });
const forbidden = () => assert.fail('unexpected gameplay callback');
function fixture({ respond = reply, ...overrides } = {}) {
  const state = { key: 'original', connected: true, level: 5, revision: 1, unlockedSceneIds: [1, 3] };
  const calls = [];
  const scene = createGameSceneCoordinator({
    identity: () => state, profile: () => profile,
    encodeScene: id => codec.encode('PlayerSceneLoginRequest', { global_scene_id: id }),
    decodeScene: body => codec.decode('PlayerSceneLoginReply', body),
    send: async (_service, method, body, _timeout, _extra, restore) => {
      const id = sceneId(method, body);
      assert.equal(restore, id === 1);
      calls.push(id);
      return respond(id);
    },
    ...overrides,
  });
  return { scene, calls, state };
}

test('两个场景编解码器均从第 12 字段读取餐厅初始快照', async () => {
  await loadProto();
  const wire = Buffer.from([8, 3, 98, 2, 18, 0]);
  for (const value of [types.PlayerSceneLoginReply.decode(wire), codec.decode('PlayerSceneLoginReply', wire)]) {
    assert.equal(value.global_scene_id, 3);
    assert.deepEqual([...value.restaurant_scene_ext_data], [18, 0]);
  }
});

test('餐厅需要当前登录列出场景 3，牧场的等级限制和传入参数都不能更改目标场景', async () => {
  const { scene, calls, state } = fixture();
  await assert.rejects(scene.run(forbidden, { scene: 3 }), { code: 'RANCH_LEVEL_REQUIRED' });
  for (const ids of [undefined, [], [1, 2], [1, '3']]) {
    state.unlockedSceneIds = ids;
    await assert.rejects(scene.runRestaurant(forbidden), { code: 'RESTAURANT_SCENE_UNCONFIRMED' });
  }
  await assert.rejects(scene.send(restaurant, 'GetRestaurant', empty), { outcome: 'not_sent' });
  state.unlockedSceneIds = [1, 3];
  await scene.runRestaurant(async ({ initial, assertCurrent }) => {
    assert.deepEqual([...initial], [3]);
    assertCurrent();
    assert.equal(scene.snapshot().scene, 3);
    await assert.rejects(scene.run(forbidden), { code: 'RANCH_BUSY' });
    await assert.rejects(scene.runRestaurant(forbidden), { code: 'RANCH_BUSY' });
    await assert.rejects(scene.send(SCENE_SERVICE, SCENE_METHOD, empty), { outcome: 'not_sent' });
    await scene.send(restaurant, 'GetRestaurant', empty);
    await assert.rejects(scene.send(task, 'ClaimTaskReward', empty), { code: 'RANCH_REQUEST_BOUND' });
  }, { scene: 2, maxCalls: 4 });
  state.level = 30;
  await scene.run(async () => {
    await assert.rejects(scene.runRestaurant(forbidden), { code: 'RANCH_BUSY' });
    await assert.rejects(scene.send(restaurant, 'GetRestaurant', empty), { outcome: 'not_sent' });
  }, { scene: 3 });
  assert.deepEqual(calls, [3, 'GetRestaurant', 1, 2, 1]);
});

test('餐厅场景号或快照不符时只恢复农场，不执行任务', async () => {
  for (const invalid of [reply(2), { body: Buffer.from([8, 3, 90, 1, 2]) }, { body: Buffer.from([8, 3, 98, 0]) }]) {
    const { scene, calls } = fixture({ respond: id => id === 3 ? invalid : reply(id) });
    await assert.rejects(scene.runRestaurant(forbidden), { code: 'RESTAURANT_SCENE_UNAVAILABLE' });
    assert.deepEqual(calls, [3, 1]);
  }
});

test('餐厅与牧场共用预算，收获优先，心跳不会排队', async () => {
  const budget = { ...profile, perMethodLimit: 2 };
  const { scene, calls } = fixture({ profile: () => budget });
  await assert.rejects(scene.runRestaurant(forbidden), { code: 'RANCH_BUDGET_BUSY' });
  Object.assign(budget, profile, { friendCount: 19, friendLimit: 20 });
  await assert.rejects(scene.runRestaurant(forbidden, { backgroundFriend: true }), { code: 'RANCH_BUDGET_BUSY' });
  let resume;
  const ready = new Promise(resolve => { resume = resolve; });
  const attempt = scene.runRestaurant(async () => {
    await ready;
    await scene.send(task, 'ClaimTaskReward', empty);
  });
  await scene.send(heartbeat, 'Heartbeat', empty);
  const harvest = scene.send('gamepb.plantpb.PlantService', 'Harvest', empty);
  resume();
  await assert.rejects(attempt, { code: 'RANCH_FARM_PRIORITY' });
  await harvest;
  assert.deepEqual(calls, [3, 'Heartbeat', 1, 'Harvest']);
});

test('餐厅开关变化、解锁信息消失、超时或换连接都禁止后续领奖', async () => {
  for (const change of ['revision', 'unlockedSceneIds', 'deadline', 'key']) {
    let time = 0;
    const { scene, calls, state } = fixture({ now: () => time });
    await assert.rejects(scene.runRestaurant(async () => {
      if (change === 'deadline') time = 12000;
      else if (change === 'key') state.key = 'new';
      else if (change === 'revision') state.revision++;
      else delete state.unlockedSceneIds;
      await scene.send(task, 'ClaimTaskReward', empty);
    }), { outcome: 'not_sent' });
    assert.deepEqual(calls, change === 'key' ? [3] : [3, 1]);
  }
});

test('切换连接时收到旧的进场回包，不改变新连接的农场场景', async () => {
  let resume;
  const { scene, state, calls } = fixture({ respond: () => new Promise(resolve => { resume = resolve; }) });
  const before = scene.runRestaurant(forbidden);
  state.key = 'new';
  scene.acceptsEvent('landsChanged');
  resume(reply(3));
  await assert.rejects(before, { code: 'RANCH_SESSION_CHANGED' });
  assert.equal(scene.snapshot().scene, 1);
  assert.deepEqual(calls, [3]);
});

test('餐厅领奖已经发送才换连接，只保留结果未知，不向新连接重放或恢复', async () => {
  const { scene, state, calls } = fixture({ respond: id => {
    if (id === 'ClaimTaskReward') state.key = 'replacement';
    return reply(id);
  } });
  await assert.rejects(scene.runRestaurant(async () => {
    await scene.send(task, 'ClaimTaskReward', empty);
    assert.fail('stale response must not update another login');
  }), error => error.outcome === 'unknown' && !error.isLocalRequestRejection);
  assert.deepEqual(calls, [3, 'ClaimTaskReward']);
  assert.equal(scene.snapshot().scene, 1);
});

test('场景回调结束后异步延迟的共享领奖不会落到农场', async () => {
  let late;
  let resume;
  const { scene, calls } = fixture();
  await scene.runRestaurant(() => {
    late = new Promise(resolve => { resume = resolve; }).then(() => scene.send(task, 'ClaimTaskReward', empty));
  });
  resume();
  await assert.rejects(late, { outcome: 'not_sent' });
  assert.deepEqual(calls, [3, 1]);
});

test('恢复失败保留原回执，恢复后只通知农场刷新任务，不重发餐厅领奖', async () => {
  let available = false;
  let refreshes = 0;
  const { scene, calls } = fixture({
    respond: id => id === 1 && !available ? reply(3) : reply(id),
    onFarmRestored: () => { refreshes++; },
  });
  const result = await scene.runRestaurant(async () => {
    await scene.send(task, 'ClaimTaskReward', empty);
    assert.equal(scene.acceptsEvent('taskInfoNotify'), false);
    return { claimed: true };
  });
  assert.deepEqual(result, { claimed: true, sceneRecoveryRequired: true });
  await assert.rejects(scene.send(task, 'TaskInfo', empty), { code: 'RANCH_SCENE_RECOVERING' });
  await scene.send(heartbeat, 'Heartbeat', empty);
  assert.equal(refreshes, 0);
  available = true;
  await scene.recover();
  assert.equal(scene.acceptsEvent('taskInfoNotify'), true);
  assert.equal(refreshes, 1);
  assert.deepEqual(calls, [3, 'ClaimTaskReward', 1, 1, 'Heartbeat', 1]);
});

// Exercise both network entry points with the real coordinator and no socket.
function ordinaryClient(rpc) {
  const filename = require.resolve('../src/utils/network');
  const localRequire = createRequire(filename);
  const context = vm.createContext({
    Buffer, module: { exports: {} }, rpc,
    require: name => name === '../runtime/own-quiet-wire' ? { install() {} } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  vm.runInContext('ws = { readyState: 1 }; sendMsgAsync = rpc;', context);
  return {
    network: context.module.exports, run: fn => fn(),
    notify() {
      context.notifyBody = types.EventMessage.encode({
        message_type: 'gamepb.taskpb.TaskInfoNotify',
        body: types.TaskInfoNotify.encode({ task_info: {} }).finish(),
      }).finish();
      vm.runInContext('handleNotify({ body: notifyBody })', context);
    },
  };
}

function residentClient(rpc) {
  const { encode, decode } = require('../src/runtime/session-codec');
  const gate = require('../src/runtime/business-gate').createBusinessGate('synthetic-business');
  const port = new EventEmitter();
  const userState = { level: 5 };
  let sequence = 0;
  const facts = () => ({ sequence: ++sequence, host: { hostId: 'synthetic-host' }, game: {
    connected: true, connectionEpoch: 1, loginEpoch: 1, configRevision: 1, userState, status: {}, clock: {},
  } });
  port.postMessage = message => {
    const args = decode(message.body);
    if (message.kind === 'business_request') {
      assert.equal(args.connectionEpoch, 1);
      assert.equal(args.configRevision, 1);
      const value = rpc(args.service, args.method, args.body);
      port.emit('message', { kind: 'game_reply', id: message.id, body: encode({ value: { facts: facts(), value } }) });
      return;
    }
    assert.equal(message.kind, 'business_sync');
    const value = args.method === 'network.getRequestProfile' ? profile : false;
    const data = encode({ value: { facts: facts(), value } });
    new Uint8Array(message.buffer, 8, data.length).set(data);
    const header = new Int32Array(message.buffer, 0, 2);
    Atomics.store(header, 1, data.length);
    Atomics.store(header, 0, 1);
  };
  const bridge = require('../src/runtime/session-business-bridge').createSessionBusinessBridge({ port, gate, initialFacts: facts() });
  bridge.setAppliedRevision(1);
  gate.activate();
  return {
    network: bridge.network, run: fn => gate.run('visit', fn),
    unlock() { userState.loginScene = { unlockedSceneIds: [1, 3] }; bridge.applyFacts(facts()); },
    notify: () => bridge.deliver({ facts: facts(), name: 'taskInfoNotify', args: encode([{}]) }),
  };
}

for (const client of [ordinaryClient, residentClient]) {
  test(`${client.name} 在同一连接进出餐厅并拦截餐厅任务推送`, async () => {
    await loadProto();
    const calls = [];
    const { network, run, unlock, notify } = client((_service, method, body) => {
      const id = sceneId(method, body);
      calls.push(id);
      return reply(id);
    });
    let refreshes = 0;
    let updates = 0;
    network.networkEvents.on('ranchSceneRestored', () => { refreshes++; });
    network.networkEvents.on('taskInfoNotify', () => { updates++; });
    await run(async () => {
      await assert.rejects(network.withRestaurantScene(forbidden), { code: 'RESTAURANT_SCENE_UNCONFIRMED' });
      if (unlock) unlock();
      else network.getUserState().loginScene = { unlockedSceneIds: [1, 3] };
      await network.withRestaurantScene(async ({ assertCurrent }) => {
        await network.sendMsgAsync(restaurant, 'GetRestaurant', empty);
        await notify();
        assertCurrent();
        assert.equal(updates, 0);
      });
      assert.equal(refreshes, 1);
      await notify();
      assert.equal(updates, 1);
    });
    assert.deepEqual(calls, [3, 'GetRestaurant', 1]);
  });
}
