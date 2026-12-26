'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./activity-availability.test');

const start = Date.parse('2026-12-24T10:00:00+08:00');
const mainEnd = Date.parse('2027-01-11T00:00:00+08:00');
const end = Date.parse('2027-01-14T00:00:00+08:00');
const base = '/api/activity/snowy-wish';
const policy = { claim: false, draw: 0, maxTickets: 100, reserveTickets: 0, exchangeId: 0, reserveDust: 0 };
const stamp = 'a'.repeat(64);
const revision = 'b'.repeat(64);

function snapshot(extra = {}) {
  return {
    phase: 'main', stamp, revision, policy, tickets: 110, starDust: 400, usedTickets: 10, pending: [],
    drop: { count: 0, limit: 10 }, wish: { total: 13, daily: 3, progress: 3, limit: 300 },
    share: { score: 5, received: 0, limit: 5, canDaily: true,
      links: [{ ref: 'link-1', claimed: 2, limit: 0 }],
      tiers: [
        { id: 1, threshold: 5, state: 2, rewards: [{ id: 101628, name: '种子礼包', count: 3 }] },
        { id: 2, threshold: 20, state: 1, rewards: [{ id: 80002, name: '化肥', count: 3 }] },
      ] },
    shop: [
      { id: 411, name: '雪乡围炉', itemCount: 1, price: 388, limit: 1, bought: 0, available: true },
      { id: 417, name: '种子礼包', itemCount: 1, price: 1, limit: 1, bought: 0, available: true },
    ],
    actions: [
      { action: 'daily', enabled: true, label: '领取每日奖励' },
      { action: 'milestones', enabled: true, label: '领取达标奖励' },
      { action: 'draw', count: 1, enabled: true, label: '祈愿 1 次 · 10 张券' },
      { action: 'draw', count: 10, enabled: true, label: '祈愿 10 次 · 100 张券' },
      { action: 'share', ref: 'link-1', enabled: true, label: '生成分享码' },
      { action: 'resolve', enabled: true, label: '领取好友礼包' },
      { action: 'exchange', id: 411, enabled: true, label: '兑换雪乡围炉 · 388 星尘' },
      { action: 'exchange', id: 417, enabled: true, label: '兑换种子礼包 · 1 星尘' },
    ],
    ...extra,
  };
}

const result = data => ({ data: { ok: true, data } });
async function fixture(t, data = snapshot(), now = () => mainEnd - 86400000) {
  t.mock.method(Date, 'now', now);
  // Keep the actual modal and disable only CSS transitions on the virtual renderer.
  t.mock.method(h.vue, 'Transition', (_props, { slots }) => slots.default?.());
  const api = h.apiMock();
  const onRead = fn => api.setGet(async (url, config) => url === `${base  }/panel` ? fn(config) : result({}));
  onRead(() => result(data));
  api.setPost(async (url, body) => result({ ...data, ...(body.policy && { policy: body.policy }), message: '奖励到账' }));
  const { root, accountRef } = h.mountActivityPage(api);
  t.after(() => h.render(null, root));
  await h.flush();
  const button = name => {
    const hit = h.buttonsOf(root).find(node => h.textOf(node).trim() === name);
    assert.ok(hit, `应有按钮 ${  name}`);
    return hit;
  };
  const field = name => {
    const hit = h.findAll(root, node => node.props['aria-label'] === name)[0];
    assert.ok(hit, `应有控件 ${  name}`);
    return hit;
  };
  const click = async name => { h.click(button(name)); await h.flush(); };
  const set = async (name, value) => { field(name).props['onUpdate:modelValue'](value); await h.flush(); };
  const reads = () => api.calls.get.filter(row => row.url.startsWith(base));
  return { api, accountRef, root, button, click, field, set, reads, onRead, text: () => h.textOf(root) };
}

test('雪乡按需读取，连续点只发一次，免费领取与祈愿、兑换使用当前快照', async t => {
  const { api, root, button, click, reads, text } = await fixture(t);
  const nav = h.findAll(root, node => node.tag === 'a').map(el => el.props.href);
  assert.ok(nav.includes('#snowy-wish') && nav.indexOf('#snowy-wish') < nav.indexOf('#pet-travel'));
  await click('刷新');
  assert.deepEqual(reads(), []);
  h.click(h.findAll(root, el => el.props.href === '#snowy-wish')[0]);
  await click('进入雪乡');
  assert.deepEqual(reads(), [{ url: `${base  }/panel`, accountId: 'acc-1' }]);
  assert.match(text(), /祈愿券 110.*星尘 400.*福气值 5，距 20 档还差 15.*今日收获掉券 0 \/ 10/s);
  assert.match(text(), /5 福气 · 可领取.*种子礼包 × 3/s);
  await click('领取每日奖励');
  await click('领取达标奖励');
  assert.deepEqual(api.calls.post.map(row => row.body), [{ stamp, action: 'daily' }, { stamp, action: 'milestones' }]);
  await click('祈愿 1 次 · 10 张券');
  assert.match(text(), /使用 10 张祈愿券/);
  await click('取消');
  assert.equal(api.calls.post.length, 2);
  for (const [label, prompt, action] of [
    ['祈愿 1 次 · 10 张券', /使用 10 张祈愿券/, { action: 'draw', count: 1 }],
    ['祈愿 10 次 · 100 张券', /使用 100 张祈愿券/, { action: 'draw', count: 10 }],
    ['兑换雪乡围炉 · 388 星尘', /使用 388 星尘兑换雪乡围炉 × 1/, { action: 'exchange', id: 411 }],
    ['兑换种子礼包 · 1 星尘', /使用 1 星尘兑换种子礼包 × 1/, { action: 'exchange', id: 417 }],
  ]) {
    const before = api.calls.post.length;
    await click(label);
    assert.match(text(), prompt);
    assert.equal(api.calls.post.length, before);
    h.click(button('确定'));
    await click('确定');
    assert.equal(api.calls.post.length, before + 1);
    assert.deepEqual(api.calls.post.at(-1), { url: `${base  }/action`, accountId: 'acc-1', body: { stamp, ...action } });
    assert.match(text(), /奖励到账/);
  }
  assert.equal(reads().length, 1, '回包已经带面板，不重复请求');
});

test('分享只在确认后生成，领取好友礼包独立确认，切号后清除分享码', async t => {
  const { api, accountRef, click, set, button, field, text } = await fixture(t);
  api.setPost(async (url, body) => result(snapshot(body.action === 'share' ? { shareCode: 'code_mock' } : {})));
  await click('进入雪乡');
  assert.doesNotMatch(text(), /礼包 1 · 已领 2 \/ 0/);
  await click('生成分享码');
  assert.match(text(), /复制并自行发给好友/);
  assert.equal(api.calls.post.length, 0);
  await click('确定');
  assert.deepEqual(api.calls.post[0].body, { stamp, action: 'share', ref: 'link-1' });
  assert.equal(field('我的分享码').props.value, 'code_mock');
  assert.ok(button('领取好友礼包').props.disabled);
  await set('好友分享码', 'not a code');
  assert.ok(button('领取好友礼包').props.disabled);
  await set('好友分享码', '  mock_friend-code  ');
  await click('领取好友礼包');
  assert.equal(api.calls.post.length, 1);
  await click('确定');
  assert.deepEqual(api.calls.post[1].body, { stamp, action: 'resolve', code: 'mock_friend-code' });
  await click('生成分享码');
  await click('确定');
  await set('好友分享码', 'other');
  await click('领取好友礼包');
  accountRef.value = 'acc-2';
  await h.flush();
  assert.doesNotMatch(text(), /复制分享码|使用好友的分享码/);
  assert.equal(api.calls.post.length, 3);
});

test('托管区分免费与消耗，检查日限、保留量及单件目标，支持直接停止', async t => {
  const { api, button, click, set, text, field } = await fixture(t);
  await click('进入雪乡');
  assert.doesNotMatch(h.textOf(field('自动兑换一件')), /种子礼包/);
  await set('自动领取每日和福气档位奖励', true);
  await click('保存托管设置');
  assert.deepEqual(api.calls.post[0].body, { revision, policy: { ...policy, claim: true } });
  await set('自动祈愿', 10);
  for (const value of ['', 90, 101, 3010]) {
    await set('每日用券上限', value);
    assert.ok(button('保存托管设置').props.disabled);
  }
  await set('每日用券上限', 200);
  await set('保留祈愿券', 30);
  await set('自动兑换一件', 411);
  await set('保留星尘', -1);
  assert.ok(button('保存托管设置').props.disabled);
  await set('保留星尘', 8);
  await click('保存托管设置');
  assert.match(text(), /每日最多消耗 200 张，保留 30 张.*388 星尘兑换雪乡围炉.*仅兑换一次，保留 8 星尘/s);
  assert.equal(api.calls.post.length, 1);
  await click('确定');
  const enabled = { claim: true, draw: 10, maxTickets: 200, reserveTickets: 30, exchangeId: 411, reserveDust: 8 };
  assert.deepEqual(api.calls.post[1], { url: `${base  }/policy`, accountId: 'acc-1', body: { revision, policy: enabled, acceptCost: true } });
  assert.match(text(), /今日托管已用 10 张券，剩余额度 190 张/);
  await click('停止托管');
  assert.deepEqual(api.calls.post[2].body, { revision, policy: { ...enabled, claim: false, draw: 0, exchangeId: 0 } });
});

test('待核对与缺数据均显示原因，活动状态缺失仍能关闭托管，写入失败后不重放', async t => {
  const data = snapshot({
    tickets: null, starDust: null, shop: [], wish: null, share: null, pending: ['祈愿'],
    policy: { ...policy, exchangeId: 411 }, next: '等待达到星尘保留量',
    recent: { at: mainEnd - 10000, message: '领取种子礼包 × 1' },
    actions: [{ action: 'draw', count: 1, enabled: false, label: '单次祈愿', reason: '上次结果待核对' }],
  });
  const { api, click, text, button } = await fixture(t, data);
  await click('进入雪乡');
  assert.match(text(), /星尘 未知.*等待达到星尘保留量.*领取种子礼包 × 1.*上次结果待核对/s);
  assert.ok(button('单次祈愿').props.disabled);
  assert.match(text(), /分享数据暂缺/);
  assert.doesNotMatch(text(), /当前没有可分享的礼包/);
  api.setPost(async () => { throw Object.assign(new Error('HTTP 409'), { response: { data: { error: '设置已被其他页面修改' } } }); });
  await click('停止托管');
  assert.match(text(), /设置已被其他页面修改/);
  assert.doesNotMatch(text(), /单次祈愿/);
  await click('刷新雪乡');
  assert.equal(api.calls.post.length, 1);
});

test('切号时撤销旧请求，最终发送和跨阶段确认再次检查作用域', async t => {
  let now = mainEnd - 10000;
  const { api, accountRef, click, text, onRead } = await fixture(t, snapshot(), () => now);
  const gate = h.deferred();
  let config;
  onRead(options => { config = options; return gate.promise; });
  await click('进入雪乡');
  const serialize = config.transformRequest[0];
  assert.throws(() => serialize({}, { 'x-account-id': 'acc-2' }), { code: 'ERR_CANCELED' });
  accountRef.value = 'acc-2';
  await h.flush();
  assert.equal(config.signal.aborted, true);
  gate.resolve(result(snapshot({ message: '过期响应' })));
  await h.flush();
  assert.doesNotMatch(text(), /过期响应/);
  onRead(() => result(snapshot()));
  await click('进入雪乡');
  await click('祈愿 10 次 · 100 张券');
  now = mainEnd;
  await click('确定');
  assert.equal(api.calls.post.length, 0);
});

test('北京时钟跨开场、兑换延长期和截止点只切换活动入口，不自动请求', async t => {
  let now = start - 100;
  const nativeTimeout = globalThis.setTimeout;
  const nativeClear = globalThis.clearTimeout;
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (![100, mainEnd - start, end - mainEnd].includes(delay)) return nativeTimeout(fn, delay, ...args);
    const id = Symbol('snow');
    timers.set(id, fn);
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => {
    if (!timers.delete(id)) nativeClear(id);
  });
  const { text, reads, click, onRead } = await fixture(t, snapshot(), () => now);
  const wake = async time => {
    assert.equal(timers.size, 1);
    const [id, fn] = timers.entries().next().value;
    timers.delete(id);
    now = time;
    fn();
    await h.flush();
  };
  assert.doesNotMatch(text(), /进入雪乡/);
  await wake(start);
  assert.match(text(), /雪乡祈愿/);
  assert.equal(reads().length, 0);
  await click('进入雪乡');
  await click('祈愿 10 次 · 100 张券');
  await wake(mainEnd);
  assert.doesNotMatch(text(), /使用 100 张祈愿券|生成分享码/);
  assert.equal(reads().length, 1);
  onRead(() => result(snapshot({ phase: 'exchange' })));
  await click('进入雪乡');
  assert.doesNotMatch(text(), /生成分享码|自动祈愿|祈愿 10 次/);
  assert.match(text(), /兑换雪乡围炉/);
  await wake(end);
  assert.doesNotMatch(text(), /雪乡祈愿|雪乡兑换|兑换雪乡围炉|进入雪乡/);
  assert.equal(reads().length, 2);
  assert.equal(timers.size, 0);
});
