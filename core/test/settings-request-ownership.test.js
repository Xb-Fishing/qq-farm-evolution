'use strict';
const test = require('node:test'); const assert = require('node:assert/strict'); const fs = require('node:fs'); const path = require('node:path');
const axios = require(path.resolve(__dirname, '../../web/node_modules/axios'));
const h = require('./activity-availability.test');
const { WEB, vue, pinia, evaluateModule } = h;
function fixture({ delay = true } = {}) {
  const selected = vue.ref('synthetic-A'); const storageSelected = vue.ref('synthetic-A'); const token = vue.ref('synthetic-authorization');
  const writes = []; const configs = [];
  const api = evaluateModule(fs.readFileSync(path.join(WEB, 'src/api/index.ts'), 'utf8'), name => ({
    '@vueuse/core': { useStorage: key => key === 'current_account_id' ? storageSelected : token },
    axios: { __esModule: true, default: axios }, '@/stores/toast': { useToastStore: () => ({ error() {}, warning() {} }) },
    '@/utils/daily-feedback': { currentFeedbackTrace: () => null, recordClientFailure() {} },
    '@/utils/request-diagnostics': { requestOperation: () => 'settings' }, '@/utils/safe-redirect': { resolveSafeRedirect: () => '' },
  })[name], 'api/index.ts').default;
  let release, waiting;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { waiting = resolve; });
  if (delay) api.interceptors.request.use(async config => { if (config.method === 'post') { waiting(); await gate; } return config; });
  api.defaults.adapter = async config => {
    configs.push(config);
    if (config.method === 'post') writes.push({ account: config.headers['x-account-id'], body: JSON.parse(config.data) });
    return { status: 200, statusText: 'OK', headers: {}, config, data: { ok: true, data: {} } };
  };
  const policy = evaluateModule(fs.readFileSync(path.join(WEB, 'src/utils/request-policy.ts'), 'utf8'), () => undefined, 'request-policy.ts');
  const mod = evaluateModule(fs.readFileSync(path.join(WEB, 'src/stores/setting.ts'), 'utf8'), name => ({
    pinia, vue, '@/api': { __esModule: true, default: api }, '@/stores/account': { useAccountStore: () => ({ currentAccountId: selected }) },
    '@/utils/request-policy': policy,
  })[name], 'setting.ts');
  return { api, token, store: mod.useSettingStore(pinia.createPinia()), selected, storageSelected, writes, configs, release, entered };
}
test('actual Axios shared interceptor cannot retarget a settings write after account switch before dispatch', async () => {
  const f = fixture(); const pending = f.store.saveSettings('synthetic-A', { requestPolicy: { enabled: false, total60s: 80, friend60s: 40, method60s: 30 } });
  await f.entered; f.selected.value = 'synthetic-B'; f.storageSelected.value = 'synthetic-B'; f.release();
  await assert.rejects(pending, /账号或设置页面已变化/);
  assert.equal(f.writes.length, 0); assert.equal(f.configs.length, 0);
});
test('saved policy is frozen at click and final account pin survives an overriding shared interceptor', async () => {
  const f = fixture(); const draft = { requestPolicy: { enabled: false, total60s: 120, friend60s: 50, method60s: 30, rosterBonusPer100: 60 } };
  const pending = f.store.saveSettings('synthetic-A', draft); await f.entered;
  draft.requestPolicy.enabled = true; draft.requestPolicy.friend60s = 999; draft.requestPolicy.rosterBonusPer100 = 0;
  f.storageSelected.value = 'synthetic-B'; f.release(); await pending;
  assert.equal(f.writes.length, 1); assert.equal(f.writes[0].account, 'synthetic-A');
  assert.equal(f.writes[0].body.requestPolicy.enabled, false); assert.equal(f.writes[0].body.requestPolicy.friend60s, 50);
  assert.equal(f.writes[0].body.requestPolicy.rosterBonusPer100, 60);
});

test('共用请求拦截器在切号后仍尊重明确目标，不区分账号头大小写', async () => {
  for (const header of ['x-account-id', 'X-Account-Id']) {
    const f = fixture();
    const request = f.api.post('/api/fixture-write', {}, { headers: { [header]: 'synthetic-A' } });
    await f.entered;
    f.storageSelected.value = 'synthetic-B';
    f.release();
    await request;
    assert.equal(f.configs[0].headers.get('x-account-id'), 'synthetic-A');
    await f.api.get('/api/fixture-read', { headers: { [header]: 'synthetic-A' } });
    assert.equal(f.configs[1].headers.get('x-account-id'), 'synthetic-A');
    await f.api.get('/api/fixture-default');
    assert.equal(f.configs[2].headers.get('x-account-id'), 'synthetic-B');
  }
});

test('未指定目标时在发起请求时绑定当时的账号和面板会话', async () => {
  const f = fixture({ delay: false });
  const request = f.api.post('/api/fixture-write', {});
  f.storageSelected.value = 'synthetic-B';
  f.token.value = 'different-authorization';
  await request;
  assert.equal(f.configs[0].headers.get('x-account-id'), 'synthetic-A');
  assert.equal(f.configs[0].headers.get('x-admin-token'), 'synthetic-authorization');
});

test('下线提醒保存和测试在发送前切号均取消，不把旧凭据带到新账号', async () => {
  for (const probe of [true, false]) {
    const f = fixture();
    Object.assign(f.store.settings, { offlineAccountId: 'synthetic-A', offlineLoadedFor: 'synthetic-A' });
    const pending = f.store.saveOfflineConfig({
      scope: 'account', accountId: 'synthetic-A', channel: 'smtp', title: '账号离线',
    }, probe);
    await f.entered;
    f.selected.value = 'synthetic-B';
    f.storageSelected.value = 'synthetic-B';
    f.release();
    await assert.rejects(pending, /所选账号已变化/);
    assert.equal(f.writes.length, 0);
  }
});

test('恢复默认只发范围和原账号，不回传默认提醒中的凭据', async () => {
  const f = fixture({ delay: false });
  Object.assign(f.store.settings, { offlineAccountId: 'synthetic-A', offlineLoadedFor: 'synthetic-A' });
  const result = await f.store.saveOfflineConfig({
    scope: 'inherit', accountId: 'synthetic-A', channel: 'smtp', smtpPass: 'unused',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(f.writes, [{ account: 'synthetic-A', body: { accountId: 'synthetic-A', scope: 'inherit' } }]);
});

test('微信提醒只有完整读取后才可写，保存期间屏蔽重复保存和试发，残缺回执必须重新读取', async () => {
  const alerts = [];
  const writes = [];
  let reply;
  let resolveWrite;
  const api = {
    async get() { return { data: reply }; },
    post(url, body) {
      writes.push([url, JSON.parse(JSON.stringify(body))]);
      return new Promise(resolve => { resolveWrite = data => resolve({ data }); });
    },
  };
  const filename = path.join(WEB, 'src/composables/settings/useWxLoginReminder.ts');
  const mod = evaluateModule(fs.readFileSync(filename, 'utf8'), name => ({
    vue, '@/api': { __esModule: true, default: api },
  })[name], filename);
  const controls = mod.useWxLoginReminder((message, type) => alerts.push({ message, type }), () => []);
  const source = { ...controls.reminderConfig.value, enabled: true, advanceMinutes: 35 };
  for (const data of [{ ok: false }, { ok: true, config: {} }, { ok: true, config: { ...source, enabled: 'false' } }]) {
    reply = data;
    await controls.fetchReminderConfig();
    await controls.handleSaveReminder();
    await controls.handleTestReminder();
    assert.equal(controls.configReady.value, false);
    assert.equal(writes.length, 0);
  }
  reply = { ok: true, config: source };
  await controls.fetchReminderConfig();
  assert.equal(controls.configReady.value, true);
  controls.reminderConfig.value.advanceMinutes = 40;
  const pending = controls.handleSaveReminder();
  assert.equal(controls.configSaving.value, true);
  await controls.handleSaveReminder();
  await controls.handleTestReminder();
  await controls.fetchReminderConfig();
  assert.equal(controls.reminderConfig.value.advanceMinutes, 40);
  assert.deepEqual(writes, [['/api/user/wx-login-reminder/config', { ...source, advanceMinutes: 40 }]]);
  resolveWrite({ ok: true, config: { enabled: true } });
  await pending;
  assert.equal(controls.configReady.value, false);
  assert.equal(alerts.at(-1).type, 'danger');
  await controls.handleSaveReminder();
  assert.equal(writes.length, 1);
  await controls.fetchReminderConfig();
  const confirmed = controls.handleSaveReminder();
  resolveWrite({ ok: true, config: source });
  await confirmed;
  assert.equal(alerts.at(-1).type, 'primary');
  assert.equal(controls.configReady.value, true);
});
