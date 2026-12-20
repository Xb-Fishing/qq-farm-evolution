'use strict';

const { getMutantEffectById } = require('../config/gameConfig');

// Only sale effects change the order. Quantity bonuses already increased
// the harvested stack. Keep unfamiliar or collectible variants out of automatic spending.
function describeFruitBatch(item, source) {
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

module.exports = { describeFruitBatch };
