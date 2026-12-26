'use strict';

const crypto = require('node:crypto');
const model = require('./ranch-model');
const market = require('./ranch-market');
const shine = require('./ranch-shine');
const social = require('./ranch-social');
const friends = require('./ranch-friend');
const cans = require('./ranch-task-cans');

// 预览和执行使用相同的目标、费用和奖励签名。这里只校验已取得的凭据，不发送请求。
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 服务端全选不依赖栏舍遍历顺序。保留重复项，显式点选仍核对原始顺序。
function receiptTargets(plan) {
  const all = (plan.action === 'harvest' && plan.payload?.op === 1)
    || (plan.action === 'produce' && plan.payload?.targets?.length === 0);
  return all && Array.isArray(plan.resultKeys) ? [...plan.resultKeys].sort() : plan.resultKeys || null;
}
const planIdentity = plan => digest({ action: plan.action, route: plan.route, payload: plan.payload,
  costs: plan.costItems, rewards: plan.expectedRewards, targets: receiptTargets(plan),
  ...(plan.upgradeTarget && { upgradeTarget: plan.upgradeTarget }), ...(plan.friendOffers && { friendOffers: plan.friendOffers }),
  ...(plan.canTarget && { canTarget: plan.canTarget, bucketId: plan.bucketId, seconds: plan.seconds }),
  ...(plan.albumLevels && { albumLevels: plan.albumLevels }),
  ...(plan.shineTerms && { shineTerms: plan.shineTerms }),
  ...(plan.marketTerms && { marketTerms: plan.marketTerms }),
  ...(plan.taskSale && { taskSale: plan.taskSale }),
  ...(plan.mallGiftDay && { mallGiftDay: plan.mallGiftDay, mallGiftTerms: plan.mallGiftTerms }) });
function sumItems(items = [], { bySource = false } = {}) {
  const values = new Map();
  for (const item of items) {
    const parsed = model.itemDto(item); const count = BigInt(parsed.count);
    if (count <= 0n) continue;
    // Sale previews distinguish two batches of the same item. Protocol
    // comparisons still total each item by ID independently of its label.
    const source = bySource && item.shineSource;
    const key = source ? `${parsed.id}:${source}` : parsed.id;
    const row = values.get(key) || { id: parsed.id, count: 0n, source };
    row.count += count;
    values.set(key, row);
  }
  return [...values].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => ({
    ...model.itemDto(row), ...(row.source && { shineSource: row.source }),
  }));
}
const sameItems = (a, b) => JSON.stringify(sumItems(a).map(({ id, count }) => ({ id, count })))
  === JSON.stringify(sumItems(b).map(({ id, count }) => ({ id, count })));

const unknown = message => { throw Object.assign(new Error(message), { code: 'RANCH_RESULT_UNKNOWN' }); };

function claimTaskEvidence(plan, reply, readback) {
  if (!sameItems(reply.items, plan.expectedRewards))
    unknown('任务奖励回执未完全匹配，请核对领取状态');

  function complete(source) {
    if (!source?.task_info) return false;
    const rows = new Map(model.taskList(source).map(row => [row.id, row]));
    const info = source.task_info;
    for (const row of [...(info.growth_tasks || []), ...(info.daily_tasks || []), ...(info.tasks || [])]) {
      if (plan.payload.ids.includes(String(row.id)) && ![4, 5].includes(row.task_type))
        unknown('任务回执类别不一致，请核对领取状态');
    }
    const selected = plan.marker.map(task => {
      const row = rows.get(task.id);
      if (!row) return false;
      if (!row.claimed || row.category !== task.category)
        unknown('任务仍显示未领取或类别不一致，请核对结果');
      if (row.rewards.length && !sameItems(row.rewards, task.rewards))
        unknown('任务奖励明细不一致，请核对领取状态');
      return true;
    });
    return selected.every(Boolean);
  }

  if (complete(reply)) return reply;
  if (complete(readback)) return readback;
  return null;
}

function verifyReply(plan, reply, before, after, afterFriend, now) {
  if (Object.hasOwn(cans.ROUTES, plan.action)) return cans.verifyStep(plan, before, reply, after);
  let rewards = []; let costs = plan.costItems; let completed = plan.count; let stealReceipt;
  if (plan.shineTerms) {
    rewards = require('./ranch-shine').verify(plan, reply, after, now, sameItems, unknown);
  } else if (plan.action === 'exchange') {
    if (!market.verifyCard(plan, reply.card) || !sameItems(reply.awards, plan.expectedRewards))
      unknown('集市回执与本轮商品、数量或限购不符，本轮不再兑换该物品');
    rewards = reply.awards;
  } else if (plan.action === 'claimMallGift') {
    if (reply.success !== true || reply.goods_id !== plan.payload.goods_id
      || !model.dailyMallLimit(reply.purchase_limit, '1') || !model.mallGiftReward(reply.reward_items, plan.expectedRewards[0]))
      unknown('礼包回执未完全匹配，请刷新商城核对领取状态');
    rewards = reply.reward_items;
  } else if (plan.action === 'buy') {
    if (String(reply.goods?.id) !== plan.payload.goods_id || !sameItems(reply.cost_items, plan.costItems)
      || !sameItems(reply.get_items, plan.expectedRewards)) unknown('购买回执的商品、费用或数量未完全匹配，请核对库存');
    rewards = reply.get_items;
  } else if (plan.action === 'sell') {
    const stacks = rows => JSON.stringify((rows || []).map(row => [String(row.id), String(row.uid), String(row.count)])
      .sort((a, b) => a[1].localeCompare(b[1])));
    if (stacks(reply.sell_items) !== stacks(plan.payload.items) || !sameItems(reply.get_items, plan.expectedRewards))
      unknown('出售回执的产物、数量或所得未完全匹配，请刷新核对');
    rewards = reply.get_items;
  } else if (social.ACTIONS.has(plan.action)) {
    ({ rewards, completed } = social.verify(plan, reply, afterFriend));
  } else if (friends.actions.has(plan.action)) {
    ({ rewards, completed, stealReceipt } = friends.verify(plan, reply));
  } else if (plan.action === 'claimAlbum') {
    rewards = require('./ranch-album-reward').verify(plan, reply, after, sameItems, unknown);
  } else if (plan.action === 'claimTasks') {
    if (!claimTaskEvidence(plan, reply, after?.tasks)) unknown('任务领取状态未完整确认，请刷新核对');
    rewards = reply.items || [];
  } else if (plan.upgradeTarget) {
    const target = plan.upgradeTarget;
    const matchesTarget = row => String(row?.instance_id) === target.instanceId && row.facility_id === target.toId && row.level === target.toLevel;
    const current = after && model.selectedFacility(after.cells.facilities, target.instanceId);
    if (plan.action === 'upgrade') {
      const start = reply.upgrade;
      if (String(start?.inst_id) !== target.instanceId || start.target_facility_id !== target.toId || start.target_level !== target.toLevel)
        unknown('升级回执的设施或目标等级不匹配，请刷新核对');
      const progressing = current?.facility_id === target.fromId && current.level === target.fromLevel && [1, 2].includes(current.upgrade_state);
      if (!progressing && !matchesTarget(current)) unknown('设施尚未显示本次升级，请刷新核对');
    } else if (!matchesTarget(reply.facility) || (after && !matchesTarget(current))) {
      unknown('设施实际等级与升级目标不匹配，请刷新核对');
    }
  } else if (plan.action === 'addGrass') {
    if (!sameItems(reply.consumed, plan.costItems)) unknown('补草扣除回执未匹配，请核对牧草数量');
  } else {
    if (!Array.isArray(reply.op_results) || !reply.op_results.length) unknown('游戏尚未返回明确完成的目标');
    const keys = reply.op_results.map(row => `${row.facility_inst_id}:${row.kind}:${row.target_id}`);
    if (new Set(keys).size !== keys.length) unknown('游戏回执包含重复目标');
    if (plan.action === 'place' && reply.op_results.length !== plan.count) unknown('放养数量未匹配，请核对栏舍');
    if (plan.action === 'place') {
      const target = plan.payload.items[0];
      const prior = before.cells.facilities.find(row => String(row.instance_id) === target.ranch_inst_id)?.ranch;
      const special = target.giant_cub_item_id || target.shine_cub_item_id;
      if (special) {
        const debits = reply.op_results.flatMap(row => row.costs || []);
        const ordinary = String(model.cubAnimal(special).cub_item_id);
        if (!after || (debits.length && !sameItems(debits, plan.costItems))
          || model.balance(before.bag, ordinary).total !== model.balance(after.bag, ordinary).total)
          unknown('特殊幼崽扣除未确认，请核对普通与特殊幼崽库存');
      }
      const current = after?.cells.facilities.find(row => String(row.instance_id) === target.ranch_inst_id)?.ranch;
      for (const row of reply.op_results) {
        const animal = current?.animals.find(value => String(value.animal_inst_id) === String(row.target_id));
        if (String(row.facility_inst_id) !== target.ranch_inst_id || row.kind !== 1
          || !animal || String(animal.animal_id) !== target.animal_id
          || prior?.animals.some(value => String(value.animal_inst_id) === String(row.target_id)))
          unknown('放养回执与新增动物或目标栏舍不匹配，请核对结果');
        const currentCub = shine.sceneCub(animal);
        if (currentCub === null || (currentCub && currentCub.itemId !== target.shine_cub_item_id))
          unknown('窝舍返回的幼崽与放养目标不匹配，请核对库存');
        if (target.shine_cub_item_id && animal.mutation?.mutation_type !== 2) {
          // 幼年期可暂时返回 0。仅接受空位中的新幼崽，下面还会逐笔核对闪耀幼崽实扣。
          const baby = (animal.mutation?.mutation_type === 0 || currentCub) && animal.stage === 1
            && animal.slot_index > 0 && Number(animal.grow_ready_at_ms) > now
            && String(model.cubAnimal(target.shine_cub_item_id)?.id) === target.animal_id
            && current.animals.length === prior.animals.length + plan.count
            && !prior.animals.some(old => old.slot_index === animal.slot_index)
            && current.animals.filter(other => other.slot_index === animal.slot_index).length === 1;
          if (!baby) unknown('新入栏动物的闪耀状态未确认，请核对栏舍与幼崽库存');
        }
        if (target.giant_cub_item_id && animal.mutation?.mutation_type !== 1)
          unknown('新增动物的巨大化状态未确认，请核对栏舍与幼崽库存');
      }
    }
    if (plan.resultKeys) {
      const facilities = new Map(before.cells.facilities.map(row => [String(row.instance_id), row]));
      for (const [index, key] of keys.entries()) {
        if (plan.resultKeys.includes(key)) continue;
        const row = reply.op_results[index]; const facility = facilities.get(String(row.facility_inst_id));
        const knownAnimal = row.kind === 1 && facility?.ranch?.animals.some(animal => String(animal.animal_inst_id) === String(row.target_id));
        const knownShelf = row.kind === 2 && facility?.ranch?.shelves.some(shelf => String(shelf.slot_index) === String(row.target_id));
        const allAction = plan.payload.op === 1 || plan.action === 'produce' && !plan.payload.targets.length;
        if (allAction && (knownAnimal || plan.action === 'harvest' && knownShelf)) continue;
        if (plan.action === 'clean' && row.kind === 3 && plan.payload.ranch_inst_ids.includes(String(row.facility_inst_id))) continue;
        unknown('回执目标超出本次操作范围');
      }
    }
    completed = reply.op_results.length;
    rewards = reply.op_results.flatMap(row => row.rewards || []);
    if (!costs.length) {
      try { costs = sumItems(reply.op_results.flatMap(row => row.costs || [])); }
      catch { /* Missing cost evidence must not undo a confirmed game result. */ }
    }
  }
  if (['place', 'addGrass', 'upgrade', 'exchange', 'research'].includes(plan.action)) {
    if (!after) unknown('写入已回复，但新库存未能读取，请刷新核对');
    for (const cost of plan.costItems) if (BigInt(model.balance(before.bag, cost.id).total) - BigInt(model.balance(after.bag, cost.id).total) !== BigInt(cost.count))
      unknown('库存变化与本次费用未匹配，请核对结果');
  }
  if (['exchange', 'research', 'claimShineGift'].includes(plan.action)) {
    for (const reward of plan.expectedRewards) {
      const delta = BigInt(model.balance(after.bag, reward.id).total) - BigInt(model.balance(before.bag, reward.id).total);
      if (delta === 0n && market.farmReward(plan)) {
        // Card, limit, exact award and ranch debit have all matched above.
        // A separate farm inventory delta is required after scene restoration.
        throw Object.assign(new Error('已核对集市回执和扣费，化肥尚未在农场背包核实，本轮不会重复兑换'),
          { code: 'RANCH_FARM_DELIVERY', rewards: sumItems(rewards) });
      }
      if (delta !== BigInt(reward.count)) unknown('奖励未能在牧场库存中核对，已保留本次操作记录');
    }
  }
  const success = { claimShineGift: '闪耀礼包已存入牧场背包', claimAlbum: '五色图鉴等级奖励已领取', activateLab: '培育所已启用', research: '已核对培育消耗，闪耀幼崽已入库', displayShine: '装扮已放置', upgrade: '已开始升级，到时可在设施卡完成升级', completeUpgrade: '设施升级已完成' };
  const partial = (completed < plan.count && plan.action !== 'cleanFriend') || stealReceipt?.valid === false;
  return { outcome: partial ? 'partial' : 'confirmed', completed, requested: plan.count, ...(stealReceipt && { stealReceipt }),
    ...(partial && ['harvest', 'produce', 'clean'].includes(plan.action) && { verifiedKeys: reply.op_results.map(row => `${row.facility_inst_id}:${row.kind}:${row.target_id}`) }),
    rewards: sumItems(rewards), costs, message: partial ? `已确认 ${completed} 项，其余状态发生变化，请刷新核对` : success[plan.action] || '操作已确认' };
}

module.exports = { planIdentity, sumItems, verifyReply, claimTaskEvidence };
