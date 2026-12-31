// These two promotions share a window, but listing one says nothing about the other.
// ActivityService.List carries the published rules. It does not carry claim receipts.
const activityIds = {
  RESTAURANT_REUNION_GROUP_ACTIVITY_ID: 2026122900,
  RESTAURANT_REUNION_ACTIVITY_ID: 2026122901,
  NEW_PLAYER_PACKET_GROUP_ACTIVITY_ID: 2026123100,
  NEW_PLAYER_PACKET_ACTIVITY_ID: 2026123101,
};
const startsAt = Date.parse('2026-12-28T10:00:00+08:00');
const endsAt = Date.parse('2027-01-04T00:00:00+08:00');

function reunionOpen(now = Date.now()) {
  return now >= startsAt && now < endsAt;
}

function matchPair(list, rootId, childId, type, title) {
  const roots = list.filter(item => item?.id === rootId);
  const children = list.filter(item => item?.id === childId);
  if (!roots.length && !children.length) return 'absent';
  const current = item => item.title === title && item.visible === true
    && item.startTime === startsAt / 1000 && item.endTime === endsAt / 1000 - 1;
  if (roots.length !== 1 || children.length !== 1 || !current(roots[0]) || !current(children[0])
    || roots[0].parentId !== 0 || roots[0].type !== 1
    || children[0].parentId !== rootId || children[0].type !== type) return 'incomplete';
  return 'listed';
}

// Only send the numeric limits. Never forward rich text, account data or raw payloads.
function limits(payload) {
  if (payload?.uid !== 'RestaurantReunionUI') return null;
  function single(lines, pattern) {
    if (!Array.isArray(lines) || lines.length > 80) return null;
    const matches = lines.flatMap(line => typeof line === 'string' && line.length <= 2048
      ? [...line.matchAll(pattern)] : []);
    return matches.length === 1 ? matches[0].slice(1).map(Number) : null;
  }
  const general = payload.tips?.txt;
  const tasks = single(general, /共有([1-9]\d{0,2})档相聚任务，每档任务可最多各完成([1-9]\d{0,2})次/g);
  const delay = single(general, /成功回归的玩家进入([1-9]\d{0,2})天冷却期/g);
  const active = single(general, /活跃玩家每日可获取相聚互动礼包([1-9]\d{0,2})次，每日0点重置/g);
  const bonus = single(payload.buffTips?.txt, /新手与回归农场主每日相聚互动礼包获取上限为([1-9]\d{0,2})次，获取次数将于每日0点重置/g);
  if (!tasks || !delay || !active || !bonus) return null;
  return { tiers: tasks[0], perTier: tasks[1], cooldownDays: delay[0], activeDaily: active[0], bonusDaily: bonus[0] };
}

function progressOf(current, target) {
  return Number.isSafeInteger(current) && current >= 0 && Number.isSafeInteger(target) && target > 0
    ? { current, target } : null;
}

// List and GetGroup share the ActivityNode.124 task layout. Match this edition
// before decoding and keep task status, rewards and descriptions off the panel.
function attachPacketProgress(groups, list) {
  const { NEW_PLAYER_PACKET_GROUP_ACTIVITY_ID: root, NEW_PLAYER_PACKET_ACTIVITY_ID: child } = activityIds;
  if (!reunionOpen() || matchPair(list, root, child, 30, '新手红包') !== 'listed') return;
  const group = groups?.find(node => Number(node?.activity?.id) === root);
  const bodies = group?.children?.find(node => Number(node?.activity?.id) === child)?.task_bodies;
  if (bodies?.length !== 1) return;
  try {
    const { tasks } = require('../utils/proto').types.ActivityTaskProgress.decode(bodies[0]);
    if (tasks.length !== 1 || !/^[1-9]\d*$/.test(tasks[0].task_id)) return;
    // Proto3 supplies a zero on the prototype even when the field was absent.
    if (!Object.hasOwn(tasks[0], 'progress')) return;
    const progress = progressOf(Number(tasks[0].progress), Number(tasks[0].target));
    if (progress) list.find(item => item.id === child).details.packetProgress = progress;
  } catch {
    // An unreadable task must not hide this or other activity entries.
  }
}

async function readReunionEvents(provider, accountId) {
  if (!reunionOpen()) return { active: false };
  const list = await provider.getActivityDiscoveryList(accountId);
  const readAt = Date.now();
  if (!reunionOpen(readAt)) return { active: false };
  if (!Array.isArray(list) || list.some(item => !Number.isSafeInteger(item?.id) || item.id <= 0))
    throw new Error('活动列表格式异常');
  const { RESTAURANT_REUNION_GROUP_ACTIVITY_ID: root, RESTAURANT_REUNION_ACTIVITY_ID: child,
    NEW_PLAYER_PACKET_GROUP_ACTIVITY_ID: packetRoot, NEW_PLAYER_PACKET_ACTIVITY_ID: packetChild } = activityIds;
  const reunion = matchPair(list, root, child, 34, '餐厅相聚');
  const packet = matchPair(list, packetRoot, packetChild, 30, '新手红包');
  const rules = reunion === 'listed' ? limits(list.find(item => item.id === child).payload) : null;
  const task = packet === 'listed' && list.find(item => item.id === packetChild).details?.packetProgress;
  const packetProgress = progressOf(task?.current, task?.target);
  return { active: true, readAt, reunion, packet, rules, ...(packetProgress && { packetProgress }) };
}

module.exports = { activityIds, reunionOpen, readReunionEvents, attachPacketProgress };
