'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writer } = require('protobufjs');
const { read, perform } = require('../src/services/restaurant-events');
const { encode, decode } = require('../src/services/restaurant-codec');

const start = 1798423200;
const end = 1798991999;
const at = start + 86400;
const longId = '9007199254740993';

// Synthetic wire fixtures, independent of the scene's encoder.
function wire(...pairs) {
  const out = Writer.create();
  for (const [field, value] of pairs) {
    if (value === undefined) continue;
    if (Buffer.isBuffer(value)) out.uint32(field * 8 + 2).bytes(value);
    else out.uint32(field * 8).int64(value);
  }
  return Buffer.from(out.finish());
}
const packed = n => Buffer.from(Writer.create().int64(n).finish());
const item = (n = 12, id = 1036) => wire([1, id], [2, n]);
const list = (...entries) => wire(...entries.map(entry => [1, entry]));
const operation = (id, cmd, field, value, ...other) => wire([1, id], [2, cmd], [field, value], ...other);
const receipt = (id, reward = item(), ...extra) => wire([1, packed(id)], [2, reward], ...extra);

function header(name, id, options = {}) {
  return wire([1, id], [2, options.parent], [3, options.type], [4, Buffer.from(name)],
    [6, options.start ?? start], [7, options.end ?? end], [20, options.visible ?? 1],
    [22, options.enabled], [24, options.settle]);
}

function task({ id = longId, progress = 4, total = 4, status = 2, unlock = 1, reward = item(), desc = '为餐厅备料' } = {}) {
  return wire([1, id], [2, progress], [3, total], [4, status], [5, reward], [6, Buffer.from(desc)], [7, unlock]);
}

function opening(tasks, options = {}) {
  const tiers = options.tiers || [];
  return wire([1, header(options.title ?? '开业大吉', options.id ?? 51, options)],
    [124, wire(...tasks.map(t => [1, t]), [2, options.points], ...tiers.map(t => [3, t]))],
    [108, Buffer.from([126])]);
}

function pass(tiers, groups = [], { paid = 0, ...options } = {}) {
  const body = wire([1, paid], ...tiers.map(t => [3, t]), [4, 40], [5, 4],
    [9, Buffer.from([6])], ...groups.map(g => [10, g]), [12, Buffer.from([126])]);
  return wire([1, header('爆单计划', 61, options)], [122, body]);
}
const level = (v = {}) => wire([1, v.id ?? 2], [2, v.condition], [3, v.paid], [4, v.state ?? 2],
  [5, v.free ?? item()], [6, v.claimed], [7, v.paidClaimed], [8, v.group], [9, v.reached ?? 1], [10, v.ready ?? 1]);
const group = (id, tier, opened = 1) => wire([1, id], [2, opened], [3, tier]);

function reunion({ parent = 2026122900, id = 2026122901, type = 34, count = 3,
  progress = 3, needed = 3, status = 1, until = end, omitBody = false } = {}) {
  const tier = wire([1, longId], [2, needed], [3, item()], [4, status], [5, progress]);
  const child = wire([1, header('餐厅相聚', id, { parent, type, end: until })],
    [131, omitBody ? undefined : wire([1, count], [2, tier])]);
  return wire([1, header('餐厅相聚', 2026122900, { type: 1 })], [2, child]);
}

function scene(bytes, { now = at, reply, created = start } = {}) {
  const writes = [];
  const game = {
    writes, time: now, current: true, profile: { createdAt: created },
    now: () => game.time * 1000,
    assertCurrent() { if (!game.current) throw new Error('连接变化'); },
    items: values => values.map(row => ({ ...row, name: '测试奖励' })),
    rpc: async (...args) => exchange(false, ...args),
    send: async (...args) => exchange(true, ...args),
  };
  function exchange(write, service, method, req, res, payload) {
    assert.equal(service, 'gamepb.activitypb.ActivityService');
    assert.equal(method, write ? 'Operate' : 'List');
    const encoded = Buffer.from(encode(req, payload));
    if (write) writes.push(encoded);
    else assert.deepEqual(encoded, Buffer.from([8, 3]));
    const body = write ? (typeof reply === 'function' ? reply() : reply) : bytes;
    return decode(res, body);
  }
  return game;
}

async function claim(entry, reply) {
  const ctx = scene(list(entry), { reply });
  const { actions } = await read(ctx);
  assert.equal(actions.length, 1);
  const result = await perform(ctx, actions[0]);
  assert.equal(ctx.writes.length, 1);
  return { sent: ctx.writes[0], result };
}

test('开业大吉按个人任务和累计积分逐项领，进度、解锁日、状态缺一不可', async () => {
  const tier = wire([1, 2], [2, 10], [3, item()], [4, 2]);
  const entry = opening([task(), task({ id: 2, status: 3 }), task({ id: 3, unlock: 3 }),
    task({ id: 4, progress: 3 }), task({ id: 5, total: 0 }), task({ id: 6, reward: item(-1) }),
    task({ id: 7, status: 4 }), task({ id: 8, status: 1 }), task({ id: 9, desc: '<a>untrusted</a>', status: 1 })],
  { tiers: [tier], points: 10 });
  const ctx = scene(list(entry));
  const { rows, actions } = await read(ctx);
  assert.equal(ctx.writes.length, 0);
  assert.equal(rows.length, 10);
  assert.equal(rows[1].status, '已领取');
  assert.equal(rows[2].status, '未解锁');
  assert.doesNotMatch(JSON.stringify(rows), /untrusted/);
  assert.deepEqual(actions.map(a => [a.kind, a.cmd, a.target, a.cost]), [['opening', 82, longId, 0], ['opening', 83, '2', 0]]);
  assert.equal((await read(scene(list(opening([], { points: 9, tiers: [tier] }))))).actions.length, 0);
  const one = await claim(opening([task()]), operation(51, 82, 182, receipt(longId, item(5), [2, item(7)])));
  assert.equal(one.result.confirmed, true);
  assert.deepEqual(one.sent, operation(51, 82, 182, wire([1, longId])));
  const stage = await claim(opening([], { points: 10, tiers: [tier] }), operation(51, 83, 183, receipt(2)));
  assert.equal(stage.result.confirmed, true);
  assert.deepEqual(stage.sent, operation(51, 83, 183, wire([1, 2])));
});

test('按当前账号的开业时间和北京时间换日，独立于相聚结束日', async () => {
  const midnight = Date.parse('2027-01-07T00:00:00+08:00') / 1000;
  const data = list(opening([task({ unlock: 2 })], { start: midnight - 80000, end: midnight + 100 }));
  for (const [now, expected] of [[midnight - 1, 0], [midnight, 1], [midnight + 100, 1], [midnight + 101, 0]]) {
    const { actions } = await read(scene(data, { now, created: midnight - 200 }));
    assert.equal(actions.length, expected);
  }
});

test('相聚只领确切有资格的一项，不套用开业状态，不使用公开上限', async () => {
  const ok = await claim(reunion(), operation(2026122901, 110, 210, receipt(longId)));
  assert.deepEqual(ok.sent, operation(2026122901, 110, 210, wire([1, packed(longId)])));
  assert.equal(ok.result.confirmed, true);
  for (const options of [{ type: 30 }, { parent: 1 }, { id: 777 }, { count: 2 }, { progress: 2 },
    { needed: 0 }, { status: 2 }, { omitBody: true }, { until: end + 1 }]) {
    assert.equal((await read(scene(list(reunion(options))))).actions.length, 0, JSON.stringify(options));
  }
});

test('爆单计划仅领已达标且无歧义的免费档，双份同轨一致时合并展示', async () => {
  const tier = level({ group: 1 });
  const entry = pass([tier], [group(1, tier)]);
  const ok = await claim(entry, operation(61, 76, 176, receipt(2, item(), [3, wire([1, 1], [2, 2])])));
  assert.deepEqual(ok.sent, operation(61, 76, 200, wire([1, 2])));
  assert.equal(ok.result.confirmed, true);
  for (const unsafe of [
    pass([level({ reached: 0 })]), pass([level({ ready: 0 })]), pass([level({ claimed: 1 })]),
    pass([level({ state: 0 })]), pass([level({ state: 1 })]), pass([level({ paid: item(2) })], [], { paid: 1 }),
    pass([level({ condition: wire([2, 1], [3, 5], [4, 1]) })]),
    pass([tier]), pass([], [group(1, tier, 0)]), pass([], [group(1, tier), group(2, level({ group: 2 }))]),
    pass([tier], [group(1, level({ ready: 0 }))]), pass([tier], [group(1, level({ free: item(13) }))]),
    pass([level(), level()]), pass([level({ id: 0 })]),
  ]) assert.equal((await read(scene(list(unsafe)))).actions.length, 0);
  const wrong = await claim(entry, operation(61, 76, 176, receipt(2, item(), [3, wire([1, 2], [2, 2])])));
  assert.equal(wrong.result.confirmed, false);
});

test('未知活动、重复编号、不可见、结算中和无效时间窗均不发起领取', async () => {
  for (const options of [{ title: '新手红包' }, { parent: 111 }, { visible: 0 }, { enabled: 0 },
    { settle: at }, { start: at + 1 }, { start: 0 }, { end: 0 }, { end: at - 1 }]) {
    assert.equal((await read(scene(list(opening([task()], options))))).actions.length, 0, JSON.stringify(options));
  }
  assert.equal((await read(scene(list(opening([task(), task()]))))).actions.length, 0);
  assert.equal((await read(scene(list(opening([task()]), opening([task({ id: 3 })]))))).actions.length, 0);
});

test('写前到期或连接变化不发送，发后中断不补发', async () => {
  const ctx = scene(list(opening([task()])), { reply: () => { throw new Error('断线'); } });
  const [action] = (await read(ctx)).actions;
  ctx.time = end + 1;
  await assert.rejects(perform(ctx, action), { outcome: 'not_sent' });
  ctx.time = at;
  ctx.current = false;
  await assert.rejects(perform(ctx, action), /连接变化/);
  assert.equal(ctx.writes.length, 0);
  ctx.current = true;
  await assert.rejects(perform(ctx, action), /断线/);
  assert.equal(ctx.writes.length, 1);
});

test('空回执、错期、错档、夹带第二项、单位或数量冲突均不计成功', async () => {
  const correct = receipt(longId);
  for (const reply of [wire(), operation(51, 82, 182, wire()), operation(52, 82, 182, correct),
    operation(51, 83, 182, correct), operation(51, 82, 182, receipt(1)),
    operation(51, 82, 182, receipt(longId, item(13))), operation(51, 82, 182, receipt(longId, item(12, 9))),
    operation(51, 82, 182, receipt(longId, item(), [1, packed(2)])),
    operation(51, 82, 182, correct, [183, correct]), operation(51, 82, 182, correct, [104, item(2)]),
    operation(51, 82, 182, correct, [3, opening([task()])]),
    operation(51, 82, 182, correct, [3, wire([1, header('开业大吉', 56)])])]) {
    const { result } = await claim(opening([task()]), reply);
    assert.equal(result.confirmed, false);
  }
});

test('爆单计划每日任务绑定上级活动和当前业务日，旧档位在零点退出', async () => {
  const midnight = Date.parse('2026-12-30T00:00:00+08:00') / 1000;
  const daily = opening([task()], { title: '每日任务', id: 62, parent: 61 });
  const data = list(wire([1, header('爆单计划', 61, { type: 1 })], [2, daily]));
  const ctx = scene(data, { now: midnight - 1 });
  const [before] = (await read(ctx)).actions;
  assert.equal(before.kind, 'pass');
  assert.equal(before.until, midnight);
  ctx.time = midnight;
  await assert.rejects(perform(ctx, before), { outcome: 'not_sent' });
  const [after] = (await read(ctx)).actions;
  assert.notEqual(before.key, after.key);
  assert.equal((await read(scene(list(daily)))).actions.length, 0);
});

test('托管仅领取已开启的活动，断线重启后保留原目标，等待已领取进度', async (t) => {
  const { createRestaurantService } = require('../src/services/restaurant-service');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-events-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = at * 1000;
  let status = 2;
  let requests = 0;
  let writes = 0;
  const socket = {};
  const network = {
    getWs: () => socket, getUserState: () => ({ gid: '210' }), isConnected: () => true,
    withRestaurantScene: run => run({ assertCurrent() {} }),
    async sendMsgAsync(service, method, body) {
      requests++;
      if (method === 'GetRestaurant') return { body: wire([1, wire([1, wire([2, 3], [4, start])])]) };
      assert.equal(service, 'gamepb.activitypb.ActivityService');
      if (method === 'List') return { body: list(pass([level()]), opening([task({ status })])) };
      assert.equal(method, 'Operate');
      assert.deepEqual(Buffer.from(body), operation(51, 82, 182, wire([1, longId])));
      writes++;
      throw new Error('模拟回执中断');
    },
  };
  const create = () => createRestaurantService({
    network, now: () => now, account: 'sample', file: () => path.join(directory, 'ledger.json'),
  });
  const first = create();
  await first.tick();
  assert.equal(requests, 0);
  const { revision, policy } = first.automation();
  first.automation({ revision, policy: { ...policy, enabled: true, opening: true } });
  now += 61000;
  assert.equal((await first.tick()).confirmed, false);
  assert.equal(writes, 1);
  const next = create();
  now += 61000;
  await next.tick();
  assert.equal(next.automation().pending, 1);
  status = 3;
  now += 61000;
  await next.tick();
  assert.equal(next.automation().pending, 0);
  assert.equal(next.automation().last.confirmed, true);
  assert.equal(writes, 1);
});
