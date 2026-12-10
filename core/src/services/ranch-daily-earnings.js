'use strict';

const { ranchDay } = require('./ranch-model');
const { ownerOf } = require('./ranch-steal-reconciliation');

const itemIds = ['1001', '1005', '1007', '1008', '7002'];
const paidOutcomes = new Set(['confirmed', 'partial', 'reconciled', 'replanned', 'acknowledged', 'connection_closed']);

function credit(ledger, start, owner, id, result) {
  if (!result?.completed || result.id !== id || !Array.isArray(result.rewards) || result.action === 'buy'
    || !(paidOutcomes.has(result.outcome) || result.taskSaleReceipt === true)
    || !Number.isSafeInteger(result.at) || result.at < start || result.at >= start + 86400000
    || !/^[1-9]\d*$/.test(owner) || !/^[a-f\d-]{36}$/i.test(id)) return;
  for (const reward of result.rewards) {
    // Each verified row already sums all stacks of this item in the receipt.
    const item = String(reward?.id);
    if (!itemIds.includes(item) || !/^[1-9]\d*$/.test(String(reward.count))) continue;
    const account = (ledger.owners[owner] ||= { receipts: {}, totals: {}, revision: 0 });
    const receipt = (account.receipts[id] ||= {});
    const additional = BigInt(reward.count) - BigInt(receipt[item] || 0);
    if (additional <= 0n) continue;
    receipt[item] = String(reward.count);
    account.totals[item] = (BigInt(account.totals[item] || 0) + additional).toString();
    account.revision++;
  }
}

function collect(data, at) {
  const day = ranchDay(at);
  const start = Date.parse(day + 'T00:00:00+08:00');
  if (data.dailyEarnings?.day !== day) {
    data.dailyEarnings = { day, owners: {} };
    // An older partial receipt may survive only in its friend's pending readback.
    for (const group of Object.values(data.friendStealChecks || {})) {
      if (group.review) credit(data.dailyEarnings, start, group.owner, group.review.id, group.review.operation);
    }
    const clean = data.lastCleanOwner;
    if (clean && clean.id === data.lastOperation?.id) credit(data.dailyEarnings, start, clean.owner, clean.id, data.lastOperation);
  }
  for (const quote of data.quotes) credit(data.dailyEarnings, start, ownerOf(quote), quote.id, quote.result);
}

// Called by both the snapshot and the live status stream. Work per read is constant.
function summary(data, owner, at) {
  const day = ranchDay(at);
  const account = data.dailyEarnings?.day === day ? data.dailyEarnings.owners[owner] : undefined;
  const amounts = Object.fromEntries(itemIds.map(id => [id, account?.totals[id] ?? '0']));
  return { day, amounts, revision: account?.revision ?? 0 };
}

module.exports = { collect, summary };
