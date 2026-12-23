const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

// 好友面板入口就绪与并发合并回归（2026-09-18 启动竞态修复）：
//
// 1) 真实执行生产入口逻辑：从 worker.js 提取真实的 handleApiCall 与
//    FRIEND_PANEL_ENTRY_METHODS，放进 vm 沙箱并注入依赖（isRunning/loginReady/
//    ws/sendToMaster + 真实 friend-land-analyzer / friend-orchestrator 链）。
//    「协议未加载 / 加载失败 / 已加载未登录 / ws 关闭 / 已停止」五种状态下，
//    普通与强制 getFriends、fetchFriendsDogInfo、syncFriendsFromGids 都及时
//    返回本地错误——零上游调用、不设置好友同步暂停（真实链路上游用永不
//    自动兑现的 deferred 模拟：删掉闸门 return 的变异会让链路打到上游并
//    设置暂停，被下面的断言直接抓住）。
//    状态与真实 worker 的对应：startBot 先置 isRunning 再 await loadProto，
//    协议未加载/加载失败时 loginReady 恒为 false；登录在途 ws OPEN 而
//    loginReady=false；断线窗口 ws CLOSED 而 loginReady 可能仍为 true。
// 2) friend-api 微信列表分支补请求/响应类型守卫：协议类型未加载时编码前
//    明确失败，零上游请求。
// 3) friend-land-analyzer getFriendsList 增加同代在途合并：并发读取共享一次
//    上游；失败释放在途引用、不缓存空数组；外部清缓存/替换缓存（代次变化）
//    隔离旧代在途结果，两种完成顺序都不污染新缓存；底层 getAllFriends
//    （核心巡查/到点偷菜路径）保持独立不进缓存。

const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'worker.js'), 'utf8');
const orchestratorSrc = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'services', 'friend-orchestrator.js'), 'utf8');

function mockModule(filename, exports) {
  return { id: filename, filename, loaded: true, exports, paths: [] };
}

function makeType() {
  return {
    create: value => value,
    encode: () => ({ finish: () => Buffer.alloc(0) }),
    decode: body => body,
  };
}

/** 等待一个宏任务节拍，让所有微任务（含面板链路进入上游）落地。 */
function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

// ==================== 1. 真实 handleApiCall 执行（vm 提取 + 依赖注入） ====================

/**
 * 加载真实的好友面板服务链：真实 friend-land-analyzer + 真实 friend-orchestrator，
 * 上游边界（getAllFriends）替换为手动控制的 deferred 记录器。
 */
function loadRealFriendPanelChain() {
  const analyzerPath = require.resolve('../src/services/friend-land-analyzer');
  const orchestratorPath = require.resolve('../src/services/friend-orchestrator');
  const friendApiPath = require.resolve('../src/services/friend-api');
  const networkPath = require.resolve('../src/utils/network');
  const storePath = require.resolve('../src/models/store');
  const fertilizerPath = require.resolve('../src/services/fertilizer-watch');
  const farmLandAnalyzerPath = require.resolve('../src/services/farm-land-analyzer');
  const farmPath = require.resolve('../src/services/farm');
  const governorPath = require.resolve('../src/services/request-governor');
  const friendOperationLimitsPath = require.resolve('../src/services/friend-operation-limits');
  const friendVisitPath = require.resolve('../src/services/friend-visit');
  const warehousePath = require.resolve('../src/services/warehouse');
  const paths = [analyzerPath, orchestratorPath, friendApiPath, networkPath, storePath,
    fertilizerPath, farmLandAnalyzerPath, farmPath, governorPath,
    friendOperationLimitsPath, friendVisitPath, warehousePath];
  const previous = new Map(paths.map(file => [file, require.cache[file]]));

  // 上游边界：真实链路最终调用的 getAllFriends，永不自动兑现
  const removals = new Set();
  const forgotten = [];
  const networkEvents = new EventEmitter();
  const connection = { user: { gid: 4321 }, socket: { readyState: 1 } };
  const knownGids = new Set();
  const synced = [];
  const upstream = { calls: 0, forces: [], pending: [] };
  const getAllFriends = (forceRefresh, observe) => {
    upstream.calls += 1;
    upstream.forces.push(forceRefresh === true);
    return new Promise((resolve, reject) => {
      upstream.pending.push({ resolve, reject, observe });
    });
  };

  require.cache[friendApiPath] = mockModule(friendApiPath, {
    getAllFriends,
    syncKnownFriendGidsFromFriends(friends) {
      const gids = friends.map(friend => Number(friend.gid));
      synced.push(gids);
      for (const gid of gids) knownGids.add(gid);
    },
    onFriendRemoved: listener => removals.add(listener),
    extractReplyFriends: reply => (Array.isArray(reply && reply.game_friends)
      ? reply.game_friends : []),
    inFriendQuietHours: () => false,
    postToMaster: () => true,
    normalizeFriendGids: rawGids => {
      const result = [];
      for (const raw of Array.isArray(rawGids) ? rawGids : []) {
        const num = Number(raw) || 0;
        if (num > 0 && !result.includes(num)) result.push(num);
      }
      return result;
    },
    acceptFriends: async () => ({}),
    getApplications: async () => ({}),
    clearAllInvalidKnownFriendGidCooldown: () => {},
    enterFriendFarm: async () => ({ lands: [] }),
    leaveFriendFarm: async () => {},
    getDogName: () => '',
    handleFriendEnterError: () => ({ handled: false }),
    delFriend: async () => ({ ok: true }),
  });
  require.cache[networkPath] = mockModule(networkPath, {
    getUserState: () => connection.user,
    getWs: () => connection.socket,
    isConnected: () => connection.socket.readyState === 1,
    networkEvents,
    sendMsgAsync: async () => { throw new Error('unexpected direct network call'); },
  });
  require.cache[storePath] = mockModule(storePath, {
    isAutomationOn: () => true,
    getFriendBlacklist: () => [9999],
    getWatchlistFriendGids: () => [],
    getAutoAcceptFriendMinLevel: () => 0,
    getKnownFriendGids: () => [...knownGids],
    applyConfigSnapshot: () => {},
    getFriendBadRetryDate: () => null,
    readFriendDogInfoCache: () => null,
    writeFriendDogInfoCache: () => {},
    getPauseRemainMs: () => 0,
    getFriendQuietHours: () => ({}),
    getPlantBlacklist: () => [],
    removeFriendFromCache: () => {},
  });
  require.cache[fertilizerPath] = mockModule(fertilizerPath, {
    noteFriendSummaries: () => {},
    getDueWatchFriends: () => [],
    getNextWatchDueAt: () => 0,
    unwatchFriend: () => {},
    forgetFriendMaturity: gid => forgotten.push(gid),
    watchFriend: () => {},
    setPriorityGids: () => {},
    isPriorityGid: () => false,
    isFertilizerHot: () => false,
    getNextKnownFriendRipeEntry: () => null,
    inspectFriendLands: () => {},
    getFriendRipeSnapshot: () => null,
  });
  require.cache[farmLandAnalyzerPath] = mockModule(farmLandAnalyzerPath, {
    getCurrentPhase: () => null,
    buildLandMap: () => new Map(),
    getDisplayLandContext: () => ({
      sourceLand: null, occupiedByMaster: false, masterLandId: 0, occupiedLandIds: [],
    }),
    isOccupiedSlaveLand: () => false,
    getQixiDewStatus: () => null,
  });
  require.cache[farmPath] = mockModule(farmPath, {
    setOperationLimitsCallback: () => {},
  });
  require.cache[governorPath] = mockModule(governorPath, {
    getBreakerState: () => ({ active: false }),
  });
  require.cache[friendOperationLimitsPath] = mockModule(friendOperationLimitsPath, {
    checkDailyReset: () => {},
    canOperate: () => true,
    canOperateBad: () => true,
    getCanGetHelpExp: () => true,
    getHelpAutoDisabledByLimit: () => false,
    updateOperationLimits: () => {},
  });
  require.cache[friendVisitPath] = mockModule(friendVisitPath, {
    visitFriend: async () => ({}),
    visitFriendForSteal: async () => ({}),
    visitFriendForHelp: async () => ({}),
  });
  require.cache[warehousePath] = mockModule(warehousePath, {
    sellAllFruits: async () => ({}),
  });

  const previousAccountId = process.env.FARM_ACCOUNT_ID;
  process.env.FARM_ACCOUNT_ID = 'friends-panel-readiness-test';
  delete require.cache[analyzerPath];
  delete require.cache[orchestratorPath];
  const analyzer = require(analyzerPath);
  const orchestrator = require(orchestratorPath);
  return {
    analyzer,
    orchestrator,
    upstream,
    forgotten,
    networkEvents, connection, knownGids, synced,
    remove: gid => removals.forEach(listener => listener(gid)),
    restore() {
      if (previousAccountId === undefined) delete process.env.FARM_ACCOUNT_ID;
      else process.env.FARM_ACCOUNT_ID = previousAccountId;
      delete require.cache[analyzerPath];
      delete require.cache[orchestratorPath];
      for (const file of paths) {
        if (previous.get(file)) require.cache[file] = previous.get(file);
        else delete require.cache[file];
      }
    },
  };
}

/** 从 worker.js 源码提取真实面板入口：入口集合 + 完整 handleApiCall。 */
function extractWorkerEntrySource() {
  const setStart = workerSrc.indexOf('const FRIEND_PANEL_ENTRY_METHODS = new Set([');
  assert.ok(setStart >= 0, 'FRIEND_PANEL_ENTRY_METHODS declaration exists in worker.js');
  const setEnd = workerSrc.indexOf(']);', setStart) + ']);'.length;
  const fnStart = workerSrc.indexOf('async function handleApiCall', setEnd);
  assert.ok(fnStart > setEnd, 'handleApiCall exists after the entry set');
  const fnEnd = workerSrc.indexOf('// ==================== 每日礼包总览', fnStart);
  assert.ok(fnEnd > fnStart, 'handleApiCall end marker exists');
  return `${workerSrc.slice(setStart, setEnd)}\n${workerSrc.slice(fnStart, fnEnd)}\n;({ handleApiCall })`;
}

/**
 * 把（可能被变异的）入口源码放进 vm 沙箱执行，注入依赖。
 * isRunning / loginReady / friendSyncPaused 是沙箱属性：函数每次调用都读
 * 当前值，测试与真实代码共享同一个暂停变量。
 */
function buildWorkerEntry({ chain, isRunning, loginReady, ws, source = extractWorkerEntrySource() }) {
  const responses = [];
  const logs = [];
  const sandbox = {
    isRunning,
    loginReady,
    getWs: () => ws,
    sendToMaster: message => responses.push(message),
    log: (scope, message, meta) => logs.push({ scope, message, meta }),
    friendSyncPaused: false, onRanchScheduleChanged() {},
    collectPetDiaryErrorMeta: () => null,
    getFriendsList: chain.analyzer.getFriendsList,
    fetchFriendsDogInfo: chain.analyzer.fetchFriendsDogInfo,
    syncFriendsFromGids: chain.orchestrator.syncFriendsFromGids,
    require: () => { throw new Error('unexpected require from handleApiCall in test'); },
  };
  const script = new vm.Script(source, { filename: 'worker.js#friends-panel-entry' });
  const { handleApiCall } = script.runInContext(vm.createContext(sandbox));
  return { handleApiCall, responses, logs, sandbox };
}

const NOT_READY_STATES = [
  // 协议未加载：startBot 已置 isRunning=true，loadProto 仍在途，未连接
  { name: '协议未加载（启动窗口）', isRunning: true, loginReady: false, ws: null },
  // 协议加载失败：loadProto 抛出后 loginReady 恒为 false，ws 未建立
  { name: '协议加载失败（启动中断）', isRunning: true, loginReady: false, ws: null },
  // 协议已就绪、WS 已打开，但 LoginReply 未回（登录在途）
  { name: '已加载未登录（登录在途）', isRunning: true, loginReady: false, ws: { readyState: 1 } },
  // 断线竞态窗口：登录态尚未被 disconnect 处理器清零而连接已关闭
  { name: 'ws 已关闭（断线窗口）', isRunning: true, loginReady: true, ws: { readyState: 3 } },
  // stopBot 之后：isRunning/loginReady 均为 false
  { name: '已停止', isRunning: false, loginReady: false, ws: { readyState: 3 } },
];

const PANEL_ENTRIES = [
  { method: 'getFriends', args: [false], label: 'getFriends 普通' },
  { method: 'getFriends', args: [true], label: 'getFriends 强制' },
  { method: 'fetchFriendsDogInfo', args: [], label: 'fetchFriendsDogInfo' },
  { method: 'syncFriendsFromGids', args: [[7001]], label: 'syncFriendsFromGids' },
];

test('未就绪状态矩阵：三个好友面板入口（普通/强制）及时本地错误、零上游、不设同步暂停', async () => {
  for (const state of NOT_READY_STATES) {
    // 每个状态一条全新真实链：analyzer 模块状态（缓存/在途/代次）互相隔离
    const chain = loadRealFriendPanelChain();
    try {
      for (const entry of PANEL_ENTRIES) {
        chain.upstream.calls = 0;
        const workerEntry = buildWorkerEntry({
          chain,
          isRunning: state.isRunning,
          loginReady: state.loginReady,
          ws: state.ws,
        });
        const requestId = `${state.name}/${entry.label}`;
        workerEntry.handleApiCall({ id: requestId, method: entry.method, args: entry.args });

        // 及时收口：两个宏任务节拍内必须收到本地响应（上游 deferred 永不自动兑现，
        // 删掉闸门 return 的变异不会在这里产生任何响应）
        await tick();
        await tick();
        const label = `${state.name} × ${entry.label}`;
        assert.equal(workerEntry.responses.length, 1, `${label}: 恰好一条本地响应`);
        const response = workerEntry.responses[0];
        assert.equal(response.type, 'api_response', `${label}: 按既有响应结构返回`);
        assert.equal(response.id, requestId, `${label}: 响应回带请求 id`);
        assert.match(response.error, /账号未就绪/, `${label}: 本地错误`);
        assert.strictEqual(response.result, null, `${label}: 不返回半成品结果`);
        assert.equal(chain.upstream.calls, 0, `${label}: 零上游调用`);
        assert.equal(workerEntry.sandbox.friendSyncPaused, false,
          `${label}: 未设置好友同步暂停`);
        assert.equal(chain.analyzer.getFriendsListCache(), null,
          `${label}: 面板缓存未被未就绪调用触碰`);
      }
    } finally {
      chain.restore();
    }
  }
});

test('就绪状态：闸门放行，真实链路执行且同步暂停按既有语义设置并释放', async () => {
  const chain = loadRealFriendPanelChain();
  try {
    const workerEntry = buildWorkerEntry({
      chain, isRunning: true, loginReady: true, ws: { readyState: 1 },
    });
    const call = workerEntry.handleApiCall({
      id: 'ready/forced-getFriends', method: 'getFriends', args: [true],
    });
    await tick();
    assert.equal(chain.upstream.calls, 1, '就绪的强制调用进入真实链路');
    assert.equal(workerEntry.sandbox.friendSyncPaused, true,
      '真实同步操作仍按既有语义暂停自动化');
    assert.equal(workerEntry.responses.length, 0, '响应等待真实上游完成');

    chain.upstream.pending[0].resolve({ game_friends: [{ gid: 888, name: 'Friend-888', level: 5 }] });
    await call;
    assert.equal(workerEntry.sandbox.friendSyncPaused, false, '同步完成后暂停释放');
    assert.equal(workerEntry.responses.length, 1);
    const response = workerEntry.responses[0];
    assert.strictEqual(response.error, null);
    assert.ok(Array.isArray(response.result), '面板拿到真实列表');
    assert.equal(response.result.length, 1);
    assert.equal(response.result[0].gid, 888);

    // 上游结果已入缓存：随后的普通读取命中缓存，零上游
    chain.upstream.calls = 0;
    await workerEntry.handleApiCall({ id: 'ready/normal-getFriends', method: 'getFriends', args: [false] });
    assert.equal(chain.upstream.calls, 0, '就绪的普通读取命中缓存零上游');
  } finally {
    chain.restore();
  }
});

test('变异杀灭：删掉就绪闸门的 return 后，上游调用与同步暂停立即暴露', async () => {
  // 证明上面的矩阵断言能杀死「删掉闸门 return 仍继续执行」的变异：
  // 在提取的真实源码上精确移除闸门 return，观察行为差异。
  const source = extractWorkerEntrySource();
  const anchor = source.indexOf('账号未就绪');
  const returnAt = source.indexOf('return;', anchor);
  assert.ok(anchor >= 0 && returnAt > anchor, 'gate return located in extracted source');
  const mutated = source.slice(0, returnAt) + source.slice(returnAt + 'return;'.length);
  assert.notEqual(mutated, source, 'mutation removes the gate return');

  const chain = loadRealFriendPanelChain();
  try {
    const workerEntry = buildWorkerEntry({
      chain,
      isRunning: true,
      loginReady: false,          // 已加载未登录（登录在途）
      ws: { readyState: 1 },
      source: mutated,
    });
    const call = workerEntry.handleApiCall({
      id: 'mutant/forced-getFriends', method: 'getFriends', args: [true],
    });
    await tick();
    await tick();
    // 变异行为：本地错误之外链路继续执行——打到上游并设置同步暂停，
    // 这两个可观测信号正是矩阵断言（零上游/不设暂停）会失败的点
    assert.equal(chain.upstream.calls, 1,
      'mutant reaches the upstream (matrix zero-upstream assertion fails)');
    assert.equal(workerEntry.sandbox.friendSyncPaused, true,
      'mutant sets the sync pause (matrix no-pause assertion fails)');

    // 收口变异调用，避免悬挂的测试 Promise
    chain.upstream.pending[0].resolve({ game_friends: [] });
    await call;
  } finally {
    chain.restore();
  }
});

test('就绪闸门只作用于面板 RPC，不进入任何收益链调度路径', () => {
  for (const [marker, endMarker] of [
    ['async function runOwnHarvestStrike', '// ==================== 好友成熟哨兵'],
    ['async function runStealTick', '// ==================== 统一调度器'],
    ['async function runUnifiedTick', 'function scheduleUnifiedNextTick'],
  ]) {
    const start = workerSrc.indexOf(marker);
    assert.ok(start >= 0, `${marker} exists`);
    const end = workerSrc.indexOf(endMarker, start);
    const body = workerSrc.slice(start, end);
    assert.doesNotMatch(body, /FRIEND_PANEL_ENTRY_METHODS/,
      `${marker} must not consult the panel readiness gate`);
    assert.doesNotMatch(body, /loginReady \|\| !ws/, `${marker} keeps its own pace`);
  }
});

test('核心巡查/成熟墙钟刷新仍直接调用 getAllFriends，不进入面板好友列表缓存', () => {
  const start = orchestratorSrc.indexOf('async function refreshFriendRipeSchedule');
  const end = orchestratorSrc.indexOf('function formatWatchlistRemain', start);
  const body = orchestratorSrc.slice(start, end);
  assert.match(body, /await getAllFriends\((?:force, \(observation\) => \{|\))/);
  assert.doesNotMatch(body, /getFriendsList/);
});

// ==================== 2. friend-api 微信分支类型守卫（行为） ====================

function loadFriendApi({ types, sendMsgAsync, removeFriendFromListCache, removeFriendFromCache = () => {}, known = [] }) {
  const servicePath = require.resolve('../src/services/friend-api');
  const networkPath = require.resolve('../src/utils/network');
  const protoPath = require.resolve('../src/utils/proto');
  const storePath = require.resolve('../src/models/store');
  const interactPath = require.resolve('../src/services/interact');
  const paths = [servicePath, networkPath, protoPath, storePath, interactPath];
  const previous = new Map(paths.map(file => [file, require.cache[file]]));

  require.cache[networkPath] = mockModule(networkPath, {
    sendMsgAsync,
    networkEvents: { on: () => {}, off: () => {} },
  });
  require.cache[protoPath] = mockModule(protoPath, { types });
  require.cache[storePath] = mockModule(storePath, {
    getKnownFriendGids: () => known,
    applyConfigSnapshot: patch => { known.splice(0, known.length, ...patch.knownFriendGids); },
    getFriendBlacklist: () => [],
    removeFriendFromCache,
  });
  require.cache[interactPath] = mockModule(interactPath, {
    getInteractRecords: async () => [],
  });
  delete require.cache[servicePath];
  const api = require(servicePath);
  if (removeFriendFromListCache) api.onFriendRemoved?.(removeFriendFromListCache);

  const { CONFIG } = require('../src/config/config');
  const previousPlatform = CONFIG.platform;
  CONFIG.platform = 'wx';
  return {
    service: require(servicePath),
    restore() {
      CONFIG.platform = previousPlatform;
      delete require.cache[servicePath];
      for (const file of paths) {
        if (previous.get(file)) require.cache[file] = previous.get(file);
        else delete require.cache[file];
      }
    },
  };
}

test('删除回执同时清理派发目标、摘要时钟和好友缓存，其他到点目标仍有效', () => {
  const chain = loadRealFriendPanelChain();
  const { analyzer, orchestrator } = chain;
  try {
    const roster = [17, 28].map(gid => ({ gid, plant: { ripe_time_sec: gid * 10 } }));
    analyzer.setFriendsListCache(roster);
    orchestrator.applyStealScheduleFromFriends(roster, { myGid: 4321, blacklist: new Set() });
    const targets = () => orchestrator.getFriendReadStateForTests().actionCache.map(row => row.gid);
    assert.deepEqual(targets(), [17, 28]);
    const before = orchestrator.getNextStealDueAtMs();
    chain.remove(17);
    assert.deepEqual(targets(), [28]);
    assert.deepEqual(chain.forgotten, [17]);
    assert.deepEqual(analyzer.getFriendsListCache().map(row => row.gid), [28]);
    assert.ok(orchestrator.getNextStealDueAtMs() > before);
  } finally {
    chain.restore();
  }
});

test('删除只提交指定好友，收到游戏回执后才清两级缓存', async () => {
  const calls = [];
  const removed = [];
  const request = makeType();
  request.encode = payload => ({ finish: () => payload });
  let rejected = true;
  const { service, restore } = loadFriendApi({
    types: { DelFriendRequest: request, DelFriendReply: makeType() },
    sendMsgAsync: async (serviceName, method, payload) => {
      calls.push([serviceName, method, payload.friend_gid.toNumber()]);
      if (rejected) throw new Error('fixture rejected');
      return { body: {} };
    },
    removeFriendFromListCache: gid => removed.push(['memory', gid]),
    removeFriendFromCache: (accountId, gid) => removed.push([accountId, gid]),
  });
  const account = process.env.FARM_ACCOUNT_ID;
  process.env.FARM_ACCOUNT_ID = 'fixture-delete-account';
  try {
    await assert.rejects(service.delFriend(-7), /无效/);
    await assert.rejects(service.delFriend(3.5), /无效/);
    assert.deepEqual(calls, []);
    await assert.rejects(service.delFriend(87), /fixture rejected/);
    assert.deepEqual(removed, []);
    rejected = false;
    await service.delFriend(87);
    assert.deepEqual(calls, Array.from({ length: 2 }, () => ['gamepb.friendpb.FriendService', 'DelFriend', 87]));
    assert.deepEqual(removed, [['memory', 87], ['fixture-delete-account', 87]]);
  } finally {
    if (account === undefined) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = account;
    restore();
  }
});

for (const platform of ['wx', 'qq']) {
  test(`${platform} 删除成功才更新名册，迟到的整表不能让已删除好友复活，重新加回后可再显示`, async () => {
    let release;
    let rejectDelete = true;
    const known = [];
    const roster = [{ gid: 19, name: '留', big_farm_status: { can_help: true } },
      { gid: 27, name: '删', big_farm_status: { can_steal: true } }];
    const { service, restore } = loadFriendApi({
      types: { GetAllFriendsRequest: makeType(), GetAllFriendsReply: makeType(), GetGameFriendsRequest: makeType(),
        DelFriendRequest: makeType(), DelFriendReply: makeType(), SyncAllRequest: makeType(), SyncAllReply: makeType() },
      known,
      sendMsgAsync: async (_, method) => {
        if (method === 'DelFriend') {
          if (rejectDelete) throw new Error('delete failed');
          return { body: {} };
        }
        if (!release) await new Promise(resolve => { release = resolve; });
        return { body: { game_friends: roster } };
      },
    });
    try {
      require('../src/config/config').CONFIG.platform = platform;
      const before = service.recordRosterReply(roster);
      const reports = [];
      const delayed = service.getAllFriends(true, info => reports.push(info));
      await tick();
      assert.equal(typeof release, 'function');
      if (platform === 'qq') known.push(19, 27);
      await assert.rejects(service.delFriend(27), /delete failed/);
      assert.equal(service.getRosterSnapshot(), before);
      rejectDelete = false;
      await service.delFriend(27);
      release();
      const obsolete = await delayed;
      const current = service.getRosterSnapshot();
      assert.deepEqual(current.gids, [19]);
      assert.deepEqual(before.gids, [19, 27]);
      assert.deepEqual(current.names, { 19: '留' });
      assert.deepEqual(current.ranchSummaries, { 19: before.ranchSummaries[19] });
      assert.equal(current.at, before.at);
      assert.deepEqual(obsolete.game_friends, []);
      assert.equal(reports.length, 1);
      assert.equal(reports[0].partial, true);
      if (platform === 'qq') assert.deepEqual(known, [19]);
      known.length = 0;
      await service.getAllFriends(true);
      assert.deepEqual(service.getRosterSnapshot().gids, [19, 27]);
    } finally {
      release?.();
      restore();
    }
  });
}

test('微信分支缺少消息类型时编码前明确失败，零上游请求', async () => {
  const calls = [];
  const { service, restore } = loadFriendApi({
    types: {}, // 协议类型未加载（启动窗口/加载失败）
    sendMsgAsync: async (...args) => { calls.push(args); return { body: {} }; },
  });
  try {
    await assert.rejects(service.getAllFriends(), /GetAll 接口类型未加载/);
    await assert.rejects(service.getAllFriends(true), /GetAll 接口类型未加载/);
    assert.equal(calls.length, 0, 'no upstream request leaves the worker');
  } finally {
    restore();
  }
});

test('类型齐备时微信分支正常直发 GetAll；底层读取保持独立（不加等待/缓存）', async () => {
  const calls = [];
  const reply = { game_friends: [{ gid: 11, name: 'A' }] };
  const types = {
    GetAllFriendsRequest: makeType(),
    GetAllFriendsReply: { ...makeType(), decode: () => reply },
  };
  const { service, restore } = loadFriendApi({
    types,
    sendMsgAsync: async (service_, method) => {
      calls.push([service_, method]);
      return { body: {} };
    },
  });
  try {
    const result = await service.getAllFriends();
    assert.deepEqual(calls, [['gamepb.friendpb.FriendService', 'GetAll']]);
    assert.equal(result.game_friends.length, 1);

    // 收益链读取（核心巡查/到点偷菜）直接调用 getAllFriends：并发两次 = 两次
    // 独立上游请求，不进入面板在途合并或缓存
    await Promise.all([service.getAllFriends(), service.getAllFriends()]);
    assert.equal(calls.length, 3, 'underlying revenue-path reads stay independent');
  } finally {
    restore();
  }
});

// ==================== 3. 好友列表在途合并与代次隔离（行为） ====================

function makeDeferredGetAllFriends() {
  const state = { calls: 0, pending: [] };
  const getAllFriends = () => {
    state.calls += 1;
    return new Promise((resolve, reject) => {
      state.pending.push({ resolve, reject });
    });
  };
  return { state, getAllFriends };
}

function loadAnalyzer({ getAllFriends, ripeSnapshot = null, enterFriendFarm, restoredRoster }) {
  const servicePath = require.resolve('../src/services/friend-land-analyzer');
  const friendApiPath = require.resolve('../src/services/friend-api');
  const networkPath = require.resolve('../src/utils/network');
  const storePath = require.resolve('../src/models/store');
  const fertilizerPath = require.resolve('../src/services/fertilizer-watch');
  const farmLandAnalyzerPath = require.resolve('../src/services/farm-land-analyzer');
  const paths = [servicePath, friendApiPath, networkPath, storePath,
    fertilizerPath, farmLandAnalyzerPath];
  const businessPath = require.resolve('../src/services/business-state');
  if (restoredRoster !== undefined) paths.push(businessPath);
  const previous = new Map(paths.map(file => [file, require.cache[file]]));

  let notifyRemoval;
  require.cache[friendApiPath] = mockModule(friendApiPath, {
    getAllFriends,
    onFriendRemoved: listener => { notifyRemoval = listener; },
    enterFriendFarm: enterFriendFarm || (async () => ({ lands: [] })),
    leaveFriendFarm: async () => {},
    getDogName: () => '',
    handleFriendEnterError: () => ({ handled: false }),
  });
  require.cache[networkPath] = mockModule(networkPath, {
    getUserState: () => ({ gid: 4321 }),
    networkEvents: { on: () => {}, off: () => {} },
    sendMsgAsync: async () => { throw new Error('unexpected upstream call'); },
  });
  require.cache[storePath] = mockModule(storePath, {
    getPlantBlacklist: () => [],
    getFriendBlacklist: () => [],
    readFriendDogInfoCache: () => null,
    writeFriendDogInfoCache: () => {},
  });
  require.cache[fertilizerPath] = mockModule(fertilizerPath, {
    inspectFriendLands: () => {},
    getFriendRipeSnapshot: gid => (ripeSnapshot ? ripeSnapshot(gid) : null),
  });
  require.cache[farmLandAnalyzerPath] = mockModule(farmLandAnalyzerPath, {
    getCurrentPhase: () => null,
    buildLandMap: () => new Map(),
    getDisplayLandContext: () => ({
      sourceLand: null, occupiedByMaster: false, masterLandId: 0, occupiedLandIds: [],
    }),
    isOccupiedSlaveLand: () => false,
    getQixiDewStatus: () => null,
  });
  delete require.cache[servicePath];
  const previousAccountId = process.env.FARM_ACCOUNT_ID;
  const previousBusiness = process.env.FARM_SESSION_BUSINESS;
  if (restoredRoster !== undefined) {
    process.env.FARM_SESSION_BUSINESS = '1';
    require.cache[businessPath] = mockModule(businessPath, {
      wrapBusinessFunction: (_, fn) => fn,
      registerDataState(key, capture, hydrate) {
        if (key === 'services/friend-land-analyzer.js') {
          hydrate({ friendsListCache: restoredRoster, friendsListGeneration: 1 });
        }
      },
    });
  }
  process.env.FARM_ACCOUNT_ID = 'friends-panel-readiness-test';
  return {
    service: require(servicePath),
    notifyRemoval: gid => notifyRemoval?.(gid),
    restore() {
      if (previousAccountId === undefined) delete process.env.FARM_ACCOUNT_ID;
      else process.env.FARM_ACCOUNT_ID = previousAccountId;
      if (previousBusiness === undefined) delete process.env.FARM_SESSION_BUSINESS;
      else process.env.FARM_SESSION_BUSINESS = previousBusiness;
      delete require.cache[servicePath];
      for (const file of paths) {
        if (previous.get(file)) require.cache[file] = previous.get(file);
        else delete require.cache[file];
      }
    },
  };
}

const replyWithGids = gids => ({ game_friends: gids.map(gid => ({ gid, name: `F${gid}`, level: 3 })) });

test('保连接更新丢弃缺少登录字段的旧名单，保留已明确缺值的新名单', async () => {
  const lastLogin = 1_770_000_000;
  const { state, getAllFriends } = makeDeferredGetAllFriends();
  const legacy = loadAnalyzer({
    getAllFriends,
    restoredRoster: [{ gid: 77, name: 'Old' }],
  });
  try {
    const first = legacy.service.getFriendsList();
    const second = legacy.service.getFriendsList();
    assert.equal(state.calls, 1, 'first ordinary reads share a refresh');
    state.pending[0].resolve({
      game_friends: [{ gid: 77, name: 'Fresh', last_login: lastLogin }, { gid: 88, name: 'No service value' }],
    });
    const [fresh, same] = await Promise.all([first, second]);
    assert.deepEqual(same, fresh);
    assert.equal(fresh.find(friend => friend.gid === 77).lastLoginAt, lastLogin * 1000);
    assert.equal(fresh.find(friend => friend.gid === 88).lastLoginAt, null);
    await legacy.service.getFriendsList();
    assert.equal(state.calls, 1, 'a confirmed missing value does not trigger extra reads');
  } finally {
    legacy.restore();
  }

  const current = loadAnalyzer({
    getAllFriends,
    restoredRoster: [{ gid: 88, name: 'No service value', lastLoginAt: null }],
  });
  try {
    assert.equal((await current.service.getFriendsList())[0].lastLoginAt, null);
    assert.equal(state.calls, 1);
  } finally {
    current.restore();
  }
});

test('真实好友名单只将有效 last_login 秒或毫秒转成 DTO 时间', async () => {
  const Long = require('long');
  const recent = 1795000000;
  const originalNow = Date.now;
  Date.now = () => (recent + 3) * 1000;
  const inputs = [
    [recent, recent * 1000],
    [Long.fromNumber(recent * 1000 + 123), recent * 1000 + 123],
    [(recent + 3) * 1000, (recent + 3) * 1000],
    [Long.ZERO, null], [undefined, null], [0, null], [Number.NaN, null], [Infinity, null],
    [-1, null], [1, null], [12_345, null], [1.5, null], [Long.MAX_VALUE, null], [Number.MAX_SAFE_INTEGER, null],
    [recent + 4, null], [(recent + 3) * 1000 + 1, null], [true, null], [String(recent), null],
  ];
  let reads = 0;
  const { service, restore } = loadAnalyzer({ getAllFriends: async () => {
    reads++;
    return { game_friends: inputs.map(([last_login], index) => ({
      gid: index + 1, name: '测试好友', last_login, lastOnline: recent,
    })) };
  } });
  try {
    const results = await service.getFriendsList(true, { throwOnError: true });
    assert.deepEqual(results.map(row => row.lastLoginAt), inputs.map(([, expected]) => expected));
    assert.deepEqual((await service.getFriendsList(false)).map(row => row.lastLoginAt), inputs.map(([, expected]) => expected));
    assert.equal(reads, 1);
  } finally {
    restore();
    Date.now = originalNow;
  }
});

test('并发好友列表请求（普通+强制混合）只触发一次上游读取并共享结果', async () => {
  const { state, getAllFriends } = makeDeferredGetAllFriends();
  const ripeAt = Date.now() + 5000;
  const { service, restore } = loadAnalyzer({
    getAllFriends,
    ripeSnapshot: gid => (gid === 22 ? { dueAt: ripeAt, source: 'lands' } : null),
  });
  try {
    const pending = [
      service.getFriendsList(true),
      service.getFriendsList(true),
      service.getFriendsList(false),
    ];
    assert.equal(state.calls, 1, 'concurrent panel reads share one upstream call');
    state.pending[0].resolve(replyWithGids([11, 22, 4321]));
    const results = await Promise.all(pending);
    for (const list of results) {
      assert.deepEqual(list.map(f => f.gid), [11, 22], 'self gid filtered, shared result');
    }
    // 精确成熟墙钟合并逻辑保留：已读地块墙钟并进好友条目
    assert.equal(results[0].find(f => f.gid === 22).plant.ripeAt, ripeAt);
    assert.equal(results[0].find(f => f.gid === 22).plant.timeSource, 'lands');
    assert.equal(results[0].find(f => f.gid === 11).plant, null);

    // 完成值缓存生效：后续非强制读取零上游
    const cached = await service.getFriendsList(false);
    assert.equal(cached.length, 2);
    assert.equal(state.calls, 1);
  } finally {
    restore();
  }
});

test('读取失败释放在途引用并返回空数组；失败不缓存，下一次显式请求可恢复', async () => {
  let failing = true;
  const state = { calls: 0 };
  const { service, restore } = loadAnalyzer({
    getAllFriends: async () => {
      state.calls += 1;
      if (failing) throw new Error('请求超时');
      return replyWithGids([33, 44]);
    },
  });
  try {
    // 失败的并发请求也共享一次尝试，各自拿到空数组
    const [a, b] = await Promise.all([service.getFriendsList(true), service.getFriendsList(false)]);
    assert.deepEqual(a, []);
    assert.deepEqual(b, []);
    assert.equal(state.calls, 1);

    // 失败没有缓存空数组：无缓存时非强制读取会再次发起
    failing = false;
    const recovered = await service.getFriendsList(false);
    assert.deepEqual(recovered.map(f => f.gid), [33, 44]);
    assert.equal(state.calls, 2);

    // 成功后的显式强制刷新也正常工作（在途引用已释放）
    await service.getFriendsList(true);
    assert.equal(state.calls, 3);
  } finally {
    restore();
  }
});

test('旧代先完成：结果只返回给等待者，不回填缓存；新代在途时第三次调用共享新请求', async () => {
  const { state, getAllFriends } = makeDeferredGetAllFriends();
  const { service, restore } = loadAnalyzer({ getAllFriends });
  try {
    // 第一代读取挂起，一个并发请求加入
    const first = service.getFriendsList(true);
    const joined = service.getFriendsList(true);
    assert.equal(state.calls, 1);

    // 外部清除缓存 → 代次变化
    service.setFriendsListCache(null);
    // 新请求不共享旧代在途，发起新读取
    const second = service.getFriendsList(true);
    assert.equal(state.calls, 2);

    // 旧代先完成：结果返回给等待者，但不回填缓存
    state.pending[0].resolve(replyWithGids([11, 12]));
    const firstList = await first;
    const joinedList = await joined;
    assert.deepEqual(firstList.map(f => f.gid), [11, 12]);
    assert.deepEqual(joinedList.map(f => f.gid), [11, 12]);
    assert.equal(service.getFriendsListCache(), null,
      '旧代完成不得污染当前缓存（此时缓存仍为空）');

    // 新请求仍在途时第三次调用：缓存为空、同代在途存在 → 共享第二代的
    // 上游请求，不再发第三次
    const third = service.getFriendsList(false);
    assert.equal(state.calls, 2, 'third call joins the still-pending new generation');

    // 第二代完成：第三代共享同一结果，缓存是第二代的结果
    state.pending[1].resolve(replyWithGids([33, 34]));
    const secondList = await second;
    const thirdList = await third;
    assert.deepEqual(secondList.map(f => f.gid), [33, 34]);
    assert.deepEqual(thirdList.map(f => f.gid), [33, 34]);
    assert.deepEqual(service.getFriendsListCache().map(f => f.gid), [33, 34],
      '最终缓存是新一代的结果（旧代未污染）');

    // 缓存生效后，非强制读取零上游
    assert.equal((await service.getFriendsList(false)).length, 2);
    assert.equal(state.calls, 2);
  } finally {
    restore();
  }
});

test('新代先完成：旧代结果晚到不覆盖新缓存；等待者仍拿到各自结果', async () => {
  const { state, getAllFriends } = makeDeferredGetAllFriends();
  const { service, restore } = loadAnalyzer({ getAllFriends });
  try {
    const first = service.getFriendsList(true);
    assert.equal(state.calls, 1);

    service.setFriendsListCache(null);
    const second = service.getFriendsList(true);
    assert.equal(state.calls, 2);

    // 新代先完成：回填缓存
    state.pending[1].resolve(replyWithGids([33, 34]));
    const secondList = await second;
    assert.deepEqual(secondList.map(f => f.gid), [33, 34]);
    assert.deepEqual(service.getFriendsListCache().map(f => f.gid), [33, 34]);

    // 旧代结果晚到：返回给旧等待者，但不覆盖新缓存
    state.pending[0].resolve(replyWithGids([11, 12]));
    const firstList = await first;
    assert.deepEqual(firstList.map(f => f.gid), [11, 12]);
    assert.deepEqual(service.getFriendsListCache().map(f => f.gid), [33, 34],
      '旧代晚到的结果不覆盖新缓存');

    // 非强制读取命中新缓存，零上游
    assert.deepEqual((await service.getFriendsList(false)).map(f => f.gid), [33, 34]);
    assert.equal(state.calls, 2);
  } finally {
    restore();
  }
});

test('外部替换缓存（非空值）：替换后普通读取直接命中替换值，旧代在途不覆盖', async () => {
  const { state, getAllFriends } = makeDeferredGetAllFriends();
  const { service, restore } = loadAnalyzer({ getAllFriends });
  try {
    const first = service.getFriendsList(true);
    assert.equal(state.calls, 1);

    // 外部替换缓存为非空值 → 代次变化
    const replacement = [{ gid: 99, name: 'Replaced-99', level: 9, plant: null }];
    service.setFriendsListCache(replacement);

    // 非强制读取直接命中替换值：零新上游（旧代仍在途）。缓存命中会重映射
    // 数组以合并最新成熟墙钟快照（既有行为），所以比对内容而不是引用
    const hit = await service.getFriendsList(false);
    assert.deepEqual(hit.map(f => f.gid), [99], 'replacement cache is served');
    assert.equal(state.calls, 1, 'cache hit triggers no upstream call');

    // 旧代完成：不覆盖被替换的缓存
    state.pending[0].resolve(replyWithGids([11, 12]));
    const firstList = await first;
    assert.deepEqual(firstList.map(f => f.gid), [11, 12]);
    assert.deepEqual(service.getFriendsListCache().map(f => f.gid), [99],
      '旧代完成不覆盖外部替换的缓存');

    // 强制刷新仍发起新读取（代次已隔离，不与旧代共享）
    const forced = service.getFriendsList(true);
    assert.equal(state.calls, 2);
    state.pending[1].resolve(replyWithGids([55]));
    assert.deepEqual((await forced).map(f => f.gid), [55]);
  } finally {
    restore();
  }
});

test('fetchFriendsDogInfo 的狗信息缓存写也走代次隔离：在途面板读取完成不覆盖狗信息', async () => {
  // 狗信息合并结果以前直接赋值 friendsListCache（绕过代次守卫），并发在途的
  // 面板列表读取完成后会用无狗信息的结果覆盖它；现在统一走 setFriendsListCache。
  const { state, getAllFriends } = makeDeferredGetAllFriends();
  const { service, restore } = loadAnalyzer({
    getAllFriends,
    // enterFriendFarm 按真实回包结构带 __briefDogInfo（护主犬 90021）
    enterFriendFarm: async () => ({ lands: [], __briefDogInfo: { dogId: 90021 } }),
  });
  try {
    // 面板普通读取在途（第一代）
    const panelRead = service.getFriendsList(false);
    assert.equal(state.calls, 1);

    // 种下含好友 77 的缓存（模拟上一轮面板结果），随后走狗信息合并写：
    // fetchFriendsDogInfo 使用当前缓存，不发好友列表请求，进门拿狗信息后写回
    service.setFriendsListCache([{ gid: 77, name: 'F77', level: 3, plant: null, dogId: 0, dogName: '' }]);
    const dogFetch = service.fetchFriendsDogInfo();
    const dogResult = await dogFetch;
    assert.equal(dogResult.ok, true);
    assert.equal(dogResult.friends[0].dogId, 90021, 'guard dog info merged');
    assert.equal(state.calls, 1, 'dog fetch reuses the cached list, no extra upstream');

    // 面板读取（第一代，代次已被两次写回推进）此刻完成：不得覆盖狗信息缓存
    state.pending[0].resolve(replyWithGids([77]));
    await panelRead;
    const cached = service.getFriendsListCache();
    assert.ok(Array.isArray(cached) && cached.length === 1,
      'dog-merged cache entry survives the concurrent panel read');
    assert.equal(cached[0].gid, 77);
    assert.equal(cached[0].dogId, 90021, 'guard dog info survives in the cache');
  } finally {
    restore();
  }
});

test('已删除好友不会被在途名单和狗信息回包加回缓存', async () => {
  const { state, getAllFriends } = makeDeferredGetAllFriends();
  let releaseDog;
  const { service, restore } = loadAnalyzer({
    getAllFriends,
    enterFriendFarm: () => new Promise(resolve => { releaseDog = resolve; }),
  });
  try {
    service.setFriendsListCache([{ gid: 77, name: 'F77' }]);
    const oldRoster = service.getFriendsList(true);
    const oldDogInfo = service.fetchFriendsDogInfo();
    await tick();
    assert.equal(typeof releaseDog, 'function');
    service.removeFriendFromListCache(77);
    state.pending[0].resolve(replyWithGids([77]));
    releaseDog({ lands: [], __briefDogInfo: { dogId: 90021 } });
    await Promise.all([oldRoster, oldDogInfo]);
    assert.deepEqual(service.getFriendsListCache(), []);
  } finally {
    restore();
  }
});

for (const reason of ['删除', '强制刷新']) {
  test(`查询护主犬期间${reason}名单会停止旧批次，不能修改仍在名单里的好友或覆盖新成员`, async () => {
    const visits = [];
    let release;
    const { service, notifyRemoval, restore } = loadAnalyzer({
      getAllFriends: async () => replyWithGids([17, 35]),
      enterFriendFarm: async gid => {
        visits.push(gid);
        if (gid === 17) await new Promise(resolve => { release = resolve; });
        return { lands: [], __briefDogInfo: { dogId: 90021 } };
      },
    });
    try {
      const original = [{ gid: 17, dogId: 0 }, { gid: 26, dogId: 0 }];
      service.setFriendsListCache(original);
      const pending = service.fetchFriendsDogInfo();
      await tick();
      if (reason === '删除') notifyRemoval(26);
      else await service.getFriendsList(true);
      release();
      const result = await pending;
      assert.deepEqual(visits, [17]);
      assert.equal(result.ok, false);
      assert.equal(original[0].dogId, 0);
      const rows = service.getFriendsListCache();
      assert.deepEqual(rows.map(row => row.gid), reason === '删除' ? [17] : [17, 35]);
      assert.notEqual(rows[0].dogId, 90021);
    } finally {
      release?.();
      restore();
    }
  });
}

test('cached farm roster follows newer server logins and owner sightings independently of crops and the live badge', async () => {
  const activity = require('../src/services/friend-activity');
  const now = Date.now();
  const gid = 987654;
  const ago = now - 8 * 86400000;
  let reads = 0;
  const { service, restore } = loadAnalyzer({ getAllFriends: async () => {
    reads++;
    return { game_friends: [{ gid, name: '测试好友', last_login: ago, plant: { steal_plant_num: 3 } }] };
  } });
  try {
    const [initial] = await service.getFriendsList(true);
    assert.equal(initial.lastLoginAt, ago);
    assert.equal(initial.lastSeenAt, null);
    activity.noteLastLogin([{ gid, last_login: ago + 10000 }], 1, now);
    activity.noteEnterPresence(gid, { basic: { gid, last_online: now - 86400000 } }, now);
    activity.noteEnterPresence(gid, { at_home: true, basic: { gid } }, now - 3600000);
    activity.noteEnterPresence(gid, { basic: { gid, last_online: now + 600000 } }, now);
    activity.noteEnterPresence(gid, { at_home: true, basic: { gid: gid + 1 } }, now);
    activity.recordActivity(gid, now, 'lands_push');
    activity.getActivityEvidenceSummary(now + activity.EVIDENCE_RETENTION_MS + 1);
    const [recent] = await service.getFriendsList();
    assert.equal(recent.lastLoginAt, ago + 10000);
    assert.equal(recent.lastSeenAt, now - 3600000);
    assert.equal(recent.online, false);
    assert.equal(reads, 1);
    const [forced] = await service.getFriendsList(true);
    assert.equal(forced.lastLoginAt, recent.lastLoginAt);
    assert.equal(forced.lastSeenAt, recent.lastSeenAt);
  } finally { restore(); activity.resetForTest(); }
});

test('QQ 已解码好友通知同步已知名单和面板缓存，去重及过滤均不读取上游', async () => {
  const chain = loadRealFriendPanelChain();
  const { CONFIG } = require('../src/config/config');
  const platform = CONFIG.platform;
  CONFIG.platform = 'qq';
  try {
    const worker = buildWorkerEntry({
      chain, isRunning: true, loginReady: true, ws: chain.connection.socket,
    });
    const loaded = worker.handleApiCall({ id: 'initial', method: 'getFriends', args: [false] });
    chain.upstream.pending[0].resolve(replyWithGids([22]));
    await loaded;

    const { loadProto, types } = require('../src/utils/proto');
    await loadProto();
    const networkSrc = fs.readFileSync(path.join(__dirname, '../src/utils/network.js'), 'utf8');
    const start = networkSrc.indexOf('function handleNotify(msg)');
    const end = networkSrc.indexOf('// ============ 登录', start);
    const handleNotify = vm.runInNewContext(`${networkSrc.slice(start, end)}
handleNotify`, {
      types, process, ranchSceneControl: null, sessionTransportHooks: null,
      networkEvents: chain.networkEvents, userState: chain.connection.user, log() {}, logWarn() {},
    });
    const encoded = types.FriendAddedNotify.encode({ friends: [
      { gid: 33, name: '新好友', remark: '新昵称', level: 8, avatar_url: ' avatar ' },
      { gid: 33, name: '重复', level: 4 },
      { gid: 44, name: '小小农夫', level: 1 },
      { gid: 4321, name: '自己', level: 8 },
      { gid: 9999, name: '黑名单', level: 8 },
      { gid: '9007199254740992', name: '超范围', level: 8 },
      { gid: 0, name: '无效', level: 8 },
    ] }).finish();
    const msg = { body: types.EventMessage.encode({ message_type: 'gamepb.friendpb.FriendAddedNotify', body: encoded }).finish() };
    handleNotify(msg);
    handleNotify(msg);

    await worker.handleApiCall({ id: 'cached', method: 'getFriends', args: [false] });
    const { result: roster, error } = worker.responses.at(-1);
    assert.equal(error, null);
    assert.deepEqual(roster.map(row => row.gid).sort((a, b) => a - b), [22, 33]);
    const added = roster.find(row => row.gid === 33);
    assert.deepEqual([added.name, added.avatarUrl, added.level, added.dogId], ['新昵称', 'avatar', 8, 0]);
    assert.deepEqual(chain.synced, [[33]]);
    assert.deepEqual([...chain.knownGids], [33]);
    assert.equal(chain.upstream.calls, 1);
  } finally {
    CONFIG.platform = platform;
    chain.restore();
  }
});

test('QQ 未初始化的名单合并同代通知，完整回复优先，删除和清缓存拒绝旧代回填', async () => {
  const chain = loadRealFriendPanelChain();
  const { CONFIG } = require('../src/config/config');
  const platform = CONFIG.platform;
  CONFIG.platform = 'qq';
  const notify = (...friends) => chain.networkEvents.emit('friendAdded', {
    accountId: process.env.FARM_ACCOUNT_ID, selfGid: chain.connection.user.gid, friends,
  });
  try {
    const read = chain.analyzer.getFriendsList();
    notify({ gid: 21, name: '通知简报', level: 1 }, { gid: 22, name: '新好友', level: 1 });
    assert.equal(chain.analyzer.getFriendsListCache(), null);
    chain.upstream.pending[0].resolve({ game_friends: [{ gid: 21, name: '整表信息', level: 7 }] });
    const rows = await read;
    assert.equal(rows.length, 2);
    assert.equal(rows.find(row => row.gid === 21).name, '整表信息');
    assert.equal(rows.find(row => row.gid === 22).name, '新好友');

    const old = chain.analyzer.getFriendsList(true);
    notify({ gid: 23, name: '将删除', level: 3 });
    chain.remove(23);
    chain.upstream.pending[1].resolve(replyWithGids([21, 23]));
    await old;
    assert.deepEqual(chain.analyzer.getFriendsListCache().map(row => row.gid).sort(), [21, 22]);

    const cleared = chain.analyzer.getFriendsList(true);
    notify({ gid: 24, name: '将清缓存', level: 3 });
    chain.analyzer.setFriendsListCache(null);
    const fresh = chain.analyzer.getFriendsList();
    chain.upstream.pending[2].resolve(replyWithGids([24]));
    await cleared;
    assert.equal(chain.analyzer.getFriendsListCache(), null);
    chain.upstream.pending[3].resolve(replyWithGids([21]));
    assert.deepEqual((await fresh).map(row => row.gid), [21]);
  } finally {
    CONFIG.platform = platform;
    chain.restore();
  }
});

test('QQ 冷缓存移除一名好友时仍合并另一名收到通知的好友', async () => {
  const chain = loadRealFriendPanelChain();
  const { CONFIG } = require('../src/config/config');
  const platform = CONFIG.platform;
  CONFIG.platform = 'qq';
  try {
    const earlier = chain.analyzer.getFriendsList();
    chain.networkEvents.emit('friendAdded', {
      accountId: process.env.FARM_ACCOUNT_ID, selfGid: chain.connection.user.gid,
      friends: [{ gid: 21, name: '被删除的好友' }, { gid: 22, name: '另一位新好友' }],
    });
    chain.remove(21);
    const current = chain.analyzer.getFriendsList();
    chain.upstream.pending[0].resolve(replyWithGids([21, 23]));
    await earlier;
    assert.equal(chain.analyzer.getFriendsListCache(), null);
    chain.upstream.pending[1].resolve(replyWithGids([23]));
    assert.deepEqual((await current).map(row => row.gid).sort((a, b) => a - b), [22, 23]);
  } finally {
    CONFIG.platform = platform;
    chain.restore();
  }
});

test('QQ 旧连接与旧账号列表不能回写，其他平台和旧账号通知不合并', async () => {
  const chain = loadRealFriendPanelChain();
  const { CONFIG } = require('../src/config/config');
  const platform = CONFIG.platform;
  CONFIG.platform = 'qq';
  try {
    const oldAccount = process.env.FARM_ACCOUNT_ID;
    const old = chain.analyzer.getFriendsList(true, { throwOnError: true });
    const oldRejected = assert.rejects(old, { code: 'LOCAL_CONNECTION_CHANGED' });
    chain.connection.socket = { readyState: 1 };
    const afterReconnect = chain.analyzer.getFriendsList(true, { throwOnError: true });
    const reconnectRejected = assert.rejects(afterReconnect, { code: 'LOCAL_CONNECTION_CHANGED' });
    chain.upstream.pending[0].resolve(replyWithGids([11]));
    await oldRejected;
    assert.equal(chain.analyzer.getFriendsListCache(), null);

    process.env.FARM_ACCOUNT_ID = 'friends-panel-next-account';
    chain.connection.user = { gid: 5432 };
    const fresh = chain.analyzer.getFriendsList();
    const friends = [{ gid: 88, name: '旧通知', level: 3 }];
    chain.networkEvents.emit('friendAdded', { accountId: oldAccount, selfGid: 4321, friends });
    chain.upstream.pending[1].resolve(replyWithGids([22]));
    await reconnectRejected;
    chain.upstream.pending[2].resolve(replyWithGids([33]));
    assert.deepEqual((await fresh).map(row => row.gid), [33]);
    assert.deepEqual(chain.synced, []);

    CONFIG.platform = 'wx';
    chain.networkEvents.emit('friendAdded', { accountId: process.env.FARM_ACCOUNT_ID, selfGid: 5432, friends });
    assert.deepEqual(chain.synced, []);
  } finally {
    CONFIG.platform = platform;
    chain.restore();
  }
});

test('真实 worker 传递好友上游错误，保留缓存且允许下一次真实空名单', async () => {
  const chain = loadRealFriendPanelChain();
  try {
    const worker = buildWorkerEntry({
      chain, isRunning: true, loginReady: true, ws: chain.connection.socket,
    });
    chain.analyzer.setFriendsListCache([{ gid: 44, name: '原好友' }]);
    const failed = worker.handleApiCall({ id: 'failure', method: 'getFriends', args: [true] });
    chain.upstream.pending[0].reject(new Error('请求超时'));
    await failed;
    assert.equal(worker.responses.at(-1).error, '请求超时');
    assert.equal(chain.analyzer.getFriendsListCache()[0].gid, 44);
    assert.equal(worker.sandbox.friendSyncPaused, false);

    const partial = worker.handleApiCall({ id: 'partial', method: 'getFriends', args: [true] });
    chain.upstream.pending[1].observe({ partial: true, ordinaryFailure: true });
    chain.upstream.pending[1].resolve(replyWithGids([]));
    await partial;
    assert.equal(worker.responses.at(-1).error, '未收到完整好友名单');
    assert.equal(chain.analyzer.getFriendsListCache()[0].gid, 44);

    const recovered = worker.handleApiCall({ id: 'empty', method: 'getFriends', args: [true] });
    chain.upstream.pending[2].resolve(replyWithGids([]));
    await recovered;
    assert.equal(worker.responses.at(-1).error, null);
    assert.deepEqual(worker.responses.at(-1).result, []);
    assert.deepEqual(chain.analyzer.getFriendsListCache(), []);
  } finally {
    chain.restore();
  }
});

test('真实 Pinia 好友仓库消化定时读取异常，保留既有名单并接收有效空数组', async () => {
  const web = path.join(__dirname, '../../web');
  const webRequire = createRequire(path.join(web, 'package.json'));
  const ts = webRequire('typescript');
  const { createPinia } = webRequire('pinia');
  const storeSource = fs.readFileSync(path.join(web, 'src/stores/friend.ts'), 'utf8');
  const { outputText } = ts.transpileModule(storeSource, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
  const replies = [
    { ok: true, data: [{ gid: 44, name: '原好友' }] },
    new Error('请求超时'),
    new Error('手动刷新失败'),
    { ok: false, error: '名单读取失败' },
    { ok: true, data: [] },
  ];
  const calls = [];
  const api = {
    async get(url, options) {
      calls.push([url, options.errorFeedback]);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return { data: reply };
    },
  };
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: name => name === '@/api' ? { default: api }
      : name === '@/stores/account' ? { useAccountStore: () => ({ currentAccountId: 'test' }) }
        : webRequire(name),
  });
  const store = exports.useFriendStore(createPinia());
  await store.fetchFriends('test');
  assert.equal(store.friends[0].gid, 44);
  await store.fetchFriends('test');
  await store.fetchFriends('test', true);
  await store.fetchFriends('test');
  assert.equal(store.friends[0].gid, 44);
  assert.equal(store.loading, false);
  await store.fetchFriends('test');
  assert.equal(store.friends.length, 0);
  assert.equal(store.friendListReady, true);
  assert.deepEqual(calls.map(([url, feedback]) => ({ url, feedback })),
    ['consumer', 'consumer', 'global', 'consumer', 'consumer'].map(feedback => ({ url: '/api/friends', feedback })));
});
