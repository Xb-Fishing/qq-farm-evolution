'use strict';

const feedAudit = require('./ranch-feed-reconciliation');
const { ownerOf } = require('./ranch-steal-reconciliation');
const RECEIPT_RECHECK_MS = 30_000;
const QUICK_REVIEWS = 3;
const CLEAN_CHECK_LIMIT = QUICK_REVIEWS + 1;
const CLEAN_DEFER_MS = 5 * 60_000;
const SLOW_REVIEW_MS = 10 * 60_000;

function reviewInterval(checks, slow = SLOW_REVIEW_MS, fast = RECEIPT_RECHECK_MS) {
  return (checks || 0) < QUICK_REVIEWS ? fast : slow;
}

// Both the scheduler and executor consult the same observation deadline. This
// never grants permission to write or to retry the underlying transaction.
function reviewDelay(quote, op, at, canVisit = true) {
  const wait = (previous, interval) => Math.max(0, (previous ?? quote.at) + interval - at);
  if (quote.action === 'cleanFriend') {
    if (quote.cleanDeferredAt && !canVisit) return wait(quote.cleanDeferredAt, CLEAN_DEFER_MS);
    return wait(quote.cleanCheckedAt, reviewInterval(quote.cleanChecks, CLEAN_DEFER_MS));
  }
  if (quote.action === 'stealFriend') return Infinity;
  if (quote.plan?.upgradeTarget) return wait(quote.upgradeCheckedAt, RECEIPT_RECHECK_MS);
  if (quote.plan?.taskSale && op.taskSaleReceipt) return wait(quote.taskSaleCheckedAt, RECEIPT_RECHECK_MS);
  // Migrated receipts lack a pre-write bag reading. Start the first read now,
  // then wait for a second independent observation. Never infer a past debit.
  if (feedAudit.legacyFeed(quote, ownerOf(quote))) {
    if (quote.feedCheckedAt == null) return 0;
    return wait(quote.feedCheckedAt, reviewInterval(quote.feedChecks, SLOW_REVIEW_MS, feedAudit.RECHECK_INTERVAL_MS));
  }
  if (quote.feedBefore) {
    const age = at - quote.feedBefore.at;
    const expired = age < 0 || age > feedAudit.OBSERVATION_WINDOW_MS;
    const interval = expired ? SLOW_REVIEW_MS
      : reviewInterval(quote.feedChecks, SLOW_REVIEW_MS, feedAudit.RECHECK_INTERVAL_MS);
    return wait(quote.feedCheckedAt ?? quote.feedBefore.at, interval);
  }
  return wait(quote.autoCheckedAt, RECEIPT_RECHECK_MS);
}

module.exports = { reviewDelay, reviewInterval, RECEIPT_RECHECK_MS, CLEAN_CHECK_LIMIT, CLEAN_DEFER_MS, QUICK_REVIEWS };
