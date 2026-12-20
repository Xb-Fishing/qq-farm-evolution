'use strict';

// Match the item table and the independent fruit mapping. Older local labels
// can differ from the plant name. Never infer a trade from an ID range alone.
const reviewed = new Map([
  [1040108, ['铃兰', 3]], [1040264, ['帝王血', 3, '红色郁金香']],
  [1046032, ['月见草', 3, '金盏花']], [1041251, ['紫茉莉', 3, '紫玫瑰']],
  [1041050, ['萱草', 6, '卷丹百合']], [1041404, ['月光花', 6, '白牵牛花']],
  [1041037, ['银星海棠', 6]], [1041353, ['紫薇', 6, '粉樱花']],
  [1041380, ['梧桐', 6, '米兰花']], [1040129, ['勿忘我', 6]],
  [1040375, ['木槿', 6]], [1049003, ['星语铃花', 30]],
  [1046038, ['款冬花', 6]], [1046084, ['山茶花', 6]],
]);
const pumpkins = new Map([
  [1040416, ['哈哈南瓜', 60, 10, 20000]],
  [1049001, ['哈哈小南瓜', 6, 2, 4000]],
]);
const settledAt = Date.parse('2026-05-28T00:00:00+08:00');
const unavailable = Object.freeze({ sellable: false, priceId: 0, price: '' });

function quote(id, item, config, clock) {
  const pumpkin = pumpkins.get(id);
  const row = pumpkin || reviewed.get(id);
  if (!row) return;
  const plant = config.getPlantByFruitId(id);
  const name = '黄金·' + row[0];
  if (item?.id !== id || item.type !== 17 || item.asset_name !== 'gold/Crop_' + (id - 1040000)
    || Number(plant?.fruit?.id) !== id || plant.name !== name
    || (item.name !== name && (pumpkin || !row[2] || item.name !== '黄金·' + row[2]))) return unavailable;
  const base = { sellable: true, priceId: 1005, price: String(row[1]), goldenName: name };
  if (pumpkin) {
    if (item.catalogOnly || item.auto_sell === false || item.sell_cond !== '活动结束后:2026030202'
      || item.sells !== '1005:' + row[1] + ';1017:' + row[2]
      || item.cond_sells !== '1005:' + row[1] + ';1001:' + row[3]) return unavailable;
    const at = clock()?.serverTimeMs;
    if (!Number.isSafeInteger(at) || at < settledAt) return unavailable;
    return { ...base, extraGold: String(row[3]) };
  }
  // The winter catalog originally allowed display only. Confirm their exact
  // standalone sale prices here. Use, gifts and unrelated items stay blocked.
  const winter = id === 1046038 || id === 1046084;
  if (item.sell_cond || item.cond_sells || ((item.auto_sell === false || item.catalogOnly) && !winter)
    || ((winter || item.sells) && item.sells !== '1005:' + row[1])) return unavailable;
  return base;
}

function prices(price, extraGold, mutants) {
  const traits = (mutants ?? []).map(String);
  // Fruit transformations are already reflected in the resulting item ID.
  const modifiers = traits.filter(x => !['5', '6', '7', '8', '9', '10', '11', '16', '17'].includes(x));
  const factor = new Set(traits).size === traits.length
    && require('./fruit-batches').describeFruitBatch({}, { mutantTypes: modifiers }).priceFactor;
  const adjusted = n => factor ? String(BigInt(n) * BigInt(factor)) : null;
  return { unitPrice: adjusted(price), ...(extraGold && { goldPrice: adjusted(extraGold) }) };
}

// At login use the existing inventory read. Scope changes only set the
// existing deferred sale flag, so the next eligible patrol rechecks the bag.
function reviewStock(next, previous, items) {
  const allowed = v => !!v?.sell && ['both', 'golden'].includes(v.sell_fruit_scope);
  if (!allowed(next) || (allowed(previous) && previous.sell_fruit_scope === next.sell_fruit_scope)) return false;
  return !Array.isArray(items) || items.some(row => /^104\d{4}$/.test(String(row?.id))
    && row.locked !== true && row.is_locked !== true && /^[1-9]\d*$/.test(String(row.count)));
}

module.exports = { quote, prices, reviewStock };
