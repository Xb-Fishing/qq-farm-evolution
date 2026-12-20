'use strict';

const { decimalOf } = require('./item-amounts');

// The daily slot rolls over at midnight in China, independent of the host TZ.
const giftDay = (now = Date.now()) => new Date(Number(now) + 8 * 3600000).toISOString().slice(0, 10);

function dailyGift(entry) {
  return entry.isFree && entry.price.free && entry.catalogMapped && !entry.invalidReason
    && entry.catalogRestricted?.type === 1 && entry.catalogRestricted.times === 1
    && entry.limit.valid && entry.limit.present && entry.limit.limitType === 1 && entry.limit.limitCountDec === '1';
}

function claimState(entry, journal, day = giftDay()) {
  if (!dailyGift(entry)) return null;
  const target = journal.targets[`mall:${entry.goodsId}`];
  if (entry.soldOut || journal.mallGiftClaims?.[entry.goodsId] === day) return 'claimed';
  if (!target || (target.mallGiftDay && target.mallGiftDay < day)) {
    return entry.channel === 'ad' && entry.adOnly ? 'requiresAd' : 'available';
  }
  if (target.status !== 'rejected') return 'review';
  return entry.channel === 'ad' ? 'requiresAd' : 'rejected';
}

// Some servers echo the requested count, others send a success bit. A single
// success bit for a batch needs the exact corresponding delivery. Contradictory
// item totals always take precedence over a count echo.
function matchesReceipt(entry, count, reply, parseItems) {
  if (decimalOf(reply?.goods_id) !== String(entry.goodsId)) return false;
  const units = decimalOf(reply?.count);
  if (units !== '1' && units !== String(count)) return false;
  if (!reply.reward_items?.length) return units === String(count);
  const delivery = parseItems(reply.reward_items);
  if (!delivery.valid) return false;
  const remaining = new Map();
  for (const item of entry.items) {
    const total = BigInt(item.countDec) * BigInt(count);
    remaining.set(item.idDec, (remaining.get(item.idDec) || 0n) + total);
  }
  for (const item of delivery.items) {
    if (!remaining.has(item.id)) return false;
    remaining.set(item.id, remaining.get(item.id) - BigInt(item.count));
  }
  return remaining.size > 0 && [...remaining.values()].every(amount => amount === 0n);
}

function claimBlockedReason(state) {
  return {
    claimed: '今日已领',
    review: '已提交，正在核对今日额度',
    requiresAd: '请在游戏内观看广告并领取',
    rejected: '商城拒绝了本次领取，请在游戏内核对资格',
  }[state] || '';
}

module.exports = { giftDay, dailyGift, claimState, claimBlockedReason, matchesReceipt };
