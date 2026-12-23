'use strict';
// Real DefaultPlan / Strategy / Timing / Automation / UI SFCs; only the API is replaced.
// The existing helper creates an independent FARM_DATA_DIR before loading dependencies,
// checks the write boundary, fingerprints candidate sources, and removes its fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalDataDir = process.env.FARM_DATA_DIR;
const documentListeners = new Set();
globalThis.document = {
  createElement: () => ({ innerHTML: '', content: null }),
  addEventListener: (_event, listener) => documentListeners.add(listener),
  removeEventListener: (_event, listener) => documentListeners.delete(listener),
};
const h = require('./activity-availability.test');
const { WEB, vue, compileSfcModule, render, makeNode, textOf, findAll, buttonsOf, click, flush } = h;
assert.ok(h.isInsideOrEqualDir(fs.realpathSync(h.privateDir), fs.realpathSync(os.tmpdir())));
assert.equal(process.env.FARM_DATA_DIR, h.privateDir);

test.after(() => {
  assert.equal(documentListeners.size, 0, 'all real BaseSelect document listeners must be released');
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
  if (originalDataDir === undefined) delete process.env.FARM_DATA_DIR;
  else process.env.FARM_DATA_DIR = originalDataDir;
});

const clone = value => JSON.parse(JSON.stringify(value));
const endpoint = '/api/settings/default-plan';
const seeds = [
  { seedId: 101, name: 'Synthetic seed A', count: 2, requiredLevel: 1, plantSize: 1 },
  { seedId: 202, name: 'Synthetic seed B', count: 3, requiredLevel: 2, plantSize: 2 },
];

function completeConfig(quietEnabled = false) {
  return {
    plantingStrategy: 'bag_priority', preferredSeedId: 101, prioritize2x2Crops: false,
    bagSeedPriority: [101, 202], bagSeedKnownIds: [101, 202], bagSeedFallbackStrategy: 'level',
    stealDelaySeconds: 1, plantOrderRandom: false, plantDelaySeconds: 2,
    intervals: { farmMin: 8, farmMax: 12, helpMin: 30, helpMax: 35, stealMin: 25, stealMax: 30 },
    friendQuietHours: {
      enabled: quietEnabled, start: '23:00', end: '07:00', minSleepMinutes: 1,
      maxSleepMinutes: 120, wakeBeforeMinutes: 66, watchlistWakeBeforeMinutes: 122,
      pauseUntil: '', idleProtectionEnabled: false,
    },
    automation: {
      farm: false, harvest: false, plant: false, task: false, sell: false, friend: false,
      farm_push: false, land_upgrade: false, friend_steal: false, friend_help: false,
      friend_bad: false, friend_golden_bug: false, friend_help_exp_limit: false,
      golden_bug_clear: true, fertilizer_gift: false, fertilizer_buy_organic: true,
      fertilizer_buy_normal: false, mystery_shop_auto_buy: false, mystery_shop_allow_gold: true,
      mystery_shop_allow_coupon: false, mystery_shop_allow_gold_bean: false,
      fertilizer: 'none', skip_own_weed_bug: false, fertilizer_multi_season: false,
      fertilizer_land_types: ['purple', 'gold', 'black', 'red', 'normal'], fertilizer_smart_seconds: 300,
    },
    autoAcceptFriendMinLevel: 0, kickoutRelogin: { delayMinutes: 0, validUntil: '' },
    fertilizerBuyOrganicCount: 2, fertilizerBuyOrganicThresholdHours: 10,
    fertilizerBuyNormalCount: 3, fertilizerBuyNormalThresholdHours: 11,
    fertilizerBuyCheckIntervalMinutes: 60, goldenBugKeepCount: 0, goldenBugRoundLimit: 24,
    autoCodeRefresh: { enabled: false, intervalMinutes: 60 },
    compatibilityPayload: { revision: 7, values: ['synthetic passthrough'] },
  };
}

async function mountPage(t, config = completeConfig(), { historical = false, planUser } = {}) {
  const calls = [];
  const notifications = [];
  const store = planUser ? require('../src/models/store') : null;
  let stored = store
    ? store.setUserDefaultAccountPlan(planUser, config)
    : { exists: true, enabled: true, updatedAt: 1, config: clone(config) };
  const api = {
    failure: null,
    async get(url) {
      if (url === '/api/activity/milk-tea/seed-catalog') return { data: { ok: true, seeds: [{id:20525,name:'森野甜莓种子'},{id:21435,name:'森野柿子种子'}] } };
      assert.equal(url, endpoint, 'no production or unrelated API calls');
      calls.push({ method: 'get', url });
      return { data: { ok: true, data: store ? store.getUserDefaultAccountPlan(planUser) : clone(stored) } };
    },
    async put(url, body) {
      assert.equal(url, endpoint, 'no production or unrelated API calls');
      calls.push({ method: 'put', url, body: clone(body) });
      if (api.failure === 'throw') throw new Error('synthetic transport failure');
      if (api.failure === 'response')
        return { data: { ok: false, error: 'synthetic rejected save', data: clone(stored) } };
      stored = store
        ? store.setUserDefaultAccountPlan(planUser, body.config, { enabled: body.enabled })
        : { exists: true, enabled: body.enabled, updatedAt: stored.updatedAt + 1, config: clone(body.config) };
      return { data: { ok: true, data: clone(stored) } };
    },
  };
  const Page = compileSfcModule(path.join(WEB, 'src/components/settings/DefaultPlanSettingsTab.vue'), spec => {
    if (historical && /AutomationSettingsTab\.vue$/.test(spec)) return { __esModule: true, default: loadHistoricalAutomation(child => child === '@/api' ? { __esModule: true, default: api } : child === 'vue' ? vue : undefined) };
    // Only browser CSS transition hooks are replaced; real modal template and handlers remain.
    if (spec === 'vue') return { ...vue, Transition: (_props, { slots }) => slots.default?.() };
    if (spec === '@/api') return { __esModule: true, default: api };
    return undefined;
  });
  const page = { root: null, api, calls, notifications };
  function unmount() {
    if (page.root) render(null, page.root);
    page.root = null;
  }
  function mount() {
    page.root = makeNode('root');
    render(vue.h(Page, {
      currentAccountId: 'synthetic-offline-account', currentAccountName: 'Synthetic account',
      plantingStrategyOptions: [{ label: 'Synthetic bag strategy', value: 'bag_priority' }],
      preferredSeedOptions: seeds.map(seed => ({ label: seed.name, value: seed.seedId })),
      bagFallbackStrategyOptions: [{ label: 'Synthetic level fallback', value: 'level' }],
      bagSeeds: clone(seeds), bagSeedsLoading: false, bagSeedsError: null,
      fertilizerLandTypeOptions: [], fertilizerOptions: [{ label: 'Synthetic no fertilizer', value: 'none' }],
      onNotify: (...args) => notifications.push(args),
    }), page.root);
  }
  page.reload = async () => { unmount(); mount(); await flush(); };
  t.after(() => { unmount(); assert.equal(documentListeners.size, 0); });
  mount();
  await flush();
  assert.equal(calls.length, 1);
  assert.match(textOf(page.root), /默认策略/);
  return page;
}

function button(root, label) {
  const found = buttonsOf(root).find(node => textOf(node).trim() === label);
  assert.ok(found, `missing real button: ${label}`);
  return found;
}

function input(root, label) {
  const direct = findAll(root, node => node.tag === 'input' && node.props['aria-label'] === label)[0]; if (direct) return direct;
  const found = findAll(root, node => node.tag === 'label' && textOf(node).trim() === label)[0];
  assert.ok(found, `missing real control label: ${label}`);
  const children = findAll(found, node => node.tag === 'input');
  const control = children[0] || findAll(found.parent, node => node.tag === 'input')[0];
  assert.ok(control, `missing real input: ${label}`);
  return control;
}

async function setSwitch(page, label, value) {
  const checkbox = input(page.root, label);
  assert.equal(checkbox.props.type, 'checkbox');
  // Drive the real checkbox's model handler through BaseSwitch and both parent models.
  if (checkbox.props['onUpdate:modelValue']) checkbox.props['onUpdate:modelValue'](value); else checkbox.props.onChange({target:{checked:value}});
  await flush();
  assert.equal(input(page.root, label).props.checked ?? input(page.root, label).checked, value, 'real checkbox must reflect the emitted value');
}

test('dedicated milk rewards switch saves and remounts without enabling ordinary tasks', async t => {
  const config = completeConfig();
  config.automation.milk_tea_auto_rewards = false;
  const page = await mountPage(t, config, { historical: true });
  click(button(page.root, '自动控制')); await vue.nextTick();
  await setSwitch(page, '奶茶自动领奖（满额收银、快乐值）', true);
  const saved = await save(page);
  assert.equal(saved.automation.milk_tea_auto_rewards, true);
  assert.equal(saved.automation.task, false);
  await page.reload();
  click(button(page.root, '自动控制')); await vue.nextTick();
  assert.equal(input(page.root, '奶茶自动领奖（满额收银、快乐值）').checked, true);
  assert.equal(input(page.root, '自动做任务').checked, false);
  await setSwitch(page, '奶茶自动领奖（满额收银、快乐值）', false);
  assert.equal((await save(page)).automation.milk_tea_auto_rewards, false);
});

async function setInput(page, label, value) {
  const control = input(page.root, label);
  assert.equal(typeof control.props.onInput, 'function');
  control.props.onInput({ target: { value: String(value) } });
  await vue.nextTick();
}

async function save(page) {
  click(button(page.root, '保存默认方案'));
  await flush();
  return page.calls.filter(call => call.method === 'put').at(-1).body.config;
}

async function section(page, name) {
  click(button(page.root, name));
  await vue.nextTick();
}

test('the default plan saves a reconnect delay only while opted in', async t => {
  const config = completeConfig();
  delete config.kickoutRelogin;
  const page = await mountPage(t, config, { planUser: 'synthetic-relogin-plan' });
  const label = '将重登延迟纳入默认方案';
  assert.equal(Object.hasOwn(await save(page), 'kickoutRelogin'), false);
  await section(page, '自动控制');
  assert.equal(input(page.root, label).checked, false);
  assert.doesNotMatch(textOf(page.root), /重登延迟 \(分钟\)/);
  await setSwitch(page, label, true);
  await setInput(page, '重登延迟 (分钟)', 17);
  assert.deepEqual((await save(page)).kickoutRelogin, { delayMinutes: 17, validUntil: '', maxAttempts: 0 });
  await page.reload();
  await section(page, '自动控制');
  assert.equal(input(page.root, label).checked, true);
  assert.equal(input(page.root, '重登延迟 (分钟)').props.value, 17);
  await setSwitch(page, label, false);
  assert.equal(Object.hasOwn(await save(page), 'kickoutRelogin'), false);
  await page.reload();
  await section(page, '自动控制');
  assert.equal(input(page.root, label).checked, false);
});

for (const initial of [false, true]) {
  test(`real quiet switch ${initial} -> ${!initial} survives payload, response, repeated save and reload`, async (t) => {
    const page = await mountPage(t, completeConfig(initial));
    assert.equal(input(page.root, '启用静默时段').checked, initial);
    await setSwitch(page, '启用静默时段', !initial);
    for (let attempt = 0; attempt < 2; attempt++) {
      const saved = await save(page);
      assert.equal(saved.friendQuietHours.enabled, !initial, 'PUT must use the edited strategy draft');
      assert.equal(input(page.root, '启用静默时段').checked, !initial, 'response must retain the edit');
    }
    assert.deepEqual(page.notifications, [['默认方案已保存'], ['默认方案已保存']]);
    await page.reload();
    assert.equal(input(page.root, '启用静默时段').checked, !initial);
    for (const time of findAll(page.root, node => node.tag === 'input' && node.props.type === 'time'))
      assert.equal(time.props.disabled, initial);
  });
}

test('real quiet controls retain the complete edited group after save and reload', async (t) => {
  const page = await mountPage(t);
  assert.doesNotMatch(textOf(page.root), /重点好友盯梢窗口/);
  assert.match(textOf(page.root), /不再进行施肥趋势追踪/);
  await setSwitch(page, '启用静默时段', true);
  await setSwitch(page, '重点防护', true);
  const times = findAll(page.root, node => node.tag === 'input' && node.props.type === 'time');
  assert.equal(times.length, 2);
  times[0].props['onUpdate:modelValue']('22:15');
  times[1].props['onUpdate:modelValue']('06:45');
  for (const [label, value] of [
    ['每次最短休息（分钟）', 9], ['每次最长休息（分钟）', 90],
    ['普通好友盯梢窗口 (分钟)', 55],
  ]) await setInput(page, label, value);
  const expected = {
    enabled: true, start: '22:15', end: '06:45', minSleepMinutes: 9, maxSleepMinutes: 90,
    wakeBeforeMinutes: 55, watchlistWakeBeforeMinutes: 122, pauseUntil: '', idleProtectionEnabled: true,
  };
  assert.deepEqual((await save(page)).friendQuietHours, expected);
  await page.reload();
  assert.equal(input(page.root, '每次最短休息（分钟）').props.value, 9);
  assert.equal(input(page.root, '重点防护').checked, true);
  assert.deepEqual((await save(page)).friendQuietHours, expected, 'all fields survive a fresh GET');
});

test('default plan retains selected grades and shortage behavior across reload', async t => {
  const page = await mountPage(t, completeConfig());
  await setSwitch(page, '优先列表中的单格种子仅种在所选土地', true);
  const purple = input(page.root, '紫晶');
  purple.props['onUpdate:modelValue'](['blue', 'purple']);
  await flush();
  await setSwitch(page, '列表种子用完后，按当前策略补种所选土地', true);
  const rule = { enabled: true, landTypes: ['blue', 'purple'], fillEmpty: true };
  assert.deepEqual((await save(page)).bagSeedLandRule, rule);
  await page.reload();
  assert.deepEqual((await save(page)).bagSeedLandRule, rule);
});

test('both real sections save their current fields while retaining compatibility config', async (t) => {
  const initial = completeConfig();
  const page = await mountPage(t, initial);
  await setSwitch(page, '启用静默时段', true);
  await setSwitch(page, '优先种植 2×2 作物', true);
  await setInput(page, '种植延迟 (秒)', 7);
  await setInput(page, '偷菜延迟 (秒)', 1200);
  await setSwitch(page, '只剩跳过的种子时，到商店补种', true);
  await setInput(page, '农场巡查最小 (秒)', 10);
  const downArrow = findAll(page.root, node => String(node.props.class || '').includes('i-carbon-arrow-down'))[0];
  assert.ok(downArrow, 'real seed ordering control');
  click(downArrow.parent);
  await section(page, '自动控制');
  await setSwitch(page, '农场巡查（浇水/除草/除虫）', true);
  await setSwitch(page, '自动好友互动', true);
  await setSwitch(page, '自动放黄金虫', true);
  await setSwitch(page, '启用', true);
  await setInput(page, '购买数量', 8);
  await setInput(page, '检测间隔 (分钟)', 17);
  await setInput(page, '重登延迟 (分钟)', 12);
  await setInput(page, '黄金虫保留数量', 5);
  await setInput(page, '自动通过好友最低等级', 15);
  await setInput(page, '断线重试(分钟)', 45);
  const saved = await save(page);
  assert.equal(saved.friendQuietHours.enabled, true);
  assert.equal(saved.prioritize2x2Crops, true);
  assert.equal(saved.plantDelaySeconds, 7);
  assert.equal(saved.stealDelaySeconds, 1200);
  assert.equal(saved.shopWhenBagSeedsSkipped, true);
  assert.equal(saved.intervals.farmMin, 10);
  assert.deepEqual(saved.bagSeedPriority, [202, 101]);
  assert.equal(saved.automation.farm, true);
  assert.equal(saved.fertilizerBuyOrganicCount, 8);
  assert.equal(saved.fertilizerBuyCheckIntervalMinutes, 17);
  assert.equal(saved.kickoutRelogin.delayMinutes, 12);
  assert.equal(saved.goldenBugKeepCount, 5);
  assert.equal(saved.autoAcceptFriendMinLevel, 15);
  assert.deepEqual(saved.autoCodeRefresh, { enabled: true, intervalMinutes: 45 });
  assert.deepEqual(saved.compatibilityPayload, initial.compatibilityPayload);
  assert.deepEqual(saved.bagSeedKnownIds, initial.bagSeedKnownIds);
  await page.reload();
  assert.equal(input(page.root, '启用静默时段').checked, true);
  assert.equal(input(page.root, '种植延迟 (秒)').props.value, 7);
  assert.equal(input(page.root, '偷菜延迟 (秒)').props.value, 1200);
  assert.equal(input(page.root, '只剩跳过的种子时，到商店补种').checked, true);
  await section(page, '自动控制');
  assert.equal(input(page.root, '农场巡查（浇水/除草/除虫）').checked, true);
  assert.equal(input(page.root, '购买数量').props.value, 8);
  assert.deepEqual(await save(page), saved, 'a fresh response must preserve both groups and passthrough fields');
});

for (const failure of ['response', 'throw']) {
  test(`failed save (${failure}) keeps the edited controls and never reports or applies success`, async (t) => {
    const page = await mountPage(t);
    await setSwitch(page, '启用静默时段', true);
    page.api.failure = failure;
    assert.equal((await save(page)).friendQuietHours.enabled, true);
    assert.equal(input(page.root, '启用静默时段').checked, true, 'old failed response must not replace the draft');
    assert.equal(page.notifications.length, 1);
    assert.match(page.notifications[0][0], /synthetic/);
    assert.equal(page.notifications[0][1], 'danger');
    assert.equal(page.calls.filter(call => call.method === 'get').length, 1, 'failed save must not fetch stale config');
    page.api.failure = null;
    assert.equal((await save(page)).friendQuietHours.enabled, true, 'retry must retain the unsaved edit');
    assert.deepEqual(page.notifications[1], ['默认方案已保存']);
  });
}

test('milk seed/work/upgrade preferences and exact budgets survive real default-plan save and remount', async t => {
  const page = await mountPage(t, completeConfig(), { historical: true }); await section(page, '自动控制');
  for (const label of ['自动购买活动种子', '自动班次工作（互动与工资）', '自动升级店铺', '森野甜莓种子']) await setSwitch(page, label, true);
  click(button(page.root, '展开高级预算')); await vue.nextTick();
  await setInput(page, '奶茶券每日上限', '0');
  const saved = await save(page);
  assert.equal(saved.automation.milk_tea_auto_seeds, true); assert.equal(saved.automation.milk_tea_auto_work, true); assert.equal(saved.automation.milk_tea_auto_upgrade, true);
  assert.deepEqual(saved.automation.milk_tea_seed_policy.targetSeedIds, [20525]); assert.equal(saved.automation.milk_tea_seed_policy.ticketDailyLimit, '0');
  assert.equal(saved.automation.task, false);
  await page.reload(); await section(page, '自动控制'); assert.equal(input(page.root, '森野甜莓种子').props.checked, true);
  page.api.failure = 'response'; await save(page); assert.ok(page.notifications.some(row => row[1] === 'danger'));
});

test('historical full milk preset and separate hire budget survive default-plan reload', async t => {
  const config = completeConfig();
  config.automation.milk_tea_seed_policy = { targetSeedIds: [21435], targetStock: 24, coinReserve: '1000000', coinDailyLimit: '180000', ticketReserve: '8000', ticketDailyLimit: '0' };
  config.automation.milk_tea_hire_policy = { durationId: 1, ticketDailyLimit: '80', ticketReserve: '9000' };
  const page = await mountPage(t, config, { historical: true }); await section(page, '自动控制');
  click(button(page.root, '推荐全自动（保留目标与额度）')); await vue.nextTick();
  const saved = await save(page);
  assert.equal(saved.automation.milk_tea_auto_craft, true); assert.equal(saved.automation.milk_tea_auto_hire, true);
  assert.equal(saved.automation.milk_tea_auto_open, true); assert.equal(saved.automation.milk_tea_auto_boost, false);
  assert.equal(saved.automation.milk_tea_hire_policy.ticketDailyLimit, '80'); assert.equal(saved.automation.milk_tea_seed_policy.ticketDailyLimit, '0');
  assert.deepEqual(saved.automation.milk_tea_seed_policy.targetSeedIds, [21435]);
  await page.reload(); await section(page, '自动控制'); assert.equal(input(page.root, '自动雇佣员工').checked, true);
});

test('current default plan saves and reloads ordinary edits with normalized disabled legacy policies', async t => {
  const store = require('../src/models/store');
  const planUser = 'synthetic-legacy-plan';
  const otherUser = 'synthetic-other-plan';
  const otherPlan = store.setUserDefaultAccountPlan(otherUser, completeConfig(true));
  const config = completeConfig();
  config.automation.milk_tea_auto_hire = true;
  config.automation.milk_tea_hire_policy = { durationId: 1, ticketDailyLimit: '-1', ticketReserve: '9000' };
  config.automation.milk_tea_auto_seeds = true;
  config.automation.milk_tea_seed_policy = { targetSeedIds: [20525], targetStock: 24, coinDailyLimit: '-1' };
  const page = await mountPage(t, config, { planUser });
  const initial = store.getUserDefaultAccountPlan(planUser).config.automation;
  const legacy = Object.fromEntries(Object.entries(initial).filter(([key]) => key.startsWith('milk_tea_')));
  assert.equal(legacy.milk_tea_auto_hire, true);
  assert.deepEqual(legacy.milk_tea_hire_policy, { durationId: 0, ticketDailyLimit: '0', ticketReserve: '8000' });
  assert.equal(legacy.milk_tea_auto_seeds, true);
  await section(page, '自动控制');
  assert.doesNotMatch(textOf(page.root), /自动雇佣员工|自动购买活动种子/);
  await setSwitch(page, '自动做任务', true);
  click(button(page.root, '保存默认方案')); await flush();
  assert.deepEqual(page.calls.map(({ method }) => method), ['get', 'put']);
  const sent = page.calls[1].body.config.automation;
  const persisted = store.getUserDefaultAccountPlan(planUser).config.automation;
  assert.equal(sent.task, true);
  for (const [key, value] of Object.entries(legacy)) {
    assert.deepEqual(sent[key], value, key);
    assert.deepEqual(persisted[key], value, key);
  }
  assert.deepEqual(page.notifications, [['默认方案已保存']]);
  await page.reload();
  await section(page, '自动控制');
  assert.equal(input(page.root, '自动做任务').checked, true);
  assert.deepEqual(page.calls.map(({ method }) => method), ['get', 'put', 'get']);
  assert.deepEqual(store.getUserDefaultAccountPlan(otherUser), otherPlan);
});

test('shared timing panel drops dead steal interval inputs and renders maturity scheduling note', async (t) => {
  const config = completeConfig();
  config.intervals.stealMin = 123;
  config.intervals.stealMax = 456;
  const page = await mountPage(t, config);
  assert.doesNotMatch(textOf(page.root), /偷菜巡查最小|偷菜巡查最大/, 'ineffective steal interval inputs must not render');
  assert.match(textOf(page.root), /农场和牧场各自按好友成熟时间检查/);
  assert.match(textOf(page.root), /留空则每次随机等待 5–8 分钟/);
  assert.match(textOf(page.root), /重点好友仍按在线状态和成熟时间检查/);
  for (const label of ['农场巡查最小 (秒)', '农场巡查最大 (秒)', '帮助巡查最小 (秒)', '帮助巡查最大 (秒)', '种植延迟 (秒)', '偷菜延迟 (秒)']) {
    const control = input(page.root, label);
    assert.equal(typeof control.props.onInput, 'function', `real control must stay editable: ${label}`);
  }
});

test('non-default steal intervals survive real load, valid timing edits, save and remount', async (t) => {
  const config = completeConfig();
  config.intervals.stealMin = 123;
  config.intervals.stealMax = 456;
  const page = await mountPage(t, config);
  assert.doesNotMatch(textOf(page.root), /偷菜巡查最小/);
  await setInput(page, '农场巡查最小 (秒)', 11);
  await setInput(page, '帮助巡查最大 (秒)', 44);
  await setInput(page, '未知成熟时间的重新发现间隔（分钟）', 1);
  await setInput(page, '偷菜延迟 (秒)', 9);
  const saved = await save(page);
  assert.equal(saved.intervals.farmMin, 11);
  assert.equal(saved.intervals.helpMax, 44);
  assert.equal(saved.intervals.stealRediscoveryMinutes, 1);
  assert.equal(saved.stealDelaySeconds, 9);
  assert.equal(saved.intervals.stealMin, 123, 'compat stealMin must pass through the real model chain untouched');
  assert.equal(saved.intervals.stealMax, 456, 'compat stealMax must pass through the real model chain untouched');
  await page.reload();
  assert.equal(input(page.root, '农场巡查最小 (秒)').props.value, 11);
  const reloaded = await save(page);
  assert.equal(reloaded.intervals.stealMin, 123);
  assert.equal(reloaded.intervals.stealMax, 456);
  assert.equal(reloaded.intervals.farmMin, 11);
  assert.equal(input(page.root, '未知成熟时间的重新发现间隔（分钟）').props.value, 1);
  await setInput(page, '未知成熟时间的重新发现间隔（分钟）', '');
  assert.equal((await save(page)).intervals.stealRediscoveryMinutes, null);
  await page.reload();
  assert.equal(input(page.root, '未知成熟时间的重新发现间隔（分钟）').props.value, '');
});

test('page load and local timing edits perform zero PUT', async (t) => {
  const config = completeConfig();
  config.intervals.stealMin = 123;
  config.intervals.stealMax = 456;
  const page = await mountPage(t, config);
  assert.equal(page.calls.filter(call => call.method === 'put').length, 0, 'mount must not save');
  await setInput(page, '农场巡查最大 (秒)', 21);
  await setInput(page, '帮助巡查最小 (秒)', 33);
  await setSwitch(page, '启用静默时段', true);
  await flush();
  assert.equal(page.calls.filter(call => call.method === 'put').length, 0, 'local edits must not save');
  assert.equal((await save(page)).intervals.farmMax, 21, 'only an explicit save issues one PUT');
  assert.equal(page.calls.filter(call => call.method === 'put').length, 1, 'explicit save must issue exactly one PUT');
});

for (const failure of ['response', 'throw']) {
  test(`failed save (${failure}) keeps saved compatibility steal intervals after reload`, async (t) => {
    const config = completeConfig();
    config.intervals.stealMin = 123;
    config.intervals.stealMax = 456;
    const page = await mountPage(t, config);
    await setInput(page, '农场巡查最小 (秒)', 13);
    const saved = await save(page);
    assert.equal(saved.intervals.farmMin, 13);
    assert.equal(saved.intervals.stealMin, 123);
    assert.equal(saved.intervals.stealMax, 456);
    page.api.failure = failure;
    await setInput(page, '帮助巡查最小 (秒)', 31);
    await save(page);
    assert.equal(page.notifications.at(-1)[1], 'danger');
    await page.reload();
    page.api.failure = null;
    const retained = await save(page);
    assert.equal(page.notifications.at(-1)[0], '默认方案已保存', 'normal saving must recover after re-entry');
    assert.equal(retained.intervals.stealMin, 123, 'saved compat stealMin survives a failed save and reload');
    assert.equal(retained.intervals.stealMax, 456, 'saved compat stealMax survives a failed save and reload');
    assert.equal(retained.intervals.farmMin, 13);
    assert.equal(retained.intervals.helpMin, 30, 'reloaded draft must come from the stored config, not the unsaved edit');
  });
}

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

test('request thresholds survive mixed draft save and fresh mount; disabling requires explicit risk confirmation', async t => {
  const page = await mountPage(t, completeConfig());
  assert.equal(input(page.root, '每 100 位好友新增请求').props.value, 20);
  await setInput(page, '基础总请求 / 60 秒', 123);
  await setInput(page, '每 100 位好友新增请求', 60);
  await setInput(page, '好友请求 / 60 秒', 41);
  await setInput(page, '单接口 / 60 秒', 37);
  click(button(page.root, '完全解除本地限速')); await flush();
  assert.match(textOf(page.root), /不可量化.*风险/);
  assert.equal(page.calls.filter(call => call.method === 'put').length, 0, 'opening confirmation cannot save');
  click(button(page.root, '取消')); await flush();
  assert.equal((await save(page)).requestPolicy.enabled, true);
  click(button(page.root, '完全解除本地限速')); await flush();
  click(button(page.root, '确认解除')); await flush();
  await section(page, '自动控制');
  await setSwitch(page, '自动做任务', true);
  const saved = await save(page);
  assert.deepEqual(saved.requestPolicy, { enabled: false, total60s: 123, friend60s: 41, method60s: 37, rosterBonusPer100: 60 });
  assert.equal(saved.automation.task, true);
  await page.reload();
  assert.match(textOf(page.root), /设置：本地限流关闭/);
  assert.equal(input(page.root, '好友请求 / 60 秒').props.value, 41);
  assert.equal(input(page.root, '每 100 位好友新增请求').props.value, 60);
  await setInput(page, '每 100 位好友新增请求', 0);
  click(button(page.root, '恢复本地限流')); await flush();
  const enabledPolicy = (await save(page)).requestPolicy;
  assert.equal(enabledPolicy.enabled, true);
  assert.equal(enabledPolicy.rosterBonusPer100, 0);
});


test('account switch removes the risk dialog and an old confirmation cannot disable the new account draft', async t => {
  const Component = compileSfcModule(path.join(WEB, 'src/components/settings/StrategySettingsTab.vue'), spec => spec === 'vue'
    ? { ...vue, Transition: (_props, { slots }) => slots.default?.() } : undefined);
  const account = vue.ref('synthetic-A');
  const draft = vue.ref({ ...completeConfig(), requestPolicy: { enabled: true, total60s: 80, friend60s: 80, method60s: 30 } });
  const Wrapper = { setup: () => () => vue.h(Component, { currentAccountId: account.value, currentAccountName: account.value,
    settings: draft.value, 'onUpdate:settings': value => { draft.value = value; }, loading: false, saving: false,
    plantingStrategyOptions: [], preferredSeedOptions: [], bagFallbackStrategyOptions: [], strategyPreviewLabel: null,
    bagSeeds: [], sortedBagSeeds: [], unplannedBagSeeds: [], bagSeedsLoading: false, bagSeedsError: null }) };
  const root = makeNode('root'); t.after(() => render(null, root)); render(vue.h(Wrapper), root);
  click(button(root, '完全解除本地限速')); await flush(); const oldConfirm = button(root, '确认解除');
  account.value = 'synthetic-B'; draft.value = { ...completeConfig(), requestPolicy: { enabled: true, total60s: 70, friend60s: 60, method60s: 30 } };
  await flush(); assert.doesNotMatch(textOf(root), /不可量化地提高/);
  click(oldConfirm); await flush();
  assert.equal(draft.value.requestPolicy.enabled, true); assert.equal(draft.value.requestPolicy.total60s, 70);
});

test('the real sale controls show the three choices only when enabled and recover from rejected saves', async t => {
  const config = completeConfig();
  config.automation.sell_fruit_scope = ['both'];
  const page = await mountPage(t, config);
  await section(page, '自动控制');
  const scope = () => findAll(page.root, node => node.tag === 'select' && node.props['aria-describedby'] === 'fruit-sale-scope-help')[0];
  assert.equal(scope(), undefined);
  await setSwitch(page, '自动卖果实', true);
  assert.match(textOf(page.root), /黄金果实会自动卖出换取金豆豆/);
  assert.deepEqual(scope().options.map(option => [option.props.value, textOf(option)]), [
    ['normal', '仅普通果实'], ['golden', '仅黄金果实'], ['both', '普通和黄金果实'],
  ]);
  assert.equal((await save(page)).automation.sell_fruit_scope, 'normal');
  scope().props['onUpdate:modelValue']('golden');
  page.api.failure = 'response';
  assert.equal((await save(page)).automation.sell_fruit_scope, 'golden');
  assert.deepEqual(page.notifications.at(-1), ['synthetic rejected save', 'danger']);
  page.api.failure = null;
  assert.equal((await save(page)).automation.sell_fruit_scope, 'golden');
  await page.reload();
  await section(page, '自动控制');
  assert.equal((await save(page)).automation.sell_fruit_scope, 'golden');
  scope().props['onUpdate:modelValue']('both');
  await setSwitch(page, '自动卖果实', false);
  assert.equal(scope(), undefined);
  const { sell, sell_fruit_scope: savedScope } = (await save(page)).automation;
  assert.deepEqual([sell, savedScope], [false, 'both']);
});

async function mountAccountAutomation(t, id) {
  const backend = require('../src/models/store');
  const broadcasts = [];
  let revision = 0;
  const provider = require('../src/runtime/data-provider').createDataProvider({
    store: backend, getAccounts: () => ({ accounts: [{ id }] }), nextConfigRevision: () => ++revision,
    broadcastConfigToWorkers: accountId => {
      const { sell, sell_fruit_scope: scope } = backend.getAutomation(accountId);
      broadcasts.push([sell, scope]);
    },
    callWorkerApi: () => assert.fail('configuration must not call the game'),
  });
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method,
    (url, ...handlers) => routes.set(`${method} ${url}`, handlers.at(-1))]));
  require('../src/controllers/admin-farm-resource-routes').registerAdminFarmResourceRoutes({
    app, provider, getAccountIdFromRequest: () => id, canAccessAccount: (_req, accountId) => accountId === id,
  });
  const api = {
    get: async () => ({ data: { ok: true, data: backend.getConfigSnapshot(id) } }),
    async post(url, body) {
      if (url === '/api/settings/save')
        return { data: { ok: true, data: await provider.saveSettings(id, body) } };
      assert.equal(url, '/api/automation');
      const res = { status() { return this; }, json(value) { this.data = value; } };
      await routes.get('post /api/automation')({ body }, res);
      return res;
    },
  };
  const { pinia, evaluateModule } = h;
  const accountId = vue.ref(id);
  pinia.setActivePinia(pinia.createPinia());
  const useAccountStore = pinia.defineStore('account', () => ({ currentAccountId: accountId }));
  const notifications = [];
  let settingModule;
  const resolve = spec => spec === 'vue' ? vue : spec === 'pinia' ? pinia
    : spec === '@/api' ? { __esModule: true, default: api }
      : spec === '@/stores/account' ? { useAccountStore } : spec === '@/stores/setting' ? settingModule
        : spec === '@/utils/fertilizer-purchase' ? evaluateModule(fs.readFileSync(path.join(WEB, 'src/utils/fertilizer-purchase.ts'), 'utf8'), () => undefined)
        : spec === '@/utils/request-policy' ? evaluateModule(fs.readFileSync(path.join(WEB, 'src/utils/request-policy.ts'), 'utf8'), () => undefined) : undefined;
  settingModule = evaluateModule(fs.readFileSync(path.join(WEB, 'src/stores/setting.ts'), 'utf8'), resolve);
  const { useAutomationSettings } = evaluateModule(fs.readFileSync(path.join(WEB, 'src/composables/settings/useAutomationSettings.ts'), 'utf8'), resolve);
  const Tab = compileSfcModule(path.join(WEB, 'src/components/settings/AutomationSettingsTab.vue'), resolve);
  await settingModule.useSettingStore().fetchSettings(id);
  const page = { root: makeNode('root') };
  t.after(() => render(null, page.root));
  render(vue.h({ setup() {
    const form = useAutomationSettings({ currentAccountId: accountId, showAlert: (...args) => notifications.push(args) });
    form.syncLocalAutomationSettings();
    return () => vue.h(Tab, { currentAccountId: id, loading: false, saving: form.automationSaving.value,
      settings: form.localAutomationSettings.value, autoCodeRefresh: form.localAutoCodeRefresh.value,
      fertilizerOptions: [], fertilizerLandTypeOptions: [], onSave: form.saveAutomationSettings });
  } }), page.root);
  return { page, broadcasts, notifications };
}

test('当前账号开启与关闭场上清理后能从持久化设置恢复，不覆盖烟花选择', async t => {
  const backend = require('../src/models/store');
  const id = 'synthetic-placements';
  const props = '巡田时清理自家小兔子和发疯大葱';
  const fireworks = '巡田时点燃自家烟花（点燃后移除）';
  const { page } = await mountAccountAutomation(t, id);
  for (const name of [props, fireworks]) assert.equal(input(page.root, name).checked, false);
  await setSwitch(page, props, true);
  click(button(page.root, '保存自动控制'));
  await flush();
  assert.equal(backend.getAutomation(id).farm_clear_props, true);
  assert.equal(backend.getAutomation(id).farm_light_fireworks, false);
  const { page: reload } = await mountAccountAutomation(t, id);
  assert.equal(input(reload.root, props).checked, true);
  await setSwitch(reload, props, false);
  await setSwitch(reload, fireworks, true);
  click(button(reload.root, '保存自动控制'));
  await flush();
  const { page: latest } = await mountAccountAutomation(t, id);
  assert.equal(input(latest.root, props).checked, false);
  assert.equal(input(latest.root, fireworks).checked, true);
  assert.equal(backend.getAutomation('another-account').farm_light_fireworks, false);
});

test('the account sale controls publish the switch and scope together and retry a failed disk save', async t => {
  const backend = require('../src/models/store');
  const id = 'synthetic-sale-settings';
  backend.applyConfigSnapshot({ shopWhenBagSeedsSkipped: false, automation: { sell: false, sell_fruit_scope: 'both' } }, { accountId: id });
  const { page, broadcasts, notifications } = await mountAccountAutomation(t, id);
  // Another settings page saves a planting strategy after this automation form loaded.
  backend.applyConfigSnapshot({ bagSeedSkip: [20533], shopWhenBagSeedsSkipped: true }, { accountId: id });
  await setSwitch(page, '自动卖果实', true);
  const control = findAll(page.root, node => node.tag === 'select' && node.props['aria-describedby'] === 'fruit-sale-scope-help')[0];
  control.props['onUpdate:modelValue']('normal');

  const rename = fs.renameSync;
  const storeFile = h.assertWriteInsidePrivateDir(path.join(h.privateDir, 'store.json'));
  fs.renameSync = (from, to) => {
    if (h.assertWriteInsidePrivateDir(to) === storeFile
      && JSON.parse(fs.readFileSync(from, 'utf8')).accountConfigs[id].automation.sell)
      throw new Error('synthetic sale config write failed');
    return rename(from, to);
  };
  try {
    click(button(page.root, '保存自动控制')); await flush();
    assert.match(notifications.at(-1)[0], /synthetic sale config write failed/);
    assert.equal(backend.isAutomationOn('sell', id), false);
    assert.equal(backend.getSellFruitScope(id), 'both');
    assert.ok(broadcasts.every(([sell]) => sell === false));
  } finally { fs.renameSync = rename; }

  click(button(page.root, '保存自动控制')); await flush();
  assert.deepEqual(notifications.at(-1), ['自动控制设置已保存', 'primary']);
  assert.deepEqual(broadcasts.filter(([sell]) => sell), [[true, 'normal']]);
  assert.equal(backend.getSellFruitScope(id), 'normal');
  assert.equal(backend.getShopWhenBagSeedsSkipped(id), true, 'saving automation must preserve a newer planting choice');
  assert.deepEqual(backend.getBagSeedSkip(id), [20533]);
});

test('gold bean collectible gift switch is independent and persists when reloading the plan', async t => {
  const page = await mountPage(t, completeConfig());
  await section(page, '自动控制');
  const label = '自动打开金豆豆藏品礼包';
  assert.equal(input(page.root, label).checked, false);
  await setSwitch(page, label, true);
  const saved = await save(page);
  assert.equal(saved.automation.gold_bean_gift, true);
  assert.equal(saved.automation.fertilizer_gift, false);
  assert.equal(saved.automation.mystery_shop_auto_buy, false);
  await page.reload();
  await section(page, '自动控制');
  assert.equal(input(page.root, label).checked, true);
  await setSwitch(page, label, false);
  assert.equal((await save(page)).automation.gold_bean_gift, false);
});

test('a default plan reply only acknowledges the submitted edit while its form stays open', async t => {
  const page = await mountPage(t);
  const original = page.api.put;
  let finish;
  page.api.put = (...args) => new Promise(resolve => { finish = () => resolve(original(...args)); });
  await setSwitch(page, '启用静默时段', true);
  click(button(page.root, '保存默认方案'));
  await flush();
  await setSwitch(page, '新账号自动应用', false);
  finish();
  await flush();
  assert.equal(page.calls.at(-1).body.enabled, true);
  assert.match(textOf(page.root), /有未保存的修改/);
  assert.match(page.notifications.at(-1)[0], /新修改还未保存/);
  page.api.put = original;
  click(button(page.root, '保存默认方案'));
  await flush();
  assert.equal(page.calls.at(-1).body.enabled, false);
  assert.doesNotMatch(textOf(page.root), /有未保存的修改/);
  const get = page.api.get;
  page.api.get = async () => ({ data: { ok: true, data: {} } });
  await page.reload();
  assert.match(textOf(page.root), /默认方案读取失败/);
  assert.doesNotMatch(textOf(page.root), /保存默认方案/);
  page.api.get = get;
  click(button(page.root, '重新读取'));
  await flush();
  assert.match(textOf(page.root), /保存默认方案/);
  const control = input(page.root, '新账号自动应用');
  assert.equal(control.props.checked ?? control.checked, false);
});

test('默认方案按实际购肥范围校验，隐藏的自动控制错误也不能从策略页绕过', async t => {
  const page = await mountPage(t, completeConfig());
  await section(page, '自动控制');
  await setSwitch(page, '自动购买有机化肥', true);
  const original = page.calls.length;
  for (const [label, value, limit] of [
    ['购买数量', 1000, 999],
    ['触发阈值 (小时)', 721, 720],
    ['检测间隔 (分钟)', 1441, 1440],
  ]) {
    await setInput(page, label, value);
    assert.equal(button(page.root, '保存默认方案').props.disabled, true);
    assert.ok(textOf(page.root).includes(`1 到 ${limit} 的整数`));
    await section(page, '策略设置');
    click(button(page.root, '保存默认方案'));
    await flush();
    assert.equal(page.calls.length, original);
    assert.equal(button(page.root, '保存默认方案').props.disabled, true);
    await setInput(page, label, limit);
  }
  const saved = await save(page);
  assert.deepEqual([saved.fertilizerBuyOrganicCount, saved.fertilizerBuyOrganicThresholdHours, saved.fertilizerBuyCheckIntervalMinutes], [999, 720, 1440]);
});

test('默认方案独立保存自家道具清理与点燃烟花，旧设置两项均关闭', async t => {
  const page = await mountPage(t, completeConfig());
  await section(page, '自动控制');
  const props = '巡田时清理自家小兔子和发疯大葱';
  const fireworks = '巡田时点燃自家烟花（点燃后移除）';
  for (const name of [props, fireworks]) assert.equal(input(page.root, name).checked, false);
  await setSwitch(page, props, true);
  assert.equal((await save(page)).automation.farm_clear_props, true);
  await page.reload();
  await section(page, '自动控制');
  assert.equal(input(page.root, props).checked, true);
  assert.equal(input(page.root, fireworks).checked, false);
  await setSwitch(page, props, false);
  await setSwitch(page, fireworks, true);
  const { automation } = await save(page);
  assert.equal(automation.farm_clear_props, false);
  assert.equal(automation.farm_light_fireworks, true);
  assert.equal(automation.golden_bug_clear, true);
  await page.reload();
  await section(page, '自动控制');
  assert.equal(input(page.root, fireworks).checked, true);
  assert.equal(input(page.root, props).checked, false);
});
