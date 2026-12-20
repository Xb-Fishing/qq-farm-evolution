'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path');
const h = require('./activity-availability.test');
const { vue, pinia, evaluateModule, compileSfcModule, WEB, render, makeNode, buttonsOf, findAll, textOf, flush, click, deferred } = h;
const clone = value => JSON.parse(JSON.stringify(value));
const previousAdd = document.addEventListener; const previousRemove = document.removeEventListener;
const listeners = new Set();
document.addEventListener = (_event, callback) => listeners.add(callback);
document.removeEventListener = (_event, callback) => listeners.delete(callback);
test.after(() => { assert.equal(listeners.size, 0); document.addEventListener = previousAdd; document.removeEventListener = previousRemove; });
async function fixture(t, { historical = false, initial } = {}) {
  const account = vue.ref('synthetic-settings');
  const alerts = []; const calls = [];
  const requests = [];
  const saved = initial ? clone(initial) : { automation: { task: false, milk_tea_auto_rewards: false } };
  const api = { fail: false, pending: null,
    async get(url, options) {
      if (url === '/api/activity/milk-tea/seed-catalog') return { data: { ok: true, seeds: [20525, 20526, 29005, 21435].map(id => ({ id, name: ({20525:'森野甜莓种子',20526:'森野白桃种子',29005:'森野黄金芽种子',21435:'森野柿子种子'})[id] })) } };
      if (url === '/api/activity/milk-tea') return { data: { ok: true, activity: { timing: { phase: 'open' }, exchangeShop: { items: [20525,20526,29005,21435].map(id => ({ id, rewards: [{id,count:'1'}], costs:[{id:1001,count:'10000'}], condHints:[], automaticPurchaseDataComplete:true,purchaseLimitKnown:true,purchasedCountKnown:true,purchaseLimit:100,purchasedCount:0 })) } } } };
      requests.push(['GET', url, options?.headers?.['x-account-id']]);
      if (url === `/api/accounts/${account.value}/scheduled-ripen`)
        return { data: { ok: true, data: { enabled: false, time: '08:00', nextRunAt: null, lastRun: null } } };
      return { data: { ok: true, data: clone(saved) } };
    },
    async post(url, body, options) { requests.push(['POST', url, options?.headers?.['x-account-id']]); calls.push({ url, body: clone(body) }); if (api.pending) await api.pending.promise;
      if (api.fail) return { data: { ok: false, error: 'synthetic save rejected' } };
      if (url === '/api/automation') {
        saved.automation = { ...saved.automation, ...clone(body) };
      } return { data: { ok: true } }; },
    async put(url, _body, options) { requests.push(['PUT', url, options?.headers?.['x-account-id']]); return { data: { ok: false } }; },
  };
  const useAccountStore = pinia.defineStore('account', () => ({ currentAccountId: account }));
  const policyPath = path.join(WEB, 'src/utils/request-policy.ts');
  const requestPolicy = evaluateModule(fs.readFileSync(policyPath, 'utf8'), () => undefined, policyPath);
  let settingModule;
  const resolve = spec => spec === 'vue' ? vue : spec === 'pinia' ? pinia : spec === '@/api' ? { __esModule: true, default: api }
    : spec === '@/stores/account' ? { useAccountStore } : spec === '@/stores/setting' ? settingModule
      : spec === '@/utils/fertilizer-purchase' ? evaluateModule(fs.readFileSync(path.join(WEB, 'src/utils/fertilizer-purchase.ts'), 'utf8'), () => undefined)
      : spec === '@/utils/request-policy' ? requestPolicy : undefined;
  settingModule = evaluateModule(fs.readFileSync(path.join(WEB, 'src/stores/setting.ts'), 'utf8'), resolve);
  const composition = evaluateModule(fs.readFileSync(path.join(WEB, 'src/composables/settings/useAutomationSettings.ts'), 'utf8'), resolve);
  const testPinia = pinia.createPinia(); pinia.setActivePinia(testPinia);
  const store = settingModule.useSettingStore(); await store.fetchSettings(account.value);
  const Tab = historical
    ? loadHistoricalAutomation(resolve)
    : compileSfcModule(path.join(WEB, 'src/components/settings/AutomationSettingsTab.vue'), resolve);
  const root = makeNode('root'); let control;
  const Page = { setup() {
    control = composition.useAutomationSettings({ currentAccountId: account, showAlert: (...args) => alerts.push(args) }); control.syncLocalAutomationSettings();
    return () => vue.h(Tab, { currentAccountId: account.value, currentAccountName: 'Synthetic long account name', loading: store.loading, saving: control.automationSaving.value,
      autoCodeRefreshing: false, fertilizerLandTypeOptions: [], fertilizerOptions: [], settings: control.localAutomationSettings.value, autoCodeRefresh: control.localAutoCodeRefresh.value,
      'onUpdate:settings': value => { control.localAutomationSettings.value = value; }, onSave: control.saveAutomationSettings });
  } };
  function mount() { render(vue.h(Page), root); }
  mount(); t.after(() => render(null, root));
  return { root, alerts, calls, requests, account, api, store, get control() { return control; }, reload: () => { render(null, root); mount(); }, saved: () => saved };
}
const button = (root, label) => { const node = buttonsOf(root).find(node => textOf(node).trim() === label); assert.ok(node, label); return node; };
function checkbox(root, label) { const direct = findAll(root, row => row.tag === 'input' && row.props['aria-label'] === label)[0]; if (direct) return direct; const node = findAll(root, row => row.tag === 'label' && textOf(row).trim() === label)[0]; assert.ok(node, label); return findAll(node, row => row.tag === 'input')[0]; }
async function toggle(f, label, value) { const node = checkbox(f.root, label); if (node.props['onUpdate:modelValue']) node.props['onUpdate:modelValue'](value); else node.props.onChange({target:{checked:value}}); await flush(); }
function input(f, label, value) { const parent = findAll(f.root, row => row.tag === 'label' && textOf(row).trim() === label)[0]; assert.ok(parent, label); const node = findAll(parent, row => row.tag === 'input')[0]; node.props.onInput({ target: { value } }); }

test('ordinary settings save excludes retired fields from historical forms', async t => {
  const f = await fixture(t, { historical: true });
  for (const label of ['自动购买活动种子', '自动班次工作（互动与工资）', '自动升级店铺']) await toggle(f, label, true);
  await toggle(f, '森野甜莓种子', true); await toggle(f, '森野黄金芽种子', true);
  click(button(f.root, '展开高级预算')); await vue.nextTick(); input(f, '奶茶券每日上限', '8000');
  const select = findAll(f.root, row => row.tag === 'select' && row.props['aria-label'] === '互动方式')[0]; assert.ok(select); select.props.onChange({ target: { value: '3' } });
  assert.equal(f.calls.length, 0, 'editing and expanding are local operations');
  click(button(f.root, '保存自动控制')); await flush();
  const body = f.calls.find(call => call.url === '/api/automation').body;
  assert.equal(body.task, false);
  assert.equal(Object.keys(body).some(key => key.startsWith('milk_tea_')), false);
  f.reload(); await flush();
  assert.equal(checkbox(f.root, '自动购买活动种子').checked, false);
});
test('ordinary response failure and rejected save show failure and release loading, never false success', async t => {
  for (const mode of ['response', 'throw']) {
    const f = await fixture(t); f.api.fail = true;
    if (mode === 'throw') f.api.post = async () => { throw new Error('synthetic transport reject'); };
    await toggle(f, '自动做任务', true); click(button(f.root, '保存自动控制')); await flush();
    assert.equal(f.control.automationSaving.value, false); assert.ok(f.alerts.some(row => row[1] === 'danger')); assert.equal(f.alerts.some(row => row[0] === '自动控制设置已保存'), false);
    render(null, f.root);
  }
});
test('ordinary automation save captures its snapshot before awaiting and omits retired fields', async t => {
  const f = await fixture(t, { historical: true }); f.api.pending = deferred();
  const automation = f.control.localAutomationSettings.value.automation;
  automation.task = true;
  await toggle(f, '自动购买活动种子', true); await toggle(f, '森野甜莓种子', true);
  click(button(f.root, '保存自动控制')); await vue.nextTick();
  assert.equal(f.control.automationSaving.value, true);
  automation.task = false;
  automation.milk_tea_auto_work = true;
  f.api.pending.resolve(); await flush();
  const payload = f.calls.find(call => call.url === '/api/automation').body;
  assert.equal(payload.task, true);
  assert.equal(Object.keys(payload).some(key => key.startsWith('milk_tea_')), false);
});
test('current automation saves ordinary edits with a normalized disabled legacy hire policy', async t => {
  const store = require('../src/models/store');
  const accountId = 'synthetic-settings';
  store.applyConfigSnapshot({
    automation: {
      task: false, milk_tea_auto_hire: true,
      milk_tea_hire_policy: { durationId: 1, ticketDailyLimit: '-1', ticketReserve: '9000' },
      milk_tea_auto_seeds: true,
      milk_tea_seed_policy: { targetSeedIds: [20525], targetStock: 24, coinDailyLimit: '-1' },
    },
  }, { accountId, persist: false });
  const initial = store.getConfigSnapshot(accountId);
  const legacy = { durationId: 0, ticketDailyLimit: '0', ticketReserve: '8000' };
  assert.equal(initial.automation.milk_tea_auto_hire, true);
  assert.deepEqual(initial.automation.milk_tea_hire_policy, legacy);
  const f = await fixture(t, { initial });
  const draft = () => f.control.localAutomationSettings.value.automation;
  assert.equal(draft().milk_tea_auto_hire, true);
  assert.deepEqual(draft().milk_tea_hire_policy, legacy);
  assert.doesNotMatch(textOf(f.root), /自动雇佣员工|自动购买活动种子/);
  await toggle(f, '自动做任务', true);
  click(button(f.root, '保存自动控制')); await flush();
  assert.deepEqual(f.requests, [
    ['GET', '/api/settings', accountId],
    ['GET', `/api/accounts/${accountId}/scheduled-ripen`, undefined],
    ['POST', '/api/settings/save', accountId],
    ['POST', '/api/automation', accountId],
    ['GET', '/api/settings', accountId],
  ]);
  for (const { body } of f.calls) assert.doesNotMatch(JSON.stringify(body), /"milk_tea_/);
  assert.equal(f.calls[1].body.task, true);
  assert.deepEqual(f.alerts, [['自动控制设置已保存', 'primary']]);
  f.reload(); await flush();
  assert.equal(checkbox(f.root, '自动做任务').checked, true);
  assert.equal(draft().milk_tea_auto_hire, true);
  assert.deepEqual(draft().milk_tea_hire_policy, legacy);
  assert.deepEqual(draft().milk_tea_seed_policy, initial.automation.milk_tea_seed_policy);
});

test('remount or account change invalidates a pending save notification', async t => {
  for (const mode of ['unmount', 'account']) {
    const f = await fixture(t); f.api.pending = deferred(); await toggle(f, '自动做任务', true);
    click(button(f.root, '保存自动控制')); await vue.nextTick(); assert.equal(f.control.automationSaving.value, true);
    if (mode === 'unmount') f.reload(); else f.account.value = 'synthetic-settings-other';
    await vue.nextTick(); f.api.pending.resolve(); await flush(); assert.equal(f.alerts.length, 0); assert.equal(f.calls.length, 1, 'stale save cannot start the subsequent automation request');
    if (mode === 'unmount') assert.equal(checkbox(f.root, '自动做任务').checked, false);
    render(null, f.root);
  }
});
test('backend account/default-plan persistence deeply clones policies and invalid values cannot enable spending', () => {
  const store = require('../src/models/store'); const automation = { milk_tea_auto_seeds: true, milk_tea_auto_work: true, milk_tea_auto_upgrade: true, milk_tea_work_interaction_type: 3,
    milk_tea_auto_craft: true, milk_tea_auto_hire: true, milk_tea_auto_open: true, milk_tea_auto_boost: false,
    milk_tea_hire_policy: { durationId: 1, ticketDailyLimit: '480', ticketReserve: '8000' },
    milk_tea_seed_policy: { targetSeedIds: [20525], targetStock: 24, coinReserve: '1000000', coinDailyLimit: '240000', ticketReserve: '8000', ticketDailyLimit: '0' } };
  store.applyConfigSnapshot({ automation }, { accountId: 'synthetic-persistent' });
  store.setUserDefaultAccountPlan('synthetic-plan-user', { automation });
  const snapshot = store.getConfigSnapshot('synthetic-persistent'); snapshot.automation.milk_tea_seed_policy.targetSeedIds.push(20526);
  snapshot.automation.milk_tea_hire_policy.ticketDailyLimit = '9999';
  assert.equal(store.getAutomation('synthetic-persistent').milk_tea_hire_policy.ticketDailyLimit, '480');
  assert.deepEqual(store.getAutomation('synthetic-persistent').milk_tea_seed_policy.targetSeedIds, [20525]);
  const modulePath = require.resolve('../src/models/store'); delete require.cache[modulePath]; const reloaded = require(modulePath);
  assert.equal(reloaded.getAutomation('synthetic-persistent').milk_tea_auto_work, true);
  assert.equal(reloaded.getUserDefaultAccountPlan('synthetic-plan-user').config.automation.milk_tea_auto_upgrade, true);
  assert.equal(reloaded.getAutomation('synthetic-persistent').milk_tea_auto_craft, true);
  assert.equal(reloaded.getUserDefaultAccountPlan('synthetic-plan-user').config.automation.milk_tea_auto_hire, true);
  assert.equal(reloaded.getUserDefaultAccountPlan('synthetic-plan-user').config.automation.milk_tea_hire_policy.ticketDailyLimit, '480');
  reloaded.applyConfigSnapshot({ automation: { milk_tea_auto_seeds: 'false', milk_tea_seed_policy: { ...automation.milk_tea_seed_policy, coinDailyLimit: 'bad' } } }, { persist: false, accountId: 'synthetic-persistent' });
  assert.equal(reloaded.getAutomation('synthetic-persistent').milk_tea_auto_seeds, false);
  assert.deepEqual(reloaded.getAutomation('synthetic-persistent').milk_tea_seed_policy.targetSeedIds, []);
});

test('historical recommendation keeps local targets and never submits retired automation', async t => {
  const f = await fixture(t, { historical: true });
  const auto = f.control.localAutomationSettings.value.automation;
  auto.milk_tea_seed_policy = { targetSeedIds: [21435], targetStock: 24, coinReserve: '1000000', coinDailyLimit: '180000', ticketReserve: '8000', ticketDailyLimit: '0' };
  auto.milk_tea_hire_policy = { durationId: 1, ticketDailyLimit: '80', ticketReserve: '9000' };
  await vue.nextTick(); click(button(f.root, '推荐全自动（保留目标与额度）')); await vue.nextTick();
  assert.equal(f.calls.length, 0); assert.equal(auto.milk_tea_auto_boost, false);
  await toggle(f, '自动使用现有宣传喇叭', true); assert.match(textOf(f.root), /每次最多 100 个/);
  await toggle(f, '自动使用现有宣传喇叭', false);
  assert.equal(auto.milk_tea_auto_craft, true); assert.equal(auto.milk_tea_auto_hire, true); assert.equal(auto.milk_tea_auto_open, true);
  assert.deepEqual(auto.milk_tea_seed_policy.targetSeedIds, [21435]); assert.equal(auto.milk_tea_seed_policy.ticketDailyLimit, '0');
  assert.deepEqual(auto.milk_tea_hire_policy, { durationId: 1, ticketDailyLimit: '80', ticketReserve: '9000' });
  click(button(f.root, '保存自动控制')); await flush();
  const payload = f.calls.find(call => call.url === '/api/automation').body;
  assert.equal(Object.keys(payload).some(key => key.startsWith('milk_tea_')), false);
  f.reload(); await vue.nextTick();
  await toggle(f, '自动雇佣员工', true);
  click(button(f.root, '展开高级预算')); await vue.nextTick();
  input(f, '雇佣每日上限（奶茶券）', 'bad');
  const before = f.calls.length;
  click(button(f.root, '保存自动控制')); await flush();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), ['/api/settings/save', '/api/automation']);
  for (const { body } of f.calls.slice(before)) assert.doesNotMatch(JSON.stringify(body), /"milk_tea_/);
  assert.equal(f.saved().automation.milk_tea_auto_hire, undefined);
});

test('old save finally cannot clear a new account read loading owner', async t => {
  const f = await fixture(t); f.api.pending = deferred();
  await toggle(f, '自动做任务', true); click(button(f.root, '保存自动控制')); await vue.nextTick();
  f.account.value = 'synthetic-next-read'; await vue.nextTick();
  const fresh = deferred(); f.api.get = () => fresh.promise;
  const read = f.store.fetchSettings(f.account.value); await vue.nextTick();
  f.api.pending.resolve(); await flush(); assert.equal(f.store.loading, true);
  fresh.resolve({ data: { ok: true, data: { automation: { milk_tea_auto_upgrade: false } } } }); await read;
  assert.equal(f.store.loading, false); assert.equal(f.alerts.length, 0);
});

test('real settings component renders absent or partial legacy policy without a crash or invented zero budget', () => {
  const Component = compileSfcModule(path.join(__dirname, 'fixtures/MilkTeaAutomationSettings.vue'), spec => spec === 'vue' ? vue : spec === '@/api' ? { __esModule: true, default: { get: async () => ({ data: { ok: true, seeds: [] } }) } } : undefined);
  for (const policy of [undefined, {}, { targetSeedIds: null, targetStock: 3 }]) {
    const root = makeNode('root');
    try {
      assert.doesNotThrow(() => render(vue.h(Component, { automation: { milk_tea_auto_seeds: true, milk_tea_seed_policy: policy } }), root));
      if (policy) assert.match(textOf(root), /请修正后保存/);
    } finally { render(null, root); }
  }
});

test('ordinary settings leave retired authorization untouched and internal persistence is atomic', async t => {
  const f = await fixture(t, { historical: true }); const backend = require('../src/models/store');
  const id = f.account.value; const snapshots = []; let revision = 0;
  backend.applyConfigSnapshot({ automation: { milk_tea_auto_seeds: false, milk_tea_auto_work: false, milk_tea_auto_upgrade: false, milk_tea_seed_policy: { targetSeedIds: [20525], targetStock: 24, coinReserve: '1000000', coinDailyLimit: '240000', ticketReserve: '8000', ticketDailyLimit: '0' } } }, { persist: false, accountId: id });
  const provider = require('../src/runtime/data-provider').createDataProvider({ store: backend, workers: {}, globalLogs: [], accountLogs: [],
    getAccounts: () => ({ accounts: [{ id }] }), nextConfigRevision: () => ++revision, scheduleAutoCodeRefresh() {},
    broadcastConfigToWorkers: accountId => snapshots.push(clone(backend.getAutomation(accountId))), callWorkerApi: () => { throw new Error('No game calls in configuration fixture'); } });
  const routes = new Map(); const app = {};
  for (const method of ['get', 'post', 'put', 'delete']) app[method] = (url, handler) => routes.set(`${method} ${url}`, handler);
  require('../src/controllers/admin-farm-resource-routes').registerAdminFarmResourceRoutes({
    app, provider, getAccountIdFromRequest: () => id, canAccessAccount: (_req, accountId) => accountId === id,
  });
  const catalogGet = f.api.get;
  f.api.get = async url => url.startsWith('/api/activity/milk-tea') ? catalogGet(url) : ({ data: { ok: true, data: backend.getConfigSnapshot(id) } });
  f.api.post = async (url, body) => {
    f.calls.push({ url, body: clone(body) });
    if (url === '/api/settings/save') return { data: { ok: true, data: await provider.saveSettings(id, body) } };
    assert.equal(url, '/api/automation');
    const res = { status() { return this; }, json(value) { this.value = value; return this; } };
    await routes.get('post /api/automation')({ body }, res); return { data: res.value };
  };
  await toggle(f, '自动购买活动种子', true); await toggle(f, '自动班次工作（互动与工资）', true); await toggle(f, '自动升级店铺', true);
  await toggle(f, '自动制作奶茶（整组果实）', true); await toggle(f, '自动雇佣员工', true);
  await toggle(f, '森野白桃种子', true);
  click(button(f.root, '展开高级预算')); await vue.nextTick();
  input(f, '每种种子库存目标（颗）', '12'); input(f, '金币每日上限', '120000');
  input(f, '雇佣每日上限（奶茶券）', '80'); input(f, '雇佣保留量（奶茶券）', '9000');
  const selection = findAll(f.root, row => row.tag === 'select' && row.props['aria-label'] === '互动方式')[0];
  selection.props.onChange({ target: { value: '3' } });
  click(button(f.root, '保存自动控制')); await flush();
  assert.ok(f.alerts.some(row => row[0] === '自动控制设置已保存'));
  assert.ok(snapshots.length > 0);
  for (const row of snapshots) {
    assert.equal(row.milk_tea_auto_seeds, false);
    assert.equal(row.milk_tea_auto_work, false);
    assert.equal(row.milk_tea_auto_upgrade, false);
    assert.deepEqual(row.milk_tea_seed_policy.targetSeedIds, [20525]);
  }
  await provider.setAutomation(id, 'milk_tea_control', { milk_tea_auto_rewards: true, task: true, friend_bad: true });
  assert.equal(backend.getAutomation(id).task, false); assert.equal(backend.getAutomation(id).friend_bad, false);
  assert.equal(backend.getAutomation(id).milk_tea_control, undefined);
  await assert.rejects(provider.setAutomation(id, 'milk_tea_control', null), /Invalid milk automation settings/);
  const file = h.assertWriteInsidePrivateDir(path.join(h.privateDir, 'store.json'));
  const disk = fs.readFileSync(file); const before = backend.getAutomation(id); const broadcasts = snapshots.length;
  const rename = fs.renameSync;
  fs.renameSync = (src, dest) => {
    const target = h.assertWriteInsidePrivateDir(dest);
    if (target === file) throw new Error('synthetic milk config persistence failure');
    return rename(src, dest);
  };
  try {
    await assert.rejects(provider.setAutomation(id, 'milk_tea_control', { ...before, milk_tea_auto_seeds: true,
      milk_tea_seed_policy: { ...before.milk_tea_seed_policy, targetSeedIds: [20526] } }), /synthetic milk config persistence failure/);
  } finally { fs.renameSync = rename; }
  assert.deepEqual(backend.getAutomation(id), before, 'failed group persistence rolls back the complete in-memory snapshot');
  assert.equal(fs.readFileSync(file).equals(disk), true); assert.equal(snapshots.length, broadcasts, 'provider must not broadcast an uncommitted authorization');
  await provider.setAutomation(id, 'milk_tea_control', { ...before, milk_tea_auto_seeds: true });
  assert.equal(backend.getAutomation(id).milk_tea_auto_seeds, true); assert.equal(snapshots.length, broadcasts + 1);
});

// Historical milk authorization UI, pinned to the retired d609585e fixture.
// Current ordinary settings still compile the production SFC.
function loadHistoricalAutomation(resolve) {
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/RetiredMilkTeaView.vue'), 'utf8');
  const source = fixture.split('<retired-automation>\n')[1]?.split('\n</retired-automation>')[0];
  assert.ok(source, 'explicit historical automation source');
  const target = path.join(h.privateDir, 'HistoricalAutomationSettings.vue');
  h.assertWriteInsidePrivateDir(target);
  fs.writeFileSync(target, source);
  return compileSfcModule(target, resolve);
}

test('保存自动控制只提交授权，空值和超范围的购肥规则不保存，切换任务不另发购买请求', async t => {
  const f = await fixture(t, { initial: { automation: { task: false, fertilizer_buy_normal: true } } });
  const controls = f.control;
  const draft = controls.localAutomationSettings.value;
  for (const value of ['', 0, -1, 1.5, 1000]) {
    draft.fertilizerBuyNormalCount = value;
    await controls.saveAutomationSettings();
    assert.equal(f.calls.length, 0);
    assert.match(f.alerts.at(-1)[0], /无机化肥购买数量/);
  }
  draft.fertilizerBuyNormalCount = 8;
  draft.fertilizerBuyNormalThresholdHours = 721;
  await controls.saveAutomationSettings();
  assert.equal(f.calls.length, 0);
  draft.fertilizerBuyNormalThresholdHours = 5;
  draft.automation.task = true;
  await controls.saveAutomationSettings();
  assert.deepEqual(f.calls.map(call => call.url), ['/api/settings/save', '/api/automation']);
  assert.equal(f.calls[0].body.fertilizerBuyNormalCount, 8);
  assert.equal(f.calls[0].body.fertilizerBuyNormalThresholdHours, 5);
  assert.equal(f.calls[1].body.fertilizer_buy_normal, true);
});
