'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { snapshot } = require('../src/services/pet-travel-model');

// Mirrors a real GetTravelInfo reply from the live server. A gold supply that
// has no promotion is sent with .NET DateTime.MinValue as its discount window
// (-62135596800 seconds, sometimes its millisecond form). That zero timestamp
// must not void an otherwise valid, plainly-priced listing such as 宠物香肠.
const NOW = Math.floor(Date.now() / 1000);
function panel(extra = {}) {
  return snapshot({
    inventory: [],
    trip: { owned: [{ dog: 90003 }], roster: [{ dog: 90003, state: 0 }] },
    serial: '0',
    supplies: [Object.assign({
      goods: '30001', price: '10000', unlocked: true, food: '8010011', amount: '1',
    }, extra)],
  }, NOW, 90003);
}
const sausage = state => state.foods.find(row => row.id === 8010011);

test('a no-discount sentinel keeps a plainly-priced gold supply purchasable', () => {
  for (const extra of [
    { discountStarts: '-62135596800', discountEnds: '-62135596800' },
    { discountStarts: '-62135596800000', discountEnds: '-62135596800000' },
    {},
  ]) {
    assert.deepEqual(sausage(panel(extra)).order, { goods: 30001, price: 10000, remaining: 99 });
  }
});

test('a live discount window still uses the discounted price', () => {
  const row = panel({
    price: '5000', discount: '1000',
    discountStarts: String(NOW - 10), discountEnds: String(NOW + 600),
  });
  assert.deepEqual(sausage(row).order, { goods: 30001, price: 1000, remaining: 99 });
});

test('an active listing with an unavailable window or bad core fields stays void', () => {
  for (const extra of [
    { discountStarts: String(NOW + 15), discountEnds: String(NOW + 90) }, // starts in the future
    { discountEnds: String(NOW + 20) }, // ends too soon
    { amount: '2' },
    { unlocked: false },
    { price: '10001' },
    { limit: '1', bought: '1' },
  ]) {
    assert.equal(sausage(panel(extra)).order, null, JSON.stringify(extra));
  }
});

test('invalid discount timestamps never authorize a purchase at the regular price', () => {
  for (const value of ['garbage', -1, '-62135596801', false, [], ' 0', '1.2', Number.MAX_SAFE_INTEGER + 1]) {
    for (const key of ['discountStarts', 'discountEnds']) {
      assert.equal(sausage(panel({ [key]: value })).order, null, key + ' ' + String(value));
    }
  }
  for (const extra of [
    { discountStarts: -62135596800, discountEnds: NOW + 600, discount: 1000 },
    { discountStarts: 0, discountEnds: -62135596800 },
    { discountStarts: -62135596800, discountEnds: -62135596800000 },
    { ends: -62135596800 },
  ]) assert.equal(sausage(panel(extra)).order, null, JSON.stringify(extra));
  for (const stamp of [-62135596800, -62135596800000]) {
    assert.equal(sausage(panel({ discountStarts: stamp, discountEnds: stamp })).order.price, 10000);
  }
});
