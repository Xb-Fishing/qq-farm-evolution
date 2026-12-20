'use strict';

const crypto = require('node:crypto');
const golden = require('./golden-fruit-sale');
const { isRanchCanBalance } = require('../config/ranch-cans');
const {
  MAX_JOURNAL_TARGETS, AUTO_SALE_LOCK_COOLDOWN_MS, digest, fail, decimalOf, commerceAccountKey,
  ownership, exclusive, readJournal, writeJournal, guardedWrite,
} = require('./commerce-ledger');

// The shop closed on Nov 14. Its final settlement ran through Nov 16,
// 23:59:59 Beijing time. Only a server observation after both phases ends
// the reservation; the workstation clock and an absent activity are not proof.
const materialSaleStart = Date.parse('2026-11-17T00:00:00+08:00');
function materialPrice(id, info) {
  if (info.sell_cond !== '活动区间外:2026110101' || Number(info.id) !== id
    || !require('../gameConfig/MilkTeaActivity.json').fruitItemIds.includes(id)) return '';
  if (typeof info.cond_sells !== 'string') return '';
  const match = /^1001:([1-9][0-9]{0,18})$/.exec(info.cond_sells);
  if (!match || !decimalOf(match[1])) return '';
  const serverTimeMs = require('../utils/utils').getServerClockSnapshot?.()?.serverTimeMs;
  return Number.isSafeInteger(serverTimeMs) && serverTimeMs >= materialSaleStart ? match[1] : '';
}

function getSaleQualification(itemId) {
  const config = require('../config/gameConfig');
  const info = config.getItemById(Number(itemId));
  const reviewed = golden.quote(Number(itemId), info, config, () => require('../utils/utils').getServerClockSnapshot?.());
  if (reviewed) return reviewed;
  if (info?.catalogOnly || isRanchCanBalance(itemId)) return { sellable: false, priceId: 0, price: '' };
  const direct = /^(\d+):(\d+)$/.exec(String(info?.sells || ''));
  const conditional = Boolean(info?.sell_cond && !info?.sells);
  if (conditional) {
    const price = materialPrice(Number(itemId), info);
    return price && config.getPlantByFruitId(Number(itemId))
      ? { sellable: true, priceId: 1001, price } : { sellable: false, priceId: 0, price: '' };
  }
  const sellable = Boolean(direct || config.getPlantByFruitId(Number(itemId)));
  return { sellable, priceId: direct ? Number(direct[1]) : Number(info?.price_id || 0),
    price: decimalOf(direct ? direct[2] : info?.price) };
}
function materialUnitPrice(price, mutants) {
  const { priceFactor } = require('./fruit-batches').describeFruitBatch({}, { mutantTypes: mutants });
  return priceFactor ? (BigInt(price) * BigInt(priceFactor)).toString() : null;
}

function bagItemQuote(id, stacks, reviewStamp) {
  const qualification = getSaleQualification(id);
  const goldBean = qualification.priceId === 1005 && /^104\d{4}$/.test(String(id)) && !!qualification.price;
  const material = qualification.priceId === 1001 && require('../gameConfig/MilkTeaActivity.json').fruitItemIds.includes(Number(id));
  return { id: String(id), ...qualification, ...(reviewStamp && { reviewStamp }), stacks: stacks.filter(row => String(row.id) === String(id)).map(row => ({
    uid: decimalOf(row.uidDec ?? row.uid) || '0', count: decimalOf(row.countDec ?? row.count),
    locked: row.locked === true || row.is_locked === true,
    mutants: (row.mutantTypes || row.mutant_types || []).map(decimalOf).sort(),
    ...(goldBean && golden.prices(qualification.price, qualification.extraGold, row.mutantTypes ?? row.mutant_types)),
    ...(material && { unitPrice: materialUnitPrice(qualification.price, row.mutantTypes ?? row.mutant_types) }),
  })).sort((a, b) => a.uid.localeCompare(b.uid)) };
}
function bagSalePanelState() {
  // Inventory can also be described offline, before it has a player identity.
  if (!require('../utils/network').getUserState?.()?.gid) return { targets: {}, unavailable: true };
  try { return readJournal(commerceAccountKey()); }
  catch (error) {
    if (error.code !== 'COMMERCE_JOURNAL') throw error;
    return { targets: {}, unavailable: true };
  }
}
function saleHolds(id, journal) {
  const prefix = `bag:${id}:`;
  return Object.entries(journal.targets).filter(([key]) => key.startsWith(prefix)).map(([key, entry]) => ({
    uid: key.slice(prefix.length), status: entry.status, at: entry.at,
    token: digest([journal.owner, key, entry.digest, entry.basis, entry.status, entry.at]),
  }));
}
function bagSaleQuote(items, prices) { return { items, prices }; }
function bagTarget({ id, uid }) { return `bag:${id}:${uid}`; }
function confirmsBagSale(result, group) {
  return Array.isArray(result?.sell_items) && result.sell_items.length === group.length
    && group.every(row => result.sell_items.some(sold => {
      const uid = decimalOf(sold?.uid);
      return decimalOf(sold?.id) === row.id && decimalOf(sold?.count) === row.count
        && (sold?.uid == null || uid === '0' || uid === row.uid);
    }));
}
// Some successful replies contain the proceeds but omit the sold rows. Require
// both the quoted currency amounts and an exact drop of each selected stack.
async function verifyBagSale(result, group, before, owner, readBag) {
  if (confirmsBagSale(result, group)) return true;
  if (!owner.valid()) return false;
  if (!Array.isArray(result?.sell_items) || result.sell_items.length || !result.get_items?.length) return false;
  const proceeds = new Map();
  for (const row of group) {
    const { priceId, price, extraGold } = getSaleQualification(row.id);
    if (!priceId || !price || price === '0') return false;
    const prior = before.get(bagTarget(row));
    if (!prior || prior.unitPrice === null) return false;
    if (extraGold) {
      if (!prior.goldPrice) return false;
      proceeds.set('1001', (proceeds.get('1001') || 0n) + BigInt(prior.goldPrice) * BigInt(row.count));
    }
    const unit = prior.unitPrice ?? price;
    proceeds.set(String(priceId), (proceeds.get(String(priceId)) || 0n) + BigInt(unit) * BigInt(row.count));
  }
  for (const credit of result.get_items) {
    const id = decimalOf(credit.id);
    const count = decimalOf(credit.count);
    if (!proceeds.has(id) || !count || count === '0') return false;
    proceeds.set(id, proceeds.get(id) - BigInt(count));
  }
  if ([...proceeds.values()].some(value => value !== 0n)) return false;
  try {
    const bag = await readBag();
    if (!owner.valid() || !Array.isArray(bag?.item_bag?.items)) return false;
    return group.every(row => {
      const matches = bag.item_bag.items.filter(item => decimalOf(item.id) === row.id && decimalOf(item.uid ?? 0) === row.uid);
      const left = matches.length ? decimalOf(matches[0].count) : '0';
      const count = before.get(bagTarget(row))?.count;
      return matches.length <= 1 && !!left && !!count && BigInt(count) - BigInt(left) === BigInt(row.count);
    });
  } catch { return false; }
}
async function withAutomaticBagSale(task, readBag) {
  const owner = ownership();
  return exclusive(() => task({
    valid: owner.valid,
    plan(stacks, lockedTargets, observedTargets, batchSize) {
      if (!owner.valid()) return [];
      const journal = readJournal(owner.account);
      const { targets } = journal;
      let updated = false;
      let lastLockAt = 0;
      for (const [key, claim] of Object.entries(targets)) {
        if (!claim.autoSaleLock) continue;
        lastLockAt = Math.max(lastLockAt, claim.at);
        if (observedTargets && !observedTargets.has(key)) {
          delete targets[key];
          updated = true;
        }
      }
      for (const key of lockedTargets) {
        if (targets[key]?.autoSaleLock !== 'explicit_open') continue;
        targets[key].autoSaleLock = 'single';
        updated = true;
      }
      if (updated) writeJournal(owner.account, journal);
      const available = Math.min(batchSize, MAX_JOURNAL_TARGETS - Object.keys(targets).length);
      const batches = [];
      const nextBatch = new Map();
      let firstOpen = 0;
      let deferredStack;
      for (const stack of stacks) {
        const claim = targets[bagTarget(stack)];
        if (claim) {
          // A mixed rejection identifies no individual lock. Sell at most one
          // of its fresh stacks on a later trigger, after the latest lock reply.
          if (claim.autoSaleLock === 'mixed') {
            if (!deferredStack && Date.now() >= lastLockAt + AUTO_SALE_LOCK_COOLDOWN_MS) deferredStack = stack;
            continue;
          }
          if (!deferredStack && claim.autoSaleLock === 'single' && stack.explicitlyOpen) deferredStack = stack;
          continue;
        }
        if (available === 0) continue;
        // A Sell reply may omit the UID. A single stack per ID keeps its
        // acknowledgement unambiguous.
        // Different fruits may fill earlier gaps. Keep the original order
        // among instances of one fruit even when the bag groups them together.
        const index = Math.max(firstOpen, nextBatch.get(stack.id) || 0);
        if (index === batches.length) batches.push([]);
        batches[index].push(stack);
        nextBatch.set(stack.id, index + 1);
        while (batches[firstOpen]?.length === available) firstOpen++;
      }
      if (deferredStack) batches.push([deferredStack]);
      return batches;
    },
    sell(stacks, send, invalidate) {
      if (!owner.valid()) throw fail('账号连接已变化，已停止后续出售', 'COMMERCE_OWNER');
      const group = stacks.map(({ id, uid, count }) => ({ id, uid, count }));
      const before = new Map(stacks.map(row => [bagTarget(row), { count: row.count,
        ...(row.golden && golden.prices(row.beanPrice, row.extraGold, row.mutantTypes)),
        ...(row.materialPrice && { unitPrice: materialUnitPrice(row.materialPrice, row.mutantTypes) }) }]));
      return guardedWrite(owner, group.map(bagTarget), { items: group }, crypto.randomUUID(),
        send, result => verifyBagSale(result, group, before, owner, readBag), invalidate,
        { automaticSale: true, explicitlyOpen: stacks[0].explicitlyOpen });
    },
  }));
}

module.exports = {
  getSaleQualification, bagItemQuote, bagSalePanelState, saleHolds, bagSaleQuote, bagTarget,
  verifyBagSale, withAutomaticBagSale,
};
