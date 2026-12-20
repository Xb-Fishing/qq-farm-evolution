const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const h = require('./activity-availability.test');

function snapshot(account, policy = {}) {
  return {
    active: true, activityId: '2026121702', dailyActivityId: '2026121701',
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
  const bind = (accountId, receiptAt, harvestAt) => h.render(h.vue.h(Panel, { accountId, receiptAt, harvestAt }), root);
  const unmount = () => h.render(null, root);
  t.after(() => { unmount(); globalThis.window.confirm = original; });
  api.setGet(async (_url, config) => response(snapshot(config.headers['x-account-id'])));
  bind('账号 A');
  await h.flush();
  return {
    root, api, bind, unmount, prompts, confirm: value => { confirm = value; },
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

const guided = (name, extra = {}) => ({
  ...snapshot(name, { brew: false, rounds: 3 }),
  seedBalance: '22', balance: '0', currentRound: 0, fruitUsage: { used: 0, pending: 0 },
  dailySeed: { closed: false, known: true, claimed: true, reward: { itemCount: 24 } },
  guide: { baseSeconds: 43200, seedDays: 7, fruitPerSeed: 10, sow: true, autoPlant: true, autoHarvest: true,
    field: { count: 2, nextAt: 1797736621 }, budget: { limit: 1680, reserve: 0, rounds: 3 } },
  ...extra,
});

test('琼酿快捷方案展示在田实况，取消零写入，确认一次下发个人上限，不默认分享', async t => {
  const panel = await mount(t);
  const state = guided('账号 A');
  panel.api.setGet(async () => response(state));
  panel.click('刷新');
  await h.flush();
  assert.match(panel.text(), /在田 2 株.*11:17/);
  assert.match(panel.text(), /1680 个/);
  panel.confirm(false);
  panel.click('启用推荐托管');
  assert.equal(panel.api.calls.post.length, 0);
  assert.match(panel.prompts.at(-1), /播种.*上限 1680.*留存 0.*第 3 轮.*手动出售/);
  panel.confirm(true);
  panel.api.setPost(async (_url, body) => response({ snapshot: guided('账号 A', { policy: body.policy }) }));
  panel.click('启用推荐托管');
  await h.flush();
  assert.equal(panel.api.calls.post.length, 1);
  const { url, body } = panel.api.calls.post[0];
  assert.equal(url, '/api/activity/qingmei/policy');
  assert.deepEqual(body.policy, { revision: 2, claim: true, plant: true, brew: true, share: false, rounds: 3, fruitLimit: 1680, fruitReserve: 0 });
  assert.deepEqual([body.confirm, body.useStock, body.plant, body.share], [true, true, true, false]);
  assert.match(panel.text(), /停止本期托管/);
});

test('琼酿快捷方案保留旧预算、分享只采纳显式勾选，末日不领种且来不及成熟不播种', async t => {
  const panel = await mount(t);
  const state = guided('账号 A', { balance: '35', dailySeed: { closed: true, known: true } });
  Object.assign(state.guide, { sow: false, budget: { limit: 80, reserve: 5, rounds: 2 } });
  Object.assign(state.policy, { fruitLimit: 80, fruitReserve: 5, rounds: 2 });
  panel.api.setGet(async () => response(state));
  panel.click('刷新');
  await h.flush();
  panel.input('自动上报分享并出售（1.5 倍）').props['onUpdate:modelValue'](true);
  await h.flush();
  panel.api.setPost(async (_url, body) => response({ snapshot: guided('账号 A', { policy: body.policy }) }));
  panel.click('启用推荐托管');
  await h.flush();
  assert.match(panel.prompts.at(-1), /上限 80.*留存 5.*第 2 轮.*分享并出售/);
  const { body } = panel.api.calls.post[0];
  assert.equal(body.share, true);
  assert.equal(body.plant, false);
  assert.deepEqual(body.policy, { revision: 2, claim: false, plant: false, brew: true, share: true, rounds: 2, fruitLimit: 80, fruitReserve: 5 });
});

test('琼酿快捷方案切号清空分享授权，缺预算或有未决投料时仍可单独领种', async t => {
  const panel = await mount(t);
  const state = guided('账号 A');
  panel.api.setGet(async () => response(state));
  panel.click('刷新');
  await h.flush();
  panel.input('自动上报分享并出售（1.5 倍）').props['onUpdate:modelValue'](true);
  panel.api.setGet(async () => response(guided('账号 B', { pending: true, fruitUsage: { used: 50, pending: 10 } })));
  panel.bind('账号 B');
  await h.flush();
  assert.doesNotMatch(panel.text(), /启用推荐托管/);
  panel.api.setPost(async (_url, body) => response({ snapshot: guided('账号 B', { policy: body.policy }) }));
  panel.click('仅自动领种');
  await h.flush();
  const { body, accountId } = panel.api.calls.post[0];
  assert.equal(accountId, '账号 B');
  assert.deepEqual(body.policy, { revision: 2, claim: true });
  assert.ok(!body.share && !body.useStock && !body.plant);
});

test('活动里的特惠入口只在可以播种时出现，显示托管和手动全部投入的区别', async t => {
  const f = await mount(t);
  const state = guided('账号 A', {
    nextFruit: 18, balance: '20', actions: { start: { enabled: true } },
    ingredients: [{ uid: '11', count: '18', priceFactor: 4 }, { uid: '12', count: '2', priceFactor: null }],
  });
  f.api.setGet(async () => response(state));
  f.click('刷新');
  await h.flush();
  const links = () => h.findAll(f.root, node => node.tag === 'a' && h.textOf(node).includes('查看限购礼包'));
  assert.deepEqual(links().map(x => x.props.href), ['/shop?tab=mall&zone=black-plum']);
  assert.match(f.text(), /托管下次投入 18 个/);
  f.confirm(false);
  f.click('全部投入 · 开始酿造（20）');
  assert.match(f.prompts.at(-1), /全部 20 个.*特殊变异 2 个/);
  state.guide.sow = false;
  f.click('刷新');
  await h.flush();
  assert.equal(links().length, 0);
  assert.equal(f.api.calls.post.length, 0);
});

test('保留库存的一键投料只发送选中的批次和数量，不改托管设置', async t => {
  const f = await mount(t);
  const items = [{ uid: '89999999999999999', count: '4' }, { uid: '15', count: '1' }];
  const state = guided('账号 A', { actions: { start: { enabled: true } }, balance: '12',
    ingredients: [{ ...items[0], priceFactor: 2 }, { uid: '15', count: '6', priceFactor: 1 },
      { uid: '16', count: '2', priceFactor: null }],
    selection: { items, count: 5, left: '7' } });
  f.api.setGet(async () => response(state));
  f.click('刷新');
  await h.flush();
  const label = '投入 5 个 · 保留 7 个';
  f.confirm(false);
  f.click(label);
  assert.match(f.prompts.at(-1), /手动投入 5 个.*留存 7 个.*跳过特殊变异.*不计入托管用量/);
  assert.equal(f.api.calls.post.length, 0);
  f.api.setPost(async () => response({ snapshot: guided('账号 A') }));
  f.confirm(true);
  f.click(label);
  await h.flush();
  assert.equal(f.api.calls.post.length, 1);
  const { url, body } = f.api.calls.post[0];
  assert.equal(url, '/api/activity/qingmei/brew/start');
  assert.deepEqual(body, { stamp: state.stamp, confirm: true, ingredients: items });
});

test('已停止的酿造只清除用量配置，不重开托管，取消不写入', async t => {
  const f = await mount(t);
  const state = guided('账号 A', { policy: { revision: 3, fruitLimit: 10, fruitReserve: 3, claim: false, plant: false, brew: false, share: false, rounds: 3 } });
  f.api.setGet(async () => response(state));
  f.click('刷新');
  await h.flush();
  f.confirm(false);
  f.click('清除用量设置');
  assert.equal(f.api.calls.post.length, 0);
  f.confirm(true);
  f.api.setPost(async () => response({ snapshot: guided('账号 A') }));
  f.click('清除用量设置');
  await h.flush();
  assert.equal(f.api.calls.post.length, 1);
  const { url, body } = f.api.calls.post[0];
  assert.equal(url, '/api/activity/qingmei/policy');
  assert.equal(body.clearLimits, true);
  assert.deepEqual(body.policy, { revision: 3 });
});


test('缺少当期数据和错期回包均撤下操作，保留已确认的回执', async t => {
  const panel = await mount(t);
  for (const broken of [{}, { ...snapshot('账号 A'), dailySeed: null }, { ...snapshot('账号 A'), activityId: '2026121602' }]) {
    panel.api.setGet(async () => response(broken));
    panel.click('刷新');
    await h.flush();
    assert.match(panel.text(), /本期活动数据不完整/);
    assert.doesNotMatch(panel.text(), /本期累计投入上限/);
    panel.click('领取今日黑布林种子');
    assert.equal(panel.api.calls.post.length, 0);
  }
  panel.api.setGet(async () => response(snapshot('账号 A')));
  panel.click('刷新');
  await h.flush();
  panel.api.setPost(async () => response({ message: '种子已到账', snapshot: {} }));
  panel.click('领取今日黑布林种子');
  await h.flush();
  assert.match(panel.text(), /种子已到账/);
  assert.match(panel.text(), /状态刷新失败/);
  panel.click('领取今日黑布林种子');
  assert.equal(panel.api.calls.post.length, 1);
});

test('即使操作字段错误放行，已领或缺资格时也不会再次提交', async t => {
  const panel = await mount(t);
  for (const [known, claimed] of [[true, true], [false, false]]) {
    panel.api.setGet(async () => response(guided('账号 A', { dailySeed: { closed: false, known, claimed } })));
    panel.click('刷新');
    await h.flush();
    panel.click(claimed ? '今日已领取' : '领取今日黑布林种子');
    assert.equal(panel.api.calls.post.length, 0);
  }
});

const supplyPolicy = { revision: 8, claim: true, plant: true, brew: false, share: false, rounds: 3 };
const supplyOffers = { currencyId: 0, limit: 0, purchasedToday: false, pending: false, open: true, seeds: 12, price: 60,
  packs: [{ currencyId: 1002, goodsId: 10007, name: '点券', max: 420, spent: 0 },
    { currencyId: 1004, goodsId: 10008, name: '钻石', max: 360, spent: 60 }] };

test('补给需选币种和单独确认，取消零提交，关闭不改领种、播种或酿造', async t => {
  const p = await mount(t);
  const state = guided('账号 A', { policy: supplyPolicy, seedSupply: supplyOffers });
  p.api.setGet(async () => response(state));
  p.click('刷新');
  await h.flush();
  assert.match(p.text(), /缺种补给.*默认关闭/);
  assert.doesNotMatch(p.text(), /确认补给预算/);
  h.click(h.buttonsOf(p.root).find(b => b.props['aria-label'] === '选择钻石'));
  await h.flush();
  p.confirm(false);
  p.click('确认补给预算');
  assert.equal(p.api.calls.post.length, 0);
  assert.match(p.prompts.at(-1), /60 钻石.*12 粒.*每天最多 1 份.*120 钻石.*已用 60/);
  p.confirm(true);
  p.api.setPost(async (_url, body) => response({ snapshot: { ...state, seedSupply: { ...supplyOffers, ...body.seedSupply } } }));
  p.click('确认补给预算');
  p.click('确认补给预算');
  await h.flush();
  assert.equal(p.api.calls.post.length, 1);
  const first = p.api.calls.post[0];
  assert.equal(first.url, '/api/activity/qingmei/policy');
  assert.deepEqual(first.body, { policy: { revision: 8 }, confirm: true, stamp: state.stamp, authorizeSeedPurchase: true,
    seedSupply: { currencyId: 1004, goodsId: 10008, price: 60, seeds: 12, limit: 120 } });
  assert.match(p.text(), /本期已用 60.*120 钻石/);
  p.click('关闭补给');
  await h.flush();
  assert.deepEqual(p.api.calls.post[1].body, { policy: { revision: 8 }, confirm: true, stamp: state.stamp, seedSupply: { currencyId: 0 } });
  assert.doesNotMatch(p.text(), /关闭补给/);
});

test('关闭发种、未开播种、授权数据不完整或缺少回执时，面板不提供购买授权', async t => {
  const p = await mount(t);
  for (const extra of [{ policy: { ...supplyPolicy, plant: false } }, { dailySeed: { ...snapshot('').dailySeed, closed: true } },
    { seedSupply: { ...supplyOffers, pending: true } }, { seedSupply: { ...supplyOffers, price: 80 } },
    { seedSupply: { ...supplyOffers, packs: [supplyOffers.packs[0], supplyOffers.packs[0]] } }]) {
    p.api.setGet(async () => response(guided('账号 A', { policy: supplyPolicy, seedSupply: supplyOffers, ...extra })));
    p.click('刷新');
    await h.flush();
    assert.ok(!h.buttonsOf(p.root).some(b => b.props['aria-label'] === '选择钻石'));
  }
  assert.equal(p.api.calls.post.length, 0);
});

function timedField(overrides = {}) {
  const result = guided('账号 A', overrides);
  Object.assign(result.guide, { serverNow: result.guide.field.nextAt - 4,
    stopSeedAt: 1798128000, lastSowBefore: 1798170899, closeAt: 1798214400 });
  return result;
}

test('展示三处不同的北京时间节点，酿造预算和复选框分别设置尺寸', async t => {
  const p = await mount(t);
  p.api.setGet(async () => response(timedField()));
  p.click('刷新');
  await h.flush();
  assert.match(p.text(), /停止发种.*12\/25 00:00.*最晚自动播种.*12\/25 11:54.*最后酿造时间.*12\/25 23:59/);
  assert.match(p.text(), /仍在酿造.*邮件补发/);
  assert.doesNotMatch(p.text(), /托管不会购买种子/);
  const source = require('node:fs').readFileSync(path.join(h.WEB, 'src/components/activity/QingmeiActivityPanel.vue'), 'utf8');
  assert.doesNotMatch(source, /#qingmei input\s*\{[^}]*\bwidth:/);
  assert.match(source, /#qingmei input\[type="checkbox"\]/);
  assert.match(source, /\.plum-limits input[^}]+width: 100%/);
  assert.equal(p.input('本期累计投入上限').props.inputmode, 'numeric');
  assert.equal(p.input('最少留存').props.inputmode, 'numeric');
  assert.equal(p.api.calls.post.length, 0);
});

test('最早成熟后合并为一次读取，不循环请求相同时刻，切换账号撤销旧定时', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await mount(t);
  let reads = 0;
  p.api.setGet(async () => { reads++; return response(timedField()); });
  p.click('刷新');
  await h.flush();
  t.mock.timers.tick(8999); await h.flush();
  assert.equal(reads, 1);
  t.mock.timers.tick(1); await h.flush();
  assert.equal(reads, 2);
  t.mock.timers.tick(90000); await h.flush();
  assert.equal(reads, 2);
  p.bind('账号 B');
  await h.flush();
  p.api.setGet(async () => response(snapshot('账号 C')));
  p.bind('账号 C');
  await h.flush();
  const count = p.api.calls.get.length;
  t.mock.timers.tick(90000); await h.flush();
  assert.equal(p.api.calls.get.length, count);
  assert.equal(p.api.calls.post.length, 0);
});

test('报价或编辑期间不刷新，即使库存读取已开始也不能覆盖新输入', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await mount(t);
  const edit = () => {
    const node = h.findAll(p.root, n => n.tag === 'div' && n.props?.onInput && n.props?.onChange)[0];
    node.props.onInput({});
    p.input('最少留存').props['onUpdate:modelValue']('12');
  };
  let reads = 0;
  p.api.setGet(async () => { reads++; return response(timedField({ quote: { round: 1, totalGold: 20 } })); });
  p.click('刷新');
  await h.flush();
  t.mock.timers.tick(10000); await h.flush();
  assert.equal(reads, 1);
  p.api.setGet(async () => { reads++; return response(timedField()); });
  p.click('刷新');
  await h.flush();
  edit();
  t.mock.timers.tick(10000); await h.flush();
  assert.equal(reads, 2);
  p.click('刷新');
  await h.flush();
  let resolve;
  p.api.setGet(async () => new Promise(done => { resolve = done; }));
  t.mock.timers.tick(10000); await h.flush();
  edit();
  resolve(response(timedField({ name: '旧的库存' })));
  await h.flush();
  assert.doesNotMatch(p.text(), /旧的库存/);
  assert.equal(p.api.calls.post.length, 0);
});

test('末日无在田作物时仍按服务器的最后播种时间重读一次，关闭自动播种建议', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await mount(t);
  let reads = 0;
  p.api.setGet(async () => {
    reads++;
    const view = timedField();
    Object.assign(view.guide, { serverNow: view.guide.lastSowBefore + (reads === 1 ? -7 : 1), field: null, sow: reads === 1 });
    view.dailySeed.closed = true;
    return response(view);
  });
  p.click('刷新');
  await h.flush();
  t.mock.timers.tick(7999); await h.flush();
  assert.equal(reads, 1);
  t.mock.timers.tick(1); await h.flush();
  assert.equal(reads, 2);
  assert.match(p.text(), /本期剩余时间不足以新种一茬/);
  t.mock.timers.tick(100000); await h.flush();
  assert.equal(reads, 2);
  assert.equal(p.api.calls.post.length, 0);
});

test('托管报价和分享出售随同账号回执更新，每次只读一次本机快照', async t => {
  const panel = await mount(t);
  const at = Date.parse('2026-12-20T03:17:38Z');
  const receipts = [
    { at: at - 20000, auto: true, action: 'start', amount: '20', base: '240' },
    { at: at - 10000, auto: true, action: 'continue', amount: '500', round: 1, doubled: true },
    { at, auto: true, action: 'settle', amount: '750' },
  ];
  const reads = [];
  panel.api.setGet(async (route, config) => {
    reads.push([route, config.headers['x-account-id']]);
    const rows = receipts.slice(0, reads.length + 1);
    return response({ ...snapshot('账号 A'), receipts: rows, lastResult: rows.at(-1),
      ...(reads.length === 1 ? { quote: { round: 1, totalGold: '500' } } : {}) });
  });
  panel.bind('账号 A', at - 10000);
  await h.flush();
  assert.match(panel.text(), /第 1 轮报价 · 暴击/);
  panel.bind('账号 A', at);
  await h.flush();
  assert.match(panel.text(), /分享出售/);
  assert.match(panel.text(), /\+750 金豆豆/);
  assert.match(panel.text(), /12\/20 11:17:38/);
  assert.match(panel.text(), /投入 20 个黑布林/);
  assert.match(panel.text(), /底价 240 金豆豆/);
  panel.bind('账号 A', at);
  await h.flush();
  assert.deepEqual(reads, Array(2).fill(['/api/activity/qingmei/progress', '账号 A']));
});

test('编辑期间不覆盖输入，切换账号后忽略上个账号的晚回执', async t => {
  const p = await mount(t);
  const at = 1797736658000;
  let reads = 0, resolve;
  p.api.setGet(async () => { reads++; return new Promise(done => { resolve = done; }); });
  const node = h.findAll(p.root, n => n.tag === 'div' && n.props?.onInput && n.props?.onChange)[0];
  node.props.onInput({});
  p.bind('账号 A', at);
  await h.flush();
  assert.equal(reads, 0);
  assert.match(p.text(), /已保留正在编辑的设置/);
  p.api.setGet(async () => response(snapshot('账号 B')));
  p.bind('账号 B');
  await h.flush();
  p.api.setGet(async () => { reads++; return new Promise(done => { resolve = done; }); });
  p.bind('账号 B', at);
  await h.flush();
  assert.equal(reads, 1);
  p.api.setGet(async () => response(snapshot('账号 C')));
  p.bind('账号 C');
  await h.flush();
  resolve(response({ ...snapshot('账号 B'), lastResult: { at, message: '旧回执' } }));
  await h.flush();
  assert.doesNotMatch(p.text(), /旧回执/);
});

test('多轮报价回落时仍显示本轮最高报价，保留大整数精度', async t => {
  const p = await mount(t);
  p.api.setGet(async () => response({ ...snapshot('账号 A'), quoteTotals: ['9007199254740993', '700'],
    quote: { round: 2, totalGold: '700' } }));
  p.click('刷新');
  await h.flush();
  assert.match(p.text(), /最高：9007199254740993/);
  assert.match(p.text(), /第 2 轮报价：700/);
});

const lateReceipt = (auto, at) => ({
  ...snapshot('账号 A'), pending: false,
  dailySeed: { closed: false, known: true, claimed: true },
  actions: { claimSeed: { enabled: false } },
  lastResult: { action: 'claimSeed', at, recovered: true },
  receipts: [{ action: 'claimSeed', auto, recovered: true, at, amount: '24' }],
});

test('手动领种应答中断后只补读一次，历史回执没有来源时只展示补核', async t => {
  const p = await mount(t);
  p.api.setPost(async () => { throw new Error('写入应答中断'); });
  p.api.setGet(async () => response(lateReceipt(null, 1797726600000)));
  p.click('领取今日黑布林种子');
  await h.flush();
  assert.match(p.text(), /今日已领取/);
  assert.match(p.text(), /补核 · 12\/20 08:30:00/);
  assert.match(p.text(), /24 粒已领取/);
  assert.doesNotMatch(p.text(), /写入应答中断|托管补核|手动补核/);
  p.click('今日已领取');
  assert.deepEqual([p.api.calls.post.length, p.api.calls.get.length], [1, 2]);
});

test('手动领种收到迟到回执时，自动取回本地记录，不清空原有面板', async t => {
  const p = await mount(t);
  p.api.setPost(async () => ({ data: { ok: false, error: '没有首次回包' } }));
  p.api.setGet(async url => response(url.endsWith('/progress') ? lateReceipt(false, 1797726600000) : {
    ...snapshot('账号 A'), pending: true, dailySeed: { closed: false, known: true, claimed: false, verifying: true },
    actions: { claimSeed: { enabled: false } },
  }));
  p.click('领取今日黑布林种子');
  await h.flush();
  assert.match(p.text(), /正在自动核对/);
  assert.doesNotMatch(p.text(), /没有首次回包|请刷新查看进度/);
  p.click('领取今日黑布林种子');
  p.bind('账号 A', 1797726600000);
  await h.flush();
  assert.match(p.text(), /手动补核/);
  assert.match(p.text(), /今日已领取/);
  assert.doesNotMatch(p.text(), /正在自动核对/);
  assert.deepEqual([p.api.calls.post.length, p.api.calls.get.length], [1, 3]);
});

test('手动领种补读与切号相撞时不带回原账号成功或错误提示', async t => {
  const p = await mount(t);
  const delayed = h.deferred();
  p.api.setPost(async () => { throw new Error('账号 A 写入应答中断'); });
  p.api.setGet(async (_url, config) => config.headers['x-account-id'] === '账号 A'
    ? delayed.promise : response(snapshot('账号 B')));
  p.click('领取今日黑布林种子');
  await h.waitFor(() => p.api.calls.get.length === 2, '补读领种状态');
  p.bind('账号 B');
  await h.flush();
  delayed.resolve(response(lateReceipt(false, 1797726600000)));
  await h.flush();
  assert.match(p.text(), /账号 B/);
  assert.doesNotMatch(p.text(), /账号 A|手动补核|写入应答中断|今日已领取/);
});

function earlyField(at = 0) {
  const state = timedField();
  state.guide.serverNow -= 295;
  state.guide.harvestAt = at;
  return state;
}

test('提前采收只将原本的库存刷新前移一次，页面操作和过时标记不产生请求', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await mount(t);
  let reads = 0;
  p.api.setGet(async () => {
    reads++;
    const state = earlyField(reads === 1 ? 1000 : 2000);
    if (reads > 1) { state.guide.field = null; state.balance = '20'; }
    return response(state);
  });
  p.click('刷新'); await h.flush();
  for (const old of [999, 1000, '2000']) {
    p.bind('账号 A', undefined, old);
    await h.flush(); t.mock.timers.tick(12000); await h.flush();
    assert.equal(reads, 1);
  }
  p.bind('账号 A', undefined, 2000); await h.flush();
  t.mock.timers.tick(4999); await h.flush();
  assert.equal(reads, 1);
  t.mock.timers.tick(3002); await h.flush();
  assert.equal(reads, 2);
  assert.match(p.text(), /黑布林库存：20/);
  t.mock.timers.tick(400000); await h.flush();
  assert.equal(reads, 2);
  assert.equal(p.api.calls.post.length, 0);
});

test('酿造结果先到时复用本地进度，提前刷新取消，切号也取消旧计划', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await mount(t);
  const calls = [];
  p.api.setGet(async url => {
    calls.push(url);
    const state = earlyField();
    if (url.endsWith('/progress')) {
      state.guide.field = null;
      state.lastResult = { action: 'start', at: 3000 };
      state.receipts = [{ action: 'start', at: 3000, auto: true, base: '80', amount: '7' }];
    }
    return response(state);
  });
  p.click('刷新'); await h.flush();
  p.bind('账号 A', undefined, 2000); await h.flush();
  t.mock.timers.tick(3000); await h.flush();
  p.bind('账号 A', 3000, 2000); await h.flush();
  t.mock.timers.tick(50000); await h.flush();
  assert.match(p.text(), /投入 7 个黑布林/);
  assert.deepEqual(calls, ['/api/activity/qingmei', '/api/activity/qingmei/progress']);
  p.bind('账号 B'); await h.flush();
  p.bind('账号 B', undefined, 4000); await h.flush();
  p.bind('账号 C'); await h.flush();
  t.mock.timers.tick(50000); await h.flush();
  assert.equal(calls.length, 4);
  assert.equal(p.api.calls.post.length, 0);
});
