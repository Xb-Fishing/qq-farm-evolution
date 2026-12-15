const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-default-plan-'));
process.env.FARM_DATA_DIR = dataDir;

const store = require('../src/models/store');

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('default plans keep only strategy and automation fields', () => {
  const plan = store.setUserDefaultAccountPlan('alice', {
    plantingStrategy: 'max_profit',
    bagSeedLandRule: { enabled: true, landTypes: ['blue', 'purple'], fillEmpty: false },
    automation: { farm: true, friend: true },
    intervals: { farmMin: 7, farmMax: 9 },
    friendBlacklist: [10001],
    knownFriendGids: [10002],
    goldenBugKeepCount: 5,
    goldenBugRoundLimit: 12,
    offlineReminder: { smtpPass: 'secret' },
  });

  assert.equal(plan.exists, true);
  assert.equal(plan.enabled, true);
  assert.equal(plan.config.plantingStrategy, 'max_profit');
  assert.deepEqual(plan.config.bagSeedLandRule, { enabled: true, landTypes: ['blue', 'purple'], fillEmpty: false });
  assert.equal(plan.config.automation.farm, true);
  assert.equal(plan.config.intervals.farmMin, 7);
  assert.equal(plan.config.goldenBugKeepCount, 5);
  assert.equal(plan.config.goldenBugRoundLimit, 12);
  assert.equal('friendBlacklist' in plan.config, false);
  assert.equal('knownFriendGids' in plan.config, false);
  assert.equal('offlineReminder' in plan.config, false);
});

test('new accounts inherit an enabled user default plan', () => {
  const accounts = store.addOrUpdateAccount({
    name: 'Alice farm',
    username: 'alice',
    code: 'code-1',
  });
  const created = accounts.accounts.at(-1);
  const config = store.getConfigSnapshot(created.id);

  assert.equal(config.plantingStrategy, 'max_profit');
  assert.equal(config.automation.farm, true);
  assert.equal(config.intervals.farmMin, 7);
  assert.deepEqual(config.bagSeedLandRule, { enabled: true, landTypes: ['blue', 'purple'], fillEmpty: false });
  assert.equal(config.goldenBugKeepCount, 5);
  assert.equal(config.goldenBugRoundLimit, 12);
});

test('saving an existing default plan overwrites it on disk', () => {
  const before = store.getUserDefaultAccountPlan('alice');
  const saved = store.setUserDefaultAccountPlan('alice', {
    ...before.config,
    plantingStrategy: 'level',
    automation: { ...before.config.automation, farm: false, task: true },
  });

  const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
  assert.equal(saved.config.plantingStrategy, 'level');
  assert.equal(saved.config.automation.farm, false);
  assert.equal(saved.config.automation.task, true);
  assert.equal(persisted.userDefaultAccountPlans.alice.config.plantingStrategy, 'level');
  assert.equal(persisted.userDefaultAccountPlans.alice.config.automation.farm, false);
  assert.equal(persisted.userDefaultAccountPlans.alice.config.automation.task, true);
});

test('default plans retain kickout relogin settings when saved, read and applied', () => {
  const username = 'relogin-plan';
  const accounts = store.addOrUpdateAccount({ name: 'Existing farm', username, code: 'relogin-existing' });
  const existingId = accounts.accounts.at(-1).id;
  const configs = [
    { delayMinutes: 5, validUntil: '', maxAttempts: 0 },
    { delayMinutes: 5, validUntil: '2099-12-31T23:59', maxAttempts: 23 },
    { delayMinutes: 0, validUntil: '', maxAttempts: 0 },
  ];

  for (const [index, kickoutRelogin] of configs.entries()) {
    const saved = store.setUserDefaultAccountPlan(username, { kickoutRelogin });
    assert.deepEqual(saved.config.kickoutRelogin, kickoutRelogin);
    assert.deepEqual(store.getUserDefaultAccountPlan(username).config.kickoutRelogin, kickoutRelogin);

    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
    assert.deepEqual(persisted.userDefaultAccountPlans[username].config.kickoutRelogin, kickoutRelogin);
    assert.deepEqual(store.applyUserDefaultAccountPlan(username, existingId).kickoutRelogin, kickoutRelogin);

    const updated = store.addOrUpdateAccount({ name: `New farm ${index}`, username, code: `relogin-new-${index}` });
    assert.deepEqual(store.getConfigSnapshot(updated.accounts.at(-1).id).kickoutRelogin, kickoutRelogin);
  }
});

test('a plan without a reconnect option preserves per-account recovery settings', () => {
  const username = 'legacy-relogin-plan';
  const original = store.getConfigSnapshot().kickoutRelogin;
  const fallback = { delayMinutes: 12, validUntil: '', maxAttempts: 0 };
  try {
    store.applyConfigSnapshot({ kickoutRelogin: fallback }, { persist: false });
    store.setUserDefaultAccountPlan(username, { plantingStrategy: 'max_profit' });
    assert.equal(store.getUserDefaultAccountPlan(username).config.kickoutRelogin, undefined);
    const id = store.addOrUpdateAccount({ name: 'Legacy example', username, code: 'legacy-relogin-fixture' }).accounts.at(-1).id;
    assert.deepEqual(store.getConfigSnapshot(id).kickoutRelogin, fallback);
    const accountSetting = { delayMinutes: 31, validUntil: '2099-12-31T23:59', maxAttempts: 0 };
    store.applyConfigSnapshot({ kickoutRelogin: accountSetting }, { accountId: id });
    assert.deepEqual(store.applyUserDefaultAccountPlan(username, id).kickoutRelogin, accountSetting);
    for (const kickoutRelogin of [null, [], {}]) {
      assert.equal(store.setUserDefaultAccountPlan(username, { kickoutRelogin }).config.kickoutRelogin, undefined);
      assert.deepEqual(store.applyUserDefaultAccountPlan(username, id).kickoutRelogin, accountSetting);
    }
  } finally {
    store.applyConfigSnapshot({ kickoutRelogin: original }, { persist: false });
  }
});

test('resetting a default plan removes its reconnect override', () => {
  const { registerAdminSettingsRoutes } = require('../src/controllers/admin-settings-routes');
  const username = 'reset-relogin-plan';
  const defaults = store.getUserDefaultAccountPlan(username).config;
  assert.equal(Object.hasOwn(defaults, 'kickoutRelogin'), false);
  const { accounts } = store.addOrUpdateAccount({ name: 'Synthetic farm', username, code: 'reset-relogin-fixture' });
  const accountId = accounts.at(-1).id;
  const accountSetting = { delayMinutes: 31, validUntil: '2099-12-31T23:59', maxAttempts: 0 };
  store.applyConfigSnapshot({ kickoutRelogin: accountSetting }, { accountId });
  store.setUserDefaultAccountPlan(username, { kickoutRelogin: { delayMinutes: 12 } }, { enabled: false });

  const routes = new Map();
  const app = { get() {}, put() {}, post(url, handler) { routes.set(url, handler); } };
  registerAdminSettingsRoutes({ app, store });
  const reset = routes.get('/api/settings/default-plan/reset');
  let response;
  reset({ currentUser: { username } }, { json(data) { response = data; } });
  assert.equal(response.ok, true);
  assert.equal(response.data.enabled, false);
  assert.deepEqual(response.data.config, defaults);
  assert.deepEqual(store.applyUserDefaultAccountPlan(username, accountId).kickoutRelogin, accountSetting);
});

test('disabled plans do not change new account defaults', () => {
  store.setUserDefaultAccountPlan('bob', {
    plantingStrategy: 'max_profit',
    automation: { farm: true },
  }, { enabled: false });

  const accounts = store.addOrUpdateAccount({
    name: 'Bob farm',
    username: 'bob',
    code: 'code-2',
  });
  const created = accounts.accounts.at(-1);
  const config = store.getConfigSnapshot(created.id);
  const defaults = store.getDefaultAccountConfig();

  assert.equal(config.plantingStrategy, defaults.plantingStrategy);
  assert.equal(config.automation.farm, defaults.automation.farm);
});

test('ended activity automation keys are discarded from account configuration', () => {
  const account = store.getAccountsByUser('alice').accounts[0];
  const endedKeys = [
    'qingmei_seed_claim',
    'qingmei_wine_brew',
    'qixi_dew_use',
    'qixi_bridge_build',
    'qixi_sachet_gift',
    'qixi_friend_priority',
  ];

  const config = store.applyConfigSnapshot({
    automation: {
      qingmei_seed_claim: true,
      qingmei_wine_brew: true,
      qixi_dew_use: true,
      qixi_bridge_build: true,
      qixi_sachet_gift: true,
      qixi_friend_priority: [12345],
    },
  }, { accountId: account.id, persist: false });

  for (const key of endedKeys) {
    assert.equal(key in config.automation, false, `${key} should no longer reach the worker`);
  }
});

test('a saved plan can be applied to an existing account', () => {
  store.setUserDefaultAccountPlan('bob', {
    plantingStrategy: 'level',
    automation: { task: true },
  });
  const account = store.getAccountsByUser('bob').accounts[0];
  const config = store.applyUserDefaultAccountPlan('bob', account.id);

  assert.equal(config.plantingStrategy, 'level');
  assert.equal(config.automation.task, true);
});

test('fruit sale scope defaults to ordinary and persists strict choices independently of the switch', () => {
  const legacy = store.addOrUpdateAccount({ name: 'Legacy sale', username: 'legacy-scope', code: 'scope-legacy' }).accounts.at(-1);
  const fresh = store.addOrUpdateAccount({ name: 'Fresh sale', username: 'fresh-scope', code: 'scope-fresh' }).accounts.at(-1);
  assert.equal(store.getAutomation(fresh.id).sell, false);
  assert.equal(store.getSellFruitScope(fresh.id), 'normal');
  store.applyConfigSnapshot({ automation: { sell: true } }, { accountId: legacy.id });
  assert.equal(store.getAutomation(legacy.id).sell, true);
  assert.equal(store.getSellFruitScope(legacy.id), 'normal');
  for (const scope of ['normal', 'golden', 'both']) {
    store.applyConfigSnapshot({ automation: { sell_fruit_scope: scope } }, { accountId: legacy.id });
    store.applyConfigSnapshot({ automation: { harvest: true } }, { accountId: legacy.id });
    assert.equal(store.getSellFruitScope(legacy.id), scope);
    assert.equal(store.getSellFruitScope(fresh.id), 'normal');
  }
  for (const scope of [null, 1, true, [], { value: 'both' }, 'GOLDEN', ' golden ']) {
    store.applyConfigSnapshot({ automation: { sell_fruit_scope: 'golden' } }, { accountId: legacy.id });
    assert.equal(store.applyConfigSnapshot({ automation: { sell_fruit_scope: scope } }, { accountId: legacy.id }).automation.sell_fruit_scope, 'normal');
  }
  const saved = store.setUserDefaultAccountPlan('fruit-scope-plan', { automation: { sell: true, sell_fruit_scope: 'golden' } });
  assert.equal(saved.config.automation.sell_fruit_scope, 'golden');
  store.applyUserDefaultAccountPlan('fruit-scope-plan', fresh.id);
  assert.equal(store.getSellFruitScope(fresh.id), 'golden');
  store.setUserDefaultAccountPlan('legacy-scope-plan', { automation: { sell: true } });
  store.applyUserDefaultAccountPlan('legacy-scope-plan', fresh.id);
  assert.equal(store.getAutomation(fresh.id).sell, true);
  assert.equal(store.getSellFruitScope(fresh.id), 'normal');
});

test('new accounts inherit a saved scope and failed plan application preserves the previous authorization', () => {
  const user = 'fruit-scope-inheritance';
  store.setUserDefaultAccountPlan(user, { automation: { sell: true, sell_fruit_scope: 'both' } });
  const account = store.addOrUpdateAccount({ name: 'Inherited fruit sale', username: user, code: 'scope-new' }).accounts.at(-1);
  assert.deepEqual([store.isAutomationOn('sell', account.id), store.getSellFruitScope(account.id)], [true, 'both']);
  store.setUserDefaultAccountPlan(user, { automation: { sell: false, sell_fruit_scope: 'golden' } });
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    assert.equal(path.dirname(path.resolve(to)), fs.realpathSync(dataDir));
    throw new Error('synthetic plan apply write failure');
  };
  try {
    assert.throws(() => store.applyUserDefaultAccountPlan(user, account.id), /synthetic plan apply write failure/);
    assert.deepEqual([store.isAutomationOn('sell', account.id), store.getSellFruitScope(account.id)], [true, 'both']);
  } finally { fs.renameSync = rename; }
});

test('种子跳过名单在默认方案保存、读取和应用后均保留', () => {
  const username = 'default-seed-skip';
  const account = store.addOrUpdateAccount({ name: '种植方案', username, code: 'fixture-seed-skip' }).accounts.at(-1);
  store.setUserDefaultAccountPlan(username, { bagSeedSkip: [26084, 29003] });
  assert.deepEqual(store.getUserDefaultAccountPlan(username).config.bagSeedSkip, [26084, 29003]);
  store.applyUserDefaultAccountPlan(username, account.id);
  assert.deepEqual(store.getBagSeedSkip(account.id), [26084, 29003]);
});
