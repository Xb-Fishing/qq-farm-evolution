'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const h = require('./activity-availability.test');
const { vue, WEB, render, flush, makeNode, compileSfcModule, findAll, textOf, click, buttonsOf, apiMock, deferred } = h;

function mount(t) {
  const api = apiMock();
  const root = makeNode('root');
  const content = {
    revision: 'first', policy: { enabled: false, itemId: 6011, peer: '', limit: 1, reserve: 0 },
    status: '', spent: 0, pending: false, quiet: false,
    items: [{ id: 6011, name: '小兔子', count: 4, intervalHours: 1 },
      { id: 6001, name: '烟花·玉兔望月', placement: true, count: '9007199254740994', intervalHours: 1 }],
    friends: [{ key: 'chosen', name: '演示目标' }],
  };
  const response = data => ({ data: { ok: true, data } });
  api.setGet(async () => response(structuredClone(content)));
  const panel = compileSfcModule(path.join(WEB, 'src/components/friends/FriendItems.vue'),
    spec => spec === 'vue' ? vue : spec === '@/api' ? { __esModule: true, default: api.instance } : undefined);
  const show = id => render(vue.h(panel, { key: id, accountId: id }), root);
  show('first');
  const button = label => buttonsOf(root).find(node => textOf(node).includes(label));
  const press = async label => { click(button(label)); await flush(); };
  const update = async (label, value) => {
    const control = label === '互动道具'
      ? findAll(root, n => n.tag === 'input' && n.props.type === 'radio' && n.props.value === value)[0]
      : findAll(findAll(root, n => n.tag === 'label' && textOf(n).includes(label))[0], n => ['select', 'input'].includes(n.tag))[0];
    control.props['onUpdate:modelValue'](value);
    await flush();
  };
  const original = globalThis.window.confirm;
  const prompts = [];
  let yes = false;
  globalThis.window.confirm = text => { prompts.push(text); return yes; };
  t.after(() => { render(null, root); globalThis.window.confirm = original; });
  return { api, content, root, show, button, update, press, prompts, response, accept: () => { yes = true; } };
}

test('选择烟花后分别确认手动放置与自动额度，取消无请求，保存后读回，保留量挡住手动操作', async t => {
  const f = mount(t);
  assert.equal(f.api.calls.get.length, 0);
  await f.press('展开');
  await f.update('互动道具', 6001);
  assert.match(textOf(f.root), /仅在目标好友的农场放置烟花/);
  assert.match(textOf(f.root), /最早到期的可用批次.*亲密度以游戏结算为准/);
  assert.equal(f.button('手动放置').props.disabled, true);
  await f.update('目标好友', 'chosen');
  await f.press('手动放置');
  assert.match(f.prompts[0], /演示目标.*放置 1 个.*玉兔望月.*保留 0/);
  assert.equal(f.api.calls.post.length, 0);
  await f.update('保留数量', 1);
  await f.update('每日自动上限', 2);
  await f.update('自动对指定好友', true);
  assert.equal(f.button('手动放置').props.disabled, true);
  await f.press('保存设置');
  assert.match(f.prompts[1], /每日最多 2 个，保留 1 个/);
  assert.equal(f.api.calls.post.length, 0);
  f.accept();
  f.api.setPost(async (url, body) => {
    if (url.endsWith('/policy')) {
      f.content.policy = body.policy;
      f.content.revision = 'second';
    }
    return f.response({ message: '已确认' });
  });
  await f.press('保存设置');
  assert.match(textOf(f.root), /自动互动已开启/);
  assert.equal(f.api.calls.post[0].body.confirm, true);
  assert.equal(f.api.calls.post[0].body.policy.itemId, 6001);
  assert.equal(f.api.calls.post[0].accountId, 'first');
  f.content.items[1].count = 1;
  await f.press('手动放置');
  assert.deepEqual(f.api.calls.post[1].body, { itemId: 6001, peer: 'chosen', revision: 'second', confirm: true });
  assert.equal(f.button('手动放置').props.disabled, true);
  assert.equal(f.api.calls.get.length, 3);
});

test('互动提交和刷新失败时撤下旧库存，切号卸载不接收上一账号响应，重进默认收起', async t => {
  const f = mount(t);
  f.content.policy = { ...f.content.policy, itemId: 6001, peer: 'chosen' };
  f.accept();
  await f.press('展开');
  f.api.setPost(async () => { throw new Error('提交未核对'); });
  await f.press('手动放置');
  assert.match(textOf(f.root), /提交未核对/);
  assert.ok(!f.button('手动放置'));
  await f.press('刷新库存');
  f.api.setPost(async () => f.response({ message: '回执待核对' }));
  f.api.setGet(async () => { throw new Error('读取失败'); });
  await f.press('手动放置');
  assert.match(textOf(f.root), /读取失败/);
  assert.match(textOf(f.root), /回执待核对/);
  assert.ok(!f.button('手动放置'));
  const load = deferred();
  f.api.setGet(() => load.promise);
  await f.press('刷新库存');
  assert.match(textOf(f.root), /读取或提交中/);
  f.show('second');
  load.resolve(f.response(f.content));
  await flush();
  assert.doesNotMatch(textOf(f.root), /演示目标|读取失败/);
  f.api.setGet(async () => f.response({ ...f.content, friends: [], quiet: true }));
  await f.press('展开');
  assert.equal(f.api.calls.get.at(-1).accountId, 'second');
  assert.equal(f.button('手动放置').props.disabled, true);
  assert.match(textOf(f.root), /静默时段/);
});

test('好友周额度随保存目标显示，满额确认提醒扣道具，切换好友或道具不沿用原提示', async t => {
  const f = mount(t);
  f.content.policy = { ...f.content.policy, enabled: true, peer: 'chosen' };
  f.content.friends.push({ key: 'next', name: '另一位' });
  f.content.weekly = { state: 'reached', remaining: 0, resetsAt: Date.UTC(2026, 11, 20, 16) };
  await f.press('展开');
  assert.match(textOf(f.root), /本周亲密度已达上限，自动互动暂停/);
  assert.match(textOf(f.root), /北京时间 12 月 21 日 00:00 后重新核对/);
  await f.press('手动使用');
  assert.match(f.prompts[0], /本周亲密度已达上限，仍会消耗道具/);
  assert.equal(f.api.calls.post.length, 0);
  await f.update('目标好友', 'next');
  assert.doesNotMatch(textOf(f.root), /已达上限|12 月 21 日/);
  await f.update('目标好友', 'chosen');
  await f.update('互动道具', 6001);
  assert.doesNotMatch(textOf(f.root), /已达上限|12 月 21 日/);
  f.content.weekly = { state: 'available', remaining: 15 };
  await f.press('刷新库存');
  assert.match(textOf(f.root), /本周还能增加 15 点亲密度/);
  f.content.weekly = { state: 'unavailable' };
  await f.press('刷新库存');
  assert.match(textOf(f.root), /未读到本周额度，本次不自动消耗/);
  assert.doesNotMatch(textOf(f.root), /15 点|已达上限/);
  assert.equal(f.api.calls.post.length, 0);
});

test('互动道具逐项显示背包与可用库存，满额或静默都不清空数量，浏览不会提交', async t => {
  const f = mount(t);
  f.content.quiet = true;
  f.content.friends = [];
  Object.assign(f.content.items[0], { stock: 10, count: 7, locked: 1, expired: 2 });
  Object.assign(f.content.items[1], { stock: '9007199254740994' });
  f.content.items.push({ id: 6002, name: '烟花·花好月圆', placement: true, count: 0, stock: 0, intervalHours: 1 },
    { id: 6012, name: '发疯大葱', count: 0, stock: null, incomplete: true, intervalHours: 4 });
  await f.press('展开');
  const radios = findAll(f.root, n => n.tag === 'input' && n.props.type === 'radio');
  assert.equal(radios.length, 4);
  assert.equal(new Set(radios.map(n => n.props.name)).size, 1);
  const visible = () => textOf(f.root).replace(/\s/g, '');
  assert.match(visible(), /小兔子可用7背包10/);
  assert.match(visible(), /烟花·玉兔望月可用9007199254740994背包9007199254740994/);
  assert.match(visible(), /锁定1个.*已过期2个/);
  assert.match(visible(), /发疯大葱可用0背包—/);
  assert.equal(f.button('手动使用').props.disabled, true);
  await f.update('互动道具', 6012);
  assert.doesNotMatch(visible(), /锁定1个|已过期2个/);
  assert.match(visible(), /批次信息不完整/);
  assert.equal(f.api.calls.post.length, 0);
  assert.equal(f.api.calls.get.length, 1);
});

test('可用库存与保留数量分别展示，零库存和超大数量均不把手动按钮错误解锁', async t => {
  const f = mount(t);
  f.content.policy = { ...f.content.policy, peer: 'chosen', reserve: 4 };
  Object.assign(f.content.items[0], { stock: 14, locked: 10, expired: 0 });
  await f.press('展开');
  assert.match(textOf(f.root).replace(/\s/g, ''), /已达保留数量/);
  assert.equal(f.button('手动使用').props.disabled, true);
  await f.update('互动道具', 6001);
  assert.match(textOf(f.root).replace(/\s/g, ''), /保留4个后还可用9007199254740990个/);
  assert.equal(f.button('手动放置').props.disabled, false);
  await f.update('保留数量', 0);
  assert.equal(f.button('手动放置').props.disabled, true);
  assert.match(textOf(f.root), /先保存保留数量/);
  assert.equal(f.api.calls.post.length, 0);
});
