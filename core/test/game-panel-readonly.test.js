const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm'), crypto = require('node:crypto'), { createRequire } = require('node:module');
const parent = fs.realpathSync(os.tmpdir()), data = fs.mkdtempSync(path.join(parent, 'farm-read-panels-'));
process.env.FARM_DATA_DIR = data; process.env.FARM_ACCOUNT_ID = 'synthetic-query';
const source = path.resolve(__dirname, '../src/services/game-panel-readonly.js'), original = fs.readFileSync(source), originalHash = crypto.createHash('sha256').update(original).digest('hex');
test.after(() => { assert.equal(crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'), originalHash); fs.rmSync(data, { recursive: true, force: true }); });
function varint(value) { let n = BigInt(value), out = []; do { const b = Number(n & 127n); n >>= 7n; out.push(b | (n ? 128 : 0)); } while (n); return Buffer.from(out); }
function scalar(field, value) { return Buffer.concat([varint(field * 8), varint(value)]); }
function nested(field, bytes) { return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]); }
const collection = () => Buffer.concat([scalar(1, 710001), scalar(2, 0), scalar(3, 0), scalar(5, '9007199254740993')]);
const collectionBody = rows => nested(1, Buffer.concat([scalar(1, 1), ...rows.map(row => nested(2, row)), scalar(5, 0), scalar(6, 0)]));
const dogBody = () => Buffer.concat([nested(1, Buffer.concat([scalar(1, 1), nested(2, Buffer.from('测试犬')), scalar(5, 2)])), scalar(2, 1), scalar(3, 123456), scalar(4, 2592000), nested(5, Buffer.concat([scalar(1, 90004), scalar(2, 86400), scalar(3, 999)])), scalar(7, 0)]);
function fixture(body) {
  const calls = [], requireActual = createRequire(source), module = { exports: {} };
  let foodCount = 7;
  const mocks = { '../utils/network': { sendMsgAsync: async (service, method, request) => { calls.push({ service, method, hex: Buffer.from(request).toString('hex') }); if (body instanceof Error) throw body; return { body }; } }, './warehouse': { getBag: async () => { calls.push({ method: 'Bag' }); return { items: [{ id: 90004, count: foodCount }, { id: 90005, count: '9007199254740993' }] }; }, getBagItems: reply => reply.items, getBagDetail: () => { throw new Error('cached inventory must not be used'); } } };
  vm.compileFunction(original.toString(), ['require', 'module', 'exports', 'process', 'Buffer'])(name => Object.hasOwn(mocks, name) ? mocks[name] : requireActual(name), module, module.exports, process, Buffer);
  return { calls, setFoodCount: value => { foodCount = value; }, ...module.exports };
}
function evidence(kind) { const name = crypto.createHash('sha256').update(`${process.env.FARM_ACCOUNT_ID}:${kind}`).digest('hex') + '.json'; return JSON.parse(fs.readFileSync(path.join(data, 'game-panel-read-evidence', name))); }
test('collection default reader sends only category one, preserves exact counts and explicit zero wire fields', async () => {
  const f = fixture(collectionBody([collection()])), result = await f.getCollectionReadPanel();
  assert.deepEqual(f.calls, [{ service: 'gamepb.collectionpb.CollectionService', method: 'GetCollections', hex: '0a0101' }]);
  assert.equal(result.items[0].name, '菇菇氧'); assert.equal(result.items[0].star, 0); assert.equal(result.items[0].ownedCountDec, '9007199254740993'); assert.equal(result.currentScore, 0); assert.equal(result.writesEnabled, false);
  const stored = evidence('collections'); assert.equal(stored.schemaRoundtrip, true); assert.equal(stored.decoded.details[0].collections[0].is_new, false); assert.equal(stored.decoded.details[0].current_score, 0); assert.equal(Buffer.from(stored.replyBase64, 'base64').equals(collectionBody([collection()])), true);
});
test('dog reader decodes proven remaining time and capacity and reads inventory exclusively from Bag', async () => {
  const f = fixture(dogBody()), result = await f.getDogReadPanel();
  assert.deepEqual(f.calls, [{ service: 'gamepb.dogpb.DogService', method: 'GetDogInfo', hex: '' }, { method: 'Bag' }]);
  assert.equal(result.currentDogName, '测试犬'); assert.equal(result.foods[0].countDec, '7'); assert.equal(result.foods[1].countDec, '9007199254740993'); assert.equal(result.foods[2].countDec, '0'); assert.equal(result.protectionKnown, true); assert.equal(result.protectionSeconds, 123456); assert.equal(result.capacitySeconds, 2592000); assert.equal(result.feedingEnabled, true); assert.equal(result.pendingGiftCountDec, '0');
  const stored = evidence('dog'); assert.equal(stored.decoded.protection_seconds, '123456'); assert.equal(stored.decoded.capacity_seconds, '2592000'); assert.equal(stored.decoded.foods[0].field_3, '999'); assert.equal(stored.schemaRoundtrip, true);
});
test('missing category, repeated collection and malformed dog replies fail without fallback writes', async () => {
  await assert.rejects(fixture(Buffer.alloc(0)).getCollectionReadPanel(), /未返回/); await assert.rejects(fixture(collectionBody([collection(), collection()])).getCollectionReadPanel(), /重复/); await assert.rejects(fixture(Buffer.alloc(0)).getDogReadPanel(), /不完整/);
  const f = fixture(new Error('synthetic server read error')); await assert.rejects(f.getCollectionReadPanel(), /synthetic/); assert.equal(f.calls.length, 1);
});
function routeFixture() {
  const routes = new Map(), calls = []; let scope = 'one', connected = true, allowed = true, gate;
  const state = { fetchedAt: 1, items: [], displays: [], currentScore: 0, claimedScore: 0, writesEnabled: false };
  require('../src/controllers/admin-game-update-routes').registerAdminGameUpdateRoutes({ app: { get: (url, handler) => routes.set(url, handler), post: (url, handler) => routes.set(url, handler) }, getAccountIdFromRequest: req => req.accountId, canAccessAccount: () => allowed, sendProviderError: (res, error) => res.json({ ok: false, error: error.message }), provider: { getStatus: () => ({ connection: { connected } }), getGamePanelReadScope: () => scope, getCollectionReadPanel: async id => { calls.push(id); if (gate) return gate; return state; }, getDogReadPanel: async id => { calls.push(id); return { dogs: [] }; } } });
  async function query(accountId = 'synthetic-query') { const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } }; await routes.get('/api/activity/collection-state')({ accountId }, res); return res; }
  return { calls, query, changeScope: () => { scope = 'two'; }, setConnected: v => { connected = v; }, setAllowed: v => { allowed = v; }, setGate: v => { gate = v; } };
}
test('real routes cache successful reads and reject unauthorized/offline accounts without another-account fallback', async () => {
  const f = routeFixture(); assert.equal((await f.query()).body.ok, true); assert.equal((await f.query()).body.upstreamCached, true); assert.deepEqual(f.calls, ['synthetic-query']); f.setAllowed(false); assert.equal((await f.query('other')).code, 403); f.setAllowed(true); f.setConnected(false); assert.equal((await f.query()).body.ok, false); assert.equal(f.calls.length, 1);
});
test('changed connection discards a late read/cache and an ordinary failure has a cooldown', async () => {
  let resolve; const f = routeFixture(); f.setGate(new Promise(r => { resolve = r; })); const pending = f.query(); await new Promise(r => setImmediate(r)); f.changeScope(); resolve({ items: [] }); assert.equal((await pending).body.ok, false);
  f.setGate(Promise.reject(new Error('synthetic read failure'))); assert.equal((await f.query()).body.ok, false); assert.equal((await f.query()).body.ok, false); assert.equal(f.calls.length, 2);
});

const guardedRoutes = [
  { path: '/api/activity/emails', method: 'getEmailSnapshot', field: 'snapshot', offline: '账号未连接，暂时无法读取邮箱快照', args: [{}] },
  { path: '/api/activity/game-update-evidence', method: 'getGameUpdateEvidence', field: 'evidence', offline: '账号未连接，暂时无法采集更新证据', args: [{}] },
  { path: '/api/dog/feed', method: 'feedDog', field: 'data', offline: '账号未连接，无法投喂' },
  { path: '/api/activity/dog-state', method: 'getDogReadPanel', field: 'state', offline: '账号未连接，暂时无法读取游戏状态', args: [] },
  { path: '/api/activity/collection-state', method: 'getCollectionReadPanel', field: 'state', offline: '账号未连接，暂时无法读取游戏状态', args: [] },
];
const [mail, update, feed, dog, collectionPanel] = guardedRoutes;
const owner = { username: 'synthetic-owner', role: 'user' };
const nextOwner = { username: 'synthetic-next-owner', role: 'user' };
const admin = { username: 'synthetic-admin', role: 'admin' };
const feedRequest = { confirmed: true, dogId: 'synthetic-dog', foodId: 90004 };
const changed = { ok: false, error: '账号连接或状态已变化，请刷新后核对' };
const forbidden = { ok: false, error: '无权访问此账号' };

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function guardedFixture() {
  const handlers = new Map(), calls = [], loaders = new Map();
  const account = { id: 'synthetic-query', username: owner.username };
  const otherAccount = { id: 'synthetic-other', username: owner.username };
  const accounts = [account, otherAccount];
  const connections = new Map(accounts.map(({ id }) => [id, 'A']));
  const provider = {
    getAccounts: () => ({ accounts }),
    getStatus: id => ({ connection: { connected: connections.get(id) !== null } }),
    getGamePanelReadScope: id => `${id}:${connections.get(id)}`,
  };
  for (const route of guardedRoutes) {
    provider[route.method] = (...args) => {
      calls.push({ method: route.method, args });
      return loaders.get(route)?.() ?? { marker: route.method };
    };
  }
  const { createAdminAccountAccess } = require('../src/controllers/admin-account-access');
  const access = createAdminAccountAccess({ store: { getGlobalWxConfig: () => ({ userIsolation: true }) }, getProvider: () => provider });
  const register = (url, handler) => handlers.set(url, handler);
  require('../src/controllers/admin-game-update-routes').registerAdminGameUpdateRoutes({
    app: { get: register, post: register }, provider, ...access,
    sendProviderError: (res, error) => res.status(502).json({ ok: false, error: error.message }),
  });
  function request(route, currentUser = owner, accountId = account.id) {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    return Promise.resolve(handlers.get(route.path)({
      headers: { 'x-account-id': accountId }, currentUser, body: feedRequest,
    }, res)).then(() => ({ code: res.code, body: res.body }));
  }
  function hold(route) {
    const result = deferred(), dispatched = deferred();
    loaders.set(route, () => {
      dispatched.resolve();
      return result.promise;
    });
    return { ...result, dispatched: dispatched.promise };
  }
  return {
    account, otherAccount, calls, request, hold,
    reset: route => loaders.delete(route),
    connect: scope => connections.set(account.id, scope),
    transfer: () => { account.username = nextOwner.username; },
  };
}

for (const route of guardedRoutes) {
  test(`${route.path} blocks a successful reply after account transfer`, async () => {
    const f = guardedFixture(), rpc = f.hold(route);
    const pending = f.request(route);
    await rpc.dispatched;
    f.transfer();
    rpc.resolve({ marker: 'previous account state' });
    assert.deepEqual(await pending, { code: 403, body: forbidden });
    assert.equal(f.calls.length, 1);
  });

  test(`${route.path} hides a late error after account transfer and disconnect`, async () => {
    const f = guardedFixture(), rpc = f.hold(route);
    const pending = f.request(route);
    await rpc.dispatched;
    f.transfer();
    f.connect(null);
    rpc.reject(new Error('old Worker detail'));
    assert.deepEqual(await pending, { code: 403, body: forbidden });
    assert.equal(f.calls.length, 1);
  });

  for (const scope of [null, 'B']) {
    for (const failed of [false, true]) {
      test(`${route.path} blocks a late ${failed ? 'error' : 'success'} after ${scope ? 'replacement' : 'disconnect'}`, async () => {
        const f = guardedFixture(), rpc = f.hold(route);
        const pending = f.request(route);
        await rpc.dispatched;
        f.connect(scope);
        if (failed) rpc.reject(new Error('old Worker detail'));
        else rpc.resolve({ marker: 'previous connection state' });
        assert.deepEqual(await pending, { code: 409, body: changed });
        assert.equal(f.calls.length, 1);
      });
    }
  }

  test(`${route.path} preserves offline, successful and ordinary error responses`, async () => {
    const f = guardedFixture();
    f.connect(null);
    assert.deepEqual(await f.request(route), { code: 200, body: { ok: false, error: route.offline } });
    assert.deepEqual(f.calls, []);
    f.connect('A');
    const result = { ok: true, [route.field]: { marker: route.method } };
    if (route.field === 'state') result.upstreamCached = false;
    assert.deepEqual(await f.request(route), { code: 200, body: result });
    assert.deepEqual(f.calls, [{ method: route.method, args: [f.account.id, ...(route.args ?? [feedRequest])] }]);
    if (route === feed) assert.equal(f.calls[0].args[1], feedRequest);
    f.connect('B');
    const rpc = f.hold(route);
    const pending = f.request(route);
    await rpc.dispatched;
    rpc.reject(new Error('ordinary Worker error'));
    assert.deepEqual(await pending, { code: 502, body: { ok: false, error: 'ordinary Worker error' } });
  });
}

for (const route of [dog, collectionPanel]) {
  test(`${route.path} coalesces two requesters and rechecks access to the shared result and cache`, async () => {
    const f = guardedFixture(), rpc = f.hold(route), state = { marker: 'shared' };
    const formerOwner = f.request(route);
    const elevated = f.request(route, admin);
    await rpc.dispatched;
    f.transfer();
    rpc.resolve(state);
    assert.deepEqual(await formerOwner, { code: 403, body: forbidden });
    const cached = { code: 200, body: { ok: true, state, upstreamCached: true } };
    assert.deepEqual(await elevated, cached);
    assert.deepEqual(await f.request(route, nextOwner), cached);
    assert.equal(f.calls.length, 1);
  });

  test(`${route.path} dispatches a coalesced read for the requester who still has access`, async () => {
    const f = guardedFixture();
    const formerOwner = f.request(route);
    const elevated = f.request(route, admin);
    f.transfer();
    assert.deepEqual(await formerOwner, { code: 403, body: forbidden });
    assert.equal((await elevated).body.ok, true);
    assert.equal(f.calls.length, 1);
  });

  test(`${route.path} checks authorization before deferred dispatch without caching its rejection`, async () => {
    const f = guardedFixture();
    const formerOwner = f.request(route);
    f.transfer();
    assert.deepEqual(await formerOwner, { code: 403, body: forbidden });
    assert.equal(f.calls.length, 0);
    assert.equal((await f.request(route, nextOwner)).body.ok, true);
    assert.equal(f.calls.length, 1);
  });

  for (const failed of [false, true]) {
    test(`${route.path} isolates old ${failed ? 'failure' : 'success'} and cleanup when A returns after B`, async () => {
      const f = guardedFixture(), old = f.hold(route);
      const first = f.request(route);
      await old.dispatched;
      f.connect('B');
      f.reset(route);
      assert.equal((await f.request(mail)).body.ok, true);
      f.connect('A');
      const fresh = f.hold(route);
      const second = f.request(route);
      // Resolve the new gate even when the old implementation incorrectly joins the first request.
      fresh.resolve({ marker: 'new A' });
      await Promise.resolve();
      if (failed) old.reject(new Error('old A detail'));
      else old.resolve({ marker: 'old A' });
      assert.deepEqual(await first, { code: 409, body: changed });
      assert.deepEqual(await second, { code: 200, body: { ok: true, state: { marker: 'new A' }, upstreamCached: false } });
      assert.equal((await f.request(route)).body.upstreamCached, true);
      assert.equal(f.calls.length, 3);
    });
  }
}

for (const failed of [false, true]) {
  test(`feeding invalidates an in-flight dog read before a late ${failed ? 'failure' : 'success'}`, async () => {
    const f = guardedFixture(), old = f.hold(dog);
    const pending = f.request(dog);
    await old.dispatched;
    assert.equal((await f.request(feed)).body.ok, true);

    const fresh = f.hold(dog);
    const next = f.request(dog);
    await fresh.dispatched;
    fresh.resolve({ marker: 'after feeding' });
    if (failed) old.reject(new Error('earlier dog read failed'));
    else old.resolve({ marker: 'before feeding' });

    assert.deepEqual(await pending, { code: 409, body: changed });
    assert.deepEqual((await next).body.state, { marker: 'after feeding' });
    assert.deepEqual((await f.request(dog)).body.state, { marker: 'after feeding' });
    assert.equal(f.calls.length, 3);
  });

  test(`feeding ${failed ? 'failure' : 'success'} refreshes only the same account and generation dog cache after completion`, async () => {
    const f = guardedFixture();
    await f.request(dog);
    await f.request(dog, owner, f.otherAccount.id);
    await f.request(collectionPanel);
    const rpc = f.hold(feed);
    const pending = f.request(feed);
    await rpc.dispatched;
    assert.equal((await f.request(dog)).body.upstreamCached, true);
    if (failed) rpc.reject(new Error('ordinary feeding failure'));
    else rpc.resolve({ fed: true });
    assert.equal((await pending).code, failed ? 502 : 200);
    assert.equal((await f.request(dog)).body.upstreamCached, false);
    assert.equal((await f.request(dog, owner, f.otherAccount.id)).body.upstreamCached, true);
    assert.equal((await f.request(collectionPanel)).body.upstreamCached, true);
    assert.equal(f.calls.length, 5);
  });

  test(`old feeding ${failed ? 'failure' : 'success'} preserves dog and collection caches after A returns`, async () => {
    const f = guardedFixture(), rpc = f.hold(feed);
    const pending = f.request(feed);
    await rpc.dispatched;
    f.connect('B');
    await f.request(update);
    f.connect('A');
    assert.equal((await f.request(dog)).body.upstreamCached, false);
    assert.equal((await f.request(collectionPanel)).body.upstreamCached, false);
    if (failed) rpc.reject(new Error('old feeding detail'));
    else rpc.resolve({ fed: true });
    assert.deepEqual(await pending, { code: 409, body: changed });
    assert.equal((await f.request(dog)).body.upstreamCached, true);
    assert.equal((await f.request(collectionPanel)).body.upstreamCached, true);
    assert.equal(f.calls.length, 4);
  });
}

test('real provider binds read cache scope to the worker, account and actual connection epochs', async () => {
  const { createDataProvider } = require('../src/runtime/data-provider');
  const account = { id: 'synthetic-query', platform: 'wx', wxid: 'synthetic-binding' }, calls = [];
  const facts = { host: { hostId: 'synthetic-host' }, game: { connected: true, connectionEpoch: 1, loginEpoch: 1 }, business: { ready: true, epoch: 'one' } };
  const workers = { 'synthetic-query': { status: { connection: { connected: true } }, process: { persistentSession: true, sessionFacts: facts } } };
  const provider = createDataProvider({ workers, getAccounts: () => ({ accounts: [account] }), callWorkerApi: async (...args) => { calls.push(args); return {}; } });
  const original = provider.getGamePanelReadScope(account.id); facts.sequence = 20; assert.equal(provider.getGamePanelReadScope(account.id), original);
  facts.game.connectionEpoch = 2; assert.notEqual(provider.getGamePanelReadScope(account.id), original); account.wxid = 'synthetic-new-binding'; const changed = provider.getGamePanelReadScope(account.id); assert.notEqual(changed, original);
  facts.game.connected = undefined; assert.throws(() => provider.getGamePanelReadScope(account.id), /未就绪/); facts.game.connected = true;
  await provider.getCollectionReadPanel(account.id); await provider.getDogReadPanel(account.id); assert.deepEqual(calls, [[account.id, 'getCollectionReadPanel'], [account.id, 'getDogReadPanel']]);
});

// A new connection scope must not inherit the warehouse panel's older inventory.
test('a fresh dog read observes changed Bag inventory instead of the old panel cache', async () => {
  const f = fixture(dogBody()); assert.equal((await f.getDogReadPanel()).foods[0].countDec, '7');
  f.setFoodCount(3); assert.equal((await f.getDogReadPanel()).foods[0].countDec, '3');
  assert.equal(f.calls.filter(row => row.method === 'Bag').length, 2);
  assert.equal(f.calls.filter(row => row.method === 'GetDogInfo').length, 2);
});
