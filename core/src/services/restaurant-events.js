'use strict';

const { decimalOf, I64_MAX } = require('./item-amounts');
const { activityIds, reunionOpen } = require('./reunion-events');

// Only the parts of ActivityService used in scene 3. Unrelated offers, gift
// messages and animation state have changed format across client versions.
const schema = `
message PromoListRequest { int32 game_scene_id = 1; }
message PromoListReply { repeated PromoNode activities = 1; }
message PromoNode {
  PromoHead activity = 1; repeated PromoNode children = 2;
  PromoFund growth_fund = 122; PromoTasks task = 124; PromoInvite invite_gift = 131;
}
message PromoHead {
  int64 activity_id = 1; int64 group_id = 2; int32 type = 3; string name = 4;
  int64 begin_time = 6; int64 end_time = 7;
  bool visible = 20; optional bool enabled = 22; int64 settle_start_time = 24;
}
message PromoTasks {
  repeated PromoTask tasks = 1; int64 tier_points = 2; repeated PromoTier tiers = 3;
}
message PromoTask {
  int64 task_id = 1; int64 progress = 2; int64 target = 3; int32 status = 4;
  repeated Item reward = 5; string desc = 6; int64 unlock_day = 7;
}
message PromoTier {
  int64 tier_id = 1; int64 threshold = 2; repeated Item reward = 3; int32 status = 4;
}
message PromoInvite { int64 valid_invites = 1; repeated PromoInvitation tiers = 2; }
message PromoInvitation {
  int64 tier_id = 1; int64 required_invites = 2; repeated Item reward = 3;
  int32 status = 4; int64 progress = 5;
}
message PromoFund {
  bool unlocked = 1; repeated PromoLevel tiers = 3; int64 score = 4;
  int32 level = 5; repeated PromoGroup groups = 10;
}
message PromoGroup {
  int32 group_id = 1; bool unlocked = 2; repeated PromoLevel tiers = 3;
}
message PromoLevel {
  int32 tier_id = 1; repeated PromoCondition conditions = 2; repeated Item reward = 3;
  optional int32 state = 4; repeated Item free_reward = 5; bool free_claimed = 6;
  bool paid_claimed = 7; int32 group_id = 8; bool reached = 9; bool claimable = 10;
}
message PromoCondition { int64 current_value = 2; int64 target_value = 3; bool reached = 4; }
message PromoOperateRequest {
  int64 id = 1; int64 cmd = 2; PromoClaimTask task_claim = 182;
  PromoClaimTier task_tier_claim = 183; PromoClaimLevel growth_fund_claim = 200;
  PromoClaimInvite invite_gift_claim_all = 210;
}
message PromoClaimTask { int64 task_id = 1; }
message PromoClaimTier { int64 tier_id = 1; }
message PromoClaimLevel { int32 tier_id = 1; }
message PromoClaimInvite { repeated int64 tier_ids = 1; }
message PromoOperateReply {
  int64 id = 1; int64 cmd = 2; PromoNode data = 3; repeated Item rewards = 104;
  PromoPassReceipt growth_fund_claim = 176; PromoReceipt task_claim = 182;
  PromoReceipt task_tier_claim = 183; PromoReceipt invite_gift_claim_all = 210;
}
message PromoReceipt { repeated int64 ids = 1; repeated Item awards = 2; }
message PromoPassReceipt {
  repeated int32 ids = 1; repeated Item awards = 2; repeated PromoClaimedLevel claimed_tiers = 3;
}
message PromoClaimedLevel { int32 group_id = 1; int32 tier_id = 2; }
`;

const service = 'gamepb.activitypb.ActivityService';
const titles = { opening: '开业大吉', pass: '爆单计划', reunion: '餐厅相聚' };
const branches = { 82: 'task_claim', 83: 'task_tier_claim', 76: 'growth_fund_claim', 110: 'invite_gift_claim_all' };
const day = sec => Math.floor((sec + 8 * 3600) / 86400);
const list = values => Array.isArray(values) ? values : [];
const validId = id => BigInt(decimalOf(id) || 0) > 0n;

function number(value) {
  const n = Number(decimalOf(value) || Number.NaN);
  return Number.isSafeInteger(n) ? n : null;
}

function quantities(items) {
  if (!Array.isArray(items) || !items.length) return null;
  const sums = new Map();
  for (const item of items) {
    if (!validId(item?.id) || !validId(item.count)) return null;
    const id = String(item.id);
    const total = (sums.get(id) || 0n) + BigInt(item.count);
    if (total > I64_MAX) return null;
    sums.set(id, total);
  }
  return [...sums.keys()].sort().map(id => ({ id, count: String(sums.get(id)) }));
}

function windowOf(head) {
  const start = number(head?.begin_time);
  const end = number(head?.end_time);
  const settlement = number(head?.settle_start_time ?? 0);
  if (!validId(head?.activity_id) || !start || !end || start >= end || end > 9999999999
      || settlement === null || (settlement && (settlement < start || settlement > end + 1))
      || head.visible !== true || head.enabled === false) return null;
  return { start, until: settlement || end + 1 };
}

function indexList(nodes) {
  const entries = [];
  const byId = new Map();
  function collect(items, parent) {
    for (const node of list(items)) {
      const entry = { node, head: node?.activity, parent };
      entries.push(entry);
      const id = String(entry.head?.activity_id);
      byId.set(id, byId.has(id) ? null : entry);
      collect(node?.children, entry);
    }
  }
  collect(nodes, null);
  for (const entry of entries) {
    const { head, parent } = entry;
    const ref = String(head?.group_id ?? 0);
    const root = ref === '0' ? null : byId.get(ref);
    if (byId.get(String(head?.activity_id)) !== entry || (parent && parent !== root)
        || (ref !== '0' && (!root || root.parent || String(root.head.group_id ?? 0) !== '0'))) continue;
    const window = windowOf(head);
    const outer = root && windowOf(root.head);
    if (!window || (root && !outer)) continue;
    if (outer) {
      window.start = Math.max(window.start, outer.start);
      window.until = Math.min(window.until, outer.until);
    }
    const title = head.name;
    if (title === titles.reunion) {
      if (!root || root.head.name !== title || root.head.type !== 1 || head.type !== 34
          || ref !== String(activityIds.RESTAURANT_REUNION_GROUP_ACTIVITY_ID)
          || String(head.activity_id) !== String(activityIds.RESTAURANT_REUNION_ACTIVITY_ID)
          || ![head, root.head].every(h => {
            const from = Number(h.begin_time) * 1000;
            const to = (Number(h.end_time) + 1) * 1000;
            return reunionOpen(from) && !reunionOpen(from - 1) && !reunionOpen(to) && reunionOpen(to - 1);
          })) continue;
      entry.kind = 'reunion';
    } else if (title === titles.opening || title === titles.pass) {
      if (root && root.head.name !== title) continue;
      entry.kind = title === titles.opening ? 'opening' : 'pass';
    } else if (root?.head.name === titles.pass && ['每日任务', '爆单任务'].includes(title) && entry.node.task) {
      entry.kind = 'pass';
    } else continue;
    entry.window = window;
  }
  return entries;
}

function taskRows(body, add, today) {
  for (const task of list(body.tasks)) {
    const progress = number(task.progress ?? 0);
    const total = number(task.target);
    const unlock = number(task.unlock_day ?? 0);
    const unknownDate = today === null && unlock > 0 && task.status !== 4;
    const locked = task.status === 4 || unlock === null || unknownDate || unlock > today;
    const desc = typeof task.desc === 'string' && !/\d{7}/.test(task.desc)
      && /^[\p{Script=Han}0-9 、，。！“”（）％%×]{1,80}$/u.test(task.desc)
      ? task.desc : `任务 ${validId(task.task_id) ? task.task_id : '待核实'}`;
    add(82, task.task_id, task.reward, {
      label: desc, detail: unlock ? `第 ${unlock} 天开放` : '活动任务',
      status: task.status === 3 ? '已领取' : unknownDate ? '开放日期待核实' : locked ? '未解锁' : '进行中', progress, total,
    }, task.status === 2 && !locked && total > 0 && progress >= total, 0,
      task.status === 3 && !locked && total > 0 && progress >= total);
  }
  for (const tier of list(body.tiers)) {
    const progress = number(body.tier_points ?? 0);
    const total = number(tier.threshold);
    add(83, tier.tier_id, tier.reward, {
      label: `${total ?? '未知'} 积分奖励`, detail: '累计任务积分', progress, total,
      status: tier.status === 3 ? '已领取' : '未开放领取',
    }, tier.status === 2 && total > 0 && progress >= total, 0, tier.status === 3 && total > 0 && progress >= total);
  }
}

function inviteRows(body, add) {
  // The server uses a separate status convention for invitation rewards.
  // A count of tiers or the public per-day limit is not personal progress.
  const count = number(body.valid_invites ?? 0);
  for (const tier of list(body.tiers)) {
    const progress = number(tier.progress ?? 0);
    const total = number(tier.required_invites);
    add(110, tier.tier_id, tier.reward, {
      label: `相聚礼包 ${validId(tier.tier_id) ? tier.tier_id : '待核实'}`,
      detail: `有效邀请 ${count ?? '待核实'} 人`, progress, total, status: '暂无可领奖励',
    }, tier.status === 1 && total > 0 && progress >= total && count >= total);
  }
}

// A pass can list a tier at the top level and again in its own group.
// The request has no group ID. Never send it for a tier shared by two tracks.
function passRows(fund, add) {
  const groups = list(fund.groups);
  const all = list(fund.tiers).map(tier => ({ tier, group: tier.group_id ?? 0, nested: false }));
  for (const group of groups) {
    for (const tier of list(group.tiers)) all.push({ tier, group: group.group_id, nested: true });
  }
  const byTier = new Map();
  for (const item of all) {
    if (!byTier.has(item.tier.tier_id)) byTier.set(item.tier.tier_id, []);
    byTier.get(item.tier.tier_id).push(item);
  }
  for (const [id, copies] of byTier) {
    const { tier, group } = copies[0];
    const matches = groups.filter(row => row.group_id === group);
    const unlocked = group === 0 ? !groups.length : matches.length === 1 && matches[0].unlocked === true;
    const distinct = copies.length === 1 || (copies.length === 2 && copies[0].nested !== copies[1].nested);
    const sameTrack = distinct && number(group) !== null && copies.every(item =>
      item.group === group && (item.tier.group_id ?? group) === group
      && JSON.stringify(quantities(item.tier.free_reward)) === JSON.stringify(quantities(tier.free_reward)));
    const freeOnly = copies.every(({ tier: row }) =>
      row.free_claimed !== true && row.claimable === true && row.reached === true
      && (row.state === undefined || row.state === 2)
      && (!list(row.reward).length || row.paid_claimed === true)
      && list(row.conditions).every(c => c.reached === true && number(c.target_value) > 0
        && number(c.current_value) >= number(c.target_value)));
    const status = !sameTrack ? '档位不唯一' : tier.free_claimed ? '免费档已领取'
      : !unlocked ? '未解锁' : !list(tier.free_reward).length ? '仅有进阶奖励' : '未确认可单领';
    add(76, id, tier.free_reward, {
      label: `第 ${number(id) ?? '未知'} 档`, status,
      detail: `通行证 ${number(fund.level ?? 0) ?? '未知'} 级 · ${number(fund.score ?? 0) ?? '未知'} 积分 · 仅领免费档`,
    }, sameTrack && unlocked && freeOnly && id <= 2147483647, group,
      sameTrack && copies.every(({ tier: row }) => row.free_claimed === true && !row.claimable));
  }
}

async function read(ctx) {
  const data = await ctx.rpc(service, 'List', 'PromoListRequest', 'PromoListReply', { game_scene_id: 3 });
  ctx.assertCurrent();
  const now = Math.floor(ctx.now() / 1000);
  const rows = [];
  const actions = [];
  const claimed = new Set();
  const deadlines = new Set();
  for (const { kind, window, node, head } of indexList(data?.activities)) {
    if (!kind || !(now >= window.start && now < window.until)) continue;
    const title = titles[kind];
    const activityId = String(head.activity_id);
    const seen = new Map();
    const deadline = new Date((window.until - 1 + 8 * 3600) * 1000).toISOString().slice(5, 16).replace('T', ' ');
    function add(cmd, target, items, fields, eligible, group = 0, collected = false) {
      deadlines.add(`${title}至 ${deadline}`);
      const row = { ...fields, label: `${title} · ${fields.label}` };
      if (fields.total == null || fields.progress == null) { delete row.total; delete row.progress; }
      const expected = quantities(items);
      if (expected) row.rewards = ctx.items(expected);
      rows.push(row);
      if (!validId(target)) return;
      const daily = cmd === 82 && head.name === '每日任务';
      const period = daily ? day(now) * 86400 - 8 * 3600 : null;
      const until = daily ? Math.min(period + 86400, window.until) : window.until;
      const key = [kind, activityId, window.start, cmd, target, ...(group ? [group] : []), ...(daily ? [period] : [])].join(':');
      if (seen.has(key)) {
        const first = seen.get(key);
        first.status = row.status = '档位重复';
        delete first.actionKey;
        claimed.delete(key);
        return;
      }
      seen.set(key, row);
      if (collected && expected) claimed.add(key);
      if (!eligible) return;
      if (!expected) { row.status = '奖励待核实'; return; }
      row.actionKey = key;
      row.status = '可领取';
      actions.push({
        key, kind, label: '领取', detail: `${row.label}，免费领取本项奖励。`, cost: 0,
        activityId, start: window.start, until, cmd, target: String(target), group, expected, total: fields.total ?? 0,
      });
    }
    if (kind === 'reunion') {
      if (node.invite_gift) inviteRows(node.invite_gift, add);
    } else {
      if (node.task) {
        // A shop level alone cannot establish its opening day.
        const created = number(ctx.profile?.createdAt);
        const missingStart = kind === 'opening' && (ctx.shopUnconfirmed || !created || created > now);
        const origin = kind === 'opening' ? Math.max(window.start, created) : window.start;
        taskRows(node.task, add, missingStart ? null : day(now) - day(origin) + 1);
      }
      if (kind === 'pass' && node.growth_fund) passRows(node.growth_fund, add);
    }
  }
  const valid = new Set(rows.map(row => row.actionKey).filter(Boolean));
  return {
    rows, actions: actions.filter(action => valid.has(action.key)), claimed: [...claimed],
    note: rows.length ? `${[...deadlines].join('，')}（北京时间）。${ctx.shopUnconfirmed ? '' : '仅领免费奖励，不发送邀请。'}`
      : '本次未读到开放的餐厅活动任务或档位。',
  };
}

function contradictsClaim(data, cmd, target) {
  if (!data) return false;
  if (cmd === 82) return list(data.task?.tasks).some(t => String(t.task_id) === target && t.status !== 3);
  if (cmd === 83) return list(data.task?.tiers).some(t => String(t.tier_id) === target && t.status !== 3);
  if (cmd === 110) return list(data.invite_gift?.tiers).some(t => String(t.tier_id) === target && t.status === 1);
  const fund = data.growth_fund;
  const levels = list(fund?.tiers).concat(list(fund?.groups).flatMap(group => list(group.tiers)));
  return levels.some(t => String(t.tier_id) === target && !t.free_claimed);
}

function receiptMatches(reply, action) {
  const { activityId, cmd, target, expected, group } = action;
  const branch = branches[cmd];
  const result = reply?.[branch];
  if (!result || String(reply.id) !== activityId || number(reply.cmd) !== cmd
      || Object.values(branches).some(key => key !== branch && reply[key])
      || contradictsClaim(reply.data, cmd, target)
      || (reply.data?.activity && String(reply.data.activity.activity_id) !== activityId)) return false;
  const matching = rows => JSON.stringify(quantities(rows)) === JSON.stringify(expected);
  if (!matching(result.awards) || (list(reply.rewards).length && !matching(reply.rewards))) return false;
  const ids = list(result.ids);
  const levels = list(result.claimed_tiers);
  if (!ids.length && !levels.length) return false;
  if (ids.length && (ids.length !== 1 || String(ids[0]) !== target)) return false;
  if (levels.length && (cmd !== 76 || levels.length !== 1 || String(levels[0].tier_id) !== target
    || (levels[0].group_id ?? 0) !== group)) return false;
  return true;
}

async function perform(ctx, action) {
  const { cmd, activityId, target, start, until, kind } = action;
  const now = Math.floor(ctx.now() / 1000);
  const valid = kind === 'opening' ? [82, 83] : kind === 'pass' ? [76, 82, 83] : kind === 'reunion' ? [110] : [];
  if (!valid.includes(cmd) || !validId(activityId) || !validId(target) || action.cost !== 0
      || !quantities(action.expected) || (cmd === 76 && Number(target) > 2147483647)
      || !(now >= start && now < until) || (kind === 'reunion' && !reunionOpen(ctx.now()))) {
    throw Object.assign(new Error('餐厅活动资格已变，请刷新后再试'), { outcome: 'not_sent', code: 'RESTAURANT_QUOTE_CHANGED' });
  }
  const params = cmd === 82 ? { task_id: target } : cmd === 110 ? { tier_ids: [target] }
    : { tier_id: cmd === 76 ? Number(target) : target };
  ctx.assertCurrent();
  const reply = await ctx.send(service, 'Operate', 'PromoOperateRequest', 'PromoOperateReply',
    { id: activityId, cmd, [branches[cmd]]: params });
  ctx.assertCurrent();
  if (!receiptMatches(reply, action)) return { confirmed: false, message: '本次活动奖励尚未核实，请刷新查看领取状态。' };
  return { confirmed: true, message: `${titles[kind]}奖励已领取`, rewards: ctx.items(reply[branches[cmd]].awards) };
}

module.exports = { schema, read, perform };
