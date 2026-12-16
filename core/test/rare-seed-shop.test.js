'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const process = require('node:process');
const { createRareShop } = require('../src/services/rare-seed-shop');
const { rpc, type } = require('../src/services/shop-travel-rpc');

function setup(t) {
  const previous = process.env.FARM_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-rare-'));
  process.env.FARM_DATA_DIR = dir;
  t.after(() => {
    if (previous == null) delete process.env.FARM_DATA_DIR;
    else process.env.FARM_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const now = Date.parse('2026-12-11T15:00:00Z');
  const ends = now / 1000 + 7200;
  const slot = { slot: 1, seed: 20001, currency: 1001, unit: 40000, remaining: 3, limit: 3 };
  const f = { now, dir, valid: true, calls: [], writes: [], owner: 'a', available: 200000n,
    shop: { slots: [slot], rotation: { ends } },
    policy: { enabled: true, perSlot: 3, seedIds: [], budget: { 1001: 85000, 1014: 0, 1004: 0 } } };
  f.make = () => createRareShop({
    ownership: () => ({ account: f.owner, valid: () => f.valid }),
    now: () => f.now,
    balance: async () => f.available,
    inventory: async () => {
      if (!f.inventory) throw new Error('bag unavailable');
      return new Map(f.inventory);
    },
    rpc: async (method, input) => {
      f.calls.push(method);
      if (method === 'RefreshShopInfo') {
        assert.equal(input.shop, 8);
        if (f.beforeRead) f.beforeRead(f);
        return structuredClone(f.shop);
      }
      assert.equal(method, 'RefreshShopBuy');
      const journal = JSON.parse(fs.readFileSync(path.join(dir, 'game-actions', `${f.owner}.rare.json`)));
      assert.equal(journal.orders.at(-1).status, 'reserved');
      f.writes.push(input);
      if (f.fail) throw f.fail;
      const offer = f.shop.slots.find(row => row.slot === input.slot);
      offer.remaining -= input.quantity;
      if (f.lost) throw new Error('timeout');
      return { slot: offer, rotation: { ends: f.shop.rotation.ends }, received: { id: offer.seed, count: input.quantity },
        paid: { id: offer.currency, count: offer.unit * input.quantity } };
    },
  });
  f.api = f.make();
  f.enable = async (changes = {}) => f.api.configure({ revision: (await f.api.panel()).revision, policy: f.policy, ...changes });
  return f;
}

test('rare shop uses the rotating shop RPC, including slot identity, int64s and real item stacks', async () => {
  const value = await rpc('RefreshShopBuy', { shop: 8, source: 1, slot: 1, quantity: 2 }, async (service, method, bytes) => {
    assert.equal(service, 'gamepb.shoppb.ShopService');
    assert.equal(method, 'RefreshShopBuy');
    const decoded = type('RareOrder').decode(bytes);
    assert.deepEqual([decoded.shop, decoded.source, decoded.slot, decoded.quantity].map(Number), [8, 1, 1, 2]);
    const receipt = type('RareReceipt');
    return { body: receipt.encode(receipt.fromObject({ paid: { id: 1001, count: 80000 }, received: { id: 20001, count: 2 } })).finish() };
  });
  assert.equal(value.paid.count, '80000');
  assert.equal(value.received.id, '20001');
});

test('disabled by default, explicit budgets, daily cap across rotations, stale settings and actor isolation', async t => {
  const f = setup(t);
  assert.equal(await f.api.tick(() => true), null);
  assert.equal(f.calls.length, 0);
  const old = await f.api.panel();
  assert.equal(old.policy.enabled, false);
  await f.enable();
  await assert.rejects(f.api.configure({ revision: old.revision, policy: f.policy }), /变化/);
  await f.api.tick(() => true);
  assert.deepEqual(f.writes, [{ shop: 8, source: 1, slot: 1, quantity: 2 }]);
  assert.equal((await f.make().panel()).spent[1001], 80000);
  assert.equal((await f.api.panel()).shop.slots[0].outcome, 'confirmed');
  f.shop.rotation.ends += 3600;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  const one = await f.api.panel();
  f.owner = 'b';
  assert.equal((await f.api.panel()).policy.enabled, false);
  await assert.rejects(f.api.configure({ revision: one.revision, policy: f.policy }), /变化/);
  f.owner = 'a';
  f.now += 3600001;
  await f.make().tick(() => true);
  assert.equal(f.writes[1].quantity, 1);
});

test('a missing receipt holds the slot and its budget across restarts, even across Beijing midnight', async t => {
  const f = setup(t);
  await f.enable();
  f.lost = true;
  await f.api.tick(() => true);
  const check = await f.make().panel();
  assert.equal(check.spent[1001], 80000);
  assert.equal(check.shop.slots[0].outcome, 'observed');
  f.now += 3600001;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  f.shop.rotation.ends += 3600;
  f.fail = new Error('unreadable receipt');
  await f.make().tick(() => true);
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 2);
  assert.equal((await f.api.panel()).shop.slots[0].outcome, 'reserved');
});

test('unlisted currencies, unknown items, unconfirmed price, changed slot, rotation boundary and locked funds cannot spend', async t => {
  const f = setup(t);
  f.policy.seedIds = [20001];
  await f.enable();
  const base = f.shop.slots[0];
  for (const change of [{ currency: 1004 }, { currency: 1234 }, { unit: 0 }, { unit: -1 }, { seed: 1001 }, { seed: 20002 },
    { remaining: 0 }, { limit: 0 }, { remaining: 4 }, { seed: 123456789 }, { unit: 200000 }]) {
    f.shop.slots = [{ ...base, ...change }];
    await f.api.tick(() => true);
  }
  f.shop.slots = [base];
  f.available = 0n;
  await f.api.tick(() => true);
  f.available = 100000n;
  let n = 0;
  f.beforeRead = () => { if (++n === 2) base.unit++; };
  await f.api.tick(() => true);
  f.shop.rotation.ends = f.now / 1000 + 30;
  await f.api.tick(() => true);
  assert.deepEqual(f.writes, []);
  f.shop.rotation.ends += 900;
  f.beforeRead = () => { f.valid = false; };
  await assert.rejects(f.api.tick(() => true), /变化/);
  assert.equal(f.writes.length, 0);
});

test('diamonds require opt-in, local budget refusal releases funds, server rejection does not replay or falsely debit', async t => {
  const f = setup(t);
  Object.assign(f.shop.slots[0], { currency: 1004, unit: 5 });
  f.policy.budget[1004] = 10;
  await assert.rejects(f.enable(), /钻石/);
  await f.enable({ allowDiamonds: true });
  f.fail = { isGovernedRejection: true, governedReason: 'budget_total' };
  await f.api.tick(() => true);
  assert.equal((await f.api.panel()).spent[1004], 0);
  f.fail = { isServerBusinessError: true, serverErrorCode: 123 };
  await f.api.tick(() => true);
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 2);
  assert.equal((await f.api.panel()).spent[1004], 0);
  assert.equal((await f.api.panel()).shop.slots[0].outcome, 'rejected');
  fs.writeFileSync(path.join(f.dir, 'game-actions', 'a.rare.json'), '{');
  await assert.rejects(async () => f.api.tick(() => true), /不可读/);
  assert.equal(f.writes.length, 2);
});

test('only a proven pre-send refusal releases the ordinary rotating order across the session bridge', async t => {
  const { encode, decode } = require('../src/runtime/session-codec');
  for (const flags of [
    { isLocalRequestRejection: true },
    { code: 'LOCAL_REQUEST_TIMEOUT' },
    { isLocalRequestRejection: 'true' },
    { isLocalRequestRejection: true, code: 'LOCAL_REQUEST_TIMEOUT' },
    { isLocalRequestRejection: true, isServerBusinessError: true, serverErrorCode: 2 },
  ]) {
    const f = setup(t);
    await f.enable();
    f.fail = decode(encode(Object.assign(new Error('synthetic refusal'), flags)));
    const released = flags.isLocalRequestRejection === true && Object.keys(flags).length === 1;
    await f.api.tick(() => true);
    const panel = await f.make().panel();
    assert.equal(panel.spent[1001], released ? 0 : 80000);
    assert.equal(panel.shop.slots[0].outcome, released ? '' : 'reserved');
    f.fail = null;
    await f.make().tick(() => true);
    assert.equal(f.writes.length, released ? 2 : 1);
    assert.ok(f.writes.every(order => order.source === 1 && order.quantity === 2));
  }
});

test('smart shopping picks a missing discounted variety, preserves 90% of gold and ignores diamonds', async t => {
  const f = setup(t);
  f.policy.smart = true;
  const base = f.shop.slots[0];
  f.shop.slots.push({ ...base, seed: 20002, slot: 2, unit: 12000 }, { ...base, seed: 20003, slot: 3, unit: 15000, discount: '5' },
    { ...base, seed: 20004, slot: 4, unit: 1, currency: 1004 });
  f.inventory = [[20001, 1]];
  await f.enable();
  const { shop } = await f.api.panel();
  assert.match(shop.recommendation, /× 1/);
  assert.deepEqual(shop.slots.map(s => s.wanted), [0, 1, 1, 0]);
  await f.make().tick(() => true);
  await f.make().tick(() => true);
  assert.deepEqual(f.writes, [{ shop: 8, source: 1, slot: 3, quantity: 1 }]);
  f.policy.budget[1004] = 10;
  await assert.rejects(f.enable({ allowDiamonds: true }), /预算/);
});

test('the inventory target counts owned seeds, avoids duplicates and holds fire if the bag cannot be read', async t => {
  const f = setup(t);
  f.available = 2000000n;
  f.policy.smart = true;
  f.shop.slots.push({ ...f.shop.slots[0], slot: 2 }, { ...f.shop.slots[0], seed: 20002, slot: 3, discount: '3' });
  await f.enable();
  assert.match((await f.api.tick(() => true)).notice, /背包/);
  assert.deepEqual(f.writes, []);
  f.inventory = [[20001, 2], [20002, 9]];
  await f.api.tick(() => true);
  await f.make().tick(() => true);
  assert.deepEqual(f.writes, [{ shop: 8, source: 1, slot: 1, quantity: 1 }]);
});

test('lost receipts retire without a second charge and stay fenced through the rotation', async t => {
  const f = setup(t);
  await f.enable();
  f.fail = new Error('lost');
  await f.api.tick(() => true);
  f.now += 150000;
  await f.make().tick(() => true);
  const { shop, spent } = await f.api.panel();
  assert.equal(shop.slots[0].outcome, 'retired');
  assert.equal(spent[1001], 80000);
  assert.equal(f.writes.length, 1);
});

test('a removed variety cannot prevent stopping purchases or silently widen the active list', async t => {
  const f = setup(t);
  f.policy.seedIds = [20001];
  await f.enable();
  const file = path.join(f.dir, 'game-actions', 'a.rare.json');
  const stored = JSON.parse(fs.readFileSync(file));
  stored.policy.seedIds = [999999999];
  fs.writeFileSync(file, JSON.stringify(stored));
  const { revision, policy } = await f.api.panel();
  await assert.rejects(f.api.configure({ revision, policy }), /种子/);
  const result = await f.api.configure({ revision, policy: { ...policy, enabled: false } });
  assert.equal(result.policy.enabled, false);
  assert.deepEqual(result.policy.seedIds, [999999999]);
  assert.equal(await f.make().tick(() => true), null);
  assert.deepEqual(f.writes, []);
});
