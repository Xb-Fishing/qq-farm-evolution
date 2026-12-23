'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'farm-placement-'));
process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const proto = require('../src/utils/proto');
test.before(() => proto.loadProto());
const quiet = () => true;
const epoch = 1800000000;
const event = (id, patch) => ({ item_id: id, visitor_gid: 31, timestamp: epoch - 30, expire_time: epoch + 300, ...patch });
const snapshot = (...social_events) => ({ lands: [{ id: 1, unlocked: true }], social_events });
const items = { farm: true, farm_clear_props: true };
const fireworks = { farm: true, farm_light_fireworks: true };

function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'fixture-'));
  const f = { dir, now: epoch * 1000, id: 7, socket: {}, policy: { ...items }, calls: [] };
  f.open = () => require('../src/services/farm-placement-cleanup').createCleanup({
    dir, now: () => f.now, gid: () => f.id, policy: () => f.policy,
    ownership: () => {
      const id = f.id; const connection = f.socket;
      return { account: String(id), connection, valid: () => id === f.id && connection === f.socket };
    },
    send: async (service, method, bytes) => {
      assert.equal(service, 'gamepb.plantpb.PlantService');
      assert.equal(method, 'Farming');
      const req = proto.types.FarmingRequest.decode(bytes);
      const ids = req.social_event_item_ids.map(Number);
      f.calls.push({ owner: Number(req.host_gid), land: req.land_ids.map(Number), ids, bytes });
      if (f.respond) return f.respond();
      const type = proto.types.FarmingReply;
      return { body: type.encode(type.create({ social_event_rewards: [{ item_id: ids[0], reward: { id: 1101, count: 30 } }] })).finish() };
    },
  });
  f.run = (reply, ready = quiet) => f.open()()(reply, ready);
  return f;
}

test('已有务农协议用独立场上记录，按类型授权，点燃烟花不带地块或背包道具', async () => {
  // Synthetic owner, timestamps and scene. Encode by wire number, independent of the schema.
  const w = require('protobufjs').Writer.create();
  w.uint32(10).fork().uint32(8).int64(1).uint32(16).bool(true).ldelim();
  w.uint32(26).fork().uint32(8).int64(6001).uint32(16).int64(31)
    .uint32(24).int64(epoch - 10).uint32(32).int64(epoch + 90).ldelim();
  const reply = proto.types.AllLandsReply.decode(w.finish());
  assert.equal(Number(reply.social_events[0].item_id), 6001);
  const f = fixture();
  await f.run(reply);
  assert.equal(f.calls.length, 0);
  f.policy = fireworks;
  await f.run(reply);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].owner, 7);
  assert.deepEqual([...f.calls[0].bytes], [16, 7, 24, 0, 32, 0, 42, 2, 241, 46]);
  assert.deepEqual(f.calls[0].land, []);
  await f.run(reply);
  assert.equal(f.calls.length, 1);
  assert.match((await f.run(snapshot())).join(''), /烟花.*已不在场/);
  assert.deepEqual(await f.run(snapshot()), []);
});

test('新旧设置都要明确开启，烟花和小兔子、大葱各自独立，一轮至多处理一种', async () => {
  for (const id of [6001, 6002, 6011, 6012]) {
    const f = fixture();
    const reply = snapshot(event(id));
    const policy = id < 6011 ? fireworks : items;
    for (const p of [{}, { farm: true, golden_bug_clear: true }, { ...policy, farm: false },
      { farm: true, farm_clear_props: 'false', farm_light_fireworks: 1 }, id < 6011 ? items : fireworks]) {
      f.policy = p;
      await f.run(reply);
    }
    f.policy = policy;
    await f.run(reply);
    await f.run(reply);
    assert.deepEqual(f.calls.map(r => r.ids), [[id]]);
  }
  const f = fixture();
  const mixed = snapshot(event(6001), event(6012), event(6011));
  await f.run(mixed);
  assert.equal(f.calls.length, 1);
  await f.run(mixed);
  await f.run(mixed);
  assert.deepEqual(f.calls.flatMap(row => row.ids).sort(), [6011, 6012]);
});

test('库存、地块道具、过期、未知、未来或同类多个实例都不能触发清理', async () => {
  const f = fixture();
  for (const row of [
    { lands: [], social_events: [event(6011)] },
    { lands: [{ plant: { social_items: [event(6011)] } }], items: [event(6011)] },
    snapshot(event(301101), event(5005), event(7777)),
    snapshot(event(6011), event(6011, { visitor_gid: 32 })),
    snapshot(event(6011), event(6011, { expire_time: 0 })),
    ...[{ visitor_gid: '0' }, { timestamp: 0 }, { timestamp: epoch + 1 }, { expire_time: epoch + 1 },
      { expire_time: epoch - 1 }, { item_id: [6011] }].map(p => snapshot(event(6011, p))),
  ]) await f.run(row);
  assert.equal(f.calls.length, 0);
});

test('巡田读取后切号、断线、改授权、临近收获或名单太旧都不发', async () => {
  for (const change of [f => f.id++, f => f.socket = {}, f => f.policy = fireworks,
    f => f.policy.farm = false, f => f.now += 30000]) {
    const f = fixture();
    const finish = f.open()();
    change(f);
    await finish(snapshot(event(6011)), quiet);
    assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  await f.run(snapshot(event(6011)), () => false);
  assert.equal(f.calls.length, 0);
});

test('超时、空回包、迟到快照和重启不会重放，其他账号与新一轮摆放可正常处理', async () => {
  for (const respond of [() => { throw new Error('timeout'); }, () => ({ body: Buffer.alloc(0) })]) {
    const f = fixture();
    f.respond = respond;
    const reply = snapshot(event(6011));
    await f.run(reply);
    await f.run(reply);
    assert.deepEqual(await f.run(snapshot()), []);
    await f.run(reply);
    assert.equal(f.calls.length, 1);
    f.id = 8;
    await f.run(reply);
    f.id = 7;
    f.now += 400000;
    await f.run(snapshot(event(6011, { timestamp: epoch + 350, expire_time: epoch + 600 })));
    assert.deepEqual(f.calls.map(r => r.owner), [7, 8, 7]);
  }
});

test('落盘失败不发，明确未发送可以在下一次有效巡田恢复', async () => {
  const f = fixture();
  const reply = snapshot(event(6012));
  f.respond = () => { throw Object.assign(new Error('not sent'), { isLocalRequestRejection: true, outcome: 'not_sent' }); };
  await f.run(reply);
  f.respond = null;
  await f.run(reply);
  assert.equal(f.calls.length, 2);
  fs.writeFileSync(path.join(f.dir, 'game-actions', '7.farm-placements.json'), '{}');
  await assert.rejects(() => f.run(snapshot(event(6011))));
  assert.equal(f.calls.length, 2);
});

test('账号和旧设置不会因字符串或其他授权而开启清理或点燃', () => {
  const store = require('../src/models/store');
  for (const key of ['farm_light_fireworks', 'farm_clear_props']) {
    assert.equal(store.getAutomation('first')[key], false);
    for (const value of [true, 'true', 1, 'false', false]) {
      store.applyConfigSnapshot({ automation: { [key]: value } }, { accountId: 'first', persist: false });
      assert.equal(store.getAutomation('first')[key], value === true);
      assert.equal(store.getAutomation('second')[key], false);
    }
  }
});

test('有其他道具的回执不能确认本次动作，明确拒绝后不循环提交', async () => {
  for (const response of [
    () => ({ body: proto.types.FarmingReply.encode({ social_event_rewards: [{ item_id: 6001 }] }).finish() }),
    () => { throw Object.assign(new Error('refused'), { isServerBusinessError: true, serverErrorCode: 17, business: true, code: 17 }); },
  ]) {
    const f = fixture();
    f.respond = response;
    for (let i = 0; i < 3; i++) await f.run(snapshot(event(6012)));
    assert.deepEqual(await f.run(snapshot()), []);
    assert.equal(f.calls.length, 1);
  }
});

test('超时后先复核场上变化，同类新摆放可恢复，旧快照不能覆盖新实例', async () => {
  const f = fixture();
  const first = snapshot(event(6011));
  f.respond = () => { throw new Error('timeout'); };
  await f.run(first);
  f.now += 45000;
  const second = snapshot(event(6011, { timestamp: epoch + 35, expire_time: epoch + 400 }));
  await f.run(second);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.run(snapshot()), []);
  await f.run(second);
  await f.run(first);
  await f.run(second);
  assert.equal(f.calls.length, 2);
});
