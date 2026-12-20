'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const helper = require('../src/services/ranch-task-cans');
const codec = require('../src/services/ranch-codec');

const now = 1795300000000;
const ranchId = '9007199254740993';
const animalId = 3;

function item(id, count, fields = {}) {
  return { id, count: String(count), ...fields };
}

function state({ ordinary = 0, organic = 0, items = [], money = 10, animal = {} } = {}) {
  return {
    bag: {
      global_scene_id: 2,
      physical_items: items,
      virtual_items: [item('7003', ordinary), item('7004', organic), item('1007', money)],
    },
    cells: { facilities: [{ instance_id: ranchId, ranch: { ranch_inst_id: ranchId, animals: [
      { ranch_inst_id: ranchId, animal_inst_id: animalId, stage: 2, can_feed: true, limited_can_used: false,
        grow_ready_at_ms: String(now + 299500), ...animal },
    ] } }] },
  };
}

function roundTrip(type, body) {
  return codec.decode(type, codec.encode(type, body));
}

test('can planner uses the current phase deadline and prefers a funded ordinary bucket', () => {
  const before = state({ ordinary: 300, organic: 500, items: [item('80021', 1, { uid: '21' })] });
  const { plan } = helper.planStep(before, now);
  assert.equal(plan.action, 'feedCan');
  assert.equal(plan.costItems[0].count, '300');
  assert.deepEqual(plan.payload, { targets: [{ ranch_inst_id: ranchId, animal_inst_id: animalId }], bucket_type: 2 });
  assert.deepEqual(roundTrip(codec.ROUTES.feedCan.request, plan.payload), plan.payload);
  assert.deepEqual(Buffer.from(codec.encode(codec.ROUTES.feedCan.request, plan.payload)),
    Buffer.from('0a0b08818080808080801010031002', 'hex'));

  for (const animal of [{}, { limited_can_used: true }]) {
    const ordinary = animal.limited_can_used ? 400 : 299;
    const fallback = helper.planStep(state({ ordinary, organic: 300, animal }), now);
    assert.equal(fallback.plan.payload.bucket_type, 1);
  }

  for (const animal of [{ can_feed: false }, { grow_ready_at_ms: '-1' }, { stage: 9 }]) {
    assert.equal(helper.planStep(state({ animal, ordinary: 40000, items: before.bag.physical_items }), now).plan, null);
  }
});

test('fill plans use one unlocked known item and fresh state turns the fill into a feed', () => {
  const uid = '9007199254740994';
  const chosen = item('80021', 2, { uid });
  const items = [item('80022', 1, { uid: '22' }), item('80021', 1, { uid: '21', is_locked: true }),
    item('89999', 1, { uid: '101' }), chosen];
  const before = state({ items });
  const { plan } = helper.planStep(before, now);
  assert.equal(plan.action, 'fillCan');
  assert.deepEqual(plan.payload, { item: { id: '80021', count: '1', uid } });
  const decoded = roundTrip(codec.ROUTES.fillCan.request, plan.payload).item;
  assert.equal(decoded.uid, uid);
  assert.equal(decoded.id, '80021');
  assert.equal(decoded.count, '1');

  const response = roundTrip(codec.ROUTES.fillCan.reply, { ...plan.payload, get_items: [item('7003', 3600)] });
  const after = state({ ordinary: 3600, items: [...items.slice(0, -1), { ...chosen, count: '1' }] });
  assert.equal(helper.verifyStep(plan, before, response, after).outcome, 'confirmed');
  assert.equal(helper.planStep(after, now).plan.action, 'feedCan');
  assert.equal(helper.verifyStep(plan, before, response, state({ ordinary: 3599, items: after.bag.physical_items })).outcome, 'unknown');
  assert.equal(helper.verifyStep(plan, before, { ...response, item: { ...response.item, uid: '21' } }, after).outcome, 'unknown');
  assert.equal(helper.verifyStep(plan, before, response, state({ ordinary: 3600, items: items.slice(0, -1) })).outcome, 'unknown');
  const wrongBatch = items.map(entry => entry.uid === '21' ? { ...entry, count: '0' } : entry);
  assert.equal(helper.verifyStep(plan, before, response, state({ ordinary: 3600, items: wrongBatch })).outcome, 'unknown');
  assert.equal(helper.planStep(state({ items: [chosen, { ...chosen, id: '89999' }] }), now).plan, null);

  const longPhase = { grow_ready_at_ms: String(now + 3601000) };
  assert.equal(helper.planStep(state({ items, animal: longPhase }), now).plan.payload.item.id, '80022');
  assert.equal(helper.planStep(state({ items: [chosen], animal: longPhase }), now).plan, null);
  assert.equal(helper.planStep(state({ items, animal: { limited_can_used: true } }), now).plan, null);
});

test('a feed needs an exact target, bag debit and reply balance, with no additional cost', () => {
  const before = state({ ordinary: 300 });
  const { plan } = helper.planStep(before, now);
  const result = { kind: 1, facility_inst_id: ranchId, target_id: String(animalId) };
  const reply = roundTrip(codec.ROUTES.feedCan.reply, { deduct_secs: '300', op_results: [result] });
  const after = state();
  const confirmed = helper.verifyStep(plan, before, reply, after);
  assert.equal(confirmed.outcome, 'confirmed');
  assert.equal(confirmed.completed, 1);
  assert.equal(confirmed.costs[0].count, '300');

  const mismatches = [
    { ...reply, op_results: [] },
    { ...reply, op_results: [{ ...reply.op_results[0], target_id: '4' }] },
    { ...reply, op_results: [{ ...reply.op_results[0], costs: [item('1007', 1)] }] },
    { ...reply, deduct_secs: '301' },
    { ...reply, deduct_secs: '0' },
    { ...reply, bucket_remain_secs: '1' },
  ];
  for (const candidate of mismatches) assert.equal(helper.verifyStep(plan, before, candidate, after).outcome, 'unknown');
  for (const response of [state({ ordinary: 1 }), state({ money: 9 }), null]) {
    assert.equal(helper.verifyStep(plan, before, reply, response).outcome, 'unknown');
  }

  const fasterReply = roundTrip(codec.ROUTES.feedCan.reply, {
    deduct_secs: '299', bucket_remain_secs: '1', op_results: [{ ...result, costs: [item('7003', 299)] }],
  });
  assert.equal(helper.verifyStep(plan, before, fasterReply, state({ ordinary: 1 })).costs[0].count, '299');
});

const policy = { enabled: true, canEnabled: true, canRanchId: ranchId, canStage: 2, canBucketId: '7003',
  canDailyMinutes: 5, canReserveMinutes: 1, canRefill: false, canRefillDailyLimit: 1, canRefillReserve: 1 };

function autoState(fields = {}) {
  const raw = state({ ordinary: 360, organic: 600, ...fields });
  const [facility] = raw.cells.facilities;
  Object.assign(facility, { module_type: 6, state: 1 });
  Object.assign(facility.ranch, { husbandry_type: 1, animal_count: 1, capacity: 2 });
  return raw;
}
test('常驻策略不跨桶或阶段借用，剩余时长、保留量和跨桶累计预算同时达标才能加速', () => {
  const choose = (raw, change, usage) => helper.planStep(raw, now, { ...policy, ...change }, usage).plan;
  const before = autoState();
  assert.equal(choose(before).bucketId, '7003');
  assert.equal(choose(before, { canBucketId: '7004' }).payload.bucket_type, 1);
  for (const change of [{ canRanchId: '1' }, { canStage: 3 }, { canBucketId: '7009' },
    { canReserveMinutes: 2 }, { canDailyMinutes: 4 }, { canEnabled: false }, { enabled: false }])
    assert.equal(choose(before, change), null);
  assert.equal(choose(before, {}, { 'feedCan:7004': '1' }), null);
  assert.equal(choose(autoState({ ordinary: 359 })), null);
  assert.equal(choose(autoState({ ordinary: 800, animal: { grow_ready_at_ms: now + 300001 } })), null);
  for (const animal of [{ can_feed: false }, { limited_can_used: true }, { limited_can_used: undefined },
    { stage: 6 }, { grass_blocked: true }, { grow_ready_at_ms: null }, { grow_ready_at_ms: now + 100 }])
    assert.equal(choose(autoState({ animal })), null);
  const organic = autoState({ animal: { limited_can_used: true } });
  assert.equal(choose(organic, { canBucketId: '7004' }).action, 'feedCan');
  before.cells.facilities[0].state = 3;
  assert.equal(choose(before), null);
  before.cells.facilities[0].state = 1;
  before.cells.facilities.push(structuredClone(before.cells.facilities[0]));
  assert.equal(choose(before), null);
});

test('库存只补一次足额的最小罐，不计入过期、重复、锁定和错误类型的保留数', () => {
  const stack = item('80021', 1, { uid: '20' });
  const extra = item('80022', 1, { uid: '21' });
  const choose = (items, change = {}, usage) => helper.planStep(autoState({ ordinary: 0, items }), now,
    { ...policy, canRefill: true, ...change }, usage).plan;
  const plan = choose([stack, extra]);
  assert.equal(plan?.action, 'fillCan', '指定的无机桶不足时不能改用余额充足的有机桶喂养');
  assert.equal(plan.bucketId, '7003');
  assert.deepEqual(plan.payload.item, { id: '80021', uid: '20', count: '1' });
  assert.equal(choose([stack, extra], { canRefill: false }), null);
  assert.equal(choose([stack, extra], {}, { 'fillCan:80031': '1' }), null);
  assert.equal(choose([stack, extra], { canDailyMinutes: 4 }), null);
  for (const change of [{ uid: '0' }, { uid: '20' }, { uid: ['21'] }, { uid: Number.MAX_SAFE_INTEGER + 1 },
    { uid: '9223372036854775808' }, { id: '80031' }, { locked: true },
    { is_locked: true }, { count: '0' }, { expire_time: now / 1000 }, { expire_time: '-1' }])
    assert.equal(choose([stack, { ...extra, ...change }]), null);
});

test('两桶共用补罐上限，单独核对保留量并优先使用已有储时', () => {
  const items = [item('80021', 1, { uid: '20' }), item('80031', 2, { uid: '21' })];
  const config = { ...policy, canBucketIds: ['7003', '7004'], canRefill: true,
    canOrdinaryReserveMinutes: 1, canOrganicReserveMinutes: 2, canOrdinaryRefillReserve: 1, canOrganicRefillReserve: 1 };
  const choose = (fields, usage) => helper.planStep(autoState({ ordinary: 0, items, ...fields }), now, config, usage).plan;
  const funded = choose({ organic: 420 });
  assert.equal(funded?.action, 'feedCan');
  assert.equal(funded.bucketId, '7004');
  const refill = choose({ organic: 419, animal: { limited_can_used: true } });
  assert.equal(refill?.action, 'fillCan');
  assert.equal(refill.bucketId, '7004');
  assert.deepEqual(refill.payload.item, { id: '80031', uid: '21', count: '1' });
  assert.equal(choose({ organic: 419 }, { 'fillCan:80021': '1' }), null);
  assert.equal(choose({ organic: 419, items: [items[0], { ...items[1], locked: true }] }), null);
});

function dualCanRooms() {
  const raw = autoState();
  const shed = structuredClone(raw.cells.facilities[0]);
  shed.instance_id = shed.ranch.ranch_inst_id = '9007199254740995';
  shed.module_type = 7;
  shed.ranch.husbandry_type = 2;
  Object.assign(shed.ranch.animals[0], { animal_inst_id: 5, ranch_inst_id: shed.instance_id, stage: 3,
    produce_ready_at_ms: String(now + 180000) });
  raw.cells.facilities.push(shed);
  const config = { ...policy, canAdditional: [{ ranchId: shed.instance_id, stage: 3 }] };
  return { raw, config, shed, first: raw.cells.facilities[0] };
}

test('多栏罐头只加速指定栏舍与阶段，顺序由上次回执决定，编号保留整数精度', () => {
  const { raw, config, shed, first } = dualCanRooms();
  raw.cells.facilities.reverse();
  const decide = preferred => helper.planStep(raw, now, config, {}, preferred).plan;
  assert.equal(decide().canTarget.ref.ranch_inst_id, ranchId);
  const next = decide(shed.instance_id);
  assert.deepEqual(next.payload.targets, [{ ranch_inst_id: shed.instance_id, animal_inst_id: 5 }]);
  assert.deepEqual(roundTrip(codec.ROUTES.feedCan.request, next.payload), next.payload);
  assert.equal(next.costItems[0].count, '180');
  assert.equal(decide('99').canTarget.ref.ranch_inst_id, ranchId);
  first.state = 3;
  assert.equal(decide().canTarget.ref.ranch_inst_id, shed.instance_id);
  shed.ranch.animals[0].stage = 2;
  assert.equal(decide(), null);
  first.state = 1;
  first.ranch.animals[0].grass_blocked = true;
  assert.equal(decide(), null);
  shed.ranch.animals[0].stage = 3;
  assert.equal(helper.planStep(raw, now, policy).plan, null);
  assert.equal(decide().canTarget.ref.ranch_inst_id, shed.instance_id);
  raw.cells.facilities.push(structuredClone(shed));
  assert.equal(decide(), null);
});

test('多栏罐头先用已有时长再补罐，跨栏跨桶共用上限并保留每种库存', () => {
  const { raw, config, shed } = dualCanRooms();
  raw.bag.virtual_items[0].count = '240';
  raw.bag.physical_items.push(item('80021', 2, { uid: '47' }));
  Object.assign(config, { canRefill: true });
  const decide = (usage = {}) => helper.planStep(raw, now, config, usage);
  const chosen = decide().plan;
  assert.equal(chosen.action, 'feedCan');
  assert.equal(chosen.canTarget.ref.ranch_inst_id, shed.instance_id);
  assert.equal(decide({ 'feedCan:7004': '120' }).plan.costItems[0].count, '180');
  assert.equal(decide({ 'feedCan:7004': '121' }).reason, 'can_limit');
  raw.bag.virtual_items[0].count = '0';
  assert.equal(decide({ 'fillCan:80031': '1' }).reason, 'can_fill_limit');
  assert.equal(decide().plan.action, 'fillCan');
  assert.equal(decide().plan.canTarget.ref.ranch_inst_id, ranchId);
  raw.bag.physical_items[0].count = '1';
  assert.equal(decide().reason, 'can_inventory');
});

test('多栏罐头预扣前重算原目标，不允许旧订单换栏或使用新配置之外的栏舍', () => {
  const { raw, config, shed } = dualCanRooms();
  const { allowance, SLOTS } = require('../src/services/ranch-policy');
  const slot = SLOTS.findIndex(row => row.cans);
  const plan = helper.planStep(raw, now, config, {}, shed.instance_id).plan;
  const allows = (p, use = {}) => allowance(p, plan, raw, use, slot, now, shed.instance_id);
  assert.equal(allows(config), true);
  assert.equal(allows(policy), false);
  assert.equal(allows(config, { 'feedCan:7003': '121' }), false);
  shed.ranch.animals[0].animal_inst_id = 77;
  assert.equal(allows(config), false);
  shed.ranch.animals[0].animal_inst_id = 5;
  shed.ranch.animals[0].produce_ready_at_ms = String(now + 170000);
  assert.equal(allows(config), false);
});
