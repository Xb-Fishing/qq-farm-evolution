'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-panel-'));
process.env.FARM_DATA_DIR = directory;
process.env.FARM_PRIVATE_CONFIG_FILE = path.join(directory, 'private.json');
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

const { createDataProvider } = require('../src/runtime/data-provider');
const { registerAdminAccountRoutes } = require('../src/controllers/admin-account-routes');
const { findAccountByRef } = require('../src/services/account-resolver');

const web = path.resolve(__dirname, '../../web');
const webRequire = createRequire(path.join(web, 'package.json'));
const vue = webRequire('vue');
const pinia = webRequire('pinia');
const ts = webRequire('typescript');
const { parse, compileScript } = webRequire('vue/compiler-sfc');
const { createApp } = vue.createRenderer({
  createElement: tag => ({ tag, props: {}, children: [] }),
  createText: text => ({ text }),
  createComment: () => ({}),
  setText: (node, text) => { node.text = text; },
  setElementText: (node, text) => { node.text = text; node.children = []; },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1],
  patchProp: (node, key, _old, value) => { node.props[key] = value; },
  insert(node, parent, anchor) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = parent;
    const index = parent.children.indexOf(anchor);
    if (index === -1) parent.children.push(node);
    else parent.children.splice(index, 0, node);
  },
  remove(node) {
    const index = node.parent?.children.indexOf(node);
    if (index >= 0) node.parent.children.splice(index, 1);
    node.parent = null;
  },
});

const flush = async () => { await new Promise(setImmediate); await vue.nextTick(); };
const account = (id, username = 'fixture') => ({ id, username, name: `Example ${id}`, platform: 'wx', autoLogin: true });
const waiting = () => ({ state: 'waiting', nextAt: Date.now() + 60000, kind: 'disconnect' });

function fixture(t, records) {
  const accounts = [...records];
  const workers = {};
  const recoveries = new Map();
  const unknown = new Set();
  const deleted = [];
  const stopped = [];
  const requests = [];
  const currentUser = { username: 'fixture', role: 'admin' };
  const provider = createDataProvider({
    workers, getAccounts: () => ({ accounts: accounts.map(row => ({ ...row })) }),
    store: { isAccountAutoLogin: row => row.autoLogin !== false, addOrUpdateAccount() {} },
    stopWorker: id => { stopped.push(id); },
    getAccountRecovery: id => recoveries.get(id),
    canCleanStoppedAccount: row => !unknown.has(row.id),
  });
  const routes = new Map();
  registerAdminAccountRoutes({
    app: Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (url, handler) => routes.set(`${method} ${url}`, handler)])),
    provider, findAccountByRef,
    resolveAccountReference: id => id,
    canAccessAccount: (req, id) => accounts.some(row => row.id === id
      && (req.currentUser.role === 'admin' || row.username === req.currentUser.username)),
    deleteAccount: id => {
      deleted.push(id);
      accounts.splice(accounts.findIndex(row => row.id === id), 1);
    },
  });
  async function invoke(method, url, query, id) {
    const request = { query, currentUser, params: { id } };
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await routes.get(`${method} ${url}`)(request, response);
    return response;
  }

  let readAccounts = () => invoke('get', '/api/accounts');
  let beforeDelete = async () => {};
  const api = {
    async get(url) {
      assert.equal(url, '/api/accounts');
      return { data: (await readAccounts()).body };
    },
    async delete(url, options) {
      const id = decodeURIComponent(url.split('/').at(-1));
      requests.push(id);
      await beforeDelete(id);
      const result = await invoke('delete', '/api/accounts/:id', options?.params, id);
      if (result.statusCode !== 200 && !options?.validateStatus?.(result.statusCode))
        throw new Error(result.body.error);
      return { data: result.body };
    },
  };
  const blank = { render: () => null };
  const modal = {
    props: ['show', 'title', 'message', 'confirmText'],
    emits: ['confirm', 'cancel'],
    setup: (props, { emit }) => () => props.show ? vue.h('section', [
      vue.h('p', props.message),
      vue.h('button', { onClick: () => emit('confirm') }, props.confirmText),
      vue.h('button', { onClick: () => emit('cancel') }, '取消'),
    ]) : null,
  };
  const replacements = {
    vue, pinia,
    'vue-router': { RouterLink: blank, useRouter: () => ({ push() {} }) },
    '@vueuse/core': { useStorage: (_key, value) => vue.ref(value), useIntervalFn() {} },
    '@/api': { default: api, __esModule: true },
    '@/stores/user': { useUserStore: () => ({ isAdmin: true }) },
    '@/components/AccountModal.vue': { default: blank, __esModule: true },
    '@/components/ConfirmModal.vue': { default: modal, __esModule: true },
    '@/components/settings/HarvestLinkSettings.vue': { default: blank, __esModule: true },
  };
  const cache = new Map();
  function load(spec) {
    if (Object.hasOwn(replacements, spec)) return replacements[spec];
    if (cache.has(spec)) return cache.get(spec);
    assert.ok(spec.startsWith('@/'), spec);
    const file = path.join(web, 'src', spec.slice(2) + (spec.endsWith('.vue') ? '' : '.ts'));
    let source = fs.readFileSync(file, 'utf8');
    if (spec.endsWith('.vue')) {
      const { descriptor, errors } = parse(source, { filename: file });
      assert.deepEqual(errors, []);
      source = compileScript(descriptor, { id: path.basename(file), inlineTemplate: true }).content;
    }
    const output = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
    }).outputText;
    const mod = { exports: {} };
    vm.compileFunction(output, ['require', 'module', 'exports'], { filename: file })(load, mod, mod.exports);
    cache.set(spec, mod.exports);
    return mod.exports;
  }

  async function mount() {
    const Panel = load('@/components/settings/AccountSettingsTab.vue').default;
    const { useAccountSettings } = load('@/composables/settings/useAccountSettings');
    const appPinia = pinia.createPinia();
    const view = { children: [] };
    const app = createApp({
      setup() {
        const settings = useAccountSettings(() => {});
        return () => vue.h(Panel, {
          ...Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, vue.unref(value)])),
          defaultPlanApplyingId: '',
          onClearStopped: settings.openClearStoppedConfirm,
          onConfirmClearStopped: settings.confirmClearStopped,
          onCloseClearStoppedConfirm: () => { settings.showClearStoppedConfirm.value = false; },
        });
      },
    });
    app.use(appPinia);
    app.mount(view);
    let mounted = true;
    const unmount = () => { if (mounted) { mounted = false; app.unmount(); } };
    t.after(unmount);
    const accountStore = load('@/stores/account').useAccountStore(appPinia);
    await accountStore.fetchAccounts();
    await vue.nextTick();

    const text = node => (node.text || '') + (node.children || []).map(text).join('');
    const nodes = node => [node, ...(node.children || []).flatMap(nodes)];
    const button = pattern => nodes(view).find(node => node.tag === 'button' && pattern.test(text(node)));
    function click(pattern) {
      const target = button(pattern);
      assert.ok(target, String(pattern));
      const event = { stopPropagation() {}, preventDefault() {} };
      if (target.props.onClick instanceof Array) target.props.onClick.forEach(fn => fn(event));
      else target.props.onClick(event);
    }
    return { accountStore, view, text: () => text(view), button, click, unmount };
  }

  return {
    mount, currentUser, workers, recoveries, unknown, accounts, deleted, stopped, requests,
    deleteDirect: (id, query) => invoke('delete', '/api/accounts/:id', query, id),
    getDirect: () => invoke('get', '/api/accounts'),
    onRead: fn => { readAccounts = fn; },
    onDelete: fn => { beforeDelete = fn; },
  };
}

test('the account panel displays waiting recovery and excludes it from cleanup', async t => {
  const f = fixture(t, [account('alpha'), account('beta')]);
  f.recoveries.set('alpha', waiting());
  const panel = await f.mount();
  assert.equal(panel.text().includes('等待重连'), true);
  panel.click(/一键清理/);
  await vue.nextTick();
  panel.click(/^确认清理$/);
  await flush();
  assert.deepEqual(f.requests, ['beta']);
  assert.deepEqual(f.deleted, ['beta']);
  assert.deepEqual(f.stopped, []);
});

test('the confirmation never adds an account that stops while the dialog is open', async t => {
  const f = fixture(t, [account('alpha'), account('beta')]);
  f.workers.beta = { process: {} };
  const panel = await f.mount();
  panel.click(/一键清理/);
  delete f.workers.beta;
  await panel.accountStore.fetchAccounts();
  await vue.nextTick();
  panel.click(/^确认清理$/);
  await flush();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests, ['alpha']);
});

test('conditional delete skips active, recovering and unknown accounts without stopping them', async t => {
  const f = fixture(t, [account('alpha'), account('beta'), account('gamma'), account('delta', 'other')]);
  f.workers.alpha = { process: {} };
  f.recoveries.set('beta', { kind: 'kickout', state: 'retrying', nextAt: null });
  f.unknown.add('gamma');
  for (const id of ['alpha', 'beta', 'gamma']) {
    const response = await f.deleteDirect(id, { ifStopped: '1' });
    assert.equal(response.statusCode, 409);
  }
  f.currentUser.role = 'user';
  assert.equal((await f.deleteDirect('delta', { ifStopped: '1' })).statusCode, 403);
  assert.deepEqual(f.deleted, []);
  assert.deepEqual(f.stopped, []);
  assert.equal((await f.deleteDirect('alpha')).statusCode, 200);
  assert.deepEqual(f.stopped, ['alpha']);
});

test('a role change revokes batch cleanup even on a previously visible owned account', async t => {
  const f = fixture(t, [account('alpha')]);
  const panel = await f.mount();
  panel.click(/一键清理/);
  await vue.nextTick();
  f.currentUser.role = 'user';
  const result = await f.deleteDirect('alpha', { ifStopped: '1' });
  assert.equal(result.statusCode, 403);
  assert.deepEqual(f.deleted, []);
  assert.deepEqual(f.stopped, []);
});

test('account recovery exposes only live timing and state to its owner', async t => {
  const row = { ...account('alpha'), running: true, connected: true, recovery: waiting(), needsWxRescan: true };
  const f = fixture(t, [row, account('beta', 'other')]);
  f.currentUser.role = 'user';
  const view = async () => (await f.getDirect()).body.data.accounts;
  const before = await view();
  assert.equal(before.length, 1);
  assert.equal(before[0].running, false);
  assert.equal(before[0].connected, false);
  assert.equal(before[0].needsWxRescan, false);
  assert.equal(before[0].recovery, undefined);
  const real = waiting();
  f.recoveries.set('alpha', { ...real, reason: 'internal only', binding: 'internal only' });
  const visible = await view();
  assert.deepEqual(visible[0].recovery, real);
  assert.equal(visible[0].running, undefined);
  assert.equal(row.running, true);
});

test('a switch or unmount stops later targets while a partial cleanup is in flight', async t => {
  for (const interrupt of ['switch', 'unmount']) {
    const f = fixture(t, [account('alpha'), account('beta')]);
    const panel = await f.mount();
    let release;
    f.onDelete(() => new Promise(resolve => { release = resolve; }));
    panel.click(/一键清理/);
    await vue.nextTick();
    panel.click(/^确认清理$/);
    assert.deepEqual(f.requests, ['alpha']);
    if (interrupt === 'switch') panel.accountStore.selectAccount('beta');
    else panel.unmount();
    release();
    await flush();
    assert.deepEqual(f.requests, ['alpha']);
    panel.unmount();
  }
});

test('a slower account read cannot restore an older eligibility snapshot', async t => {
  const f = fixture(t, [account('alpha')]);
  const panel = await f.mount();
  const stale = await f.getDirect();
  let finish;
  f.onRead(() => new Promise(resolve => { finish = resolve; }));
  const previous = panel.accountStore.fetchAccounts();
  f.recoveries.set('alpha', waiting());
  f.onRead(f.getDirect);
  await panel.accountStore.fetchAccounts();
  finish(stale);
  await previous;
  assert.equal(panel.accountStore.accounts[0].recovery?.state, 'waiting');
  await vue.nextTick();
  assert.equal(panel.button(/一键清理/).props.disabled, true);
});

test('cancel, repeat confirmation and a failed target leave later eligible targets usable', async t => {
  const f = fixture(t, [account('alpha'), account('beta')]);
  const panel = await f.mount();
  panel.click(/一键清理/);
  await vue.nextTick();
  panel.click(/^取消$/);
  await vue.nextTick();
  assert.equal(f.requests.length, 0);
  f.onDelete(async id => { if (id === 'alpha') throw new Error('fixture failure'); });
  panel.click(/一键清理/);
  await vue.nextTick();
  panel.click(/^确认清理$/);
  panel.click(/^确认清理$/);
  await flush();
  assert.deepEqual(f.requests, ['alpha', 'beta']);
  assert.deepEqual(f.deleted, ['beta']);
  assert.equal(panel.button(/^确认清理$/), undefined);
});
