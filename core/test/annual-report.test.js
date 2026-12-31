const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./activity-availability.test');
const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
const { registerAdminActivityUpdateRoutes } = require('../src/controllers/admin-activity-update-routes');
const monitor = require('../src/services/activity-update-monitor');

const start = Date.parse('2026-12-31T10:00:00+08:00');
const end = Date.parse('2027-01-08T00:00:00+08:00');
const path = '/api/activity/annual-report';

function events() {
  const row = { title: '年度报告', startTime: start / 1000, endTime: end / 1000 - 1, visible: true, enabled: false };
  return [
    { ...row, id: 2027010100, parentId: 0, type: 1 },
    { ...row, id: 2027010101, parentId: 2027010100, type: 37, status: 11,
      payload: { uid: 'AnnualReportStartUI', detail: 'never-forward' } },
  ];
}

function fixture() {
  let handler;
  const fx = { calls: [], scope: 'one', online: true, allowed: true, list: events };
  registerAdminGameUpdateRoutes({
    app: { get: (url, fn) => { if (url === path) handler = fn; }, post: url => assert.notEqual(url, path) },
    provider: {
      getGamePanelReadScope: id => id + fx.scope,
      getStatus: () => ({ connection: { connected: fx.online } }),
      getActivityDiscoveryList: async id => { fx.calls.push(id); return fx.list(); },
    },
    getAccountIdFromRequest: req => req.id,
    canAccessAccount: (_req, id) => fx.allowed && ['a', 'b'].includes(id),
    sendProviderError: () => assert.fail('列表错误不应转发上游信息'),
  });
  assert.ok(handler, '缺少年度报告入口查询');
  fx.read = async (id = 'a') => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await handler({ id }, res);
    return { status: res.code, ...res.body };
  };
  return fx;
}

test('年度报告只确认当前账号的本期入口，不猜个人资格或转发原始内容', async t => {
  let now = start - 1;
  t.mock.method(Date, 'now', () => now);
  const fx = fixture();
  assert.deepEqual((await fx.read()).state, { active: false });
  assert.equal((await fx.read('x')).status, 403);
  now = start;
  fx.online = false;
  assert.equal((await fx.read()).ok, false);
  assert.deepEqual(fx.calls, []);
  fx.online = true;
  assert.deepEqual((await fx.read()).state, { active: true, readAt: now, entry: 'listed' });
  assert.equal((await fx.read()).upstreamCached, true);
  fx.list = () => [];
  now = end - 1;
  assert.deepEqual((await fx.read('b')).state, { active: true, readAt: now, entry: 'absent' });
  now = end;
  assert.deepEqual((await fx.read('b')).state, { active: false });
  assert.deepEqual(fx.calls, ['a', 'b']);
});

test('根子隐藏、错组、错期、变更入口、重复节点和读取失败分别处理', async t => {
  t.mock.method(Date, 'now', () => start);
  const fx = fixture();
  let n = 0;
  async function change(edit) {
    const list = events();
    edit(list);
    fx.scope = String(++n);
    fx.list = () => list;
    return (await fx.read()).state.entry;
  }
  for (const index of [0, 1]) assert.equal(await change(rows => { rows[index].visible = false; }), 'hidden');
  for (const edit of [
    rows => rows.shift(), rows => rows.pop(), rows => rows.push(rows[0]), rows => rows.push(rows[1]),
    rows => { rows[0].startTime--; }, rows => { rows[1].endTime++; },
    rows => { rows[1].type++; }, rows => { rows[1].parentId = 0; },
    rows => { rows[1].payload.uid = 'AnotherUI'; }, rows => { delete rows[0].visible; },
  ]) assert.equal(await change(edit), 'incomplete');
  fx.scope = 'bad';
  fx.list = () => { throw new Error('never-forward'); };
  const failure = await fx.read();
  assert.equal(failure.status, 502);
  assert.doesNotMatch(JSON.stringify(failure), /never-forward/);
  fx.scope = 'bad-list';
  fx.list = () => ({});
  assert.equal((await fx.read()).status, 502);
});

test('年度报告合并并发读取，失权、换连接和到期均丢弃在途结果', async t => {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  for (const change of [fx => { fx.allowed = false; }, fx => { fx.scope = 'two'; }, () => { now = end; }]) {
    const fx = fixture();
    const gate = h.deferred();
    fx.list = () => gate.promise;
    const pending = [fx.read(), fx.read()];
    await h.flush();
    assert.deepEqual(fx.calls, ['a']);
    change(fx);
    gate.resolve(events());
    for (const res of await Promise.all(pending)) {
      if (now === end) assert.deepEqual(res.state, { active: false });
      else assert.equal(res.state, undefined);
    }
  }
});

test('年度报告不挤占四个既有详情名额，入口变更和新兄弟节点仍会被发现', async t => {
  t.mock.method(Date, 'now', () => start);
  const known = [2026122200, 2026122500, 2026123100, 2026122900];
  const list = [...events(), ...known.map(id => ({ id, type: 1, parentId: 0, visible: true,
    startTime: start / 1000, endTime: start / 1000 + 600 }))];
  const calls = [];
  t.after(() => monitor.stopActivityUpdateMonitor());
  registerAdminActivityUpdateRoutes({
    app: { get() {}, post() {} }, requireAdminToken() {},
    provider: {
      getAccounts: () => ({ accounts: [{ id: 'a', running: true }] }),
      isAccountRunning: () => true,
      getStatus: () => ({ connection: { connected: true } }),
      getActivityDiscoveryList: async () => structuredClone(list),
      getActivityGroupSnapshot: async (_account, id) => { calls.push(id); return { id }; },
      getBag: async () => ({}),
    },
  });
  const first = await monitor.runActivityUpdateScan();
  assert.deepEqual(first.online.unknownActivityIds, []);
  assert.deepEqual(calls.splice(0), known);
  assert.equal(first.online.groups.find(g => g.id === list[0].id).reviewKind, 'list-only');
  list[1].payload.uid = 'ChangedUI';
  const changed = await monitor.runActivityUpdateScan();
  assert.notEqual(monitor.computeReportDigest(first), monitor.computeReportDigest(changed));
  assert.deepEqual(calls.splice(0), known);
  list.push({ ...list[1], id: 2027010102 });
  const next = await monitor.runActivityUpdateScan();
  assert.deepEqual(next.online.unknownActivityIds, [2027010102]);
  assert.deepEqual(calls.splice(0), [2027010100, ...known]);
  assert.equal(next.online.groups.filter(g => g.id === list[0].id).length, 1);
  list.pop();
  list.pop();
  await monitor.runActivityUpdateScan();
  assert.equal(calls.length, 4);
  assert.ok(calls.includes(2027010100));
});

test('年度报告入口按需查询，切号、失败与截止后不会展示旧结果', async t => {
  let now = end - 37;
  t.mock.method(Date, 'now', () => now);
  const set = globalThis.setTimeout;
  const expiry = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay !== 37) return set(fn, delay, ...args);
    expiry.push(fn);
    return 0;
  });
  const api = h.apiMock();
  const reply = { data: { ok: true, state: { active: true, entry: 'listed', readAt: now } } };
  let result = () => reply;
  api.setGet(async url => url === path ? result() : { data: { ok: true, activity: h.snapshot() } });
  const page = h.mountActivityPage(api);
  const button = () => h.buttonsOf(page.root).find(n => /年度报告入口/.test(h.textOf(n)));
  const calls = () => api.calls.get.filter(x => x.url === path);
  const text = () => h.textOf(page.root);
  try {
    await h.flush();
    assert.ok(button());
    assert.deepEqual(calls(), []);
    h.click(button());
    await h.flush();
    assert.match(text(), /当前账号的活动列表已显示/);
    assert.deepEqual(calls(), [{ url: path, accountId: 'acc-1' }]);
    const gate = h.deferred();
    result = () => gate.promise;
    h.click(button());
    await h.flush();
    page.accountRef.value = 'acc-2';
    await h.flush();
    gate.resolve(reply);
    await h.flush();
    assert.doesNotMatch(text(), /当前账号的活动列表已显示/);
    result = () => ({ data: { ok: true, state: { active: true, entry: 'absent', readAt: now } } });
    h.click(button());
    await h.flush();
    assert.equal(calls().at(-1).accountId, 'acc-2');
    assert.match(text(), /本次活动列表没有年度报告/);
    for (const bad of [{ ok: false, error: 'never-forward' }, { ok: true, state: { active: true, entry: 'claimed', readAt: now } }]) {
      result = () => ({ data: bad });
      h.click(button());
      await h.flush();
      assert.match(text(), /年度报告入口读取失败/);
      assert.doesNotMatch(text(), /never-forward|本次活动列表没有年度报告/);
    }
    now = end;
    for (const expire of expiry) expire();
    await h.flush();
    assert.equal(button(), undefined);
    assert.equal(api.calls.post.length, 0);
  } finally { h.render(null, page.root); }
});
