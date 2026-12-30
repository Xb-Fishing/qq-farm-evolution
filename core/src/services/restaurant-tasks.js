'use strict';

const SERVICE = 'gamepb.taskpb.TaskService';
const TYPES = { 7: '成长', 8: '每日', 9: '支线' };
const validId = value => /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
function amount(value) {
  const n = Number(value ?? 0);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
function day(ms) { return new Date(ms + 28800000).toISOString().slice(0, 10); }
function period(ms, weekly) {
  return weekly ? day(ms - ((new Date(ms + 28800000).getUTCDay() + 6) % 7) * 86400000) : day(ms);
}

function uniqueById(list) {
  const seen = new Map();
  for (const item of list) {
    if (!validId(item.id)) continue;
    const prior = seen.get(item.id);
    if (!prior) seen.set(item.id, item);
    else if (JSON.stringify(prior) !== JSON.stringify(item)) seen.set(item.id, { ...prior, conflict: true });
  }
  return [...seen.values()];
}

function view(info, ctx) {
  if (!info) throw new Error('餐厅未返回任务列表');
  const rows = [];
  const actions = [];
  const claimed = [];
  const tasks = [...info.daily_tasks, ...info.growth_tasks, ...info.tasks];
  const mixed = tasks.some(t => !TYPES[t.task_type]);
  for (const task of uniqueById(tasks)) {
    const type = task.task_type;
    if (!TYPES[type]) continue;
    const progress = amount(task.progress);
    const total = amount(task.total_progress);
    const key = `task:${type}:${task.id}${type === 8 ? `:${day(ctx.now())}` : ''}`;
    const complete = total > 0 && progress !== null && progress >= total;
    const label = String(task.desc || `任务 #${task.id}`).replace(/<[^>]*>/g, '').slice(0, 130);
    const rewards = ctx.items([...task.rewards, ...task.activity_rewards]);
    const row = { label, detail: `${TYPES[type]}任务`, rewards, progress, total,
      status: task.conflict ? '状态冲突' : task.is_claimed ? '已领取' : !task.is_unlocked ? '未解锁'
        : !total || progress === null ? '进度未知' : complete ? '可领取' : '进行中' };
    if (!task.conflict && task.is_claimed) claimed.push(key);
    if (row.status === '可领取') {
      row.actionKey = key;
      actions.push({ key, label: '领取', kind: 'tasks', cost: 0, id: task.id, total, rewards,
        detail: `领取「${label}」的普通奖励，不分享翻倍。` });
    }
    rows.push(row);
  }
  // Active rows do not carry scene IDs. Never consume them from a mixed snapshot.
  for (const active of info.actives) {
    if (![1, 2].includes(active.type) || mixed || !tasks.length
        || info.actives.filter(a => a.type === active.type).length !== 1) continue;
    const progress = amount(active.progress);
    const weekly = active.type === 2;
    for (const point of uniqueById(active.rewards.map(item => ({ ...item, id: item.point_id })))) {
      const total = amount(point.need_progress);
      const key = `active:${active.type}:${point.id}:${period(ctx.now(), weekly)}`;
      const canClaim = !point.conflict && point.status === 2 && total > 0 && progress !== null && progress >= total;
      const label = `${weekly ? '周活跃' : '日活跃'} · ${total ?? '未知'} 点`;
      const rewards = ctx.items(point.rewards);
      const row = { label, detail: '餐厅活跃奖励', rewards, progress, total,
        status: canClaim ? '可领取' : point.status === 1 ? '未达标' : '暂无可领奖励' };
      if (canClaim) {
        row.actionKey = key;
        actions.push({ key, label: '领取', detail: `领取餐厅${label}奖励。`, kind: 'active',
          cost: 0, type: active.type, id: point.id, total, rewards });
      }
      rows.push(row);
    }
  }
  return { rows, actions, claimed, note: mixed ? '已排除其他场景和类型未确认的任务。' : '' };
}

function cleanliness(social) {
  const ids = social?.trashes?.map(t => t.trash_id) || [];
  const valid = social && ids.every(validId) && new Set(ids).size === ids.length;
  const canClean = valid && ids.length > 0 && social.can_clean_trash === true;
  const row = { label: '店内打扫', detail: valid ? `店内有 ${ids.length} 处垃圾` : '暂未取得打扫信息',
    status: canClean ? '可打扫' : valid && !ids.length ? '已清洁' : '暂不可打扫' };
  if (!canClean) return { row };
  row.actionKey = 'clean';
  return { row, action: { key: 'clean', kind: 'clean', label: '打扫', cost: 0,
    detail: `打扫自家餐厅的 ${ids.length} 处垃圾。`, ids: ids.sort() } };
}

async function read(ctx) {
  const { task_info: info } = await ctx.rpc(SERVICE, 'TaskInfo', 'TaskInfoRequest', 'TaskInfoReply', { global_scene_id: 3 });
  if (!info && ctx.shopUnconfirmed) return { rows: [], actions: [], note: '本次没有返回任务进度。' };
  const result = view(info, ctx);
  if (ctx.shopUnconfirmed) return result;
  const { row, action } = cleanliness(ctx.social);
  result.rows.push(row);
  if (action) result.actions.push(action);
  return result;
}

function covers(received, expected) {
  if (!received.length || !expected.length) return false;
  const sums = new Map();
  for (const item of received) sums.set(item.id, (sums.get(item.id) || 0n) + BigInt(item.count));
  for (const item of expected) sums.set(item.id, (sums.get(item.id) || 0n) - BigInt(item.count));
  return [...sums.values()].every(n => n >= 0n);
}

async function perform(ctx, action) {
  if (action.kind === 'clean') {
    const reply = await ctx.send('gamepb.restaurantpb.RestaurantSocialService', 'CleanTrash',
      'CleanTrashRequest', 'CleanTrashReply', { trash_ids: Buffer.alloc(0) });
    const confirmed = amount(reply.cleaned_count) === action.ids.length && !reply.trashes.some(t => action.ids.includes(t.trash_id));
    return { confirmed, rewards: ctx.items(reply.rewards),
      message: confirmed ? `已打扫 ${action.ids.length} 处垃圾` : '打扫结果待核对' };
  }
  const active = action.kind === 'active';
  const method = active ? 'ClaimDailyReward' : 'ClaimTaskReward';
  const reply = await ctx.send(SERVICE, method, `${method}Request`, `${method}Reply`,
    active ? { type: action.type, point_ids: [action.id] } : { id: action.id, do_shared: false });
  const rewards = ctx.items(reply.items.concat(reply.compensated_items));
  const info = reply.task_info;
  const next = info && view(info, ctx);
  // A reward line alone cannot override an explicit unclaimed or mixed snapshot.
  const reported = info && [...info.daily_tasks, ...info.growth_tasks, ...info.tasks];
  const listed = active
    ? info?.actives.some(a => a.type === action.type && a.rewards.some(p => p.point_id === action.id))
    : reported?.some(t => t.id === action.id);
  const claimed = next?.claimed.includes(action.key);
  const mixed = active && reported?.some(t => !TYPES[t.task_type]);
  const confirmed = !mixed && (listed ? !!claimed : covers(rewards, action.rewards));
  return { confirmed, rewards, message: confirmed ? '餐厅奖励已领取' : '暂未确认领取结果，请刷新核对' };
}

module.exports = { read, perform, view, day };
