'use strict';

const { fingerprint, isInt } = require('./feature-journal');
const { uint } = require('./pet-travel-season');
const { canFundJoin, contactKey, included, explicitlyIncluded, allowed, contacts, keyOf, optional, ref, seconds } = require('./pet-travel-access');
const { withInvitation } = require('./shop-travel-rpc');
const { rememberReply, saveResult, logPartyStatus } = require('./pet-travel-events');
const { smartPlan, manualSupply } = require('./pet-travel-planner');

const windowSeconds = 3600;
const guardSeconds = 15;
const maxJoinRejections = 64;
const deadline = state => Math.min(state.start + windowSeconds, state.end);
const validToken = s => typeof s === 'string' && /^[\w.-]{8,256}$/.test(s);
const sameTrip = (ctx, state) => ctx.record.sentInvite?.trip === state.tripProof.key;
const acted = (ctx, state) => sameTrip(ctx, state)
  || (ctx.record.inviteHistory || []).some(row => row.trip === state.tripProof.key);
function open(ctx, state) {
  const now = seconds(ctx);
  return state.stage === 'traveling' && state.start > 0 && state.start <= now && deadline(state) > now + guardSeconds
    && state.tripProof.serial && state.tripProof.serial !== '0' && !state.tripProof.partners.length;
}

function status(ctx, state) {
  const sent = sameTrip(ctx, state) ? ctx.record.sentInvite : null;
  const until = state.stage === 'traveling' && state.start ? deadline(state) : 0;
  const phase = state.companions.length ? 'together' : sent?.pending ? 'checking'
    : !open(ctx, state) ? 'closed' : sent ? 'waiting' : acted(ctx, state) ? 'checking' : 'open';
  const retry = ctx.record.inviteRetry;
  return { until, phase, ...(sent?.source && { source: sent.source }),
    ...(retry?.trip === state.tripProof.key && open(ctx, state) && !sent && { retryAt: retry.at, reason: retry.reason }),
    ...(ctx.record.inviteResult?.trip === state.tripProof.key && { result: ctx.record.inviteResult.result }) };
}

function inviteTargets(ctx, state, roster) {
  const ready = open(ctx, state) && !acted(ctx, state) && roster.canInvite && !roster.pending;
  const last = new Map((ctx.record.inviteHistory || []).map(row => [row.who, row.at]));
  return roster.friends.map(f => {
    const prior = last.get(fingerprint(f.id)) || 0;
    const stateName = f.sent ? '已邀请' : ({ 1: '空闲', 3: '游历中', 4: '休息中', 6: '已结伴' })[f.busy] || '不可邀请';
    const available = Boolean(ready && !f.sent && f.busy === 1 && isInt(Number(f.id), 1, 0xFFFFFFFF));
    return { ...f, prior, stateName, available, ref: ref(ctx, 'invite', state.tripProof.key, f.id) };
  }).sort((a, b) => Number(b.available) - Number(a.available) || a.prior - b.prior || b.level - a.level);
}

function offersOf(ctx, data, roster, at) {
  if (!Array.isArray(data?.invites)) throw new Error('邀请列表暂时不可用');
  const friends = new Map(roster.friends.map(f => [f.id, f]));
  const groups = new Map();
  for (const row of data.invites) {
    const gid = keyOf(row?.gid);
    const trip = keyOf(row?.trip);
    const f = friends.get(gid);
    const duration = uint(row?.duration);
    const elapsed = uint(row?.elapsed ?? 0);
    const count = uint(row?.minutes) / 240;
    if (!f || !trip || Number(row.state) !== 1 || !validToken(row.token) || !isInt(count, 1, 9)
      || !duration || elapsed === null || ![1, 3].includes(f.busy)) continue;
    const ends = Math.min(at + Math.min(windowSeconds, duration) - elapsed, f.end || Infinity,
      f.start ? f.start + windowSeconds : Infinity);
    if (ends <= seconds(ctx) + guardSeconds) continue;
    const key = fingerprint([gid, trip]);
    if (groups.has(key)) groups.set(key, null);
    else groups.set(key, { key, gid, trip, count, ends, name: f.name, token: row.token,
      ref: ref(ctx, 'join', key, row.token, count) });
  }
  return [...groups.values()].filter(Boolean).sort((a, b) => a.ends - b.ends);
}

async function inbox(ctx, roster, observedAt = seconds(ctx)) {
  if (!allowed(ctx) || roster.quiet) return [];
  const at = Math.min(observedAt, seconds(ctx));
  const received = await ctx.read('ListReceivedInvites');
  return offersOf(ctx, received, roster, at);
}

function fits(state, amount, foodId) {
  return state.foods.some(f => f.unlocked && f.count >= amount && (!foodId || foodId === f.id));
}

async function panel(ctx, state, travel, gold) {
  const list = await contacts(ctx);
  const offers = list.quiet ? [] : await optional(ctx, () => inbox(ctx, list));
  const ready = travel.canStart && state.dogs.some(d => d.state === 'idle');
  const now = seconds(ctx);
  const quiet = list.quiet || !allowed(ctx);
  const incoming = quiet ? [] : (offers || []).filter(offer => live(ctx, offer)).map(offer => {
    const { gid, ref, name, count, ends } = offer;
    const reason = !travel.canStart ? '正在游历或核对行程与行囊'
      : !ready ? '暂无空闲宠物' : !fits(state, count) ? '同一种食物库存不足' : '';
    let supply;
    let topUp;
    if (reason && ready) {
      const quote = manualSupply(ctx.record, travel, gold, count);
      if (quote.action === 'buy') {
        const food = travel.foods.find(row => row.id === quote.foodId);
        topUp = { stamp: travel.stamp, name: food.name, foodId: food.id, stock: food.count,
          count: quote.count, cost: quote.cost, price: food.order.price, remaining: food.order.remaining };
      }
      if (!topUp) supply = quote.reason;
      else if (!canFundJoin(ctx.record.policy)) supply = '未开启自动补给或今日上限为零';
      else if (!included(ctx, 'joinList', gid)) supply = '不在自动接受名单';
      else if (!matchesAutoJoin(ctx, offer) || !canAttemptAutoJoin(ctx) || ctx.record.blocked.buy?.until > now)
        supply = '上次操作被拒绝，自动补给暂缓';
      else {
        const plan = smartPlan(ctx.record, { ...travel, canClaim: false }, gold, count, true);
        supply = plan.action === 'buy' ? '自动补给计划：' + plan.reason : plan.reason;
      }
    }
    return { ref, name, count, ends, available: !reason, reason, supply, topUp };
  });
  const friends = quiet ? [] : inviteTargets(ctx, state, list).map(({ id, name, ref, level, stateName, available }) =>
    ({ key: contactKey(ctx, id), name, ref, level, stateName, available }));
  const join = ctx.record.holds.start;
  const joinResult = join?.partner ? { message: '正在核对同游行程', source: join.source } : ctx.record.joinResult;
  return { now, quiet, failed: offers === null, pending: list.pending, ...status(ctx, state), joinResult, incoming, friends };
}

function validJoinRejections(entries) {
  return entries === undefined || (entries && typeof entries === 'object' && !Array.isArray(entries)
    && Object.keys(entries).length <= maxJoinRejections
    && Object.entries(entries).every(([key, until]) => /^[a-f0-9]{64}$/.test(key) && isInt(until, 1)));
}

function pruneJoinRejections(ctx) {
  const entries = ctx.record.joinRejections;
  if (!entries) return;
  const now = seconds(ctx);
  const active = Object.entries(entries).filter(([, until]) => until > now);
  if (!active.length) delete ctx.record.joinRejections;
  else if (active.length === Object.keys(entries).length) return;
  else ctx.record.joinRejections = Object.fromEntries(active);
  ctx.save();
}

// Keep every live rejection if the ledger fills, and pause automatic joins
// until there is room to record another refusal.
const canAttemptAutoJoin = ctx => Object.keys(ctx.record.joinRejections || {}).length < maxJoinRejections;
const matchesAutoJoin = (ctx, offer) => ctx.record.policy.autoJoin && included(ctx, 'joinList', offer.gid)
  && !(ctx.record.joinRejections?.[offer.key] > seconds(ctx));

function rejectAutoJoin(ctx, offer, now) {
  (ctx.record.joinRejections ||= {})[offer.key] = Math.max(offer.ends, now + 1800);
}

async function selectPartner(ctx, state, selection, {
  selectedRef, automatic = false, currentRoster, eligible = offer => fits(state, offer.count, selection.foodId),
} = {}) {
  if (!automatic && !selectedRef) return null;
  if (!allowed(ctx)) return null;
  const roster = currentRoster ?? await contacts(ctx);
  if (!roster.friends.length) return null;
  // 补给核价过程中经过的时间不能加回邀请的有效期。
  const offers = await inbox(ctx, roster, currentRoster ? state.now : undefined);
  const candidates = offers.filter(offer => (!selectedRef || selectedRef === offer.ref) && (!automatic || matchesAutoJoin(ctx, offer))
    && (!selection.count || selection.count === offer.count) && live(ctx, offer) && eligible(offer));
  // Within each group the earliest expiring invitation still wins.
  return candidates.find(offer => fits(state, offer.count, selection.foodId)) || candidates[0] || null;
}

const live = (ctx, offer) => offer.ends > seconds(ctx) + guardSeconds && allowed(ctx, offer.gid);

function attach(ctx, plan, partner) {
  if (!live(ctx, partner) || plan.payload.food.count !== partner.count)
    throw new Error('邀请已变化，本次没有派出宠物');
  plan.payload = withInvitation(plan.payload, partner);
  plan.hold.partner = fingerprint(partner.gid);
}

function mark(ctx, trip, message, source, confirmed = false) {
  ctx.record.seq++;
  ctx.record.recent = { at: seconds(ctx), message, rewards: [], source };
  ctx.record.inviteResult = { trip, result: { message, source } };
  saveResult(ctx, confirmed ? 'travel_invite' : null, { source: ctx.record.sentInvite });
  logPartyStatus(source, message);
}

async function reconcile(ctx, state, force = false) {
  const sent = ctx.record.sentInvite;
  if (!sent?.pending || (!force && sent.checkAt > seconds(ctx))) return false;
  const currentTrip = sameTrip(ctx, state);
  const together = currentTrip && state.tripProof.partners.includes(sent.who);
  if (together || !currentTrip || !open(ctx, state)) {
    sent.pending = false;
    mark(ctx, sent.trip, together ? '好友已加入本次游历' : '本次邀请窗口已结束，未重复发送',
      sent.source, together);
    return true;
  }
  sent.checkAt = seconds(ctx) + 90;
  const list = await optional(ctx, () => contacts(ctx));
  if (list?.friends.some(f => fingerprint(f.id) === sent.who && f.sent === 1)) {
    sent.pending = false;
    mark(ctx, sent.trip, '同游邀请已发出，等待好友回应', sent.source, true);
    return true;
  }
  ctx.save();
  return false;
}

async function send(ctx, state, manual, fresh) {
  const { record } = ctx;
  const auto = !manual;
  const source = auto ? 'auto' : 'manual';
  const trip = state.tripProof.key;
  const schedule = (delay, reason, report = true) => {
    const at = seconds(ctx) + delay;
    if (report && (record.inviteRetry?.trip !== trip || record.inviteRetry.reason !== reason))
      logPartyStatus(source, reason);
    record.inviteRetry = { trip, at: at < deadline(state) - guardSeconds ? at : deadline(state), reason };
    ctx.save();
  };
  const closed = { failed: true, changed: true, message: '邀请窗口、好友状态或同行人已变化，本次没有发送' };
  if (!open(ctx, state) || acted(ctx, state) || !allowed(ctx)
    || (auto && (record.policy.inviteList?.length === 0
      || (record.inviteRetry?.trip === trip && record.inviteRetry.at > seconds(ctx))))) return auto ? null : closed;
  const roster = auto ? await optional(ctx, () => contacts(ctx)) : await contacts(ctx);
  const candidate = roster && inviteTargets(ctx, state, roster).find(friend => friend.available
    && (auto ? (record.policy.inviteList == null
      ? seconds(ctx) - friend.prior > 86400 : explicitlyIncluded(ctx, 'inviteList', friend.id)) : friend.ref === manual.ref));
  if (!candidate) {
    if (auto && open(ctx, state) && allowed(ctx))
      schedule(180, !roster ? '暂时无法读取好友名单' : roster.pending ? '已有邀请等待回应'
        : !roster.canInvite ? '游戏暂未开放本次邀请' : '暂无符合名单、状态或冷却条件的好友');
    return auto ? null : closed;
  }
  const current = await fresh();
  if (!open(ctx, current) || current.tripProof.key !== trip || !allowed(ctx, candidate.id))
    return closed;
  const at = seconds(ctx);
  const who = fingerprint(candidate.id);
  const sent = { who, at, trip, source, pending: true, checkAt: at + 60 };
  const previous = record.inviteHistory || [];
  record.sentInvite = sent;
  delete record.inviteRetry;
  delete record.inviteResult;
  record.inviteHistory = [...previous.filter(row => row.at > at - 86400), { at, who, trip }].slice(-100);
  record.seq++;
  const { reply, rejected, unsent } = await ctx.write('SendInvite', { gids: [Number(candidate.id)] });
  if (rejected || unsent) {
    delete record.sentInvite;
    record.inviteHistory = previous;
    const message = unsent ? '请求额度不足，本次未邀请' : `暂时无法邀请好友（${rejected}）`;
    if (auto) schedule(unsent ? 60 : 300, message, false);
    mark(ctx, trip, message, source);
    return { attempted: true, failed: true, message };
  }
  if ((!reply?.trip || keyOf(reply.trip) === current.tripProof.serial)
    && (!reply?.token || (validToken(reply.token) && fingerprint(reply.token) === current.tripProof.token)))
    rememberReply(ctx, sent, reply);
  if (keyOf(reply?.trip) === current.tripProof.serial && validToken(reply?.token)
    && current.tripProof.token && fingerprint(reply.token) === current.tripProof.token) {
    sent.pending = false;
    mark(ctx, trip, '同游邀请已发出，等待好友回应', source, true);
  } else {
    await reconcile(ctx, current, true);
  }
  if (sent.pending) logPartyStatus(source, '正在核对邀请记录，本次行程不会重发');
  return { attempted: true, pending: sent.pending, message: sent.pending ? '正在核对邀请记录，本次行程不会重发' : record.recent.message };
}

module.exports = { panel, status, selectPartner, live, attach, reconcile, send,
  validJoinRejections, pruneJoinRejections, canAttemptAutoJoin, matchesAutoJoin, rejectAutoJoin };
