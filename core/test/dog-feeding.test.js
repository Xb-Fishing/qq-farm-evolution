'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os'); const vm = require('node:vm');
const { createRequire } = require('node:module');
const prefix = path.resolve(fs.realpathSync(os.tmpdir()), 'farm-dog-feeding-');
assert.equal(path.dirname(prefix), fs.realpathSync(os.tmpdir()));
const root = fs.mkdtempSync(prefix); process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const proto = require('../src/utils/proto'); test.before(() => proto.loadProto());
const serviceRoot = path.resolve(__dirname, '../src/services');
function varint(input) { let n = BigInt(input); const bytes = []; do { const b = Number(n & 127n); n >>= 7n; bytes.push(b | (n ? 128 : 0)); } while (n); return bytes; }
function field(tag, n) { return [...varint(tag * 8), ...varint(n)]; }
const itemBytes = (id, amount) => Buffer.from([...field(1, id), ...field(2, amount)]);
function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'case-')); assert.equal(path.dirname(dir), root);
  const state = { remaining: 3600, capacity: 30 * 86400, activeDog: 2, count: 3, writes: [], reads: 0,
    bought: [], offers: 0, coupon: '33', goods: { goods_id: 1006, price: itemBytes(1002, 33),
      item_ids: [90004, 90005, 90006].map(id => itemBytes(id, 1)), enabled: true },
    unknown: false, lost: false, budget: false, enabled: false, paused: false, log: [], ws: {}, epoch: 1, now: Date.now() };
  const env = { ...process.env, FARM_SESSION_BUSINESS: '', FARM_ACCOUNT_ID: 'synthetic-dog', FARM_DATA_DIR: dir };
  const network = { getWs: () => state.ws, isConnected: () => true, getUserState: () => ({ gid: 910000, coupon: state.coupon }),
    sendMsgAsync: async (service, method, body) => {
      if (service === 'gamepb.mallpb.MallService') {
        const { types } = proto;
        if (method === 'GetMallListBySlotType') {
          assert.equal(types.GetMallListBySlotTypeRequest.decode(body).slot_type, 1);
          state.offers++;
          state.onList?.();
          const bytes = types.MallGoods.encode(state.goods).finish();
          return { body: types.GetMallListBySlotTypeResponse.encode({ goods_list: state.duplicate ? [bytes, bytes] : [bytes] }).finish() };
        }
        assert.equal(method, 'Purchase');
        if (state.buyBudget) throw Object.assign(new Error('budget'), { isGovernedRejection: true, governedReason: 'budget_friend' });
        const request = types.PurchaseRequest.decode(body);
        state.bought.push({ id: request.goods_id, count: request.count });
        if (state.buyRejected) throw Object.assign(new Error('refused'), { isServerBusinessError: true, serverErrorCode: 123 });
        if (!state.noDelivery) { state.count = 1; state.fullPack = true; state.coupon = '0'; }
        if (state.loginChanged) state.epoch++;
        if (state.buyLost) throw new Error('purchase response lost');
        return { body: types.PurchaseResponse.encode({ goods_id: state.mismatch ? 1005 : 1006, count: 1 }).finish() };
      }
      assert.equal(service, 'gamepb.dogpb.DogService');
      if (method === 'GetDogInfo') {
        state.reads++; if (state.onRead) state.onRead();
        // Independent bytes: tag2 selected dog, tag3 remaining seconds, tag4 capacity.
        const dog = Buffer.from([...field(1, 2), 18, 3, ...Buffer.from('Dog'), ...field(5, 1)]);
        return { body: Buffer.from([10, dog.length, ...dog, ...field(2, state.activeDog),
          ...(state.remaining ? field(3, state.remaining) : []), ...field(4, state.capacity)]) };
      }
      assert.equal(method, 'AddFood');
      if (state.budget) throw Object.assign(new Error('local budget'), { isGovernedRejection: true, governedReason: 'budget_friend' });
      if (state.rejectedBeforeSend) throw Object.assign(new Error('local pause'), { code: 'LOCAL_BUSINESS_PAUSED', pauseRemainMs: 2000 });
      const sent = proto.types.AddFoodRequest.decode(body);
      state.writes.push({ itemId: Number(sent.item_id), count: Number(sent.count) });
      if (state.notApplied) throw new Error('delivery unknown');
      state.remaining += { 90004: 86400, 90005: 259200, 90006: 432000 }[Number(sent.item_id)]; state.count--;
      if (state.swapAfterWrite) state.epoch++;
      if (state.lost) throw new Error('lost response');
      return { body: state.unknown ? Buffer.alloc(0) : proto.types.AddFoodReply.encode({ protect_time: state.remaining }).finish() };
    } };
  const warehouse = { getBag: async () => state.missingBag ? {} : proto.types.BagReply.decode(proto.types.BagReply.encode({ item_bag: { items: [
      ...(state.count ? [{ id: 90004, count: state.count }] : []),
      ...(state.fullPack ? [{ id: 90005, count: 1 }, { id: 90006, count: 1 }] : []),
    ] } }).finish()),
    getBagItems: value => value.item_bag.items, invalidatePanelBagCache() {} };
  let panel;
  const mocks = { '../utils/network': network, '../utils/proto': proto, './warehouse': warehouse,
    '../models/store': { getAutomation: id => { assert.equal(id, env.FARM_ACCOUNT_ID); return { dog_auto_feed: state.enabled, dog_auto_supply: state.supply }; }, getPauseRemainMs: () => state.paused ? 1000 : 0 },
    '../utils/utils': { toNum: Number, log: (...args) => state.log.push(args) }, './own-quiet-priority': { isActive: () => false },
    './dog-skill-gifts': { invalidatePanelDogInfoCache() {} },
    '../config/runtime-paths': { getDataDir: () => dir, getResourcePath: require('../src/config/runtime-paths').getResourcePath },
  };
  function load(name) {
    const file = path.join(serviceRoot, `${name}.js`); const mod = { exports: {} }; const native = createRequire(file);
    vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', 'exports', 'process', 'globalThis', 'Date'])(
      key => key === './game-panel-readonly' ? panel : Object.hasOwn(mocks, key) ? mocks[key] : native(key), mod, mod.exports, { env },
      { process: { env }, __farmSessionBridge: { readFacts: () => ({ game: { connectionEpoch: state.epoch, loginEpoch: 1 } }) } },
      class extends Date { static now() { return state.now; } });
    return mod.exports;
  }
  function loadCommerce() {
    mocks['./commerce-ledger'] = load('commerce-ledger');
    mocks['./bag-sale'] = load('bag-sale');
    mocks['./dog-feeding'] = load('dog-feeding');
    return load('manual-commerce');
  }
  mocks['./mall'] = load('mall');
  panel = load('game-panel-readonly');
  let serial = 0;
  return { state, panel, dir, reload: loadCommerce, manual: loadCommerce(),
    request: async () => ({ itemId: 90004, count: 1, operationId: `synthetic_dog_action_${++serial}`, quoteFingerprint: (await panel.getDogReadPanel()).foods[0].quoteFingerprint }) };
}
test('actual panel decoder and AddFood path confirm one food debit and exact guard time, including omitted expired protection', async () => {
  for (const remaining of [0, 3600]) {
    const f = fixture(); f.state.remaining = remaining;
    const before = await f.panel.getDogReadPanel();
    assert.equal(before.protectionKnown, true); assert.equal(before.protectionSeconds, remaining);
    assert.equal(before.capacitySeconds, 2592000); assert.equal(before.foods[0].durationSeconds, 86400);
    const result = await f.manual.guardedDogFeeding(await f.request());
    assert.equal(result.confirmed, true); assert.equal(result.remainingSeconds, remaining + 86400);
    assert.deepEqual(f.state.writes, [{ itemId: 90004, count: 1 }]);
    assert.equal(f.state.count, 2); assert.equal(f.state.log.length, 1);
  }
});
test('capacity, inactive dog, changed quote and invalid count are rejected before any food write', async () => {
  for (const kind of ['capacity', 'dog', 'quote', 'count']) {
    const f = fixture(); const request = await f.request();
    if (kind === 'capacity') f.state.remaining = f.state.capacity - 1;
    if (kind === 'dog') f.state.activeDog = 0;
    if (kind === 'quote') request.quoteFingerprint = '0'.repeat(64);
    if (kind === 'count') request.count = 2;
    await assert.rejects(f.manual.guardedDogFeeding(request));
    assert.equal(f.state.writes.length, 0); assert.equal(f.state.log.length, 0);
  }
});
test('lost or empty reply remains durably unknown and cannot be resent after service reload', async () => {
  for (const kind of ['lost', 'unknown']) {
    const f = fixture(); f.state[kind] = true;
    await assert.rejects(f.manual.guardedDogFeeding(await f.request()), { code: 'COMMERCE_UNKNOWN' });
    assert.equal(f.state.writes.length, 1); assert.equal(f.state.log.length, 0);
    f.state[kind] = false;
    await assert.rejects(f.reload().guardedDogFeeding(await f.request()), { code: 'COMMERCE_PENDING' });
    assert.equal(f.state.writes.length, 1);
  }
});
test('only a strict zero-send budget rejection releases the durable declaration', async () => {
  const f = fixture(); f.state.budget = true;
  await assert.rejects(f.manual.guardedDogFeeding(await f.request())); assert.equal(f.state.writes.length, 0);
  f.state.budget = false;
  assert.equal((await f.manual.guardedDogFeeding(await f.request())).confirmed, true);
  assert.equal(f.state.writes.length, 1);
});
test('automatic feeding is opt-in, honors pause and the six-hour threshold, and shares the single-item writer', async () => {
  const f = fixture(); await f.manual.runDogAutoFeeding(); assert.equal(f.state.reads, 0);
  f.state.enabled = true; f.state.paused = true;
  await f.manual.runDogAutoFeeding(); assert.equal(f.state.reads, 0);
  f.state.paused = false;
  f.state.remaining = 0;
  await f.manual.runDogAutoFeeding();
  assert.equal(f.state.writes.length, 1); const reads = f.state.reads;
  assert.equal(reads, 2, 'one fresh preflight and one readback');
  assert.equal(f.state.remaining, 86400);
  await f.manual.runDogAutoFeeding(); assert.equal(f.state.reads, reads); assert.equal(f.state.writes.length, 1);
  const fresh = f.reload(); await fresh.runDogAutoFeeding(); assert.equal(f.state.writes.length, 1, 'fresh state prevents another feed even across reload');
});

test('expired protection distinguishes empty inventory from an incomplete Bag reply and feeds when stock returns', async () => {
  const f = fixture();
  f.state.enabled = true; f.state.remaining = 0; f.state.count = 0; f.state.missingBag = true;
  assert.equal((await f.manual.runDogAutoFeeding()).reason, 'inventory_unknown');
  assert.equal(f.manual.getDogAutoFeedingAt(f.state.now), f.state.now + 60000);
  f.state.now += 60000;
  f.state.missingBag = false;
  assert.equal((await f.manual.runDogAutoFeeding()).reason, 'no_food');
  assert.equal(f.state.writes.length, 0);
  f.state.now = f.manual.getDogAutoFeedingAt(f.state.now);
  f.state.count = 1;
  assert.equal((await f.manual.runDogAutoFeeding()).confirmed, true);
  assert.deepEqual(f.state.writes, [{ itemId: 90004, count: 1 }]);
  assert.equal(f.state.count, 0);
  assert.deepEqual(f.state.log.map(row => row[2].event), ['dog_auto_feed_status', 'dog_auto_feed_status', 'activity_confirmed']);
});

test('expired protection recovers automatically when the first request was provably stopped before dispatch', async () => {
  const f = fixture();
  f.state.enabled = true; f.state.remaining = 0; f.state.rejectedBeforeSend = true;
  await assert.rejects(f.manual.runDogAutoFeeding(), { code: 'COMMERCE_PAUSED' });
  assert.equal(f.state.writes.length, 0);
  f.state.now += 60000;
  f.state.rejectedBeforeSend = false;
  assert.equal((await f.manual.runDogAutoFeeding()).confirmed, true);
  assert.equal(f.state.writes.length, 1);
});

test('automatic writer rechecks fresh protection inside the shared transaction before consuming', async () => {
  const f = fixture(); f.state.enabled = true; const request = await f.request();
  f.state.remaining = 7 * 3600; // another accepted feed need not change this selected food stack
  const result = await f.manual.guardedDogFeeding(request, { automatic: true });
  assert.equal(result.skipped, true); assert.equal(f.state.writes.length, 0); assert.equal(f.state.log.length, 0);
});
test('changed physical login after AddFood or during reconciliation keeps the declaration unknown', async () => {
  for (const phase of ['reply', 'reconciliation']) {
    const f = fixture();
    if (phase === 'reply') f.state.swapAfterWrite = true;
    else f.state.onRead = () => { if (f.state.writes.length) f.state.epoch++; };
    await assert.rejects(f.manual.guardedDogFeeding(await f.request()), { code: 'COMMERCE_UNKNOWN' });
    assert.equal(f.state.writes.length, 1); assert.equal(f.state.log.length, 0);
    f.state.swapAfterWrite = false; f.state.onRead = null;
    await assert.rejects(f.reload().guardedDogFeeding(await f.request()), { code: 'COMMERCE_PENDING' });
    assert.equal(f.state.writes.length, 1);
  }
});

test('自动喂狗丢失回执，重启后核验上次扣减，护卫再次归零时可补下一份', async () => {
  for (const mode of ['lost', 'read_budget', 'empty']) {
    const f = fixture();
    const s = f.state;
    Object.assign(s, { enabled: true, remaining: 0, lost: mode === 'lost', unknown: mode === 'empty' });
    if (mode === 'read_budget') s.onRead = () => {
      if (s.writes.length) throw Object.assign(new Error('read budget'), { isGovernedRejection: true, governedReason: 'budget_method' });
    };
    await assert.rejects(f.manual.runDogAutoFeeding(), { code: 'COMMERCE_UNKNOWN' });
    assert.equal(s.writes.length, 1);
    s.lost = false; s.unknown = false; s.onRead = null;
    s.now += 60000; s.remaining -= 60;
    const next = f.reload();
    assert.equal((await next.runDogAutoFeeding()).reason, 'feed_reconciled', mode);
    assert.equal(s.writes.length, 1);
    s.now += 86400000; s.remaining = 0;
    assert.equal((await next.runDogAutoFeeding()).confirmed, true);
    assert.equal(s.writes.length, 2);
    assert.equal(s.count, 1);
  }
});

test('旧版只保存摘要的狗粮记录经过完整周期后恢复，读取失败时保留原单', async () => {
  const f = fixture();
  const s = f.state;
  Object.assign(s, { enabled: true, remaining: 0, lost: true });
  await assert.rejects(f.manual.runDogAutoFeeding(), { code: 'COMMERCE_UNKNOWN' });
  const folder = path.join(f.dir, 'manual-commerce');
  const file = path.join(folder, fs.readdirSync(folder)[0]);
  const data = JSON.parse(fs.readFileSync(file));
  delete data.targets['bag:dog-feed'].dog;
  fs.writeFileSync(file, JSON.stringify(data));
  s.lost = false; s.remaining = 0; s.now += 6 * 86400000; s.missingBag = true;
  const next = f.reload();
  assert.equal((await next.runDogAutoFeeding()).reason, 'inventory_unknown');
  s.now += 60000; s.missingBag = false;
  assert.equal((await next.runDogAutoFeeding()).reason, 'feed_replanned');
  assert.equal(s.writes.length, 1);
  s.now += 60000;
  assert.equal((await next.runDogAutoFeeding()).confirmed, true);
  assert.equal(s.writes.length, 2);
});

test('护卫已归零且投喂请求没有到达时，分两次读回库存后重排，核对轮不投喂', async () => {
  const f = fixture();
  const s = f.state;
  Object.assign(s, { remaining: 0, enabled: true, notApplied: true });
  await assert.rejects(f.manual.runDogAutoFeeding(), { code: 'COMMERCE_UNKNOWN' });
  s.notApplied = false;
  s.now += 60000;
  assert.equal((await f.manual.runDogAutoFeeding()).reason, 'feed_rechecking');
  assert.equal(s.writes.length, 1);
  const next = f.reload();
  s.now += 60000;
  assert.equal((await next.runDogAutoFeeding()).reason, 'feed_replanned');
  assert.equal(s.writes.length, 1);
  s.now += 60000;
  assert.equal((await next.runDogAutoFeeding()).confirmed, true);
  assert.equal(s.writes.length, 2);
  assert.equal(s.count, 2);
});

test('核对期间上次投喂延迟到账时，只确认原单', async () => {
  const f = fixture();
  const s = f.state;
  Object.assign(s, { remaining: 0, enabled: true, notApplied: true });
  await assert.rejects(f.manual.runDogAutoFeeding(), { code: 'COMMERCE_UNKNOWN' });
  s.now += 60000;
  assert.equal((await f.manual.runDogAutoFeeding()).reason, 'feed_rechecking');
  s.now += 60000;
  Object.assign(s, { count: 2, remaining: 86300, notApplied: false });
  assert.equal((await f.reload().runDogAutoFeeding()).reason, 'feed_reconciled');
  assert.equal(s.writes.length, 1);
});

function depleted() {
  const f = fixture();
  Object.assign(f.state, { count: 0, remaining: 0, enabled: true, supply: true, now: Date.parse('2026-12-12T04:00:00Z') });
  return f;
}

test('补购仅在两项开关都开启且三种粮食确实耗尽时执行，下一轮才投喂，跨进程共享每日上限', async () => {
  const { manual, state, reload } = depleted();
  assert.equal((await manual.runDogAutoFeeding()).reason, 'supplied');
  assert.deepEqual(state.bought, [{ id: 1006, count: 1 }]);
  assert.equal(state.writes.length, 0);
  assert.equal(manual.getDogAutoFeedingAt(state.now), state.now + 5000);
  state.now += 5000;
  assert.equal((await manual.runDogAutoFeeding()).confirmed, true);
  assert.deepEqual(state.writes, [{ itemId: 90004, count: 1 }]);
  Object.assign(state, { remaining: 0, count: 0, fullPack: false, coupon: '99' });
  assert.equal((await reload().runDogAutoFeeding()).reason, 'supply_limit');
  assert.equal(state.bought.length, 1);
  state.now += 86400000;
  assert.equal((await reload().runDogAutoFeeding()).reason, 'supplied');
  assert.equal(state.bought.length, 2);
});

test('自动补购不猜测钱包、资格、限购、内容或价格，保护足够和跨日边界不下单', async () => {
  const cases = [
    { supply: false }, { supply: 'true' }, { enabled: false }, { activeDog: 0 }, { remaining: 21600 },
    { count: 1 }, { capacity: 80000 }, { paused: true }, { missingBag: true },
    { now: Date.parse('2026-12-12T15:59:50Z') }, { coupon: '32' }, { coupon: undefined }, { duplicate: true },
    ...[{ price: itemBytes(1002, 34) }, { price: itemBytes(1004, 1) }, { price: itemBytes(1002, 0) },
      { price: null }, { item_ids: [itemBytes(90004, 1)] }, { product_type: 0 }, { is_limited: true }, { is_free: true },
    ].map(goods => ({ goods })),
  ];
  for (const options of cases) {
    const f = depleted();
    if (options.goods) Object.assign(f.state.goods, options.goods);
    else Object.assign(f.state, options);
    await f.manual.runDogAutoFeeding();
    assert.deepEqual(f.state.bought, [], JSON.stringify(options));
  }
});

test('购买前最后复核库存、开关、连接和护卫状态，任一变化就取消', async () => {
  for (const change of [{ epoch: 2 }, { supply: false }, { enabled: false }, { paused: true }, { count: 1 },
    { remaining: 50000 }, { activeDog: 3 }, { missingBag: true }, { coupon: '30' }]) {
    const f = depleted();
    f.state.onList = () => Object.assign(f.state, change);
    await f.manual.runDogAutoFeeding();
    assert.equal(f.state.offers, 1);
    assert.equal(f.state.bought.length, 0);
  }
});

test('补购回执丢失、错单或连接切换不会重复扣费，重启按实际库存继续投喂', async () => {
  for (const mode of ['buyLost', 'mismatch', 'loginChanged']) {
    const { manual, state, reload } = depleted();
    state[mode] = true;
    await assert.rejects(manual.runDogAutoFeeding(), { code: 'COMMERCE_UNKNOWN' });
    assert.equal(state.bought.length, 1);
    assert.equal(state.writes.length, 0);
    state.now += 60000;
    assert.equal((await reload().runDogAutoFeeding()).confirmed, true);
    Object.assign(state, { remaining: 0, count: 0, fullPack: false, coupon: '99' });
    assert.equal((await reload().runDogAutoFeeding()).reason, 'supply_limit');
    assert.equal(state.bought.length, 1);
  }
});

test('只有确定未发出的补购会退还当天机会，明确拒绝和未到货都不重发', async () => {
  for (const mode of ['buyBudget', 'buyRejected', 'buyLost']) {
    const { manual, state, reload } = depleted();
    state[mode] = true;
    state.noDelivery = true;
    await assert.rejects(manual.runDogAutoFeeding());
    state[mode] = false;
    state.noDelivery = false;
    state.now += 60000;
    const result = await reload().runDogAutoFeeding();
    assert.equal(result.reason, { buyBudget: 'supplied', buyRejected: 'supply_limit', buyLost: 'supply_held' }[mode]);
    assert.equal(state.bought.length, 1);
  }
});

test('补购结果不明时，等足保障周期且两次确认护卫库存均归零，才为新一轮核价', async () => {
  for (const changed of [false, true]) {
    const { manual, state, reload } = depleted();
    Object.assign(state, { buyLost: true, noDelivery: true });
    await assert.rejects(manual.runDogAutoFeeding(), { code: 'COMMERCE_UNKNOWN' });
    assert.equal(state.log.at(-1)[2].reason, 'supply_unknown');
    Object.assign(state, { buyLost: false, noDelivery: false });
    if (changed) state.coupon = '50';
    state.now += 86400000 - 60000;
    assert.equal((await reload().runDogAutoFeeding()).reason, 'supply_held');
    state.now += 60000;
    if (changed) {
      assert.equal((await reload().runDogAutoFeeding()).reason, 'supply_held');
      state.now += 8 * 86400000;
    }
    assert.equal((await reload().runDogAutoFeeding()).reason, 'supply_rechecking');
    state.now += 60000;
    assert.equal((await reload().runDogAutoFeeding()).reason, 'supply_replanned');
    assert.equal(state.bought.length, 1);
    state.now += 60000;
    assert.equal((await reload().runDogAutoFeeding()).reason, 'supplied');
    assert.equal(state.bought.length, 2);
  }
});
