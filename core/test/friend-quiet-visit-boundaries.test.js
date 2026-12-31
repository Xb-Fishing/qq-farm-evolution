'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const dgram = require('node:dgram');
const { createHash } = require('node:crypto');

const tempRoot = fs.realpathSync(os.tmpdir());
const repoRoot = fs.realpathSync(path.join(__dirname, '../..'));
assert.ok(tempRoot !== repoRoot && !tempRoot.startsWith(repoRoot + path.sep));
const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'farm-friend-quiet-')));
assert.equal(path.dirname(dataDir), tempRoot);
process.once('exit', () => fs.rmSync(dataDir, { recursive: true, force: true }));
const protectedFiles = [
  __filename,
  ...['friend-orchestrator.js', 'friend-visit.js'].map(file => path.join(repoRoot, 'core/src/services', file)),
];
const sourceFingerprint = () => protectedFiles.map(file => ({
  digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  mode: fs.statSync(file).mode,
}));
const originalSources = sourceFingerprint();
process.env.FARM_DATA_DIR = dataDir;
const accountId = 'synthetic-friend-quiet-account';
process.env.FARM_ACCOUNT_ID = accountId;

const quietStart = Date.parse('2026-10-22T02:04:00+08:00');
const quietEnd = Date.parse('2026-10-22T02:05:00+08:00');
const first = 91001;
const second = 91002;
const myGid = 91000;
const friends = (plant) => [first, second].map((gid, index) => ({
  gid, name: `synthetic-${gid}`, level: 20 - index, plant,
}));

let state;
const tasks = new Map();
const realNetworkAttempts = [];
function rejectNetwork() {
  realNetworkAttempts.push(new Error('unexpected real network').stack);
  throw new Error('unexpected real network');
}
test.mock.method(net.Socket.prototype, 'connect', rejectNetwork);
test.mock.method(dgram, 'createSocket', rejectNetwork);
test.mock.method(globalThis, 'fetch', rejectNetwork);

const scheduler = require('../src/services/scheduler');
test.mock.method(scheduler, 'createScheduler', scope => ({
  setTimeoutTask: (name, delay, run) => tasks.set(name, { scope, due: Date.now() + delay, run }),
  clear: name => tasks.delete(name),
  clearAll: () => {
    for (const [name, task] of tasks) {
      if (task.scope === scope) tasks.delete(name);
    }
  },
}));

const utils = require('../src/utils/utils');
test.mock.method(utils, 'randomDelay', async (...args) => state.delays.push(args));
test.mock.method(utils, 'log', (_tag, message, meta) => state?.logs.push({ ...meta, message }));
test.mock.method(utils, 'logWarn', (_tag, _message, meta) => state?.logs.push(meta));

const network = require('../src/utils/network');
test.mock.method(network, 'isConnected', () => true);
test.mock.method(network, 'getUserState', () => ({ gid: myGid, accountId }));
const { loadProto, types } = require('../src/utils/proto');
const { PlantPhase } = require('../src/config/config');
const requests = {
  Enter: 'VisitEnterRequest',
  Leave: 'VisitLeaveRequest',
  CheckCanOperate: 'CheckCanOperateRequest',
  Harvest: 'HarvestRequest',
  WaterLand: 'WaterLandRequest',
  PutInsects: 'PutInsectsRequest',
  PutWeeds: 'PutWeedsRequest',
};

function response(type, data) {
  return { body: types[type].encode(types[type].fromObject(data)).finish() };
}

test.mock.method(network, 'sendMsgAsync', async (_service, method, payload) => {
  const requestType = requests[method];
  if (!requestType) {
    state.unexpected.push(method);
    throw new Error(`unexpected synthetic RPC ${method}`);
  }
  const request = types[requestType].decode(payload);
  const gid = Number(request.host_gid);
  if (gid !== first && gid !== second) state.unexpected.push({ method, gid });
  state.rpc.push({ method, gid, at: Date.now(), landIds: request.land_ids?.map(Number) });
  state.onRequest?.(method, gid);
  if (gid === first && state.crossAt === method) {
    state.crossAt = null;
    await Promise.resolve();
    state.now = quietStart;
  }
  if (gid === first && method === 'Enter' && state.stopOnFirstEnter) {
    await Promise.resolve();
    orchestrator.stopFriendCheckLoop();
    throw new Error('synthetic visit stopped');
  }
  if (method === 'Enter') {
    if (state.enterError) throw state.enterError;
    const mature = state.land === 'mature';
    const lands = state.harvested.has(gid) ? [] : [{
      id: 1,
      unlocked: true,
      plant: {
        id: 1, stealable: mature, dry_num: state.land === 'dry' ? 1 : 0,
        phases: [{ phase: mature ? PlantPhase.MATURE : PlantPhase.SEED,
          begin_time: Math.floor(quietStart / 1000) - 30 }],
      },
    }];
    if (lands.length && state.extraLand) lands.push({ ...lands[0], id: 2 });
    const dog = state.enterDogs?.[gid];
    const info = dog && require('protobufjs/minimal').Writer.create().uint32(8).uint32(dog).finish();
    return response('VisitEnterReply', { lands, ...(info && { brief_dog_info: info }) });
  }
  if (method === 'CheckCanOperate') {
    return response('CheckCanOperateReply', { can_operate: true, can_steal_num: 1 });
  }
  if (method === 'PutInsects' && state.returnLimit)
    return response('PutInsectsReply', { operation_limits: [state.returnLimit] });
  if (method === 'Harvest') {
    state.harvested.add(gid);
    return response('HarvestReply', { land: request.land_ids.map(id => ({ id, plant: { id: 1, stealable: false } })) });
  }
  if (method === 'WaterLand')
    return response('WaterLandReply', { land: request.land_ids.map(id => ({ id, plant: { id: 1, dry_num: 0 } })) });
  return method === 'Leave' ? {} : response(`${method}Reply`, {});
});

const friendApi = require('../src/services/friend-api');
test.mock.method(friendApi, 'getAllFriends', async (_force, observe) => {
  state.summaries++;
  state.onSummary?.();
  if (state.publishRoster) friendApi.recordRosterReply(state.summary);
  if (state.summaryPending) await state.summaryPending;
  observe?.({ ok: true });
  return { game_friends: state.summary };
});
const stats = require('../src/services/stats');
test.mock.method(stats, 'recordOperation', (...args) => state.stats.push(args));
const warehouse = require('../src/services/warehouse');
test.mock.method(warehouse, 'sellAllFruits', async () => {
  state.sales++;
  if (state.crossAt === 'Sell') {
    await Promise.resolve();
    state.now = quietStart;
  }
});

const store = require('../src/models/store');
const limits = require('../src/services/friend-operation-limits');
const watch = require('../src/services/fertilizer-watch');
const behavior = require('../src/utils/behavior');
const orchestrator = require('../src/services/friend-orchestrator');

test.before(async () => {
  await loadProto();
  store.writeFriendDogInfoCache(accountId, { [first]: { dogId: 1 } });
});
test.beforeEach(t => {
  require('../src/services/friend-harvest-evidence').plots.clear();
  state = {
    now: quietStart - 1, land: 'mature', harvested: new Set(), rpc: [], logs: [],
    stats: [], sales: 0, summaries: 0, summary: [], unexpected: [], delays: [],
  };
  t.mock.method(Date, 'now', () => state.now);
  configure();
  patchBad({ friendBadTarget: '', friendBlacklist: [], autoBadFriendGids: [] });
  limits.checkDailyReset();
});
test.afterEach(() => {
  orchestrator.stopFriendCheckLoop();
  orchestrator.resetWatchlistPauseStateForTests();
  watch.resetFertilizerWatchForTests();
  behavior.markStealDueAt(0);
  behavior.markOwnHarvestDueAt(0);
  assert.deepEqual(state.unexpected, []);
  assert.deepEqual(realNetworkAttempts, []);
  assert.equal(orchestrator.isFriendVisitBusy(), false);
  assert.equal(tasks.size, 0);
});
test.after(() => {
  assert.deepEqual(sourceFingerprint(), originalSources);
});

function configure(quiet = {}, automation = {}, watchlistFriendGids = []) {
  store.applyConfigSnapshot({
    friendQuietHours: { enabled: true, start: '02:04', end: '02:05', pauseUntil: '',
      idleProtectionEnabled: false, ...quiet },
    watchlistFriendGids,
    automation: { friend: true, friend_steal: true, friend_help: false, friend_bad: false,
      friend_help_exp_limit: false, ...automation },
  }, { accountId, persist: false });
}

function seedSummary(rows) {
  orchestrator.applyStealScheduleFromFriends(rows, { myGid, blacklist: new Set() });
}

function armWatchlist() {
  configure({}, {}, [first, second]);
  seedSummary(friends({ ripe_time_sec: 6 * 3600 }));
  for (const gid of [first, second]) orchestrator.pullWatchlistPollToNow(gid, 0);
}

async function pumpWatchlist() {
  const task = tasks.get('watchlist_poll');
  assert.ok(task, 'production watchlist_poll must be scheduled');
  state.now = Math.max(state.now, task.due);
  tasks.delete('watchlist_poll');
  await task.run();
}

function enterGids() {
  return state.rpc.filter(({ method }) => method === 'Enter').map(({ gid }) => gid);
}

function assertConfirmedSteal({ resident = false } = {}) {
  const calls = state.rpc.filter(({ gid }) => gid === first);
  assert.deepEqual(calls.map(({ method }) => method),
    resident ? ['Enter', 'CheckCanOperate', 'Harvest'] : ['Enter', 'CheckCanOperate', 'Harvest', 'Leave']);
  assert.ok(calls[0].at < quietStart);
  assert.equal(calls[2].at, quietStart);
  assert.deepEqual(calls[2].landIds, [1]);
  assert.ok(state.logs.some(row => row?.event === '偷好友菜' && row.result === 'ok' && row.friendGid === first));
}

for (const crossAt of ['Enter', 'CheckCanOperate']) {
  test(`重点巡田 ${crossAt} 回包跨入静默，原调度到静默结束后派发第二位`, async () => {
    state.now = quietStart - 5000;
    state.crossAt = crossAt;
    armWatchlist();
    await pumpWatchlist();
    assertConfirmedSteal({ resident: true });
    assert.deepEqual(enterGids(), [first], '第二位 Enter 必须为零');
    assert.deepEqual(state.stats, [['steal', 1]]);
    assert.equal(state.sales, 1);
    const health = () => state.logs.filter(row => row?.event === 'priority_poll_health').map(row => row.result);
    assert.deepEqual(health(), ['ok']);
    assert.equal(orchestrator.isFriendVisitBusy(), false);
    assert.equal(store.getPauseRemainMs(accountId), quietEnd - quietStart);
    while (tasks.get('watchlist_poll').due < quietEnd) await pumpWatchlist();
    assert.deepEqual(enterGids(), [first], '已在静默期间的命名任务也不能进门');
    assert.deepEqual(health(), ['ok']);
    state.now = quietEnd;
    assert.equal(store.getPauseRemainMs(accountId), 0);
    await pumpWatchlist();
    assert.deepEqual(enterGids(), [first, second]);
    assert.ok(state.rpc.find(row => row.method === 'Enter' && row.gid === second).at >= quietEnd);
    assert.deepEqual(health(), ['ok', 'ok']);
    assert.deepEqual(state.stats, [['steal', 1], ['steal', 1]]);
    assert.equal(state.sales, 2);
    assert.equal(state.summaries, 0);
  });
}

for (const route of ['summary', 'cache']) {
  test(`${route} 成熟访问跨入静默，只完成首位偷取、离场和售卖`, async () => {
    state.crossAt = 'CheckCanOperate';
    if (route === 'summary') state.summary = friends({ steal_plant_num: 1 });
    else seedSummary(friends({ steal_plant_num: 1 }));
    await orchestrator.checkFriends({ onlySteal: true });
    assertConfirmedSteal();
    assert.deepEqual(enterGids(), [first], '第二位 Enter 必须为零');
    assert.deepEqual(state.stats, [['steal', 1]]);
    assert.equal(state.sales, 1);
    assert.equal(state.summaries, route === 'summary' ? 1 : 0, '缓存跨线后不得新开摘要');
    assert.deepEqual(state.logs.filter(row => row?.event === '好友巡查循环').map(row => row.visited), [1]);
    assert.equal(orchestrator.isFriendVisitBusy(), false);
  });
}

test('摘要在途跨入静默后保留被动结算，静默结束后由到点缓存正常访问', async () => {
  let release;
  state.summaryPending = new Promise(resolve => { release = resolve; });
  state.summary = friends({ steal_plant_num: 1 });
  const round = orchestrator.checkFriends({ onlySteal: true });
  await Promise.resolve();
  assert.equal(state.summaries, 1);
  state.now = quietStart;
  release();
  await round;
  assert.deepEqual(enterGids(), []);
  assert.deepEqual(orchestrator.getFriendReadStateForTests().actionCache.map(row => row.gid), [first, second]);
  assert.equal(orchestrator.isFriendVisitBusy(), false);
  state.now = quietEnd;
  state.summary = [];
  await orchestrator.checkFriends({ onlySteal: true });
  assert.deepEqual(enterGids(), [first, second]);
  assert.deepEqual(state.stats, [['steal', 1], ['steal', 1]]);
});

test('PREARM 到点访问跨线完成，在静默内不派发下一到点目标', async () => {
  for (const [index, gid] of [first, second].entries()) {
    watch.watchFriend(gid, `synthetic-${gid}`, {
      now: quietStart - 1500, ripeAt: quietStart - 1 + index, mode: 'prearm',
    });
  }
  assert.equal(watch.getNextWatchDueAt(), quietStart - 1);
  state.crossAt = 'Enter';
  await orchestrator.checkFriends({ onlySteal: true });
  assertConfirmedSteal();
  assert.equal(watch.getNextWatchDueAt(), quietStart);
  assert.equal(await orchestrator.checkFriends({ onlySteal: true }), false);
  assert.deepEqual(enterGids(), [first]);
  assert.equal(state.sales, 1);
  assert.equal(state.summaries, 0);
  assert.deepEqual(state.logs.filter(row => row?.event === '好友巡查循环').map(row => row.visited), [1]);
});

test('缓存目标完成后售卖回包跨线，零新摘要', async () => {
  seedSummary(friends({ steal_plant_num: 1 }).slice(0, 1));
  state.crossAt = 'Sell';
  await orchestrator.checkFriends({ onlySteal: true });
  assert.deepEqual(enterGids(), [first]);
  assert.deepEqual(state.stats, [['steal', 1]]);
  assert.equal(state.sales, 1);
  assert.equal(state.summaries, 0, '在途售卖结算后不得开始摘要');
});

function cappedHelp(t) {
  configure({}, { friend_steal: false, friend_help: true, friend_help_exp_limit: true });
  state.land = 'dry';
  state.summary = friends({ dry_num: 1 });
  store.writeFriendDogInfoCache(accountId, { [first]: { dogId: 1 }, [second]: { dogId: 90021 } });
  state.enterDogs = { [first]: 90021, [second]: 90021 };
  limits.autoDisableHelpByExpLimit();
  t.after(() => {
    limits.setCanGetHelpExp(true);
    store.writeFriendDogInfoCache(accountId, { [first]: { dogId: 1 } });
  });
}

test('经验满只帮护主犬，缓存中的其他狗不进门，浇水后仍保持经验限制', async t => {
  cappedHelp(t);
  await orchestrator.checkFriends({ onlyHelp: true });
  assert.deepEqual(enterGids(), [second]);
  assert.deepEqual(state.rpc.map(row => row.method), ['Enter', 'CheckCanOperate', 'WaterLand', 'Leave']);
  assert.deepEqual(state.stats, [['helpWater', 1]]);
  assert.equal(limits.getCanGetHelpExp(), false);
  assert.ok(state.logs.some(row => /经验已达上限.*只帮.*护主犬/.test(row.message)));
  assert.ok(state.logs.some(row => row.event === '护主犬好友帮助成功'));
});

test('满经验时，进场发现护主犬已换掉或没有狗，只退出不帮忙', async t => {
  cappedHelp(t);
  for (const dog of [90001, null]) {
    state.enterDogs[second] = dog;
    state.rpc = [];
    await orchestrator.checkFriends({ onlyHelp: true });
    assert.deepEqual(state.rpc.map(row => row.method), ['Enter', 'Leave']);
  }
  assert.deepEqual(state.stats, []);
});

test('满经验按最新摘要识别护主犬，黑名单、静默、无需帮忙和已换狗都不进入', async t => {
  cappedHelp(t);
  state.summary[0].dogId = 90021;
  state.summary[1].dogId = 90001;
  patchBad({ friendBlacklist: [first] });
  await orchestrator.checkFriends({ onlyHelp: true });
  assert.deepEqual(enterGids(), []);
  patchBad({ friendBlacklist: [] });
  state.summary[0].plant = {};
  await orchestrator.checkFriends({ onlyHelp: true });
  assert.deepEqual(enterGids(), []);
  state.summary[0].plant = { dry_num: 1 };
  state.now = quietStart;
  await orchestrator.checkFriends({ onlyHelp: true });
  assert.deepEqual(enterGids(), []);
  state.now = quietEnd;
  await orchestrator.checkFriends({ onlyHelp: true });
  assert.deepEqual(enterGids(), [first]);
  assert.deepEqual(state.stats, [['helpWater', 1]]);
});

test('普通好友帮忙时达到上限，本轮不再进入后续普通好友，跨日恢复', async t => {
  cappedHelp(t);
  limits.setCanGetHelpExp(true);
  store.writeFriendDogInfoCache(accountId, { [first]: { dogId: 1 } });
  state.enterDogs = {};
  state.onRequest = method => {
    if (method === 'WaterLand') limits.autoDisableHelpByExpLimit();
  };
  await orchestrator.checkFriends({ onlyHelp: true });
  assert.deepEqual(enterGids(), [first]);
  assert.equal(limits.getCanGetHelpExp(), false);
  state.now += 86400000;
  limits.checkDailyReset();
  assert.equal(limits.getCanGetHelpExp(), true);
  assert.equal(limits.getHelpAutoDisabledByLimit(), false);
});

for (const route of ['help', 'bad']) {
  test(`${route} 首位访问跨线仍完成自身操作和离场，第二位 Enter 为零`, async () => {
    configure({}, { friend_steal: false, friend_help: route === 'help', friend_bad: route === 'bad' });
    state.land = 'dry';
    state.summary = friends(route === 'help' ? { dry_num: 1 } : {});
    state.crossAt = 'CheckCanOperate';
    await orchestrator.checkFriends(route === 'help' ? { onlyHelp: true } : { onlyBad: true });
    assert.deepEqual(enterGids(), [first]);
    const writes = route === 'help' ? ['WaterLand'] : ['PutInsects', 'PutWeeds'];
    assert.deepEqual(state.rpc.filter(row => writes.includes(row.method)).map(row => row.method), writes);
    assert.equal(state.rpc.at(-1).method, 'Leave');
    assert.equal(state.rpc.at(-1).at, quietStart);
  });
}

test('已在静默时入口与手动暂停均为零请求，关闭静默后两位按原顺序访问', async () => {
  state.now = quietStart - 5000;
  armWatchlist();
  state.now = quietStart;
  await pumpWatchlist();
  assert.equal(await orchestrator.checkFriends({ onlySteal: true }), false);
  configure({ enabled: false, pauseUntil: new Date(quietEnd).toISOString() }, {}, [first, second]);
  assert.ok(store.getPauseRemainMs(accountId) > 0);
  await pumpWatchlist();
  assert.equal(await orchestrator.checkFriends({ onlySteal: true }), false);
  assert.deepEqual(state.rpc, []);
  assert.equal(state.summaries, 0);
  configure({ enabled: false }, {}, [first, second]);
  await pumpWatchlist();
  assert.deepEqual(enterGids(), [first, second]);
  assert.deepEqual(state.stats, [['steal', 1], ['steal', 1]]);
  assert.equal(state.sales, 2);
});

test('首位跨线异常后释放在飞状态，停止清除命名任务', async () => {
  state.now = quietStart - 5000;
  state.crossAt = 'Enter';
  state.enterError = new Error('synthetic enter failure');
  armWatchlist();
  await pumpWatchlist();
  assert.equal(orchestrator.isFriendVisitBusy(), false);
  assert.deepEqual(enterGids(), [first]);
  assert.deepEqual(state.stats, []);
  assert.equal(state.sales, 0);
  assert.deepEqual(state.logs.filter(row => row?.event === 'priority_poll_health').map(row => row.result), ['failed']);
  assert.ok(tasks.has('watchlist_poll'));
  orchestrator.stopFriendCheckLoop();
  assert.equal(tasks.size, 0);
});

test('重点访问在途停止时释放占用和旧任务，重新进轮后正常访问', async () => {
  state.now = quietStart - 10000;
  state.stopOnFirstEnter = true;
  armWatchlist();
  await pumpWatchlist();
  assert.deepEqual(enterGids(), [first]);
  assert.equal(orchestrator.isFriendVisitBusy(), false);
  assert.equal(tasks.has('watchlist_poll'), false);

  state.stopOnFirstEnter = false;
  armWatchlist();
  await pumpWatchlist();
  assert.deepEqual(enterGids(), [first, first, second]);
  assert.deepEqual(state.stats, [['steal', 1], ['steal', 1]]);
});

function patchBad(patch) {
  store.applyConfigSnapshot(patch, { accountId, persist: false });
}

function selectBad(gid = second) {
  state.publishRoster = true;
  state.land = 'dry';
  state.summary = friends({});
  state.summary[1].plant = { dry_num: 1 };
  configure({}, { friend_help: true, friend_bad: true });
  patchBad({ friendBadTarget: String(gid) });
  limits.updateOperationLimits([{ id: 10003, day_times: 0, day_times_lt: 100 }]);
}

test('开启捣乱只进所选低等级好友，摘要有干旱也核对土地，不串入帮忙或偷菜', async () => {
  selectBad();
  state.summary.push(state.summary[1]);
  await orchestrator.runBadOnceOnStartup(true);
  assert.deepEqual(enterGids(), [second]);
  assert.deepEqual(state.rpc.map(x => x.method),
    ['Enter', 'CheckCanOperate', 'PutInsects', 'CheckCanOperate', 'PutWeeds', 'Leave']);
  assert.deepEqual(state.delays, [[500, 1500]], '仅虫和草之间保留动作间隔');
  assert.equal(state.sales, 0);
});

test('指定好友缺失、被拉黑、自己或异常编号都不会回退到等级最高的人', async () => {
  selectBad();
  patchBad({ friendBlacklist: [second] });
  await orchestrator.runBadOnceOnStartup(true);
  assert.equal(state.summaries, 0);
  patchBad({ friendBlacklist: [] });
  state.summary.pop();
  for (const target of [second, myGid, 'invalid', '01', false, [], -42, '9e3', null]) {
    patchBad({ friendBadTarget: target });
    await orchestrator.checkFriends({ onlyBad: true });
  }
  assert.equal(state.summaries, 1);
  assert.deepEqual(state.rpc, []);
});

test('普通和指定两种模式在好友列表返回前换人都停止本轮', async () => {
  for (const target of ['', second]) {
    selectBad(target);
    state.onSummary = () => patchBad({ friendBadTarget: String(first) });
    await orchestrator.runBadOnceOnStartup(true);
  }
  assert.deepEqual(state.rpc, []);
  assert.equal(state.summaries, 2);
});

for (const [method, action, reason = '改变范围'] of [
  ['Enter', () => patchBad({ friendBadTarget: '' })],
  ['PutInsects', () => friendApi.recordRosterReply([state.summary[0]]), '删除好友'],
  ['CheckCanOperate', () => patchBad({ friendBlacklist: [second] })],
  ['PutInsects', () => patchBad({ friendBadTarget: String(first) })],
]) {
  test(`指定捣乱在 ${method} 期间${reason}，剩余地块与下一种操作都停止，仍离场`, async () => {
    selectBad();
    state.extraLand = true;
    state.onRequest = name => { if (name === method) action(); };
    await orchestrator.checkFriends({ onlyBad: true });
    assert.deepEqual(enterGids(), [second]);
    assert.equal(state.rpc.at(-2).method, method);
    assert.equal(state.rpc.at(-1).method, 'Leave');
    assert.deepEqual(state.delays, []);
  });
}

test('在线自动名单同样受范围限制，清除指定不会增删已有名单', () => {
  const online = require('../src/services/friend-auto-bad').__depsForTests;
  selectBad();
  assert.deepEqual(online.gids(), []);
  patchBad({ autoBadFriendGids: [first, second] });
  friendApi.recordRosterReply([]);
  assert.deepEqual(online.gids(), []);
  friendApi.recordRosterReply(state.summary);
  assert.deepEqual(online.gids(), [second]);
  patchBad({ friendBadTarget: 'broken' });
  assert.deepEqual(online.gids(), []);
  patchBad({ friendBadTarget: '' });
  assert.deepEqual(online.gids(), [first, second]);
});

test('两块地的首笔回包已耗尽共享额度，立即离场，次轮不再读取好友', async () => {
  selectBad();
  state.extraLand = true;
  state.returnLimit = { id: 10003, day_times: 20, day_times_lt: 20 };
  await orchestrator.runBadOnceOnStartup(true);
  assert.deepEqual(state.rpc.map(x => x.method), ['Enter', 'CheckCanOperate', 'PutInsects', 'Leave']);
  assert.deepEqual(state.delays, []);
  assert.equal(limits.getBadRemainingTimes(), 0);
  await orchestrator.runBadOnceOnStartup(true);
  assert.equal(state.summaries, 1);
});

test('共享额度剩一且首次回包省略次数，只消耗一次，不重复计算或超发', async () => {
  selectBad();
  limits.updateOperationLimits([{ id: 10003, day_times: 49, day_times_lt: 50 }]);
  await orchestrator.runBadOnceOnStartup(true);
  assert.deepEqual(state.rpc.map(x => x.method), ['Enter', 'CheckCanOperate', 'PutInsects', 'Leave']);
  assert.equal(limits.getBadOperationUsedCount(), 50);
  assert.equal(limits.getBadRemainingTimes(), 0);
});

test('单项额度剩一且省略次数时只放一只虫，仍可用共享剩余放草', async () => {
  selectBad();
  state.extraLand = true;
  limits.updateOperationLimits([{ id: 10004, day_times: 6, day_times_lt: 7 }]);
  const before = limits.getBadRemainingTimes();
  await orchestrator.runBadOnceOnStartup(true);
  assert.deepEqual(state.rpc.filter(row => row.method.startsWith('Put')).map(row => row.method),
    ['PutInsects', 'PutWeeds', 'PutWeeds']);
  assert.equal(limits.getBadRemainingTimes(), before - 3);
  assert.equal(limits.getRemainingTimes(10004), 0);
  assert.deepEqual(state.delays, [[500, 1500], [500, 1000]]);
});

test('指定好友回包前进入静默或任务停止时，跳过后续操作且只离开一次', async () => {
  for (const stop of [false, true]) {
    state.now = quietStart - 1;
    selectBad();
    state.rpc = [];
    state.onRequest = method => {
      if (method !== 'CheckCanOperate') return;
      if (stop) orchestrator.stopFriendCheckLoop();
      else state.now = quietStart;
    };
    await orchestrator.runBadOnceOnStartup(true);
    assert.deepEqual(state.rpc.map(row => row.method), ['Enter', 'CheckCanOperate', 'Leave']);
  }
});

test('已发放虫未收到回包时不重放，也不继续下一种动作或下一位好友', async () => {
  selectBad('');
  state.summary = friends({});
  state.extraLand = true;
  limits.updateOperationLimits([{ id: 10004, day_times: 0, day_times_lt: 100 }]);
  state.onRequest = method => { if (method === 'PutInsects') throw new Error('synthetic interrupted reply'); };
  await orchestrator.checkFriends({ onlyBad: true });
  assert.deepEqual(state.rpc.map(row => row.method), ['Enter', 'CheckCanOperate', 'PutInsects', 'Leave']);
});

test('指定对象有多个地块时暂停开关立即生效，不再放草', async () => {
  selectBad();
  state.extraLand = true;
  limits.updateOperationLimits([{ id: 10004, day_times: 0, day_times_lt: 100 }]);
  state.onRequest = method => {
    if (method === 'PutInsects') patchBad({ automation: { friend_bad: false } });
  };
  await orchestrator.runBadOnceOnStartup(true);
  assert.deepEqual(state.rpc.map(row => row.method), ['Enter', 'CheckCanOperate', 'PutInsects', 'Leave']);
});
