'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { vue, pinia, WEB, compileSfcModule, evaluateModule, render, makeNode, textOf, deferred, flush } = require('./activity-availability.test');

test('real mystery banner only reads a ready account and ignores an earlier account still in flight', async t => {
    const selected = vue.ref('a');
    const running = vue.reactive({ a: false, b: true });
    const statusAccount = vue.ref('');
    const connected = vue.ref(true);
    const intervals = new Map();
    const reads = [];
    const interval = 3 * 60 * 60 * 1000;
    const api = { __esModule: true, default: {
        get(url, options) {
            assert.equal(url, '/api/shop/mystery');
            const gate = deferred();
            reads.push({ account: options.headers['x-account-id'], gate });
            return gate.promise;
        },
    } };
    pinia.setActivePinia(pinia.createPinia());
    const useAccountStore = pinia.defineStore('fixture-account', () => ({
        currentAccountId: selected,
        currentAccount: vue.computed(() => ({ id: selected.value, running: running[selected.value] })),
    }));
    const useStatusStore = pinia.defineStore('fixture-status', () => ({
        status: vue.computed(() => ({ connection: { connected: connected.value } })),
        currentStatusReady: vue.computed(() => selected.value === statusAccount.value),
    }));
    const shopFile = path.join(WEB, 'src/stores/shop.ts');
    const deps = { vue, pinia, '@/api': api, '@/stores/account': { useAccountStore }, '@/stores/status': { useStatusStore } };
    const { useShopStore } = evaluateModule(fs.readFileSync(shopFile, 'utf8'), name => deps[name], shopFile);
    const banner = compileSfcModule(path.join(WEB, 'src/components/shop/MysteryMerchantBanner.vue'), name => ({
        ...deps,
        '@/stores/shop': { useShopStore },
        '@/stores/toast': { useToastStore: () => ({ warning() {} }) },
        'vue-router': { useRouter: () => ({ push() {} }) },
        '@vueuse/core': {
            useStorage: (_key, initial) => vue.ref(initial),
            useIntervalFn(callback, ms, { immediate = true } = {}) {
                const pause = () => intervals.delete(ms);
                const resume = () => intervals.set(ms, callback);
                if (immediate) resume();
                vue.onScopeDispose(pause);
                return { pause, resume };
            },
        },
    })[name]);
    const root = makeNode('root');
    t.after(() => render(null, root));
    const shop = useShopStore();
    const offer = itemName => ({ active: true, itemName, itemId: 1, itemCount: 1 });
    shop.mysteryOffer = offer('缓存报价');
    shop.mysteryOfferAccountId = 'a';
    const accountsRead = () => reads.map(entry => entry.account);
    const reply = (index, name) => reads[index].gate.resolve({ data: { ok: true, data: offer(name) } });
    render(vue.h(banner), root);
    await flush();
    assert.deepEqual(accountsRead(), [], 'paused mount must not read');
    assert.doesNotMatch(textOf(root), /缓存报价/);
    running.a = true;
    statusAccount.value = 'b';
    await flush();
    assert.deepEqual(accountsRead(), [], 'another account status cannot make this account ready');
    connected.value = false;
    statusAccount.value = 'a';
    await flush();
    assert.deepEqual(accountsRead(), [], 'offline status cannot trigger a read');
    connected.value = true;
    await flush();
    assert.deepEqual(accountsRead(), ['a'], 'same-account recovery reads immediately');
    assert.doesNotMatch(textOf(root), /缓存报价/);

    selected.value = 'b';
    await flush();
    assert.deepEqual(accountsRead(), ['a']);
    statusAccount.value = 'b';
    await flush();
    assert.deepEqual(accountsRead(), ['a', 'b'], 'old loading cannot block the newly ready account');
    reply(1, '乙账号商品');
    await flush();
    assert.match(textOf(root), /乙账号商品/);
    reply(0, '甲账号迟到商品');
    await flush();
    assert.match(textOf(root), /乙账号商品/);
    assert.doesNotMatch(textOf(root), /甲账号迟到商品/);

    const periodic = intervals.get(interval);
    assert.equal(typeof periodic, 'function');
    connected.value = false;
    await flush();
    assert.doesNotMatch(textOf(root), /乙账号商品/);
    assert.equal(intervals.has(interval), false);
    periodic();
    assert.equal(reads.length, 2, 'queued periodic callback cannot read offline');
    connected.value = true;
    await flush();
    assert.deepEqual(accountsRead(), ['a', 'b', 'b']);
    assert.doesNotMatch(textOf(root), /乙账号商品/);
    reply(2, '恢复后的乙账号商品');
    await flush();
    assert.match(textOf(root), /恢复后的乙账号商品/);
    intervals.get(interval)();
    await flush();
    assert.deepEqual(accountsRead(), ['a', 'b', 'b', 'b']);
    assert.doesNotMatch(textOf(root), /乙账号商品/);
    reads[3].gate.resolve({ data: { ok: false, error: 'fixture failure' } });
    await flush();
    assert.doesNotMatch(textOf(root), /乙账号商品/);
    connected.value = false;
    connected.value = true;
    await flush();
    assert.deepEqual(accountsRead(), ['a', 'b', 'b', 'b', 'b']);
    const shopRead = shop.fetchMysteryShop('b');
    reply(4, '较早的横幅读取');
    await flush();
    assert.doesNotMatch(textOf(root), /较早的横幅读取/);
    reply(5, '最新商城报价');
    await shopRead;
    await flush();
    assert.match(textOf(root), /最新商城报价/);
    periodic();
    await flush();
    render(null, root);
    reply(6, '卸载后才到的商品');
    await flush();
    assert.equal(intervals.size, 0);
    assert.doesNotMatch(textOf(root), /卸载后才到的商品/);
});
