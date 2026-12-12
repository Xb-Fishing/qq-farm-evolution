const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codec = require('../src/services/ranch-codec');
const { createGameSceneCoordinator } = require('../src/runtime/game-scene-coordinator');
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(extra = {}) {
  const calls = []; const saved = []; const scheduled = [];
  const identity = { key: 'synthetic-connection', connected: true, level: 30, revision: 1 };
  let urgent = false; let handler = async () => ({ body: Buffer.alloc(0) });
  const scene = createGameSceneCoordinator({
    identity: () => identity, priority: () => urgent,
    profile: () => ({ totalLimit: 80, perMethodLimit: 30, windowCount: 0, top: [] }),
    encodeScene: id => codec.encode('PlayerSceneLoginRequest', { global_scene_id: id }),
    decodeScene: body => codec.decode('PlayerSceneLoginReply', body),
    save: value => saved.push(value),
    scheduleRecovery: delay => { scheduled.push(delay); return true; }, cancelRecovery() {},
    send: async (service, method, body, timeout, options, restore) => {
      const id = method === 'PlayerSceneLogin' ? codec.decode('PlayerSceneLoginRequest', body).global_scene_id : null;
      calls.push({ service, method, id, restore });
      if (id) return { body: codec.encode('PlayerSceneLoginReply', { global_scene_id: id,
        ...(id === 2 ? { big_farm_scene_ext_data: Buffer.from([1]) } : { farm_scene_ext_data: Buffer.from([1]) }) }) };
      return handler(service, method, body, timeout, options);
    }, ...extra,
  });
  return { scene, calls, saved, scheduled, identity, setUrgent: v => { urgent = v; }, handler: fn => { handler = fn; } };
}

test('scene lease drains farm calls, reads ranch, and restores before queued farm work', async () => {
  const f = fixture(); const gate = deferred();
  f.handler(async (_s, m) => m === 'AllLands' ? gate.promise : { body: Buffer.alloc(0) });
  const farm = f.scene.send('gamepb.plantpb.PlantService', 'AllLands', Buffer.alloc(0), 1000);
  const ranch = f.scene.run(async () => {
    await f.scene.send('gamepb.itempb.ItemService', 'GetBag', Buffer.alloc(0), 1000);
    return { data: 1 };
  });
  await tick(); assert.equal(f.calls.some(c => c.id === 2), false);
  gate.resolve({ body: Buffer.alloc(0) }); await farm; assert.equal((await ranch).sceneRecoveryRequired, false);
  assert.deepEqual(f.calls.map(c => c.id || c.method), ['AllLands', 2, 'GetBag', 1]);
  assert.deepEqual(f.saved.map(s => s.scene), [0, 1]);
});

test('优先农场请求在慢读结束前唤醒尚未切场的牧场，慢读晚失败后可以重新进入', async () => {
  const f = fixture();
  const gate = deferred();
  const lateFailure = new Error('慢读晚失败');
  f.handler(async (_, method) => method === 'GetAll' ? gate.promise : {});
  const slowRead = f.scene.send('gamepb.friendpb.FriendService', 'GetAll', Buffer.alloc(0), 1000);
  slowRead.catch(() => {});
  const ranch = f.scene.run(() => assert.fail('牧场不应进入回调'));
  ranch.catch(() => {});
  const urgentMethods = ['Harvest', 'Steal', 'AllLands'];
  const urgent = urgentMethods.map(method => f.scene.send('gamepb.plantpb.PlantService', method, Buffer.alloc(0), 1000));
  urgent.forEach(request => request.catch(() => {}));
  try {
    await tick();
    assert.deepEqual(f.calls.map(call => call.id || call.method), ['GetAll', ...urgentMethods]);
    assert.deepEqual(f.saved, []);
    await assert.rejects(ranch, { code: 'RANCH_FARM_PRIORITY' });
    await Promise.all(urgent);
    gate.reject(lateFailure);
    await assert.rejects(slowRead, error => error === lateFailure);
    await f.scene.run(async () => ({}));
    assert.deepEqual(f.calls.map(call => call.id || call.method), ['GetAll', ...urgentMethods, 2, 1]);
  } finally {
    gate.resolve({});
    await Promise.allSettled([slowRead, ranch, ...urgent]);
  }
});

for (const change of ['断开', '更换']) {
  test(`牧场等待慢读时连接${change}，旧连接的优先请求不会发出`, async () => {
    const f = fixture();
    const gate = deferred();
    f.handler(async (_, method) => method === 'GetAll' ? gate.promise : {});
    const slowRead = f.scene.send('gamepb.friendpb.FriendService', 'GetAll', Buffer.alloc(0), 1000);
    const ranch = f.scene.run(() => assert.fail('牧场不应进入回调'));
    ranch.catch(() => {});
    const harvest = f.scene.send('gamepb.plantpb.PlantService', 'Harvest', Buffer.alloc(0), 1000);
    harvest.catch(() => {});
    if (change === '断开') f.identity.connected = false;
    else f.identity.key = 'replacement';
    try {
      await tick();
      assert.equal(f.scene.snapshot().busy, false);
      await assert.rejects(ranch, { code: 'RANCH_SESSION_CHANGED' });
      await assert.rejects(harvest, { code: 'RANCH_SESSION_CHANGED' });
      assert.deepEqual(f.calls.map(call => call.id || call.method), ['GetAll']);
      assert.deepEqual(f.saved, []);
      gate.resolve({});
      await slowRead;
      f.identity.connected = true;
      await f.scene.run(async () => ({}));
      assert.deepEqual(f.calls.map(call => call.id || call.method), ['GetAll', 2, 1]);
    } finally {
      gate.resolve({});
      await Promise.allSettled([slowRead, ranch, harvest]);
    }
  });
}

test('普通请求不提前结束切场等待，超时后不补发且可以重新进入', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const gate = deferred();
  f.handler(async (_, method) => method === 'GetAll' ? gate.promise : {});
  const slow = f.scene.send('gamepb.friendpb.FriendService', 'GetAll', Buffer.alloc(0), 5000);
  const ranch = assert.rejects(f.scene.run(() => assert.fail('旧请求未结束')), { code: 'RANCH_FARM_BUSY' });
  const queued = assert.rejects(f.scene.send('gamepb.itempb.ItemService', 'GetBag', Buffer.alloc(0), 100),
    { code: 'LOCAL_REQUEST_TIMEOUT', outcome: 'not_sent' });
  try {
    t.mock.timers.tick(100);
    await queued;
    assert.equal(f.scene.snapshot().busy, true);
    t.mock.timers.tick(1400);
    await ranch;
    assert.equal(f.scene.snapshot().busy, false);
    assert.deepEqual(f.saved, []);
  } finally {
    gate.resolve({});
    await slow;
  }
  await f.scene.run(async () => ({}));
  assert.deepEqual(f.calls.map(call => call.id || call.method), ['GetAll', 2, 1]);
});

test('priority request during a ranch read cancels later ranch writes and runs after restoration', async () => {
  const f = fixture(); const gate = deferred(); const entered = deferred();
  f.handler(async (_s, m) => { if (m === 'GetBag') { entered.resolve(); return gate.promise; } return { body: Buffer.alloc(0) }; });
  const ranch = f.scene.run(async () => {
    await f.scene.send('gamepb.itempb.ItemService', 'GetBag', Buffer.alloc(0), 1000);
    await f.scene.send('gamepb.animalpb.AnimalService', 'PlaceAnimal', Buffer.alloc(0), 1000);
  }); ranch.catch(() => {});
  await entered.promise;
  const harvest = f.scene.send('gamepb.plantpb.PlantService', 'Harvest', Buffer.alloc(0), 1000);
  gate.resolve({ body: Buffer.alloc(0) });
  await assert.rejects(ranch, { code: 'RANCH_FARM_PRIORITY' }); await harvest;
  assert.equal(f.calls.some(c => c.method === 'PlaceAnimal'), false);
  assert.ok(f.calls.findIndex(c => c.id === 1) < f.calls.findIndex(c => c.method === 'Harvest'));
});

test('known imminent harvest and insufficient budget reject before any scene request', async () => {
  const f = fixture(); f.setUrgent(true);
  await assert.rejects(f.scene.run(async () => {}), { code: 'RANCH_FARM_PRIORITY' }); assert.equal(f.calls.length, 0);
  const b = fixture({ profile: () => ({ totalLimit: 80, perMethodLimit: 30, windowCount: 75, top: [] }) });
  await assert.rejects(b.scene.run(async () => {}), { code: 'RANCH_BUDGET_BUSY' }); assert.equal(b.calls.length, 0);
});

test('policy change stops resource calls but uses fixed scene1 restoration path; scene2 task notifications are withheld', async () => {
  const f = fixture();
  await assert.rejects(f.scene.run(async () => {
    assert.equal(f.scene.acceptsEvent('taskInfoNotify'), false);
    assert.equal(f.scene.acceptsEvent('landsChanged'), true);
    f.identity.revision++;
    await f.scene.send('gamepb.animalpb.AnimalService', 'PlaceAnimal', Buffer.alloc(0));
  }), { code: 'RANCH_SETTINGS_CHANGED' });
  assert.deepEqual(f.calls.map(c => c.id), [2, 1]);
  assert.equal(f.calls.at(-1).restore, true);
  assert.equal(f.scene.acceptsEvent('taskInfoNotify'), true);
});

test('restore failure quarantines only scene business, preserves heartbeat and schedules bounded recovery', async () => {
  let restoreWorks = false; const calls = [];
  const f = fixture({ send: async (s, m, body) => {
    calls.push(m);
    if (m !== 'PlayerSceneLogin') return { body: Buffer.alloc(0) };
    const id = codec.decode('PlayerSceneLoginRequest', body).global_scene_id;
    if (id === 1 && !restoreWorks) throw new Error('synthetic transport interruption');
    return { body: codec.encode('PlayerSceneLoginReply', { global_scene_id: id,
      ...(id === 2 ? { big_farm_scene_ext_data: Buffer.from([1]) } : { farm_scene_ext_data: Buffer.from([1]) }) }) };
  } });
  const result = await f.scene.run(async () => ({ outcome: 'confirmed' }));
  assert.equal(result.outcome, 'confirmed'); assert.equal(result.sceneRecoveryRequired, true);
  await assert.rejects(f.scene.send('gamepb.plantpb.PlantService', 'Harvest', Buffer.alloc(0)), { code: 'RANCH_SCENE_RECOVERING' });
  await f.scene.send('gamepb.userpb.UserService', 'Heartbeat', Buffer.alloc(0));
  assert.ok(calls.includes('Heartbeat')); assert.ok(!calls.includes('Harvest')); assert.ok(f.scheduled.length > 0);
  restoreWorks = true; await f.scene.recover();
  await f.scene.send('gamepb.plantpb.PlantService', 'Harvest', Buffer.alloc(0)); assert.ok(calls.includes('Harvest'));
});

test('intent persistence failure sends zero requests; a retained recovery marker survives worker replacement', async () => {
  const f = fixture({ save: () => { throw new Error('synthetic write failure'); } });
  await assert.rejects(f.scene.run(async () => {})); assert.equal(f.calls.length, 0);
  const restored = fixture({ load: () => ({ identity: 'synthetic-connection', scene: 0 }) });
  assert.equal(restored.scene.snapshot().recoveryRequired, true);
  await restored.scene.recover(); assert.equal(restored.scene.snapshot().scene, 1);
});

test('scene-entry rejection keeps the existing farm connection and does not enter ranch gameplay', async () => {
  const calls = []; let callbacks = 0;
  const f = fixture({ send: async (_s, method, body) => {
    assert.equal(method, 'PlayerSceneLogin');
    const id = codec.decode('PlayerSceneLoginRequest', body).global_scene_id; calls.push(id);
    if (id === 2) throw Object.assign(new Error('synthetic server rejection'), { isServerBusinessError: true, serverErrorCode: 1045002 });
    return { body: codec.encode('PlayerSceneLoginReply', { global_scene_id: 1, farm_scene_ext_data: Buffer.from([1]) }) };
  } });
  await assert.rejects(f.scene.run(async () => { callbacks++; }), { code: 'RANCH_SESSION_UPDATE_REQUIRED' });
  assert.equal(callbacks, 0); assert.deepEqual(calls, [2, 1]);
  assert.equal(f.scene.snapshot().scene, 1); assert.equal(f.scene.snapshot().recoveryRequired, false);
});

test('disabled communication budgets permit ranch admission but preserve harvest priority', async () => {
  const f = fixture({ profile: () => ({ policySupported: true, enabled: false, totalLimit: 1, perMethodLimit: 1, windowCount: 100, top: [] }) });
  await f.scene.run(async () => ({ ok: true }));
  assert.deepEqual(f.calls.map(call => call.id), [2, 1]);
  f.setUrgent(true); const before = f.calls.length;
  await assert.rejects(f.scene.run(async () => {}), { code: 'RANCH_FARM_PRIORITY' });
  assert.equal(f.calls.length, before);
});

for (const outcome of ['confirmed', 'failed']) {
  test(`delayed ${outcome} restoration cannot change the new connection scene`, async () => {
    const entered = deferred();
    const oldReply = deferred();
    const farmReads = [];
    let restoreCalls = 0;
    const f = fixture({
      load: () => ({ identity: 'synthetic-connection', scene: 0 }),
      send: async (_service, method, _body, _timeout, _options, restoring) => {
        if (!restoring) {
          farmReads.push(method);
          return { body: Buffer.alloc(0) };
        }
        if (++restoreCalls === 1 && outcome === 'failed') throw new Error('first synthetic failure');
        entered.resolve();
        return oldReply.promise;
      },
    });
    const oldRecovery = f.scene.recover().then(value => ({ value }), error => ({ error: error.message }));
    await entered.promise;

    f.identity.key = 'new-synthetic-connection';
    const readFarm = () => f.scene.send('gamepb.plantpb.PlantService', 'AllLands', Buffer.alloc(0));
    await readFarm();
    if (outcome === 'confirmed') {
      oldReply.resolve({ body: codec.encode('PlayerSceneLoginReply', {
        global_scene_id: 1, farm_scene_ext_data: Buffer.from([1]),
      }) });
    } else {
      oldReply.reject(new Error('last synthetic failure'));
    }

    assert.deepEqual(await oldRecovery, { value: true });
    assert.equal(f.scene.snapshot().scene, 1);
    assert.deepEqual(f.saved, []);
    await readFarm();
    assert.deepEqual(farmReads, ['AllLands', 'AllLands']);
  });
}

for (const session of [false, true]) {
  test(`bound ranch recovery keeps its deadline and retries without replay (${session ? 'session' : 'legacy'})`, async t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ranch-scene-recovery-'));
    const env = { FARM_DATA_DIR: root, FARM_ACCOUNT_ID: 'synthetic-scene-recovery' };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    const { bindRanchScene } = require('../src/runtime/ranch-scene-binding');
    const { createScheduler, getSchedulerRegistrySnapshot } = require('../src/services/scheduler');
    const { setBusinessGate } = require('../src/services/business-state');
    const { createBusinessGate } = require('../src/runtime/business-gate');
    const timers = require('../src/services/session-scheduler');
    let gate = session ? createBusinessGate('synthetic-scene-business') : null;
    setBusinessGate(gate);
    t.after(() => {
      timers.pauseSessionSchedulers();
      createScheduler('ranch_scene').clearAll();
      setBusinessGate(null);
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      fs.rmSync(root, { recursive: true, force: true });
    });

    const calls = [];
    const identity = { key: 'connection-1', connected: true, level: 30, revision: 1 };
    const pendingRestore = deferred();
    let restoreCount = 0;
    let restoreWorks = false;
    const empty = Buffer.alloc(0);
    const farm = 'gamepb.plantpb.PlantService';
    const animal = 'gamepb.animalpb.AnimalService';
    const shop = 'gamepb.mallpb.MallService';
    const options = {
      identity: () => identity,
      profile: () => ({ totalLimit: 80, perMethodLimit: 30, windowCount: 0, top: [] }),
      send: async (_service, method, body, _timeout, _extra, restoration) => {
        const id = method === 'PlayerSceneLogin' ? codec.decode('PlayerSceneLoginRequest', body).global_scene_id : null;
        calls.push({ action: id || method, at: Date.now(), connection: identity.key, restoration });
        if (id === 1 && ++restoreCount === 3) return pendingRestore.promise;
        if (id === 1 && !restoreWorks) throw new Error('synthetic restoration failure');
        if (!id) return { body: empty };
        return { body: codec.encode('PlayerSceneLoginReply', { global_scene_id: id,
          ...(id === 2 ? { big_farm_scene_ext_data: Buffer.from([1]) } : { farm_scene_ext_data: Buffer.from([1]) }) }) };
      },
    };
    let scene = bindRanchScene(options);
    if (session) { gate.activate(); timers.resumeSessionSchedulers(); }
    const recoveryTask = () => getSchedulerRegistrySnapshot('ranch_scene').schedulers[0]?.tasks[0];
    const advance = async ms => { t.mock.timers.tick(ms); await tick(); };
    const blocked = { code: 'RANCH_SCENE_RECOVERING', outcome: 'not_sent', isLocalRequestRejection: true };
    const unexpectedRanchCallback = () => assert.fail('blocked ranch callback ran');
    const startRanch = () => scene.run(async () => {
      await scene.send(animal, 'BuyAnimal', empty);
      return { outcome: 'confirmed' };
    });

    assert.deepEqual(await startRanch(), { outcome: 'confirmed', sceneRecoveryRequired: true });
    assert.equal(recoveryTask().nextRunAt, 11000);
    for (let i = 0; i < 2; i++) {
      await advance(400);
      await assert.rejects(scene.send(farm, 'AllLands', empty), blocked);
      await assert.rejects(scene.run(unexpectedRanchCallback), blocked);
    }
    await assert.rejects(scene.send(shop, 'BuyGoods', empty), blocked);
    await scene.send('gamepb.userpb.UserService', 'Heartbeat', empty);
    assert.equal(recoveryTask().nextRunAt, 11000);
    assert.deepEqual(calls.map(call => call.action), [2, 'BuyAnimal', 1, 1, 'Heartbeat']);

    await advance(200);
    assert.equal(calls.at(-1).at, 11000);
    assert.equal(calls.at(-1).restoration, true);
    const manual = assert.rejects(scene.recover(), /synthetic restoration failure/);
    await assert.rejects(scene.send(farm, 'AllLands', empty), blocked);
    assert.equal(restoreCount, 3);
    pendingRestore.reject(new Error('synthetic restoration failure'));
    await manual;
    assert.equal(restoreCount, 4);
    assert.equal(recoveryTask().nextRunAt, 13000);

    if (session) {
      timers.pauseSessionSchedulers();
      await gate.quiesce();
      const saved = timers.captureSessionSchedulers();
      assert.equal(saved.namespaces.find(scope => scope.name === 'ranch_scene').identity, identity.key);
      await advance(500);
      assert.equal(restoreCount, 4);
      gate = createBusinessGate('synthetic-replacement-business');
      setBusinessGate(gate);
      scene = bindRanchScene(options);
      timers.restoreSessionSchedulers(saved);
      gate.activate();
      timers.resumeSessionSchedulers();
      assert.equal(recoveryTask().nextRunAt, 13000);
    }
    await advance(12999 - Date.now());
    await assert.rejects(scene.send(farm, 'AllLands', empty), blocked);
    assert.equal(restoreCount, 4);
    await advance(1);
    assert.equal(restoreCount, 6);
    assert.equal(recoveryTask().nextRunAt, 17000);
    restoreWorks = true;
    await advance(4000);
    assert.equal(scene.snapshot().scene, 1);
    assert.equal(recoveryTask(), undefined);
    await scene.send(farm, 'Harvest', empty);
    await scene.send(farm, 'Steal', empty);
    assert.deepEqual(calls.map(call => call.action), [2, 'BuyAnimal', 1, 1, 'Heartbeat', 1, 1, 1, 1, 1, 'Harvest', 'Steal']);

    restoreWorks = false;
    await startRanch();
    assert.equal(recoveryTask().nextRunAt, 18000);
    identity.key = 'connection-2';
    await scene.send(farm, 'AllLands', empty);
    assert.equal(recoveryTask(), undefined);
    const before = calls.length;
    await advance(30000);
    assert.equal(calls.length, before);
    assert.deepEqual(calls.at(-1), { action: 'AllLands', at: 17000, connection: 'connection-2', restoration: false });

    await startRanch();
    assert.equal(recoveryTask().nextRunAt, 48000);
    restoreWorks = true;
    await scene.recover();
    assert.equal(recoveryTask(), undefined);
    const afterManual = calls.length;
    await advance(1000);
    assert.equal(calls.length, afterManual);

    if (session) {
      const capture = async () => {
        timers.pauseSessionSchedulers();
        await gate.quiesce();
        return timers.captureSessionSchedulers();
      };
      const resume = () => { gate.activate(); timers.resumeSessionSchedulers(); };
      const transfer = (checkpoint, key) => {
        identity.key = key;
        gate = createBusinessGate(key);
        setBusinessGate(gate);
        scene = bindRanchScene(options);
        timers.restoreSessionSchedulers(checkpoint);
        resume();
      };
      const ranchScope = checkpoint => checkpoint.namespaces.find(scope => scope.name === 'ranch_scene');
      assert.equal(ranchScope(await capture()), undefined);
      resume();

      restoreWorks = false;
      await startRanch();
      const oldCheckpoint = await capture();
      const oldDeadline = recoveryTask().nextRunAt;
      assert.equal(ranchScope(oldCheckpoint).timers[0].nextRunAt, oldDeadline);
      const legacyCheckpoint = structuredClone(oldCheckpoint);
      delete ranchScope(legacyCheckpoint).identity;
      transfer(legacyCheckpoint, identity.key);
      assert.equal(recoveryTask().nextRunAt, oldDeadline);
      await capture();
      transfer(oldCheckpoint, 'connection-3');
      assert.equal(ranchScope(await capture()), undefined);
      resume();
      await advance(400);
      await startRanch();
      const newDeadline = Date.now() + 1000;
      assert.equal(recoveryTask().nextRunAt, newDeadline);
      restoreWorks = true;
      const beforeStaleDeadline = calls.length;
      await advance(oldDeadline - Date.now());
      assert.equal(calls.length, beforeStaleDeadline);
      await advance(newDeadline - Date.now());
      assert.equal(scene.snapshot().scene, 1);
      assert.equal(calls.length, beforeStaleDeadline + 1);

      restoreWorks = false;
      await startRanch();
      const staleCheckpoint = await capture();
      transfer(staleCheckpoint, 'connection-4');
      const beforeOldTimeout = calls.length;
      await advance(1000);
      assert.equal(recoveryTask(), undefined);
      assert.equal(calls.length, beforeOldTimeout);
      await startRanch();
      assert.equal(recoveryTask().delayMs, 1000);

      await advance(400);
      const priorCheckpoint = await capture();
      const priorDeadline = recoveryTask().nextRunAt;
      const markerName = fs.readdirSync(root).find(name => name.startsWith('ranch-scene-'));
      assert.ok(markerName);
      const marker = path.join(root, markerName);
      assert.equal(path.dirname(fs.realpathSync(marker)), root);
      fs.writeFileSync(marker, 'synthetic unreadable marker');
      transfer(priorCheckpoint, 'connection-5');
      const bootstrapDeadline = Date.now() + 1000;
      assert.equal(recoveryTask().nextRunAt, bootstrapDeadline);
      assert.equal(ranchScope(await capture()).identity, 'connection-5');
      resume();
      restoreWorks = true;
      const beforePriorDeadline = calls.length;
      await advance(priorDeadline - Date.now());
      assert.equal(calls.length, beforePriorDeadline);
      await advance(bootstrapDeadline - Date.now());
      assert.equal(calls.length, beforePriorDeadline + 1);
      assert.equal(scene.snapshot().scene, 1);

      restoreWorks = false;
      await startRanch();
      await advance(400);
      const sameConnectionCheckpoint = await capture();
      const sameConnectionDeadline = recoveryTask().nextRunAt;
      assert.equal(path.dirname(fs.realpathSync(marker)), root);
      fs.unlinkSync(marker);
      transfer(sameConnectionCheckpoint, identity.key);
      assert.equal(scene.snapshot().recoveryRequired, true);
      assert.equal(recoveryTask().nextRunAt, sameConnectionDeadline);
      await assert.rejects(scene.send(farm, 'AllLands', empty), blocked);
      const beforeSameConnectionDeadline = calls.length;
      restoreWorks = true;
      await advance(sameConnectionDeadline - Date.now());
      assert.equal(calls.length, beforeSameConnectionDeadline + 1);
      assert.equal(scene.snapshot().scene, 1);
    }
  });
}

test('stale steal due yields only while stealing can actually run', () => {
  const { ranchPriorityReasons } = require('../src/runtime/ranch-scene-binding');
  const behavior = { ownHarvestIsDue: () => false, ownHarvestIsImminent: () => false,
    stealIsDue: () => true, stealIsImminent: () => true };
  assert.deepEqual(ranchPriorityReasons({ behavior, ownQuietActive: false, paused: false, urgent: false, withinMs: 22000 }), ['steal_due']);
  // 免打扰/待机保护期间偷菜调度暂停，牧场不应整夜让位。
  assert.deepEqual(ranchPriorityReasons({ behavior, ownQuietActive: false, paused: true, urgent: false, withinMs: 22000 }), []);
  assert.deepEqual(ranchPriorityReasons({ behavior, stealEnabled: false, paused: false, withinMs: 22000 }), []);
  // 自己的成熟收获在暂停期间仍然受保护。
  const ownDue = { ...behavior, ownHarvestIsDue: () => true };
  assert.deepEqual(ranchPriorityReasons({ behavior: ownDue, ownQuietActive: false, paused: true, urgent: false, withinMs: 22000 }), ['harvest_due']);
  const ownSoon = { ...behavior, stealIsDue: () => false, ownHarvestIsImminent: ms => ms === 22000 };
  assert.deepEqual(ranchPriorityReasons({ behavior: ownSoon, ownQuietActive: false, paused: true, urgent: false, withinMs: 22000 }), ['harvest_imminent']);
});

test('farm work waiting for a ranch lease cannot cross into a replacement connection', async () => {
  const f = fixture();
  const gate = deferred();
  const active = f.scene.run(() => gate.promise);
  await tick();
  const farm = f.scene.send('gamepb.plantpb.PlantService', 'Harvest', Buffer.alloc(0), 1000);
  await assert.rejects(f.scene.run(async () => ({})), { code: 'RANCH_FARM_BUSY' });
  f.identity.key = 'replacement';
  gate.resolve({});
  await active;
  await assert.rejects(farm, { code: 'RANCH_SESSION_CHANGED' });
  assert.equal(f.calls.filter(call => call.method === 'Harvest').length, 0);
});

test('a farm summary already in progress prevents a manual ranch scene before any transport or lease', async () => {
  const { bindRanchScene, setFarmStealRunningProbe } = require('../src/runtime/ranch-scene-binding');
  let sends = 0;
  const scene = bindRanchScene({
    identity: () => ({ key: 'fixture-summary', connected: true, level: 30, revision: 1 }),
    send: async () => { sends++; },
  });
  setFarmStealRunningProbe(() => true);
  try {
    await assert.rejects(scene.run(async () => {}), { code: 'RANCH_FARM_PRIORITY' });
    assert.equal(sends, 0);
    assert.equal(scene.snapshot().scene, 1);
  } finally { setFarmStealRunningProbe(undefined); }
});

test('牧场后台名单和好友访问额度不足时在切场景前退让，保留农场可用请求', async () => {
  const profile = { totalLimit: 180, perMethodLimit: 30, windowCount: 70, friendCount: 68, friendLimit: 80,
    rosterReads: { farm: { pending: 1 }, ranch: { pending: 0 } } };
  const f = fixture({ profile: () => profile });
  const action = () => f.scene.run(async () => ({}), { maxCalls: 8, backgroundFriend: true });
  await assert.rejects(action(), { code: 'RANCH_BUDGET_BUSY' });
  assert.deepEqual(f.calls, []);
  profile.friendCount = 66;
  await action();
  assert.deepEqual(f.calls.map(call => call.id), [2, 1]);
  Object.assign(profile, { friendCount: 80, enabled: false, policySupported: true });
  await action();
  assert.deepEqual(f.calls.map(call => call.id), [2, 1, 2, 1]);
});

test('农场已有在途调用，后台牧场不占用连接排队，下一次可正常切场景', async () => {
  const f = fixture();
  const gate = deferred();
  f.handler(async (_, m) => m === 'GetAll' ? gate.promise : {});
  const start = () => f.scene.run(async () => ({}), { maxCalls: 6, backgroundFriend: true });
  const farm = f.scene.send('gamepb.friendpb.FriendService', 'GetAll', Buffer.alloc(0), 1000);
  const turn = start();
  turn.catch(() => {});
  await tick();
  const busy = f.scene.snapshot().busy;
  gate.resolve({});
  await farm;
  await assert.rejects(turn, { code: 'RANCH_FARM_BUSY' });
  assert.equal(busy, false);
  await start();
  assert.deepEqual(f.calls.map(call => call.id || call.method), ['GetAll', 2, 1]);
});
