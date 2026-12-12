'use strict';

const { toNum } = require('../utils/utils');
const { isGoldItem } = require('./item-amounts');

// The initial bag is optional. A missing/zero bean count does not erase a
// newer wallet balance supplied with login. Diamonds can legitimately be zero.
async function readInitialWallet({ getBag, getBagItems }, state) {
  const { diamond, goldBean } = state;
  const items = getBagItems(await getBag());
  const wallet = {};
  for (const item of items || []) {
    const id = toNum(item?.id);
    const count = toNum(item?.count);
    if (id === 1004 && state.diamond === diamond) wallet.diamond = count;
    else if (id === 1005 && count > 0 && state.goldBean === goldBean) wallet.goldBean = count;
  }
  return wallet;
}

function seedGoldAmounts(items, quote) {
  const amounts = [];
  for (const item of items || []) {
    const id = toNum(item?.id);
    const amount = toNum(item?.count);
    // The legacy seed shop uses currency 1 for the quoted purchase price.
    if (!isGoldItem(id) && !(id === 1 && amount === quote)) continue;
    if (!Number.isSafeInteger(amount) || amount <= 0) continue;
    amounts.push(amount);
  }
  return amounts;
}

// A receipt can fill a missing balance update. A newer observed balance wins,
// even when a concurrent transaction has reduced it all the way to zero.
function reconcileGold(state, previousGold, delta) {
  if (!state || state.gold == null || previousGold == null) return false;
  const current = Number(state.gold);
  if (!Number.isSafeInteger(current) || current < 0 || current !== Number(previousGold)) return false;
  const next = current + delta;
  if (!Number.isSafeInteger(delta) || !delta || !Number.isSafeInteger(next) || next < 0) return false;
  state.gold = next;
  return true;
}

module.exports = { readInitialWallet, reconcileGold, seedGoldAmounts };
