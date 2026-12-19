const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-gift-quotes-'));
process.env.FARM_DATA_DIR = dir;
require('node:test').after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
const { ROOT, SHOP, inSeason, readInviteGifts } = require('../src/services/invite-gifts');

const START = 1797573600000;
const STOP = 1797782400000;
const endpoint = '/api/activity/invite-gifts';
function fixture(t) {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  function node(id, type) {
    return { id, parentId: id === ROOT ? 0 : ROOT, type, title: '邀友兑好礼',
      startTime: START / 1000, endTime: STOP / 1000 - 1, visible: true, enabled: false };
  }
  const root = node(ROOT, 1);
  const rules = { ...node(ROOT + 1, 34), payload: { uid: 'FriendRecallUI', tips: { txt: [
    '邀请好友（新用户与回流均计）得「活动兑换券」',
    '每邀请1位好友得1张券，累计邀请满3/6位好友，额外得+1/2张活动兑换券。',
    '每件实物商品活动内每人限兑1次',
    '「活动兑换券」随活动结束当日失效；「实物兑换券」将于活动结束7天后失效',
  ] } } };
  const items = [
    [80013, '有机化肥(8小时)'], [80033, '有机罐头(8小时)'], [80003, '化肥(8小时)'],
    [80023, '罐头(8小时)'], [80001, '化肥(1小时)'],
  ].map(([itemId, name], n) => ({ id: n + 400, itemId, name, itemCount: n === 4 ? 32 : 4,
    currencyId: 1050, price: 1, status: 2, image: '/game-config/seed_images_named/' + itemId + '_image.png' }));
  const shop = { ...node(SHOP, 3), details: { exchangeShop: { items } } };
  const group = { ...root, children: [rules, shop, node(ROOT + 3, 35)] };
  const calls = [];
  const bag = { originalItems: [{ id: 1050, countDec: '3', uidDec: '110000' }, { id: 1050, countDec: '2', uidDec: '110001' }],
    items: [{ id: 1050, countDec: '5' }] };
  const state = { allowed: true, online: true, scope: 'run-1', roots: [root], group, rules, items, shop, bag,
    calls, setNow(value) { now = value; } };
  const provider = {
    getGamePanelReadScope: () => state.scope, getStatus: () => ({ connection: { connected: state.online } }),
    async getActivityDiscoveryList(id) { calls.push(['list', id]); return state.roots; },
    async getActivityGroupSnapshot(...args) { calls.push(['group', ...args]); return group; },
    async getBag(id) { calls.push(['bag', id]); return state.bag; },
  };
  const handlers = new Map();
  registerAdminGameUpdateRoutes({
    app: { get(url, fn) { handlers.set(url, fn); }, post(url) { assert.notEqual(url, endpoint); } },
    provider, canAccessAccount: () => state.allowed, getAccountIdFromRequest: req => req.id,
    sendProviderError: res => res.status(502).json({ ok: false }),
  });
  async function request(id = 'A') {
    const res = { code: 200, status(code) { res.code = code; return res; }, json(body) { res.body = body; } };
    await handlers.get(endpoint)({ id }, res);
    return res;
  }
  return Object.assign(state, { provider, request, read: () => readInviteGifts(provider, 'A', () => {}) });
}

test('one live root, five independent quotes, exact stack count and no personal fields in the response', async t => {
  const f = fixture(t);
  const [left, right] = await Promise.all([f.request(), f.request()]);
  assert.deepEqual(left.body, right.body);
  const info = left.body.data;
  assert.equal(info.balance, '5');
  assert.equal(info.physical, true);
  assert.deepEqual(info.items.map(row => [row.totalHours, row.tickets]), Array(5).fill([32, 1]));
  assert.doesNotMatch(JSON.stringify(info), /11000[01]|uid|可兑换|status|Limit|exchangeable|invited/);
  await f.request();
  assert.deepEqual(f.calls, [['list', 'A'], ['group', 'A', ROOT, ''], ['bag', 'A']]);
  f.setNow(START + 60000);
  f.items[4].price = 2;
  assert.equal((await f.request()).body.data.items[4].tickets, 2);
  assert.equal(f.calls.length, 6);
});

test('Beijing first second, last second, cache crossing expiry and an in-flight expiry', async t => {
  const f = fixture(t);
  f.setNow(START - 1);
  assert.equal((await f.request()).body.data.available, false);
  assert.equal(f.calls.length, 0);
  assert.equal(inSeason(START), true);
  f.setNow(STOP - 1);
  assert.equal((await f.request()).body.data.available, true);
  f.setNow(STOP);
  assert.deepEqual((await f.request()).body.data, { available: false });
  assert.equal(f.calls.length, 3);
  f.setNow(STOP - 1);
  f.provider.getActivityGroupSnapshot = () => { f.setNow(STOP); return f.group; };
  assert.deepEqual(await f.read(), { available: false });
  assert.equal(f.calls.length, 4);
});

test('only the current listed root may cause a group read and rules cannot carry over from another season', async t => {
  const f = fixture(t);
  const root = f.roots[0];
  for (const roots of [[], [f.rules], [root, root], [{ ...root, visible: false }], [{ ...root, id: ROOT - 1 }],
    [{ ...root, parentId: 9 }], [{ ...root, endTime: root.endTime + 1 }]]) {
    f.roots = roots;
    assert.deepEqual(await f.read(), { available: false });
  }
  assert.ok(f.calls.every(row => row[0] === 'list'));
  f.roots = [root];
  f.rules.payload.tips.txt[1] = '已变更';
  assert.deepEqual(await f.read(), { available: false });
  assert.ok(f.calls.every(row => row[0] !== 'bag'));
});

test('an absent stack differs from an unread bag, inconsistent total or repeated unique item', async t => {
  const f = fixture(t);
  const stacks = f.bag;
  for (const bag of [null, {}, { items: [], originalItems: [] }, { ...stacks, items: [{ id: 1050, countDec: '4' }] },
    { ...stacks, originalItems: [stacks.originalItems[0], { ...stacks.originalItems[1], uidDec: '110000' }] }]) {
    f.bag = bag;
    assert.equal((await f.read()).balance, null);
  }
  f.bag = { items: [{ id: 3 }], originalItems: [{ id: 3 }] };
  assert.equal((await f.read()).balance, '0');
  f.provider.getBag = async () => { throw new Error('private'); };
  const data = await f.read();
  assert.equal(data.balance, null);
  assert.equal(data.items.length, 5);
  assert.doesNotMatch(JSON.stringify(data), /private/);
});

test('unrecognized prices, goods, item labels, routes and foreign children have no inferred value', async t => {
  const f = fixture(t);
  Object.assign(f.items[0], { price: 0 });
  Object.assign(f.items[1], { currencyId: 1002 });
  Object.assign(f.items[2], { name: '化肥(12小时)' });
  Object.assign(f.items[3], { itemCount: Number.MAX_SAFE_INTEGER });
  f.items[4].image = '/game-config/seed_images_named/80001_../hidden.png';
  const offer = (await f.read()).items;
  assert.equal(offer.length, 1);
  assert.equal(offer[0].image, '');
  f.shop.parentId = 123;
  assert.deepEqual((await f.read()).items, []);
  f.shop.parentId = ROOT;
  f.items.push({ ...f.items[4] });
  assert.deepEqual((await f.read()).items, []);
});

test('a change of user or worker invalidates reads before another step or any late response', async t => {
  const f = fixture(t);
  f.allowed = false;
  assert.equal((await f.request()).code, 403);
  f.allowed = true;
  f.online = false;
  assert.equal((await f.request()).body.ok, false);
  assert.equal(f.calls.length, 0);
  f.online = true;
  f.provider.getActivityDiscoveryList = () => { f.allowed = false; return f.roots; };
  assert.equal((await f.request()).code, 403);
  assert.equal(f.calls.length, 0);
  f.allowed = true;
  f.provider.getActivityDiscoveryList = () => f.roots;
  f.provider.getActivityGroupSnapshot = () => { f.scope = 'run-2'; return f.group; };
  assert.equal((await f.request()).code, 409);
  assert.equal(f.calls.length, 0);
  f.provider.getActivityGroupSnapshot = () => f.group;
  assert.equal((await f.request()).body.data.balance, '5');
  f.bag = null;
  assert.equal((await f.request('B')).body.data.balance, null);
  assert.deepEqual(f.calls, [['bag', 'A'], ['bag', 'B']]);
});

test('the same numeric status never becomes a purchase limit, and an omitted count is not a one-ticket quote', () => {
  const { normalizeDiscoveryActivity } = require('../src/services/activity');
  const raw = { id: 400, status: 2, name: '化肥(8小时)', item: { id: 80003, count: 4 }, cost: { id: 1050, count: 1 } };
  const items = [raw, { ...raw, cost: { id: 1050 } }, { ...raw, item: { id: 80003 } }, { ...raw, cost: { id: 1050, count: 0 } }];
  const node = normalizeDiscoveryActivity({ activity: { id: SHOP, parent_id: ROOT }, exchange_shop: { items } });
  assert.equal(node.details.exchangeShop.items.length, 1);
  const [offer] = node.details.exchangeShop.items;
  assert.equal(offer.currencyName, '活动兑换券');
  assert.equal(offer.statusLabel, '商品报价');
  assert.equal(offer.exchangeLimit, null);
  assert.equal(offer.isRepeatable, null);
  assert.equal(offer.price, 1);
});
