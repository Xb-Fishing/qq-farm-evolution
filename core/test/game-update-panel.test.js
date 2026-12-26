const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./activity-availability.test');
const { mountActivityPage, apiMock, buttonsOf, textOf, click, flush, findAll, vue, render, deferred } = h;
const catalog = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../src/gameConfig/UpdateCatalog.json')));
const button = (root, text) => buttonsOf(root).find(node => textOf(node).trim() === text);
function fixture(options = {}) {
  const api = apiMock();
  api.setGet(async url => {
    if (url === '/api/activity/game-update-catalog') return { data: { ok: true, catalog } };
    if (url === '/api/activity/emails') return { data: { ok: true, snapshot: { boxes: { 1: { ok: true, total: 3, claimable: 1, fetchedAt: Date.now() }, 2: { ok: false } } } } };
    if (url === '/api/activity/game-update-evidence') {
      if (options.gate) await options.gate.promise;
      return { data: options.fail ? { ok: false, error: '模拟普通失败' } : { ok: true, evidence: { collectedAt: Date.now(), sources: { tasks: { status: 'error' } } } } };
    }
    return { data: { ok: true, activity: h.snapshot() } };
  });
  return { api, page: mountActivityPage(api) };
}
test('活动页刷新只读取当前账号，切号后释放旧面板，未选账号时保留页头并禁用刷新', async () => {
  const { api, page } = fixture();
  const header = () => findAll(page.root, node => node.tag === 'header')[0];
  const travelReads = () => api.calls.get.filter(call => call.url === '/api/activity/pet-travel').map(call => call.accountId);
  try {
    await flush();
    assert.match(textOf(header()), /活动中心.*账号A/s);
    assert.deepEqual(travelReads(), ['acc-1']);
    click(button(header(), '刷新'));
    await flush();
    assert.deepEqual(travelReads(), ['acc-1', 'acc-1']);
    page.accountRef.value = 'acc-2';
    await flush();
    click(button(header(), '刷新'));
    await flush();
    assert.deepEqual(travelReads(), ['acc-1', 'acc-1', 'acc-2', 'acc-2']);
    page.accountRef.value = '';
    await flush();
    assert.equal(button(header(), '刷新').props.disabled, true);
    assert.match(textOf(page.root), /请先选择账号/);
    assert.equal(api.calls.post.length, 0);
  } finally { render(null, page.root); }
});
test('actual page opens read-only mail and searchable collection catalog; star selection changes materials with zero writes', async () => {
  const { api, page } = fixture(); await flush();
  assert.equal(api.calls.get.some(row => row.url === '/api/activity/emails'), false);
  click(button(page.root, '查看更新与邮箱')); await flush();
  assert.match(textOf(page.root), /系统邮箱/); assert.match(textOf(page.root), /本箱读取失败/);
  const search = findAll(page.root, n => n.props['aria-label'] === '搜索藏品')[0];
  search.props['onUpdate:modelValue']('棉芽'); await vue.nextTick();
  const item = buttonsOf(page.root).find(node => textOf(node).includes('棉芽 ·'));
  assert.ok(item); click(item); await vue.nextTick();
  const select = findAll(page.root, n => n.props['aria-label'] === '查看星级')[0];
  select.props['onUpdate:modelValue'](2); await vue.nextTick();
  assert.match(textOf(page.root), /同款藏品 × 2/); assert.match(textOf(page.root), /金币 × 3,000,000/);
  assert.equal(api.calls.post.length, 0);
  search.props['onUpdate:modelValue']('不存在的合成名称'); await vue.nextTick(); assert.match(textOf(page.root), /没有匹配/);
  render(null, page.root);
});
test('ordinary read failure releases loading and unmount/account switch discard late snapshots', async () => {
  const { page } = fixture({ fail: true }); await flush(); click(button(page.root, '查看更新与邮箱')); await flush();
  assert.match(textOf(page.root), /模拟普通失败/); assert.notEqual(button(page.root, '刷新今日动态').props.disabled, true);
  render(null, page.root);
  const gate = deferred(); const pending = fixture({ gate }); await flush(); click(button(pending.page.root, '查看更新与邮箱')); await flush();
  pending.page.accountRef.value = 'synthetic-second'; await flush(); gate.resolve(); await flush();
  assert.doesNotMatch(textOf(pending.page.root), /模拟普通失败/); render(null, pending.page.root);
});
test('reviewed config keeps previous levels and mappings, excludes invalid test seeds and provides twenty actual new crops', () => {
  const role = require('../src/gameConfig/RoleLevel.json'); assert.equal(role.length, 240); assert.equal(role.at(-1).level, 240);
  const { getPlantBySeedId, getItemById, getAllSeeds } = require('../src/config/gameConfig');
  assert.equal(catalog.crops.length, 20); assert.equal(catalog.series.flatMap(row => row.items).length, 30);
  for (const crop of catalog.crops) {
    const plant = getPlantBySeedId(crop.seedId); assert.ok(plant); assert.equal(plant.id, crop.plantId); assert.equal(plant.size, 1);
    assert.equal(plant.fruit.id, crop.fruitId); assert.equal(plant.land_level_need, 1); assert.ok(getItemById(crop.seedId).name.includes(crop.name));
  }
  assert.equal(getAllSeeds().some(seed => seed.seedId === 29999), false);
});


test('fulfilled malformed catalog data preserves the previous usable catalog and reports failure without a render exception', async () => {
  const { api, page } = fixture(); await flush(); click(button(page.root, '查看更新与邮箱')); await flush();
  api.setGet(async () => ({ data: { ok: true, catalog: { series: {}, scores: [], milestones: [] } } }));
  click(button(page.root, '刷新本地目录')); await flush();
  assert.match(textOf(page.root), /目录状态不完整/);
  assert.ok(buttonsOf(page.root).some(node => textOf(node).includes('棉芽 ·')));
  assert.equal(api.calls.post.length, 0); render(null, page.root);
});

test('dog and collections require explicit clicks and render selected-account state with exact counts and zero writes', async () => {
  const { api, page } = fixture(); await flush(); click(button(page.root, '查看更新与邮箱')); await flush();
  assert.equal(api.calls.get.some(row => /dog-state|collection-state/.test(row.url)), false);
  api.setGet(async url => ({ data: { ok: true, state: url.endsWith('dog-state')
    ? { fetchedAt: 1, dogs: [], currentDogName: '合成守卫犬', pendingGiftCountDec: '0', foods: [{ id: 90004, name: '狗粮', countDec: '9007199254740993' }], foodInventoryKnown: true, feedingEnabled: false, feedingReason: '请在游戏内喂食' }
    : { fetchedAt: 1, currentScore: 400, claimedScore: 0, items: [{ id: 710001, name: '菇菇氧', star: 2, ownedCountDec: '3' }], displays: [{ slotType: 1, name: '菇菇氧' }], writesEnabled: false } } }));
  click(button(page.root, '读取守卫犬状态')); await flush(); assert.match(textOf(page.root), /合成守卫犬/); assert.match(textOf(page.root), /9,007,199,254,740,993/);
  click(button(page.root, '读取珍藏室状态')); await flush(); assert.match(textOf(page.root), /当前评分 400/); assert.match(textOf(page.root), /2 星/); assert.match(textOf(page.root), /展台 1：菇菇氧/);
  assert.equal(api.calls.post.length, 0); render(null, page.root);
});
test('read-only panel errors retain success and an account switch drops late ownership results', async () => {
  const { api, page } = fixture(); await flush(); click(button(page.root, '查看更新与邮箱')); await flush();
  const state = { fetchedAt: 1, currentScore: 400, claimedScore: 0, items: [{ id: 710001, name: '合成持有藏品', star: 2, ownedCountDec: '3' }], displays: [], writesEnabled: false };
  api.setGet(async () => ({ data: { ok: true, state } })); click(button(page.root, '读取珍藏室状态')); await flush(); assert.match(textOf(page.root), /合成持有藏品/);
  api.setGet(async () => ({ data: { ok: true, state: { ...state, items: [null] } } })); click(button(page.root, '读取珍藏室状态')); await flush(); assert.match(textOf(page.root), /珍藏室状态不完整/); assert.match(textOf(page.root), /合成持有藏品/);
  const gate = deferred(); api.setGet(async () => { await gate.promise; return { data: { ok: true, state } }; }); click(button(page.root, '读取珍藏室状态')); await flush(); page.accountRef.value = 'synthetic-second'; await flush(); gate.resolve(); await flush(); assert.doesNotMatch(textOf(page.root), /合成持有藏品/); assert.equal(api.calls.post.length, 0); render(null, page.root);
});

test('黑布林面板领取后直接显示回执快照，清空账号会卸载，活动结束不再请求', async t => {
  let now = Date.parse('2026-12-20T00:00:01+08:00');
  t.mock.method(Date, 'now', () => now);
  const api = apiMock();
  const state = {
    active: true, activityId: '2026121702', dailyActivityId: '2026121701', stamp: 'current',
    policy: { revision: 0, claim: false, plant: false, brew: false, share: false, rounds: 3 },
    dailySeed: { closed: false, known: true, claimed: false }, actions: { claimSeed: { enabled: true } },
  };
  api.setGet(async url => url === '/api/activity/qingmei'
    ? { data: { ok: true, data: state } } : { data: { ok: true, activity: h.snapshot() } });
  api.setPost(async () => ({ data: { ok: true, data: { message: '领种已完成',
    snapshot: { ...state, dailySeed: { ...state.dailySeed, claimed: true }, actions: { claimSeed: { enabled: false } } } } } }));
  const page = mountActivityPage(api);
  try {
    await flush();
    click(button(page.root, '领取今日黑布林种子'));
    await flush();
    assert.equal(api.calls.post.length, 1);
    assert.deepEqual(api.calls.post[0], { url: '/api/activity/qingmei/daily-seed/claim',
      body: { confirm: true, stamp: 'current' }, accountId: 'acc-1' });
    assert.equal(button(page.root, '今日已领取').props.disabled, true);
    page.accountRef.value = '';
    await flush();
    assert.doesNotMatch(textOf(page.root), /领种已完成/);
  } finally { render(null, page.root); }
  now = Date.parse('2026-12-26T00:00:00+08:00');
  const ended = mountActivityPage(api);
  try {
    await flush();
    assert.doesNotMatch(textOf(ended.root), /琼酿换万金/);
    assert.equal(api.calls.get.filter(row => row.url === '/api/activity/qingmei').length, 1);
  } finally { render(null, ended.root); }
});

const wishStart = Date.parse('2026-12-24T10:00:00+08:00');
const wishMainEnd = Date.parse('2027-01-11T00:00:00+08:00');
const wishEnd = Date.parse('2027-01-14T00:00:00+08:00');
function wishReport() {
  const root = { id: 2026122200, parentId: 0, type: 1, title: '雪乡围炉', visible: true,
    startTime: wishStart / 1000, endTime: wishEnd / 1000 - 1 };
  const exchange = {
    ...root, id: 2026122202, parentId: root.id, type: 3,
    details: { exchangeShop: { amountsVerified: true, items: [
      { id: 411, itemId: 200000, itemCount: 1, price: 388, currencyId: 1055, status: 9999, owned: true, itemName: 'SECRET' },
      { id: 417, itemId: 101628, itemCount: 1, price: 1, currencyId: 1055, status: 1 },
      { id: 410, itemId: 1056, itemCount: 1, price: 3, currencyId: 1004, status: 9999 },
      { id: 999, itemId: 987654, itemCount: 1, price: 5, currencyId: 9999, status: 1, image: 'SECRET' },
    ] } },
  };
  const share = { ...root, id: 2026122204, parentId: root.id, type: 24, endTime: wishMainEnd / 1000 - 1,
    details: { shareReward: { currentScore: 0, milestones: [
      { threshold: 5, state: 1, rewards: [{ itemId: 101628, itemCount: 3, image: 'SECRET' }] },
      { threshold: 20, state: 1, rewards: [{ itemId: 80002, itemCount: 3 }] },
      { threshold: 50, state: 1, rewards: [{ itemId: 101627, itemCount: 3 }] },
      { threshold: 80, state: 1, rewards: [{ itemId: 5013, itemCount: 1 }] },
    ] } } };
  return { online: { available: true, scannedAt: wishStart + 15 * 60_000,
    accountName: 'SECRET', activities: [root], groups: [{ ...root, children: [exchange, share], raw: 'SECRET' }] } };
}

test('受保护的今日动态路由只投影当期活动配置，缺项独立，兑换延期后清除整期', async t => {
  const app = require('express')();
  const reportPath = path.join(h.privateDir, 'activity-update-report.json');
  h.assertWriteInsidePrivateDir(reportPath);
  let now = wishStart + 20 * 60_000;
  t.mock.method(Date, 'now', () => now);
  const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
  const evidence = { sources: {}, collectedAt: now };
  let reads = 0;
  registerAdminGameUpdateRoutes({
    app,
    provider: {
      getStatus: () => ({ connection: { connected: true } }),
      getGamePanelReadScope: () => 'acc-1:connected',
      getGameUpdateEvidence: async () => { reads++; return evidence; },
    },
    getAccountIdFromRequest: req => req.get('x-account-id'),
    canAccessAccount: (_req, id) => id === 'acc-1',
    sendProviderError: (_res, error) => { throw error; },
  });
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(reportPath, { force: true });
  });
  const endpoint = require('node:url').format({
    protocol: 'http:', hostname: '127.0.0.1', port: server.address().port, pathname: '/api/activity/game-update-evidence',
  });
  const get = accountId => fetch(endpoint, {
    headers: { 'x-account-id': accountId },
  });
  const save = report => fs.writeFileSync(reportPath, JSON.stringify(report));
  const read = async () => {
    const response = await get('acc-1');
    assert.equal(response.status, 200);
    return (await response.json()).evidence.snowyWish;
  };
  assert.equal((await get('another-account')).status, 403);
  assert.equal(reads, 0);
  assert.equal(await read(), undefined);
  const report = wishReport();
  save(report);
  const summary = await read();
  assert.ok(summary, '当期活动配置应随今日动态返回');
  assert.equal(summary.readAt, report.online.scannedAt);
  assert.deepEqual(summary.exchangeQuotes.map(row => [row.price, row.currency, row.starDustQuote]), [
    [388, '星尘', true], [1, '星尘', false], [3, '钻石', false], [5, '未确认币种', false],
  ]);
  assert.deepEqual(summary.shareMilestones.map(tier => tier.threshold), [5, 20, 50, 80]);
  assert.equal(summary.shareMilestones[2].rewards[0].name, '物品 #101627');
  assert.doesNotMatch(JSON.stringify(summary), /SECRET|currentScore|owned|accountName|"raw"|"state"|"status"/);

  const children = report.online.groups[0].children;
  delete children[0].details.exchangeShop.amountsVerified;
  save(report);
  assert.equal((await read()).exchangeQuotes, null, '旧扫描的默认数量无法充当原始数量');
  children[0].details.exchangeShop.amountsVerified = true;
  children[1].endTime = wishEnd / 1000 - 1;
  save(report);
  assert.deepEqual((await read()).shareMilestones.map(tier => tier.threshold), [5, 20, 50, 80]);
  children[0].details.exchangeShop.items[0].itemCount = undefined;
  children[1].parentId = 2026122100;
  save(report);
  assert.equal((await read()).exchangeQuotes, null);
  assert.equal((await read()).shareMilestones, null);

  const fresh = wishReport();
  fresh.online.groups = [];
  save(fresh);
  assert.equal((await read()).exchangeQuotes, null);
  assert.equal((await read()).shareMilestones, null);
  fresh.online.available = false;
  save(fresh);
  assert.equal(await read(), undefined);
  fresh.online.available = true;
  fresh.online.scannedAt = wishStart - 1;
  save(fresh);
  assert.equal(await read(), undefined);

  save(wishReport());
  now = wishStart + 1;
  assert.equal(await read(), undefined, 'reject reports from the future');
  now = wishMainEnd;
  assert.equal((await read()).shareMilestones, null);
  const extensionQuotes = (await read()).exchangeQuotes;
  assert.equal(extensionQuotes[0].price, 388);
  assert.equal(extensionQuotes.some(quote => quote.itemId === 1056), false);
  now = wishEnd;
  assert.equal(await read(), undefined);
});

test('真实活动归一化只在雪乡商品和费用都给出有效数量时提供报价证据', () => {
  const { normalizeDiscoveryActivity } = require('../src/services/activity');
  const { getSnowyWishSummary } = require('../src/services/snowy-wish-summary');
  const offer = { id: 411, item: { id: 200000, count: 1 }, cost: { id: 1055, count: 388 } };
  const raw = { id: 2026122202, parent_id: 2026122200, type: 3, title: '雪乡围炉',
    start_time: wishStart / 1000, end_time: wishEnd / 1000 - 1, visible: true };
  const normalize = items => normalizeDiscoveryActivity({ activity: raw, exchange_shop: { items } });
  const report = wishReport();
  const children = report.online.groups[0].children;
  const project = () => getSnowyWishSummary(report, wishStart + 20 * 60_000);
  children[0] = normalize([offer]);
  assert.equal(children[0].details.exchangeShop.amountsVerified, true);
  assert.equal(project().exchangeQuotes[0].price, 388);

  for (const key of ['item', 'cost']) {
    for (const count of [undefined, 0, -1, '9007199254740992']) {
      children[0] = normalize([{ ...offer, [key]: { ...offer[key], count } }]);
      assert.deepEqual(children[0].details.exchangeShop.items, []);
      assert.equal(children[0].details.exchangeShop.amountsVerified, false);
      assert.equal(project().exchangeQuotes, null);
      assert.equal(project().shareMilestones.length, 4);
    }
  }
  children[0] = normalize([]);
  assert.deepEqual(project().exchangeQuotes, [], '真实空报价与缺数量区分');
});

test('真实今日动态沿用刷新，跨主期和兑换截止只更新显示', async t => {
  const { getSnowyWishSummary } = require('../src/services/snowy-wish-summary');
  let now = wishMainEnd - 100;
  t.mock.method(Date, 'now', () => now);
  const nativeTimeout = globalThis.setTimeout;
  const nativeClear = globalThis.clearTimeout;
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay !== 100 && delay !== wishEnd - wishMainEnd) return nativeTimeout(fn, delay, ...args);
    const id = Symbol('wish-boundary');
    timers.set(id, fn);
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => {
    if (typeof id === 'symbol') timers.delete(id);
    else nativeClear(id);
  });
  const wake = async when => {
    now = when;
    assert.equal(timers.size, 1);
    const [id, fn] = timers.entries().next().value;
    timers.delete(id);
    fn();
    await flush();
  };
  const gate = deferred();
  const { api, page } = fixture();
  const summary = getSnowyWishSummary(wishReport(), now);
  const evidence = { collectedAt: now, sources: {}, snowyWish: summary };
  api.setGet(async url => {
    if (url === '/api/activity/game-update-evidence') return { data: { ok: true, evidence } };
    if (url === '/api/activity/emails') return { data: { ok: true, snapshot: { boxes: {} } } };
    if (url === '/api/activity/game-update-catalog') return { data: { ok: true, catalog } };
    return { data: { ok: true, activity: h.snapshot() } };
  });
  const readCount = () => api.calls.get.filter(call => call.url.endsWith('game-update-evidence')).length;
  try {
    await flush();
    click(button(page.root, '查看更新与邮箱'));
    await flush();
    assert.match(textOf(page.root), /雪乡围炉.*福气值 50.*物品 #101627/s);
    assert.match(textOf(page.root), /4 品及以上作物.*三种冰雕之一.*产量变为 4 倍/s);
    assert.match(textOf(page.root), /已达标但尚未领取的福气值奖励由游戏邮件补发/);
    assert.match(textOf(page.root), /388 星尘/);
    assert.match(textOf(page.root), /其他条目的兑换规则待确认.*3 钻石/s);
    assert.equal(readCount(), 1);
    await wake(wishMainEnd);
    assert.match(textOf(page.root), /兑换延长期/);
    assert.doesNotMatch(textOf(page.root), /福气值 50|十连消耗|3 钻石/);
    assert.match(textOf(page.root), /388 星尘/);
    assert.equal(readCount(), 1);
    await wake(wishEnd);
    assert.doesNotMatch(textOf(page.root), /雪乡围炉|388 星尘/);
    assert.equal(readCount(), 1);

    api.setGet(async () => { await gate.promise; return { data: { ok: true, evidence } }; });
    click(button(page.root, '刷新今日动态'));
    page.accountRef.value = 'acc-2';
    now = wishStart + 30 * 60_000;
    gate.resolve();
    await flush();
    assert.doesNotMatch(textOf(page.root), /雪乡围炉/);
    assert.equal(readCount(), 2);
    assert.equal(api.calls.post.length, 0);
  } finally {
    render(null, page.root);
    assert.equal(timers.size, 0);
  }
});

const wishRoute = '/api/activity/snowy-wish';
function personalWishGroup(score) {
  const { normalizeDiscoveryActivity } = require('../src/services/activity');
  const group = wishReport().online.groups[0];
  const share = group.children[1];
  const summary = { milestones: share.details.shareReward.milestones.map((tier, index) => ({
    tier_id: index + 1, threshold: tier.threshold, state: 99,
    rewards: tier.rewards.map(row => ({ id: row.itemId, count: row.itemCount })),
  })) };
  if (score !== undefined) summary.current_score = score;
  else Object.setPrototypeOf(summary, { current_score: 0 }); // Proto3 prototype default.
  group.children[1] = normalizeDiscoveryActivity({
    activity: { ...share, parent_id: group.id, start_time: share.startTime, end_time: share.endTime },
    share_reward: { summary },
  });
  return group;
}

function wishPanelFixture() {
  const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
  const routes = new Map();
  const calls = [];
  const context = {
    scope: 'first', allowed: true, connected: true,
    activities: () => wishReport().online.activities,
    group: id => personalWishGroup(id === 'a' ? 17 : 0),
    bag: () => ({ originalItems: [
      { id: 1055, countDec: '9007199254740993' }, { id: 1055, countDec: '12', locked: true },
      { id: 1056, countDec: '4' }, { id: 1001, countDec: '99999999999999' },
    ] }),
  };
  registerAdminGameUpdateRoutes({
    app: {
      get: (path, handler) => routes.set(path, handler),
      post: path => assert.notEqual(path, wishRoute),
    },
    provider: {
      getStatus: () => ({ connection: { connected: context.connected } }),
      getGamePanelReadScope: id => id + context.scope,
      async getActivityDiscoveryList(id) { calls.push(['list', id]); return context.activities(); },
      async getActivityGroupSnapshot(id, root, uid) {
        calls.push(['group', id, root, uid]);
        return context.group(id);
      },
      async getBag(id) { calls.push(['bag', id]); return context.bag(); },
    },
    getAccountIdFromRequest: req => req.id,
    canAccessAccount: (_req, id) => context.allowed && ['a', 'b'].includes(id),
    sendProviderError: res => res.status(502).json({ ok: false }),
  });
  const handler = routes.get(wishRoute);
  assert.ok(handler, '所选账号需要独立的雪乡进度读取入口');
  async function read(id = 'a') {
    const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(body) { this.body = body; } };
    await handler({ id }, response);
    return { status: response.statusCode, ...response.body };
  }
  return { context, calls, read };
}

test('雪乡进度按所选账号合并读取，保留明确零分和精确库存，不返回个人原始快照', async t => {
  t.mock.method(Date, 'now', () => wishStart + 5_000);
  const { calls, read, context } = wishPanelFixture();
  assert.equal((await read('c')).status, 403);
  context.connected = false;
  assert.equal((await read()).ok, false);
  assert.deepEqual(calls, []);
  context.connected = true;
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first.state.currentScore, 17);
  assert.equal(first.state.nextThreshold, 20);
  assert.equal(first.state.starDust, '9007199254741005');
  assert.equal(first.state.tickets, '4');
  assert.deepEqual(first.state, second.state);
  assert.equal((await read()).upstreamCached, true);
  assert.deepEqual(calls, [['list', 'a'], ['group', 'a', 2026122200, ''], ['bag', 'a']]);
  assert.doesNotMatch(JSON.stringify(first), /SECRET|owned|raw|statusLabel|99999999999999|tierId|claimedCount/);
  const other = await read('b');
  assert.equal(other.state.currentScore, 0);
  assert.equal(other.state.nextThreshold, 5);
  for (const score of [undefined, null, -1, 'invalid', 2.5]) {
    context.scope += 'x';
    context.group = () => personalWishGroup(score);
    context.bag = () => ({ originalItems: [{ id: 1055, countDec: '7' }, { id: 1055, countDec: 'wrong' }] });
    const result = await read();
    assert.equal(result.state.currentScore, null);
    assert.equal(result.state.nextThreshold, null);
    assert.equal(result.state.starDust, null);
    assert.equal(result.state.tickets, null);
    assert.equal(result.state.exchangeQuotes[0].price, 388);
  }
});

test('雪乡只读本期根活动，变更归属、换连接、跨期时不继续下一项读取', async t => {
  let now = wishStart - 1;
  t.mock.method(Date, 'now', () => now);
  const { context, calls, read } = wishPanelFixture();
  assert.equal((await read()).state.available, false);
  assert.equal(calls.length, 0);
  now = wishStart;
  const listed = wishReport().online.activities[0];
  for (const rows of [[], [listed, listed], [{ ...listed, visible: false }], [{ ...listed, startTime: listed.startTime - 1 }]]) {
    context.activities = () => rows;
    context.scope += 'x';
    assert.equal((await read()).state.available, false);
  }
  assert.equal(calls.some(row => row[0] !== 'list'), false);
  context.scope += 'x';
  context.activities = () => { context.allowed = false; return [listed]; };
  assert.equal((await read()).status, 403);
  assert.equal(calls.at(-1)[0], 'list');
  context.allowed = true;
  context.activities = () => [listed];
  context.group = () => { context.scope += 'x'; return personalWishGroup(33); };
  assert.equal((await read()).status, 409);
  assert.equal(calls.at(-1)[0], 'group');
  context.group = () => ({ ...personalWishGroup(33), parentId: 10 });
  assert.equal((await read()).state.available, false);
  assert.equal(calls.at(-1)[0], 'group');
  context.scope += 'x';
  context.group = () => personalWishGroup(33);
  context.bag = () => { throw new Error('unavailable'); };
  now = wishMainEnd - 10;
  const main = (await read()).state;
  assert.equal(main.currentScore, 33);
  assert.equal(main.starDust, null);
  now = wishMainEnd;
  const extension = await read();
  assert.equal(extension.upstreamCached, false);
  assert.equal(extension.state.shareMilestones, null);
  assert.equal(extension.state.exchangeQuotes.some(row => row.itemId === 1056), false);
  assert.equal(Object.hasOwn(extension.state, 'tickets'), false);
  assert.equal(Object.hasOwn(extension.state, 'currentScore'), false);
  context.scope += 'x';
  context.group = () => { now = wishEnd; return personalWishGroup(10); };
  assert.equal((await read()).state.available, false);
  assert.equal(calls.at(-1)[0], 'group');
  const count = calls.length;
  assert.equal((await read()).state.available, false);
  assert.equal(calls.length, count);
});

test('雪乡进度先于后台扫描可用，切号后同账号的迟到结果也不得覆盖新读数', async t => {
  t.mock.method(Date, 'now', () => wishStart + 3000);
  const { read } = wishPanelFixture();
  const progress = (await read()).state;
  const { api, page } = fixture();
  t.after(() => render(null, page.root));
  await flush();
  const gate = deferred();
  let stale = false;
  let state = progress;
  api.setGet(async url => {
    if (url !== wishRoute) return { data: { ok: true, activity: h.snapshot() } };
    const captured = state;
    if (stale) await gate.promise;
    return { data: { ok: true, state: captured } };
  });
  const request = () => click(button(page.root, '读取雪乡进度'));
  const reads = () => api.calls.get.filter(row => row.url === wishRoute);
  assert.equal(reads().length, 0);
  request();
  await flush();
  assert.match(textOf(page.root), /本账号福气值 17.*距 20 档还差 3.*星尘 9,007,199,254,741,005.*祈愿券 4/s);
  assert.match(textOf(page.root), /388 星尘/);
  stale = true;
  request();
  await flush();
  page.accountRef.value = 'acc-2';
  await flush();
  assert.doesNotMatch(textOf(page.root), /本账号福气值|9,007,199/);
  page.accountRef.value = 'acc-1';
  await flush();
  state = { ...progress, currentScore: 0, nextThreshold: 5, starDust: null, tickets: null };
  stale = false;
  request();
  await flush();
  gate.resolve();
  await flush();
  assert.match(textOf(page.root), /本账号福气值 0.*距 5 档还差 5.*星尘 未知.*祈愿券 未知/s);
  assert.doesNotMatch(textOf(page.root), /本账号福气值 17|9,007,199/);
  state = { ...progress, currentScore: null, nextThreshold: null };
  request();
  await flush();
  assert.match(textOf(page.root), /本账号福气值 未知/);
  assert.doesNotMatch(textOf(page.root), /档还差/);
  state = { ...progress, shareMilestones: [{}] };
  request();
  await flush();
  assert.match(textOf(page.root), /雪乡进度读取失败/);
  assert.doesNotMatch(textOf(page.root), /本账号福气值/);
  assert.equal(reads().every(row => row.accountId === 'acc-1'), true);
  assert.equal(api.calls.post.length, 0);
});

test('雪乡福气值区分协议里的零和省略，离开活动页清空个人读数', async t => {
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const summaryType = proto.getRoot().lookupType('gamepb.activitypb.ShareRewardSummary');
  const { normalizeDiscoveryActivity } = require('../src/services/activity');
  const { read, context } = wishPanelFixture();
  t.mock.method(Date, 'now', () => wishStart + 1000);
  for (const [bytes, score] of [[[], null], [[16, 0], 0], [[16, 8], 8]]) {
    const summary = summaryType.decode(Buffer.from(bytes));
    const group = personalWishGroup(7);
    const row = group.children[1];
    group.children[1] = normalizeDiscoveryActivity({
      activity: { ...row, parent_id: group.id, start_time: row.startTime, end_time: row.endTime },
      share_reward: { summary },
    });
    context.scope += 'x';
    context.group = () => group;
    const { state } = await read();
    assert.equal(state.currentScore, score);
    assert.equal(state.nextThreshold, null, '档位不完整不能推算下个目标');
    const { store, api } = h.storeHarness();
    api.setGet(async () => ({ data: { ok: true, state } }));
    await store.loadUpdate('wish', 'acc-1');
    assert.equal(store.updateReads.wish.data.currentScore, score);
    store.cancelActivityReads();
    assert.equal(store.updateReads.wish.data, null);
  }
});
