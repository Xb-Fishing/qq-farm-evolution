'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Long = require('long');
const { decimalOf, isExperienceItem, summarizeRewards } = require('../src/services/item-amounts');

test('int64 item amounts accept wire values and canonical decimals without rounding', () => {
  for (const value of [0, 0n, '0', Long.ZERO]) assert.equal(decimalOf(value), '0');
  for (const value of [Long.MAX_VALUE, 9223372036854775807n, '9223372036854775807']) {
    assert.equal(decimalOf(value), '9223372036854775807');
  }
  for (const value of [true, null, -1, '-1', '01', '.5', '2e3', '9'.repeat(20000), 1.5,
    Number.MAX_SAFE_INTEGER + 1, Long.MAX_UNSIGNED_VALUE, '9223372036854775808', ['1002']]) {
    assert.equal(decimalOf(value), '');
  }
});

test('each reward stream preserves its own alias, ignores malformed rows and uses current names', () => {
  const lookup = id => ({ name: { 1101: '种植经验', 1102: '牧场经验', 6011: '小兔子' }[id] });
  const items = [null, {}, { id: 1002, count: 0 }, { id: 1002, count: Long.fromNumber(16) },
    { id: 1101, count: 7n }, { id: 1102, count: 4 }, { id: 6011, count: 11 },
    { id: 500002, count: '19' }, { id: 200, count: 1 }, { id: 500, count: 2 }];
  assert.equal(isExperienceItem(1002), false);
  assert.equal(isExperienceItem(1101), true);
  assert.equal(summarizeRewards(items, lookup, 200), '点券16/种植经验7/牧场经验x4/小兔子x11/经验19/点券1/物品#500x2');
  assert.equal(summarizeRewards(items.slice(-2), lookup, 500), '物品#200x1/点券2');
});
