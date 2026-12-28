'use strict';

// This season only. A recommendation, an inventory setting or a brew
// authorization can never turn a free planting pass into a paid order.
const { randomUUID } = require('node:crypto');
const { QINGMEI_ACTIVITY_BEGIN_SEC: begin, QINGMEI_SEED_END_SEC: end, QINGMEI_SEED_ITEM_ID: seed } = require('../../src/services/black-plum-season');
const price = 60;
const seeds = 12;
const packs = [
  { currencyId: 1002, goodsId: 10007, max: 420, name: '点券' },
  { currencyId: 1004, goodsId: 10008, max: 360, name: '钻石' },
];
const packOf = id => packs.find(p => p.currencyId === id);
const dayOf = now => Math.floor((now + 28800) / 86400);
const inSeason = n => Number.isSafeInteger(n) && n >= dayOf(begin) && n < dayOf(end);
const amount = (value, p) => p && Number.isSafeInteger(value) && value >= 0 && value <= p.max && value % price === 0;
const open = now => Number.isSafeInteger(now) && now >= begin && now < end - 30 && dayOf(now) === dayOf(now + 30);
const empty = () => ({ version: 1, currencyId: 0, limit: 0, lastDay: 0, spent: { 1002: 0, 1004: 0 } });

function valid(s) {
  if (!s || s.version !== 1 || (s.lastDay !== 0 && !inSeason(s.lastDay))
      || !packs.every(p => amount(s.spent?.[p.currencyId], p))
      || (s.currencyId === 0 ? s.limit !== 0 : !amount(s.limit, packOf(s.currencyId)) || !s.limit)) return false;
  const count = (s.spent[1002] + s.spent[1004]) / price;
  if (count ? !s.lastDay || count > s.lastDay - dayOf(begin) + 1 : s.lastDay !== 0) return false;
  const hold = s.pending;
  return !Object.hasOwn(s, 'pending') || !!(hold && inSeason(hold.day) && hold.day > s.lastDay
    && packOf(hold.currencyId) && amount(s.spent[hold.currencyId] + price, packOf(hold.currencyId))
    && typeof hold.id === 'string' && /^[\w-]{16,76}$/.test(hold.id)
    && typeof hold.digest === 'string' && /^[a-f0-9]{64}$/.test(hold.digest));
}

function configure(journal, input, policy, now) {
  const old = journal.seedSupply === undefined ? empty() : journal.seedSupply;
  const requested = Object.hasOwn(input, 'seedSupply');
  const allowed = policy.claim && policy.plant;
  if (!requested && (allowed || !old?.currencyId || !valid(old))) return;
  if (!valid(old)) throw new Error('补种记录异常，已停止购买');
  const setting = requested ? input.seedSupply : { currencyId: 0 };
  if (requested && (input.clearLimits || Object.keys(input.policy).some(key => key !== 'revision')))
    throw new Error('请单独设置缺种补给');
  if (setting?.currencyId === 0) {
    journal.seedSupply = { ...old, currencyId: 0, limit: 0 };
    return;
  }
  const p = packOf(setting?.currencyId);
  if (!allowed || !open(now) || old.pending || !p || input.authorizeSeedPurchase !== true
      || p.goodsId !== setting.goodsId || setting.price !== price || setting.seeds !== seeds
      || !amount(setting.limit, p) || setting.limit <= old.spent[p.currencyId])
    throw new Error('请确认本期礼包、币种与累计上限，并先开启每日领种和空地播种');
  journal.seedSupply = { ...old, currencyId: p.currencyId, limit: setting.limit };
}

function view(journal, now) {
  const s = journal.seedSupply === undefined ? empty() : journal.seedSupply;
  if (!valid(s)) return { blocked: true, currencyId: 0 };
  return { currencyId: s.currencyId, limit: s.limit, purchasedToday: s.lastDay === dayOf(now),
    pending: !!s.pending, open: open(now), price, seeds,
    packs: packs.map(p => ({ ...p, spent: s.spent[p.currencyId] })) };
}

function eligible(s, now) {
  return valid(s) && s.currencyId !== 0 && !s.pending && open(now) && s.lastDay < dayOf(now)
    && s.spent[s.currencyId] + price <= s.limit;
}

function record(s) {
  const { currencyId, day } = s.pending;
  s.spent[currencyId] += price;
  s.lastDay = day;
  delete s.pending;
}

// A crash between the commerce receipt and the activity save can be
// reconciled from that receipt only, never from a seed count or a new quote.
function reconcile(journal) {
  const s = journal.seedSupply;
  if (!valid(s) || !s.pending) return false;
  const ledger = require('../../src/services/commerce-ledger');
  try {
    const owner = ledger.ownership();
    const receipts = ledger.readJournal(owner.account).receipts;
    if (!receipts.some(r => r.id === s.pending.id && r.digest === s.pending.digest)) return false;
  } catch {
    // Keep the purchase on hold, without blocking the independent free grant.
    return false;
  }
  record(s);
  return true;
}

async function replenish({ journal, now, ready, grantClaimed, emptyField, persist }) {
  const s = journal.seedSupply;
  if (!eligible(s, now()) || !ready()) return false;
  const p = packOf(s.currencyId);
  const ledger = require('../../src/services/commerce-ledger');
  if (ledger.isCommerceBusy()) return false;
  const owner = ledger.ownership();
  const day = dayOf(now());
  const current = () => owner.valid() && day === dayOf(now()) && eligible(s, now()) && ready();
  return ledger.exclusive(async () => {
    const mall = require('../../src/services/mall');
    const bag = require('../../src/services/bag-reader');
    const { targets } = ledger.readJournal(owner.account);
    if (packs.some(row => targets['mall:' + row.goodsId]?.status === 'declared')) return false;
    if (!current() || !await grantClaimed() || !current() || !await emptyField() || !current()) return false;
    const rows = bag.getBagItems(await bag.getBag());
    if (!current() || !Array.isArray(rows) || !rows.length || !rows.every(i => /^[1-9]\d*$/.test(String(i?.id))
      && ledger.decimalOf(i.count) !== '' && (Number(i.id) !== seed || ledger.decimalOf(i.count) === '0'))) return false;
    const wallet = ledger.walletBalance(p.currencyId);
    if (!wallet.known || BigInt(wallet.amount) < BigInt(price)) return false;
    const accounts = rows.filter(i => Number(i.id) === p.currencyId);
    if (accounts.length && (accounts.length !== 1 || ledger.decimalOf(accounts[0].count) !== wallet.amount)) return false;
    const items = await mall.getMallGoodsList(5);
    const candidates = items.filter(row => Number(row.goods_id) === p.goodsId);
    if (!current() || candidates.length !== 1) return false;
    // checkOffer also checks the raw season end, count and purchase period.
    const entry = mall.buildMallGoodsPanelEntry(candidates[0], 0);
    if (!entry || entry.activity !== 'blackPlum' || entry.zone !== 'featured' || entry.goodsId !== p.goodsId
        || entry.invalidReason || !entry.enabled || entry.expired || entry.soldOut || entry.isFree
        || entry.channel !== 'direct' || entry.endTime !== end - 1 || entry.price.currencyId !== p.currencyId
        || entry.price.amountDec !== String(price) || entry.items.length !== 1 || entry.items[0].id !== seed
        || entry.items[0].countDec !== String(seeds) || !(Number(entry.limit.remainingDec) > 0)) return false;
    const quote = entry.quoteFingerprint;
    if (targets['mall:' + p.goodsId]?.basis === ledger.digest(quote)) return false;
    if (ledger.walletBalance(p.currencyId).amount !== wallet.amount) return false;
    ledger.requireAffordable(p.currencyId, String(price), 1);
    if (!current()) return false;
    s.pending = { id: randomUUID(), currencyId: p.currencyId, day,
      digest: ledger.digest({ goodsId: String(p.goodsId), count: '1', quote }) };
    persist();
    try {
      await mall.placeMallOrder(owner, entry, 1, s.pending.id);
    } catch (error) {
      if (['COMMERCE_REJECTED', 'COMMERCE_PAUSED', 'COMMERCE_OWNER', 'COMMERCE_LIMIT',
        'COMMERCE_STALE', 'COMMERCE_INSUFFICIENT', 'COMMERCE_BALANCE_UNKNOWN', 'COMMERCE_PERSIST'].includes(error?.code)) {
        delete s.pending;
        persist();
      }
      throw error;
    }
    record(s);
    persist();
    return true;
  });
}

module.exports = { configure, eligible, reconcile, replenish, view };
