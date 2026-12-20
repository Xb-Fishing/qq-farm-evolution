'use strict';

// Only the ranch color album uses type 102. No display slot, decoration
// instance, backpack gift or farm collection is a target of this operation.
const positive = n => Number.isSafeInteger(n) && n > 0;
const validItem = item => [item?.id, item?.count].every(n =>
  /^[1-9]\d{0,18}$/.test(String(n)) && BigInt(n) <= 9223372036854775807n);

function preview(album, detail, itemDto) {
  if (!album?.unlocked || !album.canClaim || !detail || detail.current_level !== album.level
    || detail.total_progress !== album.points || !Array.isArray(detail.level_list)) return;
  const ids = new Set();
  const levels = [];
  const amounts = new Map();
  for (const row of detail.level_list) {
    if (!positive(row?.level) || ids.has(row.level) || (row.can_claim && row.claimed)) return;
    ids.add(row.level);
    if (!row.can_claim) continue;
    if (row.level > album.level || !Number.isSafeInteger(row.point_condition) || row.point_condition < 0
      || row.point_condition > album.points || !Array.isArray(row.rewards) || !row.rewards.length) return;
    levels.push(row.level);
    for (const item of row.rewards) {
      if (!validItem(item)) return;
      const id = String(item.id);
      const sum = (amounts.get(id) || 0n) + BigInt(item.count);
      if (sum > 9223372036854775807n) return;
      amounts.set(id, sum);
    }
  }
  if (!levels.length || levels.length > 50) return;
  return { levels: levels.sort((a, b) => a - b),
    items: [...amounts].sort(([a], [b]) => a.localeCompare(b)).map(([id, count]) => itemDto({ id, count })) };
}

function prepare(plan, input, album, fail) {
  if (Object.keys(input).length) fail('INVALID_ARGUMENT', '闪耀图鉴只领取当前可领的等级奖励');
  if (!album?.canClaim || !album.reward) fail('RANCH_NO_ELIGIBLE_TARGET', '当前没有可核对的图鉴等级奖励');
  plan.count = album.reward.levels.length;
  plan.albumLevels = album.reward.levels;
  plan.expectedRewards = album.reward.items;
  plan.payload = { type: 102 };
}

function verify(plan, reply, after, sameItems, unknown) {
  const ids = reply?.claimed_level_ids;
  const rewards = reply?.total_rewards;
  if (!Array.isArray(ids) || ids.length !== plan.count || new Set(ids).size !== plan.count
    || !plan.albumLevels.every(level => ids.includes(level)) || !Array.isArray(rewards)
    || !rewards.every(validItem) || !sameItems(rewards, plan.expectedRewards))
    unknown('图鉴等级或奖励回执不匹配，请核对本次领取');
  if (after?.album?.type !== 102 || after.album.has_claimable_reward !== false
    || !positive(after.album.current_level) || after.album.current_level < Math.max(...ids)
    || (reply.current_level && (reply.current_level < Math.max(...ids) || reply.current_level > after.album.current_level)))
    unknown('图鉴未显示本次等级已全部领取，请核对收集进度');
  return rewards;
}

module.exports = { preview, prepare, verify };
