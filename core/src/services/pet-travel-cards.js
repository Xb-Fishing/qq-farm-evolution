'use strict';

const { randomUUID } = require('node:crypto');
const { fingerprint } = require('./feature-journal');
const { seconds, allowed, cardsEnabled, ref, optional } = require('./pet-travel-access');
const { cardById } = require('./pet-travel-guide');
const { snapshot } = require('./pet-travel-card-state');
const ledger = require('./pet-travel-card-receipts');

const isCard = action => Object.hasOwn(ledger.actions, action);
const outgoing = key => ['askCard', 'giftCard'].includes(key);
const incoming = key => ['claimCard', 'agreeCard', 'declineCard'].includes(key);

function mailOptions(ctx, m, item, remaining) {
  const take = ledger.available(ctx, 'mail', m.id, m.hash);
  return { ref: m.ref, id: m.id, name: m.name, kind: m.kind, created: m.created,
    claim: m.kind === 1 && take, decline: m.kind === 2 && take,
    agree: m.kind === 2 && item.exchange && item.count > 1 && remaining?.gifts > 0 && ledger.available(ctx, 'gifts', m.id, m.hash) };
}

function describe(ctx, data) {
  const { rows, album, funds, card, remaining, quiet } = data;
  const can = (scope, id, mail) => ledger.available(ctx, scope, id, mail);
  const fresh = rows.filter(c => c.fresh && c.owned && can('seen', c.id)).map(c => c.id);
  const mark = fresh.length ? ref(ctx, 'seen', fresh) : '';
  const inventory = rows.map(c => ({
    ...c, unlock: album.known && !c.owned && funds !== null && funds >= c.cost && can('unlock', c.id)
      ? ref(ctx, 'unlock', c.id, c.cost, funds) : '',
  }));
  const mail = quiet ? [] : data.mail.map(m => mailOptions(ctx, m, rows.find(c => c.id === m.id), remaining));
  const peers = quiet ? [] : (data.peers || []).map(m => ({
    ref: m.ref, name: m.name, count: m.count,
    ask: !card.owned && m.count > 1 && remaining?.requests > 0 && can('requests', card.id),
    give: card.count > 1 && m.count === 0 && remaining?.gifts > 0 && can('gifts', card.id),
  })).sort((a, b) => Number(b.ask || b.give) - Number(a.ask || a.give));
  return { inventory, mail, peers, mark, fresh, funds, quiet, remaining, selected: card?.id || 0, inboxKnown: data.inboxKnown,
    countsKnown: Boolean(data.peers), spent: ctx.record.cards.spent, total: album.cards.length };
}

async function panel(ctx, query) {
  const data = await snapshot(ctx, { readSocial: true, readBalance: true,
    selected: rows => rows.find(row => row.id === query?.card) });
  return describe(ctx, data);
}

function order(input, data, ui) {
  const key = input.action;
  if (!input.ref || typeof input.ref !== 'string') return null;
  if (key === 'markCards' && ui.mark === input.ref) {
    const ids = ui.fresh;
    return { key, payload: { ids }, meta: { ids } };
  }
  if (key === 'unlockCard') {
    const target = ui.inventory.find(c => c.id === input.card && c.unlock === input.ref);
    if (!target || input.cost !== target.cost) return null;
    return { key, payload: { id: target.id }, meta: { id: target.id, cost: target.cost, balance: ui.funds } };
  }
  if (outgoing(key)) {
    const ask = key === 'askCard';
    const peer = ui.peers.find(p => p.ref === input.ref && (ask ? p.ask : p.give));
    if (!peer || input.card !== ui.selected) return null;
    const { gid } = data.peers.find(p => p.ref === peer.ref);
    const { id, count: before } = data.card;
    return { key, gid, payload: { request: randomUUID(), gid, id },
      meta: { id, before, peer: fingerprint(gid), quota: ask ? ui.remaining.requests : ui.remaining.gifts } };
  }
  if (incoming(key)) {
    const field = { claimCard: 'claim', agreeCard: 'agree', declineCard: 'decline' }[key];
    const row = ui.mail.find(m => m.ref === input.ref && m[field]);
    if (!row) return null;
    const { id, gid, hash, mid } = data.mail.find(m => m.ref === row.ref);
    const before = data.rows.find(c => c.id === id).count;
    return { key, gid, payload: { message: mid }, meta: { id, before, mail: hash, peer: fingerprint(gid),
      ...(key === 'agreeCard' && { quota: ui.remaining.gifts }) } };
  }
  return null;
}

async function manual(ctx, input) {
  const { action } = input;
  if ((outgoing(action) || action === 'unlockCard') && !cardById.has(input.card)) throw new Error('请选择当前图册的明信片');
  const data = await snapshot(ctx, { readSocial: outgoing(action) || incoming(action), readBalance: action === 'unlockCard',
    selected: rows => outgoing(action) && rows.find(c => c.id === input.card) });
  const plan = order(input, data, describe(ctx, data));
  if (!plan) throw new Error('明信片、好友、消息或剩余额度已变化，请重新查看');
  return ledger.submit(ctx, plan, false);
}

// Check a single card per visit, rotating through gaps and duplicates instead
// of loading the complete friend list once per card in the book.
function selectCard(ctx, rows, quota, messages) {
  const { policy: p, cards: c } = ctx.record;
  if (!quota) return null;
  const byId = new Map(rows.map(row => [row.id, row]));
  const mail = messages.map(m => mailOptions(ctx, m, byId.get(m.id), quota));
  if (nextMail(ctx, mail, id => byId.get(id))) return null;
  const missing = rows.filter(row => row.exchange && !row.owned && ledger.available(ctx, 'requests', row.id))
    .sort((a, b) => b.cost - a.cost);
  const extra = rows.filter(row => row.exchange && row.count > 1 && ledger.available(ctx, 'gifts', row.id))
    .sort((a, b) => b.count - a.count);
  const ask = p.autoAsk && quota.requests && missing.length;
  const give = p.autoGive && quota.gifts && extra.length;
  if (!ask && !give) return null;
  const seeking = ask && !(give && c.preferGive);
  const choices = seeking ? missing : extra;
  const index = seeking ? 'askIndex' : 'giveIndex';
  const cursor = c[index] || 0;
  c[index] = (cursor + 1) % choices.length;
  c.preferGive = Boolean(seeking);
  return choices[cursor % choices.length];
}

const from = (action, row, fields) => ({ action, ref: row.ref, ...fields });
function nextMail(ctx, mail, forCard) {
  const { policy: p, blocked } = ctx.record;
  const ready = action => !(blocked[action]?.until > seconds(ctx));
  const gift = mail.find(m => m.claim);
  if (p.autoReceive && gift && ready('claimCard')) return from('claimCard', gift);
  const request = mail.find(m => m.agree);
  if (p.autoGive && request && ready('agreeCard')) return from('agreeCard', request);
  const declined = mail.find(m => m.decline && (forCard(m.id).count < 2 || !forCard(m.id).exchange));
  if (p.autoDecline && declined && ready('declineCard')) return from('declineCard', declined);
  return null;
}

function decide(ctx, ui) {
  const { policy: p, blocked } = ctx.record;
  const ready = action => !(blocked[action]?.until > seconds(ctx));
  const inbox = nextMail(ctx, ui.mail, id => ui.inventory.find(c => c.id === id));
  if (inbox) return inbox;
  const peer = ui.peers.find(f => (p.autoAsk && ready('askCard') && f.ask) || (p.autoGive && ready('giftCard') && f.give));
  if (peer) return from(peer.ask ? 'askCard' : 'giftCard', peer, { card: ui.selected });
  const checkedGifts = !p.autoReceive || (ui.inboxKnown && !ui.quiet);
  if (checkedGifts && p.dailyFragments > ui.spent && ready('unlockCard')) {
    const target = ui.inventory.filter(c => c.unlock && c.cost <= p.dailyFragments - ui.spent
      && !ui.mail.some(m => m.kind === 1 && m.id === c.id) && ledger.available(ctx, 'requests', c.id))
      .sort((a, b) => a.cost - b.cost || a.cities.length - b.cities.length)[0];
    if (target) return { action: 'unlockCard', ref: target.unlock, card: target.id, cost: target.cost };
  }
  if (p.autoMark && ui.mark && ready('markCards')) return { action: 'markCards', ref: ui.mark };
  return null;
}

async function tick(ctx) {
  const { policy: p, cards: c } = ctx.record;
  const now = seconds(ctx);
  if (!cardsEnabled(p) || c.nextAt > now) return null;
  c.nextAt = now + 300;
  const social = p.autoGive || p.autoAsk || p.autoDecline || p.autoReceive;
  const readSocial = Boolean(social && allowed(ctx));
  const readBalance = p.dailyFragments > c.spent;
  if (!p.autoMark && !readBalance && !readSocial) {
    ctx.save();
    return null;
  }
  const data = await optional(ctx, () => snapshot(ctx, { readSocial, readBalance,
    selected: (rows, quota, messages) => selectCard(ctx, rows, quota, messages) }));
  ctx.save();
  if (!data) return null;
  const ui = describe(ctx, data);
  const input = decide(ctx, ui);
  const plan = input && order(input, data, ui);
  return plan ? ledger.submit(ctx, plan, true) : null;
}

module.exports = { panel, manual, tick, isCard };
