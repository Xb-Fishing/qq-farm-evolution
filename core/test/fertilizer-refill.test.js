'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'refill-session-'));
process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { createRefill } = require('../src/services/fertilizer-refill');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(root, 'refill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = { now: 100000, valid: true, writes: [], items: [
    { id: 100003, count: 2, uid: '9007199254740993' }, { id: 100003, count: 4, uid: 55 },
  ] };
  s.load = () => createRefill({ dir, ownership: () => ({ account: 'fixture', valid: () => s.valid }),
    now: () => s.now, getBag: async () => ({ item_bag: { items: s.items } }),
    batchUseItems: async ([item]) => {
      s.writes.push(item);
      if (s.error) throw s.error;
      if (s.disconnect) s.valid = false;
      return s.reply || { used_items: [{ ...item, id: item.itemId }] };
    }, eligible: id => id === 100003, capacity: () => 3, notify() {} });
  return s;
}
test('refill sends a bounded single stack and preserves exact UID', async t => {
  const s = setup(t);
  assert.equal(await s.load()(), 2);
  assert.deepEqual(s.writes, [{ itemId: 100003, uid: '9007199254740993', count: 2 }]);
});
test('explicit refusal cannot cause a burst across patrols or restarts', async t => {
  const s = setup(t);
  s.error = { isServerBusinessError: true, serverErrorCode: 123 };
  for (let i = 0; i < 120; i++, s.now += 10000) await s.load()();
  assert.equal(s.writes.length, 1);
  delete s.error;
  assert.equal(await s.load()(), 2);
});
test('timeout, mismatched receipt or lost session holds the item until stock decreases', async t => {
  for (const fault of [{ error: new Error('timeout') }, { reply: { used_items: [{ id: 100003, count: 2, uid: 55 }] } }, { disconnect: true }]) {
    const s = Object.assign(setup(t), fault);
    if (s.disconnect) await assert.rejects(s.load()(), /账号连接/);
    else assert.equal(await s.load()(), 0);
    Object.assign(s, { error: null, reply: null, disconnect: false, valid: true });
    s.now += 86400000;
    await s.load()();
    s.items.shift();
    await s.load()();
    assert.equal(s.writes.length, 1);
    assert.equal(await s.load()(), 3);
    assert.equal(s.writes[1].uid, '55');
  }
});
test('local unsent is retryable after cooldown', async t => {
  const s = setup(t);
  s.error = { isLocalRequestRejection: true, outcome: 'not_sent' };
  const refill = s.load();
  await refill();
  delete s.error;
  assert.equal(await refill(), 0);
  s.now += 60000;
  assert.equal(await refill(), 2);
});
