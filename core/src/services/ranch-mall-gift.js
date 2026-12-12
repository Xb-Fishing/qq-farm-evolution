'use strict';

const model = require('./ranch-model');
const policyTools = require('./ranch-policy');
const stealAudit = require('./ranch-steal-reconciliation');
const { RECEIPT_RECHECK_MS, reviewInterval, QUICK_REVIEWS } = require('./ranch-receipt-policy');

const MALL_GIFT_SLOT = policyTools.SLOTS.findIndex(slot => slot.key === 'mallGift');
const MALL_GIFT_RETRY_MS = 15 * 60_000;

// Server time owns the offer day, while the quote clock owns receipt
// polling. Neither a late reply nor a retry delay can consume the next day.
function createMallGiftReview({ network, now, quoteNow, inFlight, manualReviewOwns, unresolved }) {
  let mallGiftNextCheckAt = 0;

  function reset() { mallGiftNextCheckAt = 0; }
  function startCheck(at) {
    mallGiftNextCheckAt = Math.min(at + MALL_GIFT_RETRY_MS, model.nextRanchDay(at));
  }
  function observeClaimed(at) { mallGiftNextCheckAt = model.nextRanchDay(at); }
  function notSent() {
    const at = now();
    mallGiftNextCheckAt = Math.min(at + RECEIPT_RECHECK_MS, model.nextRanchDay(at));
  }
  function markReviewed(quote) {
    quote.mallGiftChecks = Math.min(QUICK_REVIEWS, (quote.mallGiftChecks || 0) + 1);
    quote.mallGiftCheckedAt = quoteNow();
    quote.mallGiftCheckedDay = model.ranchDay(now());
  }

  function mallGiftDueAt(data, at) {
    const slot = policyTools.SLOTS[MALL_GIFT_SLOT];
    if (!network.isConnected() || !policyTools.slotEnabled(data.automation.policy, slot) || manualReviewOwns(data, slot)) return Infinity;
    if (mallGiftAttempt(data, model.ranchDay(at))) return model.nextRanchDay(at);
    return Math.max(at, mallGiftNextCheckAt);
  }
  function mallGiftReviewDelay(quote) {
    const at = now();
    const day = model.ranchDay(at);
    if (quote.plan.mallGiftDay < day && quote.mallGiftCheckedDay !== day) return 0;
    const remaining = (quote.mallGiftCheckedAt ?? quote.at)
      + reviewInterval(quote.mallGiftChecks) - quoteNow();
    return Math.max(0, Math.min(remaining, model.nextRanchDay(at) - at));
  }
  // The receipt can outlive both lastOperation and the bounded quote history.
  // Retain just the original offer, owner and a read-only polling deadline.
  function trackGift(data) {
    const attempt = data.mallGiftAttempt;
    if (!attempt || attempt.outcome !== 'unknown' || attempt.review) return false;
    const quote = data.quotes.find(row => row.id === attempt.id);
    const op = quote?.result || data.lastOperation;
    if (!quote?.plan?.mallGiftDay || !quote.plan.payload?.goods_id || !quote.plan.expectedRewards?.length
      || (quote.autoRevision === undefined && !quote.mallGiftCheckedAt)
      || attempt.owner !== stealAudit.ownerOf(quote)
      || op?.id !== attempt.id || !stealAudit.unsettled(op.outcome)) return false;
    attempt.review = { id: quote.id, at: quote.at, mallGiftChecks: quote.mallGiftChecks || 0,
      mallGiftCheckedAt: quote.mallGiftCheckedAt, mallGiftCheckedDay: quote.mallGiftCheckedDay,
      plan: { mallGiftDay: quote.plan.mallGiftDay, payload: { goods_id: quote.plan.payload.goods_id },
        expectedRewards: quote.plan.expectedRewards }, operation: op };
    return true;
  }
  function pendingGift(data) {
    const attempt = data.mallGiftAttempt;
    if (attempt?.outcome !== 'unknown' || !attempt.review || inFlight.has(attempt.id) || !network.isConnected()
      || attempt.owner !== String(network.getUserState().gid)) return null;
    return attempt.review;
  }
  function mallGiftAttempt(data, day) {
    const attempt = data.mallGiftAttempt;
    return attempt?.owner === String(network.getUserState().gid) && attempt.day === day ? attempt : null;
  }
  function applyMallGiftAttempt(raw, data) {
    raw.mallGiftOutcome = mallGiftAttempt(data, raw.mallGiftDay)?.outcome;
  }
  function reconcileMallGift(data, raw, observedId) {
    if (!raw.mallGiftDay || raw.mallGiftDay !== model.ranchDay(now())) return null;
    const tracked = pendingGift(data);
    if (tracked && tracked.id === observedId) {
      const offer = model.mallGiftOffer(raw.mallGift, raw.mallGiftDay);
      const changedDay = tracked.plan.mallGiftDay < raw.mallGiftDay;
      if (!changedDay && !(tracked.plan.mallGiftDay === raw.mallGiftDay && offer.status === 'claimed'
        && offer.goodsId === tracked.plan.payload.goods_id && model.mallGiftReward([offer.reward], tracked.plan.expectedRewards?.[0])))
        return null;
      const result = { ...tracked.operation, automatic: true, outcome: changedDay ? 'replanned' : 'acknowledged',
        message: changedDay ? '昨日礼包已结束，今日按新目录领取' : '已从商城限购确认今日已领，未收到回执的物品不计入收益' };
      const stored = data.quotes.find(row => row.id === tracked.id);
      if (stored) { stored.status = result.outcome; stored.result = result; }
      if (data.lastOperation?.id === tracked.id) data.lastOperation = result;
      tracked.operation = result;
      data.mallGiftAttempt.outcome = changedDay ? 'ended' : 'confirmed';
      return result;
    }
    const entry = data.lastOperation;
    const quote = data.quotes.find(row => row.id === observedId);
    if (quote?.plan?.mallGiftDay && quote.plan.mallGiftDay < raw.mallGiftDay
      && stealAudit.ownerOf(quote) === String(network.getUserState().gid) && entry?.id === observedId
      && !inFlight.has(observedId) && unresolved(data)) {
      const result = { ...entry, automatic: true, outcome: 'replanned', message: '已读取新一天的礼包，昨日原单结束，按实际回执保留收益' };
      quote.status = result.outcome;
      data.lastOperation = quote.result = result;
      return result;
    }
    const attempt = mallGiftAttempt(data, raw.mallGiftDay);
    if (!attempt || attempt.id !== observedId || entry?.id !== observedId || inFlight.has(observedId) || !unresolved(data)) return null;
    const offer = model.mallGiftOffer(raw.mallGift, raw.mallGiftDay);
    if (offer.status !== 'claimed' || offer.goodsId !== quote?.plan?.payload?.goods_id
      || !model.mallGiftReward([offer.reward], quote.plan.expectedRewards?.[0])) return null;
    const result = { ...entry, outcome: 'acknowledged', message: '商城限购显示今日礼包已领取，到账回执待核实' };
    if (quote) { quote.status = result.outcome; quote.result = result; }
    attempt.outcome = 'confirmed';
    data.lastOperation = result;
    return result;
  }

  return {
    reset, startCheck, observeClaimed, notSent, markReviewed,
    dueAt: mallGiftDueAt, reviewDelay: mallGiftReviewDelay, pending: pendingGift, track: trackGift,
    attempt: mallGiftAttempt, apply: applyMallGiftAttempt, reconcile: reconcileMallGift,
  };
}

module.exports = { createMallGiftReview, MALL_GIFT_SLOT };
