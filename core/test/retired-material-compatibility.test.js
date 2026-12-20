'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-material-'));
process.env.FARM_DATA_DIR = dir;
process.env.FARM_LOG_DIR = path.join(dir, 'logs');
process.env.FARM_PRIVATE_CONFIG_FILE = path.join(dir, 'private.json');
process.env.FARM_SESSION_BUSINESS = '0';
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const proto = require('../src/utils/proto');
const servicePath = require.resolve('../src/services/milk-tea-activity');
const statePath = require.resolve('../src/services/business-state');
const domain = 'services/milk-tea-activity.js';
const calls = [];
let onSend;
require.cache[require.resolve('../src/utils/network')] = { exports: {
  networkEvents: new EventEmitter(),
  getUserState: () => ({}),
  getWs: () => null,
  sendMsgAsync: async (_service, method, body, _timeout, options) => {
    assert.equal(method, 'Sell');
    calls.push({ items: proto.types.SellRequest.decode(body).items, options });
    if (onSend) await onSend();
    return { body: proto.types.SellReply.encode({}).finish() };
  },
} };
const warehouse = require('../src/services/warehouse');
test.before(() => proto.loadProto());

const uid = '9007199254741017';
const item = { id: 40525, count: '7', uid };
const row = { itemId: item.id, at: 1, count: item.count, status: 'pending' };
const data = (crafts = { [uid]: row }) => ({ wages: null, upgrades: null, interactions: {}, purchases: {}, spend: {}, crafts });
const journal = actionState => ({ version: 1, claims: { previous: 1 }, actionState });
const checkpoint = actionState => ({ endedEvidence: null, automaticState: { nextCheckAt: 2000, loaded: true, claims: {}, actionState } });
let sequence = 0;
function setup(ledger) {
  const account = 'synthetic-retired-' + ++sequence;
  process.env.FARM_ACCOUNT_ID = account;
  const file = path.join(dir, 'milk-tea-auto-' + account + '.json');
  if (ledger !== undefined) fs.writeFileSync(file, typeof ledger === 'string' ? ledger : JSON.stringify(ledger));
  delete require.cache[servicePath];
  calls.length = 0;
  onSend = null;
  return file;
}
function capsule() {
  delete require.cache[statePath];
  delete require.cache[servicePath];
  process.env.FARM_SESSION_BUSINESS = '1';
  try {
    const state = require(statePath);
    require(servicePath);
    const snapshot = () => state.snapshotBusinessState().domains[domain];
    assert.equal(snapshot().version, 1);
    return {
      snapshot,
      restore: value => state.restoreBusinessState({ version: 1, domains: { [domain]: { version: 1, value } } }),
    };
  } finally { process.env.FARM_SESSION_BUSINESS = '0'; }
}
const blocked = { code: 'SEASON_WISH_MILK_TEA_LIMIT' };
const sell = (input = item) => warehouse.sellItems([input]);
const automatic = (input = item) => warehouse.sellItems([input], send => send(), 'ordinary');

test('production registration has no retired activity messages even after isolated vectors load', async () => {
  assert.equal(Object.keys(proto.types).some(key => key.startsWith('MilkTea')), false);
  assert.ok(!proto.getRoot().lookup('gamepb.milkteapb'));
  const fixture = require('./fixtures/milk-tea-proto');
  await fixture.loadProto();
  assert.ok(fixture.types.MilkTeaOperateRequest);
  assert.ok(!proto.getRoot().lookup('gamepb.milkteapb'));
  assert.equal(proto.types.MilkTeaOperateRequest, undefined);
});

test('loading the production capsule exposes only the inventory guard', () => {
  setup();
  capsule();
  assert.deepEqual(Object.keys(require(servicePath)), ['withMilkTeaMaterialSale', 'unreservedMilkTeaMaterials']);
});
test('production settings retain old identifiers and normalization without action or expense calculators', () => {
  const policy = require('../src/services/milk-tea-auto-policy');
  assert.equal(policy.purchasePortionCount, undefined);
  assert.equal(policy.hireDurationCost, undefined);
  assert.equal(policy.anyMilkTeaAutoSwitchOn, undefined);
  const old = require('./fixtures/MilkTeaActivity.json');
  const live = require('../src/gameConfig/MilkTeaActivity.json');
  assert.deepEqual(live, {
    fruitItemIds: old.recipes.map(r => r.fruitItemId).filter(id => id > 0),
    interactionTypeIds: old.interactionTypes.map(r => r.id),
    hireDurationIds: old.hireDurations.map(r => r.durationId),
  });
  for (const id of live.interactionTypeIds) assert.equal(policy.normalizeWorkInteractionType(id), id);
  for (const id of live.hireDurationIds) {
    const input = { durationId: id, ticketReserve: '1', ticketDailyLimit: '2' };
    assert.deepEqual(policy.normalizeHirePolicy(input), input);
  }
});

test('ordinary sales bypass the activity ledger, even if corrupt', async () => {
  setup('{');
  const ordinary = { id: 40001, uid: '100', count: '2' };
  await sell(ordinary);
  await automatic(ordinary);
  assert.equal(calls.length, 2);
  assert.equal(require.cache[servicePath], undefined);
  assert.equal(calls[1].options.automaticFruitSaleScope, 'ordinary');
  await assert.rejects(sell(), SyntaxError);
  assert.equal(calls.length, 2);
});

test('pending and confirmed material UIDs stay reserved across reload, account changes and partial batches', async () => {
  const snapshot = journal(data({ [uid]: row, '121': { ...row, status: 'confirmed', itemId: 40526 } }));
  const file = setup(snapshot);
  const first = process.env.FARM_ACCOUNT_ID;
  const free = { ...item, uid: '122' };
  assert.deepEqual(require(servicePath).unreservedMilkTeaMaterials([
    item, free, { ...item, uid: '0' }, { ...item, uid: '121', id: 40526 },
  ]), [free]);
  assert.equal(calls.length, 0);
  await assert.rejects(sell(), blocked);
  await assert.rejects(automatic({ ...item, uid: '121', id: 40526 }), blocked);
  await assert.rejects(automatic({ ...item, uid: '0' }), blocked);
  await assert.rejects(sell({ id: item.id, count: '1' }), blocked);
  await assert.rejects(warehouse.sellItems([{ ...item, uid: '15' }, item]), blocked);
  delete require.cache[servicePath];
  await assert.rejects(sell(), blocked);
  assert.equal(calls.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), snapshot);
  setup(journal(undefined));
  await automatic();
  assert.equal(calls.length, 1);
  assert.equal(String(calls[0].items[0].uid), uid);
  process.env.FARM_ACCOUNT_ID = first;
  await assert.rejects(sell(), /owner changed/);
  assert.equal(calls.length, 1);
});

test('legacy claim-only and extended capsules retain their keys, sale reads both declaration sources', async () => {
  setup();
  const old = capsule();
  const endedEvidence = { endTime: 1234, overview: null };
  old.restore({ endedEvidence });
  assert.deepEqual(old.snapshot().value.endedEvidence, endedEvidence);
  await sell();
  const original = { endedEvidence: null, automaticState: { nextCheckAt: 500, claims: { previous: 20 }, loaded: true } };
  setup(journal(data()));
  const previous = capsule();
  previous.restore(original);
  assert.deepEqual(previous.snapshot().value, original);
  await assert.rejects(sell(), blocked);
  assert.equal(calls.length, 0);
  const full = checkpoint({ ...data(), schedule: { cursor: 1, cycleAt: 5, followupsLeft: 1, nextAt: 205, policyIdentity: 'old' } });
  setup(journal(data({ '2': row })));
  const current = capsule();
  current.restore(structuredClone(full));
  await assert.rejects(sell(), blocked);
  await assert.rejects(automatic({ ...item, uid: '2' }), blocked);
  assert.deepEqual(current.snapshot().value, full);
  assert.equal(calls.length, 0);
});

test('invalid capsules fail before activation, including false state, unknown root shape and malformed declarations', () => {
  setup();
  for (const value of [
    { endedEvidence: null, automaticState: false },
    { endedEvidence: null, automaticState: null },
    { endedEvidence: false },
    { endedEvidence: null, extra: true },
    { endedEvidence: null, automaticState: { claims: [], loaded: false, nextCheckAt: 0 } },
    checkpoint({ ...data(), purchases: { a: {} } }),
    checkpoint({ ...data(), interactions: { '0': {} } }),
    checkpoint({ ...data(), wages: { pending: true } }),
    checkpoint({ ...data(), spend: [] }),
    checkpoint({ ...data(), upgrades: {} }),
    checkpoint({ ...data(), hires: { '1:2': {} } }),
    checkpoint({ ...data(), funds: { '1': { status: 'unknown' } } }),
    checkpoint({ ...data(), hireSpend: { any: {} } }),
    checkpoint({ ...data(), open: { at: 1 } }),
    checkpoint({ ...data(), boost: { count: 101 } }),
    checkpoint({ ...data(), schedule: { cursor: 8 } }),
    checkpoint({ ...data(), cursor: -1 }),
    checkpoint(data({ '9223372036854775808': row })),
  ]) {
    const current = capsule();
    assert.throws(() => current.restore(value), /[Mm]ilk/);
    assert.throws(current.snapshot, /restore failed/);
  }
  assert.equal(calls.length, 0);
});

test('malformed and excessive ledgers fail closed, retry reads corrected disk without replaying a sale', async () => {
  const excess = Object.fromEntries(Array.from({ length: 513 }, (_, index) => [index + 1, row]));
  for (const invalid of [
    '{', ' '.repeat(262145), { version: 2, claims: {} }, { version: 1, claims: [] }, { version: 1, claims: { x: -1 } },
    journal(data(excess)), journal(data({ [uid]: { ...row, status: 'unknown' } })),
    journal(data({ '0': row })), journal(data({ [uid]: { ...row, count: '00' } })),
    journal(data({ [uid]: { ...row, count: '9223372036854775808' } })),
  ]) {
    const file = setup(invalid);
    await assert.rejects(sell());
    assert.equal(calls.length, 0);
    fs.writeFileSync(file, JSON.stringify(journal(data())));
    await assert.rejects(sell(), blocked);
    assert.equal(calls.length, 0);
    await sell({ ...item, uid: '13' });
    assert.equal(calls.length, 1);
  }
});

test('exact material counts and UIDs, ambiguous and rounded integers never leave the warehouse', async () => {
  setup();
  const invalid = { code: 'SEASON_WISH_MILK_TEA_INVALID_INPUT' };
  for (const value of [Number.MAX_SAFE_INTEGER + 1, -1, 0.5, '00', '9223372036854775808', '1.5', '']) {
    await assert.rejects(sell({ ...item, count: value }), invalid);
    await assert.rejects(automatic({ ...item, uid: value }), invalid);
  }
  await assert.rejects(sell({ ...item, count: 0 }), invalid);
  await assert.rejects(warehouse.sellItems([item, item]), invalid);
  assert.equal(calls.length, 0);
  const count = '9223372036854775807';
  await sell({ ...item, count });
  assert.equal(calls.length, 1);
  const [actual] = calls[0].items;
  assert.equal(String(actual.count), count);
  assert.equal(String(actual.uid), uid);
});

test('a pending sale blocks overlapping sales and checkpoints, releases the lease on success and unknown failure', async () => {
  for (const fail of [false, true]) {
    setup();
    const current = capsule();
    let unblock;
    const hold = new Promise(resolve => { unblock = resolve; });
    onSend = async () => { await hold; if (fail) throw new Error('outcome unknown'); };
    const first = sell();
    try {
      assert.throws(current.snapshot, /still active/);
      await assert.rejects(automatic(), { code: 'SEASON_WISH_MILK_TEA_BUSY' });
      assert.equal(calls.length, 1);
    } finally { unblock(); }
    if (fail) await assert.rejects(first, /outcome unknown/);
    else await first;
    assert.equal(calls.length, 1);
    assert.equal(current.snapshot().version, 1);
    onSend = null;
    await automatic({ ...item, uid: '2' });
    assert.equal(calls.length, 2);
  }
});
