'use strict';

const { ranchDay } = require('./ranch-model');
const { ownerOf } = require('./ranch-steal-reconciliation');

const itemIds = ['1001', '1005', '1007', '1008', '1102', '7002'];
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

const DAY_MS = 86400000;

function collect(data, at, currentOwner) {
  const day = ranchDay(at);
  const previous = ranchDay(at - DAY_MS);
  const start = Date.parse(`${day}T00:00:00+08:00`);
  const ledger = data.dailyEarnings;
  if (ledger?.day !== day) {
    data.dailyEarnings = { day, owners: {}, yesterday: ledger?.day === previous
      ? { day: previous, owners: ledger.owners } : null };
  }
  const current = data.dailyEarnings;
  current.version = 2;
  if (/^[1-9]\d*$/.test(String(currentOwner))) {
    current.owners[currentOwner] ||= { receipts: {}, totals: {}, revision: 0 };
  }
  function record(owner, id, result) {
    if (!result) return;
    if (result.at < start && result.at >= start - DAY_MS) {
      const before = current.yesterday ||= { day: previous, owners: {} };
      credit(before, start - DAY_MS, owner, id, result);
    } else {
      credit(current, start, owner, id, result);
    }
  }
  // Late confirmations belong to the original operation, even after quote eviction.
  for (const group of Object.values(data.friendStealChecks || {})) {
    if (group.review) record(group.owner, group.review.id, group.review.operation);
  }
  const clean = data.lastCleanOwner;
  if (clean && clean.id === data.lastOperation?.id) record(clean.owner, clean.id, data.lastOperation);
  for (const quote of data.quotes) record(ownerOf(quote), quote.id, quote.result);
}

function snapshot(ledger, owner, day) {
  const account = ledger?.day === day ? ledger.owners[owner] : undefined;
  const amounts = Object.fromEntries(itemIds.map(id => [id, account?.totals[id] ?? '0']));
  return { day, amounts, revision: account?.revision ?? 0 };
}

// Live status can cross midnight before the first write of the new day.
function summary(data, owner, at) {
  const day = ranchDay(at);
  const previous = ranchDay(at - DAY_MS);
  const ledger = data.dailyEarnings;
  const before = ledger?.day === previous ? ledger : ledger?.yesterday;
  const yesterday = before?.day === previous && before.owners[owner] ? snapshot(before, owner, previous) : null;
  return { ...snapshot(ledger, owner, day), yesterday };
}

module.exports = { collect, summary };
