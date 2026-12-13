'use strict';

const { uint, rewardRows } = require('./pet-travel-season');
const { items } = require('./pet-travel-model');
const { seconds, day, optional, allowed } = require('./pet-travel-access');
const read = require('./pet-travel-card-state');
const { rememberReply, saveResult } = require('./pet-travel-events');

const actions = {
  unlockCard: ['UnlockCardByFragment', '碎片解锁', 'unlock'],
  giftCard: ['GiftCard', '赠送明信片', 'gifts'],
  askCard: ['RequestCard', '向好友求卡', 'requests'],
  claimCard: ['ClaimCardGift', '收取赠卡', 'mail'],
  agreeCard: ['AgreeCardRequest', '回应求卡', 'gifts'],
  declineCard: ['RejectCardRequest', '谢绝求卡', 'mail'],
  markCards: ['ClearNewCards', '标为已读', 'seen'],
};
const lane = key => actions[key][2];
const label = key => actions[key][1];
const hasPending = record => Object.keys(record.cards?.holds || {}).length > 0;

function prepare(ctx) {
  const r = ctx.record;
  const c = r.cards ||= { holds: {}, history: [] };
  if (c.day !== r.day) {
    c.day = r.day;
    c.spent = 0;
    c.nextAt = 0;
    c.history = c.history.filter(h => h.mail || h.scope === 'unlock' || h.scope === 'seen');
  }
  return c;
}

function due(ctx) {
  const c = ctx.record.cards;
  const times = Object.values(c.holds).map(h => h.checkAt);
  if (c.nextAt > seconds(ctx)) times.push(c.nextAt);
  return times.length ? Math.min(...times) : null;
}

function available(ctx, scope, id, mail) {
  const c = ctx.record.cards;
  if (c.holds[scope]) return false;
  if (mail && Object.values(c.holds).some(h => h.mail === mail)) return false;
  return !c.history.some(h => (mail && h.mail === mail) || (h.scope === scope && (
    (scope === 'unlock' && h.id === id)
    || (scope === 'seen' && h.ids?.includes(id))
    || (['gifts', 'requests'].includes(scope) && (h.unclear || h.id === id)))));
}

function direct(hold, receipt) {
  if (!receipt) return false;
  if (hold.scope === 'seen') {
    const ids = receipt.ids;
    return Array.isArray(ids) && ids.length === hold.ids.length && hold.ids.every(id => ids.includes(id));
  }
  if (hold.scope === 'requests') return uint(receipt.requests) === hold.quota - 1;
  if (uint(receipt.card?.id) !== hold.id) return false;
  const count = uint(receipt.card?.count);
  if (hold.scope === 'gifts') return count === hold.before - 1 && uint(receipt.gifts) === hold.quota - 1;
  return hold.key === 'claimCard' && count === hold.before + 1;
}

function giftRewards(hold, reply) {
  if (hold.key !== 'claimCard' || !reply?.rewards?.length) return;
  if (reply.card && uint(reply.card.id) !== hold.id) return;
  let rewards;
  try { rewards = rewardRows(reply.rewards); } catch { return; }
  const count = reply.card ? uint(reply.card.count) : null;
  if (count === hold.before + 1) hold.received = rewards;
  // A duplicate may be settled in fragments. This needs both an explicit
  // reward and removal of this exact gift from the inbox. A missing card
  // or a successful RPC alone cannot establish a conversion.
  else if (hold.before > 0 && (!reply.card || count === hold.before)
    && rewards.some(row => row.id === 1010)) {
    hold.received = rewards;
    hold.fragments = true;
  }
}

async function observed(ctx, hold) {
  if (hold.peer && !allowed(ctx)) return false;
  if (hold.mail) {
    const messages = await read.inbox(ctx);
    if (messages.some(row => row.hash === hold.mail)) return false;
    if (hold.key === 'declineCard' || hold.fragments) return true;
  }
  if (hold.quota) {
    if (day(ctx.now()) !== hold.day || !allowed(ctx)) return false;
    const q = await read.quota(ctx);
    if (q?.[hold.scope] !== hold.quota - 1 || day(ctx.now()) !== hold.day) return false;
    if (hold.scope === 'requests') return true;
  }
  const { rows, album } = await read.collection(ctx);
  if (!album.known) return false;
  if (hold.scope === 'seen') return hold.ids.every(id => rows.some(c => c.id === id && c.owned && !c.fresh));
  const row = rows.find(c => c.id === hold.id);
  if (hold.scope === 'gifts') return row?.count === hold.before - 1;
  if (hold.scope === 'unlock') return row?.owned && await read.balance(ctx) === hold.balance - hold.cost;
  return row?.count === hold.before + 1;
}

function finish(ctx, hold, message, unclear = false) {
  const { record } = ctx;
  const c = record.cards;
  delete c.holds[hold.scope];
  const { id, ids, mail, scope } = hold;
  c.history = [...c.history, { id, ids, mail, scope, unclear }].slice(-200);
  c.nextAt = seconds(ctx) + 5;
  record.seq++;
  const rewards = unclear ? [] : items(hold.received);
  if (!unclear && hold.fragments) message = '已收取重复明信片的碎片奖励';
  record.recent = { message, at: seconds(ctx), rewards };
  record.progress.checked.album = 0;
  const action = hold.fragments ? 'travel_fragments' : `travel_${hold.key}`;
  saveResult(ctx, unclear ? null : action, { source: hold });
  require('./warehouse').invalidatePanelBagCache?.();
}

// A lost response is not permission to replay. Reconcile the exact mail,
// quota, count or balance. An inconclusive transfer keeps only its own fence.
async function reconcile(ctx) {
  const now = seconds(ctx);
  const hold = Object.values(ctx.record.cards.holds).find(h => h.checkAt <= now);
  if (!hold) return false;
  if (await optional(ctx, () => observed(ctx, hold))) {
    finish(ctx, hold, `已核对${label(hold.key)}后的状态`);
  } else if (++hold.checks >= 2 && now - hold.at >= 120) {
    finish(ctx, hold, `${label(hold.key)}未取得完整凭据，已停止重复提交，其他任务继续`, true);
  } else {
    hold.checkAt = now + 90;
    ctx.save();
  }
  return true;
}

// The list and inbox may take several round trips. A matching target alone
// cannot authorize using the last copy, an exhausted quota or an owned card.
async function confirmStock(ctx, plan, scope) {
  const { meta } = plan;
  if (scope === 'unlock') {
    const book = await read.collection(ctx);
    return book.album.known && book.rows.some(row => row.id === meta.id && !row.owned && row.cost === meta.cost)
      && await read.balance(ctx) === meta.balance;
  }
  if (scope !== 'gifts' && scope !== 'requests') return true;
  if (!allowed(ctx, plan.gid)) return false;
  const quota = await read.quota(ctx);
  if (!quota || quota[scope] !== meta.quota) return false;
  const { rows } = await read.collection(ctx);
  return rows.some(row => row.id === meta.id && row.exchange && row.count === meta.before
    && (scope === 'gifts' ? row.count > 1 : !row.owned));
}

async function submit(ctx, plan, auto) {
  const { record } = ctx;
  const { key, payload, meta } = plan;
  const c = record.cards;
  const scope = lane(key);
  if (!await optional(ctx, () => confirmStock(ctx, plan, scope))) {
    c.nextAt = seconds(ctx) + 60;
    ctx.save();
    return { failed: true, changed: true, message: '持卡、碎片或今日额度已变动，本次未提交' };
  }
  const now = seconds(ctx);
  const hold = { ...meta, scope, key, day: record.day, at: now, checks: 0, checkAt: now + 30 };
  if (!available(ctx, scope, meta.id, meta.mail) || (plan.gid && !allowed(ctx, plan.gid))
    || (auto && record.blocked[key]?.until > now) || day(ctx.now() + 30000) !== record.day)
    return { failed: true, changed: true, message: '明信片条件已变化，本次未提交' };
  if (auto && meta.cost) {
    if (meta.cost > record.policy.dailyFragments - c.spent) return { failed: true, changed: true, message: '今日碎片额度不足' };
    c.spent += meta.cost;
  }
  c.holds[scope] = hold;
  record.seq++;
  const { reply, unsent, rejected } = await ctx.write(actions[key][0], payload);
  if (unsent || rejected) {
    delete c.holds[scope];
    if (auto && meta.cost) c.spent -= meta.cost;
    if (rejected) record.blocked[key] = { until: now + 1800 };
    c.nextAt = now + (unsent ? 30 : 180);
    const message = unsent ? '当前请求繁忙，明信片操作未发送' : rejected === 1000019
      ? '碎片不足，请刷新背包' : `${label(key)}未被接受（${rejected}）`;
    record.recent = { at: now, message, rewards: [] };
    ctx.save();
    return { attempted: true, failed: true, message };
  }
  giftRewards(hold, reply);
  if (!reply?.card || uint(reply.card.id) === hold.id) rememberReply(ctx, hold, reply);
  if (direct(hold, reply) || await optional(ctx, () => observed(ctx, hold))) {
    const message = `已完成${label(key)}${meta.cost ? `，消耗 ${meta.cost} 碎片` : ''}`;
    finish(ctx, hold, message);
    return { attempted: true, message: record.recent.message };
  }
  return { attempted: true, pending: true, message: `正在核对${label(key)}，不会重复提交` };
}

module.exports = { actions, label, hasPending, prepare, due, available, submit, reconcile };
