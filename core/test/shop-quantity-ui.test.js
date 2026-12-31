const test = require('node:test'); const assert = require('node:assert/strict');
const path = require('node:path'); const fs = require('node:fs');
const h = require('./activity-availability.test');
const { vue, pinia, render, makeNode, compileSfcModule, evaluateModule, textOf, buttonsOf, findAll, click, flush, apiMock, deferred } = h;
const roots = [];
const files = ['views/Shop.vue', 'components/BagPanel.vue', 'stores/shop.ts', 'stores/bag.ts', 'components/shop/PurchaseQuantityModal.vue', 'components/shop/RareSeedPanel.vue'].map(name => path.join(h.WEB, 'src', name));
const before = files.map(file => [file, h.fingerprintOf(file)]);
function setup(kind = 'shop', options = {}) {
  const p = pinia.createPinia(); pinia.setActivePinia(p);
  const api = apiMock(); const toasts = []; const account = vue.ref('synthetic-a');
  const wallet = { gold: '100000', coupon: '100000', diamond: '100000', goldBean: '100000', level: 240 };
  const running = vue.ref(options.running ?? true);
  const connected = vue.ref(options.connected ?? true);
  const owner = vue.ref(options.owner);
  const statusReads = [];
  const useAccountStore = pinia.defineStore('account', () => ({ currentAccountId: account,
    currentAccount: vue.computed(() => ({ id: account.value, name: '示例账号', running: running.value })) }));
  const useStatusStore = pinia.defineStore('status', () => ({ status: vue.computed(() => ({ status: wallet, connection: { connected: connected.value } })), loading: vue.ref(false), error: vue.ref(''), realtimeConnected: vue.ref(true), currentStatusReady: vue.computed(() => !!account.value && (owner.value ?? account.value) === account.value),
    fetchStatus: async id => { statusReads.push(id); }, clearAccountScopedData() {} }));
  const ordinary = { id: 7, name: '示例种子', itemId: 20001, price: 5, priceDec: '5', itemCountDec: '2', quoteKnown: true, quoteFingerprint: 'a'.repeat(64), shopKind: 'seed', currencyId: 1001, requiredLevel: 1, unlocked: true, limitCountDec: '8', boughtNumDec: '1', seedLevel: 1 };
  const goods = { goodsId: 1006, name: '示例狗粮礼包', zone: 'packages', price: { amountDec: '33' }, items: [{ id: 90004, name: '1天狗粮', countDec: '1' }], quoteFingerprint: 'b'.repeat(64), isFree: false, enabled: true, currencyName: '点券', currencyBalance: '1000', balanceKnown: true, canBuy: true, catalogRestricted: null, limit: { present: false } };
  const bag = { items: [{ id: 40001, name: '示例果实', itemType: 6, price: 3, priceDec: '3', priceId: 1001, priceUnit: '金币', count: 7, countDec: '7', sellable: true, saleQuoteFingerprint: 'c'.repeat(64) }], originalItems: [{ id: 40001, uidDec: '9007199254740993', countDec: '4' }, { id: 40001, uidDec: '9007199254740994', countDec: '3' }] };
  const state = { ordinary, goods, bag, failRead: false };
  api.setGet(async url => {
    if (options.getGate) await options.getGate.promise;
    if (state.failRead) return { data: { ok: false, error: '合成读取失败' } };
    if (url === '/api/shop/rare' && options.rare) return { data: { ok: true, data: structuredClone(options.rare) } };
    if (url === '/api/shop/seed') return { data: { ok: true, data: [state.ordinary] } };
    if (url === '/api/shop/mall') return { data: { ok: true, data: { zones: { featured: state.featured || [], packages: [state.goods], unknown: [] } } } };
    if (url === '/api/shop/mall/monthcard') return { data: { ok: true, data: { cards: [], ownershipKnown: false } } };
    if (url === '/api/shop/mall/recharge') return { data: { ok: true, data: { tiers: [{ id: 1, priceYuan: '1', gainDiamond: 10, firstChargeBonusDiamond: 10 }], notes: [] } } };
    if (url === '/api/bag') return { data: { ok: true, data: state.bag } };
    if (url === '/api/settings') {
      if (options.readSettings) return options.readSettings();
      return { data: { ok: true, data: { automation: {} } } };
    }
    return { data: { ok: true, data: [] } };
  });
  const cache = new Map();
  function resolve(spec) {
    // The synthetic renderer has no browser classList/CSS engine. Keep the real
    // component transition lifecycle without DOM-specific animation hooks.
    if (spec === 'vue') return { ...vue, Transition: vue.BaseTransition };
    if (spec === 'pinia') return pinia;
    if (spec === 'vue-router') return { useRoute: () => ({ query: options.query || {} }), useRouter: () => ({ push: options.push || (() => {}) }) };
    if (spec === '@/api') return { __esModule: true, default: api.instance };
    if (spec === '@/stores/account') return { useAccountStore };
    if (spec === '@/stores/status') return { useStatusStore };
    if (spec === '@/stores/toast') return { useToastStore: () => ({ success: value => toasts.push(['success', value]), error: value => toasts.push(['error', value]), warning: value => toasts.push(['warning', value]) }) };
    if (spec === '@vueuse/core') return { useStorage: (_, initial) => vue.ref(initial), useIntervalFn: () => ({ pause() {}, resume() {} }) };
    if (spec.startsWith('@/')) {
      const target = path.join(h.WEB, 'src', spec.slice(2));
      if (cache.has(target)) return cache.get(target);
      if (spec.endsWith('.vue')) { const output = { __esModule: true, default: compileSfcModule(target, resolve) }; cache.set(target, output); return output; }
      if (fs.existsSync(`${target  }.ts`)) { const output = evaluateModule(fs.readFileSync(`${target  }.ts`, 'utf8'), resolve, `${target  }.ts`); cache.set(target, output); return output; }
    }
    return undefined;
  }
  const component = compileSfcModule(path.join(h.WEB, 'src', kind === 'shop' ? 'views/Shop.vue' : 'components/BagPanel.vue'), resolve);
  const root = makeNode('root'); roots.push(root);
  const banner = options.banner && resolve('@/components/shop/MysteryMerchantBanner.vue').default;
  render(banner ? vue.h(vue.Fragment, [vue.h(banner), vue.h(component)]) : vue.h(component), root);
  return { root, api, state, toasts, running, connected, owner, statusReads, account: vue.toRef(useAccountStore(p), 'currentAccountId'),
    shop: kind === 'shop' ? resolve('@/stores/shop').useShopStore(p) : null, bagStore: kind === 'bag' ? resolve('@/stores/bag').useBagStore(p) : null };
}
const button = (root, text) => buttonsOf(root).find(node => textOf(node).trim() === text);
const quantity = root => findAll(root, node => node.props['aria-label'] === '数量')[0];
test.after(() => { while (roots.length) render(null, roots.pop()); for (const [file, fingerprint] of before) assert.deepEqual(h.fingerprintOf(file), fingerprint); });
const shopReads = f => f.api.calls.get.filter(row => row.url.startsWith('/api/shop/')).map(row => row.url.slice(10)).sort();
const allShops = ['decoration', 'mall', 'mystery', 'pet', 'seed'];

async function openMystery(action = 'buy') {
  const f = setup('shop', { query: { tab: 'mystery' } });
  await flush();
  const offer = { active: true, purchased: false, npcId: 10, itemId: 17, itemType: 1, itemName: '报价甲',
    itemCount: 2, currencyId: 1001, currencyName: '金币', price: 5, originalPrice: 10, discount: 50,
    startTime: 1, endTime: Math.floor(Date.now() / 1000) + 300 };
  f.api.setGet(async () => ({ data: { ok: true, data: { ...offer } } }));
  await f.shop.fetchMysteryShop(f.account.value);
  await flush();
  click(button(f.root, action === 'buy' ? '购买后商人将离开' : '请离'));
  await flush();
  const confirm = button(f.root, '确定');
  assert.ok(confirm);
  return { ...f, offer, confirm };
}

test('mystery confirmation cannot follow a replacement, stale price, failed read or inactive merchant', async () => {
  for (const change of [{ npcId: 20, price: 100 }, { price: 6 }, { currencyId: 1002 }, { itemCount: 9 },
    { active: false }, { purchased: true }, { endTime: 1 }, { itemId: 18 }]) {
    const f = await openMystery();
    Object.assign(f.shop.mysteryOffer, change);
    click(f.confirm);
    await flush();
    assert.equal(f.api.calls.post.length, 0, JSON.stringify(change));
    assert.equal(button(f.root, '确定'), undefined);
  }
  const f = await openMystery('abandon');
  const gate = deferred();
  f.api.setGet(() => gate.promise);
  const reading = f.shop.fetchMysteryShop(f.account.value);
  click(f.confirm);
  await flush();
  assert.equal(button(f.root, '确定'), undefined);
  assert.equal(button(f.root, '请离'), undefined);
  gate.resolve({ data: { ok: false, error: '读取失败' } });
  await reading;
  await flush();
  assert.equal(button(f.root, '请离'), undefined);
  assert.equal(f.api.calls.post.length, 0);
});

test('mystery actions pin the original account and quote, send once and require the expected receipt', async () => {
  for (const [action, receipt, confirmed] of [
    ['buy', { purchased: true, reward: { itemId: 17, count: 2 } }, true],
    ['buy', { purchased: false, reward: { itemId: 17, count: 2 } }, false],
    ['buy', { purchased: true, reward: { itemId: 99, count: 2 } }, false],
    ['buy', { purchased: true, reward: { itemId: 17, count: 0 } }, false],
    ['abandon', { abandoned: true }, true], ['abandon', {}, false],
  ]) {
    const f = await openMystery(action);
    f.api.setPost(async () => ({ data: { ok: true, data: receipt } }));
    click(f.confirm); click(f.confirm); await flush();
    assert.equal(f.api.calls.post.length, 1);
    const post = f.api.calls.post[0];
    assert.equal(post.url, `/api/shop/mystery/${action}`);
    assert.equal(post.accountId, 'synthetic-a');
    assert.equal(post.body.accountId, post.accountId);
    for (const key of ['npcId', 'itemId', 'itemType', 'itemCount', 'currencyId', 'price', 'originalPrice', 'discount', 'startTime', 'endTime'])
      assert.equal(post.body[key], f.offer[key]);
    assert.deepEqual(f.toasts.map(row => row[0]), [confirmed ? 'success' : 'error']);
    assert.equal(button(f.root, '确定'), undefined);
  }
});

test('a sent mystery action reports the original item across a reprice, but never across a reconnect', async () => {
  for (const reconnect of [false, true]) {
    const f = await openMystery();
    const gate = deferred();
    f.api.setPost(() => gate.promise);
    click(f.confirm); await flush();
    if (reconnect) {
      f.connected.value = false;
      f.connected.value = true;
    }
    else {
      f.shop.mysteryOffer = { ...f.offer, npcId: 20, itemName: '报价乙', price: 100 };
    }
    gate.resolve({ data: { ok: true, data: { purchased: true, reward: { itemId: 17, count: 2 } } } });
    await flush();
    assert.equal(f.api.calls.post.length, 1);
    if (reconnect) assert.equal(f.toasts.length, 0);
    else assert.match(f.toasts[0][1], /报价甲.*5 金币/);
  }
});

test('shop waits for its own running, connected account and shares the first mystery read with the banner', async () => {
  const f = setup('shop', { banner: true, running: false, owner: 'synthetic-a', query: { tab: 'mystery' } });
  await flush();
  assert.deepEqual(shopReads(f), []);
  f.connected.value = false;
  f.running.value = true;
  await flush();
  click(button(f.root, '刷新')); await flush();
  assert.deepEqual(shopReads(f), []);
  assert.deepEqual(f.statusReads, ['synthetic-a']);
  f.owner.value = 'synthetic-b';
  f.connected.value = true;
  await flush();
  assert.deepEqual(shopReads(f), []);
  f.owner.value = 'synthetic-a';
  await flush();
  assert.deepEqual(shopReads(f), allShops);
  f.api.calls.get.length = 0;
  f.account.value = 'synthetic-b';
  await flush();
  assert.deepEqual(shopReads(f), []);
  assert.equal(f.shop.seeds.length, 0);
  f.owner.value = 'synthetic-b';
  await flush();
  assert.deepEqual(shopReads(f), allShops);
  assert.ok(f.api.calls.get.every(row => row.accountId === 'synthetic-b'));
  assert.equal(f.api.calls.post.length, 0);
});

test('ready shop mount loads once, explicit refresh reloads and a disconnect invalidates old reads and confirmation', async () => {
  const f = setup('shop', { banner: true });
  await flush();
  assert.deepEqual(shopReads(f), allShops);
  f.api.calls.get.length = 0;
  click(button(f.root, '刷新')); await flush();
  assert.deepEqual(shopReads(f), allShops);
  click(button(f.root, '选择购买数量')); await flush();
  assert.ok(quantity(f.root));
  const stale = deferred();
  f.api.setGet(() => stale.promise);
  const first = f.shop.fetchSeeds('synthetic-a');
  f.connected.value = false;
  await flush();
  assert.equal(quantity(f.root), undefined);
  assert.equal(f.shop.seeds.length, 0);
  f.api.calls.get.length = 0;
  f.api.setGet(async url => ({ data: { ok: true, data: url === '/api/shop/seed' ? [f.state.ordinary] : [] } }));
  f.connected.value = true;
  await flush();
  assert.deepEqual(shopReads(f), allShops);
  stale.resolve({ data: { ok: true, data: [{ ...f.state.ordinary, name: '失效报价' }] } });
  await first; await flush();
  assert.equal(f.shop.seeds[0].name, '示例种子');
  f.api.calls.get.length = 0;
  f.connected.value = false;
  f.connected.value = true;
  await flush();
  assert.deepEqual(shopReads(f), allShops);
  assert.equal(f.api.calls.post.length, 0);
});

test('offline rare shop stays idle and recovery preserves the unsaved policy', async () => {
  const f = rareShop({ connected: false });
  await flush();
  assert.deepEqual(shopReads(f), []);
  f.connected.value = true;
  await flush();
  assert.deepEqual(shopReads(f), ['rare']);
  f.amount('金币').props['onUpdate:modelValue'](8888);
  await flush();
  f.connected.value = false;
  await flush();
  f.connected.value = true;
  await flush();
  assert.deepEqual(shopReads(f), ['rare', 'rare']);
  assert.equal(Number(f.amount('金币').value), 8888);
  assert.equal(f.api.calls.post.length, 0);
  await f.press('种子商店');
  assert.match(textOf(f.root), /示例种子/);
});

test('offline mall waits for a connection for month cards but still exposes the static recharge guide', async () => {
  const f = setup('shop', { connected: false, query: { tab: 'mall' } });
  await flush();
  click(button(f.root, '月卡')); await flush();
  assert.deepEqual(shopReads(f), []);
  f.connected.value = true;
  await flush();
  assert.deepEqual(shopReads(f), [...allShops, 'mall/monthcard'].sort());
  assert.match(textOf(f.root), /持有与到期状态以游戏内/);
  f.connected.value = false;
  await flush();
  f.api.calls.get.length = 0;
  click(button(f.root, '充值')); await flush();
  assert.deepEqual(shopReads(f), ['mall/recharge']);
  assert.match(textOf(f.root), /首充资格以游戏内状态为准/);
  assert.equal(f.api.calls.post.length, 0);
});

test('leaving the shop invalidates delayed page reads and keeps the shared banner quote', async () => {
  const gate = deferred();
  const f = setup('shop', { getGate: gate });
  await flush();
  assert.equal(f.shop.loading, true);
  render(null, f.root);
  gate.resolve();
  await flush();
  assert.equal(f.shop.loading, false);
  assert.deepEqual(f.shop.seeds, []);
  assert.deepEqual(f.shop.mallGoods, []);
  assert.equal(f.shop.mysteryOfferAccountId, 'synthetic-a');
});

test('rare shop rereads once after a delayed response across a reconnect without resubmitting', async () => {
  const f = rareShop();
  await flush();
  const old = deferred();
  const fresh = { ...f.rare, revision: 'two', policy: { ...f.rare.policy, budget: { ...f.rare.policy.budget, 1001: 6000 } } };
  let reads = 0;
  f.api.setGet(async () => ++reads === 1 ? old.promise : { data: { ok: true, data: fresh } });
  await f.press('刷新');
  f.connected.value = false;
  f.connected.value = true;
  old.resolve({ data: { ok: true, data: f.rare } });
  await flush();
  assert.equal(reads, 2);
  assert.equal(Number(f.amount('金币').value), 6000);
  assert.equal(f.api.calls.post.length, 0);
});

test('actual Shop/store provides quantities for every mall good, local maximum/cancel are zero request, and confirmation writes once', async () => {
  const f = setup(); await flush(); click(button(f.root, '道具商店')); await flush(); click(button(f.root, '礼包')); await flush();
  click(button(f.root, '选择购买数量')); await flush(); const reads = f.api.calls.get.length;
  click(button(f.root, '最大')); await flush(); assert.equal(f.api.calls.get.length, reads); assert.equal(f.api.calls.post.length, 0);
  click(button(f.root, '取消')); await flush(); assert.equal(f.api.calls.post.length, 0);
  click(button(f.root, '选择购买数量')); await flush(); quantity(f.root).props['onUpdate:modelValue']('3'); await flush();
  assert.match(textOf(f.root), /99 点券/); click(button(f.root, '确认购买')); click(button(f.root, '确认购买')); await flush();
  assert.equal(f.api.calls.post.length, 1); assert.equal(f.api.calls.post[0].body.count, '3'); assert.match(f.api.calls.post[0].body.operationId, /\w{8}/);
});
test('zero max and fractional/empty quantities cannot be submitted; wide totals remain exact', async () => {
  const f = setup(); await flush(); click(button(f.root, '选择购买数量')); await flush();
  for (const value of ['', '0', '-1', '1.5', '8']) {
    quantity(f.root).props['onUpdate:modelValue'](value); await flush(); assert.equal(button(f.root, '确认购买').props.disabled, true);
  }
  assert.equal(f.api.calls.post.length, 0);
  click(button(f.root, '取消')); await flush();
  f.state.ordinary.priceDec = '9007199254740993'; f.state.ordinary.currencyId = 1001;
  // Mount the real modal directly for a balance beyond Number precision.
  const props = { show: true, itemName: '精确价格', unitPrice: '9007199254740993', currencyLabel: '金币', balance: '9223372036854775807', maxQuantity: '99' };
  const modalRoot = makeNode('root'); roots.push(modalRoot);
  const component = compileSfcModule(path.join(h.WEB, 'src/components/shop/PurchaseQuantityModal.vue'), spec => spec === 'vue' ? vue : spec === '@/utils/commerce-quantity' ? evaluateModule(fs.readFileSync(path.join(h.WEB, 'src/utils/commerce-quantity.ts'), 'utf8'), () => undefined) : undefined);
  render(vue.h(component, props), modalRoot); await flush(); quantity(modalRoot).props['onUpdate:modelValue']('3'); await flush();
  assert.match(textOf(modalRoot), /27,021,597,764,222,979/);
  render(vue.h(component, { ...props, maxQuantity: 0 }), modalRoot); await flush(); assert.equal(button(modalRoot, '确认购买').props.disabled, true);
});
test('account switch, catalog change and unmount discard old confirmations and late writes', async () => {
  const f = setup(); await flush(); click(button(f.root, '选择购买数量')); await flush();
  f.account.value = 'synthetic-b'; await flush(); assert.equal(quantity(f.root), undefined); assert.equal(f.api.calls.post.length, 0);
  click(button(f.root, '选择购买数量')); await flush(); f.state.ordinary = { ...f.state.ordinary, priceDec: '6' }; await f.shop.fetchSeeds('synthetic-b'); await flush(); assert.equal(quantity(f.root), undefined);
  click(button(f.root, '选择购买数量')); await flush(); const gate = deferred(); f.api.setPost(async () => { await gate.promise; return { data: { ok: true } }; });
  click(button(f.root, '确认购买')); await flush(); render(null, f.root); gate.resolve(); await flush(); assert.equal(f.toasts.length, 0);
});
test('ordinary failure releases busy and confirmed success remains success when subsequent refresh fails', async () => {
  const f = setup(); await flush(); f.api.setPost(async () => ({ data: { ok: false, error: '合成拒绝' } }));
  click(button(f.root, '选择购买数量')); await flush(); click(button(f.root, '确认购买')); await flush(); assert.ok(f.toasts.some(row => row[0] === 'error'));
  f.api.setPost(async () => { f.state.failRead = true; return { data: { ok: true } }; });
  click(button(f.root, '选择购买数量')); await flush(); click(button(f.root, '确认购买')); await flush();
  assert.ok(f.toasts.some(row => row[0] === 'success')); assert.equal(f.shop.seeds.length, 1);
});
test('month card and recharge only read after explicit selection, with payment and ownership limits visible', async () => {
  const f = setup(); await flush(); assert.equal(f.api.calls.get.some(row => /monthcard|recharge/.test(row.url)), false);
  click(button(f.root, '道具商店')); await flush(); click(button(f.root, '月卡')); await flush(); assert.match(textOf(f.root), /持有与到期状态以游戏内/);
  click(button(f.root, '充值')); await flush(); assert.match(textOf(f.root), /首充资格以游戏内状态为准/); assert.match(textOf(f.root), /¥1/); assert.equal(f.api.calls.post.length, 0);
});
test('actual Bag/store allocates only selected quantity across exact UIDs and preserves the existing batch entry', async () => {
  const f = setup('bag'); await flush();
  const sell = buttonsOf(f.root).find(node => node.props['aria-label'] === '出售 示例果实');
  assert.ok(sell, buttonsOf(f.root).map(textOf).join('|')); sell.props.onClick({ stopPropagation() {} }); await flush();
  quantity(f.root).props['onUpdate:modelValue']('5'); await flush(); assert.match(textOf(f.root), /15 金币/); assert.equal(f.api.calls.post.length, 0);
  click(button(f.root, '确认出售')); await flush(); assert.equal(f.api.calls.post.length, 1);
  assert.deepEqual(f.api.calls.post[0].body.items, [{ id: 40001, uid: '9007199254740993', count: '4' }, { id: 40001, uid: '9007199254740994', count: '1' }]);
  assert.equal(f.api.calls.post[0].body.explicitBatch, true); assert.ok(f.api.calls.post[0].body.quotes[40001]);
});
test('actual Bag use confirmation and store preserve long UID and quantity without writes before confirmation', async () => {
  const f = setup('bag'); await flush();
  f.state.bag = { items: [{ id: 20001, name: '示例礼包', itemType: 11, usable: true, count: 9007199254740992, countDec: '9007199254740993' }],
    originalItems: [{ id: 20001, uid: 9007199254740992, uidDec: '9007199254740993', countDec: '9007199254740993' }] };
  await f.bagStore.fetchBag('synthetic-a'); await flush();
  click(buttonsOf(f.root).find(node => textOf(node).includes('道具'))); await flush();
  const use = buttonsOf(f.root).find(node => node.props.title === '使用全部'); assert.ok(use);
  use.props.onClick({ stopPropagation() {} }); await flush();
  assert.equal(f.api.calls.post.length, 0);
  assert.match(textOf(f.root).replaceAll(',', ''), /9007199254740993/);
  click(button(f.root, '确认使用')); await flush();
  assert.equal(f.api.calls.post.length, 1);
  assert.equal(f.api.calls.post[0].body.uid, '9007199254740993');
  assert.equal(f.api.calls.post[0].body.count, '9007199254740993');
});
test('a verified free offer with sparse zero-price fields still opens a one-unit zero-cost confirmation', async () => {
  const f = setup(); await flush();
  f.state.goods = { ...f.state.goods, isFree: true, price: { amountDec: '' }, balanceKnown: false, currencyBalance: '',
    limit: { present: true, limitCountDec: '1', boughtNumDec: '0', remainingDec: '1' }, catalogRestricted: { type: 1, times: 1 } };
  await f.shop.fetchMall('synthetic-a'); click(button(f.root, '道具商店')); await flush(); click(button(f.root, '礼包')); await flush();
  click(button(f.root, '领取礼包')); await flush(); assert.ok(quantity(f.root));
  click(button(f.root, '最大')); await flush(); assert.equal(String(quantity(f.root).value ?? quantity(f.root).props.value), '1');
  assert.match(textOf(f.root), /总消耗：免费/); assert.equal(f.api.calls.post.length, 0);
});
test('fulfilled malformed rows keep the last usable Shop and Bag snapshots instead of crashing templates', async () => {
  const f = setup(); await flush();
  f.api.setGet(async () => ({ data: { ok: true, data: [null] } }));
  await f.shop.fetchSeeds('synthetic-a'); await flush(); assert.equal(f.shop.seeds.length, 1); assert.ok(f.shop.error);
  const bag = setup('bag'); await flush();
  bag.api.setGet(async () => ({ data: { ok: true, data: { items: [null], originalItems: [] } } }));
  await bag.bagStore.fetchBag('synthetic-a'); await flush(); assert.equal(bag.bagStore.items.length, 1); assert.ok(bag.bagStore.error);
});
test('Bag separates a held stack from sellable stock and explicitly reviews it without submitting a sale', async () => {
  const f = setup('bag'); await flush();
  const original = f.state.bag.items[0];
  const hold = { uid: f.state.bag.originalItems[0].uidDec, status: 'declared', token: 'a'.repeat(64) };
  const item = { ...original, saleHolds: [hold] };
  f.state.bag = { ...f.state.bag, items: [item] };
  await f.bagStore.fetchBag('synthetic-a'); await flush();
  const clickItemAction = node => node.props.onClick({stopPropagation() {}});
  clickItemAction(buttonsOf(f.root).find(node => node.props['aria-label'] === '出售 示例果实')); await flush();
  click(button(f.root, '最大')); await flush();
  assert.equal(String(quantity(f.root).value ?? quantity(f.root).props.value), '3');
  click(button(f.root, '取消')); await flush();
  const review = () => buttonsOf(f.root).find(node => textOf(node).includes('核对出售记录'));
  clickItemAction(review()); await flush(); assert.match(textOf(f.root), /官方游戏确认.*7/);
  click(button(f.root,'取消')); await flush(); assert.equal(f.api.calls.post.length,0);
  f.api.setPost(async () => { f.state.bag = { ...f.state.bag, items: [original] }; return {data:{ok:true,data:{reviewed:1}}}; });
  clickItemAction(review()); await flush(); click(button(f.root,'已核对库存')); await flush();
  assert.deepEqual(f.api.calls.post.map(row => [row.url,row.accountId]), [['/api/bag/sell/review','synthetic-a']]);
  assert.deepEqual(f.api.calls.post[0].body, {id:item.id,quote:item.saleQuoteFingerprint,holds:[hold.token],confirmed:true});
  assert.equal(review(), undefined);
});

test('mall defaults to available goods, shows each free reward and refreshes only the mall after confirmation', async () => {
  const f = setup(); await flush();
  f.state.goods = { ...f.state.goods, name: '看广告礼包', goodsId: 1059, isFree: true, channel: 'ad', price: { amountDec: '0', free: true },
    items: [{ id: 80001, name: '化肥', countDec: '5' }, { id: 6011, name: '小兔子', countDec: '2' }],
    limit: { present: true, limitType: 1, limitCountDec: '1', boughtNumDec: '0', remainingDec: '1' } };
  await f.shop.fetchMall('synthetic-a');
  click(button(f.root, '道具商店')); await flush();
  assert.equal(button(f.root, '特惠（限时）'), undefined);
  assert.ok(button(f.root, '领取礼包'));
  const n = f.api.calls.get.length;
  click(buttonsOf(f.root).find(node => textOf(node).trim().startsWith('免费'))); await flush();
  click(button(f.root, '领取礼包')); await flush();
  assert.match(textOf(f.root), /小兔子/);
  assert.match(textOf(f.root), /若需要观看广告/);
  assert.doesNotMatch(textOf(f.root), /余额：未知/);
  assert.equal(f.api.calls.post.length, 0);
  f.api.setPost(async () => {
    f.state.goods = { ...f.state.goods, canBuy: false, claimState: 'claimed' };
    return { data: { ok: true } };
  });
  click(button(f.root, '确认领取')); await flush();
  assert.equal(f.api.calls.post.length, 1);
  assert.deepEqual(f.api.calls.get.slice(n).map(c => c.url), ['/api/shop/mall']);
  assert.ok(button(f.root, '今日已领').props.disabled);
});

test('the live featured section exposes the gold bean collection pack and confirms its actual currency', async () => {
  const f = setup();
  f.state.featured = [{ ...f.state.goods, goodsId: 1047, zone: 'featured', name: '金豆豆藏品礼包',
    price: { currencyId: 1005, amountDec: '300' }, currencyName: '金豆豆', currencyBalance: '900',
    items: [{ id: 101619, name: '藏品礼包', countDec: '1' }] }];
  await flush(); await f.shop.fetchMall('synthetic-a'); click(button(f.root, '道具商店')); await flush();
  click(button(f.root, '特惠（限时）')); await flush();
  assert.match(textOf(f.root), /金豆豆藏品礼包/);
  click(button(f.root, '选择购买数量')); await flush();
  quantity(f.root).props['onUpdate:modelValue']('2'); await flush();
  assert.match(textOf(f.root), /600 金豆豆/);
  click(button(f.root, '取消')); await flush();
  assert.equal(f.api.calls.post.length, 0);
});

test('过期琼酿商城深链保持普通商城可用，旧期报价不再显示', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-24T23:59:59+08:00'));
  const f = setup('shop', { query: { tab: 'mall', zone: 'black-plum' } });
  f.state.featured = [
    { ...f.state.goods, goodsId: 10007, zone: 'featured', activity: 'blackPlum', name: '黑布林点券礼包' },
    { ...f.state.goods, goodsId: 10006, zone: 'featured', name: '发疯大葱' },
  ];
  await flush();
  await f.shop.fetchMall('synthetic-a');
  await flush();
  assert.match(textOf(f.root), /示例狗粮礼包/);
  assert.equal(button(f.root, '黑布林种子'), undefined);
  assert.equal(findAll(f.root, node => node.props.href === '/activity#qingmei').length, 0);
  click(button(f.root, '特惠（限时）')); await flush();
  assert.match(textOf(f.root), /发疯大葱/);
  assert.doesNotMatch(textOf(f.root), /黑布林点券礼包/);
  assert.equal(f.api.calls.post.length, 0);
});

function rareShop(options = {}) {
  const rare = {
    policy: { enabled: true, smart: false, seedIds: [20017], perSlot: 2, budget: { 1001: 12900, 1004: 0, 1014: 0 } },
    revision: 'one', selected: [{ id: 20017, name: '草莓种子' }],
    now: Date.now(), day: '2026-06-01', spent: { 1001: 0, 1004: 0, 1014: 0 },
    shop: { ends: Math.floor(Date.now() / 1000) + 600, slots: [] },
  };
  const f = setup('shop', { ...options, rare, query: { tab: 'rare' } });
  const amount = name => findAll(f.root, n => n.props['aria-label'] === `${name}每日预算`)[0];
  const field = name => findAll(f.root, n => n.tag === 'label' && textOf(n).trim() === name)[0];
  const submit = async () => {
    findAll(f.root, n => n.props.id === 'rare-settings')[0].props.onSubmit({ preventDefault() {} });
    await flush();
  };
  const press = async label => { click(button(f.root, label)); await flush(); };
  return { ...f, rare, field, amount, press, submit };
}

test('rare shop preserves unsaved policy on refresh, blocks stale writes and reloads the authoritative revision', async () => {
  const f = rareShop();
  await flush();
  f.amount('金币').props['onUpdate:modelValue'](8888);
  await flush();
  await f.press('刷新');
  assert.equal(Number(f.amount('金币').value), 8888);
  assert.equal(button(f.root, '开启智能补货').props.disabled, true);
  f.rare.revision = 'two';
  f.rare.policy.budget[1001] = 6000;
  await f.press('刷新');
  assert.equal(Number(f.amount('金币').value), 8888);
  assert.match(textOf(f.root), /其他页面已更新购买设置/);
  await f.submit();
  assert.equal(f.api.calls.post.length, 0);
  await f.press('载入新设置');
  assert.equal(Number(f.amount('金币').value), 6000);
  assert.equal(button(f.root, '保存购买设置').props.disabled, true);
  f.api.setPost(async (url, data) => {
    assert.equal(url, '/api/shop/rare/policy');
    f.rare.policy = structuredClone(data.policy);
    f.rare.revision = 'three';
    return { data: { ok: true, data: structuredClone(f.rare) } };
  });
  await f.press('开启智能补货');
  assert.equal(f.api.calls.post.length, 1);
  const action = f.api.calls.post[0];
  assert.equal(action.body.revision, 'two');
  assert.equal(action.body.allowDiamonds, false);
  assert.deepEqual(action.body.policy.budget, { 1001: 6000, 1004: 0, 1014: 0 });
  assert.deepEqual(action.body.policy.seedIds, [20017]);
  assert.ok(button(f.root, '暂停智能补货'));
});

test('diamond authority expires on amount change and a missing rare shop receipt cannot clear a draft', async () => {
  const f = rareShop();
  await flush();
  const input = () => findAll(f.field('允许使用钻石购种'), n => n.tag === 'input')[0];
  const approve = async () => { input().props['onUpdate:modelValue'](true); await flush(); };
  const setBudget = async value => {
    f.amount('钻石').props['onUpdate:modelValue'](value);
    f.amount('钻石').props.onInput();
    await flush();
  };
  await setBudget(12);
  assert.equal(button(f.root, '保存购买设置').props.disabled, true);
  await approve();
  assert.equal(button(f.root, '保存购买设置').props.disabled, false);
  await setBudget(13);
  assert.equal(button(f.root, '保存购买设置').props.disabled, true);
  await approve();
  await f.submit();
  assert.match(textOf(f.root), /13 钻石.*仅购买草莓种子/);
  assert.equal(f.api.calls.post.length, 0);
  await f.press('取消');
  assert.equal(f.api.calls.post.length, 0);
  await f.submit();
  f.api.setPost(async () => ({ data: { ok: true, data: {} } }));
  await f.press('确认预算并开启');
  assert.equal(f.api.calls.post.length, 1);
  assert.equal(f.api.calls.post[0].body.allowDiamonds, true);
  assert.equal(Number(f.amount('钻石').value), 13);
  assert.match(textOf(f.root), /回执与购买设置不一致/);
  assert.doesNotMatch(textOf(f.root), /已保存，下一轮/);
  await f.press('还原');
  assert.equal(Number(f.amount('钻石').value), 0);
});

test('神秘商人按当前账号展示实际授权，读失败可重试并直接打开补给设置', async () => {
  const destinations = [];
  const stale = deferred();
  let reads = 0;
  const response = (enabled, currency) => ({ data: { ok: true, data: { automation: {
    mystery_shop_auto_buy: enabled, mystery_shop_allow_gold: currency === 'gold',
    mystery_shop_allow_coupon: currency === 'coupon', mystery_shop_allow_gold_bean: false,
  } } } });
  const f = setup('shop', {
    query: { tab: 'mystery' },
    push: value => destinations.push(value),
    readSettings: async () => {
      reads++;
      if (reads === 1) return stale.promise;
      if (reads === 2) return { data: { ok: false } };
      return response(true, 'gold');
    },
  });
  await flush();
  assert.equal(reads, 1);
  assert.match(textOf(f.root), /正在读取购买设置/);
  f.account.value = 'second';
  await flush();
  assert.equal(reads, 2);
  assert.doesNotMatch(textOf(f.root), /未开启/);
  click(button(f.root, '读取失败，点击重试'));
  await flush();
  assert.match(textOf(f.root), /允许使用金币/);
  stale.resolve(response(true, 'coupon'));
  await flush();
  assert.doesNotMatch(textOf(f.root), /允许使用点券/);
  click(button(f.root, '前往设置'));
  assert.deepEqual(destinations, [{ path: '/settings', query: { tab: 'automation', section: 'supply' } }]);
  assert.equal(f.api.calls.post.length, 0);
});

test('daily overview separates automatic completion, manual-only offers and unfinished regular gifts', () => {
  const component = compileSfcModule(path.join(h.WEB, 'src/components/DailyOverview.vue'), name => name === 'vue' ? vue : undefined);
  const root = makeNode('root');
  const show = (doneToday, adRequired, adManualOnly = false) => {
    render(vue.h(component, { dailyGifts: { gifts: [{ key: 'mall_free_gifts', label: '商城免费礼包',
      enabled: true, doneToday, adRequired, adManualOnly, lastAt: 0 }] } }), root);
    return textOf(root);
  };
  try {
    const finished = show(true, true);
    assert.match(finished, /自动项已完成.*游戏内观看广告/);
    assert.doesNotMatch(finished, /等待执行|完成时间/);
    assert.match(show(false, true, true), /需在游戏内领取/);
    assert.match(show(false, true), /等待执行.*游戏内观看广告/);
    assert.match(show(true, false), /今日已完成/);
    assert.doesNotMatch(show(true, false), /广告礼包/);
  } finally { render(null, root); }
});
