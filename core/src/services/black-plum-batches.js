'use strict';

const { getMutantEffectById } = require('../config/gameConfig');

// Only sale effects change the order. Quantity bonuses already increased
// the harvested stack. Keep unfamiliar or collectible variants out of automatic spending.
function describe(item, source) {
  const types = source.mutant_types ?? source.mutantTypes ?? [];
  const traits = Array.isArray(types) ? types.map(String).sort() : ['?'];
  const blocked = { ...item, traits, priceFactor: null };
  if (new Set(traits).size !== traits.length) return blocked;
  let priceFactor = 1;
  for (const id of traits) {
    if (!/^[1-9]\d{0,8}$/.test(id)) return blocked;
    const effect = getMutantEffectById(Number(id));
    if (!effect) return blocked;
    const rule = effect.actions ?? [effect.effect_type, effect.param].join(':');
    if (!/^[23]:[1-9]\d*$/.test(rule)) return blocked;
    if (rule.startsWith('3:')) priceFactor *= Number(rule.slice(2));
    if (!Number.isSafeInteger(priceFactor)) return blocked;
  }
  return { ...item, traits, priceFactor };
}

function order(items, raw) {
  return items.map((item, i) => describe(item, raw[i])).sort((a, b) =>
    (b.priceFactor || 0) - (a.priceFactor || 0) || a.uid.localeCompare(b.uid));
}

function autoAllowance({ policy, fruitUsage: { used, pending }, balance, ingredients }) {
  const { fruitLimit, fruitReserve } = policy;
  if ([fruitLimit, fruitReserve, used, pending, balance].includes(null)
      || used >= fruitLimit || pending >= fruitLimit - used) return 0;
  const eligible = ingredients.reduce((n, lot) => lot.priceFactor ? n + BigInt(lot.count) : n, 0n);
  const stock = BigInt(balance) - BigInt(fruitReserve);
  const usable = stock < eligible ? stock : eligible;
  const quota = fruitLimit - used - pending;
  return usable <= 0n ? 0 : usable < BigInt(quota) ? Number(usable) : quota;
}

function autoIngredients(state, allowance) {
  const items = [];
  for (const { uid, count, priceFactor } of state.ingredients) {
    if (!allowance) break;
    if (!priceFactor) continue;
    const take = Math.min(Number(count), allowance);
    items.push({ uid, count: String(take) });
    allowance -= take;
  }
  return items;
}

module.exports = { order, autoAllowance, autoIngredients };
