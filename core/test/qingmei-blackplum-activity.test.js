const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const qingmei = require('../src/services/qingmei-activity');
const activityService = require('../src/services/activity');
const gameConfig = require('../src/config/gameConfig');

test('琼酿换万金（黑布林）活动常量：2026-12-18 新一期 ID / 道具 / 分享参数', () => {
  assert.equal(qingmei.QINGMEI_GROUP_ACTIVITY_ID, 2026121700);
  assert.equal(qingmei.QINGMEI_DAILY_ACTIVITY_ID, 2026121701);
  assert.equal(qingmei.QINGMEI_BREW_ACTIVITY_ID, 2026121702);
  assert.equal(qingmei.QINGMEI_SEED_ITEM_ID, 20017);
  assert.equal(qingmei.QINGMEI_ITEM_ID, 40017);
  assert.equal(qingmei.QINGMEI_REWARD_ITEM_ID, 1005);
  assert.equal(qingmei.QINGMEI_DAILY_GRANT_ID, 5);
  assert.equal(qingmei.QINGMEI_DAILY_SEED_COUNT, 24);
  assert.equal(qingmei.QINGMEI_SHARE_SOURCE, 32);
  assert.equal(qingmei.QINGMEI_SHARE_SCENE, 216);
  assert.equal(qingmei.QINGMEI_ACTIVITY_BEGIN_SEC, 1797573600);
  assert.equal(qingmei.QINGMEI_ACTIVITY_END_SEC, 1798214399);
  for (const name of ['getQingmeiActivity', 'claimQingmeiDailySeed', 'startQingmeiBrew', 'continueQingmeiBrew', 'settleQingmeiBrew'])
    assert.equal(typeof qingmei[name], 'function', name);
});

test('activity.js 导出新活动 ID，activity-update 的 knownActivityIds 可识别', () => {
  assert.equal(activityService.QINGMEI_GROUP_ACTIVITY_ID, 2026121700);
  assert.equal(activityService.QINGMEI_DAILY_ACTIVITY_ID, 2026121701);
  assert.equal(activityService.QINGMEI_BREW_ACTIVITY_ID, 2026121702);
  const known = Object.entries(activityService)
    .filter(([key, value]) => key.endsWith('_ACTIVITY_ID') && Number.isFinite(Number(value)))
    .map(([, value]) => Number(value));
  for (const id of [2026121700, 2026121701, 2026121702]) assert.ok(known.includes(id));
});

test('已补黑布林种子 20017 / 果实 40017 的本地物品与植物索引', () => {
  assert.equal(gameConfig.getItemById(20017)?.name, '黑布林种子');
  assert.equal(gameConfig.getItemById(20017)?.type, 5);
  assert.equal(gameConfig.getItemById(40017)?.name, '黑布林');
  assert.equal(gameConfig.getPlantBySeedId(20017)?.name, '黑布林');
  assert.equal(gameConfig.getPlantBySeedId(20017)?.fruit?.id, 40017);
  assert.equal(gameConfig.getPlantBySeedId(20017).size, 1);
  assert.ok(gameConfig.getSeedImageBySeedId(20017));
  assert.ok(gameConfig.getItemImageById(40017));
  assert.equal(gameConfig.isSeedItem(20017), true);
  const plantImages = path.join(__dirname, '../src/gameConfig/plant_images/Crop_17');
  assert.ok(fs.existsSync(path.join(plantImages, '1.png')));
});

test('activitypb 新活动协议消息可编码/解码', async () => {
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const reply = proto.types.BlackPlumReply;
  const encoded = reply.encode(reply.create({
    id: 2026121702,
    cmd: 7,
    qingmei_brew_started: { base_gold: 100 },
    qingmei_quote: { round: 1, unit_price: 5, total_gold: 50, doubled: true },
    qingmei_settlement: { settlement_mode: 2, total_gold: 77, reward: { id: 1005, count: 77 } },
    rewards: [{ id: 1005, count: 77 }],
  })).finish();
  const decoded = reply.decode(encoded);
  assert.equal(Number(decoded.qingmei_quote.round), 1);
  assert.equal(Number(decoded.qingmei_settlement.total_gold), 77);
  assert.equal(Number(decoded.qingmei_brew_started.base_gold), 100);

  const nodeReply = reply.decode(reply.encode(reply.create({
    group: { activity: { id: 2026121702, title: '琼酿换万金' }, qingmei_brew_data: { base_gold: 100, current_round: 1, max_rounds: 3, reward_item_id: 1005 }, qingmei_daily_seed: { claimed: false, grant: { grant_id: 5, item: { id: 20017, count: 24 } } } },
  })).finish());
  assert.equal(Number(nodeReply.group.qingmei_brew_data.max_rounds), 3);
  assert.equal(Number(nodeReply.group.qingmei_daily_seed.grant.grant_id), 5);
  assert.equal(Number(nodeReply.group.qingmei_brew_data.reward_item_id), 1005);
});

test('sharepb.BlackPlumShareRequest 支持 field_1 / field_4', async () => {
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const t = proto.types.BlackPlumShareRequest;
  const buf = t.encode(t.create({ field_1: 32, field_4: 216 })).finish();
  const d = t.decode(buf);
  assert.equal(d.field_1, 32);
  assert.equal(d.field_4, 216);
});

test('黑布林协议与原每日分享、历史活动隔离', async () => {
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const { ReportShareRequest, ActivityOperateRequest, BlackPlumShareRequest } = proto.types;
  assert.deepEqual([...ReportShareRequest.encode({ shared: true }).finish()], [8, 1]);
  assert.deepEqual([...BlackPlumShareRequest.encode({ field_1: 32, field_4: 216 }).finish()], [8, 32, 32, 216, 1]);
  const old = ActivityOperateRequest.encode({ qingmei_claim_params: { type: 9 } }).finish();
  assert.equal(ActivityOperateRequest.decode(old).qingmei_claim_params.type, 9);
});

async function fixture(t) {
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const network = require('../src/utils/network');
  const bag = require('../src/services/bag-reader');
  const clock = require('../src/utils/utils');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'plum-test-'));
  const old = process.env.FARM_DATA_DIR;
  process.env.FARM_DATA_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.FARM_DATA_DIR;
    else process.env.FARM_DATA_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const f = { now: 1797573600, gid: '42', socket: { readyState: 1 }, connected: true,
    writes: [], starts: [], reads: [], bagReads: 0, reports: 0,
    brew: { current_round: 0, max_rounds: 3, reward_item_id: 1005, base_gold: 0 },
    grant: { grant_id: 5, item: { id: 20017, count: 24 } },
    items: [{ uid: '9007199254740999', id: 40017, count: '300' }] };
  t.mock.method(clock, 'getServerTimeSec', () => f.now);
  t.mock.method(network, 'getUserState', () => ({ gid: f.gid }));
  t.mock.method(network, 'getWs', () => f.socket);
  t.mock.method(network, 'isConnected', () => f.connected);
  t.mock.method(bag, 'getBag', async () => {
    f.bagReads++;
    f.beforeBag?.();
    if (f.bagError) throw new Error('offline');
    return { items: f.items };
  });
  t.mock.method(network, 'sendMsgAsync', async (service, method, bytes) => {
    const { BlackPlumRequest, BlackPlumReply, BlackPlumShareRequest } = proto.types;
    if (method === 'ReportShare') {
      const share = BlackPlumShareRequest.decode(bytes);
      assert.deepEqual([share.field_1, share.field_4], [32, 216]);
      f.reports++;
      if (f.swap) f.socket = {};
      return { body: Buffer.alloc(0) };
    }
    if (method === 'GetGroup') {
      const id = Number(proto.types.ActivityGetGroupRequest.decode(bytes).id);
      assert.equal(id, 2026121700);
      f.reads.push(id);
      if (f.dailyError) throw new Error('offline');
      const child = { activity: { id: f.child || 2026121701, parent_id: f.parent || id },
        qingmei_daily_seed: { claimed: !!f.claimed, grant: f.grant } };
      const group = { activity: { id: f.root || id }, children: f.duplicate ? [child, child] : [child] };
      return { body: proto.types.BlackPlumGroupReply.encode({ group }).finish() };
    }
    assert.equal(method, 'Operate');
    const req = BlackPlumRequest.decode(bytes);
    const id = Number(req.id), cmd = Number(req.cmd);
    const reply = { id, cmd };
    if (cmd === 7) {
      f.reads.push(id);
      reply.group = { activity: { id: f.wrongId || id } };
      assert.equal(id, 2026121702);
      reply.group.qingmei_brew_data = f.brew;
      const body = BlackPlumReply.encode(reply).finish();
      if (f.beforeQuery) await f.beforeQuery();
      return { body };
    } else {
      f.writes.push(cmd);
      if (cmd === 14) {
        f.starts.push(req.qingmei_wine_start.items.map(item => [String(item.id), Number(item.count)]));
        await f.beforeStart?.();
      }
      if (f.fail) throw f.fail;
      if (!f.empty) {
        if (cmd === 4) {
          assert.equal(Number(req.qingmei_claim_params.grant_id), 5);
          if (f.childOnly) f.claimed = true;
          if (f.otherReward) reply.rewards = [{ id: 1005, count: 50 }];
          else if (!f.childOnly) reply.rewards = [f.grant.item];
        } else if (cmd === 14) {
          f.brew.base_gold = 300;
          reply.qingmei_brew_started = { base_gold: 300 };
        } else if (cmd === 15) {
          const round = ++f.brew.current_round;
          f.brew.quote_totals = [980];
          reply.qingmei_quote = { round, total_gold: 980 };
        } else if (cmd === 16) {
          assert.equal(req.qingmei_wine_sell.multiple, 2);
          Object.assign(f.brew, { current_round: 0, base_gold: 0, quote_totals: [] });
          reply.qingmei_settlement = { settlement_mode: 2, total_gold: 1470, reward: { id: 1005, count: 1470 } };
        }
      }
    }
    return { body: BlackPlumReply.encode(reply).finish() };
  });
  f.readJournal = () => JSON.parse(fs.readFileSync(path.join(dir, 'black-plum-202612-' + f.gid + '.json')));
  f.writeJournal = value => fs.writeFileSync(path.join(dir, 'black-plum-202612-' + f.gid + '.json'), JSON.stringify(value));
  f.input = async () => ({ stamp: (await qingmei.getQingmeiActivity()).stamp, confirm: true });
  return f;
}

const panel = () => qingmei.getQingmeiActivity({ forPanel: true });
const brewQuery = 2026121702;
const grantQuery = 2026121700;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function workerPanel(f) {
  const source = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
  const start = source.indexOf('const FRIEND_PANEL_ENTRY_METHODS = new Set([');
  const end = source.indexOf('// ==================== 每日礼包总览', start);
  assert.ok(start >= 0 && end > start);
  const responses = new Map();
  const handleApiCall = vm.runInNewContext(source.slice(start, end) + '\nhandleApiCall', {
    isRunning: true, loginReady: true, getWs: () => f.socket,
    sendToMaster: response => responses.set(response.id, response),
    require: name => {
      assert.equal(name, '../services/qingmei-activity');
      return qingmei;
    },
  });
  let sequence = 0;
  return async () => {
    const id = ++sequence;
    await handleApiCall({ id, method: 'getQingmeiActivity', args: [] });
    const response = responses.get(id);
    assert.equal(response?.type, 'api_response');
    assert.equal(response.error, null);
    return response.result;
  };
}

test('Worker 琼酿面板两次并发与短窗口刷新共用一组查询，TTL 到期重新读取', async t => {
  const f = await fixture(t);
  const getPanel = workerPanel(f);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const [first, second] = await Promise.all([getPanel(), getPanel()]);
  f.items[0].count = '299';
  now += 14999;
  const third = await getPanel();
  assert.equal(first.actions.claimSeed.enabled, true);
  assert.equal(second.actions.start.enabled, true);
  assert.deepEqual(f.reads, [brewQuery, grantQuery]);
  assert.equal(f.bagReads, 1);
  assert.equal(third.balance, '300');
  now++;
  assert.equal((await getPanel()).balance, '299');
  assert.deepEqual(f.reads, [brewQuery, grantQuery, brewQuery, grantQuery]);
  assert.equal(f.bagReads, 2);
  assert.deepEqual(f.writes, []);
  assert.equal(f.reports, 0);
});

test('琼酿面板共用并发查询错误，短窗口限流后可恢复', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.beforeQuery = () => { throw new Error('合成查询超时'); };
  const results = await Promise.allSettled([panel(), panel()]);
  assert.deepEqual(results.map(r => r.reason?.message), ['合成查询超时', '合成查询超时']);
  assert.equal(results[0].reason, results[1].reason);
  f.beforeQuery = undefined;
  await assert.rejects(panel(), /合成查询超时/);
  assert.deepEqual(f.reads, [brewQuery]);
  assert.equal(f.bagReads, 0);
  now += 15000;
  assert.equal((await panel()).balance, '300');
  assert.deepEqual(f.reads, [brewQuery, brewQuery, grantQuery]);
});

test('琼酿面板断线、换连接和切号后丢弃旧成功与旧错误', async t => {
  const f = await fixture(t);
  for (const [change, lateError] of [
    [async () => {
      f.connected = false;
      await assert.rejects(panel(), /请先连接游戏账号/);
      f.connected = true;
      f.socket = {};
    }, undefined],
    [() => { f.gid = '43'; }, new Error('旧账号超时')],
    [() => { f.socket = {}; }, new Error('旧连接超时')],
  ]) {
    f.socket = {};
    const response = deferred();
    const started = deferred();
    f.beforeQuery = () => { started.resolve(); return response.promise; };
    const stale = assert.rejects(panel(), /活动面板已变化/);
    await started.promise;
    f.beforeQuery = undefined;
    await change();
    const count = String(Number(f.items[0].count) - 1);
    f.items[0].count = count;
    assert.equal((await panel()).balance, count);
    if (lateError) response.reject(lateError);
    else response.resolve();
    await stale;
    assert.equal((await panel()).balance, count);
  }
  assert.deepEqual(f.reads, Array.from({ length: 3 }, () => [brewQuery, brewQuery, grantQuery]).flat());
  assert.equal(f.bagReads, 3);
  assert.deepEqual(f.writes, []);
});

test('琼酿面板缓存命中和在途读取均遵守北京时间换日、发种截止与活动结束', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.now--;
  assert.equal(await panel(), null);
  assert.deepEqual(f.reads, []);
  f.now = Date.parse('2026-12-19T00:00:00+08:00') / 1000 - 1;
  assert.equal((await panel()).dailySeed.claimed, false);
  f.now++;
  f.claimed = true;
  assert.equal((await panel()).dailySeed.claimed, true);
  f.now = qingmei.QINGMEI_SEED_END_SEC - 1;
  const response = deferred();
  const started = deferred();
  f.beforeQuery = () => { started.resolve(); return response.promise; };
  const stale = assert.rejects(panel(), /活动面板已变化/);
  await started.promise;
  f.beforeQuery = undefined;
  f.now++;
  assert.equal((await panel()).dailySeed.closed, true);
  response.resolve();
  await stale;
  assert.deepEqual(f.reads, [brewQuery, grantQuery, brewQuery, grantQuery, brewQuery, brewQuery]);
  assert.equal(f.bagReads, 3);
  f.now = qingmei.QINGMEI_ACTIVITY_END_SEC;
  assert.equal((await panel()).actions.start.enabled, true);
  now += 15000;
  const lastResponse = deferred();
  const lastStarted = deferred();
  f.beforeQuery = () => { lastStarted.resolve(); return lastResponse.promise; };
  const afterEnd = assert.rejects(panel(), /活动面板已变化/);
  await lastStarted.promise;
  f.now++;
  assert.equal(await panel(), null);
  lastResponse.reject(new Error('活动结束前的旧错误'));
  await afterEnd;
  assert.equal(await panel(), null);
  assert.equal(f.reads.length, 7);
  assert.equal(f.bagReads, 3);
  assert.deepEqual(f.writes, []);
});

test('琼酿策略保存和手动执行入场使旧面板失效，库存减少时按实时库存拒绝', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const initial = await panel();
  now += 15000;
  const response = deferred();
  const started = deferred();
  f.beforeQuery = () => { started.resolve(); return response.promise; };
  const stale = assert.rejects(panel(), /活动面板已变化/);
  await started.promise;
  f.beforeQuery = undefined;
  qingmei.setQingmeiPolicy({ stamp: initial.stamp, confirm: true,
    policy: { revision: initial.policy.revision, claim: true } });
  const updated = await panel();
  assert.equal(updated.policy.claim, true);
  assert.equal(updated.policy.revision, initial.policy.revision + 1);
  response.reject(new Error('旧策略超时'));
  await stale;

  f.items[0].count = '299';
  await assert.rejects(qingmei.startQingmeiBrew({ stamp: initial.stamp, confirm: true }), /确认本次操作/);
  await assert.rejects(qingmei.startQingmeiBrew({ stamp: updated.stamp, confirm: false }), /确认本次操作/);
  assert.equal((await panel()).balance, '300');
  await assert.rejects(qingmei.startQingmeiBrew({ stamp: updated.stamp, confirm: true,
    ingredients: [{ uid: f.items[0].uid, count: '300' }] }), /活动状态已变化/);
  assert.equal((await panel()).balance, '299');
  assert.deepEqual(f.reads, [brewQuery, grantQuery, brewQuery, brewQuery, grantQuery, brewQuery, grantQuery, brewQuery, grantQuery]);
  assert.equal(f.bagReads, 4);
  assert.deepEqual(f.writes, []);
});

test('琼酿托管未知回执后重建面板，迟到快照不能污染对账后的缓存', async t => {
  const f = await fixture(t);
  const step = steps(t);
  await save(f, { brew: true, fruitLimit: 100, fruitReserve: 50 });
  assert.equal((await panel()).fruitUsage.pending, 0);
  const writeStarted = deferred();
  const writeResponse = deferred();
  f.beforeStart = () => { writeStarted.resolve(); return writeResponse.promise; };
  const executing = step();
  await writeStarted.promise;

  const readStarted = deferred();
  const readResponse = deferred();
  f.beforeQuery = () => { readStarted.resolve(); return readResponse.promise; };
  const stale = Promise.allSettled([panel()]);
  await readStarted.promise;
  f.beforeQuery = undefined;
  writeResponse.reject(Object.assign(new Error('发送后超时'), { code: 'LOCAL_REQUEST_TIMEOUT' }));
  await executing;
  assert.deepEqual(f.writes, [14]);

  f.brew.base_gold = 300;
  const before = f.bagReads;
  const results = await Promise.allSettled([panel(), panel()]);
  readResponse.resolve();
  const [previous] = await stale;
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled']);
  assert.equal(previous.status, 'rejected');
  assert.match(previous.reason.message, /活动面板已变化/);
  const snapshots = [...results.map(result => result.value), await panel()];
  for (const snapshot of snapshots) assert.deepEqual(snapshot.fruitUsage, { used: 100, pending: 0 });
  assert.equal(f.bagReads, before + 1);
  assert.equal(f.readJournal().brew, undefined);
});

test('真实编解码覆盖领种、64 位批次、三轮报价和明确授权后的分享结算', async t => {
  const f = await fixture(t);
  const claim = await qingmei.claimQingmeiDailySeed(await f.input());
  assert.equal(claim.snapshot.dailySeed.claimed, true);
  await assert.rejects(qingmei.claimQingmeiDailySeed(await f.input()));
  const input = { ...await f.input(), ingredients: f.items };
  const first = qingmei.startQingmeiBrew(input);
  await assert.rejects(qingmei.startQingmeiBrew(input));
  assert.equal((await first).snapshot.actions.start.enabled, false);
  for (let i = 1; i <= 3; i++)
    assert.equal((await qingmei.continueQingmeiBrew(await f.input())).snapshot.currentRound, i);
  await assert.rejects(qingmei.continueQingmeiBrew(await f.input()));
  await assert.rejects(qingmei.settleQingmeiBrew(await f.input()));
  assert.equal(f.reports, 0);
  const result = await qingmei.settleQingmeiBrew({ ...await f.input(), share: true });
  assert.match(result.message, /1470/);
  assert.equal(f.reports, 1);
  assert.deepEqual(f.writes, [4, 14, 15, 15, 15, 16]);
});

test('北京时间首秒、末日停止发种、末秒仍可酿造、结束后不再读写', async t => {
  const f = await fixture(t);
  f.now--;
  assert.equal(await qingmei.getQingmeiActivity(), null);
  assert.deepEqual(f.reads, []);
  f.now++;
  assert.equal((await qingmei.getQingmeiActivity()).actions.claimSeed.enabled, true);
  f.now = Date.parse('2026-12-25T00:00:00+08:00') / 1000 - 1;
  const input = await f.input();
  f.now++;
  await assert.rejects(qingmei.claimQingmeiDailySeed(input));
  f.reads = [];
  const lastDay = await qingmei.getQingmeiActivity();
  assert.equal(lastDay.actions.claimSeed.enabled, false);
  assert.deepEqual(f.reads, [2026121702]);
  f.now = 1798214399;
  assert.equal((await qingmei.getQingmeiActivity()).actions.start.enabled, true);
  f.now++;
  assert.equal(await qingmei.getQingmeiActivity(), null);
  assert.equal(qingmei.nextAt(), Infinity, '排程无需再唤醒已结束的活动');
  assert.deepEqual(f.writes, []);
});

test('琼酿专属路由到期后停止派发，已提交的结算仍返回回执', async t => {
  const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
  let now = qingmei.QINGMEI_ACTIVITY_END_SEC * 1000;
  t.mock.method(Date, 'now', () => now);
  const routes = new Map();
  const app = { get: (url, handler) => routes.set(`GET ${url}`, handler), post: (url, handler) => routes.set(`POST ${url}`, handler) };
  const read = deferred();
  const settle = deferred();
  const calls = [];
  registerAdminGameUpdateRoutes({
    app,
    getAccountIdFromRequest: () => 'synthetic-farm',
    canAccessAccount: req => req.allowed,
    provider: {
      getStatus: () => ({ connection: { connected: true } }), getGamePanelReadScope: () => 'fixture-session',
      getQingmeiActivity: () => { calls.push('read'); return read.promise; },
      settleQingmeiBrew: () => { calls.push('settle'); return settle.promise; },
      setQingmeiPolicy: () => { calls.push('policy'); return {}; },
      getFriendItems: () => { calls.push('friendItems'); return []; },
    },
  });
  async function call(route, allowed = true) {
    const result = { status: 200 };
    await routes.get(route)({ allowed, body: { confirm: true } }, {
      status(code) { result.status = code; return this; },
      json(body) { result.body = body; },
    });
    return result;
  }
  const oldRead = call('GET /api/activity/qingmei');
  const oldSettlement = call('POST /api/activity/qingmei/brew/settle');
  assert.deepEqual(calls, ['read', 'settle']);
  now += 1000;
  read.resolve({ active: true });
  settle.resolve({ confirmed: true });
  assert.equal((await oldRead).status, 410);
  assert.equal((await oldSettlement).body.data.confirmed, true);
  const ended = [...routes.keys()].filter(key => key.includes('/api/activity/qingmei'));
  assert.equal(ended.length, 7);
  for (const route of ended) assert.equal((await call(route)).status, 410, route);
  assert.equal((await call('GET /api/activity/qingmei', false)).status, 403);
  assert.equal((await call('GET /api/friend-items')).status, 200);
  assert.deepEqual(calls, ['read', 'settle', 'friendItems']);
});

test('缺少日奖励、错期、未知背包、数量异常、账号与库存变化均不发送', async t => {
  const f = await fixture(t);
  f.dailyError = f.bagError = true;
  const state = await qingmei.getQingmeiActivity();
  assert.equal(state.actions.claimSeed.enabled, false);
  assert.equal(state.actions.start.enabled, false);
  f.dailyError = f.bagError = false;
  f.grant.item.id = 20018;
  assert.equal((await qingmei.getQingmeiActivity()).actions.claimSeed.enabled, false);
  f.wrongId = 2026080101;
  assert.equal(await qingmei.getQingmeiActivity(), null);
  f.wrongId = null;
  const item = f.items[0];
  const input = await f.input();
  for (const list of [[item, item], [{ ...item, uid: '01' }], [{ ...item, uid: '12' }], ...[0, -1, 301, 0.5, '1e2', 'NaN'].map(count => [{ ...item, count }])])
    await assert.rejects(qingmei.startQingmeiBrew({ ...input, ingredients: list }));
  item.count = '299';
  await assert.rejects(qingmei.startQingmeiBrew({ ...input, ingredients: [item] }));
  f.gid = '43';
  await assert.rejects(qingmei.startQingmeiBrew({ ...input, ingredients: [item] }));
  assert.deepEqual(f.writes, []);
});

test('缺回执不报成功，重新加载服务也不重发，直到查到新进度', async t => {
  const f = await fixture(t);
  f.empty = true;
  await assert.rejects(qingmei.startQingmeiBrew({ ...await f.input(), ingredients: f.items }), /回执/);
  const key = require.resolve('../src/services/qingmei-activity');
  delete require.cache[key];
  const fresh = require(key);
  const state = await fresh.getQingmeiActivity();
  assert.equal(state.actions.start.enabled, false);
  await assert.rejects(fresh.startQingmeiBrew({ stamp: state.stamp, confirm: true, ingredients: f.items }));
  f.brew.base_gold = 300;
  assert.equal((await fresh.getQingmeiActivity()).actions.continue.enabled, true);
  assert.deepEqual(f.writes, [14]);
});

test('只认业务错误码 1034014，跨日重置，分享时换连接不发出售', async t => {
  const f = await fixture(t);
  f.fail = { serverErrorCode: 1034014, isServerBusinessError: true };
  assert.equal((await qingmei.claimQingmeiDailySeed(await f.input())).snapshot.dailySeed.claimed, true);
  f.now += 86400;
  assert.equal((await qingmei.getQingmeiActivity()).actions.claimSeed.enabled, true);
  f.fail = new Error('1034014');
  await assert.rejects(qingmei.claimQingmeiDailySeed(await f.input()));
  assert.equal((await qingmei.getQingmeiActivity()).dailySeed.claimed, false);
  Object.assign(f.brew, { current_round: 1, base_gold: 10, quote_totals: [12] });
  f.swap = true;
  await assert.rejects(qingmei.settleQingmeiBrew({ ...await f.input(), share: true }));
  assert.equal(f.reports, 1);
  assert.deepEqual(f.writes, [4, 4]);
});

test('日种子资格只使用本期活动组唯一的当日子项，拒绝错组、歧义和不符奖励', async t => {
  const f = await fixture(t);
  f.claimed = true;
  const first = await qingmei.getQingmeiActivity();
  assert.deepEqual(f.reads, [2026121702, 2026121700]);
  assert.equal(first.dailySeed.claimed, true);
  for (const key of ['child', 'root', 'parent', 'duplicate']) {
    f[key] = 42;
    const result = await qingmei.getQingmeiActivity();
    assert.equal(result.dailySeed.known, false);
    assert.equal(result.dailySeed.claimed, false);
    assert.equal(result.actions.claimSeed.enabled, false);
    delete f[key];
  }
  f.grant.item.count--;
  assert.equal((await qingmei.getQingmeiActivity()).dailySeed.known, false);
  f.items[0].is_locked = true;
  assert.equal((await qingmei.getQingmeiActivity()).actions.start.enabled, false);
});

async function save(f, options, svc = qingmei) {
  const state = await svc.getQingmeiActivity();
  return svc.setQingmeiPolicy({ stamp: state.stamp, confirm: true, useStock: true, share: true,
    policy: { ...Object.fromEntries(Object.entries(state.policy).filter(([, value]) => value !== null)), ...options } });
}
function steps(t, svc = qingmei, patrol = svc.patrol) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return async (current = () => true) => {
    const at = svc.nextAt();
    if (Number.isFinite(at)) now = Math.max(now, at + 1);
    return patrol(current);
  };
}

test('托管分项授权，领取、投料、目标报价、分享出售按新状态逐次执行', async t => {
  const f = await fixture(t);
  const step = steps(t);
  const state = await qingmei.getQingmeiActivity();
  const budget = { fruitLimit: 100, fruitReserve: 50 };
  const request = { stamp: state.stamp, confirm: true, policy: { ...state.policy, ...budget, brew: true, share: true } };
  assert.throws(() => qingmei.setQingmeiPolicy(request), /单独确认/);
  assert.throws(() => qingmei.setQingmeiPolicy({ ...request, useStock: true }), /单独确认/);
  await save(f, { claim: true, brew: true, share: true, rounds: 2, ...budget });
  assert.throws(() => qingmei.setQingmeiPolicy({ ...request, useStock: true, share: true }));
  await step(() => false);
  assert.deepEqual(f.writes, []);
  for (const [index, cmd] of [4, 14, 15, 15, 16].entries()) {
    await step();
    assert.equal(f.writes.length, index + 1);
    assert.equal(f.writes.at(-1), cmd);
  }
  assert.equal(f.reports, 1);
  assert.match((await qingmei.getQingmeiActivity()).lastResult.message, /1470/);
  await save(f, { claim: false, brew: false, share: false });
  f.reads.length = 0;
  await step();
  assert.deepEqual(f.reads, []);
  assert.equal(qingmei.nextAt(), Infinity);
});

test('托管可单独领种，跨重启生效，不跨账号，未授权分享停在报价', async t => {
  const f = await fixture(t);
  await save(f, { claim: true });
  const key = require.resolve('../src/services/qingmei-activity');
  delete require.cache[key];
  const fresh = require(key);
  const step = steps(t, fresh);
  await step();
  await step();
  assert.deepEqual(f.writes, [4]);
  f.gid = '43';
  assert.equal((await fresh.getQingmeiActivity()).policy.claim, false);
  f.gid = '42';
  await save(f, { brew: true, rounds: 1, fruitLimit: 100, fruitReserve: 50 }, fresh);
  await step();
  await step();
  await step();
  assert.deepEqual(f.writes, [4, 14, 15]);
  assert.equal(f.reports, 0);
});

test('托管缺回执时重读也不重发，撤销授权后无额外写入', async t => {
  const f = await fixture(t);
  await save(f, { brew: true, fruitLimit: 100, fruitReserve: 50 });
  const step = steps(t);
  f.empty = true;
  await step();
  await step();
  assert.deepEqual(f.writes, [14]);
  f.brew.base_gold = 200;
  f.empty = false;
  await save(f, { brew: false });
  await step();
  assert.deepEqual(f.writes, [14]);
});

test('自动投料按本期上限编码，库存充足时只发 100，出售后不重置额度', async t => {
  const f = await fixture(t);
  const worker = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
  const timerStart = worker.indexOf('async function onTimer_shop_travel(');
  const timerEnd = worker.indexOf('function startRanchAutomationTimer', timerStart);
  const apiStart = worker.indexOf('async function handleApiCall(');
  const apiEnd = worker.indexOf('// ==================== 每日礼包总览', apiStart);
  let response, scheduled = 0;
  const ws = { readyState: 1 };
  const { handle, tick } = require('node:vm').runInNewContext(
    worker.slice(timerStart, timerEnd) + worker.slice(apiStart, apiEnd) + '\n({ handle: handleApiCall, tick: onTimer_shop_travel })',
    {
      FRIEND_PANEL_ENTRY_METHODS: new Set(), BAG_PANEL_ENTRY_METHODS: new Set(),
      getWs: () => ws, isRunning: true, loginReady: true, unifiedSchedulerRunning: true, unifiedTickActive: false,
      scheduleUnifiedNextTick: () => { scheduled++; }, sendToMaster: message => { response = message; },
      getAutomation: () => ({ friend: false }), canRunRanchAutomation: () => true,
      farmTaskRunning: false, stealTaskRunning: false, isFarmSummaryReadActive: () => false,
      require: spec => {
        if (spec === '../services/qingmei-activity') return qingmei;
        if (spec === '../services/shop-travel-actions') return { tick: async () => {} };
        if (spec === '../services/solar-calendar') return { patrol: async () => {} };
        throw new Error('unexpected worker dependency: ' + spec);
      },
    });
  await handle({ method: 'setQingmeiPolicy', args: [{ ...await f.input(), useStock: true, share: true,
    policy: { revision: 0, claim: false, plant: false, brew: true, share: true, rounds: 1, fruitLimit: 100, fruitReserve: 50 } }] });
  assert.equal(response.error, null);
  assert.equal(scheduled, 1);
  const step = steps(t, qingmei, tick);
  await step();
  assert.deepEqual(f.starts, [[['9007199254740999', 100]]]);
  await step();
  await step();
  await step();
  assert.deepEqual(f.writes, [14, 15, 16]);
  assert.deepEqual((await qingmei.getQingmeiActivity()).fruitUsage, { used: 100, pending: 0 });
});

test('自动投料排除锁定库存，按批次切分并留存，手动投料维持独立用量', async t => {
  const f = await fixture(t);
  const step = steps(t);
  f.items = [
    { uid: '12', id: 40017, count: '70' },
    { uid: '11', id: 40017, count: '60' },
    { uid: '13', id: 40017, count: '500', locked: true },
  ];
  await save(f, { brew: true, fruitLimit: 300, fruitReserve: 50 });
  await step();
  assert.deepEqual(f.starts, [[['11', 60], ['12', 20]]]);
  f.brew.base_gold = 0;
  f.items[0].count = '50';
  f.items[1].count = '0';
  await step();
  assert.deepEqual(f.writes, [14]);
  await qingmei.startQingmeiBrew({ ...await f.input(), automatic: true,
    ingredients: [{ uid: '12', count: '30' }] });
  assert.deepEqual(f.starts.at(-1), [['12', 30]]);
  assert.deepEqual((await qingmei.getQingmeiActivity()).fruitUsage, { used: 80, pending: 0 });
  f.brew.base_gold = 0;
  f.items[0].count = '300';
  await step();
  assert.deepEqual(f.starts.at(-1), [['12', 220]]);
  assert.deepEqual((await qingmei.getQingmeiActivity()).fruitUsage, { used: 300, pending: 0 });
});

test('旧 brew 设置只暂停新批次，原授权续酿仍可用，局部保存保留范围', async t => {
  const f = await fixture(t);
  f.writeJournal({ policy: { brew: true, plant: true, rounds: 2, revision: 1 } });
  const key = require.resolve('../src/services/qingmei-activity');
  delete require.cache[key];
  const fresh = require(key);
  const step = steps(t, fresh);
  await step();
  assert.deepEqual(f.writes, [], '旧授权不能消耗现有库存');
  f.brew.base_gold = 300;
  await step();
  assert.deepEqual(f.writes, [15]);
  const legacy = await fresh.getQingmeiActivity();
  const echoed = fresh.setQingmeiPolicy({ stamp: legacy.stamp, confirm: true,
    policy: { ...legacy.policy, claim: true } });
  assert.deepEqual([echoed.policy.claim, echoed.policy.fruitLimit, echoed.policy.fruitReserve], [true, null, null]);
  await save(f, { fruitLimit: 100, fruitReserve: 50 }, fresh);
  const state = await fresh.getQingmeiActivity();
  const request = { stamp: state.stamp, confirm: true };
  const update = policy => fresh.setQingmeiPolicy({ ...request, policy: { revision: state.policy.revision, ...policy } });
  assert.throws(() => update({ fruitLimit: 101 }), /单独确认/);
  assert.throws(() => update({ fruitReserve: 49 }), /单独确认/);
  assert.throws(() => update({ rounds: 3 }), /单独确认/);
  for (const bad of [-1, 1.5, '100', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => update({ fruitLimit: bad }), /非负安全整数/);
    assert.throws(() => update({ fruitReserve: bad }), /非负安全整数/);
  }
  const { policy } = update({ claim: true });
  assert.deepEqual([policy.fruitLimit, policy.fruitReserve, policy.plant, policy.rounds], [100, 50, true, 2]);
});

test('相互冲突的拒绝与未知标记不能释放自动投料预留', async t => {
  const f = await fixture(t);
  const step = steps(t);
  await save(f, { brew: true, fruitLimit: 100, fruitReserve: 50 });
  f.fail = Object.assign(new Error('结果仍未知'), { isLocalRequestRejection: true, unknown: true });
  await step();
  f.fail = null;
  await step();
  assert.deepEqual(f.writes, [14]);
  assert.deepEqual((await qingmei.getQingmeiActivity()).fruitUsage, { used: 0, pending: 100 });
});

test('损坏的既存酿造声明保留防重，独立的领种仍可执行', async t => {
  const f = await fixture(t);
  const step = steps(t);
  await save(f, { brew: true, fruitLimit: 100, fruitReserve: 50 });
  for (const brew of [null, false, 0, '', { action: 'start', round: false }]) {
    f.writeJournal({ ...f.readJournal(), brew });
    const state = await qingmei.getQingmeiActivity();
    assert.equal(state.actions.start.enabled, false);
    assert.equal(state.pending, true);
    assert.equal(state.fruitUsage.pending, null);
    await step();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.readJournal().brew, brew);
  }
  await save(f, { claim: true });
  await step();
  assert.deepEqual(f.writes, [4]);
  assert.deepEqual(f.readJournal().brew, { action: 'start', round: false });
});

test('自动声明在发送前持久化，明确未发和业务拒绝分别释放额度', async t => {
  const f = await fixture(t);
  const step = steps(t);
  await save(f, { brew: true, fruitLimit: 100, fruitReserve: 50 });
  const observed = [];
  f.beforeStart = () => observed.push(f.readJournal().brew);
  for (const metadata of [{ isLocalRequestRejection: true }, { isServerBusinessError: true, serverErrorCode: 1000050 },
    { isLocalRequestRejection: true, isGovernedRejection: true, governedReason: 'budget_total' },
    { code: 'LOCAL_BUSINESS_PAUSED' }]) {
    f.fail = Object.assign(new Error('明确拒绝'), metadata);
    await step();
    assert.deepEqual((await qingmei.getQingmeiActivity()).fruitUsage, { used: 0, pending: 0 });
  }
  assert.equal(observed.length, 4);
  for (const row of observed) assert.deepEqual([row.action, row.autoFruit], ['start', 100]);
  assert.equal(Object.hasOwn(f.readJournal(), 'brew'), false);
  f.fail = null;
  await step();
  assert.deepEqual((await qingmei.getQingmeiActivity()).fruitUsage, { used: 100, pending: 0 });
});

test('自动回执未知跨午夜重启持续防重，降额和停用重开保留本期用量', async t => {
  const f = await fixture(t);
  const step = steps(t);
  await save(f, { brew: true, fruitLimit: 100, fruitReserve: 50 });
  f.fail = Object.assign(new Error('发送后超时'), { code: 'LOCAL_REQUEST_TIMEOUT' });
  await step();
  assert.deepEqual((await qingmei.getQingmeiActivity()).fruitUsage, { used: 0, pending: 100 });
  f.now += 86400;
  const key = require.resolve('../src/services/qingmei-activity');
  delete require.cache[key];
  const fresh = require(key);
  const afterRestart = steps(t, fresh);
  await save(f, { brew: false, fruitLimit: 50 }, fresh);
  await save(f, { brew: true }, fresh);
  await afterRestart();
  assert.deepEqual(f.writes, [14]);
  f.brew.base_gold = 300;
  for (let n = 0; n < 2; n++)
    assert.deepEqual((await fresh.getQingmeiActivity()).fruitUsage, { used: 100, pending: 0 });
  f.brew.base_gold = 0;
  await afterRestart();
  assert.deepEqual(f.writes, [14]);
});

test('并发面板读取先确认，迟到写回执不恢复已核声明或重复记账', async t => {
  const f = await fixture(t);
  const step = steps(t);
  await save(f, { brew: true, fruitLimit: 100, fruitReserve: 50 });
  let sent, release;
  const requestStarted = new Promise(resolve => { sent = resolve; });
  f.beforeStart = () => new Promise(resolve => { release = resolve; sent(); });
  const inFlight = step();
  await requestStarted;
  try {
    assert.deepEqual((await qingmei.getQingmeiActivity()).fruitUsage, { used: 0, pending: 100 });
    f.brew.base_gold = 300;
    const reads = await Promise.allSettled([qingmei.getQingmeiActivity(), qingmei.getQingmeiActivity()]);
    const confirmed = reads.filter(result => result.status === 'fulfilled');
    assert.equal(confirmed.length, 1);
    assert.deepEqual(confirmed[0].value.fruitUsage, { used: 100, pending: 0 });
    assert.match(reads.find(result => result.status === 'rejected').reason.message, /活动记录已变化/);
  } finally {
    release();
    await inFlight;
  }
  const result = await inFlight;
  assert.deepEqual(result.snapshot.fruitUsage, { used: 100, pending: 0 });
  assert.equal(f.readJournal().brew, undefined);
});

test('自动托管遇到未知库存、损坏账本、临发库存变化与截止时间均不发包', async t => {
  const f = await fixture(t);
  const step = steps(t);
  await save(f, { brew: true, fruitLimit: 100, fruitReserve: 50 });
  f.bagError = true;
  await step();
  f.bagError = false;
  const journal = f.readJournal();
  f.writeJournal({ ...journal, autoFruitUsed: '0' });
  await step();
  f.writeJournal({ ...journal, policy: { ...journal.policy, fruitReserve: 2.5 } });
  await step();
  f.writeJournal({ ...journal, policy: { ...journal.policy, rounds: -1 } });
  await step();
  f.writeJournal({ ...journal, autoFruitUsed: Number.MAX_SAFE_INTEGER, brew: { action: 'start', round: 0, autoFruit: 50 } });
  f.brew.base_gold = 1;
  await step();
  assert.equal(f.readJournal().brew?.autoFruit, 50, '累计溢出不能解除已登记的预留');
  assert.equal((await qingmei.getQingmeiActivity()).fruitUsage?.pending, 50);
  f.brew.base_gold = 0;
  f.writeJournal(journal);
  let bagReads = 0;
  f.beforeBag = () => { if (++bagReads === 2) f.items[0].count = '50'; };
  await step();
  assert.equal(bagReads, 2);
  f.items[0].count = '300';
  bagReads = 0;
  f.beforeBag = () => { if (++bagReads === 2) f.now = qingmei.QINGMEI_ACTIVITY_END_SEC + 1; };
  await step();
  assert.equal(bagReads, 2);
  assert.deepEqual(f.writes, []);
});

test('领种仅返回子活动已领也能核实到账并清空背包缓存，空回包本身不足为证', async t => {
  const f = await fixture(t);
  const invalidated = t.mock.method(require('../src/services/warehouse'), 'invalidatePanelBagCache', () => {});
  f.childOnly = true;
  const result = await qingmei.claimQingmeiDailySeed(await f.input());
  assert.equal(result.snapshot.dailySeed.claimed, true);
  assert.equal(result.snapshot.actions.claimSeed.enabled, false);
  assert.equal(invalidated.mock.callCount(), 1);
  f.now += 86400;
  f.claimed = false;
  f.empty = true;
  await assert.rejects(qingmei.claimQingmeiDailySeed(await f.input()), /回执/);
  assert.equal((await qingmei.getQingmeiActivity()).pending, true);
  assert.equal(invalidated.mock.callCount(), 1);
  assert.deepEqual(f.writes, [4, 4]);
});

test('免打扰下仅提示恢复时间，不改变领种资格和授权', async t => {
  const f = await fixture(t);
  const original = process.env.FARM_ACCOUNT_ID;
  t.after(() => {
    if (original === undefined) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = original;
  });
  process.env.FARM_ACCOUNT_ID = '42';
  await save(f, { claim: true });
  t.mock.method(Date, 'now', () => Date.parse('2026-12-20T00:00:00+08:00'));
  t.mock.method(require('../src/models/store'), 'getPauseRemainMs', () => 30600000);
  const state = await qingmei.getQingmeiActivity();
  assert.match(state.next, /免打扰至 08:30.*恢复巡查后领取今日种子/);
  assert.equal(state.actions.claimSeed.enabled, true);
  assert.equal(state.policy.claim, true);
  assert.equal(f.writes.length, 0);
});

test('托管建议按本期免费种子基础产量给出上限，保留设置，展示实际成熟日程且不修改报价', async t => {
  const f = await fixture(t);
  const farm = require('../src/services/farming-orchestrator');
  const plant = gameConfig.getPlantBySeedId(20017);
  let nextAt = f.now + 34560;
  t.mock.method(farm, 'getCropProgress', id => {
    assert.equal(id, plant.id);
    return { count: 2, nextAt };
  });
  const view = await qingmei.getQingmeiActivity();
  assert.deepEqual(view.guide.field, { count: 2, nextAt });
  assert.equal(view.guide.baseSeconds, 43200);
  assert.equal(view.guide.sow, true);
  assert.equal(view.guide.seedDays, 7);
  assert.equal(view.guide.fruitPerSeed, 10);
  assert.deepEqual(view.guide.budget, { limit: 1680, reserve: 0, rounds: 3 });
  nextAt -= 100;
  assert.equal(f.writes.length, 0);
  await save(f, { brew: false, fruitLimit: 77, fruitReserve: 30, rounds: 1 });
  const saved = await qingmei.getQingmeiActivity();
  assert.equal(saved.guide.field.nextAt, nextAt);
  assert.deepEqual(saved.guide.budget, { limit: 77, reserve: 30, rounds: 1 });
  f.now = qingmei.QINGMEI_ACTIVITY_END_SEC - 43200;
  const finalDay = await qingmei.getQingmeiActivity();
  assert.equal(finalDay.guide.sow, false);
  assert.equal(finalDay.dailySeed.closed, true);
  assert.equal(f.writes.length, 0);
});

test('限额投料优先选售价变异，数量变异不重复折算，保留锁定和未识别批次', async t => {
  const f = await fixture(t);
  const step = steps(t);
  f.items = [
    { uid: '1', id: 40017, count: '4', mutant_types: [2, 14] },
    { uid: '2', id: 40017, count: '4', mutant_types: [3] },
    { uid: '3', id: 40017, count: '4', mutant_types: [1, 3] },
    { uid: '4', id: 40017, count: '3', mutant_types: [12] },
    { uid: '5', id: 40017, count: '1', mutant_types: [15, 12], locked: true },
    { uid: '6', id: 40017, count: '2', mutant_types: [8888] },
    { uid: '7', id: 40017, count: '1', mutant_types: [3, 3] },
    { uid: '8', id: 40017, count: '1', mutant_types: [18] },
  ];
  await save(f, { brew: true, fruitLimit: 10, fruitReserve: 11 });
  const view = await qingmei.getQingmeiActivity();
  assert.deepEqual(view.ingredients.map(x => x.priceFactor), [6, 4, 2, 1, null, null, null]);
  assert.equal(view.nextFruit, 8);
  await step();
  assert.deepEqual(f.starts, [[['3', 4], ['4', 3], ['2', 1]]]);
  assert.equal((await qingmei.getQingmeiActivity()).fruitUsage.used, 8);
});

test('手动建议复用投料顺序和保留量，按确认批次发送且不修改托管用量', async t => {
  const f = await fixture(t);
  f.items = [
    { uid: '12', id: 40017, count: '6' },
    { uid: '9007199254740997', id: 40017, count: '3', mutant_types: [3] },
    { uid: '17', id: 40017, count: '5', mutant_types: [18] },
  ];
  const initial = await qingmei.getQingmeiActivity();
  assert.equal(initial.selection.count, 9);
  assert.equal(initial.selection.left, '5');
  await save(f, { brew: true, fruitLimit: 8, fruitReserve: 9 });
  const view = await qingmei.getQingmeiActivity();
  assert.deepEqual(view.selection, { count: 5, left: '9',
    items: [{ uid: '9007199254740997', count: '3' }, { uid: '12', count: '2' }] });
  await assert.rejects(qingmei.startQingmeiBrew({ stamp: initial.stamp, confirm: true, ingredients: initial.selection.items }));
  assert.equal(f.starts.length, 0);
  const result = await qingmei.startQingmeiBrew({ stamp: view.stamp, confirm: true, ingredients: view.selection.items });
  assert.deepEqual(f.starts, [[['9007199254740997', 3], ['12', 2]]]);
  assert.equal(result.snapshot.selection, null);
  assert.equal(result.snapshot.fruitUsage.used, 0);
});

test('仅余特殊变异时不自动消费，仍可领种，批次属性变化后旧酿造确认失效', async t => {
  const f = await fixture(t);
  const step = steps(t);
  f.items[0].mutant_types = [15];
  await save(f, { claim: true, brew: true, fruitLimit: 300, fruitReserve: 0 });
  const old = await f.input();
  f.items[0].mutant_types = [18];
  await assert.rejects(qingmei.startQingmeiBrew({ ...old, ingredients: f.items }));
  await step();
  await step();
  assert.deepEqual(f.writes, [4]);
  const state = await qingmei.getQingmeiActivity();
  assert.equal(state.nextFruit, 0);
  assert.match(state.next, /保留特殊变异/);
});

test('单独清除已停用的酿造用量设置，保留本期累计，不恢复消耗权限', async t => {
  const f = await fixture(t);
  const step = steps(t);
  const clear = async (patch = {}) => {
    const view = await qingmei.getQingmeiActivity();
    return qingmei.setQingmeiPolicy({ stamp: view.stamp, confirm: true, clearLimits: true,
      policy: { revision: view.policy.revision, ...patch } });
  };
  await save(f, { brew: true, fruitLimit: 10, fruitReserve: 50 });
  await assert.rejects(clear(), /单独清除/);
  await step();
  await save(f, { brew: false });
  await assert.rejects(clear({ brew: true }), /单独清除/);
  await assert.rejects(clear({ fruitLimit: 30 }), /单独清除/);
  const { policy } = await clear();
  assert.deepEqual([policy.brew, policy.share, policy.fruitLimit, policy.fruitReserve], [false, false, null, null]);
  assert.equal((await qingmei.getQingmeiActivity()).fruitUsage.used, 10);
  f.brew.base_gold = 0;
  await save(f, { brew: true, fruitLimit: 10, fruitReserve: 0 });
  await step();
  assert.deepEqual(f.starts, [[['9007199254740999', 10]]]);
});

test('仅独立补给设置可授权购买，关闭领种撤销补给，推荐设置与旧面板不能恢复', async t => {
  const f = await fixture(t);
  const stock = { currencyId: 1002, goodsId: 10007, limit: 60, price: 60, seeds: 12 };
  const request = { seedSupply: stock, authorizeSeedPurchase: true };
  const original = await panel();
  assert.equal(original.seedSupply.currencyId, 0);
  const input = { stamp: original.stamp, confirm: true, ...request, policy: { revision: 0 } };
  assert.throws(() => qingmei.setQingmeiPolicy(input));
  const policy = { revision: 0, plant: true, claim: true };
  assert.throws(() => qingmei.setQingmeiPolicy({ ...input, policy, plant: true }));
  const latest = original;
  qingmei.setQingmeiPolicy({ stamp: latest.stamp, confirm: true, plant: true, policy: { ...policy, revision: latest.policy.revision } });
  const free = await panel();
  assert.equal(free.seedSupply.currencyId, 0);
  const paid = { stamp: free.stamp, confirm: true, ...request, policy: { revision: free.policy.revision } };
  assert.throws(() => qingmei.setQingmeiPolicy({ ...paid, authorizeSeedPurchase: false }));
  qingmei.setQingmeiPolicy(paid);
  const next = await panel();
  assert.equal(next.seedSupply.currencyId, 1002);
  assert.equal(next.seedSupply.limit, 60);
  assert.deepEqual(f.writes, []);
  qingmei.setQingmeiPolicy({ stamp: next.stamp, confirm: true, policy: { revision: next.policy.revision, claim: false } });
  assert.equal((await panel()).seedSupply.currencyId, 0);
  assert.throws(() => qingmei.setQingmeiPolicy(paid));
});

test('补给锁绑定同一账号、同一天和托管修订，实际子活动须是本期已领 24 粒', async t => {
  const f = await fixture(t);
  const policy = { revision: 1, plant: true, claim: true };
  const supply = require('../src/services/black-plum-supply');
  const journal = { policy };
  supply.configure(journal, { seedSupply: { currencyId: 1004, goodsId: 10008, limit: 60, price: 60, seeds: 12 },
    policy: { revision: 1 }, authorizeSeedPurchase: true }, policy, f.now);
  f.writeJournal(journal);
  let calls = 0;
  t.mock.method(supply, 'replenish', async ctx => {
    calls++;
    assert.equal(ctx.ready(), true);
    assert.equal(await ctx.grantClaimed(), false);
    f.claimed = true;
    f.grant.item.count = 12;
    assert.equal(await ctx.grantClaimed(), false);
    f.grant.item.count = 24;
    assert.equal(await ctx.grantClaimed(), true);
    const next = await f.input();
    assert.throws(() => qingmei.setQingmeiPolicy({ ...next, policy: { revision: 1, plant: false } }));
    f.gid = '43';
    assert.equal(ctx.ready(), false);
    f.gid = '42';
    return false;
  });
  const pass = qingmei.plantingDecision();
  await pass.replenish(() => false, async () => true);
  assert.equal(calls, 0);
  await pass.replenish(() => true, async () => true);
  await pass.replenish(() => true, async () => true);
  assert.equal(calls, 1);
  f.writeJournal({ ...journal, policy: { ...policy, revision: 2 } });
  assert.equal(pass.ready(), false);
  f.now += 86400;
  assert.equal(pass.ready(), false);
  assert.deepEqual(f.writes, []);
});

test('播种截止与真实种植判断一致，成熟边界截断短缓存且不改动报价', async t => {
  const f = await fixture(t);
  const farm = require('../src/services/farming-orchestrator');
  const store = require('../src/models/store');
  const nextAt = f.now + 5;
  t.mock.method(farm, 'getCropProgress', () => ({ count: 1, nextAt }));
  t.mock.method(store, 'isAutomationOn', () => true);
  f.writeJournal({ policy: { revision: 1, plant: true } });
  const { guide } = await panel();
  assert.equal(guide.serverNow, f.now);
  assert.equal(guide.stopSeedAt, 1798128000);
  assert.equal(guide.closeAt, 1798214400);
  assert.equal(guide.lastSowBefore, 1798170899);
  const reads = f.bagReads;
  f.now += 4;
  await panel();
  assert.equal(f.bagReads, reads);
  f.now++;
  await panel();
  assert.equal(f.bagReads, reads + 1);
  f.now = guide.lastSowBefore - 1;
  assert.equal((await panel()).guide.sow, true);
  assert.equal(qingmei.plantingDecision().ready(), true);
  f.now++;
  assert.equal((await panel()).guide.sow, false);
  assert.equal(qingmei.plantingDecision().ready(), false);
  assert.deepEqual(f.writes, []);
});

test('空库存时按成熟时间唤醒，种子通知只清面板，果实正增量仅提前一次授权巡查', async t => {
  const f = await fixture(t);
  const step = steps(t);
  f.items = [];
  const nextAt = f.now + 91;
  t.mock.method(require('../src/services/farming-orchestrator'), 'getCropProgress', () => ({ count: 1, nextAt }));
  t.mock.method(require('../src/models/store'), 'isAutomationOn', () => true);
  await save(f, { claim: false, plant: false, brew: true, share: false, rounds: 2, fruitLimit: 20, fruitReserve: 0 });
  await step();
  assert.equal(qingmei.nextAt() - Date.now(), 94000);
  await panel();
  const reads = f.bagReads;
  const change = (id, delta) => qingmei.onBagDelta([{ item: { id, count: 20 }, delta }]);
  change(40016, 50);
  await panel();
  assert.equal(f.bagReads, reads);
  change(20017, 24);
  await panel();
  assert.equal(f.bagReads, reads + 1);
  change(40017, -2);
  change(40017, 0);
  assert.equal(qingmei.nextAt() - Date.now(), 94000);
  change(40017, 20);
  assert.equal(qingmei.nextAt() - Date.now(), 3000);
  assert.deepEqual(f.writes, []);
  await step(() => false);
  assert.equal(qingmei.nextAt() - Date.now(), 15000);
  change(40017, 20);
  assert.equal(qingmei.nextAt() - Date.now(), 15000);
  await step();
  assert.deepEqual(f.writes, []);
  f.items = [{ uid: '3009', id: 40017, count: '8' }];
  change(40017, 20);
  await step();
  assert.deepEqual(f.writes, [14]);
  assert.equal(f.readJournal().autoFruitUsed, 8);
});

test('换线、撤销托管或变更账号会丢弃上一批果实通知的调度资格', async t => {
  const f = await fixture(t);
  const step = steps(t);
  f.items = [];
  await save(f, { brew: true, fruitLimit: 20, fruitReserve: 0 });
  const signal = () => qingmei.onBagDelta([{ item: { id: 40017 }, delta: 20 }]);
  for (const key of ['gid', 'socket']) {
    await step();
    const current = f[key], until = qingmei.nextAt();
    f[key] = key === 'socket' ? {} : '43';
    signal();
    f[key] = current;
    signal();
    assert.equal(qingmei.nextAt(), until);
  }
  await step();
  await save(f, { brew: false });
  await step();
  signal();
  assert.equal(qingmei.nextAt(), Infinity);
  assert.deepEqual(f.writes, []);
});

test('托管逐笔保留已领、实际投料、报价和结算，查看回执不会发起游戏查询或延长授权', async t => {
  const f = await fixture(t);
  const step = steps(t);
  await save(f, { claim: true, brew: true, share: true, rounds: 2, fruitLimit: 100, fruitReserve: 50 });
  assert.equal(qingmei.getQingmeiProgress(), null);
  for (const [i, action] of ['claimSeed', 'start', 'continue', 'continue', 'settle'].entries()) {
    const result = await step();
    const counters = [f.reads.length, f.bagReads, f.writes.length, f.reports];
    const view = qingmei.getQingmeiProgress();
    assert.ok(view);
    assert.deepEqual(view, result.snapshot);
    assert.equal(view.receipts.length, i + 1);
    assert.equal(view.receipts.at(-1).action, action);
    assert.equal(view.receipts.at(-1).auto, true);
    assert.deepEqual(qingmei.getQingmeiProgress(), view);
    assert.deepEqual(counters, [f.reads.length, f.bagReads, f.writes.length, f.reports]);
  }
  const view = qingmei.getQingmeiProgress();
  assert.deepEqual(view.receipts.map(x => x.amount), ['24', '100', '980', '980', '1470']);
  assert.deepEqual(view.receipts.map(x => x.round ?? null), [null, null, 1, 2, null]);
  assert.equal(view.receipts[1].base, '300');
  assert.equal(view.fruitUsage.used, 100);
  assert.deepEqual(f.readJournal().receipts, view.receipts);
  const socket = f.socket;
  f.socket = { readyState: 1 };
  assert.equal(qingmei.getQingmeiProgress(), null);
  f.socket = socket;
  f.now += 86400;
  assert.equal(qingmei.getQingmeiProgress(), null);
  f.now -= 86400;
  f.gid = '500';
  assert.equal(qingmei.getQingmeiProgress(), null);
  f.gid = '42';
  qingmei.onBagDelta([{ item: { id: 40017 }, delta: 1 }]);
  assert.equal(qingmei.getQingmeiProgress(), null);
  assert.deepEqual((await panel()).receipts, view.receipts);
});

test('无回执不记成功，历史损坏或额外字段不影响实际操作和预算', async t => {
  const f = await fixture(t);
  const good = { at: 12345, action: 'start', amount: '4', base: '12', auto: false };
  f.writeJournal({ receipts: [{ ...good, amount: '-7' }, { ...good, uid: 'hidden' }, { action: 'settle' }], autoFruitUsed: 4 });
  const start = await panel();
  assert.deepEqual(start.receipts, [good]);
  assert.equal(start.fruitUsage.used, 4);
  f.empty = true;
  await assert.rejects(qingmei.claimQingmeiDailySeed({ stamp: start.stamp, confirm: true }), /缺少匹配/);
  assert.equal(qingmei.getQingmeiProgress(), null);
  assert.deepEqual((await panel()).receipts, [good]);
  const { recent } = require('../src/services/black-plum-receipts');
  assert.deepEqual(recent({}), []);
  assert.equal(recent(Array.from({ length: 14 }, (_, i) => ({ ...good, at: i + 1 })))[0].at, 3);
});

test('当天到账晚于领奖操作，第二次巡查只核账，库存从 22 变成 46 后通知页面一次', async t => {
  const f = await fixture(t);
  f.items = [{ uid: '7', id: 20017, count: '22' }];
  const warehouse = require('../src/services/warehouse');
  const invalidated = t.mock.method(warehouse, 'invalidatePanelBagCache', () => {});
  await save(f, { claim: true });
  const step = steps(t);
  f.empty = true;
  await step();
  assert.deepEqual(f.writes, [4]);
  assert.equal(f.readJournal().claimedDay, undefined);
  assert.equal(qingmei.getQingmeiProgress(), null);
  assert.ok(qingmei.nextAt() - Date.now() <= 8000);
  f.claimed = true;
  f.items[0].count = '46';
  const { snapshot } = await step();
  assert.equal(snapshot.lastResult.action, 'claimSeed');
  assert.equal(snapshot.dailySeed.claimed, true);
  assert.equal(snapshot.actions.claimSeed.enabled, false);
  assert.equal(snapshot.seedBalance, '46');
  assert.equal(snapshot.pending, false);
  assert.deepEqual(snapshot.receipts.map(x => [x.action, x.auto, x.amount, x.recovered]), [['claimSeed', true, '24', true]]);
  const journal = f.readJournal();
  assert.equal(journal.claimDay, journal.claimedDay);
  assert.equal(journal.claimAttempt, undefined);
  assert.equal(invalidated.mock.callCount(), 1);
  const reads = f.reads.length;
  assert.deepEqual(qingmei.getQingmeiProgress(), snapshot);
  assert.equal(f.reads.length, reads);
  await step();
  assert.equal(f.readJournal().receipts.length, 1);
  assert.deepEqual(f.writes, [4]);
});

test('领奖同时返回其他物品时核对本期子活动，不能仅凭无关奖励宣布到账', async t => {
  const f = await fixture(t);
  f.otherReward = true;
  f.childOnly = true;
  const { snapshot } = await qingmei.claimQingmeiDailySeed(await f.input());
  assert.equal(snapshot.dailySeed.claimed, true);
  assert.equal(snapshot.receipts.length, 1);
  assert.equal(snapshot.receipts[0].auto, false);
  f.now += 86400;
  f.claimed = false;
  f.childOnly = false;
  await assert.rejects(qingmei.claimQingmeiDailySeed(await f.input()), /回执/);
  assert.equal(f.readJournal().receipts.length, 1);
  assert.equal((await panel()).pending, true);
  assert.deepEqual(f.writes, [4, 4]);
});

test('重启时旧记录只剩发送日，凭当日精确领取状态补齐一次，来源不臆断', async t => {
  const f = await fixture(t);
  const day = Math.floor((f.now + 28800) / 86400);
  const saved = { revision: 3, claim: true, plant: false, brew: false, share: false, rounds: 3 };
  f.writeJournal({ claimDay: day, policy: saved });
  f.claimed = true;
  f.items = [{ uid: '7', id: 20017, count: '46' }];
  for (const bad of ['dailyError', 'wrongGrant', 'wrongCount', 'duplicate', 'wrongParent', 'notClaimed']) {
    f.dailyError = bad === 'dailyError';
    f.grant.grant_id = bad === 'wrongGrant' ? 7 : 5;
    f.grant.item.count = bad === 'wrongCount' ? 12 : 24;
    f.duplicate = bad === 'duplicate';
    f.parent = bad === 'wrongParent' ? 99 : 0;
    f.claimed = bad !== 'notClaimed';
    const s = await qingmei.getQingmeiActivity();
    assert.equal(s.pending, true, bad);
    assert.equal(s.actions.claimSeed.enabled, false, bad);
    assert.deepEqual(s.receipts, [], bad);
    assert.equal(f.readJournal().claimedDay, undefined, bad);
  }
  f.claimed = true;
  const state = await panel();
  assert.equal(state.pending, false);
  assert.deepEqual(state.receipts.map(x => [x.auto, x.recovered, x.amount]), [[null, true, '24']]);
  const j = f.readJournal();
  assert.deepEqual(j.policy, saved);
  assert.equal(j.claimedDay, day);
  assert.equal(j.lastResult.action, 'claimSeed');
  await qingmei.getQingmeiActivity();
  assert.deepEqual(f.readJournal(), j);
  f.now += 86400;
  f.writeJournal({ claimDay: day });
  assert.equal((await panel()).dailySeed.claimed, true);
  assert.equal(f.readJournal().claimedDay, undefined);
  assert.deepEqual(f.writes, []);
});

test('中断后的重启只读核对领取状态，背包变多本身不能解除暂停或给托管记功', async t => {
  const f = await fixture(t);
  const key = require.resolve('../src/services/qingmei-activity');
  f.items = [{ uid: '7', id: 20017, count: '22' }];
  f.fail = new Error('connection closed');
  await assert.rejects(qingmei.claimQingmeiDailySeed(await f.input()), /connection closed/);
  delete require.cache[key];
  const other = require(key);
  f.fail = null;
  f.items[0].count = '46';
  assert.equal((await other.getQingmeiActivity()).pending, true);
  assert.equal(f.readJournal().claimedDay, undefined);
  f.items[0].count = '58';
  f.claimed = true;
  const state = await other.getQingmeiActivity();
  assert.equal(state.pending, false);
  assert.equal(state.receipts[0].recovered, true);
  assert.equal(state.receipts[0].auto, null);
  assert.deepEqual(f.writes, [4]);
});

test('手动领种即使未开托管也能在五秒后自动只读核对一次，完成后不再巡查', async t => {
  const f = await fixture(t);
  await save(f, { claim: false, plant: false, brew: false, share: false });
  const step = steps(t);
  await step();
  assert.equal(qingmei.nextAt(), Infinity);
  f.empty = true;
  f.items = [{ uid: '9', id: 20017, count: '22' }];
  await assert.rejects(qingmei.claimQingmeiDailySeed(await f.input()), /回执/);
  assert.equal(qingmei.nextAt() - Date.now(), 5000);
  assert.equal((await panel()).dailySeed.verifying, true);
  f.claimed = true;
  f.items[0].count = '46';
  const { snapshot } = await step();
  assert.equal(snapshot.dailySeed.claimed, true);
  assert.equal(snapshot.dailySeed.verifying, false);
  assert.deepEqual(snapshot.receipts.map(r => [r.auto, r.recovered]), [[false, true]]);
  assert.deepEqual(f.writes, [4]);
  assert.equal(qingmei.nextAt(), Infinity);
  assert.equal(qingmei.getQingmeiProgress().lastResult.at, snapshot.lastResult.at);
});

test('提前收获的确认事件和背包推送合并唤醒，不凭事件虚构库存或越权扣果', async t => {
  const f = await fixture(t);
  f.items = [];
  const step = steps(t);
  const field = { count: 2, nextAt: f.now + 299 };
  t.mock.method(require('../src/services/farming-orchestrator'), 'getCropProgress', () => field);
  t.mock.method(require('../src/models/store'), 'isAutomationOn', () => true);
  await save(f, { claim: false, plant: false, brew: true, share: false, rounds: 3, fruitLimit: 20, fruitReserve: 9 });
  await step();
  const deadline = qingmei.nextAt(), reads = f.bagReads;
  assert.equal(deadline - Date.now(), 300000);
  const harvest = event => qingmei.onHarvested(event);
  for (const event of [{}, { cropIds: [40017], fruitIds: [1020017] }, { cropIds: [1020016] }, { fruitIds: ['40017'] }]) {
    assert.equal(harvest(event), false);
    assert.equal(qingmei.getHarvestAt(), 0);
    assert.equal(qingmei.nextAt(), deadline);
  }
  assert.equal(harvest({ cropIds: [1020017] }), true);
  assert.equal(qingmei.getHarvestAt(), Date.now());
  assert.equal(qingmei.nextAt() - Date.now(), 3000);
  assert.notEqual(qingmei.onBagDelta([{ item: { id: 40017 }, delta: 20 }]), true);
  assert.equal(f.bagReads, reads);
  assert.deepEqual(f.writes, []);
  await step(() => false);
  assert.equal(f.bagReads, reads);
  await step();
  assert.deepEqual(f.writes, []);
  assert.equal((await panel()).guide.harvestAt, qingmei.getHarvestAt());
  assert.equal(qingmei.onBagDelta([{ item: { id: 40017 }, delta: '20' }]), true);
  assert.equal(harvest({ fruitIds: [40017] }), false);
  assert.equal(qingmei.nextAt() - Date.now(), 3000);
  f.items = [{ uid: '17', id: 40017, count: '19' }];
  await step();
  assert.deepEqual(f.writes, [14]);
  assert.equal(f.readJournal().autoFruitUsed, 10);
  f.gid = '77';
  assert.equal(qingmei.getHarvestAt(), 0);
  f.gid = '42';
  f.now += 86400;
  assert.equal(qingmei.getHarvestAt(), 0);
});

test('未开酿造时提前收获只提示页面，次日和活动结束不展示过期通知', async t => {
  const f = await fixture(t);
  await save(f, { brew: false, claim: false, share: false });
  await steps(t)();
  assert.equal(qingmei.nextAt(), Infinity);
  await panel();
  const seen = f.bagReads;
  assert.equal(qingmei.onHarvested({ fruitIds: [40017] }), false);
  assert.equal(f.bagReads, seen);
  assert.equal(qingmei.nextAt(), Infinity);
  assert(qingmei.getHarvestAt() > 0);
  await panel();
  assert.equal(f.bagReads, seen + 1);
  f.now = qingmei.QINGMEI_ACTIVITY_END_SEC + 1;
  assert.equal(qingmei.onHarvested({ fruitIds: [40017] }), false);
  assert.equal(qingmei.getHarvestAt(), 0);
  assert.deepEqual(f.writes, []);
});
