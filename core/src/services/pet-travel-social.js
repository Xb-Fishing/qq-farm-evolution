'use strict';

const { fingerprint, isInt } = require('./feature-journal');
const { uint } = require('./pet-travel-season');
const { contactKey, included, allowed, contacts, keyOf, optional, ref, seconds } = require('./pet-travel-access');
const { withInvitation } = require('./shop-travel-rpc');
const { rememberReply, saveResult } = require('./pet-travel-events');

const windowSeconds = 3600;
const guardSeconds = 15;
const deadline = state => Math.min(state.start + windowSeconds, state.end);
const validToken = s => typeof s === 'string' && /^[\w.-]{8,256}$/.test(s);
const acted = (ctx, state) => ctx.record.sentInvite?.trip === state.tripProof.key;
function open(ctx, state) {
  const now = seconds(ctx);
  return state.stage === 'traveling' && state.start > 0 && state.start <= now && deadline(state) > now + guardSeconds
    && state.tripProof.serial && state.tripProof.serial !== '0' && !state.tripProof.partners.length;
}

function status(ctx, state) {
  const sent = acted(ctx, state) ? ctx.record.sentInvite : null;
  const until = state.stage === 'traveling' && state.start ? deadline(state) : 0;
  const phase = state.companions.length ? 'together' : !open(ctx, state) ? 'closed'
    : sent ? sent.pending ? 'checking' : 'waiting' : 'open';
  return { until, phase };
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
    else groups.set(key, { gid, trip, count, ends, name: f.name, token: row.token,
      ref: ref(ctx, 'join', key, row.token, count) });
  }
  return [...groups.values()].filter(Boolean).sort((a, b) => a.ends - b.ends);
}

async function inbox(ctx, roster) {
  if (!allowed(ctx) || roster.quiet) return [];
  const at = seconds(ctx);
  const received = await ctx.read('ListReceivedInvites');
  return offersOf(ctx, received, roster, at);
}

function fits(state, amount, foodId) {
  return state.foods.some(f => f.unlocked && f.count >= amount && (!foodId || foodId === f.id));
}

async function panel(ctx, state, canStart) {
  const list = await contacts(ctx);
  const offers = list.quiet ? [] : await optional(ctx, () => inbox(ctx, list));
  const ready = canStart && state.dogs.some(d => d.state === 'idle');
  const now = seconds(ctx);
  const quiet = list.quiet || !allowed(ctx);
  const incoming = quiet ? [] : (offers || []).map(({ ref, name, count, ends }) => ({
    ref, name, count, ends, available: ready && fits(state, count),
  }));
  const friends = quiet ? [] : inviteTargets(ctx, state, list).map(({ id, name, ref, level, stateName, available }) =>
    ({ key: contactKey(ctx, id), name, ref, level, stateName, available }));
  return { now, quiet, failed: offers === null, pending: list.pending, ...status(ctx, state), incoming, friends };
}

async function selectPartner(ctx, state, selection, manualRef) {
  if (!allowed(ctx)) return null;
  const roster = await contacts(ctx);
  if (!roster.friends.length) return null;
  const offers = await inbox(ctx, roster);
  return offers.find(offer => (manualRef ? manualRef === offer.ref : included(ctx, 'joinList', offer.gid))
    && (!selection.count || selection.count === offer.count) && fits(state, offer.count, selection.foodId)
    && allowed(ctx, offer.gid)) || null;
}

function attach(ctx, plan, partner) {
  if (!allowed(ctx, partner.gid) || partner.ends <= seconds(ctx) + guardSeconds
    || plan.payload.food.count !== partner.count) throw new Error('邀请已变化，本次没有派出宠物');
  plan.payload = withInvitation(plan.payload, partner);
  plan.hold.partner = fingerprint(partner.gid);
}

function mark(ctx, message, confirmed = false) {
  ctx.record.seq++;
  ctx.record.recent = { at: seconds(ctx), message, rewards: [] };
  saveResult(ctx, confirmed ? 'travel_invite' : null, { source: ctx.record.sentInvite });
}

async function reconcile(ctx, state, force = false) {
  const sent = ctx.record.sentInvite;
  if (!sent?.pending || (!force && sent.checkAt > seconds(ctx))) return false;
  const together = state.tripProof.partners.includes(sent.who);
  if (together || !acted(ctx, state) || !open(ctx, state)) {
    sent.pending = false;
    mark(ctx, together ? '好友已加入本次游历' : '本次邀请窗口已结束，未重复发送',
      together && acted(ctx, state));
    return true;
  }
  sent.checkAt = seconds(ctx) + 90;
  const list = await optional(ctx, () => contacts(ctx));
  if (list?.friends.some(f => fingerprint(f.id) === sent.who && f.sent === 1)) {
    sent.pending = false;
    mark(ctx, '同游邀请已发出，等待好友回应', true);
    return true;
  }
  ctx.save();
  return false;
}

async function send(ctx, state, manual, fresh) {
  const { record } = ctx;
  const auto = !manual;
  const closed = { failed: true, changed: true, message: '邀请窗口、好友状态或同行人已变化，本次没有发送' };
  if (!open(ctx, state) || acted(ctx, state) || !allowed(ctx)
    || (auto && (record.inviteAfter || 0) > seconds(ctx))) return auto ? null : closed;
  const roster = auto ? await optional(ctx, () => contacts(ctx)) : await contacts(ctx);
  if (!roster) return null;
  const candidate = inviteTargets(ctx, state, roster).find(friend => friend.available
    && (auto ? included(ctx, 'inviteList', friend.id) && seconds(ctx) - friend.prior > 86400 : friend.ref === manual.ref));
  if (!candidate) {
    if (auto) {
      record.inviteAfter = Math.min(deadline(state), seconds(ctx) + 180);
      ctx.save();
    }
    return auto ? null : closed;
  }
  const current = await fresh();
  if (!open(ctx, current) || current.tripProof.key !== state.tripProof.key || !allowed(ctx, candidate.id))
    return closed;
  const at = seconds(ctx);
  const who = fingerprint(candidate.id);
  const sent = { who, at, trip: state.tripProof.key, pending: true, checkAt: at + 60 };
  record.sentInvite = sent;
  record.seq++;
  const { reply, rejected, unsent } = await ctx.write('SendInvite', { gids: [Number(candidate.id)] });
  if (rejected || unsent) {
    delete record.sentInvite;
    record.inviteAfter = at + (unsent ? 30 : 300);
    const message = unsent ? '请求额度不足，本次未邀请' : `暂时无法邀请好友（${rejected}）`;
    mark(ctx, message);
    return { attempted: true, failed: true, message };
  }
  record.inviteHistory = [...(record.inviteHistory || []).filter(row => row.at > at - 86400), { at, who }].slice(-100);
  if ((!reply?.trip || keyOf(reply.trip) === current.tripProof.serial)
    && (!reply?.token || (validToken(reply.token) && fingerprint(reply.token) === current.tripProof.token)))
    rememberReply(ctx, sent, reply);
  if (keyOf(reply?.trip) === current.tripProof.serial && validToken(reply?.token)
    && current.tripProof.token && fingerprint(reply.token) === current.tripProof.token) {
    sent.pending = false;
    mark(ctx, '同游邀请已发出，等待好友回应', true);
  } else {
    await reconcile(ctx, current, true);
  }
  return { attempted: true, pending: sent.pending, message: sent.pending ? '正在核对邀请记录，本次行程不会重发' : record.recent.message };
}

module.exports = { panel, status, selectPartner, attach, reconcile, send };
