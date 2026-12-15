'use strict';

const { fingerprint, isInt } = require('./feature-journal');
const { quantity } = require('./pet-travel-season');

const defaults = {
  autoInvite: false, autoJoin: false, buyJoinFood: false, autoReceive: false, autoGive: false, autoAsk: false,
  autoDecline: false, autoMark: false, dailyFragments: 0,
};
const flags = Object.keys(defaults).filter(k => k !== 'dailyFragments');
// null keeps the original unrestricted policy. An empty selection allows nobody.
const lists = ['inviteList', 'joinList'];
const contactKey = (ctx, gid) => fingerprint(['party', ctx.owner, gid]);
const explicitlyIncluded = (ctx, field, gid) => ctx.record.policy[field]?.includes(contactKey(ctx, gid)) === true;
const included = (ctx, field, gid) => {
  return ctx.record.policy[field] == null || explicitlyIncluded(ctx, field, gid);
};
const validList = list => list == null || (Array.isArray(list) && list.length <= 1000
  && new Set(list).size === list.length && list.every(key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)));
const valid = p => lists.every(k => validList(p[k])) && flags.every(k => p[k] === undefined || typeof p[k] === 'boolean')
  && (p.dailyFragments === undefined || isInt(p.dailyFragments, 0, 1_000_000));
const cardsEnabled = p => p.autoReceive || p.autoGive || p.autoAsk || p.autoDecline || p.autoMark || p.dailyFragments > 0;
// Legacy join-only settings never granted permission to spend their dormant smart budget.
const canFundJoin = p => p.autoJoin && (p.smart || (!p.autoDepart && p.buyJoinFood)) && p.dailyGold > 0;
const active = p => cardsEnabled(p) || p.autoInvite || p.autoJoin;
const seconds = ctx => Math.floor(ctx.now() / 1000);
const day = ms => new Date(ms + 28800000).toISOString().slice(0, 10);
const ref = (ctx, ...target) => fingerprint([ctx.revision(), ctx.record.seq, ...target]);
const keyOf = id => quantity(id) && String(id) !== '0' ? String(id) : '';
const nameOf = raw => String(raw || '').replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, '').trim().slice(0, 32) || '农场好友';

function authorize(before, policy, request) {
  const targetsChanged = lists.some((k, i) => policy[i ? 'autoJoin' : 'autoInvite'] && policy[k] !== undefined
    && JSON.stringify(before[k] ?? null) !== JSON.stringify(policy[k]));
  if ((targetsChanged || flags.some(k => policy[k] && !before[k])) && request.acceptSocial !== true)
    throw new Error('请先确认本次启用的同游、明信片操作');
  if (policy.dailyFragments > (before.dailyFragments || 0) && request.acceptFragments !== true)
    throw new Error('请确认每天可自动消耗的碎片上限');
}

function permission() {
  const store = require('../models/store');
  const account = process.env.FARM_ACCOUNT_ID;
  const self = keyOf(require('../utils/network').getUserState()?.gid);
  const quiet = require('../utils/pause-until').getDailyQuietRemainMs(store.getFriendQuietHours(account), Date.now()) > 0;
  const blocked = new Set(store.getFriendBlacklist(account).map(String));
  return { quiet, allows: id => Boolean(self && id && id !== self && !blocked.has(id)) };
}

function allowed(ctx, id) {
  const guard = ctx.permission();
  return !guard.quiet && (!id || guard.allows(id));
}

async function contacts(ctx) {
  if (!allowed(ctx)) return { quiet: true, friends: [], pending: false };
  const reply = await ctx.read('ListSentInvites');
  if (!Array.isArray(reply?.friends)) throw new Error('好友名单不完整，请稍后再读');
  const guard = ctx.permission();
  if (guard.quiet) return { quiet: true, friends: [], pending: false };
  const seen = new Map();
  for (const row of reply.friends) {
    const id = keyOf(row?.friend?.gid);
    if (!id || !guard.allows(id)) continue;
    if (seen.has(id)) seen.set(id, null);
    else seen.set(id, { id, name: nameOf(row.friend.name), level: Number(row.friend.level) || 0,
      sent: Number(row.sent ?? 0), busy: Number(row.busy), start: Number(row.start || 0), end: Number(row.end || 0) });
  }
  const friends = Array.from(seen.values()).filter(Boolean);
  const account = process.env.FARM_ACCOUNT_ID;
  if (account && require('../config/config').CONFIG.platform === 'qq'
    && ctx.owner === require('./manual-commerce').commerceAccountKey())
    require('./friend-api').rememberTravelFriendGids(account, friends.map(row => row.id));
  return { friends, canInvite: reply.canInvite === true,
    pending: reply.friends.some(row => Number(row?.sent ?? 0) !== 0) };
}

async function optional(ctx, task, fallback = null) {
  try { return await task(); } catch {
    ctx.assertCurrent();
    return fallback;
  }
}

module.exports = { canFundJoin, lists, contactKey, included, explicitlyIncluded, defaults, valid, cardsEnabled, active, authorize, permission, allowed, contacts, ref,
  seconds, day, keyOf, nameOf, optional };
