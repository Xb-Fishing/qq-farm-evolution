const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const root = path.join(__dirname, '../..');
const prefix = path.join(fs.realpathSync(os.tmpdir()), 'illustrated-purchase-test-');
const temporary = fs.mkdtempSync(prefix);
process.env.FARM_DATA_DIR = temporary;
process.env.FARM_SESSION_BUSINESS = '';
const { createDataProvider } = require('../src/runtime/data-provider');
const proto = require('../src/utils/proto');
const logger = { info() {}, warn() {}, error() {} };
const singleRoute = '/api/illustrated/buy';
const batchRoute = '/api/illustrated/buy-all';
const acknowledgementRoute = '/api/illustrated/acknowledge-purchases';

function evaluate(relative, mocks, env, bridge) {
  const filename = path.join(root, relative);
  const baseline = process.env.FARM_TEST_ILLUSTRATED_BASELINE === '1' && relative.startsWith('core/src/controllers/');
  const source = baseline
    ? execFileSync('git', ['show', `HEAD:${relative}`], { cwd: root, encoding: 'utf8' })
    : fs.readFileSync(filename, 'utf8');
  const instance = { exports: {} };
  const original = createRequire(filename);
  const processBinding = relative === 'core/src/core/worker.js' ? 'unusedProcess' : 'process';
  vm.compileFunction(source, ['require', 'module', 'exports', processBinding, 'globalThis'])(
    name => Object.hasOwn(mocks, name) ? mocks[name] : original(name), instance, instance.exports, { env }, bridge);
  return instance.exports;
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(temporary, 'case-'));
  const accountId = 'synthetic-illustrated';
  const env = { FARM_ACCOUNT_ID: accountId, FARM_DATA_DIR: dir };
  const state = {
    ws: {}, epoch: 1, attempts: [], calls: [], reads: [], failures: new Map(), unlocked: new Set(),
    wallet: { gid: 777, gold: '9007199254741100', level: 15 },
  };
  const goods = Array.from({ length: 3 }, (_, n) => ({
    id: String(n + 71), item_id: String(n + 201), item_count: '2', price: n === 0 ? '9007199254740993' : '5',
    limit_count: '3', bought_num: '0', unlocked: true, conds: [{ type: 1, param: '2' }],
  }));
  const config = {
    getPlantByFruitId: id => id >= 301 && id <= 303 ? { seed_id: id - 100 } : undefined,
    getItemById: id => ({ id, level: 2, type: 5, name: `合成条目 ${id}` }),
  };
  const bridge = { __farmSessionBridge: { readFacts: () => ({ game: { connectionEpoch: state.epoch, loginEpoch: 1 } }) } };
  const network = {
    getWs: () => state.ws, isConnected: () => true, getUserState: () => state.wallet, networkEvents: new EventEmitter(),
    async sendMsgAsync(_service, method, body) {
      const { types } = proto;
      const encode = (type, data) => ({ body: type.encode(type.fromObject(data)).finish() });
      if (method === 'ShopInfo') {
        state.reads.push(method);
        assert.equal(String(types.ShopInfoRequest.decode(body).shop_id), '2');
        return encode(types.ShopInfoReply, { goods_list: goods });
      }
      if (method === 'GetIllustratedListV2') {
        state.reads.push(method);
        return encode(types.GetIllustratedListV2Reply, {
          items: goods.map(row => ({ seed_id: String(Number(row.item_id) + 100), unlocked: state.unlocked.has(row.id) })),
        });
      }
      assert.equal(method, 'BuyGoods');
      const request = types.BuyGoodsRequest.decode(body);
      const id = String(request.goods_id);
      const item = goods.find(row => row.id === id);
      state.attempts.push({ id, count: String(request.num), price: String(request.price), at: performance.now() });
      state.onAttempt?.();
      const failure = state.failures.get(id);
      if (failure === 'timeout') throw new Error('synthetic wire timeout');
      if (failure === 'rejected') throw Object.assign(new Error('synthetic refusal'), { isServerBusinessError: true, serverErrorCode: 12 });
      return encode(types.BuyGoodsReply, {
        get_items: failure === 'missing' ? [] : [{ id: item.item_id, count: failure === 'quantity' ? '1' : item.item_count }],
      });
    },
  };
  let manual;
  const mocks = {
    '../utils/network': network, '../config/runtime-paths': { getDataDir: () => dir },
    '../models/store': { isAutomationOn: () => false }, '../config/gameConfig': config,
    './own-quiet-priority': { wrapSend: send => send }, './warehouse': { invalidatePanelBagCache() {} },
    './manual-commerce': new Proxy({}, { get: (_, key) => manual[key] }),
  };
  const farm = evaluate('core/src/services/farm-api.js', mocks, env, bridge);
  mocks['./farm-api'] = farm;
  const mall = evaluate('core/src/services/mall.js', mocks, env, bridge);
  mocks['./mall'] = mall;
  const reload = () => {
    for (const name of ['commerce-ledger', 'bag-sale', 'dog-feeding']) {
      mocks[`./${name}`] = evaluate(`core/src/services/${name}.js`, mocks, env, bridge);
    }
    manual = evaluate('core/src/services/manual-commerce.js', mocks, env, bridge);
  };
  reload();
  const illustrated = evaluate('core/src/services/illustrated.js', mocks, env, bridge);
  const replies = new Map();
  let onMessage;
  const workerProcess = {
    env, on: (_event, handler) => { onMessage = handler; },
    send: message => replies.get(message.id)?.(message),
  };
  evaluate('core/src/core/worker.js', {
    ...mocks, 'node:process': workerProcess, '../services/mall': mall,
    '../services/farm': { buyGoods: farm.buyGoods }, '../services/manual-commerce': mocks['./manual-commerce'],
    '../services/illustrated': illustrated, '../services/warehouse': {},
  }, env, bridge);

  let seq = 0;
  const callWorkerApi = async (id, method, ...args) => {
    assert.equal(id, env.FARM_ACCOUNT_ID);
    state.calls.push({ method, args });
    const illustratedWrite = method === 'buyGoods' && args[0]?.illustrated;
    if (state.ipcLost && method === 'buyGoods') throw new Error('synthetic IPC disconnect');
    if (method === 'buyGoods' && args[0]?.illustratedReceiptDelivery && state.dropDelivery) throw new Error('synthetic delivery disconnect');
    const reply = await new Promise(resolve => {
      const id = ++seq;
      replies.set(id, resolve);
      onMessage({ type: 'api_call', id, method, args });
    });
    replies.delete(reply.id);
    if (state.dropReply && (illustratedWrite || method === 'buyGoods')) throw new Error('synthetic lost IPC reply');
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  };
  const provider = createDataProvider({ getAccounts: () => ({ accounts: [] }), callWorkerApi });
  provider.getStatus = () => ({ status: { level: state.wallet.level } });
  const nongme = { getNongmePlantData: async () => ({ byFruitId: new Map() }) };
  const helpers = evaluate('core/src/controllers/admin-illustrated-helpers.js', {
    '../config/gameConfig': config, '../services/nongme-plant-data': nongme,
  }, env, bridge);
  const { registerAdminIllustratedPurchaseRoutes } = evaluate('core/src/controllers/admin-illustrated-purchase-routes.js', {
    './admin-illustrated-helpers': helpers, '../services/nongme-plant-data': nongme,
  }, env, bridge);
  const routes = new Map();
  registerAdminIllustratedPurchaseRoutes({
    app: { post: (url, handler) => routes.set(url, handler) }, provider, adminLogger: logger,
    getAccountIdFromRequest: request => request.accountId,
    canAccessAccount: req => req.authorized,
    sendProviderError: (res, error) => res.status(500).json({ ok: false, error: error.message }),
  });
  async function request(url, body = {}, authorized = true, responseState = {}) {
    let status = 200;
    let data;
    await routes.get(url)({ accountId: env.FARM_ACCOUNT_ID, body, authorized }, {
      get destroyed() { return responseState.destroyed; },
      status(code) { status = code; return this; },
      json(payload) { data = payload; return this; },
    });
    return { status, ...data };
  }
  function journal() {
    const folder = path.join(dir, 'manual-commerce');
    if (!fs.existsSync(folder)) return [];
    return fs.readdirSync(folder).map(name => JSON.parse(fs.readFileSync(path.join(folder, name))));
  }
  async function acknowledge(result, authorized = true) {
    return request(acknowledgementRoute, {
      confirmedAccountId: env.FARM_ACCOUNT_ID,
      acknowledgements: result.acknowledgements,
    }, authorized);
  }
  async function buyOrdinary(row) {
    const fields = manual.shopPanelFields(row, 'seed', 2);
    return provider.buyGoods(env.FARM_ACCOUNT_ID, {
      shopKind: 'seed', count: 1, goodsId: row.id, quoteFingerprint: fields.quoteFingerprint,
      operationId: require('node:crypto').randomUUID(),
    });
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { state, goods, request, reload, journal, env, buyOrdinary, acknowledge, dir };
}

test.before(async () => {
  await proto.loadProto();
});
test.after(() => fs.rmSync(temporary, { recursive: true, force: true }));

test('single route refuses stale price before a write and confirms the exact 64-bit price and item amount', async t => {
  const f = fixture(t);
  const stale = await f.request(singleRoute, { goodsId: 71, price: '9007199254740992' });
  assert.equal(stale.ok, false);
  assert.equal(f.state.attempts.length, 0);
  const purchase = await f.request(singleRoute, { goodsId: 71, price: '9007199254740993' });
  assert.equal(purchase.ok, true);
  assert.equal(String(purchase.data.get_items[0].count), '2');
  assert.deepEqual(f.state.attempts.map(({ id, count, price }) => ({ id, count, price })), [
    { id: '71', count: '1', price: '9007199254740993' },
  ]);
  assert.equal(f.state.reads.filter(method => method === 'ShopInfo').length, 1);
  assert.equal(f.journal()[0].receipts.length, 1);
});

test('bulk stops after an unconfirmed received quantity and persists a shared claim across reconnect and reload', async t => {
  const f = fixture(t);
  f.state.failures.set('72', 'quantity');
  const batch = await f.request(batchRoute);
  assert.equal(batch.ok, true);
  assert.deepEqual(f.state.attempts.map(row => row.id), ['71', '72']);
  assert.equal(batch.data.stopped, true);
  assert.deepEqual([batch.data.total, batch.data.successCount, batch.data.failCount, batch.data.unexecutedCount], [3, 1, 1, 1]);
  assert.match(batch.data.stopReason, /未确认/);
  assert.equal(f.state.reads.filter(method => method === 'ShopInfo').length, 1);
  assert.ok(f.state.attempts[1].at - f.state.attempts[0].at >= 190);
  assert.equal(f.journal()[0].targets['shop:seed:72'].status, 'declared');
  assert.equal(f.journal()[0].receipts.length, 1);

  f.state.ws = {};
  f.state.epoch++;
  f.reload();
  f.state.failures.clear();
  f.state.unlocked.add('71');
  assert.equal((await f.request(singleRoute, { goodsId: 72, price: 5 })).ok, false);
  await assert.rejects(f.buyOrdinary(f.goods[1]), /不会重复发送/);
  assert.equal((await f.request(batchRoute)).data.stopped, true);
  assert.deepEqual(f.state.attempts.map(row => row.id), ['71', '72']);
  f.env.FARM_ACCOUNT_ID = 'synthetic-illustrated-other';
  const anotherAccount = await f.request(singleRoute, { goodsId: 72, price: 5 });
  assert.equal(anotherAccount.ok, true);
  assert.equal((await f.acknowledge(anotherAccount)).ok, true);
  assert.equal(f.journal().length, 2);
  assert.equal(String((await f.buyOrdinary(f.goods[1])).get_items[0].count), '2');
});

test('explicit server refusal continues to the next SKU, while unauthorized routes make no calls', async t => {
  const f = fixture(t);
  assert.equal((await f.request(singleRoute, { goodsId: 71, price: 0 }, false)).status, 403);
  assert.equal((await f.request(batchRoute, {}, false)).status, 403);
  assert.deepEqual(f.state.calls, []);
  f.state.failures.set('72', 'rejected');
  const batch = await f.request(batchRoute);
  assert.deepEqual([batch.data.successCount, batch.data.failCount, batch.data.unexecutedCount], [2, 1, 0]);
  assert.equal(batch.data.stopped, false);
  assert.match(batch.data.results[1].error, /服务端拒绝/);
  assert.deepEqual(f.state.attempts.map(row => row.id), ['71', '72', '73']);
});

test('batch stops on IPC failure before sending the next SKU', async t => {
  const f = fixture(t);
  f.state.ipcLost = true;
  const batch = await f.request(batchRoute);
  assert.equal(f.state.calls.filter(call => call.method === 'buyGoods').length, 1);
  assert.equal(batch.data.stopped, true);
  assert.deepEqual([batch.data.successCount, batch.data.failCount, batch.data.unexecutedCount], [0, 1, 2]);
  assert.deepEqual(f.state.attempts, []);
});

test('single timeout and empty receipt each persist a declaration that blocks a subsequent batch', async t => {
  for (const failure of ['timeout', 'missing']) {
    const f = fixture(t);
    f.state.failures.set('71', failure);
    assert.equal((await f.request(singleRoute, { goodsId: 71, price: '9007199254740993' })).ok, false);
    assert.equal(f.journal()[0]?.targets['shop:seed:71']?.status, 'declared');
    f.state.failures.clear();
    assert.equal((await f.request(batchRoute)).data.stopped, true);
    assert.equal(f.state.attempts.length, 1);
  }
});

test('losing the IPC reply after a confirmed write retains the claim across reload', async t => {
  const f = fixture(t);
  f.state.dropReply = true;
  const batch = await f.request(batchRoute);
  assert.equal(batch.data.stopped, true);
  assert.deepEqual([batch.data.successCount, batch.data.failCount, batch.data.unexecutedCount], [0, 1, 2]);
  assert.equal(f.journal()[0].targets['shop:seed:71'].status, 'declared');
  assert.equal(f.journal()[0].receipts.length, 1);
  f.state.dropReply = false;
  f.reload();
  assert.equal((await f.request(singleRoute, { goodsId: 71, price: '9007199254740993' })).ok, false);
  await assert.rejects(f.buyOrdinary(f.goods[0]), /不会重复发送/);
  assert.equal(f.state.attempts.length, 1);
});

test('a failed client acknowledgement retains confirmed claims without replaying a write', async t => {
  const f = fixture(t);
  const batch = await f.request(batchRoute, { targets: [{ goodsId: 71, price: '9007199254740993' }] });
  assert.deepEqual([batch.data.successCount, batch.data.failCount, batch.data.unexecutedCount], [1, 0, 0]);
  assert.equal((await f.acknowledge(batch, false)).status, 403);
  f.state.dropDelivery = true;
  assert.equal((await f.acknowledge(batch)).ok, false);
  assert.deepEqual(f.state.attempts.map(row => row.id), ['71']);
  assert.equal(f.journal()[0]?.targets['shop:seed:71']?.status, 'declared');
});

test('unlocked entries, insufficient balance and exhausted quota never send a purchase', async t => {
  const f = fixture(t);
  f.state.unlocked.add('71');
  f.state.wallet.gold = '0';
  f.goods[2].bought_num = f.goods[2].limit_count;
  assert.equal((await f.request(singleRoute, { goodsId: 71, price: '9007199254740993' })).ok, false);
  assert.match((await f.request(singleRoute, { goodsId: 72, price: 5 })).error, /余额不足/);
  assert.match((await f.request(singleRoute, { goodsId: 73, price: 5 })).error, /限购/);
  assert.deepEqual(f.state.attempts, []);
});

test('a confirmed batch can only buy from its fixed selection and uses the confirmed prices', async t => {
  const f = fixture(t);
  const wrongAccount = await f.request(batchRoute, { confirmedAccountId: 'another-account', targets: [{ goodsId: 71, price: '5' }] });
  assert.equal(wrongAccount.status, 409);
  assert.deepEqual(f.state.calls, []);
  const result = await f.request(batchRoute, {
    confirmedAccountId: f.env.FARM_ACCOUNT_ID,
    targets: [{ goodsId: 72, price: '5' }, { goodsId: 73, price: '6' }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.total, 2);
  assert.equal(result.data.successCount, 1);
  assert.equal(result.data.failCount, 1);
  assert.deepEqual(f.state.attempts.map(row => row.id), ['72']);
});

test('disconnecting during a confirmed batch prevents follow-on writes and leaves the first purchase held', async t => {
  const f = fixture(t);
  const response = { destroyed: false };
  f.state.onAttempt = () => { response.destroyed = true; };
  await f.request(batchRoute, {}, true, response);
  assert.deepEqual(f.state.attempts.map(row => row.id), ['71']);
  assert.equal(f.journal()[0].targets['shop:seed:71'].status, 'declared');
  assert.equal(f.state.calls.some(call => call.args[0]?.illustratedReceiptDelivery), false);
});

test('a confirmed reply lost at the HTTP boundary remains held across worker reload', async t => {
  const f = fixture(t);
  const first = await f.request(singleRoute, { goodsId: 72, price: 5 });
  assert.equal(first.ok, true);
  // The browser never receives this response and therefore never acknowledges it.
  f.reload();
  const repeat = await f.request(singleRoute, { goodsId: 72, price: 5 });
  assert.equal(repeat.ok, false);
  assert.match(repeat.error, /不会重复发送/);
  assert.deepEqual(f.state.attempts.map(row => row.id), ['72']);
});

test('a received purchase can be acknowledged after FIFO eviction, and altered receipts clear nothing', async t => {
  const f = fixture(t);
  const first = await f.request(singleRoute, { goodsId: 72, price: 5 });
  assert.equal(first.ok, true);
  const hold = f.journal()[0];
  assert.ok(hold, 'confirmed purchase preserves a durable claim before HTTP acknowledgement');
  assert.ok(first.acknowledgements?.length, 'confirmed response includes an acknowledgement for the browser');
  assert.equal(hold.targets['shop:seed:72'].receiptId, first.acknowledgements[0].operationId);
  const wrong = {
    acknowledgements: [{ ...first.acknowledgements[0], quoteFingerprint: 'a'.repeat(64) }],
  };
  assert.equal((await f.acknowledge(wrong)).ok, false);
  assert.equal(f.journal()[0].targets['shop:seed:72'].status, 'declared');

  const directory = path.join(f.dir, 'manual-commerce');
  assert.equal(path.dirname(directory), f.dir);
  const [file] = fs.readdirSync(directory);
  assert.match(file, /^[0-9a-f]{24}\.json$/);
  hold.receipts = [];
  fs.writeFileSync(path.join(directory, file), JSON.stringify(hold));
  f.reload();
  assert.deepEqual(await f.acknowledge(first), { status: 200, ok: true, delivered: 1 });
  assert.deepEqual(f.journal()[0].targets, {});
  assert.deepEqual(f.state.attempts.map(row => row.id), ['72']);
});
