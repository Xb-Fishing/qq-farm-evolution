const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const h = require('./activity-availability.test');

function snapshot(account, policy = {}) {
  return {
    name: account, stamp: 'stamp-' + account, next: '待巡查',
    policy: { revision: 2, claim: false, plant: false, brew: true, share: false, rounds: 2, ...policy },
    dailySeed: { closed: false, known: true, claimed: false },
    actions: { claimSeed: { enabled: true } },
    fruitUsage: { used: 40, pending: 10 },
  };
}

const response = data => ({ data: { ok: true, data } });

async function mount(t) {
  const api = h.apiMock();
  const prompts = [];
  let confirm = true;
  const original = globalThis.window.confirm;
  globalThis.window.confirm = message => { prompts.push(message); return confirm; };
  const resolve = spec => spec === 'vue' ? h.vue : spec === '@/api'
    ? { __esModule: true, default: api.instance } : undefined;
  const Panel = h.compileSfcModule(path.join(h.WEB, 'src/components/activity/QingmeiActivityPanel.vue'), resolve);
  const root = h.makeNode('root');
  const bind = accountId => h.render(h.vue.h(Panel, { accountId }), root);
  const unmount = () => h.render(null, root);
  t.after(() => { unmount(); globalThis.window.confirm = original; });
  api.setGet(async (_url, config) => response(snapshot(config.headers['x-account-id'])));
  bind('账号 A');
  await h.flush();
  return {
    api, bind, unmount, prompts, confirm: value => { confirm = value; },
    text: () => h.textOf(root),
    click(label) {
      const button = h.buttonsOf(root).find(node => h.textOf(node).trim() === label);
      assert.ok(button, label);
      h.click(button);
    },
    input(label) {
      const field = h.findAll(root, node => node.tag === 'label' && h.textOf(node).trim() === label)[0];
      assert.ok(field, label);
      return h.findAll(field, node => node.tag === 'input')[0];
    },
  };
}

test('真实琼酿面板显示用量和旧设置，输入校验、取消和保存各自生效', async t => {
  const panel = await mount(t);
  assert.match(panel.text(), /本期自动已用 40 个 · 待核 10 个/);
  assert.match(panel.text(), /自动投入已暂停/);
  assert.doesNotMatch(panel.text(), /一键托管全程/);
  const set = (label, value) => panel.input(label).props['onUpdate:modelValue'](value);
  set('本期累计投入上限', '1.5');
  set('最少留存', '50');
  panel.click('保存托管设置');
  await h.flush();
  assert.match(panel.text(), /非负整数/);
  assert.equal(panel.api.calls.post.length, 0);
  set('本期累计投入上限', '100');
  panel.confirm(false);
  panel.click('保存托管设置');
  assert.match(panel.prompts.at(-1), /上限 100，最少留存 50，目标第 2 轮/);
  assert.equal(panel.api.calls.post.length, 0);
  panel.confirm(true);
  panel.api.setPost(async () => ({ data: { ok: false, error: '服务拒绝保存' } }));
  panel.click('保存托管设置');
  await h.flush();
  assert.match(panel.text(), /服务拒绝保存/);
  panel.click('刷新');
  await h.flush();
  assert.match(panel.text(), /自动投入已暂停/);
  set('本期累计投入上限', '100');
  set('最少留存', '50');
  panel.api.setPost(async (_url, body) => response({ snapshot: snapshot('账号 A', body.policy) }));
  panel.click('保存托管设置');
  await h.flush();
  const write = panel.api.calls.post.at(-1);
  assert.equal(write.url, '/api/activity/qingmei/policy');
  assert.equal(write.accountId, '账号 A');
  assert.deepEqual([write.body.useStock, write.body.share, write.body.policy.fruitLimit,
    write.body.policy.fruitReserve, write.body.policy.rounds], [true, false, 100, 50, 2]);
  assert.match(panel.text(), /已保存托管设置/);
  assert.doesNotMatch(panel.text(), /自动投入已暂停/);
  assert.equal(panel.input('本期累计投入上限').value, '100');
  assert.equal(panel.input('最少留存').value, '50');

  set('达到目标或酿造结束后，自动上报分享并出售', true);
  set('本期累计投入上限', '80');
  const beforeShare = panel.prompts.length;
  panel.click('保存托管设置');
  await h.flush();
  assert.equal(panel.prompts.length, beforeShare + 1);
  assert.match(panel.prompts.at(-1), /上报分享并出售/);
  const shareWrite = panel.api.calls.post.at(-1).body;
  assert.deepEqual([shareWrite.useStock, shareWrite.share, shareWrite.policy.fruitLimit], [false, true, 80]);
});

test('操作后的补读迟到时保留新账号快照，卸载使飞行中的刷新失效', async t => {
  const panel = await mount(t);
  const fallback = h.deferred();
  let transport;
  panel.api.setGet(async (_url, config) => config.headers['x-account-id'] === '账号 A'
    ? fallback.promise : response(snapshot('账号 B')));
  panel.api.setPost(async (_url, _body, config) => {
    transport = config;
    return response({ message: '账号 A 写入成功' });
  });
  panel.click('领取今日黑布林种子');
  await h.waitFor(() => panel.api.calls.get.length === 2, '旧账号操作后的补读');
  panel.bind('账号 B');
  await h.flush();
  assert.match(panel.text(), /账号 B/);
  fallback.resolve(response(snapshot('账号 A')));
  await h.flush();
  assert.match(panel.text(), /账号 B/);
  assert.doesNotMatch(panel.text(), /账号 A 写入成功/);
  assert.throws(() => transport.transformRequest[0]({}, transport.headers), /账号已变化/);

  const afterClose = h.deferred();
  panel.api.setGet(() => afterClose.promise);
  panel.click('领取今日黑布林种子');
  await h.waitFor(() => panel.api.calls.get.length === 4, '当前账号操作后的补读');
  panel.unmount();
  assert.throws(() => transport.transformRequest[0]({}, transport.headers), /账号已变化/);
  afterClose.resolve(response(snapshot('账号 B')));
  await h.flush();
  assert.equal(panel.text(), '');
});

test('保存已确认时，状态补读失败仅提示刷新并保留成功回执', async t => {
  const panel = await mount(t);
  panel.api.setPost(async () => response({ message: '本期设置已保存' }));
  panel.api.setGet(async () => { throw new Error('读取暂不可用'); });
  panel.click('保存托管设置');
  await h.flush();
  assert.match(panel.text(), /本期设置已保存/);
  assert.match(panel.text(), /状态刷新失败/);
  panel.api.setGet(async () => response(snapshot('账号 A', { fruitLimit: 100, fruitReserve: 50 })));
  panel.click('刷新');
  await h.flush();
  assert.doesNotMatch(panel.text(), /状态刷新失败/);
  assert.match(panel.text(), /本期设置已保存/);
  assert.equal(panel.input('本期累计投入上限').value, '100');
  assert.equal(panel.api.calls.post.length, 1);
});
