'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const modules = path.join(root, 'web/node_modules');
const vue = require(path.join(modules, 'vue'));
const pinia = require(path.join(modules, 'pinia'));
const compiler = require(path.join(modules, 'vue/compiler-sfc'));
const ts = require(path.join(modules, 'typescript'));
function evaluate(source, deps, globals = {}) {
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext } }).outputText;
    const mod = { exports: {} };
    vm.compileFunction(code, ['require', 'module', 'exports', ...Object.keys(globals)])(name => {
        assert.ok(name in deps, `unexpected import ${name}`); return deps[name];
    }, mod, mod.exports, ...Object.values(globals));
    return mod.exports;
}
function deferred() { let resolve; let reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }
const response = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
const qr = id => response({ code: 0, data: { uuid: id, qrBase64: 'fixture-image' } });
const storage = { getItem: () => '' };
const panelSession = name => `test-user-${name}`;
function storeHarness(configLoader = () => Promise.resolve(response({ ok: true, config: {} }))) {
    const user = vue.reactive({ username: 'fixture', role: 'user', token: panelSession('a') });
    const configs = [];
    const calls = []; const timers = [];
    const useStore = evaluate(fs.readFileSync(path.join(root, 'web/src/stores/wx-login.ts'), 'utf8'), {
        vue, pinia, './user': { useUserStore: () => user },
    }, {
        localStorage: storage,
        fetch: (url, init) => {
            if (url.endsWith('wxlogin-config')) {
                configs.push({ token: init.headers['x-admin-token'], signal: init.signal });
                return configLoader(init);
            }
            assert.equal(url, '/api/proxy');
            const pending = deferred(); calls.push({ body: JSON.parse(init.body), token: init.headers['x-admin-token'], signal: init.signal, ...pending }); return pending.promise;
        },
        setTimeout: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; }, clearTimeout: () => {},
    }).useWxLoginStore;
    return { store: useStore(pinia.createPinia()), calls, timers, user, configs };
}
async function ready(h, id = 'session-a') { const pending = h.store.getQRCode(); h.calls.at(-1).resolve(qr(id)); assert.equal(await pending, true); }

test('native rejection and HTTP failure cannot be mistaken for waiting legacy QR states', async () => {
    const h = storeHarness(); await ready(h);
    for (const [body, ok] of [[{ Success: false, code: -1, Message: 'fixture authorization rejected' }, true], [{ code: -1, msg: 'fixture service failed' }, false]]) {
        const pending = h.store.checkLogin(); h.calls.at(-1).resolve(response(body, ok)); await pending;
        assert.equal(h.store.status, 'error'); assert.match(h.store.errorMessage, /fixture/);
        assert.equal(h.store.statusMessage, '');
    }
    for (const code of [-1, -2]) {
        const pending = h.store.checkLogin(); h.calls.at(-1).resolve(response({ code })); await pending;
        assert.equal(h.store.status, code === -2 ? 'confirming' : 'qr_ready');
    }
});

test('new QR aborts old check/code and ignores late success, rejection and finally', async () => {
    for (const kind of ['check', 'code']) {
        for (const failure of [false, true]) {
            const h = storeHarness(); await ready(h);
            const pending = kind === 'check' ? h.store.checkLogin() : h.store.getFarmCode('fixture-user');
            const old = h.calls.at(-1);
            const next = h.store.getQRCode(); const latest = h.calls.at(-1);
            assert.equal(old.signal.aborted, true);
            if (failure) old.reject(new Error('fixture old failure'));
            else old.resolve(response({ code: 0, data: { wxid: 'obsolete', code: 'obsolete' } }));
            assert.equal((await pending).success, false);
            assert.equal(h.store.status, 'qr_loading'); assert.equal(h.store.isLoading, true); assert.equal(h.store.wxid, '');
            latest.resolve(qr('session-b')); await next;
            assert.equal(h.store.uuid, 'session-b'); assert.equal(h.store.status, 'qr_ready'); assert.equal(h.store.isLoading, false);
        }
    }
});

test('check and code timeouts abort transport and surface bounded failure; reset clears loading', async () => {
    const h = storeHarness(); await ready(h);
    for (const [kind, limit] of [['check', 120_000], ['code', 120_000]]) {
        const pending = kind === 'check' ? h.store.checkLogin() : h.store.getFarmCode('fixture-user');
        const request = h.calls.at(-1); const timer = h.timers.at(-1);
        assert.equal(timer.ms, limit);
        request.signal.addEventListener('abort', () => request.reject(request.signal.reason));
        timer.fn(); await pending;
        assert.equal(h.store.status, 'error'); assert.match(h.store.errorMessage, /超时/); assert.equal(h.store.isLoading, false);
        if (kind === 'check') assert.equal(h.store.statusMessage, '');
    }
    h.store.resetState(); assert.equal(h.store.status, 'idle'); assert.equal(h.store.isLoading, false);
});

function dialogHarness() {
    const events = [];
    const accounts = vue.reactive({ currentAccountId: 'a', fetchAccounts() { events.push('refresh'); } });
    const { default: Launcher, useAccountDialogHost } = evaluate(
        fs.readFileSync(path.join(root, 'web/src/components/AccountDialog.ts'), 'utf8'), {
            vue,
            '@/stores/account': { useAccountStore: () => accounts },
            '@/stores/toast': { useToastStore: () => ({ info: () => events.push('busy') }) },
        });
    const route = vue.ref('home');
    const show = vue.ref(true);
    const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => ({}), nextSibling: () => null });
    let host;
    const app = renderer.createApp({
        setup() {
            host = useAccountDialogHost();
            return () => {
                const page = route.value;
                return page && vue.h(Launcher, {
                    key: page, show: show.value, initialTab: 'wx', editData: { id: page === 'home' ? 'a' : 'b' },
                    onClose: () => events.push('close-' + page), onSaved: id => events.push('saved-' + id),
                });
            };
        },
    });
    app.mount({});
    return { app, host, accounts, route, show, events };
}

test('confirmed exchange stays on its original account across routes and rejects a second dialog', async () => {
    const { app, host, events, route } = dialogHarness();
    try {
        host.setPending(true);
        route.value = 'settings';
        await vue.nextTick();
        assert.equal(host.dialog.value.editData.id, 'a');
        assert.equal(host.dialog.value.initialTab, 'wx');
        assert.deepEqual(events, ['close-home', 'close-settings', 'busy']);
        host.dialog.value.saved('a');
        host.close();
        assert.equal(host.dialog.value, null);
        assert.deepEqual(events, ['close-home', 'close-settings', 'busy', 'refresh']);
    } finally { app.unmount(); }
});

test('route changes discard unconfirmed scans, explicit close and account switch invalidate pending scans', async () => {
    const { app, host, events, route, accounts, show } = dialogHarness();
    try {
        route.value = 'settings';
        await vue.nextTick();
        assert.equal(host.dialog.value.editData.id, 'b');
        host.dialog.value.saved('b');
        assert.deepEqual(events, ['saved-b']);
        host.setPending(true);
        show.value = false;
        await vue.nextTick();
        assert.equal(host.dialog.value, null);
        show.value = true;
        await vue.nextTick();
        host.setPending(true);
        route.value = 'home';
        await vue.nextTick();
        assert.equal(host.dialog.value.editData.id, 'b');
        accounts.currentAccountId = 'b';
        assert.equal(host.dialog.value, null);
        assert.ok(!events.includes('refresh'));
    } finally { app.unmount(); }
});

function modalHarness(show = true, editData = { id: 'account-a', name: 'fixture' }, nativeStore) {
    const intervals = []; const saves = []; const notices = []; const emitted = []; const pendingCode = deferred();
    let saveResponder = async () => ({ data: { ok: true, startup: { state: 'submitted', queued: true } } });
    let qrCount = 0; let codeCalls = 0; let codeResponder = () => pendingCode.promise;
    const wx = vue.reactive({ isLoading: false, status: 'idle', uuid: show ? '' : 'other-session', qrCode: '', qrCreatedAt: 0, config: { autoAddAccount: true },
        resetState() { this.isLoading = false; this.uuid = ''; this.wxid = ''; this.qrCode = ''; this.status = 'idle'; },
        async getQRCode() { this.uuid = `session-${++qrCount}`; this.qrCode = 'fixture-image'; this.status = 'qr_ready'; this.qrCreatedAt = Date.now(); return true; },
        async checkLogin() { this.wxid = 'fixture-user'; return { success: true, wxid: 'fixture-user', nickname: 'fixture' }; },
        retryable: false,
        canRetryFarmCode() { return this.retryable && this.status === 'error'; },
        async getFarmCode() { codeCalls++; const result = await codeResponder(); this.retryable = result.definitive !== true; this.status = result.success ? 'success' : 'error'; return result; },
    });
    const filename = path.join(root, 'web/src/components/AccountModal.vue');
    const { descriptor } = compiler.parse(fs.readFileSync(filename, 'utf8').replace('</script>', '\ndefineExpose({ activeTab, wxChecking, loading, errorMessage, close, checkWxLogin, retryWxCode, loadWxQRCode, wxQrImageSrc, get finishing() { return wxFinishing.value } })\n</script>'), { filename });
    const source = compiler.compileScript(descriptor, { id: 'wx-modal-test' }).content;
    const stub = { __esModule: true, default: {} };
    const Modal = evaluate(source, {
        vue,
        '@vueuse/core': { useIntervalFn: callback => { const interval = { callback, active: false }; intervals.push(interval); return { pause: () => { interval.active = false; }, resume: () => { interval.active = true; } }; } },
        '@/api': { __esModule: true, default: { get: async () => ({ data: {} }), post: async (_url, body) => { saves.push(body); return saveResponder(); } } },
        '@/components/ui/BaseButton.vue': stub, '@/components/ui/BaseInput.vue': stub, '@/components/ui/BaseTextarea.vue': stub,
        '@/components/MengkaNtLoginGuide.vue': stub, '@/components/QqLoginPanel.vue': stub,
        '@/components/AccountHttpApiPanel.vue': stub,
        '@/stores/toast': { useToastStore: () => ({ info: message => notices.push(message) }) },
        '@/stores/wx-login': { useWxLoginStore: () => nativeStore || wx }, '@/utils/gateway-url': { parseManualLoginInput: () => ({}) },
    }, { localStorage: storage }).default;
    Modal.render = () => null;
    const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => null, nextSibling: () => null });
    const props = vue.reactive({ show, initialTab: 'wx', editData });
    let instance;
    const app = renderer.createApp({ render: () => vue.h(Modal, { ...props, onClose: () => emitted.push('close'), onSaved: id => emitted.push(id), ref: value => { instance = value; } }) });
    app.mount({});
    return { app, props, wx, saves, notices, emitted, pendingCode, intervals, setSaveResponder: fn => { saveResponder = fn; }, instance: () => instance, qrCount: () => qrCount, codeCalls: () => codeCalls, setCodeResponder: fn => { codeResponder = fn; } };
}

test('real modal preserves initial wx tab and reopening same tab creates exactly one QR and resumes polling', async () => {
    const h = modalHarness();
    try {
        await vue.nextTick(); assert.equal(h.instance().activeTab, 'wx'); assert.equal(h.qrCount(), 1); assert.equal(h.intervals[0].active, true);
        h.props.show = false; await vue.nextTick(); assert.equal(h.intervals[0].active, false);
        h.props.show = true; await vue.nextTick(); await vue.nextTick();
        assert.equal(h.qrCount(), 2); assert.equal(h.intervals[0].active, true);
    } finally { h.app.unmount(); }
});

test('real modal never saves a late Code into a reopened session or another account', async () => {
    const h = modalHarness();
    try {
        await vue.nextTick(); const poll = h.intervals[0].callback(); await vue.nextTick();
        h.props.show = false; await vue.nextTick();
        h.props.editData = { id: 'account-b', name: 'fixture-next' }; h.props.show = true; await vue.nextTick(); await vue.nextTick();
        h.pendingCode.resolve({ success: true, code: 'fixture-code' }); await poll;
        assert.equal(h.saves.length, 0); assert.equal(h.wx.uuid, 'session-2'); assert.equal(h.intervals[0].active, true); assert.equal(h.instance().wxChecking, false);
    } finally { h.app.unmount(); }
});

test('real modal saves confirmed Code with the matching QR session and selected target', async () => {
    const h = modalHarness();
    try {
        await vue.nextTick(); const poll = h.intervals[0].callback(); await vue.nextTick();
        h.pendingCode.resolve({ success: true, code: 'fixture-code' }); await poll;
        assert.equal(h.saves.length, 1); assert.equal(h.saves[0].id, 'account-a'); assert.equal(h.saves[0].wxSessionId, 'session-1');
        assert.deepEqual(h.emitted, ['account-a', 'close']);
        assert.match(h.notices[0], /已提交登录.*等待账号上线/);
        assert.equal(h.codeCalls(), 1);
    } finally { h.app.unmount(); }
});

test('refreshing the same account while exchanging the scanned QR does not close the modal or drop the save', async () => {
    const h = modalHarness(true, { id: 'account-a', name: 'fixture', platform: 'wx', running: false });
    try {
        await vue.nextTick();
        const poll = h.intervals[0].callback();
        await vue.nextTick();
        assert.equal(h.codeCalls(), 1);

        h.props.editData = { ...h.props.editData, running: true };
        await vue.nextTick();
        assert.deepEqual(h.emitted, []);
        assert.equal(h.wx.uuid, 'session-1');

        h.pendingCode.resolve({ success: true, code: 'fixture-code' });
        await poll;
        assert.equal(h.saves.length, 1);
        assert.equal(h.saves[0].id, 'account-a');
        assert.equal(h.saves[0].wxSessionId, 'session-1');
        assert.deepEqual(h.emitted, ['account-a', 'close']);
    } finally { h.app.unmount(); }
});

test('changing the target account while exchanging the scanned QR cancels the save', async () => {
    const h = modalHarness(true, { id: 'account-a', name: 'fixture', platform: 'wx' });
    try {
        await vue.nextTick();
        const poll = h.intervals[0].callback();
        await vue.nextTick();
        assert.equal(h.codeCalls(), 1);

        h.props.editData = { id: 'account-b', name: 'another', platform: 'wx' };
        await vue.nextTick();
        h.pendingCode.resolve({ success: true, code: 'fixture-code' });
        await poll;
        assert.deepEqual(h.emitted, ['close']);
        assert.equal(h.saves.length, 0);
    } finally { h.app.unmount(); }
});


test('hidden modal mount and unmount never reset another modal shared QR session', async () => {
    const h = modalHarness(false);
    await vue.nextTick(); assert.equal(h.wx.uuid, 'other-session'); assert.equal(h.qrCount(), 0);
    h.app.unmount(); assert.equal(h.wx.uuid, 'other-session');
});

test('late QR from a reset generation cannot replace current image or clear its loading state', async () => {
    const h = storeHarness();
    const old = h.store.getQRCode(); const oldRequest = h.calls.at(-1);
    const current = h.store.getQRCode(); const currentRequest = h.calls.at(-1);
    oldRequest.resolve(qr('obsolete')); assert.equal(await old, false);
    assert.equal(h.store.uuid, ''); assert.equal(h.store.isLoading, true);
    currentRequest.resolve(qr('current')); assert.equal(await current, true);
    assert.equal(h.store.uuid, 'current'); assert.equal(h.store.isLoading, false);
});


const resumeOffer = { Success: false, definitive: false, wxStage: 'login_buffer', resumeForMs: 60_000 };

async function pausedLogin(t) {
    const h = storeHarness();
    const modal = modalHarness(true, undefined, h.store);
    t.after(() => modal.app.unmount());
    h.calls.at(-1).resolve(response({ Success: true, Data: { Uuid: 'session-a', QrBase64: 'fixture', CanCancel: true } }));
    await new Promise(resolve => setImmediate(resolve));
    const polling = modal.intervals[0].callback();
    h.calls.at(-1).resolve(response(resumeOffer));
    await polling;
    assert.equal(h.store.canResumeLogin(), true);
    assert.equal(h.store.canRetryFarmCode(), false);
    assert.equal(h.store.qrCode, null);
    assert.equal(modal.intervals[0].active, false);
    return { ...h, modal, resume: () => modal.instance().checkWxLogin(true) };
}

test('继续微信登录只使用原扫码会话，重复点击仅兑换一次并保存到原账号', async t => {
    const h = await pausedLogin(t);
    await h.modal.intervals[0].callback();
    assert.equal(h.calls.length, 2);
    const work = h.resume();
    await h.resume();
    assert.equal(h.store.canResumeLogin(), false);
    assert.equal(h.calls.length, 3);
    assert.deepEqual(h.calls.at(-1).body, { action: 'checkqr', uuid: 'session-a' });
    h.calls.at(-1).resolve(response({ Success: true, Data: { acctSectResp: { userName: 'fixture-user' } } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.calls.at(-1).body, { action: 'jslogin', wxid: 'fixture-user', sessionId: 'session-a' });
    h.calls.at(-1).resolve(response({ Success: true, Data: { code: 'fixture-code' } }));
    await work;
    assert.equal(h.modal.saves.length, 1);
    assert.equal(h.modal.saves[0].id, 'account-a');
    assert.equal(h.modal.saves[0].wxSessionId, 'session-a');
    assert.equal(h.calls.length, 4);
});

test('继续微信登录前过期、切换用户或等待中切换账号，旧会话不能换码或保存', async t => {
    for (const mode of ['expiry', 'user', 'account']) {
        const h = await pausedLogin(t);
        const timer = h.timers.at(-1);
        if (mode === 'expiry') timer.fn();
        if (mode === 'user') h.user.token = panelSession('b');
        const work = h.resume();
        if (mode === 'account') {
            const pending = h.calls.at(-1);
            h.modal.props.editData = { id: 'account-b' };
            await vue.nextTick();
            assert.equal(pending.signal.aborted, true);
            pending.resolve(response({ Success: true, Data: { acctSectResp: { userName: 'late' } } }));
        }
        await work;
        assert.equal(h.store.canResumeLogin(), false);
        assert.equal(h.calls.filter(c => c.body.action === 'checkqr').length, mode === 'account' ? 2 : 1);
        assert.ok(!h.calls.some(c => c.body.action === 'jslogin'));
        assert.equal(h.modal.saves.length, 0);
    }
});

test('兼容二维码、拒绝和不确定的扫码状态不能触发继续登录', async () => {
    const h = storeHarness();
    await ready(h);
    const check = async body => {
        const pending = h.store.checkLogin();
        h.calls.at(-1).resolve(response(body));
        await pending;
        assert.equal(h.store.canResumeLogin(), false);
    };
    await check(resumeOffer);
    const getting = h.store.getQRCode();
    h.calls.at(-1).resolve(response({ Success: true, Data: { Uuid: 'session-b', QrBase64: 'fixture', CanCancel: true } }));
    await getting;
    await check({ ...resumeOffer, wxStage: 'oauth_callback' });
    await check({ ...resumeOffer, httpStatus: 403 });
    await check({ ...resumeOffer, resumeForMs: 0 });
    await check({ ...resumeOffer, definitive: true });
});

test('temporary Code failure permits one manual retry using the same confirmed session', async () => {
    const h = modalHarness();
    try {
        await vue.nextTick(); const poll = h.intervals[0].callback(); await vue.nextTick();
        h.pendingCode.resolve({ success: false }); await poll;
        assert.equal(h.codeCalls(), 1); assert.equal(h.intervals[0].active, false);
        h.setCodeResponder(async () => ({ success: true, code: 'fixture-retry-code' }));
        await h.instance().retryWxCode();
        assert.equal(h.codeCalls(), 2); assert.equal(h.saves.length, 1); assert.equal(h.saves[0].wxSessionId, 'session-1');
    } finally { h.app.unmount(); }
});

test('manual Code retry finishing after close/reopen cannot save into the next session', async () => {
    const h = modalHarness();
    try {
        await vue.nextTick(); const poll = h.intervals[0].callback(); await vue.nextTick();
        h.pendingCode.resolve({ success: false }); await poll;
        const retry = deferred(); h.setCodeResponder(() => retry.promise); const work = h.instance().retryWxCode();
        h.props.show = false; await vue.nextTick(); h.props.show = true; await vue.nextTick();
        retry.resolve({ success: true, code: 'obsolete-retry-code' }); await work;
        assert.equal(h.saves.length, 0); assert.equal(h.qrCount(), 2);
    } finally { h.app.unmount(); }
});

test('definitive authorization loss disallows manual retry without triggering any automatic request', async () => {
    const h = storeHarness(); await ready(h);
    const check = h.store.checkLogin(); h.calls.at(-1).resolve(response({ code: 0, data: { wxid: 'fixture-user' } })); await check;
    const temporary = h.store.getFarmCode(); h.calls.at(-1).resolve(response({ Success: false, definitive: false, Message: 'fixture timeout' })); await temporary;
    assert.equal(h.store.canRetryFarmCode(), true); h.store.qrCreatedAt = Date.now() - 300_001; assert.equal(h.store.canRetryFarmCode(), false); h.store.qrCreatedAt = Date.now();
    const failed = h.store.getFarmCode(); h.calls.at(-1).resolve(response({ Success: false, definitive: true, Message: 'fixture authorization expired' })); await failed;
    assert.equal(h.store.canRetryFarmCode(), false); assert.match(h.store.errorMessage, /刷新二维码/); assert.equal(h.calls.length, 4);
    const modal = modalHarness();
    try {
        await vue.nextTick(); const poll = modal.intervals[0].callback(); await vue.nextTick();
        modal.pendingCode.resolve({ success: false, definitive: true }); await poll;
        await modal.instance().retryWxCode(); assert.equal(modal.codeCalls(), 1); assert.equal(modal.saves.length, 0); assert.equal(modal.intervals[0].active, false);
    } finally { modal.app.unmount(); }
});


test('confirmed session remains manually retryable after a 120-second Code timeout until its 300-second expiry', async () => {
    const h = storeHarness(); await ready(h);
    const check = h.store.checkLogin(); h.calls.at(-1).resolve(response({ code: 0, data: { wxid: 'fixture-user' } })); await check;
    const code = h.store.getFarmCode(); const request = h.calls.at(-1); const timer = h.timers.at(-1);
    assert.equal(timer.ms, 120_000);
    request.signal.addEventListener('abort', () => request.reject(request.signal.reason));
    h.store.qrCreatedAt = Date.now() - 120_001;
    timer.fn(); await code;
    assert.equal(h.store.canRetryFarmCode(), true, 'QR refresh age must not expire a confirmed session');
    assert.equal(h.store.uuid, 'session-a');
    h.store.qrCreatedAt = Date.now() - 300_001;
    assert.equal(h.store.canRetryFarmCode(), false);
});

// ── 首页“重新扫码授权”/ 直接重登入口行为（真实 Dashboard script + 真实 pinia store）──
function dashboardHarness() {
    const reloginCalls = []; const toasts = [];
    let responder = () => ({ ok: true });
    const piniaInstance = pinia.createPinia();
    const h = { fetchAccountCalls: [], clearCalls: [], fetchAccountsError: null };
    const useAccountStore = pinia.defineStore('account', {
        state: () => ({
            currentAccountId: 'account-a',
            currentAccount: { id: 'account-a', name: 'A', platform: 'wx' },
            accounts: [
                { id: 'account-a', name: 'A', platform: 'wx' },
                { id: 'account-c', name: 'C', platform: 'wx' },
            ],
        }),
        actions: {
            async reloginAccount(id) { reloginCalls.push(id); return await responder(id); },
            async fetchAccounts() { h.fetchAccountCalls.push(true); if (h.fetchAccountsError) throw h.fetchAccountsError; },
        },
    });
    const useStatusStore = pinia.defineStore('status', {
        state: () => ({ status: null, logs: [], accountLogs: [], realtimeConnected: true, realtimeLogsEnabled: true, currentStatusReady: true }),
        actions: {
            setRealtimeLogsEnabled(value) { this.realtimeLogsEnabled = value; }, connectRealtime() {},
            fetchStatus: async () => {}, fetchLogs: async () => {}, fetchAccountLogs: async () => {},
            clearAccountScopedData() { h.clearCalls.push(true); },
        },
    });
    const useBagStore = pinia.defineStore('bag', { state: () => ({ dashboardItems: [] }), actions: { fetchBag: async () => {}, clearBag() {} } });
    const useToastStore = pinia.defineStore('toast', {
        state: () => ({}),
        actions: { success: msg => toasts.push(['success', msg]), error: msg => toasts.push(['error', msg]) },
    });
    const filename = path.join(root, 'web/src/views/Dashboard.vue');
    const source = fs.readFileSync(filename, 'utf8')
        .replace('</script>', '\ndefineExpose({ reloginFromHome, rescanFromHome, onAccountSaved, showReloginModal, dailyEvents, dailyEventCategory, visibleDailyEvents, events, displayName, watchlistRipe, filter })\n</script>');
    const { descriptor } = compiler.parse(source, { filename });
    const code = compiler.compileScript(descriptor, { id: 'wx-dashboard-test' }).content;
    const stub = { __esModule: true, default: {} };
    const Dashboard = evaluate(code, {
        vue, pinia,
        '@vueuse/core': { useIntervalFn: () => ({ pause() {}, resume() {} }) },
        '@/api': { __esModule: true, default: {
            get: async () => ({ data: { ok: true, data: {} } }),
            post: async () => ({ data: { ok: true } }),
            delete: async () => ({ data: { ok: true } }),
        } },
        '@/components/ui/BaseButton.vue': stub, '@/components/ui/BaseInput.vue': stub,
        '@/components/ui/BaseSelect.vue': stub, '@/components/AccountDialog': stub,
        '@/components/overview/FarmHeader.vue': stub, '@/components/overview/RequestProfile.vue': stub,
        '@/components/overview/ResourceBalances.vue': stub, '@/components/CheckCountdowns.vue': stub, '@/components/DailyEarnings.vue': stub,
        '@/utils/duration': evaluate(fs.readFileSync(path.join(root, 'web/src/utils/duration.ts'), 'utf8'), {}),
        '@/stores/account': { useAccountStore },
        '@/stores/bag': { useBagStore },
        '@/stores/status': { useStatusStore },
        '@/stores/toast': { useToastStore },
        '@/utils/number-format': { formatCouponAmount: v => v, formatGoldAmount: v => v, formatGoldBeanAmount: v => v },
        '@/utils/automation-observability': evaluate(fs.readFileSync(path.join(root, 'web/src/utils/automation-observability.ts'), 'utf8'), {}),
        '@/utils/accountRecovery': evaluate(fs.readFileSync(path.join(root, 'web/src/utils/accountRecovery.ts'), 'utf8'), {}),
    }, { localStorage: storage, window: { setInterval: () => 0, clearInterval: () => {} } }).default;
    Dashboard.render = () => null;
    const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => null, nextSibling: () => null });
    let instance;
    const app = renderer.createApp({ render: () => vue.h(Dashboard, { ref: value => { if (value) instance = value; } }) });
    app.use(piniaInstance);
    app.mount({});
    const accountStore = useAccountStore(piniaInstance);
    const switchAccount = target => {
        accountStore.currentAccount = target;
        accountStore.currentAccountId = target.id;
    };
    return { app, instance: () => instance, accountStore, statusStore: useStatusStore(piniaInstance), switchAccount, reloginCalls, toasts, fetchAccountCalls: h.fetchAccountCalls, clearCalls: h.clearCalls, setResponder: fn => { responder = fn; }, setFetchAccountsError: err => { h.fetchAccountsError = err; } };
}

test('真实Dashboard按动作类别筛今日事件，运行查询单独筛选，切账号即时清旧事件', async () => {
    const h = dashboardHarness();
    try {
        await vue.nextTick(); await vue.nextTick();
        const dash = h.instance();
        dash.dailyEvents = [
            { at: 1, level: 'info', type: 'harvest', message: '已有收菜' },
            { at: 2, level: 'info', type: 'auto_task', category: 'task', message: '已领任务' },
            { at: 3, level: 'info', type: 'auto_fertilizer', category: 'fertilizer', message: '已填充' },
        ];
        dash.dailyEventCategory = 'task';
        await vue.nextTick();
        assert.deepEqual(dash.visibleDailyEvents.map(row => row.type), ['auto_task']);
        dash.dailyEventCategory = 'farm';
        await vue.nextTick();
        assert.deepEqual(dash.visibleDailyEvents.map(row => row.type), ['harvest']);
        assert.ok(dash.events.some(group => group.value.includes('automation_query')));
        h.switchAccount({ id: 'account-c', name: 'C', platform: 'wx' });
        await vue.nextTick();
        assert.deepEqual(dash.dailyEvents, []);
        assert.equal(dash.dailyEventCategory, '');
    } finally { h.app.unmount(); }
});

test('重新登录保留在线连接：真实 Dashboard 区分接管成功、待恢复与明确需要扫码', async () => {
    const h = dashboardHarness();
    try {
        await vue.nextTick(); await vue.nextTick();
        const dash = h.instance();
        h.setResponder(async () => ({ ok: true, mode: 'existing_connection', connected: true }));
        await dash.reloginFromHome();
        assert.equal(dash.showReloginModal, false);
        assert.match(h.toasts.at(-1)[1], /已恢复现有连接/);
        h.setFetchAccountsError(new Error('synthetic account-list refresh failure'));
        await dash.reloginFromHome(); await Promise.resolve(); await Promise.resolve();
        assert.equal(dash.showReloginModal, false); assert.equal(h.toasts.at(-1)[0], 'success');
        h.setFetchAccountsError(null);
        for (const responder of [async () => ({ ok: false, needScan: false, recoveryPending: true, error: '原连接在线，等待接管' }),
            async () => { throw Object.assign(new Error('synthetic pending'), { response: { data: { needScan: false, error: '原连接在线，等待接管' } } }); },
            async () => { throw new Error('synthetic network error'); }]) {
            h.setResponder(responder); await dash.reloginFromHome();
            assert.equal(dash.showReloginModal, false); assert.equal(h.toasts.at(-1)[0], 'error');
        }
        h.setResponder(async () => ({ ok: false, needScan: true }));
        await dash.reloginFromHome(); assert.equal(dash.showReloginModal, true);
        dash.showReloginModal = false;
        h.setResponder(async () => { throw Object.assign(new Error('synthetic rescan required'), { response: { data: { needScan: true } } }); });
        await dash.reloginFromHome(); assert.equal(dash.showReloginModal, true);
    } finally { h.app.unmount(); }
});

test('显式重新扫码入口：零直接重登请求，直接为当前账号打开扫码弹窗（在线 wx 可达）', async () => {
    const h = dashboardHarness();
    await vue.nextTick(); await vue.nextTick();
    const dash = h.instance();
    assert.ok(dash, 'Dashboard 实例与暴露入口必须存在');
    assert.equal(dash.showReloginModal, false);
    assert.equal(h.accountStore.currentAccount.platform, 'wx');
    dash.rescanFromHome();
    assert.equal(dash.showReloginModal, true, '扫码弹窗应立即打开');
    assert.deepEqual(h.reloginCalls, [], '显式扫码入口不得先发任何直接重登请求');
    h.app.unmount();
});

test('直接重登迟到结果：切换账号后不得给别的账号弹扫码，也不得误报旧成功', async () => {
    const h = dashboardHarness();
    await vue.nextTick(); await vue.nextTick();
    const dash = h.instance();

    const staleFailure = deferred();
    h.setResponder(() => staleFailure.promise);
    const first = dash.reloginFromHome();
    assert.deepEqual(h.reloginCalls, ['account-a']);
    // await 期间切换到账号 C：迟到的失败不能给 C 弹二维码
    h.switchAccount({ id: 'account-c', name: 'C', platform: 'wx' });
    staleFailure.resolve({ ok: false });
    await first;
    assert.equal(dash.showReloginModal, false);

    // 切回 A，迟到成功在已切换后不得误提示
    h.switchAccount({ id: 'account-a', name: 'A', platform: 'wx' });
    const staleSuccess = deferred();
    h.setResponder(() => staleSuccess.promise);
    const second = dash.reloginFromHome();
    h.switchAccount({ id: 'account-c', name: 'C', platform: 'wx' });
    staleSuccess.resolve({ ok: true });
    await second;
    assert.deepEqual(h.toasts, [], '迟到成功不得在切换后的账号上误提示');
    assert.equal(dash.showReloginModal, false);
    await vue.nextTick(); await vue.nextTick(); await vue.nextTick();
    h.app.unmount();
});

test('autoAdd 关闭时对既有账号的重扫码仍写回原账号：完整会话 + 新 Code，不退回手动路径', async () => {
    const h = modalHarness();
    h.wx.config.autoAddAccount = false;
    try {
        await vue.nextTick(); const poll = h.intervals[0].callback(); await vue.nextTick();
        h.pendingCode.resolve({ success: true, code: 'fixture-rescan-code' }); await poll;
        assert.equal(h.saves.length, 1, '必须保存到既有账号');
        assert.equal(h.saves[0].id, 'account-a');
        assert.equal(h.saves[0].wxSessionId, 'session-1');
        assert.equal(h.saves[0].code, 'fixture-rescan-code');
        assert.equal(h.saves[0].platform, 'wx');
        assert.equal(h.instance().activeTab, 'wx', '不得退回只保存 Code 的手动页签');
    } finally { h.app.unmount(); }
});

test('autoAdd 关闭且无目标账号时保留旧手动路径', async () => {
    const h = modalHarness(true, null);
    h.wx.config.autoAddAccount = false;
    try {
        await vue.nextTick(); const poll = h.intervals[0].callback(); await vue.nextTick();
        h.pendingCode.resolve({ success: true, code: 'fixture-manual-code' }); await poll;
        assert.equal(h.saves.length, 0);
        assert.equal(h.instance().activeTab, 'manual');
    } finally { h.app.unmount(); }
});

// ── status store 状态缓存代次（真实 store + mock api deferred）──
function statusHarness(currentAccountId = 'account-a') {
    const piniaInstance = pinia.createPinia();
    const useAccountStore = pinia.defineStore('account', {
        state: () => ({ currentAccountId, currentAccount: { id: currentAccountId, platform: 'wx' } }),
    });
    const pendingRequests = [];
    const socketHandlers = new Map();
    const useStatusStore = evaluate(fs.readFileSync(path.join(root, 'web/src/stores/status.ts'), 'utf8'), {
        vue, pinia,
        '@vueuse/core': { useStorage: () => vue.ref('fixture-token') },
        'socket.io-client': { io: () => ({ on(name, handler) { socketHandlers.set(name, handler); }, off() {}, connect() {}, disconnect() {}, close() {} }) },
        '@/api': { __esModule: true, default: { get: () => { const p = deferred(); pendingRequests.push(p); return p.promise; } } },
        '@/stores/account': { useAccountStore },
    }).useStatusStore;
    pinia.setActivePinia(piniaInstance);
    return { store: useStatusStore(piniaInstance), pendingRequests, socketHandlers, accountStore: useAccountStore(piniaInstance) };
}

test('扫码清缓存后：旧 HTTP 成功/错误不回填，旧 finally 不结束新 loading', async () => {
    const h = statusHarness();
    const first = h.store.fetchStatus('account-a');
    h.store.clearAccountScopedData();
    assert.equal(h.store.loading, false, '新作用域必须清 loading');

    const second = h.store.fetchStatus('account-a');
    assert.equal(h.store.loading, true, '新请求自己的 loading');
    // 旧请求迟到成功：不回填
    h.pendingRequests[0].resolve({ data: { ok: true, data: { marker: 'stale' } } });
    await first;
    assert.equal(h.store.status, null, '清缓存后的旧成功不得回填状态');
    assert.equal(h.store.loading, true, '旧 finally 不得结束新请求的 loading');
    // 新请求成功：正常应用
    h.pendingRequests[1].resolve({ data: { ok: true, data: { marker: 'fresh' } } });
    await second;
    assert.equal(h.store.status.marker, 'fresh');
    assert.equal(h.store.loading, false);
});

test('清缓存后的旧请求失败不得写入错误', async () => {
    const h = statusHarness();
    const first = h.store.fetchStatus('account-a');
    h.store.clearAccountScopedData();
    h.pendingRequests[0].reject(new Error('stale transport failure'));
    await first.catch(() => {});
    assert.equal(h.store.error, '', '迟到错误不得回填');
    assert.equal(h.store.loading, false);
});

test('同账号请求反序：先发后至的旧回包不得覆盖新回包', async () => {
    const h = statusHarness();
    const first = h.store.fetchStatus('account-a');
    const second = h.store.fetchStatus('account-a');
    h.pendingRequests[1].resolve({ data: { ok: true, data: { gen: 2 } } });
    await second;
    h.pendingRequests[0].resolve({ data: { ok: true, data: { gen: 1 } } });
    await first;
    assert.equal(h.store.status.gen, 2, '反序旧回包必须丢弃');
});

test('HTTP 发出后已有更新 realtime 状态：迟到 HTTP 不得覆盖实时状态', async () => {
    const h = statusHarness();
    const pending = h.store.fetchStatus('account-a');
    h.store.__handleRealtimeStatusForTests({ accountId: 'account-a', status: { source: 'realtime' } });
    assert.equal(h.store.status.source, 'realtime');
    h.pendingRequests[0].resolve({ data: { ok: true, data: { source: 'http' } } });
    await pending;
    assert.equal(h.store.status.source, 'realtime', '迟到的 HTTP 回包不得覆盖更新过的实时状态');
});

// ── Dashboard：同账号新扫码覆盖旧 direct 反馈；saved 事件清理当前账号缓存 ──

test('主审反例：主动扫码后，旧的同账号直接重登失败不得再弹二维码、成功不得误提示', async () => {
    const h = dashboardHarness();
    try {
        await vue.nextTick(); await vue.nextTick();
        const dash = h.instance();

        // 扫码取代失败反馈
        const staleFailure = deferred();
        h.setResponder(() => staleFailure.promise);
        const first = dash.reloginFromHome();
        assert.equal(h.reloginCalls.length, 1);
        dash.rescanFromHome();
        assert.equal(dash.showReloginModal, true);
        dash.showReloginModal = false; // 模拟扫码保存成功后 modal 关闭
        staleFailure.resolve({ ok: false });
        await first;
        assert.equal(dash.showReloginModal, false, '被扫码取代的旧失败不得重新弹 QR');

        // 扫码取代成功反馈：不误 toast
        const staleSuccess = deferred();
        h.setResponder(() => staleSuccess.promise);
        const second = dash.reloginFromHome();
        assert.equal(h.reloginCalls.length, 2, 'rescan 后 busy 已复位，可再次直接重登');
        dash.rescanFromHome();
        staleSuccess.resolve({ ok: true });
        await second;
        assert.deepEqual(h.toasts, [], '被扫码取代的旧成功不得误提示');
        assert.equal(dash.showReloginModal, true, '扫码 modal 仍打开等待新授权');
    } finally { await vue.nextTick(); await vue.nextTick(); h.app.unmount(); }
});

test('扫码保存成功：仅清当前账号状态缓存并刷新账号列表；别的账号与无 id 保留旧兼容', async () => {
    const h = dashboardHarness();
    try {
        await vue.nextTick(); await vue.nextTick();
        const dash = h.instance();
        dash.rescanFromHome();
        assert.equal(dash.showReloginModal, true);

        // 保存的是当前账号：清缓存 + 刷新列表
        await dash.onAccountSaved('account-a');
        assert.equal(dash.showReloginModal, false);
        assert.equal(h.clearCalls.length, 1);
        assert.equal(h.fetchAccountCalls.length, 1);

        // 保存的是别的账号：不清当前账号缓存
        dash.rescanFromHome();
        await dash.onAccountSaved('account-other');
        assert.equal(h.clearCalls.length, 1, '不得清其它账号的缓存');
        assert.equal(h.fetchAccountCalls.length, 2);

        // 无 id（旧调用方）：只关弹窗 + 刷新列表，不清缓存
        dash.rescanFromHome();
        await dash.onAccountSaved(undefined);
        assert.equal(h.clearCalls.length, 1);
        assert.equal(h.fetchAccountCalls.length, 3);
    } finally { await vue.nextTick(); await vue.nextTick(); h.app.unmount(); }
});

test('HTTP pending 期间收到实时状态：迟到 HTTP 保留实时数据且 loading 正常复位', async () => {
    const h = statusHarness();
    const pending = h.store.fetchStatus('account-a');
    assert.equal(h.store.loading, true);
    h.store.__handleRealtimeStatusForTests({ accountId: 'account-a', status: { source: 'realtime' } });
    h.pendingRequests[0].resolve({ data: { ok: true, data: { source: 'http-old' } } });
    await pending;
    assert.equal(h.store.status.source, 'realtime', '实时状态保留');
    assert.equal(h.store.loading, false, 'realtime 修订不得让 finally 跳过而 loading 永久 true');
});

test('旧请求被 realtime 取代后：其 finally 不得结束更晚 HTTP 的 loading', async () => {
    const h = statusHarness();
    const first = h.store.fetchStatus('account-a');
    h.store.__handleRealtimeStatusForTests({ accountId: 'account-a', status: { source: 'realtime' } });
    const second = h.store.fetchStatus('account-a');
    assert.equal(h.store.loading, true, '新请求自己的 loading');
    h.pendingRequests[0].resolve({ data: { ok: true, data: { source: 'http-old' } } });
    await first;
    assert.equal(h.store.status.source, 'realtime');
    assert.equal(h.store.loading, true, '旧 finally 不得结束新请求的 loading');
    // 新请求发出时 realtime 修订已计入起点，回包比 realtime 新：正常应用
    h.pendingRequests[1].resolve({ data: { ok: true, data: { source: 'http-new' } } });
    await second;
    assert.equal(h.store.status.source, 'http-new');
    assert.equal(h.store.loading, false);
});

test('账号列表刷新失败：当前账号缓存已清、无未处理异常、不重开 QR 不误报失败', async () => {
    const h = dashboardHarness();
    try {
        await vue.nextTick(); await vue.nextTick();
        const dash = h.instance();
        dash.rescanFromHome();
        assert.equal(dash.showReloginModal, true);
        h.setFetchAccountsError(new Error('fixture: account list refresh failed'));
        await dash.onAccountSaved('account-a');
        assert.equal(dash.showReloginModal, false, '授权已保存成功，不得因列表刷新失败重开 QR');
        assert.equal(h.clearCalls.length, 1, '当前账号状态缓存必须在列表刷新前已清');
        assert.equal(h.fetchAccountCalls.length, 1);
        assert.deepEqual(h.toasts, [], '已保存的授权不得被误报为保存失败');
    } finally { await vue.nextTick(); await vue.nextTick(); h.app.unmount(); }
});


test('saved authorization without startup stays visible and cannot be mistaken for an online account', async () => {
    const h = modalHarness();
    try {
        h.setSaveResponder(async () => ({ data: { ok: true, startup: { state: 'not_started', queued: false } } }));
        await vue.nextTick(); const poll = h.intervals[0].callback(); await vue.nextTick();
        h.pendingCode.resolve({ success: true, code: 'fixture-code' }); await poll;
        assert.match(h.instance().errorMessage, /授权已保存.*登录尚未提交/);
        assert.deepEqual(h.emitted, []);
        assert.deepEqual(h.notices, []);
    } finally { h.app.unmount(); }
});

test('late startup feedback after switching account is discarded', async () => {
    const h = modalHarness();
    const saving = deferred();
    h.setSaveResponder(() => saving.promise);
    try {
        await vue.nextTick(); const poll = h.intervals[0].callback(); await vue.nextTick();
        h.pendingCode.resolve({ success: true, code: 'fixture-code' });
        await vue.nextTick(); await vue.nextTick();
        assert.equal(h.saves.length, 1);
        h.props.editData = { id: 'account-b', name: 'other' };
        await vue.nextTick();
        saving.resolve({ data: { ok: true, startup: { state: 'submitted', queued: true } } });
        await poll;
        assert.deepEqual(h.emitted, ['close']);
        assert.deepEqual(h.notices, []);
    } finally { h.app.unmount(); }
});

for (const [state, recovery, notice, savedId] of [
    ['submitted', {}, /已保存.*已提交登录.*等待账号上线/, 'created-account'],
    ['not_started', { retryAvailable: true, recoveryQueued: true }, /已保存.*尚未提交.*已安排重试/, 'created-account'],
    ['not_started', { retryAvailable: true, recoveryQueued: false }, /已保存.*尚未提交.*重试登录农场/, 'created-account'],
    ['not_started', {}, /已保存.*尚未提交.*查看账号状态/, 'created-account'],
    ['not_started', { statusCheckRequired: true }, /已保存.*暂未确认.*查看账号状态/, 'created-account'],
    [undefined, {}, /已保存.*查看登录状态/, undefined],
]) {
    test(`new scan shows saved state and safely refreshes the account (${state}, ${JSON.stringify(recovery)})`, async () => {
        const h = modalHarness(true, null);
        try {
            h.setSaveResponder(async () => ({ data: {
                ok: true,
                startup: state
                    ? { state, queued: state === 'submitted', accountId: 'created-account', ...recovery }
                    : { queued: true },
                data: { accounts: [{ id: 'created-account' }, { id: 'other-account' }] },
            } }));
            await vue.nextTick();
            const poll = h.intervals[0].callback();
            await vue.nextTick();
            h.pendingCode.resolve({ success: true, code: 'fixture-code' });
            await poll;
            assert.equal(h.saves.length, 1);
            assert.equal(h.saves[0].id, undefined);
            assert.equal(h.notices.length, 1);
            assert.match(h.notices[0], notice);
            if (state !== 'submitted') assert.doesNotMatch(h.notices[0], /已提交登录|上线/);
            assert.deepEqual(h.emitted, [savedId, 'close']);
            assert.equal(h.wx.uuid, '');
        } finally { h.app.unmount(); }
    });
}

test('superseded new scan displays the current-state message without emitting a different account', async () => {
    const h = modalHarness(true, null);
    try {
        h.setSaveResponder(async () => ({ data: {
            ok: true,
            startup: { state: 'superseded', queued: false },
            data: { accounts: [{ id: 'other-account' }] },
        } }));
        await vue.nextTick();
        const poll = h.intervals[0].callback();
        await vue.nextTick();
        h.pendingCode.resolve({ success: true, code: 'fixture-code' });
        await poll;
        assert.match(h.instance().errorMessage, /扫码已被.*取代/);
        assert.deepEqual(h.emitted, []);
        assert.deepEqual(h.notices, []);
        assert.equal(h.wx.uuid, '');
    } finally { h.app.unmount(); }
});

for (const change of ['target', 'reopen', 'unmount']) {
    test(`late new scan save response is discarded after ${change}`, async () => {
        const h = modalHarness(true, null);
        const saving = deferred();
        const saveEntered = deferred();
        h.setSaveResponder(() => {
            saveEntered.resolve();
            return saving.promise;
        });
        let mounted = true;
        try {
            await vue.nextTick();
            const poll = h.intervals[0].callback();
            await vue.nextTick();
            h.pendingCode.resolve({ success: true, code: 'fixture-code' });
            await saveEntered.promise;
            assert.equal(h.saves.length, 1);
            if (change === 'target') {
                h.props.editData = { id: 'other-account', name: 'other' };
                await vue.nextTick();
            } else if (change === 'reopen') {
                h.props.show = false;
                await vue.nextTick();
                h.props.show = true;
                await vue.nextTick();
            } else {
                h.app.unmount();
                mounted = false;
            }
            saving.resolve({ data: { ok: true, startup: {
                state: 'submitted', queued: true, accountId: 'created-account',
            } } });
            await poll;
            assert.deepEqual(h.emitted, change === 'target' ? ['close'] : []);
            assert.deepEqual(h.notices, []);
            if (change === 'reopen') {
                assert.equal(h.wx.uuid, 'session-2');
                assert.equal(h.intervals[0].active, true);
                assert.equal(h.instance().loading, false);
            }
        } finally { if (mounted) h.app.unmount(); }
    });
}

test('扫码能力按需读取，切换面板会话立即撤销二维码与旧配置读取', async () => {
    const oldConfig = deferred();
    const h = storeHarness(init => init.headers['x-admin-token'] === panelSession('a') ? oldConfig.promise
        : Promise.resolve(response({ ok: true, config: { autoAddAccount: false, apiBase: 'ignore-me' } })));
    assert.equal(h.configs.length, 0);
    const old = h.store.getQRCode();
    assert.equal(h.configs.length, 1);
    const first = h.calls.at(-1);
    assert.equal(first.token, panelSession('a'));
    h.user.token = panelSession('b');
    assert.equal(first.signal.aborted, true);
    assert.equal(h.configs[0].signal.aborted, true);
    assert.equal(h.store.status, 'idle');
    await ready(h, 'fresh');
    assert.equal(h.calls.at(-1).token, panelSession('b'));
    assert.equal(h.configs.length, 2);
    assert.equal(h.store.config.autoAddAccount, false);
    assert.equal(Object.hasOwn(h.store.config, 'apiBase'), false);
    oldConfig.resolve(response({ ok: true, config: { autoAddAccount: true } }));
    first.resolve(qr('expired'));
    assert.equal(await old, false);
    assert.equal(h.store.uuid, 'fresh');
    assert.equal(h.store.config.autoAddAccount, false);
    const check = h.store.checkLogin();
    h.user.token = '';
    assert.equal(h.calls.at(-1).signal.aborted, true);
    h.calls.at(-1).resolve(response({ code: 0, data: { wxid: 'old' } }));
    assert.equal((await check).success, false);
    assert.equal(h.store.wxid, '');
    assert.equal(h.store.uuid, '');
    assert.equal(h.store.qrCode, null);
});

test('配置读取失败时不自动新增账号，空的二维码不能进入扫码轮询', async () => {
    const h = storeHarness(async () => { throw new Error('fixture offline'); });
    await ready(h);
    assert.equal(h.store.config.autoAddAccount, false);
    for (const result of [{ Success: true, Data: {} }, { code: 0, data: { uuid: 'partial' } }]) {
        const loading = h.store.getQRCode();
        h.calls.at(-1).resolve(response(result));
        assert.equal(await loading, false);
        assert.equal(h.store.status, 'error');
        assert.equal(h.store.uuid, '');
        assert.equal(h.store.qrCreatedAt, 0);
    }
});

function panelUserHarness() {
    const calls = [];
    const send = url => {
        const request = deferred();
        calls.push({ url, ...request });
        return request.promise;
    };
    const useStore = evaluate(fs.readFileSync(path.join(root, 'web/src/stores/user.ts'), 'utf8'), {
        pinia, vue, '@vueuse/core': { useStorage: (_, initial) => vue.ref(initial) },
        '@/api': { __esModule: true, default: { get: send, post: send } },
    }).useUserStore;
    return { calls, user: useStore(pinia.createPinia()) };
}
function panelLogin(name) {
    return { data: { ok: true, data: { user: { username: name }, role: 'user', token: panelSession(name), card: null } } };
}

test('管理员会话旧资料和迟到的退出响应不能覆盖后续登录，登录不打开微信授权', async () => {
    const { user, calls } = panelUserHarness();
    user.token = panelSession('first');
    const info = user.fetchUserInfo();
    const leaving = user.logout();
    const next = user.login('next', 'fixture');
    calls[2].resolve(panelLogin('next'));
    assert.equal((await next).ok, true);
    calls[1].resolve({ data: { ok: true } });
    calls[0].resolve({ data: { ok: true, data: { username: 'first', role: 'super_admin' } } });
    await leaving;
    assert.equal((await info).ok, false);
    assert.equal(user.token, panelSession('next'));
    assert.equal(user.username, 'next');
    assert.equal(user.isAdmin, false);
    assert.deepEqual(calls.map(call => call.url), ['/api/user/me', '/api/logout', '/api/login']);
});

test('同一面板并发登录只接受最后一次操作，登出使在途登录失效', async () => {
    const { user, calls } = panelUserHarness();
    const old = user.login('older', 'fixture');
    const fresh = user.login('newer', 'fixture');
    calls[1].resolve(panelLogin('newer'));
    assert.equal((await fresh).ok, true);
    calls[0].resolve(panelLogin('older'));
    assert.equal((await old).ok, false);
    assert.equal(user.username, 'newer');
    const stale = user.login('stale', 'fixture');
    const leaving = user.logout();
    calls[3].resolve({ data: { ok: true } });
    await leaving;
    calls[2].resolve(panelLogin('stale'));
    assert.equal((await stale).ok, false);
    assert.equal(user.token, '');
    assert.equal(user.userInfo, null);
});

test('相同二维码的并发轮询或换码只有一个请求，迟到轮询不覆盖确认结果', async () => {
    const h = storeHarness();
    const invalid = h.store.getFarmCode('not-confirmed');
    assert.equal(h.calls.length, 0);
    assert.equal((await invalid).success, false);
    await ready(h);
    const poll = h.store.checkLogin();
    const duplicated = h.store.checkLogin();
    assert.equal(h.calls.length, 2);
    assert.equal((await duplicated).success, false);
    h.calls.at(-1).resolve(response({ Success: true, Data: { acctSectResp: { userName: 'fixture-user' } } }));
    assert.equal((await poll).success, true);
    const exchange = h.store.getFarmCode();
    const duplicateExchange = h.store.getFarmCode();
    const outOfOrder = h.store.checkLogin();
    assert.equal(h.calls.length, 3);
    assert.equal((await duplicateExchange).success, false);
    assert.equal((await outOfOrder).success, false);
    h.calls.at(-1).resolve(response({ code: 0, Data: { Code: 'fixture-code' } }));
    assert.equal((await exchange).code, 'fixture-code');
    assert.equal(h.store.status, 'success');
});

test('旧服务保留大写 Data 的二维码，原生明确拒绝不能回退采用旧字段', async () => {
    for (const valid of [true, false]) {
        const h = storeHarness();
        const pending = h.store.getQRCode();
        h.calls.at(-1).resolve(response({ ...(!valid && { Success: false }), code: 0, Data: { Uuid: 'fixture-id', QrBase64: 'fixture-image' } }));
        assert.equal(await pending, valid);
        assert.equal(h.store.uuid, valid ? 'fixture-id' : '');
    }
});

test('运行日志只保留最新筛选结果，旧授权的日志不得在清空后回填', async () => {
    const { store, pendingRequests } = statusHarness();
    const first = store.fetchLogs('account-a', { module: 'farm' });
    const second = store.fetchLogs('account-a', { module: 'ranch' });
    pendingRequests[1].resolve({ data: { ok: true, data: [{ msg: 'ranch' }] } });
    await second;
    pendingRequests[0].resolve({ data: { ok: true, data: [{ msg: 'farm' }] } });
    await first;
    assert.equal(store.logs[0]?.msg, 'ranch');

    const previous = store.fetchLogs('account-a');
    const account = store.fetchAccountLogs('account-a');
    store.clearAccountScopedData();
    pendingRequests[2].resolve({ data: { ok: true, data: [{ msg: 'old' }] } });
    pendingRequests[3].resolve({ data: [{ accountId: 'account-a', msg: 'old' }] });
    await Promise.all([previous, account]);
    assert.equal(store.logs.length, 0);
    assert.equal(store.accountLogs.length, 0);
});

test('重点好友倒计时不改写实时快照，离开概览后恢复日志订阅', async () => {
    const h = dashboardHarness();
    const dash = h.instance();
    await vue.nextTick();
    const ripeAt = Date.now() + 65000;
    const row = { gid: 123, name: '青山', ripeAt, remainSec: 12 };
    h.statusStore.status = { connection: { connected: true }, status: { name: '同名' }, nextChecks: {}, watchlistRipe: [row] };
    h.accountStore.currentAccount.name = '同名';
    await vue.nextTick();
    assert.equal(dash.displayName, '同名');
    assert.equal(row.remainSec, 12);
    assert.equal(dash.watchlistRipe.length, 1);
    h.statusStore.status = { connection: { connected: false } };
    await vue.nextTick();
    assert.equal(dash.watchlistRipe.length, 0);
    dash.filter.module = 'farm';
    await vue.nextTick();
    assert.equal(h.statusStore.realtimeLogsEnabled, false);
    h.app.unmount();
    assert.equal(h.statusStore.realtimeLogsEnabled, true);
});


test('切换账号后忽略旧房间与全局快照，当前账号的清空通知仍生效', () => {
    const { store, socketHandlers } = statusHarness();
    store.connectRealtime('account-a');
    const push = accountId => {
        for (const name of ['logs:snapshot', 'account-logs:snapshot']) {
            socketHandlers.get(name)({ accountId, logs: [{ accountId, msg: accountId }] });
        }
    };
    push('account-a');
    push('all');
    push('old-account');
    assert.equal(store.logs[0]?.msg, 'account-a');
    assert.equal(store.accountLogs[0]?.msg, 'account-a');
    store.setRealtimeLogsEnabled(false);
    socketHandlers.get('logs:snapshot')({ accountId: 'account-a', logs: [] });
    assert.equal(store.logs.length, 1);
    store.setRealtimeLogsEnabled(true);
    for (const name of ['logs:snapshot', 'account-logs:snapshot']) {
        socketHandlers.get(name)({ accountId: 'account-a', logs: [] });
    }
    assert.equal(store.logs.length, 0);
    assert.equal(store.accountLogs.length, 0);
});

test('closing a native QR releases the old flow, and a refused callback retires the unusable image', async () => {
    const h = storeHarness();
    async function nativeQr() {
        const pending = h.store.getQRCode();
        h.calls.at(-1).resolve(response({ Success: true, Data: { Uuid: 'fixture-session', QrBase64: 'fixture', CanCancel: true } }));
        assert.equal(await pending, true);
    }
    await nativeQr();
    h.store.resetState();
    assert.deepEqual(h.calls.at(-1).body, { action: 'cancelqr', uuid: 'fixture-session' });
    h.calls.at(-1).resolve(response({ Success: true }));
    await nativeQr();
    const pending = h.store.checkLogin();
    h.calls.at(-1).resolve(response({ Success: false, definitive: true, Message: '微信授权兑换失败（HTTP 403）' }));
    assert.equal((await pending).success, false);
    assert.equal(h.store.qrCode, null);
    assert.equal(h.store.statusMessage, '');
    assert.match(h.store.errorMessage, /403/);
    await nativeQr();
    const sent = h.calls.length;
    h.user.token = panelSession('other');
    assert.equal(h.calls.length, sent);
});

test('扫码后只等待手机确认，确认时撤下二维码但保留当次换码和重试资格', async () => {
    const h = storeHarness();
    await ready(h);
    const scanned = h.store.checkLogin();
    h.calls.at(-1).resolve(response({ Success: true, Data: { status: 1 } }));
    assert.equal((await scanned).success, false);
    assert.equal(h.store.waitingForPhone, true);
    const confirmed = h.store.checkLogin();
    assert.match(h.store.statusMessage, /手机确认/);
    assert.equal(h.store.waitingForPhone, true);
    h.calls.at(-1).resolve(response({ Success: true, Data: { acctSectResp: { userName: 'fixture-user' } } }));
    assert.equal((await confirmed).success, true);
    assert.equal(h.store.qrCode, null);
    assert.equal(h.store.waitingForPhone, false);
    assert.doesNotMatch(h.store.statusMessage, /登录成功/);
    const exchange = h.store.getFarmCode();
    assert.equal(h.calls.at(-1).body.sessionId, 'session-a');
    h.calls.at(-1).resolve(response({ Success: false, Message: 'temporary' }));
    await exchange;
    assert.equal(h.store.canRetryFarmCode(), true);
    assert.equal(h.store.statusMessage, '');
    assert.equal(h.store.qrCode, null);
    h.store.resetState();
    assert.deepEqual(h.calls.map(c => c.body.action), ['getqr', 'checkqr', 'checkqr', 'jslogin']);
});

test('确认后的换码和慢保存期间收起扫码层，不得刷新、重复保存或提前报告成功', async () => {
    const h = modalHarness();
    const saving = deferred();
    h.setSaveResponder(() => saving.promise);
    try {
        await vue.nextTick();
        assert.ok(h.instance().wxQrImageSrc);
        h.wx.waitingForPhone = true;
        assert.equal(h.instance().wxQrImageSrc, '');
        h.wx.waitingForPhone = false;
        const work = h.intervals[0].callback();
        await vue.nextTick();
        assert.equal(h.instance().finishing, true);
        assert.equal(h.instance().wxQrImageSrc, '');
        assert.equal(h.intervals[0].active, false);
        h.pendingCode.resolve({ success: true, code: 'fixture-code' });
        await vue.nextTick(); await vue.nextTick();
        assert.equal(h.instance().loading, true);
        assert.equal(h.instance().finishing, true);
        await h.instance().loadWxQRCode();
        await h.intervals[0].callback();
        assert.equal(h.qrCount(), 1);
        assert.equal(h.saves.length, 1);
        assert.deepEqual(h.notices, []);
        assert.deepEqual(h.emitted, []);
        saving.resolve({ data: { ok: true, startup: { state: 'submitted' } } });
        await work;
        assert.equal(h.instance().finishing, false);
        assert.deepEqual(h.emitted, ['account-a', 'close']);
        assert.equal(h.notices.length, 1);
        assert.equal(h.wx.uuid, '');
    } finally { h.app.unmount(); }
});

test('已保存并排期重试的重扫只提示一次并收起，不停留在空白取码页', async () => {
    const h = modalHarness();
    try {
        h.setSaveResponder(async () => ({ data: { ok: true, startup: { state: 'not_started', recoveryQueued: true, retryAvailable: true } } }));
        await vue.nextTick();
        const work = h.intervals[0].callback();
        h.pendingCode.resolve({ success: true, code: 'fixture-code' });
        await work;
        assert.deepEqual(h.emitted, ['account-a', 'close']);
        assert.equal(h.notices.length, 1);
        assert.match(h.notices[0], /尚未提交.*已安排重试/);
        assert.equal(h.wx.uuid, '');
        assert.equal(h.qrCount(), 1);
    } finally { h.app.unmount(); }
});

test('保存失败仍可操作，已确认的旧二维码不再可见', async () => {
    const h = modalHarness();
    try {
        h.setSaveResponder(async () => ({ data: { ok: false, error: 'fixture failure' } }));
        await vue.nextTick();
        const work = h.intervals[0].callback();
        h.pendingCode.resolve({ success: true, code: 'fixture-code' });
        await work;
        assert.equal(h.instance().finishing, false);
        assert.equal(h.instance().wxQrImageSrc, '');
        assert.match(h.instance().errorMessage, /fixture failure/);
        assert.deepEqual(h.emitted, []);
        await h.instance().loadWxQRCode();
        assert.equal(h.qrCount(), 2);
        assert.equal(h.instance().errorMessage, '');
        assert.ok(h.instance().wxQrImageSrc);
    } finally { h.app.unmount(); }
});
