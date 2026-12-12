'use strict';

const { getBag, getBagItems } = require('./bag-reader');
const { fingerprint, isInt } = require('./feature-journal');
const { cardById, cards } = require('./pet-travel-guide');
const { cities } = require('./pet-travel-model');
const { albumOf, routes } = require('./pet-travel-planner');
const { uint } = require('./pet-travel-season');
const { allowed, contacts, keyOf, nameOf, optional, ref, seconds } = require('./pet-travel-access');

const cardCities = new Map(cards.map(c => [c.id, routes.filter(r => r.cards.includes(c.id)).map(r => cities[r.city])]));
const query = { category: 1, book: 0 };

async function collection(ctx) {
  const data = await ctx.read('GetCardBook', query);
  const album = albumOf(data);
  const entries = new Map();
  for (const row of data.cards) {
    const id = uint(row?.id);
    if (!cardById.has(id)) continue;
    const count = uint(row.count ?? 0);
    if (entries.has(id) || count === null) throw new Error('图册数量冲突，本次不操作');
    entries.set(id, { count, fresh: row.fresh === true, acquired: uint(row.acquired) || 0 });
  }
  return { album, rows: cards.map(c => ({ ...c, cities: cardCities.get(c.id), count: 0, fresh: false, acquired: 0,
    ...entries.get(c.id), owned: album.cards.includes(c.id) })) };
}

async function balance(ctx) {
  ctx.assertCurrent();
  const data = await (ctx.bag || getBag)(12000);
  ctx.assertCurrent();
  if (!Array.isArray(data?.item_bag?.items) && !Array.isArray(data?.items)) return null;
  let total = 0;
  for (const row of getBagItems(data)) {
    if (String(row?.id) !== '1010' || row.is_locked || row.locked) continue;
    const expire = uint(String(row.expire_time ?? 0));
    if (expire === null) return null;
    if (expire && (expire > 1e12 ? expire / 1000 : expire) <= seconds(ctx) + 60) continue;
    const n = uint(String(row.count));
    if (n === null || !isInt(total + n)) return null;
    total += n;
  }
  return total;
}

async function quota(ctx) {
  const data = await ctx.read('GetDailyQuota');
  if (!data || typeof data !== 'object') return null;
  const gifts = uint(data.gifts ?? 0);
  const requests = uint(data.requests ?? 0);
  return gifts === null || requests === null ? null : { gifts, requests };
}

async function inbox(ctx) {
  const data = await ctx.read('GetCardInbox');
  if (!Array.isArray(data?.messages)) throw new Error('暂时无法核实收件箱');
  const seen = new Set();
  return data.messages.flatMap(row => {
    const mid = row?.message;
    if (typeof mid !== 'string' || !mid.trim() || mid.length > 192 || seen.has(mid))
      throw new Error('明信片消息标记不完整');
    seen.add(mid);
    const gid = keyOf(row.gid);
    const id = uint(row.id);
    const kind = uint(row.kind);
    if (!gid || !cardById.has(id) || ![1, 2].includes(kind)) return [];
    return [{ mid, hash: fingerprint(mid), id, gid, kind, created: uint(row.created) || 0, name: nameOf(row.name),
      ref: ref(ctx, 'mail', gid, mid, id, kind) }];
  }).sort((a, b) => a.created - b.created);
}

// Read the whole friend set once for a selected card. The validity flag is
// not a count. Missing or inconsistent information cannot authorize a transfer.
async function holders(ctx, roster, card) {
  if (!allowed(ctx) || !roster?.friends.length || !card?.exchange) return [];
  const data = await ctx.read('GetFriendCardCounts', { id: card.id });
  if (!Array.isArray(data?.friends) || uint(data.count ?? 0) !== card.count)
    throw new Error('持有数有变化，请刷新图册');
  const peers = new Map(roster.friends.map(row => [row.id, row.name]));
  const result = new Map();
  for (const row of data.friends) {
    const gid = keyOf(row?.gid);
    if (!peers.has(gid)) continue;
    const count = uint(row.count ?? 0);
    const valid = row.valid === true && row.unlocked === true && count !== null;
    if (result.has(gid)) result.set(gid, null);
    else result.set(gid, { gid, name: peers.get(gid), count: valid ? count : null,
      ref: ref(ctx, 'holder', gid, card.id, card.count, valid, count) });
  }
  return Array.from(result.values()).filter(Boolean);
}

async function snapshot(ctx, { readSocial, readBalance, selected }) {
  const { album, rows } = await collection(ctx);
  const quiet = readSocial && !allowed(ctx);
  const read = readSocial && !quiet;
  const remaining = read ? await optional(ctx, () => quota(ctx)) : null;
  const messages = read && allowed(ctx) ? await optional(ctx, () => inbox(ctx)) : null;
  // Resolve the permitted inbox before ranking actions. Unrelated messages
  // must not mask the next eligible card or cause a second roster read.
  const roster = messages?.length && allowed(ctx) ? await optional(ctx, () => contacts(ctx)) : null;
  const members = new Set(roster?.friends.map(f => f.id));
  const mail = (messages || []).filter(m => members.has(m.gid));
  const card = selected?.(rows, remaining, mail);
  const targets = !messages?.length && card?.exchange && read && allowed(ctx)
    ? await optional(ctx, () => contacts(ctx)) : roster;
  const peers = targets && card ? await optional(ctx, () => holders(ctx, targets, card)) : null;
  const funds = readBalance ? await optional(ctx, () => balance(ctx)) : null;
  return { album, rows, funds, remaining, quiet: quiet || (readSocial && !allowed(ctx)), mail, peers, card,
    inboxKnown: Array.isArray(messages) && (!messages.length || Boolean(roster)) };
}

module.exports = { snapshot, collection, quota, inbox, balance };
