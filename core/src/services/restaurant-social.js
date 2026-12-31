'use strict';

const { createHash } = require('node:crypto');
const { decimalOf } = require('./item-amounts');
const dishes = require('../gameConfig/RestaurantDishes.json');

const VISIT = 'gamepb.visitpb.VisitService';
const RESTAURANT = 'gamepb.restaurantpb.RestaurantService';
const SOCIAL = 'gamepb.restaurantpb.RestaurantSocialService';
const STUDY = 'gamepb.restaurantpb.RestaurantStudyService';
const RECIPE = 'gamepb.restaurantpb.RestaurantRecipeService';

// Decode map entries individually to detect duplicate or unrelated trash ids.
const schema = `
message VisitEnter { int64 host_gid = 1; int32 global_scene_id = 2; int32 reason = 3; }
message VisitEntered { int32 global_scene_id = 1; }
message VisitLeave { int64 host_gid = 1; int32 global_scene_id = 2; }
message VisitHost { int64 host_gid = 1; }
message VisitTrash { int64 trash_id = 1; }
message VisitMooch {
  bool enabled = 1; bool can_mooch = 2; int64 next_mooch_at_ms = 3;
  int32 block_reason = 4; int64 stage_id = 5;
}
message VisitSocial {
  VisitMooch mooch_status = 1; repeated VisitTrash trashes = 2; bool can_clean_trash = 4;
}
message VisitRestaurant { VisitSocial social = 9; }
message VisitView { VisitRestaurant restaurant = 1; }
message VisitClean { int64 host_gid = 1; repeated int64 trash_ids = 2; }
message VisitTrashReward { repeated Item rewards = 1; }
message VisitTrashEntry { int64 id = 1; VisitTrashReward value = 2; }
message VisitCleaned {
  repeated VisitTrash trashes = 1; repeated Item rewards = 2;
  int64 cleaned_count = 3; repeated VisitTrashEntry clean_results = 4;
}
message VisitDish { int64 dish_id = 1; int64 count = 2; }
message VisitGuard { bool is_moocher_guard = 1; int64 guard_tier_id = 2; }
message VisitMeal {
  repeated VisitDish dishes = 1; int64 coin = 3; repeated Item lost_items = 4;
  VisitGuard guard_catch = 8; int64 exp = 9;
}
// Missing fee information must not be treated as an explicit free offer.
message VisitTuition { int64 id = 1; optional int64 count = 2; }
message VisitPreview { int64 plan_study_sec = 1; int64 expected_proficiency = 2; VisitTuition max_tuition = 3; }
message VisitChoice {
  int64 dish_id = 1; int64 total_proficiency = 2; int64 proficiency_cap = 3;
  VisitPreview preview = 4; bool is_my_cuisine = 5;
}
message VisitChoices { repeated VisitChoice candidates = 1; }
message VisitStart { int64 host_gid = 1; int64 dish_id = 2; }
message VisitStarted { int64 dispatch_id = 1; VisitPreview preview = 2; }
message VisitRecord {
  int64 dispatch_id = 1; int32 state = 2; int64 host_gid = 3; int64 dish_id = 4;
  int64 start_at = 5; int64 learned_sec = 6; int64 plan_study_sec = 7;
  int64 pending_proficiency = 10; int64 gained_proficiency = 11;
  int64 recall_ready_at = 12; VisitTuition tuition = 13; int32 end_reason = 14; int32 host_type = 15;
}
message VisitRecords { repeated VisitRecord records = 1; }
message VisitRecall { int64 dispatch_id = 1; }
message VisitGain { int64 gained_proficiency = 1; int64 total_proficiency = 2; bool proficiency_full = 3; }
message VisitRecalled { VisitGain gain_result = 3; }
`;

function positive(value) {
  const s = decimalOf(value);
  return s === '0' ? '' : s;
}

function amount(value) {
  const n = Number(decimalOf(value) || Number.NaN);
  return Number.isSafeInteger(n) ? n : Number.NaN;
}

function tuition(item) {
  return decimalOf(item?.id) === '1034' ? amount(item.count) : Number.NaN;
}

function fail(message = '好友餐厅状态已变化，请刷新') {
  throw Object.assign(new Error(message), { code: 'RESTAURANT_FRIEND_CHANGED', restaurantMessage: message,
    outcome: 'not_sent', isLocalRequestRejection: true });
}

const sessions = new WeakMap();
function current(ctx) {
  ctx.assertCurrent();
  const session = sessions.get(ctx);
  if (!session || session.host !== ctx.friend || session.owner !== ctx.gid || session.view !== ctx.view) fail();
  return session;
}

// Own study records must be checked before visiting. A completed dispatch can
// be settled at home, even if this friend is no longer accepting visitors.
async function prepareStudy(ctx, session) {
  const { records } = await ctx.rpc(STUDY, 'GetStudyDispatches', 'Empty', 'VisitRecords');
  current(ctx);
  if (!Array.isArray(records) || records.some(r => !positive(r?.dispatch_id) || !positive(r.host_gid)
    || !positive(r.dish_id) || ![1, 2, 3].includes(r.state))
    || new Set(records.map(r => String(r.dispatch_id))).size !== records.length) {
    session.note = '偷师记录不完整，已暂停派遣。';
    return;
  }
  session.records = records;
  session.active = records.filter(r => r.state !== 3);
  if (session.active.length) {
    const [record] = session.active;
    if (ctx.automatic && ctx.policy?.recall && session.active.length === 1 && !record.host_type
      && session.host !== String(record.host_gid)) {
      session.host = ctx.selectStudyHost?.(gid => gid === String(record.host_gid)) || session.host;
    }
    return;
  }
  if (ctx.pendingStudy) {
    session.note = '先核对上次派遣记录。';
    return;
  }
  if (ctx.automatic && !ctx.policy?.study) {
    session.note = '当前没有待收回的偷师任务。';
    return;
  }
  let latest = 0;
  const recent = new Set();
  for (const record of records) {
    const start = amount(record.start_at);
    const stamp = start < 1e11 ? start * 1000 : start;
    if (!(stamp > 0 && stamp <= ctx.now())) {
      session.note = '上次派遣时间未确认，已暂停偷师。';
      return;
    }
    if (stamp > latest) { latest = stamp; recent.clear(); }
    if (stamp === latest) recent.add(String(record.host_gid));
  }
  if (ctx.automatic && recent.has(session.host))
    session.host = ctx.selectStudyHost?.(gid => !recent.has(gid)) || session.host;
  if (recent.has(session.host)) {
    session.note = '不能连续两次在同一家餐厅偷师，请选择其他好友。';
    return;
  }
  const { recipes } = await ctx.rpc(RECIPE, 'GetAllRecipeProgress', 'Empty', 'MenuOverview');
  current(ctx);
  if (!Array.isArray(recipes) || !recipes.length) fail('未读到自己的菜谱进度');
  session.recipes = new Map();
  for (const entry of recipes) {
    const id = positive(entry?.id);
    const recipe = entry?.value;
    if (!id || !recipe || session.recipes.has(id) || (recipe.dish_id !== undefined && positive(recipe.dish_id) !== id))
      fail('菜谱编号不一致，请刷新后再试');
    session.recipes.set(id, recipe);
  }
}

async function withFriend(ctx, fn) {
  const { friend: host, gid: owner, view } = ctx;
  if (sessions.has(ctx) || !['friends', 'study'].includes(view) || positive(host) !== host || !host
    || positive(owner) !== owner || !owner || host === owner) fail('请先选择一位好友');
  const session = { host, owner, view, offers: new Map() };
  sessions.set(ctx, session);
  let target;
  let result;
  let leaveFailed = false;
  try {
    current(ctx);
    if (view === 'study') {
      await prepareStudy(ctx, session);
      if (!session.recipes) return await fn();
    }
    current(ctx);
    ctx.beforeVisit?.();
    target = { host_gid: session.host, global_scene_id: 3 };
    const entered = await ctx.rpc(VISIT, 'EnterScene', 'VisitEnter', 'VisitEntered', { ...target, reason: 2 });
    if (entered?.global_scene_id !== 3) fail('未确认进入好友餐厅');
    session.entered = true;
    current(ctx);
    result = await fn();
  } finally {
    sessions.delete(ctx);
    if (session.entered) {
      try {
        ctx.assertCurrent();
        if (ctx.gid !== owner) fail();
        await ctx.rpc(VISIT, 'LeaveScene', 'VisitLeave', 'Empty', target);
      } catch { leaveFailed = true; }
    }
  }
  if (leaveFailed) {
    // Farm restoration is owned by the outer scene lease. Never replay a
    // confirmed write just because the subsequent leave failed.
    if (!session.sent) fail('好友餐厅离场未确认，请等待农场恢复后刷新');
    const warning = '好友餐厅离场未确认，请稍后刷新。';
    return { ...result, message: [result?.message, warning].filter(Boolean).join(' '), leaveUnconfirmed: true };
  }
  return result;
}

function offer(session, out, row, kind, label, fields, execute) {
  const binding = JSON.stringify([session.owner, session.host, ...fields]);
  const key = `${kind}:${createHash('sha256').update(binding).digest('hex')}`;
  const action = { key, kind, label, detail: row.detail, cost: 0 };
  if (kind === 'mooch') action.manualOnly = !session.allowMooch;
  if (kind === 'friendClean') action.ids = fields;
  if (kind === 'study') action.studyDish = fields[0];
  if (kind === 'recall') { action.studyDish = fields[1]; action.dispatch = fields[0]; }
  session.offers.set(key, { action: Object.freeze(action), execute });
  // The account-wide daily attempt is bounded by the ledger. A fresh pile
  // of trash on every visit must not indefinitely displace that one attempt.
  if (kind === 'mooch' && session.allowMooch) out.actions.unshift(action);
  else out.actions.push(action);
  row.actionKey = key;
}

function totals(items) {
  const values = new Map();
  for (const item of items) {
    const id = positive(item?.id);
    const count = positive(item?.count);
    if (!id || !count) return null;
    const sum = (values.get(id) || 0n) + BigInt(count);
    if (!positive(sum)) return null;
    values.set(id, sum);
  }
  return values;
}

function uncertain(reason) {
  return { confirmed: false, message: `${reason}，请先在小游戏内核对结果` };
}

async function clean(ctx, host, ids) {
  const reply = await ctx.send(SOCIAL, 'CleanTrash', 'VisitClean', 'VisitCleaned', { host_gid: host, trash_ids: ids });
  const count = amount(reply?.cleaned_count);
  const entries = reply?.clean_results || [];
  const cleaned = new Set(entries.map(e => positive(e?.id)));
  if (!(count > 0 && count <= ids.length) || (entries.length && (entries.length !== count
    || cleaned.size !== count || entries.some(e => !e.value || !ids.includes(positive(e.id)))))
    || reply.trashes?.some(t => cleaned.has(positive(t?.trash_id)) || (count === ids.length && ids.includes(positive(t?.trash_id)))))
    return uncertain('打扫数量或目标未确认');
  const aggregate = totals(reply.rewards || []);
  const details = totals(entries.flatMap(e => e.value.rewards || []));
  if (!aggregate || !details || (aggregate.size && details.size && (aggregate.size !== details.size
    || Array.from(details).some(([id, n]) => aggregate.get(id) !== n)))) return uncertain('打扫奖励明细不一致');
  const items = aggregate.size ? aggregate : details;
  const xp = items.get('1104');
  const rewards = ctx.items(Array.from(items, ([id, n]) => ({ id, count: String(n) })));
  return { confirmed: true, message: `已打扫 ${count} 处，${xp ? `餐厅经验 +${xp}` : '回执未列出餐厅经验'}`, rewards };
}

async function mooch(ctx, host) {
  const reply = await ctx.send(SOCIAL, 'MoochDish', 'VisitHost', 'VisitMeal', { host_gid: host });
  const losses = reply?.lost_items || [];
  const served = reply?.dishes || [];
  const experience = amount(reply?.exp ?? 0);
  const coins = amount(reply?.coin ?? 0);
  const caught = !!positive(reply?.guard_catch?.guard_tier_id) || reply?.guard_catch?.is_moocher_guard === true;
  if (!totals(losses) || served.some(d => !positive(d?.dish_id) || !positive(d.count))
    || !Number.isFinite(experience) || !Number.isFinite(coins)
    || !(caught || losses.length || served.length || experience || coins)) return uncertain('偷吃回执不完整');
  const lines = [];
  if (caught) lines.push('遇到守卫');
  if (losses.length) lines.push(`损失 ${ctx.items(losses).map(i => `${i.name} ×${i.count}`).join('、')}`);
  if (served.length) lines.push(`尝到 ${served.map(d => `${ctx.dishName(d.dish_id)} ×${d.count}`).join('、')}`);
  const rewards = [];
  if (experience) {
    lines.push(`餐厅经验 +${experience}`);
    rewards.push({ id: '1104', count: String(experience) });
  }
  if (coins) rewards.push({ id: '1034', count: String(coins) });
  return { confirmed: true, stopMooch: caught || losses.length > 0, message: lines.join('，') || `美食金币 +${coins}`, rewards: ctx.items(rewards) };
}

async function visitRows(ctx, session, out) {
  const { host } = session;
  const view = await ctx.rpc(RESTAURANT, 'GetRestaurantVisitorView', 'VisitHost', 'VisitView', { host_gid: host });
  current(ctx);
  const social = view?.restaurant?.social;
  if (!social) fail('未读到好友餐厅的互动状态');
  const ids = social.trashes?.map(t => positive(t?.trash_id)).sort();
  const available = social.can_clean_trash === true && ids?.length > 0 && ids.every(Boolean) && new Set(ids).size === ids.length;
  if (ids?.every(Boolean) && new Set(ids).size === ids.length) out.trash = ids;
  const tidy = { label: '帮忙打扫', status: available ? '可打扫' : '暂不可打扫', detail: available ? `打扫好友餐厅的 ${ids.length} 处垃圾，经验以回执为准。` : '当前没有确认可打扫的垃圾。' };
  out.rows.push(tidy);
  if (available) offer(session, out, tidy, 'friendClean', '打扫', ids, () => clean(ctx, host, ids));
  const meal = social.mooch_status;
  const enabled = meal?.enabled === true && meal.can_mooch === true && amount(meal.block_reason ?? 0) === 0
    && amount(meal.next_mooch_at_ms ?? 0) <= ctx.now();
  session.allowMooch = ctx.automatic && ctx.policy?.mooch === true && ctx.policy?.enabled === true;
  const row = { label: '偷吃', status: enabled ? '可偷吃' : '暂不可用', detail: enabled ? '偷吃一次。遇到守卫可能损失物品，数量无法预先确定。' : '当前不能偷吃。' };
  out.rows.push(row);
  if (enabled && (!ctx.automatic || session.allowMooch)) offer(session, out, row, 'mooch', '偷吃一次',
    [meal.stage_id, meal.next_mooch_at_ms], () => mooch(ctx, host));
}

async function start(ctx, host, id, seconds, expected) {
  const reply = await ctx.send(STUDY, 'DispatchStudy', 'VisitStart', 'VisitStarted', { host_gid: host, dish_id: id });
  const preview = reply?.preview;
  if (!positive(reply?.dispatch_id) || tuition(preview?.max_tuition) !== 0
    || amount(preview.plan_study_sec) !== seconds || amount(preview.expected_proficiency) !== expected)
    return uncertain('偷师派遣回执与预览不符');
  return { confirmed: true, message: `已派遣学习${ctx.dishName(id)}，预计 ${Math.ceil(seconds / 60)} 分钟` };
}

async function recall(ctx, record) {
  const reply = await ctx.send(STUDY, 'RecallStudy', 'VisitRecall', 'VisitRecalled', { dispatch_id: record.dispatch_id });
  const gained = amount(reply?.gain_result?.gained_proficiency);
  const total = amount(reply?.gain_result?.total_proficiency);
  if (!(gained > 0 && total >= gained && gained === amount(record.pending_proficiency))) return uncertain('未确认本次偷师熟练度');
  return { confirmed: true, message: `已收回${ctx.dishName(record.dish_id)}的偷师任务，熟练度 +${gained}，当前 ${total}` };
}

function activeRows(ctx, session, out) {
  // Private scheduling hint only. The next turn must still verify its roster.
  if (ctx.automatic && ctx.policy?.recall && session.active.length === 1 && !session.active[0].host_type)
    out.activeHost = String(session.active[0].host_gid);
  for (const record of session.active) {
    const complete = record.state === 2;
    const selected = String(record.host_gid) === session.host && (record.host_type ?? 0) === 0;
    const fee = tuition(record.tuition);
    const elapsed = amount(record.learned_sec ?? 0);
    const seconds = amount(record.plan_study_sec);
    const ready = amount(record.recall_ready_at ?? 0);
    const pending = amount(record.pending_proficiency);
    const status = complete ? '待结算' : '偷师中';
    const canRecall = complete && selected && session.active.length === 1 && pending > 0 && fee === 0
      && [0, 1, 2].includes(record.end_reason ?? 0) && (ready < 1e11 ? ready * 1000 : ready) <= ctx.now();
    const row = { label: ctx.dishName(record.dish_id), status, detail: !selected
      ? '已有其他餐厅的偷师记录，请切换到对应好友查看。'
      : !complete ? '已有派遣，等完成后再结算。'
      : canRecall ? `待收回熟练度 ${pending}，学费为零。`
      : '当前无法确认可免费收回，请在小游戏里核对学费与进度。' };
    if (seconds > 0 && elapsed <= seconds) Object.assign(row, { progress: elapsed, total: seconds });
    out.rows.push(row);
    if (canRecall) offer(session, out, row, 'recall', '收回', [record.dispatch_id, record.dish_id, pending], () => recall(ctx, record));
  }
}

async function studyRows(ctx, session, out) {
  out.study = (session.records || []).filter(r => String(r.host_gid) === session.host
    && !r.host_type && tuition(r.tuition) === 0).map(r => ({
    dispatch: r.dispatch_id, dish: r.dish_id, state: r.state, gain: amount(r.gained_proficiency),
    start: amount(r.start_at) < 1e11 ? amount(r.start_at) * 1000 : amount(r.start_at),
  }));
  if (session.note) { out.note = session.note; return; }
  if (session.active.length) { activeRows(ctx, session, out); return; }
  const { host } = session;
  const reply = await ctx.rpc(STUDY, 'GetStudyCandidates', 'VisitHost', 'VisitChoices', { host_gid: host });
  current(ctx);
  const candidates = reply?.candidates;
  if (!Array.isArray(candidates) || new Set(candidates.map(c => positive(c?.dish_id))).size !== candidates.length)
    fail('好友餐厅的偷师候选未确认');
  for (const candidate of candidates) {
    const id = positive(candidate?.dish_id);
    const dish = dishes[id];
    const own = session.recipes.get(id);
    const cap = amount(candidate?.proficiency_cap);
    const progress = amount(candidate?.total_proficiency ?? 0);
    const seconds = amount(candidate?.preview?.plan_study_sec);
    const expected = amount(candidate?.preview?.expected_proficiency);
    const fee = tuition(candidate?.preview?.max_tuition);
    if (!dish || !(dish.level > 0 && dish.level <= ctx.profile.level && progress < cap && seconds > 0 && expected > 0)) continue;
    // Foreign recipes can be absent from our own cuisine. A known recipe must
    // still be unmastered, at the same proficiency and eligible for learning.
    if (own ? (own.recipe_state !== 1 || amount(own.proficiency ?? 0) !== progress) : candidate.is_my_cuisine === true) continue;
    const row = { label: dish.name, progress, total: cap, status: '熟练度',
      detail: fee === 0 ? `偷师${dish.name}，约 ${Math.ceil(seconds / 60)} 分钟，预计增加 ${expected} 点熟练度，学费为零。`
        : fee > 0 ? `最高学费 ${fee} 美食金币，请在小游戏内确认。` : '学费未确认，暂不派遣。' };
    out.rows.push(row);
    if (fee === 0) offer(session, out, row, 'study', '免费偷师', [id, progress, cap, seconds, expected],
      () => start(ctx, host, id, seconds, expected));
  }
  if (!out.rows.length) out.note = '这家餐厅暂无确认可学的新菜。';
}

async function read(ctx) {
  const session = current(ctx);
  if (session.read) fail();
  session.read = true;
  const out = { rows: [], actions: [] };
  if (session.view === 'friends') await visitRows(ctx, session, out);
  else await studyRows(ctx, session, out);
  return out;
}

async function perform(ctx, action) {
  const session = current(ctx);
  const approved = session.offers.get(action?.key);
  if (!approved || session.sent || (approved.action.manualOnly && ctx.automatic)
    || Object.keys(approved.action).some(k => action[k] !== approved.action[k])) fail();
  session.sent = true;
  return approved.execute();
}

module.exports = { schema, withFriend, read, perform };
