'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { collect, summary } = require('../src/services/ranch-daily-earnings');

const at = Date.parse('2026-12-09T15:59:59Z');
const rewards = amounts => Object.entries(amounts).map(([id, count]) => ({ id, count }));
function receipt(action, amounts, { owner = '42', outcome = 'confirmed', time = at } = {}) {
  const id = randomUUID();
  return { id, action, origin: owner + ':socket', result: { id, action, at: time, outcome, completed: 1, rewards: rewards(amounts) } };
}

test('an upgrading worker finds credited rewards in a pending friend readback after its quote was evicted', () => {
  const q = receipt('stealFriend', { 1008: '4' }, { outcome: 'partial' });
  const data = { quotes: [], friendStealChecks: { '42:73': { owner: '42', review: { id: q.id, operation: q.result } } } };
  collect(data, at);
  assert.equal(summary(data, '42', at).amounts[1008], '4');
  data.quotes.push(q);
  collect(data, at);
  assert.equal(summary(data, '42', at).amounts[1008], '4');
});

test('daily ranch income credits verified receipts once across late corrections, restarts and quote eviction', () => {
  const partial = receipt('stealFriend', { 1007: '2' }, { outcome: 'partial' });
  const data = { quotes: [
    receipt('sell', { 1008: '9007199254740993', 1001: '100', 1002: '7' }), partial,
    receipt('cleanFriend', { 1005: '1', 7002: '5' }), receipt('claimTasks', { 1007: '9' }, { owner: '43' }),
    receipt('buy', { 1005: '19' }), receipt('sell', { 1001: '27' }, { outcome: 'not_sent' }),
    receipt('claimTasks', { 1008: '40' }, { outcome: 'unknown' }),
    { ...receipt('sell', {}), plan: { expectedRewards: rewards({ 1008: '166' }) } },
  ] };
  collect(data, at);
  const first = { 1001: '100', 1005: '1', 1007: '2', 1008: '9007199254740993', 7002: '5' };
  assert.deepEqual(summary(data, '42', at), { day: '2026-12-09', amounts: first, revision: 5 });
  assert.equal(summary(data, '43', at).amounts[1007], '9');
  // Completing the review may repeat the first reward as well as provide a late one.
  partial.result.outcome = 'reconciled';
  partial.result.rewards = rewards({ 1007: '6', 1008: '2' });
  const eggSale = receipt('sell', { 1001: '3' }, { outcome: 'unknown' });
  eggSale.result.taskSaleReceipt = true;
  data.quotes = [partial, eggSale];
  collect(data, at);
  eggSale.result.outcome = 'confirmed';
  collect(data, at);
  const restarted = JSON.parse(JSON.stringify(data));
  restarted.quotes = [];
  collect(restarted, at);
  assert.deepEqual(summary(restarted, '42', at).amounts, { ...first, 1001: '103', 1007: '6', 1008: '9007199254740995' });
  assert.deepEqual(summary(restarted, '44', at).amounts, { 1001: '0', 1005: '0', 1007: '0', 1008: '0', 7002: '0' });
  const midnight = at + 1000;
  restarted.quotes = [partial, receipt('clean', { 7002: '1' }, { time: midnight })];
  collect(restarted, midnight);
  assert.deepEqual(summary(restarted, '42', midnight), { day: '2026-12-10', amounts: { 1001: '0', 1005: '0', 1007: '0', 1008: '0', 7002: '1' }, revision: 1 });
});
