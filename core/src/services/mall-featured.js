'use strict';

const { QINGMEI_SEED_ITEM_ID, QINGMEI_ACTIVITY_BEGIN_SEC, QINGMEI_SEED_END_SEC } = require('./black-plum-season');

// Slot 5 offers missing from the static index. These rules only classify
// live inventory. The original channel must supply the same terms at checkout.
const plum = (id, currencyId, name, type, times) => ({
  id, name: '黑布林' + name + '礼包', activity: 'blackPlum', priceKnown: true,
  items: [{ id: QINGMEI_SEED_ITEM_ID, count: '12' }], restriction: { type, times },
  price: { currencyId, amount: '60' }, startTimeSec: QINGMEI_ACTIVITY_BEGIN_SEC, endTimeSec: QINGMEI_SEED_END_SEC - 1,
});
const offers = [
  plum(10007, 1002, '点券', 1, 1),
  plum(10008, 1004, '钻石', 4, 6),
  { id: 10006, name: '发疯大葱', priceKnown: true, items: [{ id: 6012, count: '1' }],
    restriction: { type: 2, times: 50 }, price: { currencyId: 1004, amount: '6' }, endTimeSec: 0 },
].map(row => ({ zone: 'featured', slotType: '限时商店', goodsType: '普通商品', ...row }));

function extendCatalog(base) {
  const ids = new Set(base.goods.map(x => x.id));
  return { ...base, goods: [...base.goods, ...offers.filter(x => !ids.has(x.id))] };
}

function checkOffer(entry, ends) {
  const offer = offers.find(x => x.id === entry.goodsId);
  if (!offer || entry.invalidReason) return;
  const { price, items, limit } = entry;
  const valid = !entry.isFree && entry.channel === 'direct' && entry.productType === 1
    && (!offer.endTimeSec || ends.includes(offer.endTimeSec)) && entry.endTime === offer.endTimeSec
    && price.currencyIdDec === String(offer.price.currencyId) && price.amountDec === offer.price.amount
    && items.length === 1 && items[0].idDec === String(offer.items[0].id) && items[0].countDec === offer.items[0].count
    && limit.present && limit.limitType === offer.restriction.type && limit.limitCountDec === String(offer.restriction.times)
    && BigInt(limit.boughtNumDec) <= BigInt(limit.limitCountDec);
  if (!valid) entry.invalidReason = '特惠商品的价格、奖励、限购或期限与当前规则不符';
  else if (offer.activity) entry.activity = offer.activity;
}

module.exports = { extendCatalog, checkOffer };
