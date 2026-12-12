'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMallGiftReview } = require('../src/services/ranch-mall-gift');
const { reviewDelay } = require('../src/services/ranch-receipt-policy');
const { ranchDay } = require('../src/services/ranch-model');

test('gift reads respect the earlier of a retry, first read of a new day and manual review', () => {
  const midnight = Date.parse('2028-02-29T00:00:00+08:00');
  let gameAt = midnight - 1000;
  let clock = 5000;
  let reviewing = false;
  const network = { isConnected: () => true, getUserState: () => ({ gid: 100 }) };
  const gifts = createMallGiftReview({
    network, inFlight: new Set(), manualReviewOwns: () => reviewing,
    now: () => gameAt, quoteNow: () => clock,
  });
  const data = { automation: { policy: { mallGift: true } } };
  const quote = { at: clock, plan: { mallGiftDay: ranchDay(gameAt) } };
  gifts.notSent();
  assert.equal(gifts.dueAt(data, gameAt), midnight);
  assert.equal(gifts.reviewDelay(quote), 1000);
  gameAt = midnight;
  assert.equal(gifts.reviewDelay(quote), 0);
  gifts.markReviewed(quote);
  assert.equal(gifts.reviewDelay(quote), 30000);
  clock += 30000;
  assert.equal(gifts.reviewDelay(quote), 0);
  reviewing = true;
  assert.equal(gifts.dueAt(data, gameAt), Infinity);
  reviewing = false;
  gifts.observeClaimed(gameAt);
  assert.equal(gifts.dueAt(data, gameAt), midnight + 86400000);
  gifts.reset();
  assert.equal(gifts.dueAt(data, gameAt), gameAt);
});

test('receipt checks use their own action clocks and do not share a retry baseline', () => {
  const start = 150000;
  const op = { taskSaleReceipt: true };
  for (const [fields, due] of [
    [{ plan: { upgradeTarget: 2 }, upgradeCheckedAt: start + 7000 }, 37000],
    [{ plan: { taskSale: true }, taskSaleCheckedAt: start + 3000 }, 33000],
    [{ action: 'addGrass', feedBefore: { at: start + 4000 } }, 19000],
    [{ action: 'cleanFriend', cleanChecks: 3, cleanCheckedAt: start + 1000 }, 301000],
    [{ action: 'buy', autoCheckedAt: start + 5000 }, 35000],
  ]) {
    const receipt = { at: start, ...fields };
    assert.equal(reviewDelay(receipt, op, start + due - 1), 1);
    assert.equal(reviewDelay(receipt, op, start + due), 0);
  }
  assert.equal(reviewDelay({ action: 'stealFriend' }, op, start), Infinity);
  const deferred = { action: 'cleanFriend', at: start, cleanDeferredAt: start + 30000 };
  assert.equal(reviewDelay(deferred, op, start + 30000, false), 300000);
  assert.equal(reviewDelay(deferred, op, start + 30000, true), 0);
});
