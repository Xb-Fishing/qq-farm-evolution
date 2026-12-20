'use strict';

const { BUCKETS } = require('../config/ranch-cans');
const model = require('./ranch-model');
const { decimalOf } = require('./item-amounts');

const SCHEMA = `
message FeedAnimalRequest {
  repeated AnimalRef targets = 1;
  int32 bucket_type = 2;
}
message FeedAnimalReply {
  repeated RanchDetail ranches = 1;
  int64 deduct_secs = 2;
  int64 bucket_remain_secs = 4;
  repeated FacilityOpResult op_results = 5;
}
message RanchUseCanRequest { Item item = 1; }
message RanchUseCanReply {
  Item item = 1;
  repeated Item get_items = 2;
  repeated Item compensated_items = 3;
}
`;

const ROUTES = Object.freeze({
  feedCan: { service: 'gamepb.animalpb.AnimalService', method: 'FeedAnimal', request: 'FeedAnimalRequest', reply: 'FeedAnimalReply', writing: true },
  fillCan: { service: 'gamepb.itempb.ItemService', method: 'Use', request: 'RanchUseCanRequest', reply: 'RanchUseCanReply', writing: true },
});

const DURATIONS = [3600n, 14400n, 28800n, 43200n];
const PHASE_END = [null, 'infant_ready_at_ms', 'grow_ready_at_ms', 'produce_ready_at_ms', 'mature_ready_at_ms'];
const BUCKET_RESERVES = {
  '7003': { minutes: 'canOrdinaryReserveMinutes', items: 'canOrdinaryRefillReserve' },
  '7004': { minutes: 'canOrganicReserveMinutes', items: 'canOrganicRefillReserve' },
};

function selectedBuckets(policy) {
  const ids = policy.canBucketIds ?? [policy.canBucketId];
  return BUCKETS.filter(row => ids.includes(row.id));
}

function usable(item, nowMs) {
  if (String(item.expire_time) === '-1') return false;
  const expiry = BigInt(model.decimal(item.expire_time ?? 0));
  return !item.is_locked && !item.locked && (!expiry || expiry * 1000n > BigInt(nowMs + 2500));
}

function balances(bag, nowMs = 0) {
  if (bag?.global_scene_id !== 2 || !Array.isArray(bag.physical_items) || !Array.isArray(bag.virtual_items))
    throw new Error('牧场背包未确认');
  const totals = new Map();
  const available = new Map();
  for (const item of [...bag.physical_items, ...bag.virtual_items]) {
    const id = model.positiveId(item.id);
    const count = BigInt(model.decimal(item.count));
    totals.set(id, (totals.get(id) ?? 0n) + count);
    if (nowMs && usable(item, nowMs)) available.set(id, (available.get(id) ?? 0n) + count);
  }
  return { totals, available };
}

function targets(cells, nowMs, policy) {
  const known = [];
  let unknown = false;
  const seen = new Set();
  const serverSec = BigInt(Math.floor(nowMs / 1000));
  const facilities = policy ? cells.facilities.filter(row => String(row.instance_id) === policy.canRanchId) : cells.facilities;
  if (policy && facilities.length !== 1) return { known, unknown: true };
  for (const facility of facilities) {
    const ranch = facility.ranch;
    if (!ranch) continue;
    const ranchId = model.positiveId(ranch.ranch_inst_id);
    if (ranchId !== model.positiveId(facility.instance_id) || !Array.isArray(ranch.animals)) throw new Error('牧场栏位未确认');
    if (policy && (facility.state !== 1 || ![6, 7].includes(facility.module_type)
      || ranch.husbandry_type !== facility.module_type - 5 || ranch.animal_count !== ranch.animals.length
      || !Number.isSafeInteger(ranch.capacity) || ranch.animal_count > ranch.capacity)) return { known, unknown: true };
    for (const animal of ranch.animals) {
      const id = model.positiveCount(animal.animal_inst_id);
      const key = `${ranchId}:${id}`;
      if (seen.has(key) || model.positiveId(animal.ranch_inst_id) !== ranchId) throw new Error('牧场动物目标未确认');
      seen.add(key);
      if (animal.can_feed !== true || (policy && (animal.stage !== policy.canStage || animal.grass_blocked))) continue;
      const field = PHASE_END[animal.stage];
      const deadline = field && animal[field];
      if (!/^[1-9]\d*$/.test(String(deadline))) {
        unknown = true;
        continue;
      }
      const seconds = (BigInt(model.positiveId(deadline)) + 999n) / 1000n - serverSec;
      if (seconds <= 0n || BigInt(deadline) <= BigInt(nowMs + (policy ? 2500 : 0))) {
        unknown = true;
        continue;
      }
      known.push({ seconds, ordinary: animal.limited_can_used === false, stage: animal.stage, deadline: String(deadline),
        ref: { ranch_inst_id: ranchId, animal_inst_id: id } });
    }
  }
  return { known, unknown };
}

function bucketTarget(candidates, bucket, seconds) {
  return candidates.find(target => (bucket.type === 1 || target.ordinary) && target.seconds <= seconds);
}

function used(usage, action) {
  return Object.entries(usage).reduce((sum, [key, value]) => key.startsWith(action + ':') ? sum + BigInt(model.decimal(value)) : sum, 0n);
}

function terms(target) {
  return { ref: target.ref, stage: target.stage, deadline: target.deadline };
}

function roomRules(policy, first) {
  const rules = [{ ranchId: policy.canRanchId, stage: policy.canStage }, ...(policy.canAdditional || [])];
  const start = rules.findIndex(row => row.ranchId === first);
  return start > 0 ? [...rules.slice(start), ...rules.slice(0, start)] : rules;
}

// A room may be paused, out of grass or no longer present. Only select an
// authorized animal. Try all existing balances before opening any refill.
function planStep(raw, nowMs, policy, usage = {}, first) {
  if (!policy?.canAdditional?.length) return planForRoom(raw, nowMs, policy, usage);
  const rules = roomRules(policy, first);
  if (new Set(rules.map(row => row.ranchId)).size !== rules.length)
    return { plan: null, reason: 'can_unavailable' };
  let refill;
  const reasons = new Set();
  for (const { ranchId, stage } of rules) {
    const choice = planForRoom(raw, nowMs, { ...policy, canRanchId: ranchId, canStage: stage }, usage);
    if (choice.plan?.action === 'feedCan') return choice;
    if (choice.plan) refill ??= choice;
    else reasons.add(choice.reason);
  }
  const priority = ['can_limit', 'can_fill_limit', 'can_balance', 'can_inventory', 'can_unavailable'];
  return refill || { plan: null, reason: priority.find(key => reasons.has(key)) || 'can_no_target' };
}

function planForRoom(raw, nowMs, policy, usage) {
  try {
    if (!Number.isSafeInteger(nowMs) || nowMs <= 0 || !Array.isArray(raw?.cells?.facilities))
      return { plan: null, reason: '罐头喂养状态未确认' };
    const buckets = policy ? selectedBuckets(policy) : BUCKETS;
    if (policy && (!policy.enabled || !policy.canEnabled || !buckets.length)) return { plan: null, reason: 'can_unavailable' };
    const { known, unknown } = targets(raw.cells, nowMs, policy);
    if (!known.length) return { plan: null, reason: policy ? (unknown ? 'can_unavailable' : 'can_no_target')
      : unknown ? '当前阶段的罐头消耗未确认' : '当前没有可喂养的动物' };
    const quota = policy && BigInt(policy.canDailyMinutes) * 60n - used(usage, 'feedCan');
    const eligible = policy ? known.filter(row => row.seconds <= quota) : known;
    if (!eligible.length) return { plan: null, reason: 'can_limit' };
    const { available } = balances(raw.bag, nowMs);
    const reserve = (bucket, kind) => {
      if (!policy) return 0n;
      const key = policy.canBucketIds == null
        ? (kind === 'minutes' ? 'canReserveMinutes' : 'canRefillReserve')
        : BUCKET_RESERVES[bucket.id][kind];
      return BigInt(policy[key]);
    };
    const remaining = bucket => (available.get(bucket.id) ?? 0n) - reserve(bucket, 'minutes') * 60n;
    for (const bucket of buckets) {
      const target = bucketTarget(eligible, bucket, remaining(bucket));
      if (target) {
        return { plan: { action: 'feedCan', route: 'feedCan', label: '喂养牧场动物', count: 1,
          payload: { targets: [target.ref], bucket_type: bucket.type }, bucketId: bucket.id,
          ...(policy && { canTarget: terms(target) }),
          costItems: [model.itemDto({ id: bucket.id, count: target.seconds })] }, reason: null };
      }
    }

    if (policy && !eligible.some(row => row.ordinary || buckets.some(bucket => bucket.type === 1)))
      return { plan: null, reason: 'can_no_target' };
    if (policy && !policy.canRefill) return { plan: null, reason: 'can_balance' };
    if (policy && used(usage, 'fillCan') >= BigInt(policy.canRefillDailyLimit)) return { plan: null, reason: 'can_fill_limit' };
    const batches = new Map();
    const duplicate = new Set();
    for (const item of raw.bag.physical_items) {
      const uid = decimalOf(item.uid);
      if (!uid || uid === '0') continue;
      if (batches.has(uid)) duplicate.add(uid);
      else batches.set(uid, item);
    }
    for (const [uid, item] of batches) {
      if (duplicate.has(uid) || !usable(item, nowMs) || BigInt(model.decimal(item.count)) < 1n)
        batches.delete(uid);
    }
    const refillable = policy ? buckets.filter(bucket => {
      const stock = [...batches.values()].reduce((sum, row) => bucket.cans.includes(String(row.id))
        ? sum + BigInt(row.count) : sum, 0n);
      return stock > reserve(bucket, 'items');
    }) : buckets;
    for (const [index, seconds] of DURATIONS.entries()) {
      for (const bucket of refillable) {
        const id = bucket.cans[index];
        const target = bucketTarget(eligible, bucket, remaining(bucket) + seconds);
        if (!target) continue;
        for (const [uid, item] of batches) {
          if (String(item.id) !== id) continue;
          const payload = { item: { id, uid: model.positiveId(uid), count: '1' } };
          return { plan: { action: 'fillCan', route: 'fillCan', label: '添加一罐牧场罐头', count: 1,
            ...(policy && { canTarget: terms(target) }),
            payload, bucketId: bucket.id, seconds: seconds.toString(), costItems: [model.itemDto(payload.item)] }, reason: null };
        }
      }
    }
    return { plan: null, reason: policy ? 'can_inventory' : '可用罐头时长不足或没有可添加的已知库存罐头' };
  } catch {
    return { plan: null, reason: policy ? 'can_unavailable' : '罐头库存或动物状态未确认' };
  }
}

function onlyExpectedDebit(before, after, id, expected) {
  return (before.get(id) ?? 0n) - (after.get(id) ?? 0n) === expected
    && [...before].every(([itemId, count]) => itemId === id || (after.get(itemId) ?? 0n) >= count);
}

function batchCount(bag, id, uid) {
  const matches = bag.physical_items.filter(item => String(item.uid) === uid);
  if (!matches.length) return 0n;
  if (matches.length !== 1 || String(matches[0].id) !== id || matches[0].is_locked || matches[0].locked)
    throw new Error('罐头批次未确认');
  return BigInt(model.decimal(matches[0].count));
}

function verifyStep(plan, before, reply, after) {
  const unknown = { outcome: 'unknown', completed: 0, costs: [], rewards: [], message: '罐头操作的回执、目标或背包变化未匹配' };
  try {
    const was = balances(before.bag).totals;
    const next = balances(after.bag).totals;
    const bucketBefore = was.get(plan.bucketId) ?? 0n;
    const bucketAfter = next.get(plan.bucketId) ?? 0n;
    let costs;
    if (plan.action === 'feedCan') {
      const [target] = plan.payload.targets;
      const [result] = reply.op_results;
      const seconds = BigInt(model.positiveId(reply.deduct_secs));
      const remain = BigInt(model.decimal(reply.bucket_remain_secs));
      if (reply.op_results.length !== 1 || result.kind !== 1 || String(result.facility_inst_id) !== target.ranch_inst_id
        || String(result.target_id) !== String(target.animal_inst_id) || result.rewards.length
        || (result.costs.length > 0 && (result.costs.length !== 1 || String(result.costs[0].id) !== plan.bucketId
          || BigInt(model.decimal(result.costs[0].count)) !== seconds))
        || seconds > BigInt(plan.costItems[0].count) || remain !== bucketBefore - seconds || remain !== bucketAfter
        || !onlyExpectedDebit(was, next, plan.bucketId, seconds)) return unknown;
      costs = [model.itemDto({ id: plan.bucketId, count: seconds })];
    } else if (plan.action === 'fillCan') {
      const { id, uid } = plan.payload.item;
      const seconds = BigInt(plan.seconds);
      if (String(reply.item?.id) !== id || String(reply.item.uid) !== uid || String(reply.item.count) !== '1'
        || reply.compensated_items.length
        || (reply.get_items.length > 0 && (reply.get_items.length !== 1 || String(reply.get_items[0].id) !== plan.bucketId
          || BigInt(model.decimal(reply.get_items[0].count)) !== seconds))
        || !onlyExpectedDebit(was, next, id, 1n)
        || batchCount(before.bag, id, uid) - batchCount(after.bag, id, uid) !== 1n
        || bucketAfter - bucketBefore !== seconds) return unknown;
      costs = plan.costItems;
    } else {
      return unknown;
    }
    return { outcome: 'confirmed', completed: 1, costs, rewards: [],
      message: plan.action === 'feedCan' ? '已核对喂养目标和罐头扣除时长' : '已核对一罐库存扣除和罐头桶新增时长' };
  } catch {
    return unknown;
  }
}

// The quote may be evicted while a receipt is missing. Keep the original scope
// and balance separately, without copying the whole bag into the ledger.
function hold(id, plan, raw) {
  const { bucketId, action } = plan;
  const before = String(balances(raw.bag).totals.get(bucketId) ?? 0n);
  if (action === 'feedCan') return { id, action, bucketId, before, target: plan.canTarget, max: plan.costItems[0].count };
  const { id: item, uid } = plan.payload.item;
  return { id, action, bucketId, before, item, uid, count: String(batchCount(raw.bag, item, uid)), seconds: plan.seconds };
}

function observed(held, raw) {
  try {
    const after = balances(raw.bag).totals.get(held.bucketId) ?? 0n;
    if (held.action === 'fillCan') {
      return after - BigInt(held.before) === BigInt(held.seconds)
        && BigInt(held.count) - batchCount(raw.bag, held.item, held.uid) === 1n;
    }
    const { ref, stage } = held.target;
    const rooms = raw.cells.facilities.filter(row => String(row.instance_id) === ref.ranch_inst_id);
    const ranch = rooms[0]?.ranch;
    if (rooms.length !== 1 || rooms[0].state !== 1 || String(ranch?.ranch_inst_id) !== ref.ranch_inst_id
      || !Array.isArray(ranch.animals) || ranch.animal_count !== ranch.animals.length) return false;
    const matches = ranch.animals.filter(row => row.animal_inst_id === ref.animal_inst_id);
    const [animal] = matches;
    const debit = BigInt(held.before) - after;
    if (!held.confirmed && (debit <= 0n || debit > BigInt(held.max))) return false;
    return matches.length === 0 || (matches.length === 1 && String(animal.ranch_inst_id) === ref.ranch_inst_id
      && [1, 2, 3, 4, 5].includes(animal.stage) && (animal.stage !== stage || animal.can_feed === false));
  } catch { return false; }
}

module.exports = { SCHEMA, ROUTES, BUCKET_RESERVES, selectedBuckets, roomRules, planStep, verifyStep, hold, observed };
