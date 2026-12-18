'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { create, stalled } = require('../src/services/ranch-own-operation-review');

const AT = 1800000000000;

test('buy dedup guard records its creation time for TTL retirement', () => {
  const quote = { origin: '42:socket', autoRevision: 1, action: 'buy', at: AT,
    plan: { action: 'buy', expectedRewards: [{ id: '70001', count: 1 }], costItems: [{ id: '1007' }],
      marker: { ranchId: '11' }, count: 1 } };
  const operation = { id: 'op-1', at: AT };
  const guard = create(quote, operation);
  assert.equal(guard.action, 'buy');
  assert.equal(guard.at, AT, 'buy guard must carry at for stale retirement');
  assert.deepEqual(guard.currencies, ['1007']);
});

test('buy guard falls back to quote time when operation has none', () => {
  const quote = { origin: '42:socket', autoRevision: 1, action: 'buy', at: AT,
    plan: { action: 'buy', expectedRewards: [{ id: '70001', count: 1 }], costItems: [{ id: '1007' }],
      marker: { ranchId: '11' }, count: 1 } };
  assert.equal(create(quote, {}).at, AT);
});

test('non-buy guards do not need a creation time', () => {
  const quote = { origin: '42:socket', autoRevision: 1, action: 'place', at: AT,
    plan: { action: 'place', marker: { ranchId: '11', occupied: 1 }, count: 1 } };
  const guard = create(quote, { id: 'op-1', at: AT });
  assert.equal(guard.at, undefined);
});

test('stalled buy guard also carries a creation time', () => {
  const quote = { origin: '42:socket', at: AT,
    plan: { action: 'buy', expectedRewards: [{ id: '7001', count: 1 }], costItems: [{ id: '1007' }], count: 1 },
    feedBefore: { grass: '10' }, feedChecks: 2 };
  const guard = stalled(quote, { at: AT }, AT + 200000);
  assert.equal(guard.action, 'buy');
  assert.equal(guard.at, AT);
});