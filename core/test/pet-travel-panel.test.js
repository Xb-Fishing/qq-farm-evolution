'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { WEB, vue, compileSfcModule, render, makeNode, textOf, buttonsOf, click, flush, apiMock, findAll, deferred,
  fingerprintOf } = require('./activity-availability.test');

const files = ['components/activity/PetTravelPanel.vue', 'components/activity/TravelRewards.vue', 'composables/useGamePanel.ts']
  .map(file => path.join(WEB, 'src', file));
const before = files.map(fingerprintOf);
after(() => { assert.deepEqual(files.map(fingerprintOf), before); });
const response = data => ({ data: { ok: true, data } });
const button = (root, label) => buttonsOf(root).find(node => textOf(node).trim() === label);
function panel() {
  return {
    policy: { smart: false, dailyGold: 0, autoRewards: false, autoDepart: false, autoClaim: false, count: 1,
      dogId: 0, foodId: 0, toyId: 0 },
    revision: 'first', spent: 0,
    travel: {
      now: 1797057000, stage: 'home', stamp: 'first', level: 2, exp: '0', guardKnown: true, canStart: true,
      dogs: [{ id: 1, name: '牧羊犬', state: 'idle' }], toys: [{ id: 70110000, name: '绣花', count: 2 }],
      foods: [{ id: 8010011, name: '宠物香肠', count: 3, unlocked: true, destination: '成都' }],
      plan: { reason: '规划行程', foodId: 8010011, toyId: 70110000 },
      reviews: [], letters: [], stops: [], luggage: [], starterItems: [], companions: [],
      progress: {
        cities: 0, cards: 5, bookReady: 1, passReady: 1,
        album: { status: 'available', tiers: [5, 10, 20, 30, 40].map((target, i) => ({ id: i + 1, target, status: i ? 'locked' : 'ready' })) },
        pass: { status: 'available', starts: 1796954400, ends: 1799510399, level: 2, score: '0', tiers: [
          { id: 1, status: 'claimed', rewards: [] }, { id: 2, status: 'ready', rewards: [{ name: '点券', count: '20' }] },
        ] },
      },
    },
  };
}

function mount(t, api, showRoster = false) {
  const account = vue.ref('one');
  const root = makeNode('root');
  // Render actual controls and dialogs. Only the CSS transition needs a browser.
  const runtime = { ...vue, Transition: (_props, { slots }) => slots.default?.() };
  const Parent = compileSfcModule(files[0], spec => {
    if (spec === 'vue') return runtime;
    if (spec === '@/api') return { __esModule: true, default: api.instance };
  });
  render(vue.h({ setup: () => () => vue.h(Parent, { key: account.value, accountId: account.value, showRoster }) }), root);
  t.after(() => render(null, root));
  async function press(label) {
    const target = button(root, label);
    assert.ok(target, label);
    assert.ok(!target.props.disabled, `${label} is enabled`);
    click(target);
    await flush();
  }
  return { root, account, press };
}

function journalResponseError(code) {
  const { message, status } = require('../src/services/operation-error-meta').travelPanelError(code);
  return Object.assign(new Error('Request failed'), { response: { status, data: { ok: false, code, error: message } } });
}

test('journal read and write refusals render a diagnostic and allow recovery through the existing read', async t => {
  const api = apiMock();
  const unreadable = journalResponseError('FEATURE_JOURNAL_UNREADABLE');
  const invalid = journalResponseError('FEATURE_JOURNAL_INVALID');
  api.setGet(async () => { throw unreadable; });
  const { root, press } = mount(t, api);
  const alert = () => findAll(root, node => node.props.role === 'alert').map(textOf).join('');
  await flush();
  assert.match(alert(), /保留原记录.*版本.*FEATURE_JOURNAL_UNREADABLE/);
  assert.equal(button(root, '领取免费档'), undefined);
  assert.equal(api.calls.get.length, 1);
  assert.deepEqual(api.calls.post, []);

  api.setGet(() => response(panel()));
  await press('刷新行程');
  assert.equal(alert(), '');
  api.setPost(async () => { throw invalid; });
  await press('领取免费档');
  assert.match(alert(), /保留原记录.*版本.*FEATURE_JOURNAL_INVALID/);
  assert.equal(button(root, '领取免费档')?.props.disabled ?? true, true);
  assert.equal(api.calls.get.length, 2);
  assert.equal(api.calls.post.length, 1);
  await press('刷新行程');
  assert.equal(alert(), '');
  assert.equal(button(root, '领取免费档').props.disabled, false);
  assert.equal(api.calls.get.length, 3);
  assert.equal(api.calls.post.length, 1);
});

test('旧设置无法还原时说明原件和用量已保留，可直接核对设置，提示不会代用户重新授权', async t => {
  const api = apiMock();
  api.setGet(() => response({ ...panel(), policyRecovered: true }));
  const { root, press } = mount(t, api);
  await flush();
  assert.match(textOf(root), /游历记录已恢复，托管已暂停/);
  assert.match(textOf(root), /已备份原记录，保留已有订单和今日用量/);
  await press('核对托管设置');
  assert.equal(button(root, '托管设置').props['aria-pressed'], true);
  assert.equal(api.calls.get.length, 1);
  assert.equal(api.calls.post.length, 0);
  api.setGet(() => response(panel()));
  await press('刷新行程');
  assert.doesNotMatch(textOf(root), /游历记录已恢复/);
});

test('late journal diagnostics are ignored after switching account or unmounting travel', async t => {
  const api = apiMock();
  const read = deferred();
  const submit = deferred();
  api.setGet((_url, config) => config.headers['x-account-id'] === 'one' ? read.promise : response(panel()));
  api.setPost(() => submit.promise);
  const { root, account, press } = mount(t, api);
  await flush();
  account.value = 'two';
  await flush();
  read.reject(journalResponseError('FEATURE_JOURNAL_UNREADABLE'));
  await flush();
  assert.doesNotMatch(textOf(root), /FEATURE_JOURNAL/);
  await press('领取免费档');
  render(null, root);
  submit.reject(journalResponseError('FEATURE_JOURNAL_INVALID'));
  await flush();
  assert.equal(textOf(root), '');
  assert.deepEqual(api.calls.get.map(call => call.accountId), ['one', 'two']);
  assert.deepEqual(api.calls.post.map(call => call.accountId), ['two']);
});

test('a free claim renders actual tiers, sends only a stamp and action, and prevents duplicate submissions', async t => {
  const api = apiMock();
  const load = deferred();
  const submit = deferred();
  api.setGet(() => load.promise);
  api.setPost(() => submit.promise);
  const { root, press } = mount(t, api);
  await vue.nextTick();
  assert.match(textOf(root), /正在读取行程/);
  assert.equal(api.calls.get.length, 1);
  const data = panel();
  load.resolve(response(data));
  await flush();
  const text = textOf(root);
  for (const pattern of [/川蜀纪行/, /纪行积分\s*0/, /北京时间/, /已领取/, /点券\s*×\s*20/, /40 张/, /未达标/])
    assert.match(text, pattern);
  await press('领取免费档');
  const second = button(root, '领取免费档');
  assert.equal(second.props.disabled, true);
  click(second);
  assert.deepEqual(api.calls.post, [{ url: '/api/activity/pet-travel/action', accountId: 'one', body: { stamp: 'first', action: 'pass' } }]);
  const updated = panel();
  updated.travel.progress.passReady = 0;
  updated.travel.progress.pass.tiers[1].status = 'claimed';
  updated.travel.stamp = 'second';
  submit.resolve(response({ ...updated, message: '已领取纪行奖励' }));
  await flush();
  assert.equal(button(root, '领取免费档'), undefined);
  assert.match(textOf(root), /已领取纪行奖励/);
  api.setPost(() => response({ ...updated, failed: true, message: '领取条件已变化' }));
  await press('领取 5 张奖励');
  assert.deepEqual(api.calls.post.at(-1).body, { action: 'album', stamp: 'second' });
  assert.match(textOf(root), /领取条件已变化/);
});

test('unlisted, failed, pending, ending, expired and incomplete rewards cannot show active controls', async t => {
  const api = apiMock();
  const data = panel();
  api.setGet(() => response(structuredClone(data)));
  const { root, press } = mount(t, api);
  await flush();
  const { pass, album } = data.travel.progress;
  album.status = 'review';
  for (const [status, reason] of [['error', /读取失败/], ['unlisted', /未下发/], ['cooldown', /暂未允许/],
    ['review', /核对领取/], ['syncing', /已领档位仍在同步/]]) {
    pass.status = status;
    await press('刷新行程');
    assert.match(textOf(root), reason);
    assert.equal(button(root, '领取免费档'), undefined);
    assert.equal(button(root, '领取 5 张奖励'), undefined);
  }
  pass.status = 'available';
  pass.ends = data.travel.now + 30;
  await press('刷新行程');
  assert.match(textOf(root), /临近结束/);
  assert.doesNotMatch(textOf(root), /档免费奖励可领/);
  assert.equal(button(root, '领取免费档'), undefined);
  pass.ends = data.travel.now;
  await press('刷新行程');
  assert.doesNotMatch(textOf(root), /川蜀纪行/);
  delete pass.ends;
  pass.tiers = [];
  await press('刷新行程');
  assert.equal(button(root, '领取免费档'), undefined);
  assert.equal(api.calls.post.length, 0);
});

test('read and diary errors differ from emptiness, stale panels cannot write, a refresh restores the panel', async t => {
  const api = apiMock();
  api.setGet(() => response(panel()));
  const { root, press } = mount(t, api);
  await flush();
  api.setGet(() => response({ entries: [] }));
  await press('游历日记');
  assert.match(textOf(root), /暂无游历日记/);
  api.setGet(() => ({ data: { ok: false, error: '未能读取日记' } }));
  await press('游历日记');
  assert.match(textOf(root), /未能读取日记/);
  assert.doesNotMatch(textOf(root), /暂无游历日记/);
  await press('行程与行囊');
  api.setGet(() => response({}));
  await press('刷新行程');
  assert.match(textOf(root), /状态不完整/);
  assert.equal(button(root, '领取免费档').props.disabled, true);
  api.setGet(() => response(panel()));
  await press('刷新行程');
  assert.ok(!button(root, '领取免费档').props.disabled);
  assert.equal(api.calls.post.length, 0);
});

test('switching accounts and unmounting cancels an in-flight request and rejects a changed final dispatch header', async t => {
  const api = apiMock();
  let config;
  const pending = deferred();
  api.setGet(() => response(panel()));
  api.setPost((_url, _body, settings) => { config = settings; return pending.promise; });
  const { root, press, account } = mount(t, api);
  await flush();
  await press('领取免费档');
  const transform = config.transformRequest[0];
  assert.throws(() => transform({}, { 'x-account-id': 'two' }), /账号已变化/);
  const headers = { 'x-account-id': 'one' };
  assert.equal(transform({ action: 'pass' }, headers), JSON.stringify({ action: 'pass' }));
  assert.equal(headers['Content-Type'], 'application/json');
  api.setGet(() => response({ ...panel(), unavailable: true, travel: undefined, notice: '尚未开放游历' }));
  account.value = 'two';
  await flush();
  assert.equal(config.signal.aborted, true);
  assert.throws(() => transform({}, headers), /账号已变化/);
  pending.resolve(response({ ...panel(), message: '旧账号领取结果' }));
  await flush();
  assert.equal(api.calls.get.at(-1).accountId, 'two');
  assert.match(textOf(root), /尚未开放游历/);
  assert.doesNotMatch(textOf(root), /旧账号领取结果|领取免费档/);
  const late = deferred();
  let signal;
  api.setGet((_url, settings) => { signal = settings.signal; return late.promise; });
  await press('刷新行程');
  render(null, root);
  assert.equal(signal.aborted, true);
  late.resolve(response(panel()));
  await flush();
  assert.equal(textOf(root), '');
});

test('smart spending needs confirmation and free-only settings survive refresh without enabling departure', async t => {
  const api = apiMock();
  const data = panel();
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, body) => {
    data.policy = body.policy;
    data.revision = 'second';
    return response({ policy: body.policy, revision: data.revision, spent: 0 });
  });
  const { root, press } = mount(t, api);
  await flush();
  await press('开启智能托管');
  assert.equal(api.calls.post.length, 0);
  assert.match(textOf(root), /仅用现有库存/);
  await press('取消');
  assert.equal(api.calls.post.length, 0);
  await press('托管设置');
  const free = findAll(root, node => node.tag === 'label' && textOf(node).includes('自动领取图册奖励'))[0];
  const input = findAll(free, node => node.tag === 'input')[0];
  input.props['onUpdate:modelValue'](true);
  await flush();
  await press('刷新行程');
  await press('保存游历设置');
  const saved = api.calls.post[0];
  assert.equal(saved.accountId, 'one');
  assert.equal(saved.url, '/api/activity/pet-travel/policy');
  assert.equal(saved.body.policy.autoRewards, true);
  assert.equal(saved.body.policy.smart || saved.body.policy.autoClaim || saved.body.policy.autoDepart, false);
  await press('行程与行囊');
  assert.match(textOf(root), /已开启自动领取/);
  await press('开启智能托管');
  await press('确定');
  assert.equal(api.calls.post.at(-1).body.revision, 'second');
  assert.equal(api.calls.post.at(-1).body.policy.smart, true);
  assert.equal(api.calls.post.at(-1).body.acceptGold, false);
});

test('mounted travel settings edit inventory order and gold choices locally, confirm once and reload by account', async t => {
  const api = apiMock();
  const one = panel();
  Object.assign(one.policy, { dailyGold: 12000, foodPriority: [8010011], buyFoodIds: [] });
  Object.assign(one.travel.foods[0], { goldSupply: true });
  one.travel.foods.push(
    { id: 8010021, name: '红薯干', count: 0, unlocked: true, goldSupply: true },
    { id: 8010014, name: '麻婆豆腐', count: 2, unlocked: false, goldSupply: false },
  );
  const two = structuredClone(one);
  two.policy.foodPriority = [8010021];
  two.policy.buyFoodIds = [8010011];
  two.revision = 'account-two';
  api.setGet((_url, config) => response(structuredClone(config.headers['x-account-id'] === 'one' ? one : two)));
  api.setPost((_url, body) => {
    one.policy = JSON.parse(JSON.stringify(body.policy));
    one.revision = 'saved';
    return response({ policy: one.policy, revision: one.revision, spent: 0 });
  });
  const { root, account, press } = mount(t, api);
  const byLabel = label => findAll(root, node => node.props?.['aria-label'] === label)[0];
  const addFood = async id => {
    const select = byLabel('添加库存优先食物');
    assert.ok(select, 'mounted stock priority selector');
    select.props.onChange({ target: { value: String(id) } });
    await flush();
  };
  const pressLabel = async label => {
    const control = byLabel(label);
    assert.ok(control && !control.props.disabled, label);
    click(control);
    await flush();
  };
  await flush();
  await press('开启智能托管');
  assert.match(textOf(root), /12,000.*空名单.*仅用现有库存/);
  await press('取消');
  await press('托管设置');
  const toggle = findAll(root, node => node.tag === 'label' && textOf(node).includes('智能托管游历'))[0];
  findAll(toggle, node => node.tag === 'input')[0].props['onUpdate:modelValue'](true);
  await flush();
  const portions = byLabel('智能托管个人出游份数');
  assert.ok(portions);
  portions.props['onUpdate:modelValue'](4);
  byLabel('智能托管个人出游玩具').props['onUpdate:modelValue'](0);
  await flush();
  await addFood(8010021);
  await addFood(8010014);
  await pressLabel('上移麻婆豆腐');
  await pressLabel('下移宠物香肠');
  await pressLabel('移除宠物香肠');
  assert.match(textOf(root), /麻婆豆腐 · 未解锁/);
  assert.match(textOf(root), /红薯干 · 缺货/);
  assert.equal(byLabel('补购麻婆豆腐'), undefined);
  assert.equal(byLabel('补购红薯干').props.checked, false);
  byLabel('补购红薯干').props.onChange();
  await flush();
  await press('保存游历设置');
  assert.match(textOf(root), /个人出游每次使用 4 份食物，不带玩具/);
  assert.match(textOf(root), /麻婆豆腐 → 红薯干.*12,000.*允许补购：红薯干/);
  await press('取消');
  assert.deepEqual(api.calls.post, []);
  await press('保存游历设置');
  const confirm = button(root, '确定');
  click(confirm);
  click(confirm);
  await flush();
  assert.equal(api.calls.post.length, 1);
  assert.equal(api.calls.post[0].accountId, 'one');
  assert.equal(api.calls.post[0].body.revision, 'first');
  assert.equal(api.calls.post[0].body.policy.smartCount, 4);
  assert.equal(api.calls.post[0].body.policy.smartToyId, 0);
  assert.equal(api.calls.post[0].body.acceptGold, true);
  assert.deepEqual(api.calls.post[0].body.policy.foodPriority, [8010014, 8010021]);
  assert.deepEqual(api.calls.post[0].body.policy.buyFoodIds, [8010021]);
  await press('行程与行囊');
  await press('托管设置');
  assert.equal(byLabel('补购红薯干').props.checked, true);
  assert.match(textOf(root), /个人出游 · 4 份/);
  assert.match(textOf(root), /1\. 麻婆豆腐/);
  await press('刷新行程');
  await press('仅用库存');
  await press('保存游历设置');
  assert.match(textOf(root), /空名单.*仅用现有库存/);
  account.value = 'two';
  await flush();
  assert.equal(button(root, '确定'), undefined);
  await press('开启智能托管');
  assert.match(textOf(root), /库存优先级：红薯干.*允许补购：宠物香肠/);
  assert.equal(api.calls.post.length, 1);
});

test('a user choice of no toy survives refresh and is respected by departure confirmation', async t => {
  const api = apiMock();
  api.setGet(() => response(panel()));
  const { root, press } = mount(t, api);
  await flush();
  const selects = findAll(root, n => n.tag === 'select');
  const toy = selects.find(n => textOf(n).includes('不带玩具'));
  toy.props['onUpdate:modelValue'](0);
  await flush();
  await press('刷新行程');
  await press('出发游历');
  const modal = findAll(root, n => n.props.role === 'dialog')[0];
  assert.match(textOf(modal), /目标成都/);
  assert.doesNotMatch(textOf(modal), /绣花|熊猫基地/);
  await press('取消');
  assert.equal(api.calls.post.length, 0);
});

test('join-only confirmation does not authorize gold spending or solo departure', async t => {
  const api = apiMock();
  const data = panel();
  data.policy.dailyGold = 18000;
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, request) => response({ policy: request.policy, revision: 'updated', spent: 0 }));
  const { root, press } = mount(t, api);
  await flush();
  await press('托管设置');
  await press('选中同游与互助');
  assert.match(textOf(root), /接受邀请只需空闲宠物，不带食物和玩具，也不会购买补给/);
  assert.doesNotMatch(textOf(root), /同游缺粮时补足本次行囊/);
  assert.match(textOf(root), /没有合适邀请就留在家里/);
  await press('保存游历设置');
  const modal = findAll(root, n => n.props.role === 'dialog')[0];
  assert.match(textOf(modal), /接受邀请只派出宠物，不携带食物或玩具，不购买补给/);
  assert.doesNotMatch(textOf(modal), /每天最多花费/);
  assert.equal(api.calls.post.length, 0);
  await press('确定');
  const { policy, acceptGold } = api.calls.post[0].body;
  assert.ok(policy.autoJoin && !policy.buyJoinFood && !acceptGold);
  assert.ok(!policy.smart && !policy.autoDepart);
});

test('selecting automatic cooperation is a draft until the owner confirms, and pausing disables outgoing actions', async t => {
  const api = apiMock();
  const data = panel();
  data.policy.smart = true;
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, request) => {
    data.policy = request.policy;
    data.revision += 'a';
    return response({ policy: data.policy, revision: data.revision, spent: 0 });
  });
  const { root, press } = mount(t, api);
  await flush();
  await press('托管设置');
  await press('选中同游与互助');
  await press('保存游历设置');
  assert.match(textOf(root), /接受邀请只派出宠物，不携带食物或玩具，不购买补给/);
  assert.match(textOf(root), /每种至少保留一张/);
  await press('取消');
  assert.equal(api.calls.post.length, 0);
  await press('保存游历设置');
  await press('确定');
  const { policy, acceptSocial, acceptFragments } = api.calls.post[0].body;
  assert.equal(acceptSocial, true);
  assert.equal(acceptFragments, false);
  assert.ok(policy.autoInvite && policy.autoJoin && policy.autoAsk && policy.autoGive && policy.autoReceive);
  assert.ok(!policy.autoDecline && !policy.autoMark && !policy.dailyFragments);
  await press('暂停托管');
  const stopped = api.calls.post[1].body.policy;
  assert.ok(Object.keys(stopped).filter(k => k.startsWith('auto') || k === 'smart').every(k => !stopped[k]));
});

test('manual join and card receipts use opaque references, cancel never sends and an account change drops a pending invitation', async t => {
  const api = apiMock();
  const team = { friends: [], incoming: [{ name: '小满', ref: 'scope-one', count: 2, ends: 1797057400, available: true }] };
  const mail = { id: 1700001, kind: 1, name: '小满', ref: 'mail-one', claim: true };
  api.setGet(url => response(url.endsWith('/friends') ? team : url.endsWith('/cards')
    ? { inventory: [], peers: [], mail: [mail], inboxKnown: true } : panel()));
  api.setPost(() => response({ ...panel(), message: '已完成' }));
  const { root, press, account } = mount(t, api);
  await flush();
  await press('好友同游');
  await press('接受并出发');
  assert.match(textOf(root), /与 小满 同游，邀请时长 8 小时/);
  await press('取消');
  assert.equal(api.calls.post.length, 0);
  await press('接受并出发');
  await press('确定');
  assert.deepEqual(api.calls.post[0].body, { stamp: 'first', action: 'start', partner: 'scope-one', dogId: 1 });
  await press('明信片');
  await press('收下');
  await press('确定');
  assert.deepEqual(api.calls.post[1].body, { stamp: 'first', action: 'claimCard', ref: 'mail-one' });
  await press('好友同游');
  await press('接受并出发');
  account.value = 'two';
  await flush();
  assert.doesNotMatch(textOf(root), /小满|接受邀请并出发/);
  assert.equal(api.calls.post.length, 2);
});

test('a late inbox response is ignored on account switch and outgoing buttons never appear over an error', async t => {
  const api = apiMock();
  const delayed = deferred();
  api.setGet((url, options) => url.endsWith('/friends') && options.headers['x-account-id'] === 'one'
    ? delayed.promise : response(panel()));
  const { root, account, press } = mount(t, api);
  await flush();
  await press('好友同游');
  account.value = 'two';
  await flush();
  delayed.resolve(response({ incoming: [{ name: '前一个账号', count: 1, available: true }], friends: [] }));
  await flush();
  api.setGet(() => response({}));
  await press('好友同游');
  assert.match(textOf(root), /好友信息不完整/);
  assert.doesNotMatch(textOf(root), /前一个账号|接受并出发/);
  await press('明信片');
  assert.match(textOf(root), /图册内容不完整/);
  assert.equal(api.calls.post.length, 0);
});

test('already unlocked bonus tiers use the same claim and never send a purchase or a client-selected reward', async t => {
  const api = apiMock();
  const data = panel();
  const pass = data.travel.progress.pass;
  pass.tiers[0].conditions = [{ current: '200', target: '200', reached: true }];
  pass.tiers[1].conditions = [{ current: '123', target: '456', reached: false }];
  pass.bonusReady = 1;
  Object.assign(pass.tiers[1], { freeStatus: 'claimed', bonusStatus: 'ready', bonus: [{ name: '绘卷', count: 2 }] });
  api.setGet(() => response(data));
  api.setPost(() => response({ ...data, message: '已收取' }));
  const { root, press } = mount(t, api);
  await flush();
  assert.match(textOf(root), /已达标 200 \/ 200/);
  assert.match(textOf(root), /进度 123 \/ 456/);
  assert.match(textOf(root), /免费 · 已领取/);
  assert.match(textOf(root), /进阶 · 可领取/);
  assert.match(textOf(root), /绘卷\s*×\s*2/);
  assert.equal(button(root, '领取免费档'), undefined);
  await press('领取已解锁奖励');
  assert.deepEqual(api.calls.post, [{ url: '/api/activity/pet-travel/action', accountId: 'one', body: { stamp: 'first', action: 'pass' } }]);
});

test('local unread hints survive a failed read, reset on account switch and never acknowledge the game', async t => {
  const api = apiMock();
  const data = panel();
  data.travel.unread = { atlas: true, party: true, diary: true };
  let fail = true;
  api.setGet(url => url.endsWith('/diaries') ? (fail ? { data: { ok: false, error: '繁忙' } } : response({ entries: [] }))
    : url.endsWith('/friends') ? response({ friends: [], incoming: [] }) : response(data));
  const { root, press, account } = mount(t, api);
  const count = () => findAll(root, node => node.props['aria-label'] === '有新内容').length;
  await flush();
  assert.equal(count(), 3);
  await press('游历日记');
  assert.equal(count(), 3);
  fail = false;
  await press('游历日记');
  assert.equal(count(), 2);
  await press('好友同游');
  assert.equal(count(), 1);
  await press('探索地图');
  assert.equal(count(), 0);
  account.value = 'two';
  await flush();
  assert.equal(count(), 3);
  assert.equal(api.calls.post.length, 0);
});

test('better-route spending requires explicit review, and switching it off saves immediately', async t => {
  const api = apiMock(), data = panel();
  Object.assign(data.policy, { smart: true, dailyGold: 12000, buyFoodIds: [8010011] });
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, body) => {
    data.policy = JSON.parse(JSON.stringify(body.policy));
    data.revision += 'x';
    return response(structuredClone(data));
  });
  const { root, press } = mount(t, api);
  await flush();
  await press('托管设置');
  const toggle = async checked => {
    const [label] = findAll(root, node => node.tag === 'label' && textOf(node).includes('为更优路线补购食物'));
    const [input] = findAll(label, node => node.tag === 'input');
    input.props['onUpdate:modelValue'](checked);
    await flush();
  };
  await toggle(true);
  assert.equal(api.calls.post.length, 0);
  await press('保存游历设置');
  assert.match(textOf(root), /确认允许为更优路线额外消耗金币.*12,000 金币.*宠物香肠/s);
  await press('取消');
  assert.equal(api.calls.post.length, 0);
  await press('保存游历设置');
  await press('确定');
  assert.equal(api.calls.post[0].body.acceptBetterRouteGold, true);
  assert.equal(api.calls.post[0].body.policy.buyForBetterRoute, true);
  await toggle(false);
  assert.equal(api.calls.post.length, 2);
  assert.equal(api.calls.post[1].body.acceptBetterRouteGold, undefined);
  assert.equal(api.calls.post[1].body.policy.buyForBetterRoute, false);
});

test('higher gold presets require confirmation and never restrict the separate manual purchase', async t => {
  const api = apiMock();
  const data = panel();
  Object.assign(data.policy, { smart: true, dailyGold: 60000 });
  data.spent = 60000;
  data.travel.canBuy = true;
  data.travel.foods[0].order = { goods: 30001, price: 10000, remaining: 2 };
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, body) => {
    if (body.action === 'buy') {
      data.travel.recent = { source: 'manual', message: '已购入游历食物', rewards: [] };
      return response({ ...structuredClone(data), message: data.travel.recent.message });
    }
    return response({ policy: body.policy, revision: 'second', spent: data.spent });
  });
  const { root, press } = mount(t, api);
  await flush();
  assert.match(textOf(root), /今日自动补给剩余\s*0\s*金币/);
  await press('查看宠物与行囊');
  assert.match(textOf(root), /当前还可购买\s*2\s*份/);
  assert.match(textOf(root), /实际时长以游戏行程为准/);
  await press('补买 1 份 · 10,000 金币');
  assert.match(textOf(root), /手动购买独立于每日自动补给额度/);
  await press('确定');
  assert.deepEqual(api.calls.post[0].body, { stamp: 'first', action: 'buy', foodId: 8010011, count: 1, cost: 10000 });
  assert.match(textOf(root), /手动\s*·\s*已购入游历食物/);
  await press('托管设置');
  await press('200,000');
  assert.equal(api.calls.post.length, 1);
  await press('保存游历设置');
  assert.match(textOf(root), /每天最多花费\s*200,000\s*金币/);
  await press('取消');
  assert.equal(api.calls.post.length, 1);
  await press('保存游历设置');
  await press('确定');
  assert.equal(api.calls.post[1].body.policy.dailyGold, 200000);
  assert.equal(api.calls.post[1].body.acceptGold, true);
});

test('the party panel shows operation sources and the actual restriction on an incoming invitation', async t => {
  const api = apiMock();
  const data = panel();
  api.setGet(url => response(url.endsWith('/friends') ? {
    friends: [], incoming: [{ name: '小满', ref: 'party-scope', count: 4, ends: 1797057400,
      available: false, reason: '暂无空闲宠物' }],
    result: { message: '同游邀请已发出，等待好友回应', source: 'auto' },
    joinResult: { message: '农场正在忙，本次未提交', source: 'manual' },
  } : data));
  const { root, press } = mount(t, api);
  await flush();
  await press('好友同游');
  assert.match(textOf(root), /自动\s*·\s*同游邀请已发出/);
  assert.match(textOf(root), /手动\s*·\s*农场正在忙/);
  assert.match(textOf(root), /暂无空闲宠物/);
  assert.equal(button(root, '接受并出发').props.disabled, true);
});

test('an empty bag allows a guest departure even with a legacy quotation, cancel and account switches discard it', async t => {
  const api = apiMock();
  const offer = { ref: 'live', count: 3, minutes: 720, name: '同行', ends: panel().travel.now + 120, available: true,
    topUp: { stamp: 'fresh', foodId: 8010011, name: '宠物香肠', price: 5000, cost: 10000, count: 2, stock: 1, remaining: 2 } };
  const team = { friends: [], incoming: [offer] };
  const data = panel();
  Object.assign(data.travel, { joinStamp: 'guest', foods: [], toys: [] });
  api.setGet(url => response(url.endsWith('/friends') ? structuredClone(team) : structuredClone(data)));
  api.setPost(() => response({ ...data, message: '已接受邀请' }));
  const { root, press, account } = mount(t, api);
  await flush();
  await press('好友同游');
  assert.equal(button(root, '补足行囊 · 10,000 金币'), undefined);
  await press('接受并出发');
  assert.match(textOf(root), /与 同行 同游，邀请时长 12 小时。无需食物和玩具，不会购买补给/);
  await press('取消');
  await press('接受并出发');
  account.value = 'two';
  await flush();
  assert.doesNotMatch(textOf(root), /接受邀请并出发|与 同行 同游/);
  assert.equal(api.calls.post.length, 0);
  await press('好友同游');
  await press('接受并出发');
  await press('确定');
  assert.deepEqual(api.calls.post.map(row => row.body), [{ action: 'start', dogId: 1, partner: 'live', stamp: 'guest' }]);
});

test('the upgrade day shows new confirmed and pending amounts without calling the old balance a payment', async t => {
  const api = apiMock();
  const data = panel();
  Object.assign(data, { goldDay: '2026-12-12', spent: 67000, legacyGold: 57000, confirmedGold: null });
  api.setGet(() => response(structuredClone(data)));
  const { root, press } = mount(t, api);
  await flush();
  await press('托管设置');
  assert.match(textOf(root), /旧记录 57,000 金币未区分确认金额.*更新后回执确认 0 金币.*待核对 10,000 金币/s);
  data.confirmedGold = 10000;
  await press('刷新行程');
  assert.match(textOf(root), /已占用 67,000 金币.*旧记录 57,000 金币.*更新后回执确认 10,000 金币/s);
  assert.doesNotMatch(textOf(root), /待核对 [\d,]+ 金币/);
});

test('refresh preserves an unsaved dog order and shows current reserved and confirmed amounts', async t => {
  const api = apiMock();
  const data = panel();
  Object.assign(data, { goldDay: '2026-12-12', spent: 20000, confirmedGold: 5000 });
  data.travel.awaitingSupply = true;
  data.travel.dogs.push({ id: 2, name: '比熊犬', state: 'guard' });
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, body) => {
    data.policy = JSON.parse(JSON.stringify(body.policy));
    data.revision += 'x';
    return response(data);
  });
  const { root, press } = mount(t, api);
  await flush();
  await press('托管设置');
  assert.match(textOf(root), /上次补给仍在核对/);
  assert.match(textOf(root), /2026-12-12.*已占用 20,000 金币.*回执确认 5,000 金币.*待核对 15,000 金币/s);
  await press('优先选择牧羊犬 · 空闲');
  await press('优先选择比熊犬 · 守卫中');
  await press('下移');
  data.confirmedGold = 20000;
  await press('刷新行程');
  assert.match(textOf(root), /回执确认 20,000 金币/);
  assert.match(textOf(root), /1 · 比熊犬.*2 · 牧羊犬/s);
  await press('保存游历设置');
  assert.deepEqual(api.calls.post[0].body.policy.dogPriority, [2, 1]);
  await press('移除');
  assert.match(textOf(root), /1 · 牧羊犬/);
  await press('清除排序');
  await press('保存游历设置');
  assert.deepEqual(api.calls.post[1].body.policy.dogPriority, []);
});

test('diary receipts move from the unmatched list to their trip once across paging, refresh and a failed retry', async t => {
  const api = apiMock();
  const row = { kind: 'letter', at: panel().travel.now, ref: 'letter', rewards: [{ name: '点券', count: '3' }] };
  const first = { entries: [{ title: '新旅途', rewards: [{ name: '金币', count: '7' }] }], otherReceipts: [row], next: '3' };
  const page = { entries: [{ title: '旧旅途', receipts: [row, { ...row, ref: 'settle', kind: 'settle' }] }], next: '3' };
  let fail = true;
  api.setGet(url => url.endsWith('cursor=3') ? (fail ? { data: { ok: false, error: '稍后再试' } } : response(page))
    : response(url.endsWith('/diaries') ? first : panel()));
  const { root, press, account } = mount(t, api);
  await flush();
  await press('游历日记');
  assert.match(textOf(root), /日记记录.*金币 × 7.*尚未匹配.*来信领奖/s);
  await press('查看更早的日记');
  assert.match(textOf(root), /稍后再试.*新旅途/s);
  fail = false;
  await press('查看更早的日记');
  assert.match(textOf(root), /旧旅途.*已确认领取.*来信领奖.*归家结算/s);
  assert.equal(textOf(root).match(/来信领奖/g).length, 1);
  assert.doesNotMatch(textOf(root), /尚未匹配|查看更早/);
  await press('刷新行程');
  assert.doesNotMatch(textOf(root), /旧旅途/);
  first.otherReceipts = [null];
  await press('游历日记');
  assert.match(textOf(root), /日记内容不完整/);
  assert.doesNotMatch(textOf(root), /新旅途|暂无游历日记/);
  account.value = 'two';
  await flush();
  assert.doesNotMatch(textOf(root), /来信领奖|日记内容不完整/);
  assert.equal(api.calls.post.length, 0);
});

test('面板可设置同游等待、静默个人行程，确认前没有请求，状态显示剩余时间', async t => {
  const api = apiMock();
  const data = panel();
  data.policy.smart = data.policy.autoClaim = data.policy.autoDepart = true;
  data.travel.stage = 'home';
  data.travel.canStart = true;
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, request) => {
    data.policy = JSON.parse(JSON.stringify(request.policy));
    data.revision = 'next';
    data.travel.invitationWait = { until: data.travel.now + 180, next: data.travel.now + 60 };
    return response({ policy: request.policy, revision: 'next', spent: 0 });
  });
  const { root, press } = mount(t, api);
  const on = async label => {
    const wrap = findAll(root, node => node.tag === 'label' && textOf(node).includes(label))[0];
    const input = findAll(wrap, node => node.tag === 'input')[0];
    input.props['onUpdate:modelValue'](true);
    await flush();
  };
  await flush();
  await press('托管设置');
  await on('优先接受同游邀请');
  assert.equal(button(root, '5 分钟').props['aria-pressed'], true);
  await press('3 分钟');
  assert.equal(button(root, '3 分钟').props['aria-pressed'], true);
  await on('静默时段继续个人游历');
  await press('保存游历设置');
  assert.match(textOf(root), /出发前最多等 3 分钟/);
  assert.match(textOf(root), /不互动、不换岗、不补购/);
  assert.equal(api.calls.post.length, 0);
  await press('确定');
  assert.equal(api.calls.post.length, 1);
  assert.equal(data.policy.quietTravel, true);
  assert.equal(data.policy.joinWaitMinutes, 3);
  assert.match(textOf(root), /等待同游.*还剩/s);
  data.travel.dailyQuiet = true;
  await press('刷新行程');
  assert.match(textOf(root), /静默时段不检查好友邀请/);
  assert.equal(api.calls.post.length, 1);
});

test('旧金币记录不平时明确今日只用库存，隐藏有矛盾的支出和余量，次日恢复', async t => {
  const api = apiMock();
  const data = panel();
  Object.assign(data, { goldDay: '2026-12-12', spent: 70000, confirmedGold: 70000, goldLocked: true });
  data.policy.smart = true;
  data.travel.canBuy = false;
  api.setGet(() => response(structuredClone(data)));
  const { root, press } = mount(t, api);
  await flush();
  await press('托管设置');
  assert.match(textOf(root), /旧金币记录已备份/);
  assert.match(textOf(root), /北京时间.*零点/);
  assert.doesNotMatch(textOf(root), /70,000|今日自动补给剩余|正在核对行囊或上一笔操作/);
  data.goldDay = '2026-12-13';
  data.goldLocked = false;
  data.spent = data.confirmedGold = 0;
  data.travel.canBuy = true;
  await press('刷新行程');
  assert.doesNotMatch(textOf(root), /旧金币记录已备份/);
  assert.match(textOf(root), /已占用 0 金币/);
});

test('看家排序单独启用和确认，支持休息宠物、移动、删除、清空并保留出游优先级', async t => {
  const api = apiMock();
  const data = panel();
  data.policy.dogPriority = [1];
  data.travel.dogs.push({ id: 2, name: '比熊犬', state: 'rest' });
  data.travel.guard = { known: true, current: 1, seconds: 8000, available: [2] };
  data.travel.dogs[0].state = 'guard';
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, body) => {
    data.policy = JSON.parse(JSON.stringify(body.policy));
    data.revision += 'x';
    return response(structuredClone(data));
  });
  const { root, press } = mount(t, api, true);
  await flush();
  await press('安排看家');
  assert.match(textOf(root), /安排比熊犬看家/);
  await press('取消');
  await press('托管设置');
  assert.match(textOf(root), /看家优先级/);
  await press('看家选牧羊犬 · 守卫中');
  await press('看家选比熊犬 · 休息中');
  await press('提前');
  await press('刷新行程');
  assert.match(textOf(root), /首选.*比熊犬.*备选 1.*牧羊犬/s);
  assert.equal(api.calls.post.length, 0);
  await press('保存游历设置');
  assert.match(textOf(root), /看家顺序.*比熊犬.*牧羊犬/s);
  await press('确定');
  const p = api.calls.post[0].body.policy;
  assert.deepEqual(p.guardPriority, [2, 1]);
  assert.deepEqual(p.dogPriority, [1]);
  assert.equal(p.rotateGuard, true);
  assert.equal(p.autoDepart, false);
  assert.equal(p.smart, false);
  await press('取消看家优先');
  assert.match(textOf(root), /首选.*牧羊犬/s);
  await press('清除看家排序');
  await press('保存游历设置');
  if (button(root, '确定')) await press('确定');
  assert.deepEqual(api.calls.post.at(-1).body.policy.guardPriority, []);
  assert.deepEqual(api.calls.post.at(-1).body.policy.dogPriority, [1]);
});

test('游历中在宠物列表前展示一次归家、行囊和同伴，探险满级、缺值及回家分别更新', async t => {
  const api = apiMock();
  const trip = panel();
  const end = Date.UTC(2026, 11, 21, 16, 8, 14) / 1000;
  Object.assign(trip.travel, { stage: 'traveling', start: end - 3600, now: end - 900, end, level: 12,
    exp: '1396', travelingName: '田园犬', luggage: [{ name: '川味干粮', count: 2 }], companions: ['团子', '毛球'] });
  trip.travel.progress.nextExp = 4200;
  api.setGet(() => response(structuredClone(trip)));
  const { root, press } = mount(t, api, true);
  await flush();
  const text = () => textOf(root).replace(/\s+/g, '');
  assert.match(text(), /探险Lv\.12.*经验1396\/4200.*预计归家.*00:08.*行囊川味干粮×2.*同行伙伴团子、毛球.*我的宠物/);
  for (const label of ['川味干粮', '团子、毛球', '00:08']) assert.equal(text().split(label).length, 2);
  assert.equal(api.calls.get.length, 1);
  Object.assign(trip.travel, { level: 30, luggage: [], companions: [], end: 0 });
  trip.travel.progress.nextExp = -1;
  await press('刷新行程');
  assert.match(text(), /探险Lv\.30.*已满级/);
  assert.doesNotMatch(text(), /\/-1|预计归家|同行伙伴|川味干粮|00:08/);
  Object.assign(trip.travel, { stage: 'home', level: 2 });
  trip.travel.progress.nextExp = null;
  await press('刷新行程');
  assert.match(text(), /探险Lv\.2.*经验1396/);
  assert.doesNotMatch(text(), /已满级|1396\/|预计归家|同行伙伴|川味干粮/);
  assert.equal(api.calls.post.length, 0);
});

function panelClock(t) {
  const previous = global.document;
  global.document = { visibilityState: 'visible', activeElement: null };
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1797057000000 });
  t.after(() => {
    if (previous === undefined) delete global.document;
    else global.document = previous;
  });
  return async ms => { t.mock.timers.tick(ms); await flush(); };
}

test('看家保存后仅收到临时说明会等缓存过期再复读，成功后停止，设置只写一次', async t => {
  const advance = panelClock(t);
  const api = apiMock(), p = panel();
  p.travel.dogs.push({ id: 2, name: '比熊犬', state: 'rest' });
  p.travel.guard = { known: true, current: 1, seconds: 8200, available: [2] };
  p.travel.dogs[0].state = 'guard';
  api.setGet(() => response(structuredClone(p)));
  api.setPost((_url, body) => {
    p.policy = JSON.parse(JSON.stringify(body.policy));
    p.revision = 'saved';
    api.setGet(() => response({ ...p, notice: '暂时无法读取行程，稍后自动重查。', travel: undefined }));
    return response({ policy: p.policy, revision: p.revision });
  });
  const { root, press } = mount(t, api, true);
  await flush();
  await press('托管设置');
  await press('看家选比熊犬 · 休息中');
  await press('保存游历设置');
  await press('确定');
  assert.match(textOf(root), /暂时无法读取行程/);
  assert.equal(api.calls.post.length, 1);
  assert.equal(api.calls.get.length, 2);
  await advance(19000);
  assert.equal(api.calls.get.length, 2);
  global.document.visibilityState = 'hidden';
  await advance(30000);
  assert.equal(api.calls.get.length, 2);
  global.document.visibilityState = 'visible';
  await advance(1000);
  assert.equal(api.calls.get.length, 3);
  p.travel.guard = { known: true, current: 2, seconds: 8100, available: [1] };
  p.travel.dogs[1].state = 'guard';
  p.travel.dogs[0].state = 'idle';
  api.setGet(() => response(structuredClone(p)));
  await advance(59000);
  assert.equal(api.calls.get.length, 3);
  await advance(1000);
  assert.equal(api.calls.get.length, 4);
  assert.doesNotMatch(textOf(root), /暂时无法读取行程/);
  assert.match(textOf(root), /当前看家\s*比熊犬/);
  await advance(420000);
  assert.equal(api.calls.get.length, 4);
  assert.equal(api.calls.post.length, 1);
});

test('换岗方案只在可见、草稿未变、没有确认对话框时核对，首选到岗后不再刷新', async t => {
  const advance = panelClock(t);
  const api = apiMock(), p = panel();
  Object.assign(p.policy, { rotateGuard: true, guardPriority: [2] });
  p.travel.dogs.push({ id: 2, name: '比熊犬', state: 'rest' });
  p.travel.dogs[0].state = 'guard';
  p.travel.guard = { known: true, current: 1, seconds: 8500, available: [2] };
  p.travel.plan = { action: 'guard', dogId: 2, reason: '换岗' };
  api.setGet(() => response(structuredClone(p)));
  const { root, press } = mount(t, api, true);
  await flush();
  await press('托管设置');
  await press('看家选牧羊犬 · 守卫中');
  await advance(22000);
  assert.equal(api.calls.get.length, 1);
  assert.match(textOf(root), /备选 1.*牧羊犬/s);
  await press('取消看家优先');
  await press('清除看家排序');
  await press('看家选比熊犬 · 休息中');
  await press('保存游历设置');
  await advance(25000);
  assert.equal(api.calls.get.length, 1);
  p.travel.plan = { reason: '已在岗' };
  p.travel.guard = { known: true, current: 2, seconds: 8450, available: [1] };
  p.travel.dogs[1].state = 'guard'; p.travel.dogs[0].state = 'idle';
  await press('取消');
  await advance(1000);
  assert.equal(api.calls.get.length, 2);
  assert.match(textOf(root), /当前看家\s*比熊犬/);
  await advance(130000);
  assert.equal(api.calls.get.length, 2);
  assert.deepEqual(api.calls.post, []);
});

test('未开放游历、旧记录诊断和静默等待都不触发换岗快速读取', async t => {
  const advance = panelClock(t);
  const api = apiMock(), p = panel();
  api.setGet(() => response({ ...p, unavailable: true, notice: '未开放', travel: undefined }));
  const { press } = mount(t, api, true);
  await flush();
  await advance(88000);
  assert.equal(api.calls.get.length, 1);
  api.setGet(async () => { throw journalResponseError('FEATURE_JOURNAL_INVALID'); });
  await press('刷新行程');
  await advance(88000);
  assert.equal(api.calls.get.length, 2);
  p.travel.dailyQuiet = true;
  p.policy.rotateGuard = true;
  p.travel.plan = { action: 'guard', dogId: 2, reason: '换岗' };
  api.setGet(() => response(p));
  await press('刷新行程');
  await advance(88000);
  assert.equal(api.calls.get.length, 3);
  assert.equal(api.calls.post.length, 0);
});

test('换岗核对中的按钮保持禁用，即使诊断文字改变也不会重新提交', async t => {
  const advance = panelClock(t);
  const api = apiMock(), p = panel();
  Object.assign(p.travel, { guard: { current: 0, known: true, seconds: 1200, available: [1] },
    guardChanging: true, reviews: ['正在读取最新保护时长'] });
  api.setGet(() => response(structuredClone(p)));
  const { root } = mount(t, api, true);
  await flush();
  const switchGuard = button(root, '安排看家');
  assert.equal(switchGuard.props.disabled, true);
  click(switchGuard); await flush();
  assert.doesNotMatch(textOf(root), /安排牧羊犬看家/);
  p.travel.guard.current = 1;
  p.travel.guard.available = [];
  p.travel.guardChanging = false;
  p.travel.reviews = [];
  p.travel.dogs[0].state = 'guard';
  await advance(20000);
  assert.equal(api.calls.get.length, 2);
  assert.equal(button(root, '安排看家'), undefined);
  assert.deepEqual(api.calls.post, []);
});

test('看家可只用一只有加成的犬，出游优先单独提示空岗，取消不改权限', async t => {
  const api = apiMock(), p = panel();
  p.travel.dogs.push({ id: 90031, name: '比熊犬', state: 'rest' });
  p.policy.dogPriority = [90031];
  api.setGet(() => response(structuredClone(p)));
  api.setPost((_url, body) => {
    p.policy = JSON.parse(JSON.stringify(body.policy)); p.revision += 'x';
    return response(structuredClone(p));
  });
  const { root, press } = mount(t, api, true);
  await flush();
  await press('托管设置');
  await press('只选加成宠物');
  assert.match(textOf(root), /首选.*比熊犬.*比熊润田/s);
  assert.equal(button(root, '看家优先').props['aria-pressed'], true);
  await press('出游优先');
  assert.equal(button(root, '出游优先').props['aria-pressed'], true);
  await press('保存游历设置');
  assert.match(textOf(root), /看家顺序为比熊犬。出游优先。.*整趟无人看家/s);
  await press('取消');
  assert.equal(api.calls.post.length, 0);
  await press('保存游历设置');
  await press('确定');
  const saved = api.calls.post[0].body;
  assert.equal(saved.acceptGuardGap, true);
  assert.equal(saved.policy.travelFirst, true);
  assert.deepEqual(saved.policy.guardPriority, [90031]);
  assert.deepEqual(saved.policy.dogPriority, [90031]);
  assert.equal(saved.policy.autoDepart, false);
  await press('清除看家排序');
  assert.equal(button(root, '出游优先'), undefined);
  await press('保存游历设置');
  await press('确定');
  assert.equal(api.calls.post[1].body.acceptGuardGap, undefined);
  assert.equal(api.calls.post[1].body.policy.travelFirst, undefined);
  assert.deepEqual(api.calls.post[1].body.policy.guardPriority, []);
});

test('洛克护主犬和比熊可一起排序，加成选择不带入未拥有或普通宠物', async t => {
  const api = apiMock(), p = panel();
  p.travel.dogs.push({ id: 90021, name: '护主犬', state: 'away' }, { id: 90031, name: '比熊犬', state: 'idle' });
  api.setGet(() => response(p));
  const { root, press } = mount(t, api, true);
  await flush();
  await press('托管设置');
  await press('只选加成宠物');
  assert.match(textOf(root), /首选.*比熊犬.*备选 1.*护主犬.*洛克联动/s);
  await press('提前');
  assert.match(textOf(root), /首选.*护主犬.*备选 1.*比熊犬/s);
  assert.equal(api.calls.post.length, 0);
});

test('静默换岗和补购分开确认，取消不提交，关闭只撤回当前项', async t => {
  const api = apiMock();
  const data = panel();
  Object.assign(data.policy, { smart: true, autoDepart: true, autoClaim: true, rotateGuard: true,
    dailyGold: 12000, buyFoodIds: [8010011] });
  data.travel.dailyQuiet = true;
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, body) => {
    data.policy = JSON.parse(JSON.stringify(body.policy));
    data.revision += 'x';
    return response(structuredClone(data));
  });
  const { root, press } = mount(t, api);
  await flush();
  await press('托管设置');
  const toggle = async (name, checked) => {
    const [label] = findAll(root, node => node.tag === 'label' && textOf(node).includes(name));
    const [input] = findAll(label, node => node.tag === 'input');
    assert(!input.props.disabled, name);
    input.props['onUpdate:modelValue'](checked);
    await flush();
  };
  await toggle('静默时段继续个人游历', true);
  await toggle('静默时段允许换岗', true);
  await toggle('静默时段允许金币补购', true);
  await press('保存游历设置');
  assert.match(textOf(root), /有宠物接班时允许换岗，不撤岗.*允许金币补购本趟缺量，与日间共用每日 12,000 金币上限/s);
  await press('取消');
  assert.equal(api.calls.post.length, 0);
  await press('保存游历设置');
  await press('确定');
  assert.equal(api.calls.post.length, 1);
  assert.equal(api.calls.post[0].body.acceptQuietGuard, true);
  assert.equal(api.calls.post[0].body.acceptQuietGold, true);
  assert.equal(data.policy.quietBuy, true);
  assert.equal(data.policy.quietGuard, true);
  await toggle('静默时段允许金币补购', false);
  assert.equal(api.calls.post.length, 2);
  assert.equal(api.calls.post[1].body.acceptQuietGold, undefined);
  assert.equal(data.policy.quietBuy, false);
  assert.equal(data.policy.quietGuard, true);
  await toggle('静默时段允许换岗', false);
  assert.equal(api.calls.post.length, 3);
  assert.equal(data.policy.quietGuard, false);
  assert.equal(data.policy.quietTravel, true);
  assert.equal(data.policy.rotateGuard, true);
  assert.equal(data.policy.dailyGold, 12000);
});

test('固定自动出发只能确认静默换岗，关闭静默个人游历立即撤销附加授权', async t => {
  const api = apiMock();
  const data = panel();
  Object.assign(data.policy, { autoDepart: true, rotateGuard: true, quietTravel: true, dailyGold: 12000 });
  api.setGet(() => response(structuredClone(data)));
  api.setPost((_url, body) => {
    data.policy = JSON.parse(JSON.stringify(body.policy));
    data.revision += 'x';
    return response(structuredClone(data));
  });
  const { root, press } = mount(t, api);
  await flush();
  await press('托管设置');
  const control = name => {
    const [label] = findAll(root, node => node.tag === 'label' && textOf(node).includes(name));
    return findAll(label, node => node.tag === 'input')[0];
  };
  assert.equal(control('静默时段允许金币补购').props.disabled, true);
  control('静默时段允许换岗').props['onUpdate:modelValue'](true);
  await flush();
  await press('保存游历设置');
  assert.match(textOf(root), /有宠物接班时允许换岗，不撤岗。.*不补购/s);
  assert.equal(api.calls.post.length, 0);
  await press('确定');
  assert.equal(api.calls.post[0].body.acceptQuietGuard, true);
  assert.equal(api.calls.post[0].body.acceptQuietGold, undefined);
  assert.equal(data.policy.quietGuard, true);
  control('静默时段继续个人游历').props['onUpdate:modelValue'](false);
  await flush();
  assert.equal(api.calls.post.length, 2);
  assert.equal(data.policy.quietTravel, false);
  assert.equal(data.policy.quietGuard, false);
  assert.equal(data.policy.rotateGuard, true);
  assert.equal(data.policy.autoDepart, true);
});

test('补购回执与订单不符时提示暂停到次日，区分库存未到与旧账修复', async t => {
  const api = apiMock();
  const data = panel();
  Object.assign(data, { goldDay: '2026-12-12', spent: 10000, confirmedGold: 0, goldLocked: true, goldConflict: true });
  Object.assign(data.policy, { smart: true, quietTravel: true, quietBuy: true, dailyGold: 20000 });
  Object.assign(data.travel, { dailyQuiet: true, canBuy: false, awaitingSupply: true });
  api.setGet(() => response(structuredClone(data)));
  const { root, press } = mount(t, api);
  await flush();
  assert.match(textOf(root), /补购回执与订单不符/);
  assert.match(textOf(root), /请在小游戏核对扣款和行囊/);
  assert.match(textOf(root), /北京时间次日零点按原设置恢复，未结订单仍需等待行囊到账/);
  assert.doesNotMatch(textOf(root), /旧金币记录已备份|今日自动补给剩余|库存不足时允许金币补购/);
  data.goldConflict = data.goldLocked = false;
  data.spent = 0;
  await press('刷新行程');
  assert.doesNotMatch(textOf(root), /回执.*不符/);
  assert.match(textOf(root), /暂不重复下单/);
  assert.deepEqual(api.calls.post, []);
});
