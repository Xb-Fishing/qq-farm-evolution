'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const h = require('./activity-availability.test');

const ok = data => ({ data: { ok: true, data } });
const automation = () => ({
  revision: 'a1', spent: 0, pending: 0, nextAt: 0,
  policy: { enabled: false, tasks: false, active: false, clean: false, opening: false, pass: false,
    reunion: false, restock: false, research: false, replace: false, friendClean: false, friendCleanStopNoExp: false, mooch: false, moochRepeat: false, moochBatch: false, study: false,
    recall: false, dailyCoins: 0, reserveCoins: 0, hire: false, hireFriends: false, hireMaxCoins: 0,
    hireCook: 0, hireServer: 0, hireGuard: 0, hireHours: 6, studyTuition: false, studyMaxCoins: 0 },
});
const quoteId = 'c446d253-0683-4248-ac51-9c5d545e8def';
function panel(view = 'tasks', name = '测试餐厅') {
  return {
    view, readAt: Date.now(), profile: { level: 6, name, exp: 12, orders: 4, stock: null, sellOutAt: 0 },
    rows: [{ label: '供应主餐', detail: '今日营业', progress: 5, total: 5, status: '可领取', actionKey: 'daily:7' }],
    actions: [{ key: 'daily:7', label: '领取奖励', kind: 'tasks', detail: '领取今日经营奖励', cost: 0, quoteId }],
  };
}
function mount(t, options = {}) {
  const account = h.vue.reactive({ currentAccountId: 'a', currentAccount: { id: 'a', name: '一号', gid: '100', running: true } });
  const status = h.vue.reactive({ currentStatusReady: true, status: { connection: { connected: true } } });
  const api = h.apiMock();
  const reads = [];
  let read = options.read || (params => ok(panel(params.view)));
  let rules = options.rules || (() => ok(automation()));
  api.setGet(async (url, config) => {
    if (url.endsWith('/automation')) return rules();
    assert.equal(url, '/api/restaurant/state');
    reads.push(config.params);
    return read(config.params, config.headers['x-account-id']);
  });
  const Slot = { inheritAttrs: false, setup: (_, { slots }) => () => slots.default?.() };
  // This renderer has no DOM pointer events or body. Keep the real modal and buttons.
  const vue = { ...h.vue, Transition: Slot, Teleport: h.vue.Fragment };
  const resolve = spec => ({
    'vue': vue,
    '@/stores/account': { useAccountStore: () => account },
    '@/stores/status': { useStatusStore: () => status },
    '@/api': { __esModule: true, default: api.instance },
  })[spec];
  const View = h.compileSfcModule(path.join(h.WEB, 'src/views/Restaurant.vue'), resolve);
  const root = h.makeNode('root');
  h.render(h.vue.h(View), root);
  t.after(() => h.render(null, root));
  const button = name => h.buttonsOf(root).find(el => h.textOf(el).trim() === name);
  const click = async name => {
    const el = button(name);
    assert.ok(el && !el.props.disabled, `应能点击 ${name}，实有 ${h.textOf(root)}`);
    h.click(el);
    await h.flush();
  };
  return { api, reads, root, account, status, text: () => h.textOf(root), button, click,
    setRead: fn => { read = fn; }, setRules: fn => { rules = fn; } };
}

function preview(view, rows = []) {
  return { view, readAt: Date.now(), shopUnconfirmed: true, profile: null, rows, actions: [] };
}

test('未确认开店仍能查看任务和活动，空菜品页不假设库存或余额，刷新开店状态后恢复操作', async t => {
  const p = mount(t, { read: () => ok(preview('tasks', panel().rows)) });
  await h.flush();
  assert.match(p.text(), /暂未确认开店状态.*查看任务和活动.*小游戏.*开店后刷新.*供应主餐.*5 \/ 5/s);
  assert.doesNotMatch(p.text(), /数据不完整|重新读取|剩余份数|领取奖励|仅可操作/);
  p.setRead(() => ok(preview('events', [{ label: '开业大吉', progress: 2, total: 3 }])));
  await p.click('活动');
  assert.match(p.text(), /暂时不能领奖.*开业大吉.*2 \/ 3/s);
  p.setRead(() => ok({ ...preview('events'), note: '本次未读到开放的餐厅活动任务或档位。' }));
  await p.click('刷新');
  assert.match(p.text(), /本次未读到开放的餐厅活动/);
  assert.doesNotMatch(p.text(), /供应主餐|开业大吉|没有可显示的|重新读取/);
  p.setRead(() => ok(preview('menu')));
  await p.click('菜品');
  assert.match(p.text(), /暂未确认开店状态/);
  assert.doesNotMatch(p.text(), /可用美食金币|没有可显示的|重新读取/);
  p.setRead(() => ok(preview('tasks')));
  await p.click('任务');
  assert.match(p.text(), /本次没有可显示的任务/);
  p.setRead(() => ok(panel()));
  await p.click('刷新');
  assert.match(p.text(), /测试餐厅.*剩余份数.*领取奖励/s);
  assert.doesNotMatch(p.text(), /暂未确认开店状态/);
  await p.click('领取奖励');
  assert.match(p.text(), /确认执行/);
  assert.deepEqual(p.api.calls.post, []);
});

test('切到未确认开店时清除旧筛选和报价，旧请求晚到不能改变新账号的只读列表', async t => {
  const first = panel();
  first.rows = Array.from({ length: 7 }, (_, i) => ({ ...first.rows[0], actionKey: i ? undefined : 'daily:7' }));
  const p = mount(t, { read: () => ok(first) });
  await h.flush();
  await p.click('仅可操作 · 1');
  const previous = p.button('领取奖励');
  assert.ok(previous);
  const display = preview('tasks', Array.from({ length: 7 }, (_, i) => ({ label: `成长任务${i}`, actionKey: 'daily:7' })));
  p.setRead(() => ok(display));
  await p.click('刷新');
  assert.match(p.text(), /成长任务6/);
  assert.doesNotMatch(p.text(), /领取奖励|仅可操作|没有符合筛选/);
  h.click(previous);
  await h.flush();
  assert.equal(p.button('确认执行'), undefined);
  const late = h.deferred();
  p.setRead((_, id) => id === 'a' ? late.promise : ok(preview('tasks', [{ label: '乙的任务' }])));
  await p.click('刷新');
  p.account.currentAccountId = 'b';
  p.account.currentAccount = { id: 'b', name: '二号', gid: '200', running: true };
  await h.flush();
  late.resolve(ok(panel('tasks', '甲的餐厅')));
  await h.flush();
  assert.match(p.text(), /二号.*暂未确认开店状态.*乙的任务/s);
  assert.doesNotMatch(p.text(), /甲的餐厅|成长任务|领取奖励/);
  assert.deepEqual(p.api.calls.post, []);
});

test('未确认开店必须有明确标识且无报价，缺字段、矛盾回包和网络失败都不显示为空店', async t => {
  const p = mount(t, { read: () => ok({ ...panel(), profile: null, actions: [] }) });
  await h.flush();
  assert.match(p.text(), /餐厅数据不完整/);
  for (const bad of [
    { ...preview('tasks', panel().rows), actions: panel().actions },
    { ...panel(), shopUnconfirmed: true },
    { ...panel(), profile: { level: 0 } },
    { ...panel(), shopUnconfirmed: 'true' },
    { ...preview('tasks'), rows: null },
  ]) {
    p.setRead(() => ok(bad));
    await p.click('重新读取');
    assert.match(p.text(), /餐厅数据不完整/);
    assert.doesNotMatch(p.text(), /暂未确认开店状态|领取奖励|供应主餐/);
  }
  p.setRead(() => { throw new Error('network'); });
  await p.click('重新读取');
  assert.match(p.text(), /读取餐厅失败/);
  assert.doesNotMatch(p.text(), /暂未确认开店状态|没有可显示/);
  assert.deepEqual(p.api.calls.post, []);
});

test('餐厅首屏仅读当前账号，确认只提交一次报价，回读失败保留奖励回执', async t => {
  const p = mount(t);
  await h.flush();
  assert.deepEqual(p.reads, [{ view: 'tasks' }]);
  assert.match(p.text(), /测试餐厅.*剩余份数—.*供应主餐.*5 \/ 5/s);
  await p.click('领取奖励');
  assert.match(p.text(), /一号.*领取今日经营奖励.*本次消耗 0 美食金币/s);
  assert.deepEqual(p.api.calls.post, []);
  await p.click('取消');
  await p.click('领取奖励');
  const gate = h.deferred();
  p.api.setPost(() => gate.promise);
  p.setRead(() => ({ data: { ok: false, error: '场景忙' } }));
  const submit = p.button('确认执行');
  h.click(submit);
  h.click(submit);
  await h.flush();
  assert.deepEqual(p.api.calls.post, [{ url: '/api/restaurant/operate', accountId: 'a', body: { quoteId } }]);
  gate.resolve(ok({ confirmed: true, message: '领奖成功', rewards: [{ name: '美食金币', id: '1034', count: '10' }] }));
  await h.flush();
  assert.match(p.text(), /领奖成功.*美食金币 × 10.*场景忙/s);
  assert.equal(p.button('领取奖励'), undefined);
  await p.click('重新读取');
  assert.match(p.text(), /领奖成功/);
  assert.equal(p.api.calls.post.length, 1);
});

test('餐厅同账号晚到读取不覆盖新页，切号和断线清除在途回执、旧报价与设置', async t => {
  const initial = h.deferred();
  const p = mount(t, { read: () => initial.promise });
  await h.flush();
  p.setRead(({ view }, accountId) => ok({ ...panel(view, accountId === 'a' ? '甲餐厅' : '乙餐厅'), coins: 0 }));
  await p.click('菜品');
  initial.resolve(ok(panel('tasks', '旧快照')));
  await h.flush();
  assert.match(p.text(), /甲餐厅.*可用美食金币 0/s);
  assert.doesNotMatch(p.text(), /旧快照/);
  await p.click('领取奖励');
  p.status.status.connection.connected = false;
  await h.flush();
  assert.doesNotMatch(p.text(), /甲餐厅|确认执行|领取奖励|托管已关闭/);
  p.status.status.connection.connected = true;
  await h.flush();
  const gate = h.deferred();
  p.api.setPost(() => gate.promise);
  await p.click('领取奖励');
  await p.click('确认执行');
  p.account.currentAccountId = 'b';
  p.account.currentAccount = { id: 'b', name: '二号', gid: '200', running: true };
  await h.flush();
  gate.resolve(ok({ confirmed: true, message: '甲的回执' }));
  await h.flush();
  assert.match(p.text(), /二号.*乙餐厅/s);
  assert.doesNotMatch(p.text(), /甲的回执|甲餐厅/);
  assert.equal(p.api.calls.post.length, 1);
  assert.equal(p.api.calls.get.at(-1).accountId, 'b');
});

test('餐厅未知结果只读核对，过期不发送，场景未恢复或缺报价不可操作', async t => {
  const p = mount(t);
  await h.flush();
  p.api.setPost(() => { throw new Error('private detail'); });
  await p.click('领取奖励');
  await p.click('确认执行');
  assert.match(p.text(), /操作未确认.*刷新并核对/s);
  assert.doesNotMatch(p.text(), /private detail/);
  assert.equal(p.reads.length, 1);
  assert.equal(p.button('领取奖励'), undefined);
  p.setRead(() => ok({ ...panel(), sceneRecoveryRequired: true }));
  await p.click('重新读取');
  assert.match(p.text(), /农场场景正在恢复/);
  assert.equal(p.button('领取奖励'), undefined);
  p.setRead(() => ok({ ...panel(), actions: [] }));
  await p.click('刷新状态');
  assert.equal(p.button('领取奖励'), undefined);
  p.setRead(() => ok(panel()));
  await p.click('刷新');
  await p.click('领取奖励');
  const now = performance.now();
  t.mock.method(performance, 'now', () => now + 90_001);
  await p.click('确认执行');
  assert.match(p.text(), /已过期/);
  assert.equal(p.button('领取奖励'), undefined);
  assert.equal(p.api.calls.post.length, 1);
});

test('好友和偷师只在明确选择后访问，好友不一致的回包不开放操作', async t => {
  const p = mount(t);
  await h.flush();
  p.setRead(({ view, friend }) => {
    if (!friend) return ok({ view, friends: [{ gid: '9007199254741234', name: '小青' }] });
    return ok({ ...panel(view), friend: '123' });
  });
  await p.click('好友');
  await p.click('偷师');
  assert.deepEqual(p.reads.slice(1), [{ view: 'friends' }, { view: 'study' }]);
  await p.click('小青');
  assert.deepEqual(p.reads.at(-1), { view: 'study', friend: '9007199254741234' });
  assert.match(p.text(), /餐厅数据不完整/);
  assert.equal(p.button('领取奖励'), undefined);
  await p.click('返回好友列表');
  assert.equal(p.reads.at(-1).friend, undefined);
  assert.deepEqual(p.api.calls.post, []);
});

test('手动偷师显示派遣店主，主动切换仅发一次读取，收回仍需确认', async t => {
  const host = { gid: '203', name: '好友乙' };
  const p = mount(t, { read: ({ view, friend }) => {
    if (view !== 'study') return ok(panel(view));
    if (!friend) return ok({ view, friends: [{ gid: '202', name: '好友甲' }, host] });
    const data = { ...panel(view), friend, rows: [{ label: '派遣菜品', status: '待结算' }], actions: [] };
    if (friend === '202') return ok({ ...data, studyHost: host });
    return ok({ ...data, rows: [{ ...data.rows[0], actionKey: 'recall:7' }],
      actions: [{ key: 'recall:7', quoteId, label: '收回', kind: 'recall', detail: '待收回熟练度 2，学费为零。', cost: 0 }] });
  } });
  await h.flush();
  await p.click('偷师');
  await p.click('好友甲');
  assert.match(p.text(), /好友甲的餐厅.*派遣店主：好友乙/s);
  assert.deepEqual(p.reads, [{ view: 'tasks' }, { view: 'study' }, { view: 'study', friend: '202' }]);
  assert.equal(p.button('收回'), undefined);
  assert.deepEqual(p.api.calls.post, []);
  await p.click('前往好友乙的餐厅');
  assert.deepEqual(p.reads.slice(3), [{ view: 'study', friend: '203' }]);
  assert.equal(p.button('前往好友乙的餐厅'), undefined);
  assert.deepEqual(p.api.calls.post, []);
  await p.click('收回');
  assert.match(p.text(), /好友「好友乙」.*待收回熟练度 2/s);
  assert.deepEqual(p.api.calls.post, []);
  p.api.setPost(() => ok({ confirmed: true, message: '已收回' }));
  await p.click('确认执行');
  assert.deepEqual(p.api.calls.post, [{ url: '/api/restaurant/operate', accountId: 'a', body: { quoteId } }]);
  assert.equal(p.button('收回'), undefined);
  assert.deepEqual(p.reads.slice(4), [{ view: 'study' }]);
});

test('偷师入口校验可选字段并在过期、切页和切号后清除', async t => {
  const host = { gid: '203', name: '好友乙' };
  const person = { gid: '202', name: '好友甲' };
  const snapshot = studyHost => ok({ ...panel('study'), friend: '202', studyHost, rows: [], actions: [] });
  let reply = snapshot(host);
  const p = mount(t, { read: ({ view, friend }, accountId) => {
    if (view !== 'study') return ok(panel(view, accountId === 'b' ? '新账号餐厅' : '测试餐厅'));
    if (!friend) return ok({ view, friends: [person, host] });
    return reply;
  } });
  await h.flush();
  await p.click('偷师');
  await p.click('好友甲');
  for (const invalid of [null, { gid: 203, name: '好友乙' }, { ...host, name: undefined }, { ...host, gid: '202' }]) {
    reply = snapshot(invalid);
    await p.click(p.button('刷新') ? '刷新' : '重新读取');
    assert.match(p.text(), /餐厅数据不完整/);
    assert.equal(p.button('前往好友乙的餐厅'), undefined);
  }
  reply = snapshot(host);
  await p.click('重新读取');
  assert.ok(p.button('前往好友乙的餐厅'));
  const lateExpiry = h.deferred();
  reply = lateExpiry.promise;
  await p.click('刷新');
  const now = performance.now();
  t.mock.method(performance, 'now', () => now + 90_001);
  lateExpiry.resolve(snapshot(host));
  await h.flush();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(p.text(), /已过期/);
  assert.equal(p.button('前往好友乙的餐厅'), undefined);

  const lateView = h.deferred();
  reply = lateView.promise;
  await p.click('刷新状态');
  await p.click('任务');
  lateView.resolve(snapshot(host));
  await h.flush();
  assert.doesNotMatch(p.text(), /派遣店主|好友乙/);

  const lateAccount = h.deferred();
  reply = lateAccount.promise;
  await p.click('偷师');
  await p.click('好友甲');
  p.account.currentAccountId = 'b';
  p.account.currentAccount = { id: 'b', name: '二号', gid: '300', running: true };
  await h.flush();
  lateAccount.resolve(snapshot(host));
  await h.flush();
  assert.match(p.text(), /二号.*新账号餐厅/s);
  assert.doesNotMatch(p.text(), /派遣店主|好友甲|好友乙/);
  assert.deepEqual(p.api.calls.post, []);
});

test('餐厅预算校验、保留未保存的草稿，版本冲突必须重读，不带旧设置切号', async t => {
  const p = mount(t);
  await h.flush();
  h.click(h.buttonsOf(p.root).find(el => h.textOf(el).includes('托管与预算')));
  await h.flush();
  const budget = () => h.findAll(p.root, el => el.tag === 'input' && el.props.type === 'number')[0];
  const fill = async value => {
    budget().props.onInput({ target: { value } });
    await h.flush();
  };
  await fill('100000001');
  assert.equal(p.button('保存设置').props.disabled, true);
  await fill('100000000');
  assert.equal(p.button('保存设置').props.disabled, false);
  await p.click('刷新');
  assert.equal(budget().props.value, 100000000);
  p.setRules(() => ok({ ...automation(), revision: 'b2' }));
  await p.click('刷新');
  assert.match(p.text(), /已在其他页面变更/);
  assert.equal(p.button('保存设置').props.disabled, true);
  assert.equal(budget().props.value, 100000000);
  await p.click('放弃更改并重读');
  assert.equal(budget().props.value, 0);
  await fill('9876');
  p.api.setPost((_url, body) => ok({ ...automation(), revision: 'c3', policy: body.policy }));
  await p.click('保存设置');
  assert.deepEqual(p.api.calls.post, [{ url: '/api/restaurant/automation', accountId: 'a',
    body: { revision: 'b2', policy: { ...automation().policy, dailyCoins: 9876 } } }]);
  assert.match(p.text(), /设置已保存/);
});

test('托管设置迟到的读取、跨连接的保存都不回填，未确认的设置必须核对', async t => {
  const initial = h.deferred();
  const p = mount(t, { rules: () => initial.promise });
  const toggle = () => h.click(h.buttonsOf(p.root).find(el => h.textOf(el).includes('托管与预算')));
  const budget = () => h.findAll(p.root, el => el.tag === 'input' && el.props.type === 'number')[0];
  await h.flush();
  p.setRules(() => ok({ ...automation(), revision: 'b2' }));
  await p.click('刷新');
  initial.resolve(ok({ ...automation(), pending: 77 }));
  await h.flush();
  assert.doesNotMatch(p.text(), /77 项待核对/);
  toggle();
  await h.flush();
  budget().props.onInput({ target: { value: '49' } });
  await h.flush();
  p.api.setPost(() => ok({ ...automation(), revision: 'c3' })); // 服务端未确认所提交预算
  await p.click('保存设置');
  assert.match(p.text(), /保存结果未确认/);
  assert.equal(budget().props.value, 49);
  assert.equal(p.button('保存设置').props.disabled, true);
  assert.equal(p.api.calls.post[0].body.revision, 'b2');
  await p.click('刷新');
  const gate = h.deferred();
  p.api.setPost(() => gate.promise);
  await p.click('保存设置');
  assert.equal(p.api.calls.post.length, 2);
  p.status.currentStatusReady = false;
  p.status.currentStatusReady = true;
  await h.flush();
  gate.resolve(ok({ ...automation(), revision: 'd4', pending: 88, policy: p.api.calls.post[1].body.policy }));
  await h.flush();
  toggle();
  await h.flush();
  assert.equal(budget().props.value, 0);
  assert.doesNotMatch(p.text(), /88 项待核对|已保存|未保存/);
});

test('好友手动风险确认展示目标，操作后只更新名单，异常或重复报价不执行', async t => {
  const p = mount(t);
  await h.flush();
  p.setRead(({ view, friend }) => {
    if (!friend) return ok({ view, friends: [{ gid: '766', name: '田小麦' }] });
    const offer = panel(view);
    return ok({ ...offer, friend, actions: [{ ...offer.actions[0], kind: 'mooch', label: '偷吃',
      detail: '遇到守卫可能损失物品。', manualOnly: true }] });
  });
  await p.click('好友');
  await p.click('田小麦');
  await p.click('偷吃');
  assert.match(p.text(), /一号，好友「田小麦」.*可能损失物品/s);
  assert.equal(h.findAll(p.root, el => el.props?.role === 'dialog' && el.props['data-tone'] === 'danger').length, 1);
  p.api.setPost(() => ok({ confirmed: true, message: '本次操作已确认' }));
  await p.click('确认执行');
  assert.deepEqual(p.reads.slice(-2), [{ view: 'friends', friend: '766' }, { view: 'friends' }]);
  assert.match(p.text(), /本次操作已确认/);
  const duplicate = panel();
  duplicate.actions.push({ ...duplicate.actions[0], key: 'other-action' });
  p.setRead(() => ok(duplicate));
  await p.click('任务');
  assert.equal(p.button('领取奖励'), undefined);
  p.setRead(() => ok({ ...panel(), rows: [null] }));
  await p.click('刷新');
  assert.match(p.text(), /餐厅数据不完整/);
  assert.equal(p.button('领取奖励'), undefined);
  assert.equal(p.api.calls.post.length, 1);
});

function pending() {
  return {
    ...automation(), paymentBlocked: true, pending: 2, spent: 1500,
    policy: { ...automation().policy, enabled: true, research: true, dailyCoins: 2000 },
    pendingItems: [
      { id: 'opaque-receipt-id', at: Date.now() - 72000, label: '开始研发酸辣土豆丝', cost: 1500, canCheck: true },
      { id: 'too-early', at: Date.now() - 3000, label: '领取活跃奖励', cost: 0, canCheck: false },
    ],
  };
}

test('未核价换菜不显示零占用，人工核对后说明付费暂停和托管状态', async t => {
  const rules = pending();
  const ticket = { ...rules.pendingItems[0], label: '第 3 槽换上旋子凉粉', costUnclear: true, cost: 0 };
  const current = { ...rules, pendingItems: [ticket], pending: 1, paymentPending: true, paymentHeldToday: false };
  const p = mount(t, { rules: () => ok(current) });
  await h.flush();
  assert.match(p.text(), /扣费记录会跨天保留.*第 3 槽换上旋子凉粉.*费用未确认/s);
  assert.doesNotMatch(p.text(), /已占用 0|上架免费/);
  await p.click('标记已核对');
  assert.match(p.text(), /确认已在小游戏核对.*费用未确认.*今天暂停所有付费/s);
  assert.doesNotMatch(p.text(), /已占用 0|上架免费/);
  p.api.setPost(() => ok({ ...current, revision: 'done', pendingItems: [], pending: 0, paymentPending: false,
    paymentHeldToday: true, policy: { ...current.policy, enabled: false } }));
  await p.click('已在小游戏核对');
  assert.match(p.text(), /已暂停所有付费操作.*北京时间次日零点.*手动开启/s);
  assert.doesNotMatch(p.text(), /跨天保留|已占用 0|上架免费/);
  assert.equal(p.api.calls.post.length, 1);
});

test('餐厅人工核对显示时间与占用额度，未保存草稿或冷却中的回执不可提交，二次确认只发一笔核对', async t => {
  const p = mount(t, { rules: () => ok(pending()) });
  await h.flush();
  assert.match(p.text(), /暂停所有付费操作.*小游戏核对 2 项.*开始研发酸辣土豆丝.*北京时间.*已占用 1500 美食金币.*暂不可标记/s);
  assert.doesNotMatch(p.text(), /opaque-receipt-id|too-early/);
  assert.equal(h.buttonsOf(p.root).filter(el => h.textOf(el).trim() === '标记已核对').length, 1);
  h.click(h.buttonsOf(p.root).find(el => h.textOf(el).includes('托管与预算')));
  await h.flush();
  const budget = h.findAll(p.root, el => el.tag === 'input' && el.props.type === 'number')[0];
  budget.props.onInput({ target: { value: '42' } });
  await h.flush();
  assert.equal(p.button('标记已核对').props.disabled, true);
  assert.match(p.text(), /先保存或放弃设置更改/);
  h.click(p.button('标记已核对'));
  await h.flush();
  assert.equal(p.button('已在小游戏核对'), undefined);
  await p.click('放弃更改并重读');
  await p.click('标记已核对');
  assert.match(p.text(), /确认已在小游戏核对.*一号.*开始研发酸辣土豆丝.*关闭餐厅总托管.*不会重发操作或退还额度.*冷却期.*手动核实.*暂停所有付费/s);
  await p.click('取消');
  assert.deepEqual(p.api.calls.post, []);
  await p.click('标记已核对');
  const gate = h.deferred();
  p.api.setPost(() => gate.promise);
  const confirm = p.button('已在小游戏核对');
  h.click(confirm);
  h.click(confirm);
  await h.flush();
  assert.deepEqual(p.api.calls.post, [{ url: '/api/restaurant/automation', accountId: 'a',
    body: { revision: 'a1', checkedReceiptId: 'opaque-receipt-id' } }]);
  gate.resolve(ok({ ...pending(), policy: { ...pending().policy, enabled: false },
    revision: 'b2', pending: 1, pendingItems: pending().pendingItems.slice(1) }));
  await h.flush();
  assert.match(p.text(), /托管已关闭.*已核对「开始研发酸辣土豆丝」.*已暂停所有付费操作.*扣费记录会跨天保留.*核对 1 项.*今日已用 1500/s);
  assert.equal(p.button('标记已核对'), undefined);
  assert.equal(p.api.calls.post.length, 1);
});

test('核对失败后不重试，切号清空旧确认和异步结果，付款存疑不展示付费操作', async t => {
  const p = mount(t, { rules: () => ok(pending()), read: ({ view }) => {
    const snapshot = panel(view);
    snapshot.actions[0].cost = 20;
    return ok(snapshot);
  } });
  await h.flush();
  assert.equal(p.button('领取奖励 · 20 美食金币'), undefined);
  p.api.setPost(() => ({ data: { ok: false, error: '状态已变，请刷新后再确认' } }));
  await p.click('标记已核对');
  await p.click('已在小游戏核对');
  assert.match(p.text(), /状态已变/);
  assert.equal(p.button('标记已核对').props.disabled, true);
  assert.equal(p.api.calls.post.length, 1);
  await p.click('刷新');
  const gate = h.deferred();
  p.api.setPost(() => gate.promise);
  await p.click('标记已核对');
  await p.click('已在小游戏核对');
  p.setRules(() => ok(automation()));
  p.account.currentAccountId = 'b';
  p.account.currentAccount = { id: 'b', name: '二号', gid: '200', running: true };
  await h.flush();
  gate.resolve(ok({ ...automation(), revision: 'b2', paymentBlocked: true }));
  await h.flush();
  assert.match(p.text(), /二号.*领取奖励 · 20 美食金币/s);
  assert.doesNotMatch(p.text(), /已在小游戏核对|酸辣土豆丝|已核对|暂停所有付费/);
  assert.equal(p.api.calls.post.length, 2);
});

test('500 条菜谱分批显示，可搜索筛选；服务端拒绝旧报价时清除旧按钮并提示刷新', async t => {
  const p = mount(t);
  await h.flush();
  const menu = panel('menu');
  menu.rows = Array.from({ length: 500 }, (_, i) => ({
    label: `菜谱${i + 1}`, detail: '库存情况', actionKey: i === 499 ? 'daily:7' : undefined,
  }));
  p.setRead(() => ok(menu));
  await p.click('菜品');
  const rendered = () => h.findAll(p.root, el => el.tag === 'li').length;
  assert.equal(rendered(), 20);
  await p.click('显示更多（剩余 480）');
  assert.equal(rendered(), 40);
  const query = h.findAll(p.root, el => el.tag === 'input' && el.props.placeholder === '搜索当前列表')[0];
  query.props.onInput({ target: { value: '菜谱499' } });
  await h.flush();
  assert.equal(rendered(), 1);
  assert.match(p.text(), /菜谱499/);
  query.props.onInput({ target: { value: '' } });
  await h.flush();
  assert.equal(rendered(), 20);
  await p.click('仅可操作 · 1');
  assert.equal(rendered(), 1);
  assert.match(p.text(), /菜谱500/);
  p.api.setPost(() => ({ data: { ok: false, error: '当前报价已变，请重新确认' } }));
  await p.click('领取奖励');
  await p.click('确认执行');
  assert.match(p.text(), /报价已变.*请刷新状态.*重新读取/s);
  assert.equal(p.button('领取奖励'), undefined);
  assert.equal(p.api.calls.post.length, 1);
  p.setRead(() => ok({ ...menu, rows: [{ label: '新库存', detail: '补满了' }], actions: [] }));
  await p.click('重新读取');
  await p.click('仅可操作 · 0');
  assert.match(p.text(), /新库存/);
  assert.equal(p.api.calls.post.length, 1);
});

async function setSwitch(page, title, enabled) {
  const label = h.findAll(page.root, el => el.tag === 'label' && h.textOf(el).includes(title))[0];
  const checkbox = h.findAll(label, el => el.tag === 'input' && el.props.type === 'checkbox')[0];
  assert.equal(checkbox.props.disabled, false);
  checkbox.props['onUpdate:modelValue'](enabled);
  await h.flush();
}

test('自动偷吃默认单次，多次需要单独确认，取消和撤销不会留下授权', async t => {
  const p = mount(t);
  p.api.setPost((_url, body) => ok({ ...automation(), revision: `next-${p.api.calls.post.length}`, policy: body.policy }));
  await h.flush();
  h.click(h.buttonsOf(p.root).find(el => h.textOf(el).includes('托管与预算')));
  await h.flush();
  assert.doesNotMatch(p.text(), /按资格多次尝试|微信一次查整表/);
  await setSwitch(p, '自动偷吃', true);
  assert.match(p.text(), /微信一次查整表，QQ 每轮最多查 35 人。每轮最多进一家，进店后再确认资格/);
  await setSwitch(p, '先按好友名单筛选', true);
  await setSwitch(p, '按资格多次尝试', true);
  await p.click('保存设置');
  assert.match(p.text(), /一号.*不设每日次数上限.*游戏许可.*守卫.*损失/s);
  await p.click('取消');
  assert.equal(p.api.calls.post.length, 0);
  await p.click('保存设置');
  await p.click('接受风险并保存');
  const next = { ...automation().policy, mooch: true, moochRepeat: true, moochBatch: true };
  assert.deepEqual(p.api.calls.post.at(-1).body, { revision: 'a1', policy: next, acceptMoochRisk: true, acceptMoochRepeatRisk: true });
  await setSwitch(p, '开启餐厅托管', true);
  await p.click('保存设置');
  await p.click('接受风险并保存');
  assert.deepEqual(p.api.calls.post.at(-1).body, { revision: 'next-1', policy: { ...next, enabled: true },
    acceptMoochRisk: true, acceptMoochRepeatRisk: true });
  await setSwitch(p, '按资格多次尝试', false);
  await p.click('保存设置');
  assert.deepEqual(p.api.calls.post.at(-1).body, { revision: 'next-2', policy: { ...next, enabled: true, moochRepeat: false } });
  await setSwitch(p, '按资格多次尝试', true);
  await p.click('保存设置');
  await p.click('接受风险并保存');
  assert.deepEqual(p.api.calls.post.at(-1).body, { revision: 'next-3', policy: { ...next, enabled: true }, acceptMoochRepeatRisk: true });
  await setSwitch(p, '自动偷吃', false);
  assert.doesNotMatch(p.text(), /按资格多次尝试|先按好友名单筛选/);
  await p.click('保存设置');
  assert.deepEqual(p.api.calls.post.at(-1).body, { revision: 'next-4', policy: { ...automation().policy, enabled: true } });
});

test('帮扫停用以本账号当天回执为准，未列经验不写成满经验', async t => {
  const current = automation();
  Object.assign(current.policy, { enabled: true, mooch: true, friendClean: true });
  const p = mount(t, { rules: () => ok({ ...current, friendCleanNoExp: 1, moochUsed: true }) });
  await h.flush();
  h.click(h.buttonsOf(p.root).find(el => h.textOf(el).includes('托管与预算')));
  await h.flush();
  assert.match(p.text(), /今日已尝试一次/);
  p.api.setPost((_url, body) => ok({ ...current, revision: 'new', policy: body.policy, friendCleanNoExp: 2, friendCleanPaused: true, moochPaused: true }));
  await setSwitch(p, '无经验时暂停帮扫', true);
  await p.click('保存设置');
  assert.deepEqual(p.api.calls.post[0].body, { revision: 'a1', policy: { ...current.policy, friendCleanStopNoExp: true } });
  assert.match(p.text(), /今日已暂停自动帮扫/);
  assert.match(p.text(), /今日已暂停自动偷吃/);
  assert.doesNotMatch(p.text(), /已达经验上限|经验已满/);
});

test('自动偷吃独立授权。首次勾选和恢复总开关分别确认，改预算、关闭或取消都不附带授权', async t => {
  const p = mount(t);
  await h.flush();
  h.click(h.buttonsOf(p.root).find(el => h.textOf(el).includes('托管与预算')));
  await h.flush();
  assert.doesNotMatch(p.text(), /最近停用自动偷吃|仅手动/);
  p.api.setPost((_url, body) => ok({ ...automation(), revision: `revision-${p.api.calls.post.length}`, policy: body.policy }));
  await setSwitch(p, '自动偷吃', true);
  await p.click('保存设置');
  assert.match(p.text(), /允许自动偷吃.*一号.*遇到守卫可能损失物品，损失种类和数量无法预知。每天最多自动偷吃一次，遇到守卫、损失或未确认结果后自动关闭此项。.*不受美食金币保底保护/s);
  await p.click('取消');
  assert.deepEqual(p.api.calls.post, []);
  await p.click('保存设置');
  await p.click('接受风险并保存');
  assert.deepEqual(p.api.calls.post, [{ url: '/api/restaurant/automation', accountId: 'a',
    body: { revision: 'a1', policy: { ...automation().policy, mooch: true }, acceptMoochRisk: true } }]);
  await setSwitch(p, '开启餐厅托管', true);
  await p.click('保存设置');
  assert.equal(p.api.calls.post.length, 1);
  const confirm = p.button('接受风险并保存');
  h.click(confirm);
  h.click(confirm);
  await h.flush();
  assert.equal(p.api.calls.post.length, 2);
  assert.deepEqual(p.api.calls.post.at(-1).body, { revision: 'revision-1',
    policy: { ...automation().policy, mooch: true, enabled: true }, acceptMoochRisk: true });
  h.findAll(p.root, el => el.tag === 'input' && el.props.type === 'number')[0].props.onInput({ target: { value: '150' } });
  await h.flush();
  await p.click('保存设置');
  assert.equal(p.api.calls.post.length, 3);
  const current = { ...automation().policy, mooch: true, enabled: true, dailyCoins: 150 };
  assert.deepEqual(p.api.calls.post.at(-1).body, { revision: 'revision-2', policy: current });
  await setSwitch(p, '自动偷吃', false);
  await p.click('保存设置');
  assert.deepEqual(p.api.calls.post.at(-1).body, { revision: 'revision-3', policy: { ...current, mooch: false } });
  assert.equal(p.api.calls.post.length, 4);
});

test('停用提示来自当前账号，切号关闭待确认的偷吃授权，旧按钮不能替新账号保存', async t => {
  const p = mount(t, { rules: () => ok({ ...automation(), moochStop: { at: Date.now(), message: '遇到守卫，已自动停用。' } }) });
  await h.flush();
  assert.match(p.text(), /最近停用自动偷吃.*北京时间.*遇到守卫，已自动停用/s);
  h.click(h.buttonsOf(p.root).find(el => h.textOf(el).includes('托管与预算')));
  await h.flush();
  await setSwitch(p, '自动偷吃', true);
  await p.click('保存设置');
  const confirm = p.button('接受风险并保存');
  assert.ok(confirm);
  p.setRules(() => ok(automation()));
  p.account.currentAccountId = 'b';
  p.account.currentAccount = { id: 'b', name: '二号', gid: '200', running: true };
  await h.flush();
  assert.doesNotMatch(p.text(), /最近停用自动偷吃|遇到守卫|接受风险并保存/);
  h.click(confirm);
  await h.flush();
  assert.deepEqual(p.api.calls.post, []);
});

test('免费换菜读回后刷新待核对项，保留未保存预算和付费冻结，整个过程没有提交操作', async t => {
  const before = pending();
  before.pendingItems[1].label = '换菜到第三槽';
  const p = mount(t, { rules: () => ok(before) });
  await h.flush();
  assert.match(p.text(), /免费换菜.*菜品.*核对.*换菜到第三槽/s);
  h.click(h.buttonsOf(p.root).find(el => h.textOf(el).includes('托管与预算')));
  await h.flush();
  const budget = h.findAll(p.root, el => el.tag === 'input' && el.props.type === 'number')[0];
  budget.props.onInput({ target: { value: '42' } });
  await h.flush();
  p.setRules(() => ok({ ...before, pending: 1, pendingItems: before.pendingItems.slice(0, 1) }));
  p.setRead(() => ok({ ...panel('menu'), pendingChanged: true }));
  await p.click('菜品');
  assert.match(p.text(), /未保存.*暂停所有付费操作.*小游戏核对 1 项.*开始研发/s);
  assert.doesNotMatch(p.text(), /换菜到第三槽/);
  assert.equal(p.api.calls.post.length, 0);
});

test('后台先核对或之前的响应因切页丢失，重新打开菜品后旧记录不再可点', async t => {
  const p = mount(t, { rules: () => ok(pending()) });
  await h.flush();
  const slow = h.deferred();
  p.setRead(() => slow.promise);
  await p.click('菜品');
  p.setRead(() => ok(panel()));
  await p.click('任务');
  slow.resolve(ok({ ...panel('menu'), pendingChanged: true }));
  await h.flush();
  p.setRules(() => ok(automation()));
  p.setRead(() => ok(panel('menu')));
  await p.click('菜品');
  assert.doesNotMatch(p.text(), /小游戏核对 2 项/);
  assert.equal(p.button('标记已核对'), undefined);
  assert.equal(p.api.calls.post.length, 0);
});

test('手动换菜后区分原始回执和当前库存，不影响另一笔仍待核对的补货', async t => {
  const p = mount(t, { read: () => ok(panel()) });
  await h.flush();
  const menu = panel('menu');
  menu.actions[0] = { ...menu.actions[0], kind: 'replace', label: '换菜', detail: '免费上架' };
  p.setRead(() => ok(menu));
  await p.click('菜品');
  await p.click('换菜');
  p.api.setPost(() => ok({ confirmed: false, message: '原请求结果未知' }));
  await p.click('确认执行');
  assert.match(p.text(), /操作未确认.*原请求结果未知/);
  const other = pending();
  other.pendingItems = [{ ...other.pendingItems[0], label: '另一笔补货' }];
  p.setRules(() => ok({ ...other, pending: 1 }));
  p.setRead(() => ok({ ...panel('menu'), actions: [] }));
  await p.click('刷新');
  assert.match(p.text(), /暂停所有付费操作.*另一笔补货.*上次换菜的原始回执未确认.*当前槽位/s);
  assert.doesNotMatch(p.text(), /操作未确认|操作已确认/);
  assert.equal(p.api.calls.post.length, 1);
});

async function expand(page, title) {
  const toggle = h.buttonsOf(page.root).find(el => h.textOf(el).includes(title));
  assert.ok(toggle, title);
  h.click(toggle);
  await h.flush();
}

test('补岗需输入目标并单独授权，包含好友和自动偷吃时逐项告知，取消不发请求', async t => {
  const p = mount(t);
  await h.flush();
  p.api.setPost((_url, body) => ok({ ...automation(), revision: `revision-${p.api.calls.post.length}`, policy: body.policy }));
  await expand(p, '托管与预算');
  await setSwitch(p, '开启餐厅托管', true);
  await setSwitch(p, '自动雇佣', true);
  assert.equal(p.button('保存设置').props.disabled, true);
  const input = async (index, value) => {
    const fields = h.findAll(p.root, el => el.tag === 'input' && el.props.type === 'number');
    fields[index].props.onInput({ target: { value: String(value) } });
    await h.flush();
  };
  await input(0, 100);
  await input(1, 15);
  await input(2, 21);
  assert.equal(p.button('保存设置').props.disabled, true);
  await input(2, 2);
  await input(5, 12);
  await p.click('保存设置');
  assert.match(p.text(), /允许自动雇佣.*一号.*厨师 2.*6 小时.*仅系统员工.*12.*100.*15/s);
  await p.click('取消');
  assert.equal(p.api.calls.post.length, 0);
  await setSwitch(p, '允许雇佣好友', true);
  await setSwitch(p, '自动偷吃', true);
  await p.click('保存设置');
  assert.match(p.text(), /允许自动偷吃和雇佣.*物品损失.*好友.*12/s);
  await p.click('接受风险并保存');
  const [post] = p.api.calls.post;
  assert.equal(post.body.acceptMoochRisk, true);
  assert.equal(post.body.acceptHireCost, true);
  assert.equal(post.body.policy.hireFriends, true);
  assert.equal(post.body.policy.hireCook, 2);
  assert.equal(p.api.calls.post.length, 1);
  await input(5, 13);
  await p.click('保存设置');
  assert.match(p.text(), /允许自动雇佣.*13/s);
  assert.doesNotMatch(p.text(), /允许自动偷吃/);
  p.account.currentAccount.gid = '202';
  await h.flush();
  assert.equal(p.button('接受风险并保存'), undefined);
  assert.equal(p.api.calls.post.length, 1);
});

test('雇佣确认展示员工与工资，只提交当前账号的报价编号，未开店不提供入口', async t => {
  const p = mount(t, { read: ({ view }) => {
    const data = panel(view);
    if (view === 'staff') {
      data.coins = 77;
      Object.assign(data.actions[0], { label: '雇佣', kind: 'hire', cost: 4, detail: '雇佣系统员工担任厨师，6 小时，薪资 4 美食金币。' });
      data.rows[0].label = '厨师';
    }
    return ok(data);
  } });
  await h.flush();
  await p.click('员工');
  assert.match(p.text(), /可用美食金币.*77/s);
  assert.match(p.text(), /厨师/);
  await p.click('雇佣 · 4 美食金币');
  assert.match(p.text(), /一号.*厨师.*6 小时.*4 美食金币/s);
  p.api.setPost(() => ok({ confirmed: true, message: '雇佣成功' }));
  await p.click('确认执行');
  assert.deepEqual(p.api.calls.post, [{ url: '/api/restaurant/operate', accountId: 'a', body: { quoteId } }]);
  p.setRead(() => ok(preview('staff')));
  await p.click('刷新');
  assert.match(p.text(), /暂未确认开店/);
  assert.doesNotMatch(p.text(), /仅可操作|可用美食金币|数据不完整/);
});

test('直接核对免费换菜只读菜品，已核对的记录不冒充回执收入，切号移除旧统计', async t => {
  const current = pending();
  current.pendingItems[0].view = 'menu';
  current.pendingItems[0].cost = 0;
  const p = mount(t, { rules: () => ok(current) });
  await h.flush();
  const a = { day: '2026-12-30', action: 'hire', label: '雇佣员工', automatic: true, paid: '18', coins: '0', xp: '0',
    confirmed: 1, checked: 0, rejected: 0, reconciled: 0 };
  const b = { ...a, label: '换菜', action: 'replace', confirmed: 0, paid: '0', reconciled: 1, automatic: false };
  const older = { ...a, day: '2026-12-29', paid: '16', coins: '5' };
  const history = { day: a.day, entries: [a, b, older], recent: [
    { ...b, at: Date.now(), updatedAt: Date.now(), status: 'reconciled' },
    { ...a, at: Date.now(), updatedAt: Date.now(), status: 'confirmed' },
  ] };
  p.setRules(() => ok({ ...automation(), history }));
  p.setRead(({ view }) => ok({ ...panel(view), pendingChanged: true }));
  await p.click('重新核对菜品');
  assert.equal(p.reads.at(-1).view, 'menu');
  assert.equal(p.api.calls.post.length, 0);
  assert.doesNotMatch(p.text(), /项待核对/);
  await expand(p, '经营记录');
  assert.match(p.text(), /确认支出.*18.*雇佣员工.*已核对/s);
  await p.click('近 7 天');
  assert.match(p.text(), /确认支出.*34/s);
  await p.click('仅手动');
  assert.doesNotMatch(p.text(), /雇佣员工/);
  assert.match(p.text(), /换菜.*已核对/s);
  p.setRules(() => ok(automation()));
  p.account.currentAccount.gid = '202';
  await h.flush();
  assert.doesNotMatch(p.text(), /确认支出|经营记录.*已核对/s);
});

test('付费偷师默认关闭，单独确认限额，取消不交，下次提高日预算重新确认', async t => {
  const p = mount(t);
  await h.flush();
  p.api.setPost((_url, body) => ok({ ...automation(), revision: `revision-${p.api.calls.post.length}`, policy: body.policy }));
  await expand(p, '托管与预算');
  await setSwitch(p, '允许付费偷师', true);
  assert.equal(p.button('保存设置').props.disabled, true);
  const set = async (index, value) => {
    const fields = h.findAll(p.root, el => el.tag === 'input' && el.props.type === 'number');
    fields[index].props.onInput({ target: { value: String(value) } });
    await h.flush();
  };
  await set(0, 1900);
  await set(1, 200);
  await set(2, 800);
  await p.click('保存设置');
  assert.match(p.text(), /允许付费偷师.*一号.*最多 800 美食金币.*收回.*1900.*保留 200/s);
  await p.click('取消');
  assert.equal(p.api.calls.post.length, 0);
  await p.click('保存设置');
  await p.click('接受风险并保存');
  assert.deepEqual(p.api.calls.post[0].body, {
    revision: 'a1', acceptStudyCost: true,
    policy: { ...automation().policy, dailyCoins: 1900, reserveCoins: 200, studyTuition: true, studyMaxCoins: 800 },
  });
  await set(0, 2000);
  await p.click('保存设置');
  assert.match(p.text(), /允许付费偷师.*2000/s);
  p.account.currentAccount.gid = '900';
  await h.flush();
  assert.equal(p.button('接受风险并保存'), undefined);
  assert.equal(p.api.calls.post.length, 1);
});

test('派遣额度只在人工确认后解除，不能把预留记成支出或自动结算', async t => {
  const policy = { ...automation(), tuitionHeld: 500,
    tuitionItem: { at: Date.now() - 120000, id: 'opaque', label: '游戏内处理学费', cost: 500, canCheck: true } };
  const p = mount(t, { rules: () => ok(policy) });
  await h.flush();
  assert.match(p.text(), /偷师预留 500 美食金币/);
  await p.click('已在游戏处理学费');
  assert.match(p.text(), /结束 500 美食金币的预留.*今天暂停付费/s);
  await p.click('取消');
  assert.equal(p.api.calls.post.length, 0);
  p.api.setPost(() => ok({ ...automation(), revision: 'a2', paymentBlocked: true }));
  await p.click('已在游戏处理学费');
  await p.click('已在小游戏核对');
  assert.deepEqual(p.api.calls.post, [{ url: '/api/restaurant/automation', accountId: 'a',
    body: { revision: 'a1', checkedReceiptId: 'opaque' } }]);
  assert.match(p.text(), /预留已结束.*未提交结算或记入支出/);
  assert.doesNotMatch(p.text(), /偷师预留 500 美食金币|额度未退还/);
});
