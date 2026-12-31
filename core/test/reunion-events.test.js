const test = require('node:test');
const assert = require('node:assert/strict');
const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
const { selectUnknownOnlineActivities, selectKnownActivityReviewRoots } = require('../src/controllers/admin-activity-update-routes');
const h = require('./activity-availability.test');

const start = Date.parse('2026-12-28T10:00:00+08:00');
const end = Date.parse('2027-01-04T00:00:00+08:00');
const path = '/api/activity/reunion-events';
const info = { tiers: 3, perTier: 10, activeDaily: 10, bonusDaily: 15, cooldownDays: 30 };
function events() {
  const common = { startTime: start / 1000, endTime: end / 1000 - 1, visible: true, enabled: false, status: 0 };
  const payload = {
    uid: 'RestaurantReunionUI', friendId: 'never-forward',
    tips: { txt: [
      '共有3档相聚任务，每档任务可最多各完成10次。',
      '成功回归的玩家进入30天冷却期，期间不会出现在他人的召回列表中。',
      '活跃玩家每日可获取相聚互动礼包10次，每日0点重置。',
      '<b>never-forward</b>',
    ] },
    buffTips: { txt: ['新手与回归农场主每日相聚互动礼包获取上限为15次，获取次数将于每日0点重置。'] },
  };
  return [
    { ...common, id: 2026122900, parentId: 0, type: 1, title: '餐厅相聚' },
    { ...common, id: 2026122901, parentId: 2026122900, type: 34, title: '餐厅相聚', payload },
    { ...common, id: 2026123100, parentId: 0, type: 1, title: '新手红包' },
    { ...common, id: 2026123101, parentId: 2026123100, type: 30, title: '新手红包', payload: null },
  ];
}

function fixture() {
  const ctx = { connected: true, allowed: true, scope: 'one', list: events, calls: [] };
  let handler;
  registerAdminGameUpdateRoutes({
    app: {
      get: (name, fn) => { if (name === path) handler = fn; },
      post: name => assert.notEqual(name, path),
    },
    provider: {
      getGamePanelReadScope: id => id + ctx.scope,
      getStatus: () => ({ connection: { connected: ctx.connected } }),
      getActivityDiscoveryList: async id => { ctx.calls.push(id); return ctx.list(id); },
    },
    getAccountIdFromRequest: req => req.id,
    canAccessAccount: (_req, id) => ctx.allowed && ['a', 'b'].includes(id),
    sendProviderError: res => res.status(502).json({ ok: false }),
  });
  assert.ok(handler, '活动页缺少当前账号的相聚与红包列表读取');
  ctx.read = async (id = 'a') => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    await handler({ id }, res);
    return { status: res.statusCode, ...res.body };
  };
  return ctx;
}

test('两组本期入口可复核，新增的兄弟节点仍能被扫描到', () => {
  const known = Object.entries(require('../src/services/activity')).filter(([key]) => key.endsWith('_ACTIVITY_ID')).map(([, value]) => value);
  const list = events();
  const extra = { ...list[1], id: 2026122902 };
  assert.deepEqual(selectUnknownOnlineActivities([...list, extra], known, start / 1000).map(x => x.id), [extra.id]);
  assert.deepEqual(selectKnownActivityReviewRoots(list, known, start / 1000).map(x => x.id).sort(), [2026122900, 2026123100]);
});

test('活动窗口按北京时间精确到秒。只读选中账号，分开任务上限与个人资格', async t => {
  let now = start - 1;
  t.mock.method(Date, 'now', () => now);
  const fx = fixture();
  assert.deepEqual((await fx.read()).state, { active: false });
  assert.deepEqual(fx.calls, []);
  now = start;
  const result = await fx.read();
  assert.deepEqual(result.state, {
    active: true, readAt: start, reunion: 'listed', packet: 'listed', rules: info,
  });
  assert.equal(JSON.stringify(result).includes('never-forward'), false);
  fx.list = () => [];
  assert.equal((await fx.read()).state.packet, 'listed');
  now = end - 1;
  assert.deepEqual((await fx.read('b')).state, {
    active: true, readAt: now, reunion: 'absent', packet: 'absent', rules: null,
  });
  now = end;
  assert.deepEqual((await fx.read('b')).state, { active: false });
  assert.deepEqual(fx.calls, ['a', 'b']);
});

test('规则变动按本次实际数字显示。错期、错组、重复、隐藏或字段缺失不会显示旧规则', async t => {
  t.mock.method(Date, 'now', () => start);
  const fx = fixture();
  let index = 0;
  async function change(fn) {
    const list = events();
    fn(list);
    fx.scope = String(++index);
    fx.list = () => list;
    return (await fx.read()).state;
  }
  const updated = await change(list => { list[1].payload.tips.txt[0] = '共有4档相聚任务，每档任务可最多各完成8次。'; });
  assert.deepEqual(updated.rules, { ...info, tiers: 4, perTier: 8 });
  for (const modify of [
    list => list.shift(), list => list.push(list[0]), list => list.push(list[1]),
    list => { list[0].startTime -= 1; }, list => { list[1].endTime -= 1; },
    list => { list[1].parentId = 2026123100; }, list => { list[1].type = 11; },
    list => { list[1].visible = false; }, list => { list[0].title = '下期'; },
  ]) {
    const state = await change(modify);
    assert.equal(state.reunion, 'incomplete');
    assert.equal(state.packet, 'listed');
    assert.equal(state.rules, null);
  }
  for (const alter of [
    x => { x.uid = 'FriendRecallUI'; }, x => { x.tips.txt = null; },
    x => x.tips.txt.push(x.tips.txt[0].replace('3档', '8档')),
    x => { x.buffTips.txt = ['15']; },
  ]) {
    const state = await change(list => alter(list[1].payload));
    assert.equal(state.rules, null);
    assert.equal(state.packet, 'listed');
  }
  assert.equal((await change(list => list.pop())).packet, 'incomplete');
  assert.equal((await change(list => { list[3].parentId = 0; })).packet, 'incomplete');
});

test('仅授权在线账号可读，合并并发请求。失权、重连、到期、列表错误都不沿用上次结果', async t => {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const fx = fixture();
  assert.equal((await fx.read('other')).status, 403);
  fx.connected = false;
  const offline = await fx.read();
  assert.equal(offline.ok, false);
  assert.equal(offline.state, undefined);
  assert.match(offline.error, /账号未连接/);
  assert.deepEqual(fx.calls, []);
  fx.connected = true;
  const gate = h.deferred();
  fx.list = () => gate.promise;
  const both = [fx.read(), fx.read()];
  await h.flush();
  assert.deepEqual(fx.calls, ['a']);
  fx.allowed = false;
  gate.resolve(events());
  for (const res of await Promise.all(both)) assert.equal(res.state, undefined);
  fx.allowed = true;
  fx.scope = 'two';
  fx.list = () => null;
  assert.equal((await fx.read()).status, 502);
  fx.scope = 'three';
  fx.list = () => { throw new Error('never-forward'); };
  const failure = await fx.read();
  assert.equal(failure.status, 502);
  assert.equal(JSON.stringify(failure).includes('never-forward'), false);
  fx.scope = 'after-failure';
  const delayed = h.deferred();
  fx.list = () => delayed.promise;
  const stale = fx.read();
  await h.flush();
  fx.scope = 'four';
  delayed.resolve(events());
  assert.equal((await stale).state, undefined);
  const pending = h.deferred();
  fx.list = () => pending.promise;
  const last = fx.read();
  await h.flush();
  now = end;
  pending.resolve(events());
  assert.deepEqual((await last).state, { active: false });
});

test('新手红包只显示本期同组的任务进度，列表与详情走相同解码，不转发任务正文或领取状态', async t => {
  const { loadProto, types } = require('../src/utils/proto');
  await loadProto();
  t.mock.method(Date, 'now', () => start);
  const { Writer } = require('protobufjs/minimal');
  const infoType = types.ActivityListReply.root.lookupType('gamepb.activitypb.ActivityInfo');
  function header(item) {
    return infoType.encode(infoType.fromObject({
      ...item, parent_id: item.parentId, start_time: item.startTime, end_time: item.endTime,
    })).finish();
  }
  function task(progress, target = 8, id = 987654321) {
    const row = Writer.create().uint32(8).int64(id);
    if (progress !== undefined) row.uint32(16).int64(progress);
    return row.uint32(24).int64(target).uint32(32).int32(2).uint32(50).string('never-forward').finish();
  }
  // Independent wire fixture: ActivityNode.124 -> tasks.1 -> id, progress, target.
  function record(...rows) {
    const out = Writer.create();
    for (const row of rows) out.uint32(10).bytes(row);
    return out.finish();
  }
  function wire(records, changes = {}) {
    const [, , root, child] = events();
    const entry = Writer.create().uint32(10).bytes(header({ ...child, ...changes }));
    for (const bytes of records) entry.uint32(124 * 8 + 2).bytes(bytes);
    const group = Writer.create().uint32(10).bytes(header(root)).uint32(18).bytes(entry.finish());
    return Writer.create().uint32(10).bytes(group.finish()).finish();
  }
  const calls = [];
  let body = wire([record(task(3))]);
  t.mock.method(require('../src/utils/network'), 'sendMsgAsync', async (service, method) => {
    assert.equal(service, 'gamepb.activitypb.ActivityService');
    calls.push(method);
    return { body };
  });
  const modulePath = require.resolve('../src/services/activity');
  const previous = require.cache[modulePath];
  delete require.cache[modulePath];
  let activity;
  try { activity = require(modulePath); }
  finally {
    if (previous) require.cache[modulePath] = previous;
    else delete require.cache[modulePath];
  }
  const fx = fixture();
  fx.list = async id => id === 'a' ? activity.getActivityDiscoveryList() : events();
  const first = await fx.read();
  assert.deepEqual(first.state.packetProgress, { current: 3, target: 8 });
  assert.equal((await fx.read('b')).state.packetProgress, undefined);
  const group = await activity.getActivityGroupSnapshot(2026123100);
  assert.deepEqual(group.children[0].details.packetProgress, first.state.packetProgress);
  assert.doesNotMatch(JSON.stringify([first, group]), /never-forward|987654321|task_bodies|claimable/);
  const mismatched = await activity.getActivityGroupSnapshot(2026122900);
  assert.equal(mismatched.children[0].details.packetProgress, undefined);
  assert.deepEqual(calls, ['List', 'GetGroup', 'GetGroup']);
  body = wire([record(task(0))]);
  fx.scope = 'reconnected';
  assert.deepEqual((await fx.read()).state.packetProgress, { current: 0, target: 8 });
  let seq = 0;
  for (body of [
    wire([]), wire([record(task(undefined))]), wire([record(task(-1))]), wire([record(task(1, 0))]),
    wire([record(task(1, 2, 0))]), wire([record(task(1, '9007199254740993'))]),
    wire([record(task(1), task(2))]), wire([record(task(1)), record(task(2))]),
    wire([Buffer.from([10, 127])]), wire([record(task(2))], { type: 34 }),
    wire([record(task(2))], { parentId: 2026122900 }), wire([record(task(2))], { startTime: start / 1000 - 1 }),
  ]) {
    fx.scope = `next-${++seq}`;
    const result = await fx.read();
    assert.equal(result.ok, true);
    assert.equal(result.state.packetProgress, undefined);
  }
  assert.deepEqual(calls.slice(3), Array.from({ length: seq + 1 }, () => 'List'));
});

test('实装活动页按需读取、展示分档与好友入口。切号、错误、过期不显示旧结果', async t => {
  let now = end - 50;
  t.mock.method(Date, 'now', () => now);
  const set = globalThis.setTimeout;
  let expire;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay !== 50) return set(fn, delay, ...args);
    expire = fn;
    return 0;
  });
  const api = h.apiMock();
  const reply = { active: true, readAt: now, reunion: 'listed', packet: 'listed', rules: info, packetProgress: { current: 0, target: 8 } };
  let result = () => ({ data: { ok: true, state: reply } });
  api.setGet(async url => url === path ? result() : { data: { ok: true, activity: h.snapshot() } });
  const page = h.mountActivityPage(api);
  const button = () => h.buttonsOf(page.root).find(n => /餐厅相聚与新手红包/.test(h.textOf(n)));
  const readCalls = () => api.calls.get.filter(call => call.url === path);
  const text = () => h.textOf(page.root);
  try {
    await h.flush();
    assert.ok(button(), '活动页没有当期入口');
    assert.match(text(), /餐厅相聚.*活动规则.*经营任务、补餐、学菜和打扫.*餐厅托管需单独开启/s);
    assert.equal(h.findAll(page.root, n => n.tag === 'a' && n.props.href === '/restaurant').length, 1);
    assert.doesNotMatch(text(), /餐厅已解锁|餐厅未解锁|已开启餐厅托管/);
    assert.deepEqual(readCalls(), []);
    h.click(button());
    await h.flush();
    assert.deepEqual(readCalls(), [{ url: path, accountId: 'acc-1' }]);
    assert.match(text(), /3 档.*每档最多 10 次/s);
    assert.match(text(), /活跃玩家每天最多 10 次.*新手和回归玩家每天最多 15 次/s);
    assert.match(text(), /30 天/);
    assert.match(text(), /红包资格和领取结果/);
    assert.match(text(), /红包任务进度 0 \/ 8/);
    assert.doesNotMatch(text(), /可领红包|已领取红包/);
    assert.equal(h.findAll(page.root, n => n.tag === 'a' && n.props.href === '/friends').length, 1);
    const gate = h.deferred();
    result = () => gate.promise;
    h.click(button());
    await h.flush();
    page.accountRef.value = 'acc-2';
    await h.flush();
    gate.resolve({ data: { ok: true, state: reply } });
    await h.flush();
    assert.doesNotMatch(text(), /3 档|红包资格和领取结果|红包任务进度/);
    result = () => ({ data: { ok: true, state: { ...reply, rules: null, packet: 'absent', packetProgress: undefined } } });
    h.click(button());
    await h.flush();
    assert.equal(readCalls().at(-1).accountId, 'acc-2');
    assert.match(text(), /本次列表未显示新手红包/);
    assert.doesNotMatch(text(), /3 档|每天最多 15 次/);
    result = () => ({ data: { ok: true, state: { ...reply, packetProgress: undefined } } });
    h.click(button());
    await h.flush();
    assert.match(text(), /本次未读到完整的任务进度/);
    assert.doesNotMatch(text(), /红包任务进度/);
    result = () => ({ data: { ok: false, error: 'never-forward' } });
    h.click(button());
    await h.flush();
    assert.match(text(), /活动列表读取失败/);
    assert.doesNotMatch(text(), /never-forward|本次列表未显示新手红包/);
    for (const broken of [
      { ...reply, readAt: Number.MAX_SAFE_INTEGER },
      { ...reply, rules: { ...info, perTier: -1 } },
      { ...reply, reunion: 'absent' },
      { ...reply, packet: 'claimed' },
      { ...reply, packet: 'absent' },
      { ...reply, packetProgress: { current: -1, target: 8 } },
      { ...reply, packetProgress: { current: '0', target: 8 } },
      { ...reply, packetProgress: { current: 1, target: 0 } },
    ]) {
      result = () => ({ data: { ok: true, state: broken } });
      h.click(button());
      await h.flush();
      assert.match(text(), /活动列表读取失败/);
      assert.doesNotMatch(text(), /3 档|红包资格和领取结果|红包任务进度/);
    }
    result = () => ({ data: { ok: true, state: reply } });
    h.click(button());
    await h.flush();
    assert.match(text(), /3 档/);
    now = end;
    expire();
    await h.flush();
    assert.equal(button(), undefined);
    assert.doesNotMatch(text(), /餐厅相聚|新手红包|去餐厅/);
    assert.equal(api.calls.post.length, 0);
  } finally { h.render(null, page.root); }
});
