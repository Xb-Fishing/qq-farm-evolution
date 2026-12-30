const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os'); const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const prefix = path.resolve(fs.realpathSync(os.tmpdir()), 'manual-commerce-test-');
assert.equal(path.dirname(prefix), fs.realpathSync(os.tmpdir()));
const temporary = fs.mkdtempSync(prefix); process.env.FARM_DATA_DIR = temporary;
const proto = require('../src/utils/proto');
const config = require('../src/config/gameConfig');
const sources = ['manual-commerce.js', 'mall.js', 'farm-api.js', 'warehouse.js', 'commerce-ledger.js', 'bag-sale.js', 'dog-feeding.js', 'bag-reader.js', 'mall-orders.js'].map(name => path.resolve(__dirname, '../src/services', name));
sources.push(require.resolve('./fixtures/retired-qingmei-supply'));
const before = sources.map(file => [file, fs.readFileSync(file), fs.statSync(file).mode]);
// Keep routine commerce fixtures outside the last 30 seconds of the Beijing day.
// Each isolated VM gets its own clock, without freezing the runner or other tests.
const commerceTime = Date.parse('2026-12-19T12:00:00+08:00');
function evaluate(file, mocks, env, bridge) {
  const mod = { exports: {} }; const original = createRequire(file);
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', 'exports', 'process', 'globalThis', 'Date'])(
    name => Object.hasOwn(mocks, name) ? mocks[name] : original(name), mod, mod.exports, { env }, bridge, bridge.Clock);
  return mod.exports;
}
function varint(value) { let n = BigInt(value); const bytes = []; do { const b = Number(n & 127n); n >>= 7n; bytes.push(b | (n ? 128 : 0)); } while (n); return bytes; }
function itemBytes(id, count) { return Buffer.from([8, ...varint(id), 16, ...varint(count)]); }
function fixture(now = commerceTime) {
  const dir = fs.mkdtempSync(path.join(temporary, 'case-')); assert.equal(path.dirname(dir), temporary);
  const state = { dir, connected: true, ws: {}, epoch: 1, sends: [], failWrite: false, readGate: null, writeGate: null,
    error: null, badReply: false, wallet: { gid: 123, level: 10, gold: '100000', coupon: '100000', diamond: '100000', goldBean: '100000' },
    goods: { goods_id: 1002, name: '10小时有机化肥', price: itemBytes(1002, 42), item_ids: [itemBytes(80011, 2), itemBytes(80013, 1)], enabled: true },
    shopGoods: { id: '7', item_id: '20001', item_count: '1', price: '5', limit_count: '10', bought_num: '0', unlocked: true, conds: [{ type: 1, param: '1' }] },
    bag: [{ id: '40001', uid: '9007199254740993', count: '10' }] };
  const env = { ...process.env, FARM_SESSION_BUSINESS: '', FARM_DATA_DIR: dir, FARM_ACCOUNT_ID: 'synthetic-commerce' };
  const bridge = { Clock: class extends Date { static now() { return now; } }, __farmSessionBridge: { readFacts: () => ({ game: { connectionEpoch: state.epoch, loginEpoch: 1 } }) } };
  const network = { getWs: () => state.ws, isConnected: () => state.connected, getUserState: () => state.wallet, networkEvents: new EventEmitter(),
    sendMsgAsync: async (service, method, body) => {
      const { types } = proto;
      state.sends.push({ method, body: Buffer.from(body) });
      if (['GetMallListBySlotType', 'ShopInfo', 'Bag'].includes(method)) { if (state.readGate) await state.readGate; if (state.readError) throw state.readError; }
      const encode = (type, object) => ({ body: type.encode(type.create(object)).finish() });
      if (method === 'GetRechargeInfo') {
        assert.equal(service, 'gamepb.paypb.PayService');
        assert.equal(types.GetRechargeInfoRequest.decode(body).source, 'MallUI');
        const reply = encode(types.GetRechargeInfoReply, { recharge_infos: state.diamonds });
        if (state.readGate) await state.readGate;
        if (state.readError) throw state.readError;
        return reply;
      }
      if (method === 'GetMallListBySlotType') {
        const query = types.GetMallListBySlotTypeRequest.decode(body);
        if (query.slot_type === 5 && state.featuredError) throw state.featuredError;
        const goods = query.slot_type === 5 ? state.featured || [] : state.list || [state.goods];
        return encode(types.GetMallListBySlotTypeResponse, { goods_list: goods.map(item => types.MallGoods.encode(types.MallGoods.create(item)).finish()) });
      }
      if (method === 'ShopInfo') {
        const id = Number(types.ShopInfoRequest.decode(body).shop_id);
        if (id === 4 && state.propsError) throw state.propsError;
        return encode(types.ShopInfoReply, { goods_list: id === 4 ? state.propsGoods || [] : [state.shopGoods] });
      }
      if (method === 'Bag' && state.bagFailure) throw state.bagFailure;
      if (method === 'Bag') return encode(types.BagReply, { item_bag: { items: state.bag } });
      if (state.writeGate) await state.writeGate;
      if (state.error) throw state.error;
      if (state.badReply) return { body: Buffer.alloc(0) };
      if (method === 'Purchase') { const request = types.PurchaseRequest.decode(body); return encode(types.PurchaseResponse, state.reply?.(request) || { goods_id: request.goods_id, count: request.count }); }
      if (method === 'BuyGoods' && state.propsReply) return encode(types.BuyGoodsReply, state.propsReply);
      if (method === 'BuyGoods') { const request = types.BuyGoodsRequest.decode(body); return encode(types.BuyGoodsReply, { get_items: [{ id: state.shopGoods.item_id, count: String(BigInt(request.num.toString()) * BigInt(state.shopGoods.item_count)) }] }); }
      if (method === 'Sell') { const request = types.SellRequest.decode(body); if (state.saleReply) return encode(types.SellReply, state.saleReply(request)); return encode(types.SellReply, { sell_items: request.items, get_items: [{ id: '1001', count: '30' }] }); }
      throw new Error('Unexpected synthetic method');
    } };
  const gameConfig = { ...config, getItemById(id) {
    if (Number(id) === 40001) return { id: 40001, name: '合成果实', price: 3, price_id: 1001, sells: '1001:3' };
    if (Number(id) === 40002) return { id: 40002, name: '条件材料', price: 3, price_id: 1001, sell_cond: 'condition' };
    if (Number(id) === 700001) return { id: 700001, name: '合成藏品', type: 99 };
    return config.getItemById(id);
  }, getPlantByFruitId: id => [40001, 40002].includes(Number(id)) ? { id: 1 } : null };
  const mocks = { './stats': { recordOperation: (_kind, count) => { state.soldStats = (state.soldStats || 0) + count; } }, './mall': new Proxy({}, { get: (_, key) => mall[key] }), './farm-api': new Proxy({}, { get: (_, key) => farm[key] }), '../utils/network': network, '../config/gameConfig': gameConfig, '../utils/proto': proto,
    './own-quiet-priority': { wrapSend: value => value }, '../models/store': { isAutomationOn: () => state.enabled === true, getFertilizerBuyOrganicCount: () => state.target, getPauseRemainMs: () => state.paused ? 60000 : 0 },
    '../config/runtime-paths': { getDataDir: () => dir } };
  const fakeFs = new Proxy(fs, { get(target, key) { if (key === 'renameSync') return (...args) => { assert.ok(path.resolve(args[0]).startsWith(dir + path.sep)); if (state.failWrite) throw new Error('synthetic persistence failure'); return fs.renameSync(...args); }; return target[key]; } });
  const scoped = { ...mocks, 'node:fs': fakeFs };
  scoped['./mall-orders'] = evaluate(sources[8], scoped, env, bridge);
  function loadCommerce() {
    scoped['./commerce-ledger'] = evaluate(sources[4], scoped, env, bridge);
    scoped['./bag-sale'] = evaluate(sources[5], scoped, env, bridge);
    scoped['./dog-feeding'] = evaluate(sources[6], scoped, env, bridge);
    return evaluate(sources[0], scoped, env, bridge);
  }
  const mall = evaluate(sources[1], scoped, env, bridge);
  const farm = evaluate(sources[2], scoped, env, bridge);
  scoped['./bag-reader'] = evaluate(sources[7], scoped, env, bridge);
  const warehouse = evaluate(sources[3], scoped, env, bridge);
  Object.assign(scoped, { './warehouse': warehouse, './mall': mall, './farm-api': farm });
  const manual = loadCommerce();
  const writes = () => state.sends.filter(row => ['Purchase', 'BuyGoods', 'Sell'].includes(row.method));
  const mallRequest = () => ({ goodsId: state.goods.goods_id, count: '2', quoteFingerprint: mall.buildMallGoodsPanelEntry(proto.types.MallGoods.decode(proto.types.MallGoods.encode(proto.types.MallGoods.create(state.goods)).finish()), 0).quoteFingerprint, operationId: 'synthetic_operation_12345' });
  const shopRequest = () => ({ shopKind: 'seed', goodsId: '7', count: '2', quoteFingerprint: manual.shopPanelFields(state.shopGoods, 'seed', 1).quoteFingerprint, operationId: 'synthetic_operation_12345' });
  const saleRequest = () => ({ items: [{ id: 40001, uid: '9007199254740993', count: '3' }], quotes: { 40001: manual.quoteFingerprint(manual.bagItemQuote(40001, state.bag)) }, operationId: 'synthetic_operation_12345', explicitBatch: true });
  const supply = () => evaluate(sources[9], {
    '../../src/services/commerce-ledger': scoped['./commerce-ledger'],
    '../../src/services/mall': scoped['./mall'],
    '../../src/services/bag-reader': scoped['./bag-reader'],
  }, env, bridge);
  return { supply, reader: scoped["./bag-reader"], reload: loadCommerce, state, manual, mall, warehouse, farm, mallRequest, shopRequest, saleRequest, writes, env };
}
test.before(async () => { await proto.loadProto(); });
test.after(() => {
  for (const [file, bytes, mode] of before) { assert.deepEqual(fs.readFileSync(file), bytes); assert.equal(fs.statSync(file).mode, mode); }
  fs.rmSync(temporary, { recursive: true, force: true });
});
test('default mall chain encodes exactly one confirmed order; operation id replay does not purchase again', async () => {
  const f = fixture(); const request = f.mallRequest();
  await f.manual.guardedMallPurchase(request); assert.equal(f.writes().length, 1);
  const sent = proto.types.PurchaseRequest.decode(f.writes()[0].body); assert.equal(sent.goods_id, 1002); assert.equal(sent.count, 2);
  assert.equal((await f.manual.guardedMallPurchase(request)).replayed, true); assert.equal(f.writes().length, 1);
});
test('invalid quantities, stale prices, unknown balances and exhausted limits produce zero writes', async () => {
  for (const value of [0, -1, 1.2, '', Number.NaN, 100, true]) {
    const f = fixture(); await assert.rejects(f.manual.guardedMallPurchase({ ...f.mallRequest(), count: value })); assert.equal(f.writes().length, 0);
  }
  for (const kind of ['price', 'balance', 'limit', 'free-conflict', 'absent-price', 'unknown-product', 'bad-limit']) {
    const f = fixture(); const request = f.mallRequest();
    if (kind === 'price') f.state.goods.price = itemBytes(1002, 43);
    if (kind === 'balance') delete f.state.wallet.coupon;
    if (kind === 'limit') { f.state.goods.limit = Buffer.from([8, 1, 16, 1, 24, 1]); request.quoteFingerprint = f.mallRequest().quoteFingerprint; }
    if (kind === 'free-conflict') f.state.goods.is_free = true;
    if (kind === 'absent-price') delete f.state.goods.price;
    if (kind === 'unknown-product') f.state.goods.goods_id = 999999;
    if (kind === 'bad-limit') { f.state.goods.is_limited = true; delete f.state.goods.limit; }
    await assert.rejects(f.manual.guardedMallPurchase(request)); assert.equal(f.writes().length, 0, kind);
  }
});
test('same-target unknown result survives module reload and changing the requested quantity', async () => {
  const f = fixture(); f.state.error = new Error('synthetic timeout');
  await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), { code: 'COMMERCE_UNKNOWN' });
  f.state.error = null;
  await assert.rejects(f.reload().guardedMallPurchase({ ...f.mallRequest(), count: '1', operationId: 'another_operation_12345' }), { code: 'COMMERCE_PENDING' });
  assert.equal(f.writes().length, 1);
  const records = fs.readdirSync(path.join(f.state.dir, 'manual-commerce')); assert.equal(records.length, 1);
  assert.equal(fs.statSync(path.join(f.state.dir, 'manual-commerce', records[0])).mode & 0o777, 0o600);
});
test('empty typed replies and business rejections retain claims; only proven unsent budget errors can release', async () => {
  for (const kind of ['empty', 'business', 'untrusted-local', 'budget']) {
    const f = fixture();
    if (kind === 'empty') f.state.badReply = true;
    else f.state.error = Object.assign(new Error('synthetic'), kind === 'business' ? { isServerBusinessError: true } : kind === 'budget' ? { isGovernedRejection: true, governedReason: 'budget_total' } : { isLocalRequestRejection: true });
    await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()));
    f.state.badReply = false; f.state.error = null;
    if (kind === 'budget') await f.manual.guardedMallPurchase({ ...f.mallRequest(), operationId: 'another_operation_12345' });
    else await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), { code: 'COMMERCE_PENDING' });
  }
});
test('busy operations are rejected, account/connection changes during fresh reads fence the write', async () => {
  const f = fixture(); let resolve; f.state.readGate = new Promise(done => { resolve = done; });
  const first = f.manual.guardedMallPurchase(f.mallRequest());
  await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), { code: 'COMMERCE_BUSY' });
  f.state.epoch++; resolve(); await assert.rejects(first, { code: 'COMMERCE_OWNER' }); assert.equal(f.writes().length, 0);
});
test('persistence failure, corrupt journal and symlink ancestor fail before writes', async () => {
  const f = fixture(); f.state.failWrite = true;
  await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), { code: 'COMMERCE_PERSIST' }); assert.equal(f.writes().length, 0);
  f.state.failWrite = false;
  const dir = path.join(f.state.dir, 'manual-commerce'); const file = path.join(dir, `${f.manual.commerceAccountKey()}.json`);
  assert.ok(file.startsWith(f.state.dir + path.sep)); fs.writeFileSync(file, '{', { mode: 0o600 });
  await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), { code: 'COMMERCE_JOURNAL' }); assert.equal(f.writes().length, 0);
  const another = fixture(); fs.symlinkSync(dir, path.join(another.state.dir, 'manual-commerce'));
  await assert.rejects(another.manual.guardedMallPurchase(another.mallRequest())); assert.equal(another.writes().length, 0);
});
test('ordinary shop uses fresh real ShopInfo and exact 64-bit price in the encoded BuyGoods request', async () => {
  const f = fixture(); f.state.shopGoods.price = '9007199254740993'; f.state.wallet.gold = '9223372036854775807';
  await f.manual.guardedShopPurchase(f.shopRequest()); assert.equal(f.writes().length, 1);
  const request = proto.types.BuyGoodsRequest.decode(f.writes()[0].body); assert.equal(request.price.toString(), '9007199254740993'); assert.equal(request.num.toString(), '2');
  const denied = fixture(); const quote = denied.shopRequest(); denied.state.shopGoods.conds.push({ type: 2, param: '1' });
  await assert.rejects(denied.manual.guardedShopPurchase(quote), { code: 'COMMERCE_COND' }); assert.equal(denied.writes().length, 0);
});
test('partial sale preserves 64-bit UID and quantity through real Bag and Sell encoders; DTO carries exact revisions', async () => {
  const f = fixture(); f.state.bag[0].count = '9007199254740995';
  const request = f.saleRequest(); request.items[0].count = '9007199254740993';
  await f.manual.guardedBagSale(request);
  const sent = proto.types.SellRequest.decode(f.writes()[0].body); assert.equal(sent.items[0].uid.toString(), '9007199254740993'); assert.equal(sent.items[0].count.toString(), '9007199254740993');
  const detail = await f.warehouse.getBagDetail(); assert.equal(detail.originalItems[0].uidDec, '9007199254740993'); assert.equal(detail.items[0].countDec, '9007199254740995'); assert.match(detail.items[0].saleQuoteFingerprint, /^[a-f0-9]{64}$/);
});
test('sale rejects unknown/conditional material, changed inventory, duplicate UIDs and mismatched prices with zero writes', async () => {
  for (const kind of ['collectible', 'conditional', 'stale', 'duplicate', 'price']) {
    const f = fixture(); const request = f.saleRequest();
    if (kind === 'collectible' || kind === 'conditional') { const id = kind === 'collectible' ? 700001 : 40002; request.items[0].id = id; f.state.bag[0].id = String(id); request.quotes = { [id]: f.manual.quoteFingerprint(f.manual.bagItemQuote(id, f.state.bag)) }; }
    if (kind === 'stale') f.state.bag[0].count = '1';
    if (kind === 'duplicate') request.items.push({ ...request.items[0] });
    if (kind === 'price') request.quotes[40001] = '0'.repeat(64);
    await assert.rejects(f.manual.guardedBagSale(request)); assert.equal(f.writes().length, 0, kind);
  }
});
test('default decoded goods preserve proto omitted enabled semantics and strict expiry, while no unknown page is fabricated', () => {
  const f = fixture(); delete f.state.goods.enabled;
  const entry = f.mall.buildMallGoodsPanelEntry(proto.types.MallGoods.decode(proto.types.MallGoods.encode(proto.types.MallGoods.create(f.state.goods)).finish()), 0);
  assert.equal(entry.enabled, true); assert.equal(entry.zone, 'packages');
  f.state.goods.end_time = Math.floor(commerceTime / 1000);
  assert.equal(f.mall.buildMallGoodsPanelEntry(f.state.goods, 0).expired, true);
});

test('default panel readers coalesce/cool down reads and invalidate across owner changes and purchases', async () => {
  const f = fixture();
  await Promise.all([f.mall.getMallCatalogForPanel(), f.mall.getMallCatalogForPanel()]);
  await f.mall.getMallCatalogForPanel();
  assert.deepEqual(f.state.sends.map(row => proto.types.GetMallListBySlotTypeRequest.decode(row.body).slot_type), [1, 5]);
  await Promise.all([f.mall.getRegularShopForPanel(2), f.mall.getRegularShopForPanel(2)]);
  assert.equal(f.state.sends.filter(row => row.method === 'ShopInfo').length, 1);
  await f.farm.buyGoods('7', '1', '5'); await f.mall.getRegularShopForPanel(2);
  assert.equal(f.state.sends.filter(row => row.method === 'ShopInfo').length, 2);
  const failed = fixture(); failed.state.readError = new Error('synthetic read failure');
  await assert.rejects(failed.mall.getMallCatalogForPanel());
  await assert.rejects(failed.mall.getMallCatalogForPanel(), /冷却/);
  assert.equal(failed.state.sends.length, 1);
  failed.state.readError = null; failed.state.epoch++;
  await failed.mall.getMallCatalogForPanel(); assert.equal(failed.state.sends.length, 3);
});

test('analytics only uses explicit single-seed prices from decoded replies in the existing shop cache', async () => {
  const { parseSeedShopOverrides } = require('../src/services/analytics');
  for (const scenario of [
    { price: undefined, level: undefined, count: '1', expected: undefined },
    { price: '0', level: '0', count: '1', expected: { price: 0, requiredLevel: 0 } },
    { price: '20', level: '1', count: '2', expected: { price: undefined, requiredLevel: 1 } },
  ]) {
    const f = fixture();
    const seedId = Number(f.state.shopGoods.item_id);
    f.state.shopGoods.item_count = scenario.count;
    if (scenario.price === undefined) delete f.state.shopGoods.price;
    else f.state.shopGoods.price = scenario.price;
    f.state.shopGoods.conds = scenario.level === undefined ? [{ type: 1 }] : [{ type: 1, param: scenario.level }];

    assert.equal(f.mall.readCachedSeedShopForAnalytics(), undefined);
    assert.equal(f.state.sends.length, 0);
    const panel = await f.mall.getRegularShopForPanel(2);
    assert.equal(panel.goods_list[0].price, scenario.price ?? '0');
    assert.equal(panel.goods_list[0].conds[0].param, scenario.level ?? '0');
    assert.equal(Object.getOwnPropertySymbols(structuredClone(panel)).length, 0);

    const snapshot = f.mall.readCachedSeedShopForAnalytics();
    const cached = snapshot.reply;
    assert.equal(f.mall.readCachedSeedShopForAnalytics().revision, snapshot.revision);
    assert.equal(parseSeedShopOverrides(cached).get(seedId)?.price, scenario.expected?.price);
    assert.equal(parseSeedShopOverrides(cached).get(seedId)?.requiredLevel, scenario.expected?.requiredLevel);
    assert.equal(f.state.sends.filter(row => row.method === 'ShopInfo').length, 1);

    await f.farm.buyGoods('7', '1', '5');
    assert.equal(f.mall.readCachedSeedShopForAnalytics(), undefined);
    assert.equal(f.state.sends.filter(row => row.method === 'ShopInfo').length, 1);

    await f.mall.getRegularShopForPanel(2);
    assert.notEqual(f.mall.readCachedSeedShopForAnalytics().revision, snapshot.revision);
    f.state.ws = {};
    assert.equal(f.mall.readCachedSeedShopForAnalytics(), undefined);
  }
});

test('a read finishing after connection replacement cannot overwrite the new cached catalog', async () => {
  const f = fixture(); let resolve;
  f.state.readGate = new Promise(done => { resolve = done; });
  const old = f.mall.getMallCatalogForPanel();
  f.state.epoch++; f.state.readGate = null;
  const current = await f.mall.getMallCatalogForPanel();
  resolve(); await assert.rejects(old, /已变更/);
  assert.equal(await f.mall.getMallCatalogForPanel(), current);
});
test('a definite business rejection pauses an unchanged offer; only a fresh changed quote permits an explicit new order', async () => {
  const f = fixture(); f.state.error = Object.assign(new Error('synthetic rejection'), { isServerBusinessError: true, serverErrorCode: 1000019 });
  await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), { code: 'COMMERCE_REJECTED' });
  f.state.error = null;
  await assert.rejects(f.manual.guardedMallPurchase({ ...f.mallRequest(), count: '1', operationId: 'another_operation_12345' }), { code: 'COMMERCE_PENDING' });
  f.state.goods.price = itemBytes(1002, 43);
  await f.manual.guardedMallPurchase({ ...f.mallRequest(), operationId: 'another_operation_12345' });
  assert.equal(f.writes().length, 2);
});
test('invalid confirmation payloads stop before any upstream read, not merely before writes', async () => {
  for (const patch of [{ operationId: null }, { operationId: 1234567890123456 }, { quoteFingerprint: 'bad' }]) {
    const f = fixture(); await assert.rejects(f.manual.guardedMallPurchase({ ...f.mallRequest(), ...patch }), { code: 'COMMERCE_ARGS' }); assert.equal(f.state.sends.length, 0);
  }
});
test('a pending UID in a later sale group blocks the whole new batch before the first write', async () => {
  const f = fixture(); f.state.bag.push({ id: '40001', uid: '9007199254740994', count: '8' });
  f.state.error = new Error('synthetic timeout');
  const first = f.saleRequest(); first.items[0].uid = '9007199254740994';
  await assert.rejects(f.manual.guardedBagSale(first), { code: 'COMMERCE_UNKNOWN' });
  f.state.error = null;
  const next = f.saleRequest(); next.items.push({ id: 40001, uid: '9007199254740994', count: '1' }); next.operationId = 'another_operation_12345';
  await assert.rejects(f.manual.guardedBagSale(next), { code: 'COMMERCE_PENDING' }); assert.equal(f.writes().length, 1);
});
test('verified free goods with proto3 omitted zero price remain usable and respect the one-item quota', async () => {
  const f = fixture();
  f.state.goods = { goods_id: 1001, name: '每日福利', is_free: true, price: Buffer.alloc(0), item_ids: [itemBytes(80001, 1)], limit: Buffer.from([8, 1, 24, 1]) };
  delete f.state.wallet.coupon;
  const request = { ...f.mallRequest(), count: '1' };
  await f.manual.guardedMallPurchase(request); assert.equal(f.writes().length, 1);
});

test('每日福利在北京时间午夜前 30 秒暂停，跨日按新额度确认', async () => {
  for (const [delta, paused] of [[-31000, false], [-30000, true], [-1, true], [0, false]]) {
    const f = fixture(Date.parse('2026-12-20T00:00:00+08:00') + delta);
    f.state.goods = { goods_id: 1001, name: '每日福利', is_free: true, price: Buffer.alloc(0),
      item_ids: [itemBytes(80001, 1)], limit: Buffer.from([8, 1, 24, 1]) };
    const order = f.manual.guardedMallPurchase({ ...f.mallRequest(), count: '1' });
    if (paused) await assert.rejects(order, { code: 'COMMERCE_PAUSED' });
    else await order;
    assert.equal(f.writes().length, paused ? 0 : 1);
  }
});

test('confirmed manual sales retain existing operation statistics without counting an idempotent receipt twice', async () => {
  const f = fixture(); const request = f.saleRequest();
  await f.manual.guardedBagSale(request); assert.equal(f.state.soldStats, 3);
  await f.manual.guardedBagSale(request); assert.equal(f.state.soldStats, 3); assert.equal(f.writes().length, 1);
});

test('manual sale statistics exclude unsent budgets, unknown results, server refusals and unconfirmed replies', async () => {
  for (const kind of ['budget', 'timeout', 'server-rejection', 'empty-reply']) {
    const f = fixture();
    if (kind === 'empty-reply') f.state.badReply = true;
    else f.state.error = Object.assign(new Error('synthetic sale failure'),
      kind === 'budget' ? { isGovernedRejection: true, governedReason: 'budget_total' }
        : kind === 'server-rejection' ? { isServerBusinessError: true, serverErrorCode: 71 } : {});
    await assert.rejects(f.manual.guardedBagSale(f.saleRequest()));
    assert.equal(f.state.soldStats || 0, 0, kind);
  }
});
test('old uncertain sales can be explicitly reviewed, other stacks remain sellable and stale confirmations cannot sell again', async () => {
  const f = fixture(); const old = f.saleRequest();
  f.state.bag.push({ id: '40001', uid: '78', count: '12' });
  old.quotes = f.saleRequest().quotes;
  f.state.badReply = true;
  await assert.rejects(f.manual.guardedBagSale(old), { code: 'COMMERCE_UNKNOWN' });
  f.state.badReply = false;
  const readItem = async () => (await f.warehouse.getBagDetail()).items.find(row => row.id === 40001);
  const item = await readItem();
  const review = { id: 40001, confirmed: true, quote: item.saleQuoteFingerprint, holds: item.saleHolds.map(hold => hold.token) };
  assert.deepEqual(item.saleHolds.map(hold => hold.uid), ['9007199254740993']);
  await assert.rejects(f.manual.reviewBagSale({ ...review, confirmed: false }), { code: 'COMMERCE_ARGS' });
  await assert.rejects(f.manual.reviewBagSale({ ...review, holds: ['obsolete'] }), { code: 'COMMERCE_STALE' });
  await f.manual.guardedBagSale({ ...old, items: [{ id: 40001, uid: '78', count: '1' }], operationId: 'other_stack_12345' });
  const restarted = f.reload();
  assert.equal((await restarted.reviewBagSale(review)).reviewed, 1);
  assert.equal(f.writes().length, 2);
  await assert.rejects(restarted.reviewBagSale(review), { code: 'COMMERCE_STALE' });
  await assert.rejects(restarted.guardedBagSale(old), { code: 'COMMERCE_QUOTE_CHANGED' });
  const fresh = await readItem();
  assert.equal(fresh.saleHolds, undefined);
  assert.notEqual(fresh.saleQuoteFingerprint, old.quotes[40001]);
  await restarted.guardedBagSale({ ...old, operationId: 'new_confirmation_12345', quotes: { 40001: fresh.saleQuoteFingerprint } });
  assert.equal(f.writes().length, 3);
});
test('a currency-only sale needs matching proceeds and the exact fresh stack reduction', async () => {
  for (const [credit, remaining, ok] of [['9','7',true], ['9','8',false], ['8','7',false]]) {
    const f = fixture(); const request = f.saleRequest();
    f.state.saleReply = () => { f.state.bag[0].count = remaining; return { get_items: [{ id: '1001', count: credit }] }; };
    if (ok) await f.manual.guardedBagSale(request);
    else await assert.rejects(f.manual.guardedBagSale(request), { code: 'COMMERCE_UNKNOWN' });
    assert.equal(f.writes().length, 1); assert.equal(f.state.soldStats || 0, ok ? 3 : 0);
    assert.equal((await f.warehouse.getBagDetail()).items[0].saleHolds?.length || 0, ok ? 0 : 1);
  }
});

test('an accepted shop purchase retires even a slow pre-purchase listing', async () => {
  const f = fixture();
  let release;
  f.state.readGate = new Promise(resolve => { release = resolve; });
  const old = f.mall.getRegularShopForPanel(2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.sends.filter(row => row.method === 'ShopInfo').length, 1);
  f.state.readGate = null;
  await f.farm.buyGoods('7', '1', '5');
  f.state.shopGoods.bought_num = '1';
  const current = await f.mall.getRegularShopForPanel(2);
  release();
  await assert.rejects(old, /商品已更新/);
  assert.equal(await f.mall.getRegularShopForPanel(2), current);
  assert.equal(f.state.sends.filter(row => row.method === 'ShopInfo').length, 2);
});

test('untrusted array values cannot act as prices, purchase IDs or quantities', () => {
  const { decimalOf, assertPositiveInt } = require('../src/services/commerce-ledger');
  for (const input of [[1], ['13'], [0], [['3']], { toString: () => '4' }]) {
    assert.equal(decimalOf(input), '');
    assert.throws(() => assertPositiveInt(input, '数量'), { code: 'COMMERCE_ARGS' });
  }
});

function dailyGift(fields = {}) {
  return { goods_id: 1059, name: '看广告礼包', is_free: true, product_type: 1, ad_id: 19,
    limit: Buffer.from([8, 1, 24, 1]), is_limited: true, item_ids: [itemBytes(80001, 5), itemBytes(6011, 2)], ...fields };
}
test('a live zero-cost gift uses the normal confirmed order and one quota even if the free price is omitted', async () => {
  const f = fixture();
  f.state.goods = dailyGift();
  const entry = f.mall.buildMallGoodsPanelEntry(f.state.goods, 0);
  assert.equal(entry.channel, 'ad');
  assert.equal(entry.zone, 'packages');
  assert.equal(entry.price.amountDec, '0');
  assert.equal(entry.invalidReason, null);
  assert.equal(await f.mall.buyFreeGifts(), 1);
  assert.equal(f.mall.getFreeGiftDailyState().doneToday, true);
  assert.equal(f.writes().length, 1);
  assert.deepEqual([...f.writes()[0].body], [8, ...varint(1059), 16, 1]);
  assert.equal(await f.mall.buyFreeGifts(true), 0);
  await assert.rejects(f.reload().guardedMallPurchase({ ...f.mallRequest(), count: '1' }), { code: 'COMMERCE_LIMIT' });
  const panel = await f.mall.getMallCatalogForPanel();
  assert.equal(panel.zones.packages[0].claimState, 'claimed');
  assert.equal(f.writes().length, 1);
});
test('manual and automatic gift claims share the same lock and durable daily receipt', async () => {
  const f = fixture();
  f.state.goods = dailyGift({ goods_id: 1001, name: '每日福利', ad_id: 0, item_ids: [itemBytes(80001, 1)] });
  const request = { ...f.mallRequest(), count: '1' };
  const first = f.manual.guardedMallPurchase(request);
  assert.equal(await f.mall.buyFreeGifts(true), 0);
  await first;
  assert.equal((await f.manual.guardedMallPurchase(request)).replayed, true);
  assert.equal(await f.mall.buyFreeGifts(true), 0);
  assert.equal(f.writes().length, 1);
});
test('unsafe goods and unavailable quotas never trigger an automatic or manual gift write', async () => {
  const now = Math.floor(commerceTime / 1000);
  for (const fields of [
    { price: itemBytes(1002, 1) }, { price: Buffer.from([8]) }, { is_free: false }, { is_owned: true },
    { item_ids: [] }, { item_ids: [Buffer.from([8, 1])] }, { goods_id: 199988 },
    { promotion_start_time: now + 60 }, { promotion_end_time: now - 1 }, { end_time: now - 1 },
    { limit: Buffer.alloc(0) }, { limit: Buffer.from([8, 1, 16, 1, 24, 1]) }, { limit: Buffer.from([8, 1]) },
    { share: { share_only: true } }, { product_type: 0 },
  ]) {
    const f = fixture();
    f.state.goods = dailyGift(fields);
    assert.equal(await f.mall.buyFreeGifts(), 0, JSON.stringify(fields));
    await assert.rejects(f.manual.guardedMallPurchase({ ...f.mallRequest(), count: '1' }));
    assert.equal(f.writes().length, 0);
  }
  const f = fixture();
  f.state.goods = dailyGift();
  f.state.list = [f.state.goods, { ...f.state.goods, price: itemBytes(1002, 42) }];
  assert.equal(await f.mall.buyFreeGifts(), 0);
  await assert.rejects(f.manual.guardedMallPurchase({ ...f.mallRequest(), count: '1' }));
  assert.equal(f.writes().length, 0);
});
test('unknown gift result blocks another send until a fresh quota proves collection, without a false daily success', async () => {
  for (const mode of ['timeout', 'wrong id', 'empty', 'wrong count', 'switch']) {
    const f = fixture();
    f.state.goods = dailyGift();
    if (mode === 'timeout') f.state.error = new Error('synthetic timeout');
    if (mode === 'empty') f.state.badReply = true;
    f.state.reply = () => {
      if (mode === 'switch') f.state.epoch++;
      return { goods_id: mode === 'wrong id' ? 1001 : 1059, count: mode === 'wrong count' ? 2 : 1 };
    };
    assert.equal(await f.mall.buyFreeGifts(), 0, mode);
    assert.equal(f.mall.getFreeGiftDailyState().doneToday, false);
    assert.equal(f.mall.getFreeGiftDailyState().lastClaimAt, 0);
    assert.equal(await f.mall.buyFreeGifts(true), 0);
    assert.equal(f.writes().length, 1);
    f.state.goods.limit = Buffer.from([8, 1, 16, 1, 24, 1]);
    assert.equal(await f.mall.buyFreeGifts(true), 0);
    assert.equal(f.mall.getFreeGiftDailyState().doneToday, true);
    assert.equal(f.writes().length, 1);
  }
});
test('a rejected ad gift leaves regular benefits independent and explains the next step without replaying a rejection', async () => {
  const f = fixture();
  f.state.goods = dailyGift();
  f.state.list = [f.state.goods, dailyGift({ goods_id: 1001, name: '每日福利', ad_id: 0, item_ids: [itemBytes(80001, 1)] })];
  f.state.reply = req => {
    if (Number(req.goods_id) === 1059) throw Object.assign(new Error('not eligible'), { isServerBusinessError: true, serverErrorCode: 18 });
  };
  assert.equal(await f.mall.buyFreeGifts(), 1);
  assert.equal(f.mall.getFreeGiftDailyState().doneToday, true);
  assert.equal(f.mall.getFreeGiftDailyState().adRequired, true);
  const panel = await f.mall.getMallCatalogForPanel();
  assert.equal(panel.zones.packages.find(e => e.goodsId === 1059).claimState, 'requiresAd');
  assert.equal(await f.mall.buyFreeGifts(true), 0);
  assert.equal(f.mall.getFreeGiftDailyState().doneToday, true);
  assert.equal(f.mall.getFreeGiftDailyState().adRequired, true);
  assert.equal(f.writes().length, 2);
});

test('an ad-only quote never sends an order and cannot mask the confirmed regular freebie', async () => {
  for (const reversed of [false, true]) {
    const f = fixture();
    f.state.goods = dailyGift({ ad_only: true });
    f.state.list = [f.state.goods, dailyGift({ goods_id: 1001, ad_id: 0, item_ids: [itemBytes(80001, 1)] })];
    if (reversed) f.state.list.reverse();
    assert.equal(await f.mall.buyFreeGifts(), 1);
    const info = f.mall.getFreeGiftDailyState();
    assert.equal(info.doneToday, true);
    assert.equal(info.adRequired, true);
    assert.equal(info.adManualOnly, false);
    assert.equal(info.lastClaimAt, commerceTime);
    const { zones } = await f.mall.getMallCatalogForPanel();
    assert.equal(zones.packages.find(x => x.goodsId === 1059).claimState, 'requiresAd');
    assert.equal(zones.packages.find(x => x.goodsId === 1001).claimState, 'claimed');
    await assert.rejects(f.manual.guardedMallPurchase({ ...f.mallRequest(), count: '1' }), { code: 'COMMERCE_AD_REQUIRED' });
    assert.equal(await f.mall.buyFreeGifts(true), 0);
    assert.equal(f.mall.getFreeGiftDailyState().doneToday, true);
    assert.deepEqual(f.writes().map(row => [...row.body]), [[8, ...varint(1001), 16, 1]]);
  }
});

test('a manual-only catalogue stays eligible for a late regular offer, never reporting a reward', async () => {
  const f = fixture();
  f.state.goods = dailyGift({ ad_only: true });
  assert.equal(await f.mall.buyFreeGifts(), 0);
  assert.equal(f.mall.getFreeGiftDailyState().doneToday, false);
  assert.equal(f.mall.getFreeGiftDailyState().adManualOnly, true);
  assert.equal(f.mall.getFreeGiftDailyState().lastClaimAt, 0);
  assert.equal(f.writes().length, 0);
  f.state.list = [dailyGift({ goods_id: 1001, ad_id: 0, item_ids: [itemBytes(80001, 1)] })];
  assert.equal(await f.mall.buyFreeGifts(true), 1);
  assert.equal(f.mall.getFreeGiftDailyState().adRequired, false);
  assert.equal(f.mall.getFreeGiftDailyState().doneToday, true);
});

test('an ad reminder cannot resolve a regular failure or a missing receipt', async () => {
  for (const failure of [new Error('synthetic timeout'), Object.assign(new Error('unavailable'),
    { isServerBusinessError: true, serverErrorCode: 18 })]) {
    const f = fixture();
    f.state.list = [dailyGift({ ad_only: true }), dailyGift({ goods_id: 1001, ad_id: 0, item_ids: [itemBytes(80001, 1)] })];
    f.state.error = failure;
    assert.equal(await f.mall.buyFreeGifts(), 0);
    assert.equal(f.mall.getFreeGiftDailyState().doneToday, false);
    assert.equal(f.mall.getFreeGiftDailyState().adRequired, true);
    assert.equal(f.mall.getFreeGiftDailyState().adManualOnly, false);
    assert.equal(await f.mall.buyFreeGifts(true), 0);
    assert.equal(f.mall.getFreeGiftDailyState().doneToday, false);
    assert.equal(f.writes().length, 1);
  }
});

test('a manually claimed ad offer is recognized before considering its playback requirement', async () => {
  const f = fixture();
  f.state.list = [dailyGift({ ad_only: true, limit: Buffer.from([8, 1, 16, 1, 24, 1]) }),
    dailyGift({ goods_id: 1001, ad_id: 0, item_ids: [itemBytes(80001, 1)] })];
  assert.equal(await f.mall.buyFreeGifts(), 1);
  assert.equal(f.mall.getFreeGiftDailyState().doneToday, true);
  assert.equal(f.mall.getFreeGiftDailyState().adRequired, false);
  assert.equal(f.writes().length, 1);
});
test('free claim respects quiet mode, empty reads, connection rolls, persistence failure and unsent budgets', async () => {
  for (const mode of ['paused', 'empty', 'login', 'persist', 'budget']) {
    const f = fixture();
    f.state.goods = dailyGift();
    let release;
    f.state.readGate = new Promise(resolve => { release = resolve; });
    if (mode === 'paused') f.state.paused = true;
    if (mode === 'empty') f.state.list = [];
    if (mode === 'persist') f.state.failWrite = true;
    if (mode === 'budget') f.state.error = Object.assign(new Error('pause'), { isGovernedRejection: true, governedReason: 'budget_total' });
    const call = f.mall.buyFreeGifts();
    if (mode === 'login') f.state.epoch++;
    release();
    assert.equal(await call, 0);
    assert.equal(f.mall.getFreeGiftDailyState().doneToday, false, mode);
    assert.equal(f.writes().length, mode === 'budget' ? 1 : 0, mode);
    Object.assign(f.state, { paused: false, list: null, failWrite: false, error: null });
    assert.equal(await f.mall.buyFreeGifts(true), 1, mode);
  }
});
test('mall batch supports a one-bit success with exact rewards, but never accepts partial or contradictory delivery', async () => {
  for (const [units, allowed] of [[0, false], [1, false], [2, true], [3, false]]) {
    const f = fixture();
    f.state.reply = () => ({ goods_id: 1002, count: 1, reward_items: units ? [itemBytes(80011, 2 * units), itemBytes(80013, units)] : [] });
    if (allowed) await f.manual.guardedMallPurchase(f.mallRequest());
    else await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), { code: 'COMMERCE_UNKNOWN' });
    assert.equal(f.writes().length, 1);
  }
});

test('fertilizer orders only spend confirmed coupons on the intended packs, with a positive target', async () => {
  for (const mode of ['zero', 'unknown', 'short', 'diamond', 'swap', 'price', 'duplicate', 'limit', 'count', 'expired', 'flag', 'type']) {
    const f = fixture();
    const s = f.state;
    if (mode === 'zero') s.wallet.coupon = '0';
    if (mode === 'unknown') delete s.wallet.coupon;
    if (mode === 'short') s.wallet.coupon = '41';
    if (mode === 'diamond') s.goods.price = itemBytes(1004, 5);
    if (mode === 'price') s.goods.price = itemBytes(1002, 43);
    if (mode === 'swap') s.goods.item_ids = [itemBytes(6011, 2)];
    if (mode === 'duplicate') s.list = [s.goods, s.goods];
    if (mode === 'limit') s.goods.limit = Buffer.from([8, 1, 16, 1, 24, 1]);
    if (mode === 'expired') s.goods.end_time = Math.floor(commerceTime / 1000) - 1;
    s.wallet.ticket = 10000;
    assert.equal(await f.mall.autoBuyFertilizer(true, mode === 'type' ? 'any' : 'organic', mode === 'count' ? -1 : 1, { automatic: mode === 'flag' }), 0, mode);
    assert.equal(f.writes().length, 0, mode);
  }
});
test('fertilizer purchase retains only the affordable confirmed batch and holds an uncertain reply', async () => {
  const f = fixture();
  f.state.wallet.coupon = '85';
  assert.equal(await f.mall.autoBuyFertilizer(true, 'organic', 10), 2);
  assert.equal(f.writes().length, 1);
  assert.equal(proto.types.PurchaseRequest.decode(f.writes()[0].body).count, 2);
  f.state.badReply = true;
  assert.equal(await f.mall.autoBuyFertilizer(true, 'organic', 1), 0);
  f.state.badReply = false;
  assert.equal(await f.mall.autoBuyFertilizer(true, 'organic', 1), 0);
  assert.equal(f.writes().length, 2);
});
test('fertilizer rechecks the connection and setting after the catalogue read', async () => {
  for (const change of [{ enabled: false }, { epoch: 2 }, { target: 1 }, { paused: true }]) {
    const f = fixture();
    let resume;
    Object.assign(f.state, { enabled: true, target: 2, readGate: new Promise(resolve => { resume = resolve; }) });
    const task = f.mall.autoBuyFertilizer(true, 'organic', 2, { automatic: true });
    assert.equal(f.state.sends[0].method, 'GetMallListBySlotType');
    Object.assign(f.state, change);
    resume();
    assert.equal(await task, 0);
    assert.equal(f.writes().length, 0);
  }
});
test('missing daily offers do not close the day for later confirmed gifts', async () => {
  for (const fields of [{ is_free: false }, { end_time: Math.floor(commerceTime / 1000) - 5 }, { share: { share_only: true } }]) {
    const f = fixture();
    f.state.goods = dailyGift(fields);
    assert.equal(await f.mall.buyFreeGifts(), 0);
    assert.equal(f.mall.getFreeGiftDailyState().doneToday, false, JSON.stringify(fields));
    assert.equal(f.writes().length, 0);
    f.state.goods = dailyGift();
    assert.equal(await f.mall.buyFreeGifts(true), 1);
    assert.equal(f.mall.getFreeGiftDailyState().doneToday, true);
    assert.equal(f.writes().length, 1);
  }
});

test('featured 1047 checks gold beans and deduplicates the quantity order', async () => {
  const f = fixture();
  const { decorateMallEntry } = require('../src/controllers/admin-mall-routes');
  f.state.goods = { goods_id: 1047, enabled: true, price: itemBytes(1005, 300),
    limit: Buffer.from([8, 2, 24, 50]), is_limited: true, item_ids: [itemBytes(101619, 1)] };
  f.state.list = [];
  f.state.featured = [f.state.goods];
  f.state.wallet.goldBean = 0;
  f.state.bag = [{ id: 1005, count: 900 }];
  const catalog = await f.mall.getMallCatalogForPanel();
  assert.deepEqual(catalog.rpcSlotsRead, [1, 5]);
  const row = catalog.zones.featured[0];
  assert.equal(row.goodsId, 1047);
  assert.equal(catalog.goldBean, '900');
  assert.equal(f.state.wallet.goldBean, 0, 'display correction does not create earnings');
  assert.equal(row.zone, 'featured');
  const panel = goldBean => decorateMallEntry(row, { status: { goldBean } });
  assert.equal(panel(299).canBuy, false);
  assert.equal(panel(catalog.goldBean).canBuy, true);
  assert.equal(panel(300).canBuy, true);
  const req = f.mallRequest();
  await f.manual.guardedMallPurchase(req);
  await f.manual.guardedMallPurchase(req);
  assert.equal(f.writes().length, 1);
  const order = proto.types.PurchaseRequest.decode(f.writes()[0].body);
  const requests = f.state.sends.filter(row => row.method === 'GetMallListBySlotType')
    .map(row => proto.types.GetMallListBySlotTypeRequest.decode(row.body));
  assert.deepEqual(requests.map(r => r.slot_type), [1, 5, 5, 5]);
  assert.ok(requests.slice(1).every(r => r.is_manual_open && r.global_scene_id === 1));
  assert.equal(String(order.goods_id), '1047');
  assert.equal(String(order.count), '2');
});

test('no invented featured inventory on failure, no purchase after withdrawal or price change', async () => {
  const f = fixture();
  f.state.featuredError = new Error('unavailable');
  const panel = await f.mall.getMallCatalogForPanel();
  assert.equal(panel.featuredUnavailable, true);
  assert.equal(panel.zones.packages.length, 1);
  assert.equal(panel.zones.featured.length, 0);
  delete f.state.featuredError;
  f.state.goods = { goods_id: 1047, price: itemBytes(1005, 300), item_ids: [itemBytes(101619, 1)],
    limit: Buffer.from([8, 2, 24, 50]), is_limited: true };
  const request = f.mallRequest();
  await assert.rejects(f.manual.guardedMallPurchase({ ...request, slot: 1 }), /商品已变化/);
  f.state.featured = [{ ...f.state.goods, price: itemBytes(1005, 350) }];
  await assert.rejects(f.manual.guardedMallPurchase(request), /重新确认/);
  assert.equal(f.writes().length, 0);
});

test('bean checkout rereads inventory and blocks stale, missing and ambiguous balances', async () => {
  const f = fixture();
  f.state.goods = { goods_id: 1047, enabled: true, price: itemBytes(1005, 300),
    limit: Buffer.from([8, 2, 24, 50]), is_limited: true, item_ids: [itemBytes(101619, 1)] };
  f.state.list = [];
  f.state.featured = [f.state.goods];
  f.state.bag = [{ id: 1005, count: 601 }];
  assert.equal((await f.mall.getMallCatalogForPanel()).goldBean, '601');
  for (const rows of [[599], [0], [], [600, 600]]) {
    f.state.bag = rows.map(count => ({ id: 1005, count }));
    await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), /余额/);
  }
  assert.equal(f.writes().length, 0);
  f.state.bag = [{ id: 1005, count: 800 }];
  await f.warehouse.getBagDetail();
  assert.equal((await f.mall.getMallCatalogForPanel()).goldBean, '800');
  f.state.wallet.goldBean = 2;
  assert.equal((await f.mall.getMallCatalogForPanel()).goldBean, '');
});

test('unreadable bean balance cannot borrow an old login balance or suppress other offers', async () => {
  const f = fixture();
  const { decorateMallEntry } = require('../src/controllers/admin-mall-routes');
  f.state.featured = [{ goods_id: 1047, enabled: true, price: itemBytes(1005, 300),
    limit: Buffer.from([8, 2, 24, 50]), is_limited: true, item_ids: [itemBytes(101619, 1)] }];
  f.state.bagFailure = new Error('synthetic bag failure');
  const catalog = await f.mall.getMallCatalogForPanel();
  assert.equal(catalog.zones.packages.length, 1);
  const row = decorateMallEntry(catalog.zones.featured[0], { status: { goldBean: catalog.goldBean } });
  assert.equal(row.balanceKnown, false);
  assert.match(row.purchaseBlockedReason, /刷新金豆豆余额/);
  f.state.goods = f.state.featured[0];
  await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), /synthetic bag failure/);
  assert.equal(f.writes().length, 0);
});

function walletDisplay(f) {
  const s = f.state;
  const source = fs.readFileSync(path.resolve(__dirname, '../src/core/worker.js'), 'utf8');
  const start = source.indexOf('if (connected && stats.status) {', source.indexOf('const stats = require(\'../services/stats\').getStats'));
  assert.ok(start > 0);
  const apply = vm.compileFunction(source.slice(start, source.indexOf('const now = Date.now();', start)), ['connected', 'stats', 'require']);
  assert.doesNotThrow(() => apply(true, {}, () => { throw new Error('stats not ready'); }));
  return function display(connected = true) {
    const stats = { status: { diamond: Number(s.wallet.diamond) } };
    apply(connected, stats, () => f.reader);
    return stats.status.diamond;
  };
}

test('mall balance survives ordinary bag reads and is isolated from spending and other sessions', async () => {
  const f = fixture();
  const { state, reader } = f;
  const display = walletDisplay(f);
  state.wallet.diamond = 0;
  state.diamonds = [{ balance: 45 }];
  assert.equal(display(), null);
  state.connected = false;
  assert.equal(await reader.refreshDiamond(), '');
  state.connected = true;
  assert.deepEqual(await Promise.all([reader.refreshDiamond(), reader.refreshDiamond()]), ['45', '45']);
  await reader.getBag();
  assert.equal(await reader.refreshDiamond(), '45');
  assert.deepEqual(state.sends.map(x => x.method), ['GetRechargeInfo', 'Bag']);
  assert.equal(display(), 45);
  assert.equal(reader.diamondDisplay().source, 'mall');
  assert.equal(state.wallet.diamond, 0);
  state.epoch++;
  assert.equal(display(), null);
  state.diamonds = [{ balance: 0 }];
  assert.equal(await reader.refreshDiamond(), '0');
  assert.equal(display(), 0);
  state.wallet.gid++;
  assert.equal(display(), null);
  for (const rows of [[], [{ balance: -1 }], [{ balance: '9007199254740993' }], [{ balance: 4 }, { balance: 3 }]]) {
    state.epoch++;
    state.diamonds = rows;
    assert.equal(await reader.refreshDiamond(), '');
    assert.equal(display(), null);
  }
  assert.equal(f.writes().length, 0);
});

test('an empty proto3 wallet encodes zero but a missing wallet is unavailable', async () => {
  const f = fixture();
  const { reader, state } = f;
  const display = walletDisplay(f);
  state.wallet.diamond = 0;
  state.diamonds = [];
  const notice = bytes => reader.recordDiamond({ type: 'gamepb.paypb.RechargeInfoNotify', body: Buffer.from(bytes) });
  const emptyWallet = [10, 0, 18, 6, 77, 97, 108, 108, 85, 73];
  notice(emptyWallet.slice(2));
  assert.equal(await reader.refreshDiamond(), '');
  assert.equal(display(), null);
  state.epoch++;
  state.diamonds = [{}];
  assert.equal(await reader.refreshDiamond(), '0');
  assert.equal(display(), 0);
  assert.deepEqual(reader.diamondDisplay(), { amount: '0', source: 'mall', matched: false, implicit: true });
  notice(emptyWallet);
  assert.deepEqual(reader.diamondDisplay(), { amount: '0', source: 'notice', matched: true, implicit: true });
  state.epoch++;
  let release;
  state.readGate = new Promise(resolve => { release = resolve; });
  const pending = reader.refreshDiamond();
  notice(emptyWallet);
  assert.equal(reader.diamondDisplay().matched, false);
  release();
  await pending;
  assert.equal(reader.diamondDisplay().matched, true);
  state.epoch++;
  state.diamonds = [{ balance: 44 }];
  assert.equal(await reader.refreshDiamond(), '44');
  notice([10, 2, 8, 44]);
  assert.deepEqual(reader.diamondDisplay(), { amount: '44', source: 'notice', matched: true, implicit: false });
  notice([10, 2, 8, 21]);
  assert.deepEqual(reader.diamondDisplay(), { amount: '21', source: 'notice', matched: false, implicit: false });
  assert.equal(state.wallet.diamond, 0);
  assert.equal(f.writes().length, 0);
});

test('live decoder delivers each wallet notice once in a standalone worker and through a persistent host', async () => {
  function consumer(file, name, deps) {
    const text = fs.readFileSync(path.resolve(__dirname, '../src', file), 'utf8');
    const start = text.indexOf('function ' + name + '(');
    const end = text.indexOf('\nfunction ', start + 1);
    assert.ok(start >= 0 && end > start);
    return vm.runInNewContext(text.slice(start, end) + '\n' + name, deps);
  }
  for (const host of [false, true]) {
    const { reader, state, writes } = fixture();
    state.wallet.diamond = 0;
    state.diamonds = [{}];
    await reader.refreshDiamond();
    const networkEvents = new EventEmitter();
    const payment = 'gamepb.paypb.RechargeInfoNotify';
    const item = 'gamepb.itempb.ItemNotify';
    const received = [];
    const worker = consumer('core/worker.js', 'onWalletNotify', { require: path => path.endsWith('bag-reader') ? reader : { onBagDelta: () => false } });
    networkEvents.on('raw_notify', event => { received.push(event.type); worker(event); });
    const relay = (type, body) => networkEvents.emit('raw_notify', { type, body });
    const notify = consumer('utils/network.js', 'handleNotify', { types: proto.types,
      sessionTransportHooks: host ? { onRawNotify: relay } : null, networkEvents,
      ranchSceneControl: null, process: { env: {} }, logWarn() {}, toNum: Number,
      userState: state.wallet, PASSIVE_NOTIFICATIONS: new Set([payment]) });
    const send = (type, body) => notify({ body: proto.types.EventMessage.encode({ message_type: type, body }).finish() });
    send(payment, Buffer.from([10, 0]));
    assert.equal(reader.diamondDisplay().matched, true);
    send(payment, proto.types.RechargeInfoNotify.encode({ info: { balance: 301 } }).finish());
    assert.equal(reader.observedDiamond(), '301');
    assert.equal(state.wallet.diamond, 0);
    send(item, proto.types.ItemNotify.encode({ items: [{ item: { id: 1004, count: 8 } }] }).finish());
    assert.equal(reader.observedDiamond(), '');
    assert.equal(state.wallet.diamond, 8);
    assert.deepEqual(received, [payment, payment, item]);
    assert.equal(writes().length, 0);
  }
});

test('a late mall reply cannot overwrite a newer absolute notice, inventory event or player change', async () => {
  const f = fixture();
  const { state, reader } = f;
  const display = walletDisplay(f);
  const notice = balance => reader.recordDiamond({ type: 'gamepb.paypb.RechargeInfoNotify',
    body: proto.types.RechargeInfoNotify.encode({ info: { balance } }).finish() });
  state.wallet.diamond = 0;
  state.diamonds = [{ balance: 7 }];
  for (const update of [() => notice(31), () => notice(0), () => state.wallet.gid++, () => state.epoch++]) {
    state.epoch++;
    let release;
    state.readGate = new Promise(resolve => { release = resolve; });
    const slow = reader.refreshDiamond();
    update();
    const before = display();
    assert.notEqual(before, 7);
    release();
    assert.equal(await slow, '');
    assert.equal(display(), before);
  }
  notice(31);
  assert.equal(reader.diamondDisplay().source, 'notice');
  assert.equal(display(), 31);
  reader.recordDiamond({ type: 'gamepb.paypb.RechargeInfoNotify', body: Buffer.from([10, 4]) });
  assert.equal(display(), 31);
  reader.invalidateWalletNotify({ type: 'gamepb.itempb.ItemNotify',
    body: proto.types.ItemNotify.encode({ items: [{ item: { id: 1004, count: 3 } }] }).finish() });
  assert.equal(display(), null);
  assert.equal(await reader.refreshDiamond(), '7');
  state.epoch++;
  state.readError = new Error('synthetic delay');
  assert.equal(await reader.refreshDiamond(), '');
  assert.equal(display(), null);
  assert.equal(f.writes().length, 0);
});

test('worker status uses current diamond inventory without granting spending authority', async () => {
  const f = fixture();
  const s = f.state;
  const display = walletDisplay(f);
  async function read(count) {
    s.bag = [{ id: '1004', count: String(count) }];
    await f.reader.getBag();
  }
  s.wallet.diamond = 0;
  await read(28);
  assert.equal(display(), 28);
  assert.equal(s.wallet.diamond, 0);
  assert.equal(display(false), 0);
  s.wallet.goldBean = 5;
  assert.equal(display(), 28);
  s.wallet.diamond = 7;
  assert.equal(display(), 7);
  await read(0);
  assert.equal(display(), 0);
  for (const bag of [[], [{ id: '1004' }], [{ id: '1004', count: 3 }, { id: '1004', count: 4 }]]) {
    s.bag = bag;
    await f.reader.getBag();
    assert.equal(display(), 7);
  }
  await read(32);
  s.epoch++;
  assert.equal(display(), 7);
  await read(16);
  s.wallet.gid++;
  assert.equal(display(), 7);
  let release;
  s.readGate = new Promise(resolve => { release = resolve; });
  const old = read(30);
  s.readGate = null;
  await read(13);
  s.bag = [{ id: '1004', count: 30 }];
  release();
  await old;
  assert.equal(display(), 13);
  assert.equal(f.writes().length, 0);
});

test('wallet notifications retire only matching snapshots including same-value pushes during a read', async () => {
  const f = fixture();
  const { state, reader, writes } = f;
  const display = walletDisplay(f);
  state.wallet.diamond = 7;
  state.bag = [{ id: '1004', count: '29' }, { id: '1005', count: '14' }];
  const notify = (id, count) => reader.invalidateWalletNotify({
    type: 'gamepb.itempb.ItemNotify',
    body: proto.types.ItemNotify.encode({ items: [{ item: { id, count } }] }).finish(),
  });
  await reader.getBag();
  assert.equal(display(), 29);
  notify(1001, 13);
  assert.equal(display(), 29);
  notify(1004, 7);
  assert.equal(display(), 7);
  assert.equal(reader.observedGoldBean(), '14');
  let release;
  state.readGate = new Promise(resolve => { release = resolve; });
  const pending = reader.getBag();
  notify(1004, 9);
  notify(1004, 7);
  release();
  await pending;
  assert.equal(display(), 7);
  await reader.getBag();
  assert.equal(display(), 29);
  notify(1005, 10);
  assert.equal(reader.observedGoldBean(), '');
  assert.equal(display(), 29);
  assert.equal(writes().length, 0);
});


test('手动种子面板合并道具店的牧草并在同一分区复价，保留普通种子，拒绝错币种回执', async () => {
  const { registerAdminSeedShopRoutes } = require('../src/controllers/admin-seed-shop-routes');
  for (const mode of ['confirmed', 'missing', 'unavailable', 'price', 'limit', 'other', 'wrong-cost', 'wrong-item']) {
    const f = fixture();
    const item = { id: 2129, item_id: 20040, item_count: 1, price: 20, unlocked: true, conds: [{ type: 1, param: 1 }] };
    f.state.propsGoods = [{ id: 2130, item_id: 2130, price: 980, unlocked: true }, ...(mode === 'missing' ? [] : [item])];
    if (mode === 'unavailable') f.state.propsError = new Error('temporary');
    const routes = new Map();
    registerAdminSeedShopRoutes({
      app: { get: (key, fn) => routes.set(key, fn) }, provider: {
        getStatus: () => ({ status: { level: 10 } }),
        getShopInfo: (_account, id) => f.mall.getRegularShopForPanel(id),
      }, getAccountIdFromRequest: () => 'synthetic-commerce', canAccessAccount: () => true,
      adminLogger: { error: () => {}, info: () => {} }, sendProviderError: (_res, err) => { throw err; },
    });
    let res;
    await routes.get('/api/shop/seed')({}, { json: value => { res = value; } });
    assert.equal(res.ok, true);
    assert.ok(res.data.some(row => row.itemId === 20001));
    const grass = res.data.filter(row => row.itemId === 20040);
    assert.equal(res.data.length, grass.length + 1);
    if (['missing', 'unavailable'].includes(mode)) {
      assert.equal(grass.length, 0);
      continue;
    }
    assert.equal(grass.length, 1);
    const [offer] = grass;
    assert.deepEqual([offer.id, offer.price, offer.currencyId, offer.quoteKnown], [2129, 20, 1001, true]);
    const request = { ...f.shopRequest(), goodsId: String(offer.id), quoteFingerprint: offer.quoteFingerprint };
    if (mode === 'price') item.price++;
    if (mode === 'limit') item.limit_count = 1;
    if (mode === 'other') item.item_id = 20001;
    f.state.propsReply = { get_items: [{ id: mode === 'wrong-item' ? 20003 : 20040, count: 2 }],
      cost_items: [{ id: mode === 'wrong-cost' ? 1005 : 1001, count: 40 }] };
    if (mode === 'confirmed') await f.manual.guardedShopPurchase(request);
    else if (mode.startsWith('wrong')) await assert.rejects(f.manual.guardedShopPurchase(request), { code: 'COMMERCE_UNKNOWN' });
    else await assert.rejects(f.manual.guardedShopPurchase(request), { code: mode === 'limit' ? 'COMMERCE_QUOTE_CHANGED' : 'COMMERCE_STALE' });
    const reads = f.state.sends.filter(row => row.method === 'ShopInfo').map(row => Number(proto.types.ShopInfoRequest.decode(row.body).shop_id));
    assert.deepEqual(reads, [2, 4, 4]);
    assert.equal(f.writes().length, mode === 'confirmed' || mode.startsWith('wrong') ? 1 : 0);
  }
});

function plumBundle(id, bought = 0) {
  const coupon = id === 10007;
  return { goods_id: id, product_type: 1, enabled: true, is_limited: true, end_time: 1798127999,
    price: itemBytes(coupon ? 1002 : 1004, 60), item_ids: [itemBytes(20017, 12)],
    limit: Buffer.from([8, coupon ? 1 : 4, 16, bought, 24, coupon ? 1 : 6]) };
}

test('本期限购种子只来自特惠，点券与钻石用各自钱包，确认时按原分区和份数复核', async () => {
  const { classifyMallGoods } = require('../src/controllers/admin-mall-routes');
  for (const id of [10007, 10008]) {
    const f = fixture();
    const coupon = id === 10007;
    f.state.goods = plumBundle(id, coupon ? 0 : 4);
    f.state.featured = [f.state.goods];
    f.state.list = [plumBundle(id, coupon ? 1 : 6)];
    const data = await f.mall.getMallCatalogForPanel();
    assert.equal(data.zones.packages.length + data.zones.unknown.length, 0);
    assert.equal(data.zones.featured.length, 1);
    const row = data.zones.featured[0];
    assert.equal(row.zone, classifyMallGoods(id).zone);
    assert.equal(row.activity, 'blackPlum');
    assert.equal(row.limit.remainingDec, coupon ? '1' : '2');
    assert.equal(row.price.currencyId, coupon ? 1002 : 1004);
    assert.equal(row.items[0].countDec, '12');
    assert.equal(f.writes().length, 0);
    const request = { ...f.mallRequest(), count: row.limit.remainingDec };
    const cash = coupon ? 'coupon' : 'diamond';
    f.state.wallet[cash] = coupon ? '59' : '119';
    await assert.rejects(f.manual.guardedMallPurchase(request));
    f.state.wallet[cash] = '120';
    await assert.rejects(f.manual.guardedMallPurchase({ ...request, count: '3' }));
    assert.equal(f.writes().length, 0);
    f.state.reply = req => ({ goods_id: req.goods_id, count: 1, reward_items: [itemBytes(20017, coupon ? 12 : 24)] });
    await f.manual.guardedMallPurchase(request);
    await f.manual.guardedMallPurchase(request);
    assert.equal(f.writes().length, 1);
    assert.equal(String(proto.types.PurchaseRequest.decode(f.writes()[0].body).goods_id), String(id));
    const reads = f.state.sends.filter(x => x.method === 'GetMallListBySlotType');
    assert.ok(reads.slice(1).every(x => proto.types.GetMallListBySlotTypeRequest.decode(x.body).slot_type === 5));
  }
});

test('黑布林活动礼包跨期、下架、分区错误、付费条件变化或库存返回异常都不发购买', async () => {
  const f = fixture();
  f.state.goods = plumBundle(10007);
  const request = { ...f.mallRequest(), count: '1' };
  assert.deepEqual((await f.mall.getMallCatalogForPanel()).zones.featured, []);
  const goods = plumBundle(10007);
  for (const change of [null, { end_time: 0 }, { end_time: 1798214399 }, { product_type: 0 },
    { price: itemBytes(1004, 60) }, { price: itemBytes(1002, 61) }, { limit: Buffer.from([8, 4, 24, 1]) },
    { is_free: true }, { item_ids: [itemBytes(20017, 1)] }, { item_ids: [itemBytes(20016, 12)] },
    { limit: Buffer.from([8, 1, 16, 1, 24, 1]) }, { price: Buffer.alloc(0) }, { limit: Buffer.alloc(0) }]) {
    f.state.featured = change ? [{ ...goods, ...change }] : [];
    await assert.rejects(f.manual.guardedMallPurchase(request));
  }
  assert.equal(f.writes().length, 0);
  for (const sec of [1797573599, 1798128000]) {
    const old = fixture(sec * 1000);
    old.state.goods = goods;
    old.state.featured = [goods];
    await assert.rejects(old.manual.guardedMallPurchase({ ...old.mallRequest(), count: '1' }));
    assert.equal(old.writes().length, 0);
  }
});

test('发疯大葱特惠独立按周限购，不混入种子，不因读取而购买或互动', async () => {
  const f = fixture();
  f.state.list = [];
  f.state.goods = { goods_id: 10006, product_type: 1, enabled: true, is_limited: true,
    price: itemBytes(1004, 6), item_ids: [itemBytes(6012, 1)], limit: Buffer.from([8, 2, 16, 49, 24, 50]) };
  f.state.featured = [f.state.goods];
  const row = (await f.mall.getMallCatalogForPanel()).zones.featured[0];
  assert.equal(row.limit.remainingDec, '1');
  assert.equal(row.activity, undefined);
  assert.equal(row.invalidReason, null);
  assert.equal(row.price.amountDec, '6');
  const request = { ...f.mallRequest(), count: '1' };
  f.state.featured = [{ ...f.state.goods, price: itemBytes(1004, 60) }];
  await assert.rejects(f.manual.guardedMallPurchase(request));
  assert.equal(f.writes().length, 0);
  f.state.featured = [f.state.goods];
  await f.manual.guardedMallPurchase(request);
  assert.equal(f.writes().length, 1);
});

function plumSupply(currencyId = 1002) {
  const f = fixture();
  const supply = f.supply();
  const p = supply.view({}, commerceTime / 1000).packs.find(x => x.currencyId === currencyId);
  f.state.featured = [plumBundle(10007), plumBundle(10008)];
  const request = { policy: { revision: 1 }, seedSupply: {
    goodsId: p.goodsId, currencyId, price: 60, seeds: 12, limit: 120,
  }, authorizeSeedPurchase: true };
  const policy = { revision: 1, claim: true, plant: true };
  const journal = {};
  let saved = null;
  const context = {
    journal, now: () => commerceTime / 1000, ready: () => true,
    grantClaimed: async () => true, emptyField: async () => true,
    persist: () => { saved = structuredClone(journal); },
  };
  const enable = () => supply.configure(journal, request, policy, context.now());
  return { ...f, reloadSupply: f.supply, supply, request, policy, journal, enable, context, saved: () => saved };
}

test('缺种补给必须单独授权，校验每份价格、种子数、币种、上限和本期时间', async () => {
  const f = plumSupply();
  assert.equal(await f.supply.replenish(f.context), false);
  assert.equal(f.state.sends.length, 0);
  for (const override of [{ goodsId: 10008 }, { currencyId: '1002' }, { price: 59 }, { seeds: 13 },
    { limit: '60' }, { limit: 0 }, { limit: 61 }, { limit: 480 }, { currencyId: 1004, goodsId: 10008, limit: 420 }]) {
    assert.throws(() => f.supply.configure({}, { ...f.request, seedSupply: { ...f.request.seedSupply, ...override } },
      f.policy, f.context.now()));
  }
  for (const override of [{ authorizeSeedPurchase: 1 }, { clearLimits: true }, { policy: { revision: 1, claim: true } }])
    assert.throws(() => f.supply.configure({}, { ...f.request, ...override }, f.policy, f.context.now()));
  for (const key of ['claim', 'plant'])
    assert.throws(() => f.supply.configure({}, f.request, { ...f.policy, [key]: false }, f.context.now()));
  for (const time of [1797573599, 1798127980, 1798128000, 1797695995])
    assert.throws(() => f.supply.configure({}, f.request, f.policy, time));
  f.enable();
  f.supply.configure(f.journal, { policy: {} }, { ...f.policy, plant: false }, f.context.now());
  assert.equal(f.journal.seedSupply.currencyId, 0);
  assert.equal(f.writes().length, 0);
});

test('免费发种未领、无空地、背包有种或无法确认库存时，既不查价也不下单', async () => {
  for (const reason of ['grant', 'occupied', 'unknown', 'locked', 'bad', 'paused', 'poor', 'unknownWallet', 'walletConflict']) {
    const f = plumSupply();
    f.enable();
    if (reason === 'grant') f.context.grantClaimed = async () => false;
    if (reason === 'occupied') f.context.emptyField = async () => false;
    if (reason === 'unknown') f.state.bag = [];
    if (reason === 'locked') f.state.bag.push({ id: '20017', count: '2', is_locked: true });
    if (reason === 'bad') f.state.bag.push({ id: '0', count: '2' });
    if (reason === 'paused') f.context.ready = () => false;
    if (reason === 'poor') f.state.wallet.coupon = '59';
    if (reason === 'unknownWallet') delete f.state.wallet.coupon;
    if (reason === 'walletConflict') f.state.bag.push({ id: '1002', count: '10' });
    assert.equal(await f.supply.replenish(f.context), false, reason);
    assert.equal(f.state.sends.some(x => x.method !== 'Bag'), false, reason);
  }
});

test('缺种仅从特惠按选定币种买一份，跨币种同日合计一份，重启和开关不清零本期累计', async () => {
  const f = plumSupply();
  f.enable();
  const buy = () => f.supply.replenish(f.context);
  assert.equal(await buy(), true);
  assert.equal(f.writes().length, 1);
  const sent = proto.types.PurchaseRequest.decode(f.writes()[0].body);
  assert.equal(sent.goods_id, 10007);
  assert.equal(sent.count, 1);
  const quote = f.state.sends.find(x => x.method === 'GetMallListBySlotType');
  assert.equal(proto.types.GetMallListBySlotTypeRequest.decode(quote.body).slot_type, 5);
  assert.equal(f.saved().seedSupply.spent[1002], 60);
  assert.equal(f.saved().seedSupply.pending, undefined);
  const publicView = f.supply.view(f.journal, f.context.now());
  assert.equal(publicView.purchasedToday, true);
  assert.equal(publicView.packs[0].spent, 60);
  f.supply.configure(f.journal, { policy: {}, seedSupply: { currencyId: 0 } }, f.policy, f.context.now());
  f.enable();
  assert.equal(await buy(), false);
  f.request.seedSupply = { ...f.request.seedSupply, currencyId: 1004, goodsId: 10008 };
  f.enable();
  assert.equal(await buy(), false);
  f.context.now = () => commerceTime / 1000 + 86400;
  assert.equal(await buy(), true);
  assert.equal(proto.types.PurchaseRequest.decode(f.writes()[1].body).goods_id, 10008);
  f.context.now = () => commerceTime / 1000 + 2 * 86400;
  assert.equal(await buy(), true);
  f.context.now = () => commerceTime / 1000 + 3 * 86400;
  assert.equal(await buy(), false);
  assert.equal(f.saved().seedSupply.spent[1004], 120);
  assert.equal(f.saved().seedSupply.spent[1002], 60);
  assert.equal(f.writes().length, 3);
});

test('自动补给遇到账户切换、预算改变、限购、重复商品、错误报价或发货数量变化均停止', async () => {
  for (const reason of ['account', 'pause', 'different', 'limit', 'duplicate', 'closed', 'missing', 'wrongItem', 'wrongZone']) {
    const f = plumSupply(1004);
    f.enable();
    const offer = f.state.featured[1];
    if (reason === 'account') f.context.emptyField = async () => { f.state.epoch++; return true; };
    if (reason === 'pause') {
      f.context.ready = () => !f.state.paused;
      f.context.grantClaimed = async () => { f.state.paused = true; return true; };
    }
    if (reason === 'different') offer.price = itemBytes(1002, 60);
    if (reason === 'limit') f.state.featured[1] = plumBundle(10008, 6);
    if (reason === 'duplicate') f.state.featured.push(offer);
    if (reason === 'closed') offer.end_time--;
    if (reason === 'missing') f.state.featured = [];
    if (reason === 'wrongItem') offer.item_ids = [itemBytes(20017, 11)];
    if (reason === 'wrongZone') { f.state.list = f.state.featured; f.state.featured = []; }
    assert.equal(await f.supply.replenish(f.context), false, reason);
    assert.equal(f.writes().length, 0);
  }
});

test('订单异常不重发，异常记录不视作零花费，缺失活动写回只凭相同订单回执恢复', async () => {
  for (const cause of ['empty', 'timeout', 'ambiguous', 'wrongDelivery', 'crash', 'unsent']) {
    const f = plumSupply();
    f.enable();
    if (cause === 'empty') f.state.badReply = true;
    if (cause === 'timeout') f.state.error = new Error('timeout');
    if (cause === 'ambiguous') f.state.error = Object.assign(new Error('ambiguous'), { isLocalRequestRejection: true });
    if (cause === 'wrongDelivery') f.state.reply = r => ({ ...r, reward_items: [itemBytes(20017, 1)] });
    if (cause === 'unsent') f.state.error = Object.assign(new Error('budget'), { isGovernedRejection: true, governedReason: 'budget_total' });
    if (cause === 'crash') {
      const save = f.context.persist;
      f.context.persist = () => { if (f.saved()) throw new Error('stop after receipt'); save(); };
    }
    await assert.rejects(f.supply.replenish(f.context));
    const next = f.saved();
    if (cause === 'unsent') {
      assert.equal(next.seedSupply.pending, undefined);
      continue;
    }
    assert.ok(next.seedSupply.pending);
    const reload = f.reloadSupply();
    const mismatch = structuredClone(next);
    mismatch.seedSupply.pending.digest = 'a'.repeat(64);
    assert.equal(reload.reconcile(mismatch), false);
    assert.equal(reload.reconcile(next), cause === 'crash');
    assert.equal(next.seedSupply.spent[1002], cause === 'crash' ? 60 : 0);
    assert.equal(await reload.replenish({ ...f.context, journal: next }), false);
    assert.equal(f.writes().length, 1);
    next.seedSupply.spent[1002] = -60;
    assert.equal(reload.view(next, f.context.now()).blocked, true);
    assert.throws(() => reload.configure(next, f.request, f.policy, f.context.now()));
  }
});

test('补给与手动订单共享互斥，声明落盘失败和相同拒单均不重复购买', async () => {
  const f = plumSupply();
  f.enable();
  f.state.bag.push({ id: '20017', count: '0' });
  let start, release;
  const reading = new Promise(resolve => { start = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  f.context.emptyField = async () => { start(); await held; return true; };
  const first = f.supply.replenish(f.context);
  await reading;
  assert.equal(await f.supply.replenish(f.context), false);
  await assert.rejects(f.manual.guardedMallPurchase(f.mallRequest()), { code: 'COMMERCE_BUSY' });
  f.state.error = Object.assign(new Error('synthetic rejection'), { isServerBusinessError: true, serverErrorCode: 1000019 });
  release();
  await assert.rejects(first, { code: 'COMMERCE_REJECTED' });
  assert.equal(f.saved().seedSupply.pending, undefined);
  assert.equal(await f.supply.replenish(f.context), false);
  assert.equal(f.writes().length, 1);
  const g = plumSupply();
  g.enable();
  g.state.failWrite = true;
  await assert.rejects(g.supply.replenish(g.context), { code: 'COMMERCE_PERSIST' });
  assert.equal(g.saved().seedSupply.pending, undefined);
  assert.equal(g.writes().length, 0);
  const h = plumSupply();
  h.enable();
  h.context.persist = () => { throw new Error('activity persistence'); };
  await assert.rejects(h.supply.replenish(h.context), /activity persistence/);
  assert.equal(h.writes().length, 0);
});

test('账号工作进程继续处理钱包通知，无琼酿背包唤醒', async () => {
  const f = fixture();
  const worker = fs.readFileSync(path.resolve(__dirname, '../src/core/worker.js'), 'utf8');
  const source = worker.slice(worker.indexOf('function onWalletNotify('), worker.indexOf('function onOwnLandsPanelChanged('));
  const seen = [];
  const push = vm.runInNewContext(source + '\nonWalletNotify', {
    require: name => {
      assert.equal(name, '../services/bag-reader');
      return { invalidateWalletNotify: event => {
        const rows = f.reader.invalidateWalletNotify(event);
        if (rows?.length) seen.push(rows.map(row => [Number(row.item.id), Number(row.delta)]));
      } };
    },
  });
  f.state.bag = [{ id: '1005', count: '49' }];
  await f.reader.getBag();
  assert.equal(f.reader.observedGoldBean(), '49');
  const body = proto.types.ItemNotify.encode({ items: [
    { item: { id: 40017, count: '123' }, delta: '8' }, { item: { id: 1005, count: '50' }, delta: '1' },
  ] }).finish();
  push({ type: 'OtherNotify', body });
  push({ type: 'gamepb.itempb.ItemNotify', body: Buffer.from([255]) });
  assert.equal(seen.length, 0);
  push({ type: 'gamepb.itempb.ItemNotify', body });
  assert.deepEqual(seen, [[[40017, 8], [1005, 1]]]);
  assert.equal(f.reader.observedGoldBean(), '');
  assert.equal(f.writes().length, 0);
});

test('旧活动果实的收获仍走静默出售延迟，背包与收获均不唤醒活动巡查', async () => {
  const worker = fs.readFileSync(path.resolve(__dirname, '../src/core/worker.js'), 'utf8');
  const source = worker.slice(worker.indexOf('function onWalletNotify('), worker.indexOf('function onOwnLandsPanelChanged('));
  const block = worker.slice(worker.indexOf('onFarmHarvested = async (event'), worker.indexOf("networkEvents.on('farmHarvested'"));
  let deferred = 0, invalidated = 0;
  const sandbox = {
    unifiedSchedulerRunning: true, unifiedTickActive: false,
    pauseRemainMsNow: () => 0, deferOwnHarvestSale: () => { deferred++; },
    scheduleUnifiedNextTick: () => assert.fail('unexpected activity wake-up'),
    require: name => {
      assert.equal(name, '../services/bag-reader');
      return { invalidateWalletNotify: () => { invalidated++; return [{}]; } };
    },
  };
  const [push, harvested] = vm.runInNewContext(source + '\nlet onFarmHarvested;\n' + block + '\n[onWalletNotify,onFarmHarvested]', sandbox);
  push({ type: 'ItemNotify' });
  await harvested({ quietPriority: true, cropIds: [1020017] });
  assert.equal(invalidated, 1);
  assert.equal(deferred, 1);
});

test('one already-watched ad alone cannot complete an absent regular gift', async () => {
  const f = fixture();
  f.state.goods = dailyGift({ ad_only: true, limit: Buffer.from([8, 1, 16, 1, 24, 1]) });
  assert.equal(await f.mall.buyFreeGifts(), 0);
  assert.equal(f.mall.getFreeGiftDailyState().doneToday, false);
  assert.equal(f.mall.getFreeGiftDailyState().adRequired, false);
  assert.equal(f.writes().length, 0);
});
