'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');
const testDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bag-sale-lock-test-'));
process.env.FARM_DATA_DIR = testDir;
process.env.FARM_LOG_DIR = path.join(testDir, 'logs');
test.after(() => fs.rmSync(testDir, { recursive: true, force: true }));
const config = require('../src/config/gameConfig');
const settings = require('../src/models/store');
const proto = require('../src/utils/proto');
const { types } = proto;
const uidA = '9007199254740993';
const uidB = '9007199254740995';
const uidC = '9007199254740997';
const lockError = () => Object.assign(new Error('fixture business rejection'), { isServerBusinessError: true, serverErrorCode: 1003005 });
const stock = (id, uid, count = '5', flags = {}) => ({ id, uid, count, ...flags });

function source(file) {
  return fs.readFileSync(file, 'utf8');
}
function evaluate(file, mocks, env, bridge, clock, platform) {
  const module = { exports: {} };
  const nativeRequire = createRequire(file);
  vm.compileFunction(source(file), ['require', 'module', 'exports', 'process', 'globalThis', 'Date'], { filename: file })(
    name => Object.hasOwn(mocks, name) ? mocks[name] : nativeRequire(name),
    module, module.exports, { env, platform }, bridge, clock,
  );
  return module.exports;
}
function fixture(t, bag, platform = process.platform) {
  const dir = fs.mkdtempSync(path.join(testDir, 'account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, FARM_ACCOUNT_ID: 'synthetic-bag', FARM_SESSION_BUSINESS: '', FARM_DATA_DIR: dir };
  const state = { bag, ws: {}, epoch: 1, loginEpoch: 1, now: 100_000, wallet: { gid: 91, gold: 100 }, enabled: true, calls: [], sells: [], logs: [], saleEvents: [], saleScopes: [] };
  const bridge = { __farmSessionBridge: { readFacts: () => ({ game: { connectionEpoch: state.epoch, loginEpoch: state.loginEpoch } }) } };
  const clock = class extends Date { static now() { return state.now; } };
  const network = {
    getWs: () => state.ws, isConnected: () => Boolean(state.ws), getUserState: () => state.wallet,
    networkEvents: new EventEmitter(),
    async sendMsgAsync(service, method, request, _timeout, options) {
      assert.equal(service, 'gamepb.itempb.ItemService');
      state.calls.push(method);
      if (method === 'Bag') {
        if (state.readGate) await state.readGate;
        const items = state.bag.map(row => Object.hasOwn(row, 'locked') ? { ...row, is_locked: row.locked } : row);
        return { body: types.BagReply.encode({ item_bag: { items } }).finish() };
      }
      assert.equal(method, 'Sell');
      state.saleScopes.push(options?.automaticFruitSaleScope);
      const { items } = types.SellRequest.decode(request);
      const wallet = state.wallet;
      state.sells.push(items.map(row => ({ id: Number(row.id), uid: String(row.uid), count: String(row.count) })));
      if (state.onSell) await state.onSell();
      if (state.badReply) return { body: Buffer.alloc(0) };
      if (!state.saleRewards) wallet.gold += 10;
      const soldItems = state.onlyProceeds ? [] : state.sellReplyUid === undefined
        ? items : items.map(item => ({ ...item, uid: state.sellReplyUid }));
      if (state.extraSaleRow) soldItems.push(state.extraSaleRow);
      return { body: types.SellReply.encode({ sell_items: soldItems, get_items: state.saleRewards || [{ id: 1001, count: 10 }] }).finish() };
    },
  };
  network.networkEvents.on('sell', event => state.saleEvents.push(event));
  const gameConfig = {
    ...config,
    getItemById(id) {
      const info = config.getItemById(id);
      if (state.changedPrice && Number(id) === 40525) return { ...info, ...state.changedPrice };
      // Exercise the material lease for an otherwise eligible synthetic quote.
      return state.materialGate && Number(id) === 40021 ? { ...info, sell_cond: null, sells: '1001:1' } : info;
    },
    getPlantByFruitId(id) {
      // Force a golden Plant mapping to exercise the explicit type-17 guard.
      return Number(id) === 1040530 ? { id: 530 } : config.getPlantByFruitId(id);
    },
  };
  const utils = require('../src/utils/utils');
  const record = (_tag, message, meta) => state.logs.push({ message, ...meta });
  const journalFs = Object.create(fs);
  journalFs.openSync = (file, flags, mode) => {
    if (platform === 'win32' && fs.existsSync(file) && fs.statSync(file).isDirectory())
      throw Object.assign(new Error('fixture: cannot flush directory'), { code: 'EPERM' });
    return fs.openSync(file, flags, mode);
  };
  journalFs.renameSync = (from, to) => {
    fs.renameSync(from, to);
    state.onJournalWrite?.();
  };
  const mocks = {
    'node:fs': journalFs,
    '../utils/network': network, '../utils/proto': proto,
    '../config/gameConfig': gameConfig, '../config/runtime-paths': { getDataDir: () => dir },
    '../models/store': {
      isAutomationOn: flag => flag === 'sell' && state.enabled,
      getPauseRemainMs: () => state.pause || 0,
      getSellFruitScope: () => {
        settings.applyConfigSnapshot({ automation: { sell_fruit_scope: state.scope } }, { accountId: 'synthetic-bag', persist: false });
        return settings.getSellFruitScope('synthetic-bag');
      },
    },
    '../utils/utils': { ...utils, getServerClockSnapshot: () => ({ serverTimeMs: state.serverTimeMs || 0 }), log: record, logWarn: record, sleep: async ms => { state.now += ms; } },
    './status': { updateStatusGold() {} }, './stats': { recordOperation() {} },
    './milk-tea-activity': { unreservedMilkTeaMaterials(items) {
      if (state.badMaterials) throw new Error('unreadable');
      return items.filter(row => row.uid !== state.reserved);
    }, withMilkTeaMaterialSale: async (_items, send) => {
      if (state.materialGate) await state.materialGate();
      return send();
    } },
  };
  function reload() {
    const scoped = { ...mocks };
    const load = name => evaluate(path.join(root, 'core/src/services', `${name}.js`), scoped, env, bridge, clock, platform);
    scoped['./commerce-ledger'] = load('commerce-ledger');
    scoped['./bag-sale'] = load('bag-sale');
    scoped['./bag-reader'] = load('bag-reader');
    const warehouse = load('warehouse');
    scoped['./warehouse'] = warehouse;
    scoped['./dog-feeding'] = load('dog-feeding');
    const manual = load('manual-commerce');
    return { warehouse, manual };
  }
  const services = reload();
  function claims(account = services.manual.commerceAccountKey()) {
    const file = path.join(dir, 'manual-commerce', `${account}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).targets : {};
  }
  return { state, reload, claims, ...services };
}

test.before(() => proto.loadProto());

test('the game wire lock flag survives Bag decoding, including explicit false and absence', () => {
  const decode = (flag) => {
    const item = Buffer.from([8, 194, 184, 2, 16, 5, 48, 42, ...flag]);
    return types.BagReply.decode(Buffer.concat([Buffer.from([10, item.length + 2, 10, item.length]), item])).item_bag.items[0];
  };
  const { bagItemQuote } = require('../src/services/manual-commerce');
  assert.equal(bagItemQuote(40002, [decode([72, 1])]).stacks[0].locked, true);
  assert.equal(Object.hasOwn(decode([]), 'is_locked'), false);
  const open = decode([72, 0]);
  assert.equal(Object.hasOwn(open, 'is_locked'), true);
  assert.equal(open.is_locked, false);
});

test('ordinary fruit sales skip a locked stack and confirm every eligible stack of the same fruit', async t => {
  const f = fixture(t, [stock(40002, uidA, '5', { is_locked: true }), stock(40002, uidB), stock(40002, uidC, '8')]);
  const detail = await f.warehouse.getBagDetail();
  assert.equal(detail.originalItems.find(row => row.uidDec === uidA).locked, true);
  await assert.rejects(f.manual.guardedBagSale({
    items: [stock(40002, uidA)], operationId: 'synthetic_manual_locked',
    quotes: { 40002: detail.items.find(row => row.id === 40002).saleQuoteFingerprint },
  }), { code: 'COMMERCE_STALE' });
  assert.equal(f.state.sells.length, 0);
  f.state.sellReplyUid = '0';
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[stock(40002, uidB)], [stock(40002, uidC, '8')]]);
  assert.deepEqual(f.claims(), {});
});

test('普通果实和好友获得的黑布林同时入包时，仅自动出售普通果实', async t => {
  const f = fixture(t, [stock(40017, uidA), stock(40002, uidB), stock(40017, uidC, '8', { mutant_types: [3] })]);
  const view = await f.warehouse.getBagDetail();
  assert.equal(view.items.find(item => item.id === 40017).sellable, false);
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[stock(40002, uidB)]]);
  assert.deepEqual(f.claims(), {});
});

test('a proven unsent manual sale releases the stack for a new manual confirmation', async t => {
  const f = fixture(t, [stock(40002, uidA)]);
  const detail = await f.warehouse.getBagDetail();
  const request = { items: [stock(40002, uidA)], operationId: 'synthetic_unsent_sale',
    quotes: { 40002: detail.items[0].saleQuoteFingerprint } };
  f.state.onSell = () => { throw Object.assign(new Error('fixture'), { isSessionAuthorityRejection: true }); };
  await assert.rejects(f.manual.guardedBagSale(request), { code: 'COMMERCE_PAUSED' });
  assert.deepEqual(f.claims(), {});
  f.state.onSell = null;
  await f.manual.guardedBagSale(request);
  assert.deepEqual(f.state.sells.at(-1), [stock(40002, uidA)]);
});

test('a Windows sale saves its declaration and receipt without flushing a directory handle', async t => {
  const f = fixture(t, [stock(40002, uidA)], 'win32');
  const detail = await f.warehouse.getBagDetail();
  const request = { items: [stock(40002, uidA)], operationId: 'windows_sale_fixture',
    quotes: { 40002: detail.items[0].saleQuoteFingerprint } };
  await f.manual.guardedBagSale(request);
  assert.equal((await f.reload().manual.guardedBagSale(request)).replayed, true);
  assert.equal(f.state.sells.length, 1);
  assert.deepEqual(f.claims(), {});
});

test('the bag sale route returns the worker rejection reason and leaves unexpected exceptions as server errors', async () => {
  const { registerAdminBagRoutes } = require('../src/controllers/admin-bag-routes');
  const { applyOperationErrorMeta } = require('../src/services/operation-error-meta');
  const handlers = {};
  let failure;
  registerAdminBagRoutes({ app: { get() {}, post(path, handler) { handlers[path] = handler; } },
    getAccountIdFromRequest: () => 'fixture', canAccessAccount: () => true,
    provider: { sellItems: async () => { throw failure; } },
    sendProviderError: (res, error) => res.status(500).json({ ok: false, error: error.message }),
  });
  for (const [meta, expected] of [[{ bagSaleCode: 'COMMERCE_QUOTE_CHANGED' }, 409],
    [{ bagSaleCode: 'COMMERCE_NOT_SELLABLE' }, 422], [{ bagSaleCode: 'COMMERCE_PERSIST' }, 503],
    [{ bagSaleCode: 'arbitrary' }, 500], [{ bagSaleCode: 'COMMERCE_BUSY', unknown: true }, 500]]) {
    failure = new Error('fixture sale reason');
    applyOperationErrorMeta(failure, meta);
    const res = { status(code) { this.code = code; return this; }, json(value) { this.body = value; } };
    await handlers['/api/bag/sell']({ body: { items: [stock(40002, uidA)] } }, res);
    assert.equal(res.code, expected);
    assert.equal(res.body.error, failure.message);
    assert.equal(res.body.code, expected === 500 ? undefined : meta.bagSaleCode);
  }
});

test('mixed exact lock rejection sends one batch and reuses the latest lock cooldown across fresh triggers', async (t) => {
  const f = fixture(t, [stock(40001, uidA), stock(40002, uidB)]);
  f.state.onSell = () => { if (f.state.sells.at(-1).some(row => row.uid === uidA)) throw lockError(); };
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells.map(rows => rows.map(row => row.uid)), [[uidA, uidB]], 'a lock reply must never fan out in the same round');
  assert.equal(f.state.logs.find(row => row.result === 'rejected').serverErrorCode, 1003005);
  assert.equal(f.claims()[`bag:40001:${uidA}`].autoSaleLock, 'mixed');
  const { warehouse } = f.reload();
  await warehouse.sellAllFruits();
  assert.equal(f.state.sells.length, 1);
  f.state.now += 60_000;
  // Use the new snapshot count in the bounded follow-up.
  f.state.bag[1].count = '9';
  await warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells.at(-1), [stock(40001, uidA)]);
  assert.equal(f.claims()[`bag:40001:${uidA}`].autoSaleLock, 'single');
  const sentBeforeCooldown = f.state.sells.length;
  await warehouse.sellAllFruits();
  assert.equal(f.state.sells.length, sentBeforeCooldown);
  f.state.now += 60_000;
  await warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells.at(-1), [stock(40002, uidB, '9')]);
  f.state.bag = [stock(40001, uidA), stock(40001, uidC)];
  await warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells.at(-1), [stock(40001, uidC)]);
  f.state.bag = [stock(40001, uidA, '7', { is_locked: false })];
  f.state.onSell = null;
  await warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells.at(-1), [stock(40001, uidA, '7')]);
  assert.deepEqual(f.claims(), {});
  assert.equal(f.state.calls.filter(method => method === 'Bag').length, 7);
});

test('unknown timeout or lock-shaped text stops the round and only protects exact affected targets after reload', async (t) => {
  for (const error of [new Error('fixture timeout'), Object.assign(new Error('code=1003005'), { serverErrorCode: 1003005 })]) {
    const f = fixture(t, [stock(40001, uidA), stock(40002, uidB)]);
    f.state.onSell = () => { throw error; };
    await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells.map(rows => rows.map(row => row.uid)), [[uidA, uidB]], 'an unknown result must never replay an in-flight target');
    assert.equal(f.state.logs.at(-1).result, 'unknown');
    assert.equal(f.claims()[`bag:40001:${uidA}`].status, 'declared');
    f.state.onSell = null;
    f.state.bag[0].count = '6';
    f.state.bag.push(stock(40001, uidC));
    const { warehouse, manual } = f.reload();
    await warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells.at(-1), [stock(40001, uidC)]);
    assert.equal(f.state.sells.length, 2);
    const quotes = { 40001: manual.quoteFingerprint(manual.bagItemQuote(40001, f.state.bag)) };
    await assert.rejects(manual.guardedBagSale({
      items: [stock(40001, uidA, '2')], quotes, operationId: 'synthetic_unknown_sale',
    }), { code: 'COMMERCE_PENDING' });
    assert.equal(f.state.sells.length, 2);
  }
});

test('automatic sale skips decoded locks and protected materials and retains exact UID and count', async (t) => {
  const f = fixture(t, [stock(40001, uidA, '8', { locked: true }), stock(40001, uidB, '9007199254740995'),
    stock(40002, uidC, '3', { is_locked: true }), stock(40529, '45'), stock(7001, '46'), stock(1040530, '47')]);
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.calls, ['Bag', 'Sell']);
  assert.deepEqual(f.state.sells, [[stock(40001, uidB, '9007199254740995')]]);
  assert.equal(f.state.logs.at(-1).event, 'sell_success');
});

test('the automatic entry coalesces two calls and fences account and connection changes across a Bag read', async (t) => {
  for (const change of [undefined, 'gid', 'socket', 'epoch']) {
    const f = fixture(t, [stock(40001, uidA)]);
    let release;
    f.state.readGate = new Promise(resolve => { release = resolve; });
    const first = f.warehouse.sellAllFruits();
    const second = f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.calls, ['Bag']);
    await assert.rejects(f.manual.guardedBagSale({
      items: [stock(40001, uidA)], operationId: 'synthetic_busy_sale',
      quotes: { 40001: f.manual.quoteFingerprint(f.manual.bagItemQuote(40001, f.state.bag)) },
    }), { code: 'COMMERCE_BUSY' });
    if (change === 'gid') f.state.wallet.gid++;
    if (change === 'socket') f.state.ws = {};
    if (change === 'epoch') f.state.epoch++;
    release();
    await Promise.all([first, second]);
    assert.deepEqual(f.state.calls, change ? ['Bag'] : ['Bag', 'Sell']);
  }
});

test('a late automatic Sell reply cannot clear the new panel cache or settle the old declaration', async (t) => {
  for (const change of ['account', 'socket', 'connection epoch', 'login epoch']) {
    const f = fixture(t, [stock(40001, uidA)]);
    const oldAccount = f.manual.commerceAccountKey();
    let sent;
    const requestSent = new Promise(resolve => { sent = resolve; });
    let release;
    const replyPending = new Promise(resolve => { release = resolve; });
    f.state.onSell = () => {
      sent();
      return replyPending;
    };
    const selling = f.warehouse.sellAllFruits();
    await requestSent;

    if (change === 'account') f.state.wallet = { gid: 92, gold: 200 };
    if (change === 'socket') f.state.ws = {};
    if (change === 'connection epoch') f.state.epoch++;
    if (change === 'login epoch') f.state.loginEpoch++;
    f.state.bag = [stock(40002, uidB, '7')];
    const freshBag = await f.warehouse.getBagForPanel();
    release();
    await selling;

    assert.equal(await f.warehouse.getBagForPanel(), freshBag, change);
    assert.equal(f.claims(oldAccount)[`bag:40001:${uidA}`]?.status, 'declared', change);
    assert.deepEqual(f.state.calls, ['Bag', 'Sell', 'Bag'], change);
    assert.equal(f.state.logs.some(row => row.event === 'sell_success'), false, change);
  }
});

test('broad business denial, empty reply and a zero-send quiet pause stop the round with distinct outcomes', async (t) => {
  for (const kind of ['denied', 'empty', 'paused']) {
    const f = fixture(t, [stock(40001, uidA), stock(40001, uidB)]);
    if (kind === 'empty') f.state.badReply = true;
    else if (kind === 'paused') f.state.onSell = () => { throw Object.assign(new Error('fixture pause'), {
      code: 'LOCAL_BUSINESS_PAUSED', pauseRemainMs: 1000,
    }); };
    else f.state.onSell = () => { throw Object.assign(lockError(), { serverErrorCode: 1001001 }); };
    await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells, [[stock(40001, uidA)]]);
    assert.equal(f.state.logs.at(-1).result, { denied: 'rejected', empty: 'unknown', paused: 'paused' }[kind]);
    if (kind === 'empty') assert.equal(f.claims()[`bag:40001:${uidA}`].status, 'declared');
    else assert.deepEqual(f.claims(), {});
  }
});

test('a malformed Sell reply UID keeps its whole stack unconfirmed and does not block another UID', async (t) => {
  const f = fixture(t, [stock(40001, uidA), stock(40001, uidB)]);
  f.state.sellReplyUid = '-1';
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[stock(40001, uidA)]]);
  assert.equal(f.state.logs.at(-1).result, 'unknown');
  assert.equal(f.claims()[`bag:40001:${uidA}`].status, 'declared');

  f.state.sellReplyUid = '0';
  await f.reload().warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[stock(40001, uidA)], [stock(40001, uidB)]]);
  assert.equal(f.state.logs.at(-1).event, 'sell_success');
  assert.deepEqual(Object.keys(f.claims()), [`bag:40001:${uidA}`]);
});

test('a proven zero-send follow-up preserves the original mixed-lock recovery boundary', async (t) => {
  const f = fixture(t, [stock(40001, uidA), stock(40002, uidB)]);
  f.state.onSell = () => { throw lockError(); };
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[stock(40001, uidA), stock(40002, uidB)]]);
  f.state.now += 60_000;
  f.state.onSell = () => {
    throw Object.assign(new Error('fixture budget'), { isGovernedRejection: true, governedReason: 'budget_total' });
  };
  await f.warehouse.sellAllFruits();
  assert.equal(f.claims()[`bag:40001:${uidA}`].autoSaleLock, 'mixed');
  f.state.onSell = null;
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells.map(rows => rows.map(row => row.uid)), [[uidA, uidB], [uidA], [uidA]]);
});

test('a pre-send authority refusal permits a later healthy attempt at the same stack', async (t) => {
  const f = fixture(t, [stock(40001, uidA)]);
  f.state.onSell = () => {
    throw Object.assign(new Error('fixture authority check'), { isSessionAuthorityRejection: true });
  };
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.claims(), {});
  assert.equal(f.state.logs.at(-1).result, 'paused');
  f.state.onSell = null;
  await f.reload().warehouse.sellAllFruits();
  assert.equal(f.state.sells.length, 2);
  assert.equal(f.state.logs.at(-1).event, 'sell_success');
});

test('an extra sale row leaves the matching stack unconfirmed even when its UID was omitted', async (t) => {
  const f = fixture(t, [stock(40001, uidA)]);
  f.state.sellReplyUid = '0';
  f.state.extraSaleRow = stock(40001, uidB);
  await f.warehouse.sellAllFruits();
  assert.equal(f.claims()[`bag:40001:${uidA}`].status, 'declared');
  assert.equal(f.state.logs.at(-1).result, 'unknown');
});

test('confirmed manual golden sale uses the gold-bean quote and the existing exact Sell request', async (t) => {
  const f = fixture(t, [stock(1040530, uidA, '4')]);
  const quote = f.manual.bagItemQuote(1040530, f.state.bag);
  assert.deepEqual([quote.sellable, quote.priceId, quote.price], [true, 1005, '6']);
  const request = {
    items: [stock(1040530, uidA, '2')], operationId: 'synthetic_golden_sale',
    quotes: { 1040530: f.manual.quoteFingerprint(quote) },
  };
  f.state.bag[0].locked = true;
  await assert.rejects(f.manual.guardedBagSale(request), { code: 'COMMERCE_QUOTE_CHANGED' });
  assert.equal(f.state.sells.length, 0);
  f.state.bag[0].locked = false;
  await f.manual.guardedBagSale(request);
  assert.deepEqual(f.state.sells, [[stock(1040530, uidA, '2')]]);
});

test('golden crop variants stay out of automation while an ordinary type-17 fruit remains eligible', async (t) => {
  const gold = [1040046, 204003, 204005, 204007, 204009];
  const f = fixture(t, [...gold.map(id => stock(id, uidA, '2')), stock(46109, uidB, '2')]);
  const detail = await f.warehouse.getBagDetail();
  for (const id of gold) assert.equal(detail.items.find(row => row.id === id)?.goldenFruit, true, String(id));
  assert.equal(detail.items.find(row => row.id === 46109)?.goldenFruit, undefined);
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[stock(46109, uidB, '2')]]);
});

test('late manual Sell replies cannot clear a replacement account panel cache', async (t) => {
  for (const [outcome, errorCode, claimStatus] of [
    ['confirmed', null, undefined],
    ['rejected', 'COMMERCE_REJECTED', 'rejected'],
    ['unconfirmed', 'COMMERCE_UNKNOWN', 'declared'],
  ]) {
    const f = fixture(t, [stock(1040530, uidA, '4')]);
    const oldAccount = f.manual.commerceAccountKey();
    let sent;
    const requestSent = new Promise(resolve => { sent = resolve; });
    let release;
    const replyPending = new Promise(resolve => { release = resolve; });
    f.state.onSell = async () => {
      sent();
      await replyPending;
      if (outcome === 'rejected') throw lockError();
    };
    f.state.badReply = outcome === 'unconfirmed';
    const selling = f.manual.guardedBagSale({
      items: [stock(1040530, uidA, '2')],
      operationId: 'synthetic_late_manual_sale',
      quotes: { 1040530: f.manual.quoteFingerprint(f.manual.bagItemQuote(1040530, f.state.bag)) },
    });
    const settled = errorCode ? assert.rejects(selling, { code: errorCode }) : selling;
    await requestSent;

    f.state.wallet = { gid: 92, gold: 200 };
    f.state.bag = [stock(40002, uidB, '7')];
    const freshBag = await f.warehouse.getBagForPanel();
    release();
    await settled;

    assert.equal(await f.warehouse.getBagForPanel(), freshBag, outcome);
    assert.equal(f.claims(oldAccount)[`bag:1040530:${uidA}`]?.status, claimStatus, outcome);
    assert.deepEqual(f.state.calls, ['Bag', 'Sell', 'Bag'], outcome);
  }
});

test('巨大水牛奶 uses the pinned RGBA image in the actual ranch item DTO and has no Bag commerce action', async (t) => {
  const { itemDto } = require('../src/services/ranch-model');
  const f = fixture(t, [stock(1075006, '88')]);
  const dto = itemDto({ id: '1075006', count: 3 });
  assert.deepEqual(dto, { id: '1075006', count: '3', name: '巨大水牛奶', image: '/game-config/seed_images_named/1075006_official.png' });
  const pathFromConfig = path.join(root, 'core/src/gameConfig', dto.image.slice('/game-config/'.length));
  const bytes = fs.readFileSync(pathFromConfig);
  const { reviewedResources } = require('../src/gameConfig/seed_images_named/event-seed-sources.json');
  const proof = reviewedResources.find(row => row.itemId === 1075006);
  assert.equal(proof.sourceCommit, '0fd48cc0e64f412d8a9540f5cadfec34b06b92f2');
  assert.equal(`${proof.resourceBundle}/${proof.resourcePath}`, 'animal/texture/1075006/spriteFrame');
  assert.equal(proof.gitBlob, '713d465c5c68b55f48efc63117272be583aada11');
  assert.equal(crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), proof.gitBlob);
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), proof.sha256);
  assert.equal(proof.sha256, '737e46aff0da3e1f27167169ad86df8d59f83526167f7d24db022f4f2d118d95');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20), bytes[24], bytes[25]], [proof.width, proof.height, 8, 6]);
  assert.deepEqual([proof.width, proof.height], [100, 100]);
  const detail = await f.warehouse.getBagDetail();
  assert.deepEqual(detail.items.map(({ itemType, sellable, usable }) => [itemType, sellable, usable]), [[107, false, false]]);
  const express = require('express');
  const app = express();
  app.use('/game-config', express.static(path.join(root, 'core/src/gameConfig')));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const http = require('node:http');
  const { response, body } = await new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port: server.address().port, path: dto.image }, (response) => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ response, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'image/png');
  assert.deepEqual(body, bytes);
});

test('the existing seed mapping and exact dedicated icons and phase sprites resolve in farm and ranch entries', () => {
  const { itemDto } = require('../src/services/ranch-model');
  const { reviewedResources, phaseEntries } = require('../src/gameConfig/seed_images_named/event-seed-sources.json');
  function assertImage(image, proof) {
    const bytes = fs.readFileSync(path.join(root, 'core/src/gameConfig', image.slice('/game-config/'.length)));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), proof.sha256);
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [proof.width, proof.height]);
  }
  for (const id of [1065003, 1065006, 1065010, 2065003]) {
    const dto = itemDto({ id, count: 1 });
    assertImage(dto.image, reviewedResources.find(row => row.itemId === id));
  }
  const seed = config.getPlantBySeedId(20307);
  assert.deepEqual([seed.id, seed.size, seed.fruit.id], [1020307, 1, 40307]);
  assertImage(config.getSeedImageBySeedId(20307), reviewedResources.find(row => row.itemId === 20307));
  for (let phase = 2; phase <= 6; phase++) {
    const normal = config.getPlantImageByPhase(seed.id, phase);
    const golden = config.getMutantPlantImageByPhase(seed.id, [5], phase);
    assertImage(normal, phaseEntries.find(row => row.file === `plant_images/Crop_307/${phase}.png`));
    assertImage(golden, phaseEntries.find(row => row.file === `plant_images/gold/Crop_307/${phase}.png`));
  }
});

function mountBagPanel() {
  const file = path.join(root, 'web/src/components/BagPanel.vue');
  const webRequire = createRequire(path.join(root, 'web/package.json'));
  const vue = webRequire('vue');
  const ts = webRequire('typescript');
  const { compileScript, parse } = webRequire('vue/compiler-sfc');
  const { descriptor, errors } = parse(source(file), { filename: file });
  assert.deepEqual(errors, []);
  const { content } = compileScript(descriptor, { id: 'fixture-bag-panel' });
  const script = ts.transpileModule(content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const quantityPath = path.join(root, 'web/src/utils/commerce-quantity.ts');
  const quantity = { exports: {} };
  vm.compileFunction(ts.transpileModule(source(quantityPath, false), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    ['exports'])(quantity.exports);

  const p = {
    items: vue.ref([]), originalItems: vue.ref([]), currentAccountId: vue.ref('first'),
    currentAccount: vue.ref({ running: true }), calls: [], toasts: [],
  };
  const recordToast = message => p.toasts.push(message);
  const bag = {
    items: p.items, originalItems: p.originalItems, loading: vue.ref(false),
    fetchBag: async account => { p.calls.push(['refresh', account]); },
    clearBag() { p.items.value = []; p.originalItems.value = []; },
    async sellItems(...args) { p.calls.push(['sell', ...args]); return p.sellGate ?? { ok: true }; },
  };
  const dependencies = {
    vue, pinia: { storeToRefs: store => store }, '@vueuse/core': { useIntervalFn() {} },
    '@/components/ConfirmModal.vue': {}, '@/components/shop/PurchaseQuantityModal.vue': {},
    '@/stores/account': { useAccountStore: () => ({ currentAccountId: p.currentAccountId, currentAccount: p.currentAccount }) },
    '@/stores/bag': { useBagStore: () => bag },
    '@/stores/status': { useStatusStore: () => ({ realtimeConnected: vue.ref(true), clearAccountScopedData() {} }) },
    '@/stores/toast': { useToastStore: () => ({ warning: recordToast, success: recordToast, error: recordToast }) },
    '@/utils/commerce-quantity': quantity.exports,
  };
  const module = { exports: {} };
  vm.compileFunction(script, ['require', 'exports'], { filename: file })(name => {
    assert.ok(Object.hasOwn(dependencies, name), name);
    return dependencies[name];
  }, module.exports);
  const renderer = vue.createRenderer({ insert() {}, remove() {}, createComment: () => ({}) });
  const app = renderer.createApp({ ...module.exports.default, render: () => null });
  app.mount({});
  return { ...p, panel: app._instance.setupState, gateSale: gate => { p.sellGate = gate; }, unmount: () => app.unmount() };
}

test('BagPanel makes ordinary and golden confirmations from exact unlocked stacks in the selected category', async () => {
  const f = mountBagPanel();
  try {
    const { panel } = f;
    f.items.value = [
      { id: 40001, category: 'fruit', itemType: 4, count: 18, name: '普通', priceDec: '7', priceUnit: '金', sellable: true, saleQuoteFingerprint: 'ordinary' },
      { id: 40002, itemType: 6, count: 9, name: '兼容果实', sellable: true, saleQuoteFingerprint: 'all-locked' },
      { id: 1040530, category: 'fruit', itemType: 17, goldenFruit: true, count: 14, name: '黄金', priceDec: '6', priceUnit: '金豆豆', sellable: true, saleQuoteFingerprint: 'gold-price' },
    ];
    f.originalItems.value = [
      { ...stock(40001, uidA, '8'), locked: true }, stock(40001, uidB, '10'),
      { ...stock(40002, uidA, '9'), is_locked: true }, { ...stock(1040530, uidA, '11'), is_locked: true },
      stock(1040530, uidC, '9007199254740995'),
    ];
    assert.deepEqual(panel.filteredItems.map(row => row.id), [40001, 40002]);
    panel.toggleBatchMode();
    panel.selectAllSellable();
    assert.equal(panel.selectedSellableCount, 1);
    panel.handleBatchSellClick();
    assert.match(panel.confirmModal.message, /70 金/);
    assert.deepEqual(panel.confirmModal.selectedItems, [stock(40001, uidB, '10')]);
    assert.equal(f.calls.filter(([type]) => type === 'sell').length, 0);
    panel.handleCancel();
    await panel.handleConfirm();
    assert.equal(f.calls.filter(([type]) => type === 'sell').length, 0);
    panel.handleBatchSellClick();

    panel.selectedCategory = 'goldenFruit';
    assert.equal(panel.confirmModal.show, false);
    assert.equal(panel.selectedSellableCount, 0);
    await panel.handleConfirm();
    assert.deepEqual(panel.filteredItems.map(row => row.id), [1040530]);
    panel.handleSellClick(panel.filteredItems[0]);
    assert.equal(panel.saleSelection.stock, '9007199254740995');
    assert.equal(panel.saleSelection.item.priceDec, '6');
    await panel.confirmSale('9007199254740993');
    const sale = f.calls.find(([type]) => type === 'sell');
    assert.deepEqual(sale.slice(0, 3), ['sell', 'first', [stock(1040530, uidC, '9007199254740993')]]);
    assert.deepEqual(sale[3].quotes, { 1040530: 'gold-price' });
    assert.deepEqual(f.calls.at(-1), ['refresh', 'first']);

    panel.handleSellClick(panel.filteredItems[0]);
    f.items.value[2].saleQuoteFingerprint = 'new-gold-price';
    await panel.confirmSale('1');
    assert.equal(panel.saleSelection, null);
    assert.equal(f.calls.filter(([type]) => type === 'sell').length, 1);

    panel.handleSellClick(panel.filteredItems[0]);
    f.currentAccountId.value = 'second';
    assert.equal(panel.saleSelection, null);
    assert.deepEqual(panel.filteredItems, []);
    await panel.confirmSale('1');
    assert.equal(f.calls.filter(([type]) => type === 'sell').length, 1);
    assert.deepEqual(f.calls.at(-1), ['refresh', 'second']);
  } finally {
    f.unmount();
  }
});

test('BagPanel ignores an already-submitted confirmation response after unmount', async () => {
  const f = mountBagPanel();
  f.items.value = [{ id: 40001, category: 'fruit', itemType: 4, name: '普通', priceDec: '3', sellable: true, saleQuoteFingerprint: 'ordinary' }];
  f.originalItems.value = [stock(40001, uidA)];
  let respond;
  f.panel.handleSellClick(f.items.value[0]);
  const gate = new Promise(resolve => { respond = resolve; });
  f.gateSale(gate);
  const pending = f.panel.confirmSale('1');
  assert.equal(f.calls.filter(([type]) => type === 'sell').length, 1);
  f.unmount();
  respond({ ok: true });
  await pending;
  assert.equal(f.panel.saleSelection, null);
  assert.deepEqual(f.toasts, []);
  assert.equal(f.calls.filter(([type]) => type === 'refresh').length, 1);
});

test('automatic scope selects exact real-catalog stacks and displays receipt gold beans as gold beans', async t => {
  const normal = stock(40001, uidA, '8');
  const golden = stock(1040525, uidB, '9007199254740995');
  assert.equal(config.getPlantByFruitId(golden.id), undefined, 'golden eligibility uses the registered item and quote');
  for (const [scope, expected] of [[undefined, [normal]], ['invalid', [normal]], ['normal', [normal]],
    ['golden', [golden]], ['both', [normal, golden]]]) {
    const f = fixture(t, [normal, golden,
      stock(1046038, '1', '5', { locked: true }), stock(1040530, '2', '5', { locked: true }),
      stock(1040526, '3'), stock(1040526, '3'),
      stock(1049999, '4'), stock(204003, '5'), stock(204005, '6'), stock(7001, '7'),
      stock(40529, '8'), stock(204011, '9'), stock(1032, '10')]);
    f.state.scope = scope;
    const includesGolden = expected.includes(golden);
    const includesOrdinary = expected.includes(normal);
    f.state.saleRewards = [
      ...(includesOrdinary ? [{ id: 1001, count: 17 }] : []),
      ...(includesGolden ? [{ id: 1005, count: '9007199254740993' }, { id: 1005, count: 7 }] : []),
    ];
    await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells, [expected], String(scope));
    assert.deepEqual(f.state.calls, ['Bag', 'Sell'], String(scope));
    assert.deepEqual(f.state.saleScopes, [scope === 'golden' || scope === 'both' ? scope : 'normal']);
    const log = f.state.logs.at(-1);
    assert.equal(log.event, 'sell_success');
    assert.equal(log.gold, includesOrdinary ? 17 : 0);
    assert.equal(f.state.wallet.gold, includesOrdinary ? 117 : 100);
    if (includesGolden) {
      const today = require('../src/services/automation-observability').actionFromLog(log.message, log);
      assert.match(today.message, /9007199254741000 金豆豆/);
      assert.equal(f.state.saleEvents[0].goldBean, '9007199254741000');
      assert.equal(f.state.saleEvents[0].gold, includesOrdinary ? 17 : 0);
    }
  }
});

test('automatic sale abandons an outdated Bag or material wait without claiming unsent stacks', async t => {
  for (const [change, gate] of [[{ scope: 'both' }, 'read'], [{ enabled: false }, 'read'],
    [{ scope: 'golden' }, 'material'], [{ pause: 5000 }, 'material'], [{ ws: {} }, 'material']]) {
    const f = fixture(t, [stock(40021, uidA), stock(1040530, uidB)]);
    f.state.scope = gate === 'material' ? 'both' : 'normal';
    let release;
    let started;
    const pending = new Promise(resolve => { release = resolve; });
    const materialStarted = new Promise(resolve => { started = resolve; });
    if (gate === 'read') f.state.readGate = pending;
    else f.state.materialGate = () => { started(); return pending; };
    const selling = f.warehouse.sellAllFruits();
    if (gate === 'material') await Promise.race([materialStarted, selling.then(() => assert.fail('expected the material guard to wait'))]);
    Object.assign(f.state, change);
    release();
    await selling;
    assert.deepEqual(f.state.calls, ['Bag']);
    assert.deepEqual(f.claims(), {});
  }
});

test('an in-flight Sell can settle but a changed scope cancels its later batches', async t => {
  const first = stock(1040530, uidA);
  const second = stock(1040530, uidB);
  const f = fixture(t, [first, second]);
  f.state.scope = 'both';
  f.state.saleRewards = [{ id: 1005, count: 5 }];
  f.state.onSell = () => { f.state.scope = 'golden'; };
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[first]]);
  assert.deepEqual(f.state.calls, ['Bag', 'Sell']);
  assert.deepEqual(f.claims(), {});
});

test('golden sell_items confirmation records the operation even without a currency receipt', async t => {
  const f = fixture(t, [stock(1040530, uidA)]);
  f.state.scope = 'golden';
  f.state.saleRewards = [];
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.calls, ['Bag', 'Sell']);
  assert.equal(f.state.wallet.gold, 100);
  const log = f.state.logs.at(-1);
  const today = require('../src/services/automation-observability').actionFromLog(log.message, log);
  assert.match(today.message, /金豆豆收益待确认/);

  const worker = source(path.join(root, 'core/src/core/worker.js'));
  const start = worker.indexOf('function bindWorkerReadyEvents() {');
  const end = worker.indexOf('    // 收获后自动出售', start);
  assert.ok(start >= 0 && end > start);
  const networkEvents = new EventEmitter();
  const operations = [];
  const bind = vm.compileFunction(`let onSellGain; ${worker.slice(start, end)}}\nbindWorkerReadyEvents();`, ['networkEvents', 'recordOperation']);
  bind(networkEvents, (...args) => operations.push(args));
  networkEvents.emit('sell', f.state.saleEvents[0]);
  networkEvents.emit('sell', { gold: 0, count: 2 });
  assert.deepEqual(operations, [['sell', 5]]);
});

test('a range change at the guarded write boundary releases the proven-unsent declaration', async t => {
  const f = fixture(t, [stock(1040530, uidA)]);
  f.state.scope = 'golden';
  f.state.onJournalWrite = () => { f.state.scope = 'normal'; };
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.calls, ['Bag']);
  assert.deepEqual(f.claims(), {});
  f.state.onJournalWrite = null;
  f.state.scope = 'golden';
  f.state.saleRewards = [{ id: 1005, count: 5 }];
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[stock(1040530, uidA)]]);
});

test('背包面板切换玩家、连接和登录代次时必须抛弃旧余额，不能把旧请求留给新面板', async t => {
  for (const change of ['owner', 'socket', 'connection', 'login']) {
    const f = fixture(t, [stock(40001, uidA)]);
    const old = await f.warehouse.getBagForPanel();
    const move = () => {
      if (change === 'owner') f.state.wallet.gid++;
      if (change === 'socket') f.state.ws = {};
      if (change === 'connection') f.state.epoch++;
      if (change === 'login') f.state.loginEpoch++;
    };
    move();
    f.state.bag = [stock(40002, uidB)];
    const now = await f.warehouse.getBagForPanel();
    assert.notEqual(now, old, change);
    assert.equal(Number(f.warehouse.getBagItems(now)[0].id), 40002);
    f.warehouse.invalidatePanelBagCache();
    let release;
    f.state.readGate = new Promise(resolve => { release = resolve; });
    const prior = f.warehouse.getBagForPanel();
    await Promise.resolve();
    move();
    f.state.readGate = null;
    f.state.bag = [stock(40003, uidC)];
    const after = await f.warehouse.getBagForPanel();
    release();
    await assert.rejects(prior, /账号连接已变更/);
    assert.equal(await f.warehouse.getBagForPanel(), after);
    assert.equal(f.state.calls.length, 4);
  }
});

test('a sale receipt cannot overwrite a newer live balance or count unrelated income', async t => {
  for (const liveGold of [0, 60, 117, 195]) {
    const f = fixture(t, [stock(40001, uidA, '8')]);
    f.state.saleRewards = [{ id: 1001, count: 17 }];
    f.state.onSell = () => { f.state.wallet.gold = liveGold; };
    await f.warehouse.sellAllFruits();
    assert.equal(f.state.wallet.gold, liveGold);
    assert.equal(f.state.saleEvents.length, 1);
    assert.equal(f.state.saleEvents[0].gold, 17);
    assert.deepEqual(f.state.calls, ['Bag', 'Sell']);
  }
});

const materialSaleStart = Date.parse('2026-11-17T00:00:00+08:00');
const forestPrices = new Map([[40525, 5000], [40526, 5000], [40527, 5000], [40528, 5000], [40021, 5000],
  [41435, 10000], [40529, 10000], [49005, 50000]]);

test('奶茶营业、结算和最后一秒均保留果实，服务器确认关店后按活动外金币价出售', async t => {
  const stacks = [...forestPrices.keys()].map((id, i) => stock(id, String(BigInt(uidA) + BigInt(i))));
  for (const time of [undefined, Date.parse('2026-11-14T19:00:00+08:00'), Date.parse('2026-11-15T00:00:00+08:00'),
    materialSaleStart - 1, materialSaleStart]) {
    const f = fixture(t, stacks);
    f.state.serverTimeMs = time;
    const allowed = time === materialSaleStart;
    const { items } = await f.warehouse.getBagDetail();
    assert.equal(items.length, 8);
    for (const item of items) {
      assert.equal(item.sellable, allowed);
      assert.equal(item.priceId, allowed ? 1001 : 0);
      assert.equal(item.priceDec, String(allowed ? forestPrices.get(item.id) : 0));
      if (allowed) assert.equal(item.price, forestPrices.get(item.id));
    }
    await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells.flat(), allowed ? stacks : []);
    assert.deepEqual(f.claims(), {});
  }
});

test('森野材料的资格、范围、预留和锁逐堆复核，黄金芽按普通果实出售', async t => {
  const required = stock(49005, uidC, '9007199254740995');
  const golden = stock(1040525, '98');
  const ordinary = stock(40002, '99');
  for (const scope of ['normal', 'golden', 'both']) {
    const f = fixture(t, [stock(40526, uidA), stock(40021, uidB, '10', { is_locked: true }),
      required, golden, ordinary, stock(40017, '101')]);
    Object.assign(f.state, { scope, serverTimeMs: materialSaleStart, reserved: uidA });
    await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells.flat(), scope === 'normal' ? [required, ordinary] :
      scope === 'golden' ? [golden] : [required, golden, ordinary]);
    assert.deepEqual(f.claims(), {});
  }
  const f = fixture(t, [ordinary, required]);
  Object.assign(f.state, { serverTimeMs: materialSaleStart, badMaterials: true });
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells.flat(), [ordinary]);
});

test('其他活动、未知价格、非金币或等待期间条件变化不提交森野出售', async t => {
  for (const changedPrice of [{ sell_cond: '活动区间外:2027110101' }, { cond_sells: '1005:1' },
    { cond_sells: '1001:0' }, { cond_sells: '1001:90071992547409950000' }, { cond_sells: '1001:5000,1002:5' }]) {
    const f = fixture(t, [stock(40525, uidA)]);
    Object.assign(f.state, { serverTimeMs: materialSaleStart, changedPrice });
    assert.equal((await f.warehouse.getBagDetail()).items[0].sellable, false);
    await f.warehouse.sellAllFruits();
    assert.equal(f.state.sells.length, 0);
  }
  const f = fixture(t, [stock(40525, uidA)]);
  f.state.serverTimeMs = materialSaleStart;
  f.state.materialGate = () => { f.state.serverTimeMs = 0; };
  await f.warehouse.sellAllFruits();
  assert.equal(f.state.serverTimeMs, 0);
  assert.deepEqual(f.state.sells, []);
  assert.deepEqual(f.claims(), {});
});

test('部分森野预留堆在背包与自动出售中一致，手动批量确认只报可用数量和金币', async t => {
  const held = stock(40526, uidA, '9');
  const free = stock(40526, uidB, '11');
  const f = fixture(t, [held, free, stock(40526, uidC, '8', { locked: true })]);
  Object.assign(f.state, { serverTimeMs: materialSaleStart, reserved: uidA });
  const { items, originalItems } = await f.warehouse.getBagDetail();
  assert.equal(items[0].reservedStacks, 1);
  assert.equal(items[0].afterEventSale, true);
  assert.equal(items[0].priceUnit, '金币');
  assert.equal(originalItems.find(x => x.uidDec === uidA).reservedForCraft, true);
  assert.equal(originalItems.find(x => x.uidDec === uidB).reservedForCraft, undefined);
  const page = mountBagPanel();
  try {
    page.items.value = items;
    page.originalItems.value = originalItems;
    const { panel } = page;
    panel.toggleBatchMode();
    panel.selectAllSellable();
    assert.equal(panel.selectedSellableCount, 1);
    panel.handleBatchSellClick();
    assert.match(panel.confirmModal.message, /55,000 金币/);
    assert.deepEqual(panel.confirmModal.selectedItems, [free]);
    assert.equal(page.calls.filter(([type]) => type === 'sell').length, 0);
  } finally { page.unmount(); }
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[free]]);
});

test('同类多堆按实例顺序分批，跨果实填满已有空位，回执省略 UID 也能逐堆核对', async t => {
  const stacks = [];
  for (const [id, count] of [[40525, 4], [40526, 3], [40021, 3], [40529, 2]]) {
    for (let i = 0; i < count; ++i)
      stacks.push(stock(id, String(BigInt(uidA) + BigInt(stacks.length)), String(i + 1)));
  }
  const f = fixture(t, stacks);
  Object.assign(f.state, { serverTimeMs: materialSaleStart, sellReplyUid: '0' });
  await f.warehouse.sellAllFruits();
  assert.equal(f.state.sells.length, 4);
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(f.state.sells[i], stacks.filter(x => Number(x.count) === i + 1));
    assert.equal(new Set(f.state.sells[i].map(x => x.id)).size, f.state.sells[i].length);
  }
  assert.deepEqual(f.claims(), {});
});

test('有异议的首批回执不重放，也不发送后续的同品种果实', async t => {
  const stacks = [stock(40525, uidA), stock(40525, uidB), stock(40527, uidC)];
  const f = fixture(t, stacks);
  Object.assign(f.state, { serverTimeMs: materialSaleStart, badReply: true });
  await f.warehouse.sellAllFruits();
  assert.deepEqual(f.state.sells, [[stacks[0], stacks[2]]]);
  assert.deepEqual(Object.keys(f.claims()).sort(), ['bag:40525:' + uidA, 'bag:40527:' + uidC]);
});

test('活动外售价逐堆计算。数量加成只体现在库存，售价加成进入单次和批量估价', async t => {
  const f = fixture(t, [
    stock(40526, uidA, '4', { mutant_types: [4, 1] }),
    stock(40526, uidB, '10', { mutant_types: [14] }),
    stock(40526, uidC, '3', { mutant_types: [15, 14] }),
    stock(40526, '123', '99', { mutant_types: [3], locked: true }),
  ]);
  f.state.serverTimeMs = materialSaleStart;
  const { items, originalItems } = await f.warehouse.getBagDetail();
  assert.equal(items[0].priceDec, '5000');
  assert.deepEqual(originalItems.map(row => row.salePriceDec), ['15000', '5000', '20000', '10000']);
  const page = mountBagPanel();
  try {
    page.items.value = items;
    page.originalItems.value = originalItems;
    const { panel } = page;
    panel.handleSellClick(panel.filteredItems[0]);
    assert.equal(panel.saleSelection.stock, '17');
    assert.deepEqual(panel.saleSelection.lots, [
      { price: '15000', count: '4' }, { price: '5000', count: '10' }, { price: '20000', count: '3' },
    ]);
    panel.toggleBatchMode();
    panel.selectAllSellable();
    panel.handleBatchSellClick();
    assert.match(panel.confirmModal.message, /170,000 金币/);
    assert.deepEqual(panel.confirmModal.selectedItems, [stock(40526, uidA, '4'), stock(40526, uidB, '10'), stock(40526, uidC, '3')]);
    assert.equal(page.calls.filter(([type]) => type === 'sell').length, 0);
  } finally { page.unmount(); }
});

test('回执省略售出清单时，变异价与库存都须逐堆一致，手动确认不得沿用旧变异', async t => {
  for (const manual of [false, true]) {
    const original = stock(40526, uidA, '6', { mutant_types: [14, 15] });
    const f = fixture(t, [original]);
    const qty = manual ? '4' : '6';
    Object.assign(f.state, { serverTimeMs: materialSaleStart, onlyProceeds: true,
      saleRewards: [{ id: 1001, count: 20000 * Number(qty) }],
      onSell() { f.state.bag = manual ? [{ ...original, count: '2' }] : []; } });
    if (manual) {
      const detail = await f.warehouse.getBagDetail();
      const req = { operationId: 'manual_material_variation', items: [stock(40526, uidA, qty)],
        quotes: { 40526: detail.items[0].saleQuoteFingerprint } };
      f.state.bag = [stock(40526, uidA, '6', { mutant_types: [14] })];
      await assert.rejects(f.manual.guardedBagSale(req), { code: 'COMMERCE_QUOTE_CHANGED' });
      assert.equal(f.state.sells.length, 0);
      f.state.bag = [original];
      await f.manual.guardedBagSale(req);
    } else await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells, [[stock(40526, uidA, qty)]]);
    assert.deepEqual(f.claims(), {});
  }
  for (const [traits, reward, empty] of [[[15], 30000, true], [[15], 120000, false], [[8888], 30000, true], [[3, 3], 30000, true]]) {
    const f = fixture(t, [stock(40526, uidA, '6', { mutant_types: traits })]);
    Object.assign(f.state, { serverTimeMs: materialSaleStart, onlyProceeds: true,
      saleRewards: [{ id: 1001, count: reward }], onSell() { if (empty) f.state.bag = []; } });
    await f.warehouse.sellAllFruits();
    assert.equal(Object.keys(f.claims()).length, 1);
  }
});

const pumpkinEnd = Date.parse('2026-05-28T00:00:00+08:00');
const goldenPrices = new Map([
  [1040108, 3], [1040264, 3], [1046032, 3], [1041251, 3],
  [1041050, 6], [1041404, 6], [1041037, 6], [1041353, 6], [1041380, 6], [1040129, 6],
  [1040375, 6], [1049003, 30], [1046038, 6], [1046084, 6], [1041032, 30],
  [1040416, 60], [1049001, 6],
]);

test('补全黄金果实旧条目和两种冬花，已有售价的荷花及两种南瓜与同一出售范围一致', async t => {
  const stocks = [...goldenPrices.keys()].map((id, i) => stock(id, String(300 + i), '2'));
  for (const scope of ['normal', 'golden', 'both']) {
    const f = fixture(t, [...stocks, stock(1040002, '498'), stock(1046084, '499', '9', { locked: true }),
      stock(1046038, '501'), stock(1046038, '501'), stock(67004, '502'), stock(300001, '503')]);
    Object.assign(f.state, { scope, serverTimeMs: pumpkinEnd });
    const detail = await f.warehouse.getBagDetail();
    for (const row of stocks) {
      const x = detail.items.find(item => item.id === row.id);
      assert.equal(x.category, 'fruit');
      assert.equal(x.goldenFruit, true);
      assert.equal(x.sellable, true, row.id);
      assert.equal(x.usable, false);
      assert.equal(x.priceId, 1005);
      assert.equal(x.priceUnit, '金豆豆');
      assert.equal(x.priceDec, String(goldenPrices.get(row.id)));
      assert.equal(x.name, config.getPlantByFruitId(row.id).name);
    }
    await assert.rejects(f.warehouse.useItem(1046084, 1, 499), { code: 'BAG_ITEM_CATALOG_ONLY' });
    await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells.flat(), scope === 'normal' ? [] : stocks);
    assert.deepEqual(f.claims(), {});
  }
});

test('黄金南瓜使用结束后的两种货币，零点前、时钟缺失或普通范围不发单', async t => {
  const rows = [stock(1040416, uidA, '2'), stock(1049001, uidB, '3')];
  for (const time of [0, pumpkinEnd - 1, pumpkinEnd, pumpkinEnd + 1]) {
    const f = fixture(t, rows);
    Object.assign(f.state, { serverTimeMs: time, scope: 'golden', onlyProceeds: true,
      saleRewards: [{ id: 1001, count: 40000 }, { id: 1005, count: 138 }, { id: 1001, count: 12000 }],
      onSell: () => { f.state.bag = []; } });
    const info = await f.warehouse.getBagDetail();
    for (const item of info.items) {
      assert.equal(item.sellable, time >= pumpkinEnd);
      assert.equal(item.extraGold, time >= pumpkinEnd ? (item.id === 1040416 ? '20000' : '4000') : undefined);
      assert.equal(item.priceId, time >= pumpkinEnd ? 1005 : 0);
    }
    await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells.flat(), time >= pumpkinEnd ? rows : []);
    assert.deepEqual(f.claims(), {});
    if (time >= pumpkinEnd) {
      assert.equal(f.state.saleEvents[0].gold, 52000);
      assert.equal(f.state.saleEvents[0].goldBean, '138');
    }
  }
});

test('黄金果实单堆与合并回执逐币种核对，数量变异不重复放大，领取资料变更即失效', async t => {
  for (const manual of [true, false]) {
    const f = fixture(t, [stock(1046038, uidA, '8', { mutant_types: [5, 1] }), stock(1046084, uidB, '5', { mutant_types: [4, 5] })]);
    Object.assign(f.state, { scope: 'golden', onlyProceeds: true, saleRewards: [{ id: 1005, count: 174 }],
      onSell: () => { f.state.bag = []; } });
    const detail = await f.warehouse.getBagDetail();
    assert.deepEqual(detail.originalItems.map(x => x.salePriceDec), ['18', '6']);
    const items = [stock(1046038, uidA, '8'), stock(1046084, uidB, '5')];
    if (manual) {
      const req = { items, operationId: 'winter_golden_sale', quotes: Object.fromEntries(detail.items.map(x => [x.id, x.saleQuoteFingerprint])) };
      f.state.bag[0].mutant_types = [5];
      await assert.rejects(f.manual.guardedBagSale(req), { code: 'COMMERCE_QUOTE_CHANGED' });
      f.state.bag[0].mutant_types = [5, 1];
      await f.manual.guardedBagSale(req);
    } else await f.warehouse.sellAllFruits();
    assert.deepEqual(f.state.sells, [items]);
    assert.deepEqual(f.claims(), {});
  }
  for (const gain of [[1005, 60], [1001, 20000], [1017, 10]]) {
    const f = fixture(t, [stock(1040416, uidC, '1')]);
    Object.assign(f.state, { scope: 'golden', serverTimeMs: pumpkinEnd, onlyProceeds: true,
      saleRewards: [{ id: gain[0], count: gain[1] }], onSell: () => { f.state.bag = []; } });
    await f.warehouse.sellAllFruits();
    assert.equal(Object.keys(f.claims()).length, 1);
    assert.equal(f.state.saleEvents.length, 0);
  }
});

test('黄金库存沿用巡田，登录读取、开启和切换范围各自只触发一次复核', () => {
  const { reviewStock, quote, prices } = require('../src/services/golden-fruit-sale');
  const both = { sell: true, sell_fruit_scope: 'both' };
  const normal = { sell: true, sell_fruit_scope: 'normal' };
  const off = { ...both, sell: false };
  const fruit = stock(1041032, uidA);
  assert(reviewStock(both, null, [fruit]));
  assert(!reviewStock(both, null, [{ ...fruit, is_locked: true }]));
  assert(!reviewStock(both, null, [stock(40001, uidB)]));
  assert(!reviewStock(normal, null, [fruit]));
  assert(!reviewStock(off, null, [fruit]));
  assert(reviewStock(both, off));
  assert(reviewStock(both, normal));
  assert(!reviewStock(both, { ...both }));
  assert(!reviewStock(off, both));
  for (const change of [{ type: 4 }, { asset_name: 'unexpected' }, { name: '普通' }, { sells: '1005:999' }])
    assert.equal(quote(1046084, { ...config.getItemById(1046084), ...change }, config).sellable, false);
  assert.equal(prices('6', null, [5, 3, 15]).unitPrice, '48');
  assert.equal(prices('6', null, [5, 5]).unitPrice, null);
  assert.equal(prices('6', null, [5, 8888]).unitPrice, null);
});
