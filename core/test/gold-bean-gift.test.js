'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gold-bean-'));
process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { createGiftOpener, ITEM_ID } = require('../src/services/gold-bean-gift');

function setup() {
  const gift = { id: 101619, count: 3, uid: '9007199254740995' };
  const s = { now: 1, enabled: true, valid: true, reads: 0, writes: [], logs: [], account: 'one',
    items: [{ id: 101618, count: 2 }, { id: 101620, count: 2 }, gift] };
  s.tick = () => createGiftOpener({
    dir: s.dir, now: () => s.now, ownership: () => ({ account: s.account, valid: () => s.valid }),
    getBag: async () => {
      s.reads++;
      s.afterRead?.();
      return { item_bag: { items: s.items } };
    },
    useItem: async (...args) => {
      s.writes.push(args);
      if (s.error) throw s.error;
      return s.reply ?? { used_items: [{ ...gift, count: 1 }] };
    },
    report: (message, result) => s.logs.push(result),
  })(() => s.enabled);
  s.dir = fs.mkdtempSync(path.join(root, 'acct-'));
  return s;
}

test('only an explicit per-account switch allows opening the gold bean gift', () => {
  const store = require('../src/models/store');
  const change = value => store.applyConfigSnapshot({ automation: { gold_bean_gift: value } }, { accountId: 'first', persist: false });
  assert.equal(store.getAutomation('first').gold_bean_gift, false);
  for (const value of ['false', 'true', 1, true, false]) {
    change(value);
    assert.equal(store.getAutomation('first').gold_bean_gift, value === true);
    assert.equal(store.getAutomation('second').gold_bean_gift, false);
  }
});

test('skip disabled, diamond, seed and empty packs; use one fresh gold bean pack with exact UID', async () => {
  const s = setup();
  assert.equal(ITEM_ID, 101619);
  assert.equal(require('../src/config/gameConfig').getItemById(ITEM_ID).name, '金豆豆藏品礼包');
  s.enabled = false;
  await s.tick();
  assert.equal(s.reads, 0);
  s.enabled = true;
  await s.tick();
  await s.tick();
  assert.deepEqual(s.writes, [[101619, 1, '9007199254740995']]);
  assert.deepEqual(s.logs, ['ok']);
  s.items[2].count = 0;
  s.now += 60000;
  await s.tick();
  await s.tick();
  assert.equal(s.reads, 2);
  assert.equal(s.writes.length, 1);
});

test('recheck policy and connection after bag read, reject imprecise IDs', async () => {
  for (const key of ['enabled', 'valid', 'uid']) {
    const s = setup();
    s.afterRead = () => { if (key === 'uid') s.items[2].uid = Number.MAX_SAFE_INTEGER + 1; else s[key] = false; };
    await assert.rejects(s.tick(), /账号连接|库存无效/);
    assert.equal(s.writes.length, 0);
  }
});

test('unknown or mismatched use is held across service restarts and isolated per account', async () => {
  for (const fault of [{ error: new Error('timeout') }, { reply: { used_items: [{ id: 101618, count: 1 }] } },
    { reply: { used_items: [{ id: ITEM_ID, count: 1, uid: 2 }] } }, { reply: {} }]) {
    const s = Object.assign(setup(), fault);
    await s.tick();
    s.now += 86400000;
    s.error = s.reply = null;
    await s.tick();
    assert.equal(s.writes.length, 1);
    s.account = 'two';
    await s.tick();
    s.account = 'one';
    s.items[2].count--;
    s.now += 60000;
    await s.tick();
    assert.deepEqual(s.logs, ['pending', 'ok', 'checked']);
    s.now += 60000;
    await s.tick();
    assert.equal(s.writes.length, 3);
  }
});

test('a confirmed refusal backs off and an unsent action can retry', async () => {
  for (const [error, delay] of [[{ isServerBusinessError: true, serverErrorCode: 123 }, 1200000],
    [{ isLocalRequestRejection: true, outcome: 'not_sent' }, 60000]]) {
    const s = setup();
    s.error = error;
    await s.tick();
    s.now += delay - 1;
    delete s.error;
    await s.tick();
    assert.equal(s.writes.length, 1);
    s.now++;
    await s.tick();
    assert.equal(s.writes.length, 2);
    assert.deepEqual(s.logs.slice(-1), ['ok']);
  }
});

test('real inventory and Use codecs open only the verified pack without unlocking catalog actions', async t => {
  const { loadProto, types } = require('../src/utils/proto');
  await loadProto();
  const calls = [];
  const gift = { id: ITEM_ID, uid: '9007199254740995', count: 2 };
  const modules = ['../src/utils/network', '../src/services/warehouse'].map(require.resolve);
  const saved = modules.map(k => require.cache[k]);
  t.after(() => modules.forEach((k, i) => {
    if (saved[i]) require.cache[k] = saved[i];
    else delete require.cache[k];
  }));
  delete require.cache[modules[1]];
  require.cache[modules[0]] = { exports: {
    networkEvents: new (require('node:events').EventEmitter)(),
    getUserState: () => ({}),
    sendMsgAsync: async (service, method, data) => {
      assert.equal(service, 'gamepb.itempb.ItemService');
      calls.push(method);
      if (method === 'Bag') return { body: types.BagReply.encode({
        item_bag: { items: [{ ...gift, id: 101618 }, gift] },
      }).finish() };
      assert.equal(method, 'Use');
      const { item } = types.UseRequest.decode(data);
      assert.deepEqual([String(item.id), String(item.count), String(item.uid)], ['101619', '1', gift.uid]);
      return { body: types.UseReply.encode({ used_items: [item] }).finish() };
    },
  } };
  const warehouse = require('../src/services/warehouse');
  for (const id of [101618, 101619]) {
    const blocked = { code: 'BAG_ITEM_CATALOG_ONLY' };
    await assert.rejects(warehouse.useItem(id, 1, gift.uid, true), blocked);
    await assert.rejects(warehouse.batchUseItems([{ ...gift, itemId: id }]), blocked);
    await assert.rejects(warehouse.sellItems([{ ...gift, id }]), blocked);
  }
  const results = [];
  const tick = createGiftOpener({
    dir: root, now: () => 1, ownership: () => ({ account: 'test', valid: () => true }),
    getBag: require('../src/services/bag-reader').getBag,
    useItem: (_id, _count, uid) => warehouse.useGoldBeanGift(uid),
    report: (_, result) => results.push(result),
  });
  await tick(() => true);
  assert.deepEqual(calls, ['Bag', 'Use']);
  assert.deepEqual(results, ['ok']);
});
