'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminAccountAccess } = require('../src/controllers/admin-account-access');
const { registerAdminAnalyticsRoutes } = require('../src/controllers/admin-analytics-routes');
const { createDataProvider } = require('../src/runtime/data-provider');
const { getPlantRankings, parseSeedShopOverrides } = require('../src/services/analytics');
const { createPanelCache } = require('../src/services/commerce-panels');

const admin = { role: 'admin', username: 'admin' };
const owner = { role: 'user', username: 'owner' };
const rawShelf = { goods_list: [{ item_id: '20069', price: '14400', item_count: '1', conds: [{ type: 1, param: '104' }] }] };

function fixture() {
  const cache = createPanelCache('cooldown');
  const account = { id: 'synthetic-a', username: 'owner' };
  const state = { account, ref: account.id, connected: true, epoch: 1, reads: [], shopReads: 0 };
  function current() {
    const key = account.username;
    const connection = state.epoch;
    return { key, connection, valid: () => state.connected && key === account.username && connection === state.epoch };
  }
  function result(sort) {
    return getPlantRankings(sort, parseSeedShopOverrides(cache.peek('2', current())));
  }
  const provider = {
    getAccounts: () => ({ accounts: [account] }),
    getGamePanelReadScope(id) {
      if (!state.connected || id !== account.id) throw new Error('账号不可用');
      return JSON.stringify([id, account.username, state.epoch]);
    },
    async doAnalytics(id, sort) {
      state.reads.push([id, sort]);
      return state.pending ? state.pending : result(sort);
    },
    getShopInfo() {
      state.shopReads++;
      throw new Error('分析路由不得读取游戏商店');
    },
  };
  let handler;
  const access = createAdminAccountAccess({
    getProvider: () => provider,
    store: { getGlobalWxConfig: () => ({}) },
  });
  registerAdminAnalyticsRoutes({
    app: {
      get(url, callback) {
        assert.equal(url, '/api/analytics');
        handler = callback;
      },
    },
    provider,
    ...access,
    getAccountIdFromRequest: () => access.getAccountIdFromRequest({ headers: { 'x-account-id': state.ref } }),
  });
  return {
    state, cache, result,
    prime: ttl => cache.read('2', current(), ttl, async () => rawShelf),
    async request(user = admin, sort = 'profit') {
      let data;
      await handler({ currentUser: user, query: { sort } }, {
        json(body) { data = body; },
        status(status) { assert.fail(`unexpected HTTP ${status}`); },
      });
      assert.equal(data.ok, true);
      assert.equal(state.shopReads, 0);
      return data;
    },
  };
}

function assertShop(body) {
  assert.equal(body.priceSource, 'shop');
  const row = body.data.find(item => item.seedId === 20069);
  assert.equal(row.seedPrice, 14400);
  assert.equal(row.profitPerHour, 4800);
}

function assertStatic(body) {
  assert.equal(body.priceSource, 'static');
  assert.ok(body.data.every(row => row.priceKnown === false));
  assert.equal(body.data.find(row => row.seedId === 20069).seedPrice, 21096);
}

test('管理员和属主可读当前缓存，无权和未知账号只读静态排行', async () => {
  const f = fixture();
  await f.prime(60_000);
  assertShop(await f.request(admin));
  assertShop(await f.request(owner));
  assertStatic(await f.request({ role: 'user', username: 'other' }));
  f.state.ref = 'unknown';
  assertStatic(await f.request(admin));
  assert.deepEqual(f.state.reads, [['synthetic-a', 'profit'], ['synthetic-a', 'profit']]);
});

test('并发和换排序仅走 Worker 分析，缺缓存、过期、购买清除后直接估算', async () => {
  const f = fixture();
  assertStatic(await f.request());
  await f.prime(0);
  assertStatic(await f.request());
  await f.prime(60_000);
  const responses = await Promise.all(['profit', 'exp', 'profit', 'level'].map(sort => f.request(owner, sort)));
  responses.forEach(assertShop);
  assert.deepEqual(f.state.reads.map(([, sort]) => sort), ['profit', 'profit', 'profit', 'exp', 'level']);
  f.cache.clear();
  assertStatic(await f.request());
});

test('账号转交、连接代次改变、请求改绑和读取异常时丢弃迟到报价', async () => {
  for (const [user, change] of [
    [admin, f => { f.state.account.username = 'new-owner'; }],
    [owner, f => { f.state.account.username = 'new-owner'; }],
    [admin, f => { f.state.epoch++; }],
    [admin, f => { f.state.ref = 'synthetic-b'; }],
    [admin, f => { f.state.connected = false; }],
  ]) {
    const f = fixture();
    await f.prime(60_000);
    const oldRows = f.result('profit');
    let finish;
    f.state.pending = new Promise(resolve => { finish = resolve; });
    const pending = f.request(user);
    assert.equal(f.state.reads.length, 1);
    change(f);
    finish(oldRows);
    assertStatic(await pending);
  }

  const f = fixture();
  let reject;
  f.state.pending = new Promise((resolve, fail) => { reject = fail; });
  const pending = f.request();
  reject(new Error('合成 Worker 不可用'));
  assertStatic(await pending);
  f.state.pending = Promise.resolve([null]);
  assertStatic(await f.request());
  f.state.pending = null;
  await f.prime(60_000);
  assertShop(await f.request());
});

test('解析只接受安全整数、无歧义报价和已验证的等级条件', () => {
  const overrides = parseSeedShopOverrides({ goods_list: [
    { item_id: '20001', price: '25', conds: [{ type: 1, param: 2 }, { type: '1', param: '6' }] },
    { item_id: '20002', price: '0', conds: [] },
    { item_id: '20069', price: '', conds: [{ type: 1, param: '0' }] },
    { item_id: '20003', price: '23', conds: [{ type: 2, param: 0 }] },
    { item_id: '20004', price: '9007199254740992', conds: [{ type: 1, param: '24级' }] },
    { item_id: '20005', price: '24金币', conds: null },
    { item_id: '20006', price: '8', conds: [{ type: 1, param: '9007199254740992' }] },
    { item_id: '20007', price: '23' },
    { item_id: '20009', price: '20', item_count: '2', conds: [{ type: 1, param: '1' }] },
    { item_id: '20010', price: '20', item_count: undefined, conds: [{ type: 1 }] },
    { item_id: '20008', price: NaN },
    { item_id: 20008, price: '2', conds: [] },
    { item_id: '9007199254740992', price: '16', conds: [] },
  ].map(goods => ({ item_count: '1', ...goods })) });
  assert.deepEqual([...overrides], [
    [20001, { price: 25, requiredLevel: 6 }],
    [20002, { price: 0, requiredLevel: 0 }],
    [20069, { price: undefined, requiredLevel: 0 }],
    [20003, { price: 23, requiredLevel: undefined }],
    [20006, { price: 8, requiredLevel: undefined }],
    [20007, { price: 23, requiredLevel: undefined }],
    [20009, { price: undefined, requiredLevel: 1 }],
  ]);
});

test('数据提供器在同一个 Worker 重新核对报价，换代和失效均不返回旧排行', async () => {
  const id = 'synthetic-a';
  const workers = { [id]: {} };
  const data = [{ seedId: 20069, priceKnown: true }];
  const calls = [];
  let check = true;
  let replaceWorker = false;
  let revision = 8;
  const provider = createDataProvider({
    workers,
    getAccounts: () => ({ accounts: [{ id }] }),
    async callWorkerApi(ref, method, sort, options, timeout) {
      assert.equal(ref, id);
      assert.equal(method, 'getAnalytics');
      assert.equal(sort, 'profit');
      assert.deepEqual(timeout, { _timeoutMs: 2500 });
      calls.push(options);
      if (options.withQuoteRevision) return { data, quoteRevision: revision };
      assert.equal(options.checkQuoteRevision, revision);
      if (replaceWorker) workers[id] = {};
      return check;
    },
  });

  assert.equal(await provider.doAnalytics(id, 'profit'), data);
  check = false;
  assert.equal(await provider.doAnalytics(id, 'profit'), null);
  check = true;
  replaceWorker = true;
  assert.equal(await provider.doAnalytics(id, 'profit'), null);
  for (let i = 0; i < 6; i += 2) {
    assert.deepEqual(calls.slice(i, i + 2), [{ withQuoteRevision: true }, { checkQuoteRevision: 8 }]);
  }
  calls.length = 0;
  revision = null;
  assert.equal(await provider.doAnalytics(id, 'profit'), data);
  assert.deepEqual(calls, [{ withQuoteRevision: true }]);
});
