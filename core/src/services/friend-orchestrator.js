
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  dispatchDueCacheStealTargets = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:dispatchDueCacheStealTargets', dispatchDueCacheStealTargets);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  bootstrapFriendDogInfoCacheIfNeeded = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:bootstrapFriendDogInfoCacheIfNeeded', bootstrapFriendDogInfoCacheIfNeeded);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkFriends = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:checkFriends', checkFriends);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  friendCheckLoop = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:friendCheckLoop', friendCheckLoop);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkAndAcceptApplications = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:checkAndAcceptApplications', checkAndAcceptApplications);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  acceptFriendsWithRetry = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:acceptFriendsWithRetry', acceptFriendsWithRetry);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runBadOnceOnStartup = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:runBadOnceOnStartup', runBadOnceOnStartup);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  syncFriendsFromGids = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:syncFriendsFromGids', syncFriendsFromGids);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  pullInteractActivity = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:pullInteractActivity', pullInteractActivity);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  refreshFriendRipeSchedule = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:refreshFriendRipeSchedule', refreshFriendRipeSchedule);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  presencePollTick = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:presencePollTick', presencePollTick);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  watchlistPollTick = require('./business-state').wrapBusinessFunction('services/friend-orchestrator.js:watchlistPollTick', watchlistPollTick);
}
const { parentPort } = require('node:worker_threads');
const { CONFIG } = require('../config/config');
const {
  isAutomationOn,
  getFriendBlacklist,
  getWatchlistFriendGids,
  getWatchlistResetMeta,
  getAutoAcceptFriendMinLevel,
  getKnownFriendGids,
  applyConfigSnapshot,
  getFriendBadRetryDate,
  saveFriendBadRetryDate,
  readFriendDogInfoCache,
  getPauseRemainMs,
} = require('../models/store');
const { getUserState, isConnected, networkEvents } = require('../utils/network');
const { toNum, log, logWarn, randomDelay, getServerTimeSec } = require('../utils/utils');
const {
  computeNextStealDueAt,
  effectiveStealSummary,
  mergeDueAt,
  ripeDueAtMs,
  cachedDueWithinGrace,
} = require('./steal-schedule');
const {
  noteFriendSummaries,
  getDueWatchFriends,
  getNextWatchDueAt,
  unwatchFriend,
  watchFriend,
  setPriorityGids,
  isPriorityGid,
  getFriendRipeSnapshot,
  getFriendRipeSnapshots,
  getNextKnownFriendRipeEntry,
} = require('./fertilizer-watch');
const { getBreakerState } = require('./request-governor');
const {
  getGovernedRejectionInfo,
  resetGovernedWarnAggregation,
  noteGovernedWarn,
} = require('./governed-warn-aggregation');
const friendActivity = require('./friend-activity');
const { isFriendActiveRecently: isFriendActiveEvidence } = friendActivity;
const { isFriendOnlineRecently: isFriendOnlineEvidence } = friendActivity;
const { recordEvent } = require('./daily-events');
const { getInteractRecords } = require('./interact');
const {
  stealIsDue,
  stealIsImminent,
  markStealDueAt,
  ownHarvestIsDue,
  ownHarvestIsImminent,
  gaussianInt,
  stealRediscoveryDelayMs,
} = require('../utils/behavior');
const { setOperationLimitsCallback } = require('./farm');
const { createScheduler } = require('./scheduler');
const {
  getAllFriends, getNextFarmSummaryPageAt, resetFarmSummaryScan,
  batchGetBasicInfo,
  briefGetBasicInfo,
  extractReplyFriends,
  inFriendQuietHours,
  postToMaster,
  normalizeFriendGids,
  acceptFriends,
  getApplications,
  classifyPrecheckFailure,
  clearAllInvalidKnownFriendGidCooldown,
} = require('./friend-api');
const {
  BAD_SHARED_OPERATION_ID,
  checkDailyReset,
  canOperateBad,
  getOperationLimits,
  getCanGetHelpExp,
  getHelpAutoDisabledByLimit,
  updateOperationLimits,
} = require('./friend-operation-limits');
const {
  visitFriend,
  visitFriendForSteal,
  visitFriendForHelp,
} = require('./friend-visit');
const { sellAllFruits } = require('./warehouse');
const {
  getFriendsList,
  fetchFriendsDogInfo,
  setFriendsListCache,
} = require('./friend-land-analyzer');

// ===== State =====
let isCheckingFriends = false;
// watchlist 巡田单次进门在途标志：与 checkFriends/在线捣乱调度互斥用
// （三者都会对好友发 Enter，同时出发会把两个农场的会话串起来）
let watchlistVisitInFlight = false;
let friendLoopRunning = false;
let externalSchedulerMode = false;
const friendScheduler = createScheduler('friend');
let badExecutedOnStartup = false;
let consecutiveBadFailureCount = 0;
let dogInfoBootstrapAttempted = false;
let dogInfoBootstrapReadyAt = 0;
// 上一轮好友摘要看到的最近成熟时刻（Date.now 基准）。化肥状态机的
// nextVisitAt 动态合并，不能写进这个基线，否则快路径访问后会残留过期 due。
let nextFriendStealDueAtMs = 0;
let friendStealTimesPartial = false;
// 单个好友维度保存摘要成熟点；成功进门后只清该好友，避免一个旧的全局最小值
// 在目标已经处理后继续把面板和统一调度器卡在“到期”。
const friendSummaryDueByGid = new Map();

// ===== 摘要读取门 / 目标动作缓存 / 读取生命周期（2026-10-13 预算自旋收口）=====
// 背景：统一 tick 对已过期的合并 due 恒真（stealIsDue/stealIsImminent），过去
// 每次进入 checkFriends 都重读全量摘要，一次局部自旋可在 ~53 秒里产生 422 条
// 本地预算拦截（摘要 351 + 进门 70 + 养护 1）。修复原则：摘要供给与到期动作
// 分离——读取门只约束两个摘要入口的 getAllFriends；已有可靠到点目标不经此门，
// 直接经既有 visitFriendForSteal 派发，零新增前置等待。
//  - 门结算按"本次复合调用"归属：遇到任一结构化预算拒绝（即使部分返回或
//    兜底成功）只推进一档；QQ 分片的方法额度单独按可用时刻续查。
//    无拒绝的部分结果/普通失败中性；干净完整成功复位。
//  - 阶梯：2-4s / 4-8s / 8-16s / 20-30s 抖动（上限 30 秒）。跳过不延期、
//    不刷新成功时间。
//  - 权威代次 friendReadLifecycleSeq：start/stopFriendCheckLoop 各推进一次，
//    同时复位门/阶梯/动作缓存/警告聚合；迟到旧代结果不得更新新代新增状态。
let friendReadLifecycleSeq = 0;
const summaryReadGate = { level: 0, blockedUntil: 0, lastCleanSuccessAt: 0 };
const SUMMARY_GATE_LADDER_MS = [
  [2_000, 4_000],
  [4_000, 8_000],
  [8_000, 16_000],
  [20_000, 30_000],
];
// 目标级动作缓存（独立新结构，不改 friendSummaryDueByGid 既有调度语义）：
// 仅由成功摘要写入——完整快照全量更新（权威空快照清空），部分快照只更新
// 已返回目标、遗漏目标保留有效证据。dueAt=摘要成熟时刻；stealableSince=
// 摘要只给"当前可偷"数量的取证时刻；两者都在 90s 宽限内可不经摘要直接派发。
// 合并时钟（getNextStealDueAtMs）与盯梢重查时间不得写入本缓存。
const summaryDueActionCache = new Map();
const settledStealSummaries = new Map();
// isCheckingFriends 占位所有权：{ seq, phase: 'summary'|'visit' }。停止只释放
// 尚处摘要读取阶段的旧占位；已进入访问阶段的不释放（在途访问互斥保持）。
let checkingPlaceholder = null;

function isSummaryReadBlocked(now = Date.now()) {
  return now < summaryReadGate.blockedUntil;
}

function getNextFarmSummaryWakeAt() {
  const page = getNextFarmSummaryPageAt();
  return page ? Math.max(page, summaryReadGate.blockedUntil) : 0;
}

function advanceSummaryReadGate(now = Date.now()) {
  summaryReadGate.level = Math.min(summaryReadGate.level + 1, SUMMARY_GATE_LADDER_MS.length);
  const [minMs, maxMs] = SUMMARY_GATE_LADDER_MS[summaryReadGate.level - 1];
  const jitter = minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
  summaryReadGate.blockedUntil = now + jitter;
  return summaryReadGate.blockedUntil;
}

function resetSummaryReadGate(now = Date.now()) {
  summaryReadGate.level = 0;
  summaryReadGate.blockedUntil = 0;
  summaryReadGate.lastCleanSuccessAt = now;
}

/** 按本次复合读取的实际观测结算读取门（仅当前代次有效；迟到旧代不结算）。 */
function settleSummaryReadGate(seq, observation) {
  if (seq !== friendReadLifecycleSeq || !observation) return;
  if (observation.governedRejection === true) {
    if (observation.sharded && observation.governedReasons.every(reason => reason === 'budget_method')) {
      summaryReadGate.blockedUntil = Math.max(summaryReadGate.blockedUntil, observation.nextPageAt);
    } else advanceSummaryReadGate();
    return;
  }
  if (observation.ok === true && (!observation.partial || observation.completeGids) && observation.ordinaryFailure !== true) resetSummaryReadGate();
  // 普通失败 / 无治理拒绝的部分结果：中性（不推进也不复位）
}

/** 权威生命周期推进：复位读取门、阶梯、动作缓存与警告聚合（不自增聚合内部代次）。 */
function advanceFriendReadLifecycle() {
  friendReadLifecycleSeq += 1;
  resetFarmSummaryScan?.();
  friendStealTimesPartial = false;
  summaryReadGate.level = 0;
  summaryReadGate.blockedUntil = 0;
  summaryReadGate.lastCleanSuccessAt = 0;
  summaryDueActionCache.clear();
  settledStealSummaries.clear();
  resetGovernedWarnAggregation(friendReadLifecycleSeq);
  return friendReadLifecycleSeq;
}

/** 摘要证据写入目标动作缓存（完整快照全量、部分快照按返回目标逐个权威）。 */
function updateSummaryDueActionCache(rawFriends, { myGid, blacklist, now, partial }) {
  const previousEntries = new Map(summaryDueActionCache);
  if (!partial) summaryDueActionCache.clear();
  for (const friend of Array.isArray(rawFriends) ? rawFriends : []) {
    const gid = toNum(friend && friend.gid);
    if (!gid || gid === myGid || blacklist.has(gid)) continue;
    const name = friend.remark || friend.name || `GID:${gid}`;
    const level = toNum(friend.level);
    const plant = friend.plant;
    const stealNum = plant ? toNum(plant.steal_plant_num != null ? plant.steal_plant_num : plant.stealPlantNum) : 0;
    const previous = previousEntries.get(gid);
    if (stealNum > 0) {
      // 重复“当前可偷”不能延长同一证据的总宽限；真实访问确认后才清理。
      const stealableSince = Number(previous && previous.stealableSince)
        || (previous && previous.dueAt > 0 && previous.dueAt <= now ? previous.dueAt : now);
      summaryDueActionCache.set(gid, { dueAt: 0, stealableSince, count: stealNum,
        fruit: toNum(plant.ripe_fruit_id ?? plant.ripeFruitId), name, level, watch: false });
      continue;
    }
    const rawDue = plant ? toNum(plant.ripe_time_sec != null ? plant.ripe_time_sec : plant.ripeTimeSec) : 0;
    // 保留绝对成熟证据，过去的服务器秒时间戳不夹成“现在”而续期。
    const dueAt = rawDue > 1e12 ? rawDue
      : rawDue > 1e9 ? now + (rawDue - getServerTimeSec()) * 1000
        : ripeDueAtMs(rawDue, now);
    if (dueAt > 0) {
      summaryDueActionCache.set(gid, { dueAt, stealableSince: 0, name, level, watch: false });
    } else if (partial) {
      // 部分快照里该好友已返回且无成熟证据：对本目标权威，清掉其旧条目
      summaryDueActionCache.delete(gid);
    }
  }
}

/**
 * 当前真正到点、可立即经既有 visitFriendForSteal 派发的目标：
 * 精确墙钟快照 + 摘要动作缓存，都在 90s 宽限内。排序对齐摘要目标
 * （重点优先、非盯梢在前、同级等级降序、并列稳定）。
 */
function collectDueCacheStealTargets({ myGid, blacklist, now = Date.now() }) {
  const watchlistSet = new Set(getWatchlistFriendGids(process.env.FARM_ACCOUNT_ID || ''));
  const targets = [];
  const seen = new Set();
  for (const snap of getFriendRipeSnapshots(now)) {
    if (snap.source !== 'lands') continue; // 摘要证据由独立缓存保存绝对宽限
    const gid = toNum(snap && snap.gid);
    const ripeAt = Number(snap && snap.dueAt) || 0;
    if (!gid || gid === myGid || blacklist.has(gid) || seen.has(gid)) continue;
    if (ripeAt > 0 && ripeAt <= now && now - ripeAt <= STEAL_OVERDUE_GRACE_MS) {
      const entry = summaryDueActionCache.get(gid);
      targets.push({ gid, name: entry?.name || snap.name || `GID:${gid}`, level: toNum(entry?.level), watch: false });
      seen.add(gid);
    }
  }
  for (const [gid, entry] of summaryDueActionCache.entries()) {
    if (seen.has(gid) || gid === myGid || blacklist.has(gid)) continue;
    const dueAt = Number(entry.dueAt) || 0;
    const stealableSince = Number(entry.stealableSince) || 0;
    const dueNow = dueAt > 0 && dueAt <= now && now - dueAt <= STEAL_OVERDUE_GRACE_MS;
    const stealableNow = stealableSince > 0 && now - stealableSince <= STEAL_OVERDUE_GRACE_MS;
    if (dueNow || stealableNow) {
      targets.push({ gid, name: entry.name || `GID:${gid}`, level: toNum(entry.level), watch: false });
      seen.add(gid);
    }
  }
  targets.sort((a, b) => {
    const aPriority = watchlistSet.has(a.gid);
    const bPriority = watchlistSet.has(b.gid);
    if (aPriority !== bPriority) return aPriority ? -1 : 1;
    if (!!a.watch !== !!b.watch) return a.watch ? 1 : -1;
    return b.level - a.level;
  });
  return targets;
}

/**
 * 缓存到点目标派发（先于摘要读取、不受读取门约束）：
 * 沿用既有竞速宽限/自家收获预留/canOperate/预进门复用/目标间节奏/访问结算。
 * 访问结算按发起代次；同轮返回已派发 gid 供摘要目标去重。
 */
async function dispatchDueCacheStealTargets(targets, { myGid, preEnter = null, seq, owner }) {
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const dispatched = new Set();
  const tally = { steal: 0, water: 0, weed: 0, bug: 0, putBug: 0, putWeed: 0 };
  // Harvest eligibility comes from the target farm. The daily insect-placement counter is unrelated.
  if (targets.length > 0) {
    require('./request-governor').setContentionMode(true, Date.now() + 60_000);
    for (const target of targets) {
      if (seq !== friendReadLifecycleSeq || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
      if (getPauseRemainMs(accountId) > 0) break;
      const targetPreEnter = preEnter && Number(preEnter.gid) === Number(target.gid)
        ? preEnter
        : null;
      if (checkingPlaceholder === owner) owner.phase = 'visit';
      const result = await visitFriendForSteal(target, tally, myGid, accountId, { preEnter: targetPreEnter });
      applyStealVisitResult(target.gid, result, Date.now(), { lifecycleSeq: seq });
      dispatched.add(toNum(target.gid));
      if (seq !== friendReadLifecycleSeq || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
      await randomDelay(40, 120);
    }
  }
  if (seq === friendReadLifecycleSeq && tally.steal > 0) {
    try { await sellAllFruits(); } catch { }
  }
  return { tally, dispatched };
}

/** 摘要入口 catch 的治理警告接线：结构化观测优先于丢失标记的重组 Error。 */
function wireGovernedSummaryWarn(entry, err, seq, observation, fallbackMessage) {
  const direct = getGovernedRejectionInfo(err);
  const reasons = direct ? [direct.reason]
    : observation && observation.governedRejection === true && Array.isArray(observation.governedReasons)
      ? observation.governedReasons : [];
  let suppressed = false;
  for (const reason of new Set(reasons)) {
    const outcome = noteGovernedWarn(entry, reason, { seq });
    suppressed = outcome.handled || suppressed;
  }
  // 重组错误含普通失败时仍输出原警告；纯治理拒绝才能完全由聚合替代。
  if ((!suppressed || observation?.ordinaryFailure === true) && !isTransientNetworkError(err)) {
    logWarn('好友', fallbackMessage);
  }
}
// worker.js 注入的唤醒重排回调（重点巡田读到新成熟时刻时调用）
let armStealWakeForWorker = () => { };
// 重点监控好友的最近成熟时刻（不含自己收获），用于 worker 把窗口提前到 122 分钟
let nextWatchlistStealDueAtMs = 0;
// 重点监控可见性：配置变化才报一次；每个好友每茬进入 122 分钟窗口报一次
let lastWatchlistKey = '';
const watchlistWindowAnnounced = new Map();
// 重点好友主动巡田：wx 等平台摘要没有 ripe_time_sec，必须进门读地块才有精确成熟时刻
const watchlistPollNextAt = new Map();
const watchlistPollRipeAt = new Map();
const watchlistNames = new Map();
let watchlistPollLoopArmed = false;
const WATCHLIST_POLL_TICK_MS = 3_000;
// 普通重点巡田只负责更新成熟墙钟/施肥基线，不关心对方日常收菜和重种。
// 未知或无作物保持 5-8 分钟；已知进入 122 分钟观察范围收紧到 45-75 秒。
// 不再因施肥信号另起秒级追踪。
// 2026-09-23 驻留推送通道实测存活（150-250ms 级到达）：在线/施肥发现交给
// LandsNotify 推送（lands_push 证据自动收紧到 45-75s），常态巡田只负责
// 成熟墙钟刷新与驻留状态续期，降回 10-15 分钟。
const WATCHLIST_POLL_IDLE_MIN_MS = 10 * 60_000;
const WATCHLIST_POLL_IDLE_MAX_MS = 15 * 60_000;
// 好友在线快档（at_home 命中）：1 秒内感知农场变化
const WATCHLIST_POLL_ONLINE_MIN_MS = 700;
const WATCHLIST_POLL_ONLINE_MAX_MS = 1_000;
let lastRipeRefreshAt = 0;
const RIPE_REFRESH_MIN_MS = 30_000;
// 自己成熟前给收获请求预留通道，新的好友扫描/进门不得占用这段窗口。
const OWN_HARVEST_RESERVE_MS = 10_000;

const BAD_FAILURE_LIMIT = 3;
// 成熟前多久开始布控（到点走快路径抢收）
const DUE_PREARM_MS = 10_000;
// 重点监控好友提前更久布控
const DUE_PREARM_WATCHLIST_MS = 60_000;
const WATCHLIST_WAKE_BEFORE_MS = DUE_PREARM_WATCHLIST_MS;
// 成熟后保留短时直接抢收重试；超过宽限的旧墙钟不再永久占住调度器。
const STEAL_OVERDUE_GRACE_MS = 90_000;
// 化肥一次最多催熟约 2 小时：重点监控好友在成熟前进入低频观察范围。
// 窗口分钟数可按账号配置（friendQuietHours.watchlistWakeBeforeMinutes，默认 122）

/** 重点监控好友当前生效的低频观察范围毫秒数（面板可配，默认 122 分钟） */
function getWatchlistWakeBeforeMs() { return DUE_PREARM_WATCHLIST_MS; }

function nextWatchlistPollDelayMs(remainMs, options = {}) {
  const remain = Number(remainMs) || 0;
  const randomDelay = typeof options.randomDelay === 'function' ? options.randomDelay : gaussianInt;
  // Verified online and activity paths remain independent of maturity distance.
  if (options.onlineNow) return randomDelay(WATCHLIST_POLL_ONLINE_MIN_MS, WATCHLIST_POLL_ONLINE_MAX_MS);
  const baseline = randomDelay(WATCHLIST_POLL_IDLE_MIN_MS, WATCHLIST_POLL_IDLE_MAX_MS);
  if (remain <= DUE_PREARM_WATCHLIST_MS) return baseline; // exact deadline is handled by PREARM
  return Math.max(WATCHLIST_POLL_TICK_MS, Math.min(baseline, remain - DUE_PREARM_WATCHLIST_MS));
}

function isWatchlistObservationWindow(remainMs) {
  const remain = Number(remainMs) || 0;
  return remain > 0 && remain <= getWatchlistWakeBeforeMs();
}

// ===== 重点名单失效暂停（2026-10-07 陈旧名单治理）=====
// 根因：名单里的好友已被对方删除后，普通基线巡田每次 Enter 都收到服务端
// 业务错误 1002002（不是好友），结果 {entered:false} 被当作普通失败无限
// 重排 10-15 分钟基线（实测一天约百次浪费请求，并连带治理降速）。
// 治理：真实 Enter 的严格业务拒绝（isServerBusinessError + 严格十进制码）
// 连续 3 次后，只暂停该目标的普通基线巡田；在线/活跃/观察窗/HOT/PREARM/
// 成熟到点/手动操作等豁免通道照常进门。真实 Enter 成功即自然恢复；恢复/
// 移除由用户意图（opSeq 单调代次）驱动。暂停/恢复的边界全部用代次判断，
// 旧代次结果与旧意图不得改写新状态。
const WATCHLIST_STALE_ENTER_LIMIT = 3;
const WATCHLIST_STALE_ENTER_CODE = 1002002;
// gid -> { trailingFailures, paused, pausedAt, appliedIntentOpSeq }
const watchlistPauseRows = new Map();
// gid -> 单调代次：结果/意图交错时判定谁更新（行删除后代次保留，
// remove-re-add 的在途旧 Enter 结果因此不得污染新名单状态）
const watchlistEntryEpochs = new Map();
let watchlistConsumedOpSeq = 0;
let watchlistStateSeeded = false;
// 上次成功推送的主进程镜像内容（内容不变不重推；发送失败置空待重试）
let lastWatchlistStatePush = '';

function nextWatchlistEntryEpoch(gid) {
  const id = toNum(gid);
  if (!id) return 0;
  const next = (watchlistEntryEpochs.get(id) || 0) + 1;
  watchlistEntryEpochs.set(id, next);
  return next;
}

function ensureWatchlistPauseRow(gid) {
  const id = toNum(gid);
  let row = watchlistPauseRows.get(id);
  if (!row) {
    row = { trailingFailures: 0, paused: false, pausedAt: 0, appliedIntentOpSeq: 0 };
    watchlistPauseRows.set(id, row);
  }
  return row;
}

/**
 * 真实 Enter 发起登记（friend-visit 进门边界调用）：仅重点名单目标返回
 * { gid, epoch }，其余返回 null（结果回填为 no-op）。每次真实 Enter 都取
 * 新代次；迟到旧结果因代次不匹配被丢弃。
 */
function noteWatchlistEnterAttempt(gid) {
  const id = toNum(gid);
  if (!id || !isPriorityGid(id)) return null;
  return { gid: id, epoch: nextWatchlistEntryEpoch(id) };
}

/** 真实 Enter 成功：好友关系仍存活，尾随计数与暂停一并清除（自然恢复）。 */
function applyWatchlistEnterSuccess(attempt) {
  if (!attempt) return;
  const id = toNum(attempt.gid);
  if (!id || toNum(attempt.epoch) !== watchlistEntryEpochs.get(id)) return;
  const row = watchlistPauseRows.get(id);
  if (!row || (row.trailingFailures === 0 && !row.paused)) return;
  row.trailingFailures = 0;
  row.paused = false;
  row.pausedAt = 0;
  pushWatchlistStateToMaster();
}

/** 真实 Enter 失败：只有严格双条件（业务错误 + 1002002）累计尾随次数。 */
function applyWatchlistEnterError(attempt, err) {
  if (!attempt) return;
  const id = toNum(attempt.gid);
  if (!id || toNum(attempt.epoch) !== watchlistEntryEpochs.get(id)) return;
  const info = classifyPrecheckFailure(err);
  if (!(info.category === 'business' && info.code === WATCHLIST_STALE_ENTER_CODE)) {
    // 其它真实结局（超时/传输/其他业务码）：计数清零；已暂停的保持暂停
    //（恢复只能来自真实成功或用户意图），只重排不重复告警。
    const row = watchlistPauseRows.get(id);
    if (row && row.trailingFailures > 0) {
      row.trailingFailures = 0;
      pushWatchlistStateToMaster();
    }
    return;
  }
  const row = ensureWatchlistPauseRow(id);
  row.trailingFailures += 1;
  if (!row.paused && row.trailingFailures >= WATCHLIST_STALE_ENTER_LIMIT) {
    row.paused = true;
    row.pausedAt = Date.now();
    log('好友',
      `重点好友连续 ${WATCHLIST_STALE_ENTER_LIMIT} 次进门被拒（不是好友），暂停其普通基线巡田`,
      {
        module: 'friend',
        event: 'watchlist_stale_paused',
        friendGid: id,
        result: 'paused',
        trailingFailures: row.trailingFailures,
      });
  }
  pushWatchlistStateToMaster();
}

/**
 * 暂停门：只拦"普通基线巡田"这一档。在线（1s 档）、活跃证据（45-75s 档）、
 * 自然成熟窗口（PREARM + 成熟到点）任一命中即放行。
 * evidence 由调用方计算传入，便于测试注入。
 */
function isWatchlistBaselinePaused(gid, now, remainMs, evidence = {}) {
  const id = toNum(gid);
  const row = id ? watchlistPauseRows.get(id) : null;
  if (!row || !row.paused) return false;
  if (evidence.onlineNow) return false;
  if (isWatchlistObservationWindow(remainMs)) return false;
  return true;
}

/** 当前暂停状态快照（Worker 内权威视图；镜像与面板读取共用此形状）。 */
function getWatchlistStateSnapshot() {
  const rows = {};
  for (const [gid, row] of watchlistPauseRows.entries()) {
    rows[gid] = {
      trailingFailures: row.trailingFailures,
      paused: row.paused,
      pausedAt: row.pausedAt,
      appliedIntentOpSeq: row.appliedIntentOpSeq,
    };
  }
  return { version: 1, consumedOpSeq: watchlistConsumedOpSeq, rows };
}

/**
 * 状态镜像推送：内容不变不重推（全表推送仅在真实变更时发生）；发送失败
 * 置空已推标记，下一次状态变更自动重试。磁盘写失败由主进程分支兜底，
 * Worker 业务路径绝不等待落盘。
 */
function pushWatchlistStateToMaster() {
  try {
    const state = getWatchlistStateSnapshot();
    const serialized = JSON.stringify(state);
    if (serialized === lastWatchlistStatePush) return;
    const sent = postToMaster({
      type: 'watchlist_state_sync',
      accountId: process.env.FARM_ACCOUNT_ID || '',
      state,
    });
    lastWatchlistStatePush = sent ? serialized : '';
  } catch { /* 推送失败不影响业务路径；下次变更重试 */ }
}

/**
 * 启动镜像播种（Worker 账号上下文确定后调用一次）：恢复暂停语义与已消费
 * 意图版本。镜像缺失/损坏按空状态启动——不阻塞登录，配置侧意图照常由
 * reconcileWatchlistIntents 消费。诚实边界：镜像只保证"最后一次已推送
 * 状态"，版本号相等的自然恢复若推送丢失，重启后旧暂停如实重现（豁免
 * 通道照常可用，用户可在管理块手动恢复）。
 */
function seedWatchlistStateFromMirror(state) {
  if (watchlistStateSeeded) return getWatchlistStateSnapshot();
  watchlistStateSeeded = true;
  const data = state && typeof state === 'object' ? state : null;
  if (!data) return getWatchlistStateSnapshot();
  for (const [rawGid, rawRow] of Object.entries(data.rows && typeof data.rows === 'object' ? data.rows : {})) {
    const gid = toNum(rawGid);
    const row = rawRow && typeof rawRow === 'object' ? rawRow : null;
    if (!gid || !row) continue;
    const restored = ensureWatchlistPauseRow(gid);
    restored.trailingFailures = Math.max(0,
      Math.min(WATCHLIST_STALE_ENTER_LIMIT - 1, toNum(row.trailingFailures) || 0));
    restored.paused = row.paused === true;
    restored.pausedAt = toNum(row.pausedAt) || 0;
    restored.appliedIntentOpSeq = Math.max(0, toNum(row.appliedIntentOpSeq) || 0);
  }
  watchlistConsumedOpSeq = Math.max(0, toNum(data.consumedOpSeq) || 0);
  lastWatchlistStatePush = '';
  return getWatchlistStateSnapshot();
}

/** 应用单条用户意图：只有更新的 opSeq 生效；重复消费幂等；旧意图不可回退。 */
function applyWatchlistIntent(gid, opSeq) {
  const id = toNum(gid);
  const seq = toNum(opSeq) || 0;
  if (!id || seq <= 0) return false;
  const row = ensureWatchlistPauseRow(id);
  if (seq <= row.appliedIntentOpSeq) return false;
  // 代次前移：意图生效前在途的旧 Enter 结果不得改写恢复后的新状态
  nextWatchlistEntryEpoch(id);
  row.trailingFailures = 0;
  row.paused = false;
  row.pausedAt = 0;
  row.appliedIntentOpSeq = seq;
  return true;
}

/**
 * 配置侧意图 reconcile（Worker applyRuntimeConfig 完成配置应用后调用）：
 * 逐条应用 watchlistResetMeta.intents，全部应用完成后才推进整体已消费
 * 版本；名单里已不存在的目标行清掉（remove-re-add 不继承旧暂停状态）。
 */
function reconcileWatchlistIntents() {
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const meta = getWatchlistResetMeta(accountId);
  if (!meta) return;
  let changed = false;
  for (const [rawGid, seq] of Object.entries((meta && meta.intents) || {})) {
    if (applyWatchlistIntent(rawGid, seq)) changed = true;
  }
  const configured = new Set(getWatchlistFriendGids(accountId).map(toNum));
  for (const gid of [...watchlistPauseRows.keys()]) {
    if (!configured.has(gid)) {
      watchlistPauseRows.delete(gid);
      nextWatchlistEntryEpoch(gid);
      changed = true;
    }
  }
  const opSeq = toNum(meta.opSeq) || 0;
  if (opSeq > watchlistConsumedOpSeq) {
    watchlistConsumedOpSeq = opSeq;
    changed = true;
  }
  if (changed) pushWatchlistStateToMaster();
}

/** 仅测试用：重置暂停状态机（生产路径不调用）。 */
function resetWatchlistPauseStateForTests() {
  watchlistPauseRows.clear();
  watchlistEntryEpochs.clear();
  watchlistConsumedOpSeq = 0;
  watchlistStateSeeded = false;
  lastWatchlistStatePush = '';
}

/**
 * 实际尝试完成后安排下一次重点巡田时刻（三种结果共用）。
 * 异常期只放慢未知/窗口外的普通基线巡检：基线间隔之上追加额外等待；
 * 观察窗内与在线或自然成熟窗口 不加额外等待，保持原有节奏。
 */
function scheduleWatchlistPollNext(gid, now, remainMs, slowdown) {
  const onlineNow = isFriendOnlineEvidence(gid, now);
  const baselineDelay = nextWatchlistPollDelayMs(remainMs, {
    activityEvidence: isFriendActiveEvidence(gid, now),
    onlineNow,
  });
  const inObservationWindow = isWatchlistObservationWindow(remainMs);
  if (slowdown && slowdown.active && !onlineNow && !inObservationWindow) {
    const floorMs = Math.max(30_000, Number(slowdown.recommendedDelayMs) || 90_000);
    return now + baselineDelay + gaussianInt(floorMs, Math.floor(floorMs * 1.5));
  }
  return now + baselineDelay;
}

function recomputeFriendSummaryClocks(now = Date.now()) {
  const watchlistSet = new Set(getWatchlistFriendGids(process.env.FARM_ACCOUNT_ID || '').map(toNum));
  let allMin = 0;
  let watchlistMin = 0;
  for (const [gid, dueAt] of [...friendSummaryDueByGid.entries()]) {
    const activeDue = cachedDueWithinGrace(dueAt, now, STEAL_OVERDUE_GRACE_MS);
    if (!activeDue) {
      friendSummaryDueByGid.delete(gid);
      continue;
    }
    allMin = allMin ? Math.min(allMin, activeDue) : activeDue;
    if (watchlistSet.has(gid)) {
      watchlistMin = watchlistMin ? Math.min(watchlistMin, activeDue) : activeDue;
    }
  }
  nextFriendStealDueAtMs = allMin;
  nextWatchlistStealDueAtMs = watchlistMin;
}

function applyStealVisitResult(gid, result, visitedAt = Date.now(), meta = null) {
  const id = toNum(gid);
  if (!id || !result || !result.entered) return;
  if (Number.isSafeInteger(meta?.lifecycleSeq) && meta.lifecycleSeq !== friendReadLifecycleSeq) return;

  const ripeAt = Number(result.ripeAtMs) || 0;
  if (result.stealSettled && !result.retryNeeded) {
    const summary = summaryDueActionCache.get(id);
    settledStealSummaries.set(id, { checkedAt: visitedAt,
      until: visitedAt + stealRediscoveryDelayMs(undefined, CONFIG.stealRediscoveryMinutes),
      nextAt: ripeAt > visitedAt ? ripeAt : 0, count: summary?.count, fruit: summary?.fruit });
  }
  if (result.retryNeeded === true) {
    // 已进门但 Harvest 失败：建立一个当前到期点交给短退避链继续抢，
    // 不删除 PREARM/重点好友缓存；90s 总宽限仍负责最终收敛。
    friendSummaryDueByGid.set(id, visitedAt);
    recomputeFriendSummaryClocks(visitedAt);
    settleSummaryDueActionCacheAfterVisit(id, result, visitedAt, meta);
    return;
  }
  if (ripeAt > visitedAt) friendSummaryDueByGid.set(id, ripeAt);
  else friendSummaryDueByGid.delete(id);
  recomputeFriendSummaryClocks(visitedAt);
  settleSummaryDueActionCacheAfterVisit(id, result, visitedAt, meta);

  const configured = getWatchlistFriendGids(process.env.FARM_ACCOUNT_ID || '')
    .some((configuredGid) => toNum(configuredGid) === id);
  if (!configured && !watchlistPollRipeAt.has(id)) return;
  if (ripeAt > visitedAt) {
    watchlistPollRipeAt.set(id, ripeAt);
    watchlistPollNextAt.set(id, visitedAt + nextWatchlistPollDelayMs(ripeAt - visitedAt));
  } else {
    // 成熟后已进门确认：无论成功偷到还是已经被别人抢走，都清掉旧成熟墙钟。
    watchlistPollRipeAt.delete(id);
    watchlistWindowAnnounced.delete(id);
    watchlistPollNextAt.set(id, visitedAt + nextWatchlistPollDelayMs(0));
  }
}

/**
 * 新增动作缓存的访问结算（守卫仅覆盖本轮新增状态，不改既有结构语义）：
 * 未携带发起代次视为当前代；旧代次的迟到访问结果不更新新代缓存。
 * retryNeeded 保留原证据的绝对截止，不续期；确认未来成熟 →
 * 更新墙钟；已熟清账（偷到/被抢都清）。
 */
function settleSummaryDueActionCacheAfterVisit(id, result, visitedAt, meta) {
  const seq = meta && Number.isSafeInteger(meta.lifecycleSeq)
    ? meta.lifecycleSeq
    : friendReadLifecycleSeq;
  if (seq !== friendReadLifecycleSeq) return;
  const entry = summaryDueActionCache.get(id);
  if (!entry) return;
  if (result && result.retryNeeded === true) return;
  const ripeAt = Number(result && result.ripeAtMs) || 0;
  if (ripeAt > visitedAt) {
    summaryDueActionCache.set(id, { ...entry, dueAt: ripeAt, stealableSince: 0 });
  } else {
    summaryDueActionCache.delete(id);
  }
}

// ===== Helpers =====

function isTransientNetworkError(err) {
  const msg = String((err && err.message) || '');
  if (!msg) return false;
  return [
    '连接未打开',
    '请求超时',
    '请求已中断',
    '连接关闭',
    '发送失败',
    '请求队列已满',
  ].some(kw => msg.includes(kw));
}

function clearFriendsListCache() {
  setFriendsListCache(null);
}

async function bootstrapFriendDogInfoCacheIfNeeded() {
  if (dogInfoBootstrapAttempted) return;
  if (Date.now() < dogInfoBootstrapReadyAt) return;

  const accountId = process.env.FARM_ACCOUNT_ID || '';
  if (!accountId) return;
  if (!isAutomationOn('friend') || !isConnected()) return;

  const dogInfoCache = readFriendDogInfoCache(accountId);
  if (dogInfoCache && Object.keys(dogInfoCache).length > 0) return;

  dogInfoBootstrapAttempted = true;
  try {
    log('好友', '护主犬缓存为空，上号稳定后自动获取一次好友狗信息', {
      module: 'friend',
      event: '自动获取好友狗信息',
      source: 'friend_loop_bootstrap',
    });
    await fetchFriendsDogInfo();
  } catch (err) {
    logWarn('好友', `自动获取好友狗信息失败: ${err.message}`);
  }
}

function setFriendBadPause(retryDate) {
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const managed = Boolean(process.send || parentPort || process.env.FARM_WORKER === '1'
    || process.env.FARM_SESSION_BUSINESS === '1');
  const patch = { friendBadRetryDate: retryDate };
  // Keep the account's pause durable even when the session host has no manager.
  saveFriendBadRetryDate(retryDate, accountId);
  applyConfigSnapshot(patch, { accountId, persist: !managed });
  if (!managed || process.connected === false) return;
  const message = { type: 'automation_patch', patch };
  if (typeof process.send === 'function') {
    try { process.send(message, () => {}); } catch { /* The date is already saved for this account. */ }
  } else {
    postToMaster(message);
  }
}

function resetBadFailureCount() {
  consecutiveBadFailureCount = 0;
}

function getLocalDateKey(offsetDays = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function pauseFriendBadUntilTomorrow(reason) {
  const retryDate = getLocalDateKey(1);
  setFriendBadPause(retryDate);
  resetBadFailureCount();
  log('好友', `捣乱连续失败 ${BAD_FAILURE_LIMIT} 次，已暂停至 ${retryDate} 再尝试。最后错误: ${reason || '未知'}`, {
    module: 'friend',
    event: '自动暂停捣乱',
    result: 'paused',
    failureCount: BAD_FAILURE_LIMIT,
    retryDate,
    reason,
  });
}

function isFriendBadPaused() {
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const retryDate = getFriendBadRetryDate(accountId);
  if (!retryDate) return false;
  if (getLocalDateKey() < retryDate) return true;

  setFriendBadPause('');
  resetBadFailureCount();
  return false;
}

function recordBadFailure(reason, context = {}) {
  consecutiveBadFailureCount += 1;
  log('好友', `捣乱失败 ${consecutiveBadFailureCount}/${BAD_FAILURE_LIMIT}: ${reason || '未知错误'}`, {
    module: 'friend',
    event: '捣乱失败计数',
    result: 'error',
    failureCount: consecutiveBadFailureCount,
    failureLimit: BAD_FAILURE_LIMIT,
    reason,
    ...context,
  });

  if (consecutiveBadFailureCount >= BAD_FAILURE_LIMIT) {
    pauseFriendBadUntilTomorrow(reason);
    return true;
  }

  return false;
}

function isIgnorableBadFailureMessage(message) {
  const text = String(message || '');
  if (!text) return true;
  return [
    '??',
    'No target',
    '?????',
    '1001046',
    'used up',
    'no target',
    '没有可捣乱土地',
    '捣乱失败或今日次数已用完',
    '今日次数已用完',
    '次数已用完',
    '已经放过',
    '来晚一步',
  ].some(kw => text.includes(kw));
}

function trackBadVisitResult(result, target, context = {}) {
  const count = Number(
    result && (
      result.count
      || (Number(result.bugCount || 0) + Number(result.weedCount || 0))
    ) || 0
  );
  if (count > 0) {
    resetBadFailureCount();
    return false;
  }

  const message = String(result && result.message || '').trim();
  if (isIgnorableBadFailureMessage(message)) return false;

  return recordBadFailure(message, {
    friendName: target && target.name,
    friendGid: target && target.gid,
    ...context,
  });
}

// A maturity notification uses the normal roster and visit lock; it cannot add a friend.
async function visitLinkedFarm(target, userState, accountId, roundSeq, owner) {
  const eligible = () => roundSeq === friendReadLifecycleSeq && target.current()
    && isAutomationOn('friend') && isAutomationOn('friend_steal') && isConnected()
    && !inFriendQuietHours() && getPauseRemainMs(accountId) <= 0 && !getBreakerState().active
    && !ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS) && !getFriendBlacklist(accountId).includes(target.gid);
  if (!eligible() || isSummaryReadBlocked()) return false;
  const roster = await getAllFriends(false, observation => settleSummaryReadGate(roundSeq, observation));
  const friend = extractReplyFriends(roster).find(row => toNum(row.gid) === target.gid);
  if (!friend || !eligible()) return false;
  owner.phase = 'visit';
  const tally = { steal: 0 };
  await visitFriendForSteal({ gid: target.gid, name: friend.remark || friend.name }, tally,
    userState.gid, accountId, { linkedTarget: { ...target, current: eligible } });
  return tally.steal > 0;
}

// ===== Main friend check routine =====

/**
 * Main friend check routine: visits friends to steal, help, and/or put weeds/bugs.
 * Called by the loop or triggered externally.
 */
async function checkFriends(options = {}) {
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  if (getPauseRemainMs(accountId) > 0) return false;
  const roundSeq = friendReadLifecycleSeq;
  const userState = getUserState();
  if (!isAutomationOn('friend') || !isConnected()) return false;

  const onlyHelp = options.onlyHelp || false;
  const defer = until => { options.onDeferred?.(until); return false; };
  const onlySteal = options.onlySteal || false;
  const onlyBad = options.onlyBad || false;
  const ignoreExpLimit = options.ignoreExpLimit || false;
  // 哨兵预进门会话（{ gid, enteredAt, enterReply, epochAtSend }）：目标已提前
  // Enter 驻留，偷取时复用 Enter 回复跳过重复 Enter，直接分析+偷；
  // epochAtSend 透传发起代次（该次 Enter 的记账已在预进门处完成）。
  const preEnter = options.preEnter && Number(options.preEnter.gid) > 0
    ? {
        gid: Number(options.preEnter.gid),
        enteredAt: Number(options.preEnter.enteredAt) || 0,
        enterReply: options.preEnter.enterReply || null,
        epochAtSend: Number(options.preEnter.epochAtSend) || 0,
      }
    : null;

  if (ownHarvestIsDue() || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) return defer();
  await bootstrapFriendDogInfoCacheIfNeeded();
  if (roundSeq !== friendReadLifecycleSeq) return false;
  if (ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) return defer();
  if (getPauseRemainMs(accountId) > 0) return false;

  const helpEnabled = !!isAutomationOn('friend_help');
  const stealEnabled = !!isAutomationOn('friend_steal');
  const badEnabled = !!isAutomationOn('friend_bad');

  const doHelp = onlyHelp ? true : (onlySteal || onlyBad ? false : helpEnabled);
  const doSteal = onlySteal ? true : (onlyHelp || onlyBad ? false : stealEnabled);
  const doBad = onlyBad ? true : (onlyHelp || onlySteal ? false : badEnabled);

  const shouldRun = doHelp || doSteal || doBad;

  // 与在线捣乱调度互斥：对方在途进门时全量巡查让出（防同时 Enter 串农场）。
  // 惰性 require 规避循环依赖，但不吞异常——函数缺失必须当场暴露。
  if (!userState.gid || !shouldRun) return false;
  if (isCheckingFriends) return defer();
  if (require('./friend-auto-bad').isAutoBadRunning()) return defer();
  // 每日静默已由入口的统一暂停门覆盖；此处保持帮助/捣乱的独立复查。
  if (inFriendQuietHours() && !doSteal) return false;

  // 权威读取代次：本轮摘要读取/访问结算/警告聚合都以它为所有者令牌
  const placeholderOwner = { seq: roundSeq, phase: 'summary' };
  let summaryObservation = null;
  let summaryReadPending = false;
  checkingPlaceholder = placeholderOwner;
  isCheckingFriends = true;
  checkDailyReset();

  try {
    if (options.linkedTarget) {
      return await visitLinkedFarm(options.linkedTarget, userState, accountId, roundSeq, placeholderOwner);
    }
    // 抢收快路径：有到点的盯梢目标（临近成熟/催熟）→ 跳过好友列表刷新直接进门，
    // 省掉一次全量 getAllFriends 往返，抢的是这几百毫秒
    if (onlySteal) {
      const fastBlacklist = new Set(getFriendBlacklist(accountId));
      const dueWatches = getDueWatchFriends().filter((w) =>
        w.gid && w.gid !== userState.gid && !fastBlacklist.has(w.gid)
      );
      if (dueWatches.length > 0) {
        placeholderOwner.phase = 'visit';
        const tally = { steal: 0, water: 0, weed: 0, bug: 0, putBug: 0, putWeed: 0 };
        let visited = 0;
        for (const target of dueWatches) {
          if (roundSeq !== friendReadLifecycleSeq || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
          if (getPauseRemainMs(accountId) > 0) break;
          const targetPreEnter = preEnter && Number(preEnter.gid) === Number(target.gid)
            ? preEnter
            : null;
          let result = null;
          try {
            visited++;
            result = await visitFriendForSteal(target, tally, userState.gid, accountId, { preEnter: targetPreEnter });
          } catch { }
          applyStealVisitResult(target.gid, result, Date.now(), { lifecycleSeq: roundSeq });
          if (roundSeq !== friendReadLifecycleSeq) return false;
          if (result?.stealSettled && options.onNextFriendDue
            && getDueWatchFriends().some(watch => watch.gid !== target.gid && !fastBlacklist.has(watch.gid))) {
            options.onNextFriendDue();
          }
          if (ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
          await randomDelay(40, 120);
        }
        if (roundSeq === friendReadLifecycleSeq && tally.steal > 0) {
          try { await sellAllFruits(); } catch { }
          log('好友', `抢收快路径 → 偷${tally.steal}`, {
            module: 'friend',
            event: '好友巡查循环',
            result: 'ok',
            visited,
            summary: [`偷${tally.steal}`],
          });
        }
        return true;
      }
    }

    // ---- 目标动作缓存派发（先于摘要读取，不受读取门约束）----
    // 统一 tick 因过期旧 due 反复进入时，摘要读取被门拦住，但缓存里
    // 真正到点的目标（摘要墙钟/可偷取证/精确墙钟快照）仍立即经既有
    // visitFriendForSteal 派发，零新增前置等待；同轮与摘要目标去重。
    let dispatchedGids = new Set();
    if (doSteal) {
      const dueCacheTargets = collectDueCacheStealTargets({
        myGid: userState.gid,
        blacklist: new Set(getFriendBlacklist(accountId)),
      });
      if (dueCacheTargets.length > 0) {
        const { tally: cacheTally, dispatched } = await dispatchDueCacheStealTargets(
          dueCacheTargets,
          { myGid: userState.gid, preEnter, seq: roundSeq, owner: placeholderOwner }
        );
        dispatchedGids = dispatched;
        if (cacheTally.steal > 0) {
          log('好友', `缓存到点派发 → 偷${cacheTally.steal}`, {
            module: 'friend',
            event: '好友巡查循环',
            result: 'ok',
            visited: dispatchedGids.size,
            summary: [`偷${cacheTally.steal}`],
          });
        }
      }
    }
    if (roundSeq !== friendReadLifecycleSeq) return false;
    if (checkingPlaceholder === placeholderOwner) placeholderOwner.phase = 'summary';

    // ---- 摘要读取（两个入口共享读取门；跳过不延期、不刷新成功时间）----
    if (isSummaryReadBlocked() && onlyHelp) return defer(summaryReadGate.blockedUntil);
    if (getPauseRemainMs(accountId) > 0 || isSummaryReadBlocked()) {
      return dispatchedGids.size > 0;
    }
    summaryReadPending = true;
    const allFriendsReply = await getAllFriends(false, (observation) => {
      summaryObservation = observation;
      settleSummaryReadGate(roundSeq, observation);
    }, undefined, { paged: true });
    summaryReadPending = false;
    if (roundSeq !== friendReadLifecycleSeq) {
      // 迟到旧代响应：不派发动作、不写新代状态（既有结构保持原语义）
      return dispatchedGids.size > 0;
    }
    const summaryPartial = !!(summaryObservation && summaryObservation.partial);
    const rawFriends = extractReplyFriends(allFriendsReply);

    if (rawFriends.length === 0) {
      if (!summaryPartial || summaryObservation?.completeGids) applyStealScheduleFromFriends(rawFriends, {
        partial: summaryPartial, completeGids: summaryObservation?.completeGids,
        myGid: userState.gid,
        blacklist: new Set(getFriendBlacklist(accountId)),
        lifecycleSeq: roundSeq,
      });
      if (!summaryPartial) log('好友', '没有好友', {
        module: 'friend',
        event: '好友扫描',
        result: 'empty',
      });
      return false;
    }

    const blacklist = new Set(getFriendBlacklist(accountId));
    const watchlistSet = new Set(getWatchlistFriendGids(accountId));
    const dogInfoCache = readFriendDogInfoCache(accountId);
    const guardDogGidSet = dogInfoCache
      ? new Set(Object.keys(dogInfoCache).map(Number))
      : new Set();
    const expLimitEnabled = !!isAutomationOn('friend_help_exp_limit');
    const helpExpReached = expLimitEnabled && !getCanGetHelpExp();

    // ---- Build target lists ----
    const stealTargets = [];
    const helpTargets = [];
    const visitedGids = new Set();

    applyStealScheduleFromFriends(rawFriends, {
      myGid: userState.gid,
      blacklist,
      partial: summaryPartial, completeGids: summaryObservation?.completeGids,
      lifecycleSeq: roundSeq,
    });
    const currentStealDueAt = getNextStealDueAtMs();
    if (doHelp && !doSteal && stealEnabled && currentStealDueAt > 0 && currentStealDueAt <= Date.now() && stealIsDue()) {
      defer();
      return true;
    }

    // Steal targets: friends with stealable crops
    if (doSteal) {
      for (const friend of rawFriends) {
        const gid = toNum(friend.gid);
        if (gid === userState.gid) continue;
        if (visitedGids.has(gid)) continue;
        if (blacklist.has(gid)) continue;
        // 同轮缓存派发已访问过的目标不再重复进门偷取
        if (dispatchedGids.has(gid)) continue;

        const name = friend.remark || friend.name || `GID:${gid}`;
        const stealNum = summaryDueActionCache.get(gid)?.count || 0;
        const level = toNum(friend.level);

        if (stealNum > 0) {
          stealTargets.push({ gid, name, stealNum, level });
        }
        visitedGids.add(gid);
      }
      const stealGids = new Set(stealTargets.map(item => item.gid));
      for (const watch of getDueWatchFriends()) {
        if (!watch.gid || watch.gid === userState.gid) continue;
        if (blacklist.has(watch.gid)) {
          unwatchFriend(watch.gid);
          continue;
        }
        if (stealGids.has(watch.gid)) continue;
        if (dispatchedGids.has(watch.gid)) continue;
        stealTargets.push(watch);
        stealGids.add(watch.gid);
      }
    }

    // Help targets
    // 帮助经验到上限后完全不再进门帮忙（含护主犬），只保留好友列表刷新，降频防封
    if (doHelp && (!helpExpReached || ignoreExpLimit)) {
      for (const friend of rawFriends) {
        const gid = toNum(friend.gid);
        if (gid === userState.gid) continue;
        if (blacklist.has(gid)) continue;

        const name = friend.remark || friend.name || `GID:${gid}`;
        const plant = friend.plant;
        const dryNum = plant ? toNum(plant.dry_num) : 0;
        const weedNum = plant ? toNum(plant.weed_num) : 0;
        const insectNum = plant ? toNum(plant.insect_num) : 0;

        if (dryNum > 0 || weedNum > 0 || insectNum > 0) {
          const dogId = toNum(friend.dogId);
          const hasGuardDog = guardDogGidSet.has(gid) || dogId === 90021;
          helpTargets.push({
            gid,
            name,
            dryNum,
            weedNum,
            insectNum,
            dogId,
            hasGuardDog,
          });
        }
      }
    }

    // Sort: 重点监控好友最前，然后非盯梢目标，同级按等级降序
    stealTargets.sort((a, b) => {
      const aPriority = watchlistSet.has(a.gid);
      const bPriority = watchlistSet.has(b.gid);
      if (aPriority !== bPriority) return aPriority ? -1 : 1;
      if (!!a.watch !== !!b.watch) return a.watch ? 1 : -1;
      return b.level - a.level;
    });
    helpTargets.sort((a, b) => {
      if (a.hasGuardDog !== b.hasGuardDog) return a.hasGuardDog ? -1 : 1;
      const aTotal = a.dryNum + a.weedNum + a.insectNum;
      const bTotal = b.dryNum + b.weedNum + b.insectNum;
      return bTotal - aTotal;
    });

    // ---- Execute ----
    // 摘要读取已完成、即将进入访问阶段：此后停止不再释放本轮占位
    // （在途访问互斥保持，由本占位的 finally 按所有者令牌释放）。
    if (checkingPlaceholder === placeholderOwner) placeholderOwner.phase = 'visit';
    const tally = { steal: 0, water: 0, weed: 0, bug: 0, putBug: 0, putWeed: 0 };
    let visited = 0;

    // Steal — 好友之间只留极短间隔，不走种植那种长延迟
    if (stealTargets.length > 0 && doSteal) {
      // 好友摘要有时只给“当前可偷”，不给 ripe_time_sec。此时不会经过 PREARM，
      // 但批量 Harvest 失败后逐地回退仍是成熟竞速的正常状态竞争，先补一段短窗口，
      // 避免这些预期失败累计进异常降速阈值；请求预算和进门预算保持不变。
      require('./request-governor').setContentionMode(true, Date.now() + 60_000);
      for (const target of stealTargets) {
        if (roundSeq !== friendReadLifecycleSeq || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
        if (getPauseRemainMs(accountId) > 0) break;
        const targetPreEnter = preEnter && Number(preEnter.gid) === Number(target.gid) ? preEnter : null;
        let result = null;
        try {
          visited++;
          result = await visitFriendForSteal(target, tally, userState.gid, userState.accountId, { preEnter: targetPreEnter });
        } catch {
          // Skip individual failures
        }
        applyStealVisitResult(target.gid, result, Date.now(), { lifecycleSeq: roundSeq });
        if (roundSeq !== friendReadLifecycleSeq) return false;
        if (ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
        await randomDelay(target.watch ? 400 : 40, target.watch ? 900 : 120);
      }
    }

    // Auto-sell after stealing
    if (roundSeq !== friendReadLifecycleSeq) return false;
    if (tally.steal > 0) {
      try {
        await sellAllFruits();
      } catch {
        // Ignore sell errors
      }
    }

    // Help
    if (helpTargets.length > 0 && doHelp) {
      for (const target of helpTargets) {
        if (roundSeq !== friendReadLifecycleSeq) return false;
        if ((stealEnabled && stealIsDue()) || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) { defer(); break; }
        if (getPauseRemainMs(accountId) > 0) break;
        try {
          visited++;
          const result = await visitFriendForHelp(
            target, tally, userState.gid, userState.accountId,
            ignoreExpLimit, helpExpReached
          );
          applyStealVisitResult(target.gid, result, Date.now(), { lifecycleSeq: roundSeq });
        } catch {
          // Skip individual failures
        }
        if (roundSeq !== friendReadLifecycleSeq) return false;
        if ((stealEnabled && stealIsDue()) || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) { defer(); break; }
        await randomDelay(
          helpExpReached ? 300 : 500,
          helpExpReached ? 700 : 1000
        );
      }
    }

    // Bad (put weeds/insects)
    if (roundSeq !== friendReadLifecycleSeq) return false;
    if (doBad && getPauseRemainMs(accountId) <= 0 && !isFriendBadPaused()) {
      log('好友', '开始自动放虫放草', {
        module: 'friend',
        event: '开始自动放虫放草',
      });

      const badCandidates = [];
      const badVisited = new Set();

      for (const friend of rawFriends) {
        const gid = toNum(friend.gid);
        if (gid === userState.gid) continue;
        if (badVisited.has(gid)) continue;
        if (blacklist.has(gid)) continue;

        const name = friend.remark || friend.name || `GID:${gid}`;
        const plant = friend.plant;
        const stealNum = plant ? toNum(plant.steal_plant_num) : 0;
        const dryNum = plant ? toNum(plant.dry_num) : 0;
        const weedNum = plant ? toNum(plant.weed_num) : 0;
        const insectNum = plant ? toNum(plant.insect_num) : 0;

        // Target friends with empty farms (no crops, no issues)
        if (stealNum === 0 && dryNum === 0 && weedNum === 0 && insectNum === 0) {
          const level = toNum(friend.level);
          badCandidates.push({ gid, name, level });
        }
        badVisited.add(gid);
      }

      badCandidates.sort((a, b) => b.level - a.level);

      const topCount = Math.min(20, badCandidates.length);
      const topTargets = badCandidates.slice(0, topCount);

      if (topTargets.length > 0) {
        log('好友',
          `找到 ${badCandidates.length} 个可捣乱的好友，处理等级最高的前${topTargets.length}个`,
          {
            module: 'friend',
            event: '放虫放草好友列表',
            totalCount: badCandidates.length,
            topCount: topTargets.length,
          }
        );

        for (let i = 0; i < topTargets.length; i++) {
          if (roundSeq !== friendReadLifecycleSeq) return false;
          if (getPauseRemainMs(accountId) > 0) break;
          const target = topTargets[i];
          if (!canOperateBad()) {
            log('好友', '放虫放草次数已用完，停止执行', {
              module: 'friend',
              event: '放虫放草次数用完',
            });
            break;
          }

          try {
            visited++;
            const result = await visitFriend(target, tally, userState.gid, userState.accountId);
            applyStealVisitResult(target.gid, result, Date.now(), { lifecycleSeq: roundSeq });
            if (roundSeq !== friendReadLifecycleSeq) return false;
            if (trackBadVisitResult(result, target, { source: 'friend_check' })) {
              break;
            }
          } catch (err) {
            if (roundSeq !== friendReadLifecycleSeq) return false;
            if (recordBadFailure(err && err.message, {
              friendName: target.name,
              friendGid: target.gid,
              source: 'friend_check',
            })) {
              break;
            }
          }
          if (stealIsDue() || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
          await randomDelay(500, 1500);
        }
      }
    }

    // ---- Summary ----
    const summary = [];
    if (tally.steal > 0) summary.push(`偷${tally.steal}`);
    if (tally.weed > 0) summary.push(`除草${tally.weed}`);
    if (tally.bug > 0) summary.push(`除虫${tally.bug}`);
    if (tally.water > 0) summary.push(`浇水${tally.water}`);
    if (tally.putBug > 0) summary.push(`放虫${tally.putBug}`);
    if (tally.putWeed > 0) summary.push(`放草${tally.putWeed}`);

    if (summary.length > 0) {
      log('好友', `巡查完成 → ${summary.join('/')}`, {
        module: 'friend',
        event: '好友巡查循环',
        result: 'ok',
        visited,
        summary,
      });
    }

    return summary.length > 0;
  } catch (err) {
    // 治理拦截走固定入口聚合；重组 Error 丢失标记时按本次复合读取的结构化观测归属
    wireGovernedSummaryWarn('summary_check', err, roundSeq, summaryReadPending ? summaryObservation : null, `巡查异常: ${err.message}`);
    if (onlyHelp && roundSeq === friendReadLifecycleSeq && isSummaryReadBlocked()) return defer(summaryReadGate.blockedUntil);
    return false;
  } finally {
    // 只释放自己所有的占位：停止期间被释放（摘要阶段）或已有新读取时不重复清理
    if (checkingPlaceholder === placeholderOwner) {
      checkingPlaceholder = null;
      isCheckingFriends = false;
    }
  }
}

// ===== Friend check loop =====

async function friendCheckLoop() {
  if (externalSchedulerMode) return;
  if (!friendLoopRunning) return;

  if (ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) {
    friendScheduler.setTimeoutTask('friend_check_loop', OWN_HARVEST_RESERVE_MS, () => friendCheckLoop());
    return;
  }

  await bootstrapFriendDogInfoCacheIfNeeded();

  await checkFriends();

  if (!friendLoopRunning) return;

  const interval = Math.max(30000, CONFIG.friendCheckInterval);
  friendScheduler.setTimeoutTask('friend_check_loop', interval, () => friendCheckLoop());
}

function startFriendCheckLoop(opts = {}) {
  if (friendLoopRunning) return;

  externalSchedulerMode = !!opts.externalScheduler;
  friendLoopRunning = true;
  // 新生命周期：复位读取门/阶梯/动作缓存/警告聚合并推进权威代次
  advanceFriendReadLifecycle();
  dogInfoBootstrapAttempted = false;
  dogInfoBootstrapReadyAt = Date.now() + (2 * 60 * 1000);

  // Sync operation limits callback
  setOperationLimitsCallback(updateOperationLimits);

  // Listen for friend application events
  networkEvents.on('friendApplicationReceived', onFriendApplicationReceived);

  // 在线自动捣乱独立调度（显式名单驱动，不受 doHelp/帮助经验上限牵连），
    // 与好友巡查同生命周期启动/停止
  require('./friend-auto-bad').startAutoBadLoop();

  if (!externalSchedulerMode) {
    // Start after a 2-minute delay
    const initialDelay = 2 * 60 * 1000;
    log('好友', '好友巡查循环将在 2 分钟后启动', {
      module: 'friend',
      event: '好友巡查延迟启动',
      delayMs: initialDelay,
    });
    friendScheduler.setTimeoutTask('friend_check_loop', initialDelay, () => friendCheckLoop());
  }

  // Bootstrap: periodically check for pending applications
  friendScheduler.setTimeoutTask(
    'friend_check_bootstrap_applications',
    30 * 1000,
    () => checkAndAcceptApplications()
  );
}

function stopFriendCheckLoop() {
  friendLoopRunning = false;
  externalSchedulerMode = false;
  dogInfoBootstrapAttempted = false;
  dogInfoBootstrapReadyAt = 0;
  require('./friend-auto-bad').stopAutoBadLoop();
  watchlistPollLoopArmed = false;
  watchlistPollNextAt.clear();
  clearAllInvalidKnownFriendGidCooldown();
  networkEvents.off('friendApplicationReceived', onFriendApplicationReceived);
  friendScheduler.clearAll();
  // 摘要占位所有权：停止只释放尚处摘要读取阶段的旧占位——旧响应返回后
  // 不再派发动作；已进入访问阶段的占位不释放（在途访问互斥保持，由其
  // finally 按所有者令牌释放）。随后推进权威代次并复位新增状态。
  if (checkingPlaceholder && checkingPlaceholder.phase === 'summary') {
    checkingPlaceholder = null;
    isCheckingFriends = false;
  }
  advanceFriendReadLifecycle();
}

function refreshFriendCheckLoop(delayMs = 0) {
  if (!friendLoopRunning || externalSchedulerMode) return;
  friendScheduler.setTimeoutTask(
    'friend_check_loop',
    Math.max(0, delayMs),
    () => friendCheckLoop()
  );
}

// ===== Friend application handling =====

function deferFriendApplicationsDuringQuiet() {
  const remaining = getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '');
  if (remaining <= 0) return false;
  if (friendLoopRunning) {
    friendScheduler.setTimeoutTask('friend_check_bootstrap_applications', remaining, () => checkAndAcceptApplications());
  }
  return true;
}

function onFriendApplicationReceived(applications) {
  const names = applications
    .map(app => app.name || `GID:${toNum(app.gid)}`)
    .join(', ');
  log('申请', `收到 ${applications.length} 个好友申请: ${names}`);

  for (const app of applications) {
    log('申请',
      `申请详情: name=${app.name}, gid=${toNum(app.gid)}, level=${app.level}, levelType=${typeof app.level}`
    );
  }

  if (deferFriendApplicationsDuringQuiet()) return;
  const minLevel = getAutoAcceptFriendMinLevel();
  let toAccept = applications;

  if (minLevel > 0) {
    toAccept = applications.filter(app => {
      const level = toNum(app.level) || 0;
      const name = app.name || `GID:${toNum(app.gid)}`;
      log('申请', `${name} 等级: ${level}, 最低要求: ${minLevel}级`);
      if (level >= minLevel) return true;
      log('申请', `${name} 等级 ${level} < ${minLevel}，跳过`);
      return false;
    });
  }

  if (toAccept.length === 0) return;

  const gids = toAccept.map(app => toNum(app.gid));
  return acceptFriendsWithRetry(gids, { automatic: true });
}

async function checkAndAcceptApplications() {
  if (deferFriendApplicationsDuringQuiet()) return;
  try {
    const reply = await getApplications();
    if (deferFriendApplicationsDuringQuiet()) return;
    const apps = reply.applications || [];
    if (apps.length === 0) return;

    const names = apps
      .map(app => app.name || `GID:${toNum(app.gid)}`)
      .join(', ');
    log('申请', `发现 ${apps.length} 个待处理申请: ${names}`);

    const minLevel = getAutoAcceptFriendMinLevel();
    let toAccept = apps;

    if (minLevel > 0) {
      toAccept = apps.filter(app => {
        const level = toNum(app.level) || 0;
        const name = app.name || `GID:${toNum(app.gid)}`;
        log('申请', `${name} 等级: ${level}, 最低要求: ${minLevel}级`);
        if (level >= minLevel) return true;
        log('申请', `${name} 等级 ${level} < ${minLevel}，跳过`);
        return false;
      });
    }

    if (toAccept.length === 0) return;

    const gids = toAccept.map(app => toNum(app.gid));
    await acceptFriendsWithRetry(gids, { automatic: true });
  } catch {
    // Ignore application check errors
  }
}

async function acceptFriendsWithRetry(gids, options = {}) {
  if (options.automatic === true && deferFriendApplicationsDuringQuiet()) return;
  if (gids.length === 0) return;

  try {
    const reply = await acceptFriends(gids);
    const friends = reply.friends || [];

    if (friends.length > 0) {
      const names = friends
        .map(f => f.name || f.remark || `GID:${toNum(f.gid)}`)
        .join(', ');
      log('好友', `已同意 ${friends.length} 人: ${names}`, {
        module: 'friend', event: '自动同意好友', result: 'ok', count: friends.length,
      });

      // Sync accepted GIDs to known friends list
      const newGids = friends
        .map(f => toNum(f.gid))
        .filter(g => g > 0);

      if (newGids.length > 0) {
        const currentGids = normalizeFriendGids(getKnownFriendGids());
        const mergedGids = normalizeFriendGids([...currentGids, ...newGids]);

        if (mergedGids.length !== currentGids.length) {
          const accountId = process.env.FARM_ACCOUNT_ID || '';
          applyConfigSnapshot(
            { knownFriendGids: mergedGids },
            { persist: false, accountId }
          );

          const synced = postToMaster({
            type: 'known_friend_gids_sync',
            gids: mergedGids,
          });

          if (!synced) {
            applyConfigSnapshot(
              { knownFriendGids: mergedGids },
              { persist: true, accountId }
            );
          }

          log('申请', `已将 ${newGids.length} 人加入好友列表`, {
            module: 'friend',
            event: '好友加入列表',
            result: 'ok',
          });
        }

        // Refresh friends list cache
        clearFriendsListCache();
        if (options.automatic === true && deferFriendApplicationsDuringQuiet()) return;
        try {
          await getFriendsList(true);
          log('申请', '已刷新好友列表', {
            module: 'friend',
            event: '刷新好友列表',
            result: 'ok',
          });
        } catch (err) {
          logWarn('申请', `刷新好友列表失败: ${err.message}`);
        }
      }
    }
  } catch (err) {
    logWarn('申请', `同意失败: ${err.message}`);
  }
}

// ===== Bad on startup =====

/**
 * Run a one-time "bad" operation on startup to put weeds/insects on friends' farms.
 */
async function runBadOnceOnStartup(force = false) {
  if (getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0) return;
  if (!force && badExecutedOnStartup) return;

  const badEnabled = isAutomationOn('friend_bad');
  if (!badEnabled) return;
  if (isFriendBadPaused()) return;

  const userState = getUserState();
  if (!userState.gid) {
    log('好友', '用户未登录，无法执行放虫放草', {
      module: 'friend',
      event: '放虫放草未登录',
    });
    return;
  }

  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const label = force ? '开启自动捣乱后立即执行' : '启动时放虫放草';

  try {
    checkDailyReset();
    if (canOperateBad() && !getOperationLimits()[BAD_SHARED_OPERATION_ID]) {
      const { operation_limits: limits } = await require('./farm-api').getAllLands();
      if (getPauseRemainMs(accountId) > 0) return;
      // The farm read normally updates the cache through its registered callback.
      if (!getOperationLimits()[BAD_SHARED_OPERATION_ID]) updateOperationLimits(limits);
    }
    if (!canOperateBad()) {
      log('好友', `${label}跳过：今日放虫放草次数已用完`, {
        module: 'friend',
        event: '放虫放草次数用完',
        processedCount: 0,
      });
      return;
    }

    log('好友', `========== ${label}开始 ==========`, {
      module: 'friend',
      event: `${label}开始`,
    });
    const allFriendsReply = await getAllFriends();
    if (getPauseRemainMs(accountId) > 0) return;
    const rawFriends = extractReplyFriends(allFriendsReply);

    if (rawFriends.length === 0) {
      log('好友', '没有好友，放虫放草结束', {
        module: 'friend',
        event: '没有游戏好友',
      });
      return;
    }

    const blacklist = new Set(getFriendBlacklist(accountId));
    const badCandidates = [];
    const badVisited = new Set();

    for (const friend of rawFriends) {
      const gid = toNum(friend.gid);
      if (gid === userState.gid) continue;
      if (badVisited.has(gid)) continue;
      if (blacklist.has(gid)) continue;

      const name = friend.remark || friend.name || `GID:${gid}`;
      const plant = friend.plant;
      const stealNum = plant ? toNum(plant.steal_plant_num) : 0;
      const dryNum = plant ? toNum(plant.dry_num) : 0;
      const weedNum = plant ? toNum(plant.weed_num) : 0;
      const insectNum = plant ? toNum(plant.insect_num) : 0;

      if (stealNum === 0 && dryNum === 0 && weedNum === 0 && insectNum === 0) {
        const level = toNum(friend.level);
        badCandidates.push({ gid, name, level });
      }
      badVisited.add(gid);
    }

    badCandidates.sort((a, b) => b.level - a.level);

    const topCount = Math.min(20, badCandidates.length);
    const topTargets = badCandidates.slice(0, topCount);

    log('好友',
      `找到 ${badCandidates.length} 个可捣乱的好友，处理等级最高的前${topTargets.length}个`,
      {
        module: 'friend',
        event: '放虫放草好友列表',
        totalCount: badCandidates.length,
        topCount: topTargets.length,
      }
    );

    const tally = { steal: 0, water: 0, weed: 0, bug: 0, putBug: 0, putWeed: 0 };
    let processedCount = 0;

    for (let i = 0; i < topTargets.length; i++) {
      if (getPauseRemainMs(accountId) > 0) break;
      const target = topTargets[i];
      if (!canOperateBad()) {
        log('好友', `放虫放草次数已用完，停止执行。已处理 ${processedCount} 个好友`, {
          module: 'friend',
          event: '放虫放草次数用完',
          processedCount,
        });
        break;
      }

      log('好友',
        `${label} ${i + 1}/${topTargets.length}: ${target.name} (等级${target.level})`,
        {
          module: 'friend',
          event: '放虫放草处理好友',
          index: i + 1,
          total: topTargets.length,
          friendName: target.name,
          level: target.level,
        }
      );

      try {
        const visitSeq = friendReadLifecycleSeq;
        const result = await visitFriend(target, tally, userState.gid, accountId);
        applyStealVisitResult(target.gid, result, Date.now(), { lifecycleSeq: visitSeq });
        processedCount++;
        if (trackBadVisitResult(result, target, { source: 'startup_bad' })) {
          break;
        }
      } catch (err) {
        log('好友', `放虫放草失败: ${target.name}, 错误: ${err.message}`, {
          module: 'friend',
          event: '放虫放草失败',
          friendName: target.name,
          error: err.message,
        });
        if (recordBadFailure(err && err.message, {
          friendName: target.name,
          friendGid: target.gid,
          source: 'startup_bad',
        })) {
          break;
        }
      }
      await randomDelay(500, 1500);
    }

    if (getPauseRemainMs(accountId) <= 0) badExecutedOnStartup = true;

    const summary = [];
    if (tally.putBug > 0) summary.push(`放虫${tally.putBug}`);
    if (tally.putWeed > 0) summary.push(`放草${tally.putWeed}`);

    log('好友',
      `========== ${label}结束 ========== 处理${processedCount}人${ 
        summary.length > 0 ? ` → ${summary.join('/')}` : ''}`,
      {
        module: 'friend',
        event: `${label}结束`,
        processedCount,
        summary,
      }
    );
  } catch (err) {
    if (!isTransientNetworkError(err)) {
      logWarn('好友', `${label}异常: ${err.message}`);
    }
  }
}

// ===== Status queries =====

function isHelpExpLimitReached() {
  return getHelpAutoDisabledByLimit();
}

function isCheckingFriendsRunning() {
  return isCheckingFriends;
}

/**
 * 好友进门类任务是否在途（checkFriends 全量巡查或 watchlist 巡田单访）。
 * 供 friend-auto-bad 调度互斥：任一在途时不得再对好友 Enter。
 */
function isFriendVisitBusy() {
  return isCheckingFriends || watchlistVisitInFlight;
}

// ===== Sync friends from external GID list =====

async function syncFriendsFromGids(gids) {
  const newGids = normalizeFriendGids(gids);
  if (newGids.length === 0) return [];

  const currentGids = normalizeFriendGids(getKnownFriendGids());
  const mergedGids = normalizeFriendGids([...currentGids, ...newGids]);

  if (mergedGids.length !== currentGids.length) {
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    applyConfigSnapshot(
      { knownFriendGids: mergedGids },
      { persist: false, accountId }
    );

    const synced = postToMaster({
      type: 'known_friend_gids_sync',
      gids: mergedGids,
    });

    if (!synced) {
      applyConfigSnapshot(
        { knownFriendGids: mergedGids },
        { persist: true, accountId }
      );
    }

    log('好友',
      `批量添加 ${newGids.length} 个好友GID，当前共 ${mergedGids.length} 个`,
      {
        module: 'friend',
        event: '批量添加好友GID',
        result: 'ok',
        addedCount: newGids.length,
        totalKnownGids: mergedGids.length,
      }
    );
  }

  clearFriendsListCache();
  return await getFriendsList(true);
}

// 访客记录喂活跃证据：InteractRecords 是全协议唯一带精确 server_time 的
// 好友行为流（谁何时偷/帮/捣乱过我的农场），拉取有 60s 缓存、失败自动退避，
// 这里再按 5 分钟节流搭车摘要刷新，零额外成本。
const INTERACT_ACTIVITY_MIN_MS = 5 * 60_000;
let lastInteractActivityAt = 0;

async function pullInteractActivity(now = Date.now()) {
  if (now - lastInteractActivityAt < INTERACT_ACTIVITY_MIN_MS) return;
  lastInteractActivityAt = now;
  try {
    const records = await getInteractRecords();
    for (const record of Array.isArray(records) ? records : []) {
      const gid = toNum(record.visitorGid);
      const at = Number(record.serverTimeMs) || 0;
      if (!gid || !at || now - at > friendActivity.EVIDENCE_RETENTION_MS) continue;
      friendActivity.recordActivity(gid, at, 'interact_record',
        record.actionLabel || `action ${record.actionType}`);
    }
  } catch { /* 访客记录接口不可用时静默，下轮再试 */ }
}

async function refreshFriendRipeSchedule(options = {}) {
  const force = !!options.force;
  const now = Date.now();
  if (isCheckingFriends) return false;
  if (!force && lastRipeRefreshAt && now - lastRipeRefreshAt < RIPE_REFRESH_MIN_MS) return false;
  if (!isAutomationOn('friend') || !isConnected()) return false;
  if (ownHarvestIsDue(now) || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS, now)) return false;
  const userState = getUserState();
  if (!userState.gid) return false;
  // 非强制刷新与 checkFriends 共享同一读取门；force 保持显式单次尝试
  // 语义（不被 blockedUntil 挡），真实结果仍按同一合同结算。
  if (!force && isSummaryReadBlocked(now)) return false;

  const roundSeq = friendReadLifecycleSeq;
  const placeholderOwner = { seq: roundSeq, phase: 'summary' };
  let summaryObservation = null;
  let summaryReadPending = false;
  checkingPlaceholder = placeholderOwner;
  isCheckingFriends = true;
  try {
    summaryReadPending = true;
    const allFriendsReply = await getAllFriends(force, (observation) => {
      summaryObservation = observation;
      settleSummaryReadGate(roundSeq, observation);
    }, undefined, { paged: true });
    summaryReadPending = false;
    if (roundSeq !== friendReadLifecycleSeq) {
      // 迟到旧代响应：不写新代状态（既有结构保持原语义，由调用方另行刷新）
      return false;
    }
    const summaryPartial = !!(summaryObservation && summaryObservation.partial);
    const rawFriends = extractReplyFriends(allFriendsReply);
    lastRipeRefreshAt = Date.now();
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    applyStealScheduleFromFriends(rawFriends, {
      myGid: userState.gid,
      blacklist: new Set(getFriendBlacklist(accountId)),
      partial: summaryPartial, completeGids: summaryObservation?.completeGids,
      lifecycleSeq: roundSeq,
    });
    if (!rawFriends.length) return false;
    // gold/level/tags 只有本人操作能变：低频摘要 diff 即可感知好友刚上线，
    // 命中后 isFriendActiveEvidence 自动把重点巡田收紧到 45-75s。
    friendActivity.noteSummaryDrift(rawFriends, userState.gid);
    friendActivity.noteLastLogin(rawFriends, userState.gid);
    void pullInteractActivity();
    return true;
  } catch (err) {
    wireGovernedSummaryWarn('summary_refresh', err, roundSeq, summaryReadPending ? summaryObservation : null, `刷新成熟时刻失败: ${err.message}`);
    if (externalSchedulerMode && roundSeq === friendReadLifecycleSeq && summaryObservation?.nextPageAt) armStealWakeForWorker();
    return false;
  } finally {
    if (checkingPlaceholder === placeholderOwner) {
      checkingPlaceholder = null;
      isCheckingFriends = false;
    }
  }
}

function formatWatchlistRemain(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min}分钟`;
  return `${Math.round((min / 60) * 10) / 10}小时`;
}

function watchlistFriendStatus(friend, now) {
  const plant = friend && friend.plant;
  if (!plant) return '无作物信息';
  const stealNum = toNum(plant.steal_plant_num != null ? plant.steal_plant_num : plant.stealPlantNum);
  if (stealNum > 0) return '现在可偷';
  const dueAt = ripeDueAtMs(plant.ripe_time_sec != null ? plant.ripe_time_sec : plant.ripeTimeSec, now);
  if (!dueAt) return '暂无成熟时刻';
  return `约${formatWatchlistRemain(dueAt - now)}后成熟`;
}

/**
 * 重点监控可见性日志：配置生效报一次；重点好友进入 122 分钟盯梢窗口每茬报一次。
 */
function announceWatchlist(rawFriends, watchlistSet, { now, myGid, blacklist }) {
  const key = [...watchlistSet].map(Number).filter(Boolean).sort((a, b) => a - b).join(',');
  if (key !== lastWatchlistKey) {
    lastWatchlistKey = key;
    watchlistWindowAnnounced.clear();
    if (watchlistSet.size > 0) {
      const items = [];
      for (const gid of watchlistSet) {
        const f = (Array.isArray(rawFriends) ? rawFriends : [])
          .find(item => toNum(item && item.gid) === gid);
        const name = f ? (f.remark || f.name || `GID:${gid}`) : `GID:${gid}`;
        items.push(`${name}（${f && !blacklist.has(gid) ? watchlistFriendStatus(f, now) : '不在好友列表/已屏蔽'}）`);
      }
      log('好友', `重点监控已生效：${items.join('、')}`, {
        module: 'friend',
        event: '重点监控',
        gids: [...watchlistSet],
      });
    }
  }

  if (watchlistSet.size === 0) return;
  for (const friend of Array.isArray(rawFriends) ? rawFriends : []) {
    const gid = toNum(friend && friend.gid);
    if (!gid || gid === myGid || blacklist.has(gid) || !watchlistSet.has(gid)) continue;
    const plant = friend.plant;
    const dueAt = plant
      ? ripeDueAtMs(plant.ripe_time_sec != null ? plant.ripe_time_sec : plant.ripeTimeSec, now)
      : 0;
    const announced = watchlistWindowAnnounced.get(gid);
    if (dueAt > now && dueAt - now <= getWatchlistWakeBeforeMs()) {
      // 同一茬只报一次；成熟时刻明显变化（催熟/新一茬）重新报
      if (!announced || Math.abs(announced - dueAt) > 60_000) {
        watchlistWindowAnnounced.set(gid, dueAt);
        const name = friend.remark || friend.name || `GID:${gid}`;
        log('好友', `[重点] ${name} 距成熟约 ${formatWatchlistRemain(dueAt - now)}，进入低频观察窗口`, {
          module: 'friend',
          event: '重点低频观察窗口',
          friendGid: gid,
          friendName: name,
          dueAt,
        });
      }
    } else if (announced) {
      // 摘要没有成熟时刻 ≠ 作物没了（wx 摘要根本不带 ripe_time_sec）；
      // 只有摘要明确给出窗口外时刻、且巡田也没在跟踪时才清除，下一茬才会重新报
      if (dueAt > 0 && !watchlistPollRipeAt.has(gid)) {
        watchlistWindowAnnounced.delete(gid);
      }
    }
  }
}

/**
 * 重点监控好友主动巡田：wx 等平台的好友摘要不带 ripe_time_sec，
 * 只有进门读地块才有精确成熟时刻与施肥证据（fertLeft/nudged/matureAt）。
 * 节奏：>122 分钟、未知或无作物 5-8min 一次；≤122 分钟 45-75s 一次；
 * ≤60s 交给 PREARM 到点抢收。在线时沿既有快档处理，不再推断施肥趋势。
 * 只对重点好友生效，次数远低于帮助巡查的全列表频率。
 */
// 在线快档需要亚秒级 tick：循环重挂时取最近一个好友的到期时刻（钳在
// [500ms, 3s]），普通节奏下仍是 3s tick，不增加空转。
function watchlistPollTickDelayMs(now = Date.now()) {
  let earliest = 0;
  for (const nextAt of watchlistPollNextAt.values()) {
    if (nextAt > now && (!earliest || nextAt < earliest)) earliest = nextAt;
  }
  if (!earliest) return WATCHLIST_POLL_TICK_MS;
  return Math.min(WATCHLIST_POLL_TICK_MS, Math.max(500, earliest - now));
}

function ensureWatchlistPollLoop() {
  if (watchlistPollLoopArmed) return;
  watchlistPollLoopArmed = true;
  friendScheduler.setTimeoutTask('watchlist_poll', watchlistPollTickDelayMs(), () => watchlistPollTick());
  // 批量在场感知暂停启用（2026-09-22 实测：wx 端 BatchGetBasicInfo 回空包、
  // GetBriefInfo 直接报错；代码保留，QQ 平台验证通过后恢复）。
  // _ensurePresencePollLoop();
}

// ===== 批量在场感知（精确 trigger，2026-09-22 调研落地）=====
// BatchGetBasicInfo：一个轻量 RPC 查全部重点好友的 last_online，
// 不进农场不留痕。在线时字段消失、离线时=离线时刻——边沿即事件。
// 10 秒一拍 = 上线发现延迟 ≤10s（用户定标"极其敏感"），代价 6 次/分钟的
// 轻量 User 服务批量查询（不进农场不留痕）。
const PRESENCE_POLL_MS = 10_000;
let presencePollArmed = false;
let presenceBaselineLogged = false;

// 未挂入调度（QQ 平台验证后恢复调用点），保留调研逻辑故不删除。
// eslint-disable-next-line no-unused-vars
function _ensurePresencePollLoop() {
  if (presencePollArmed) return;
  presencePollArmed = true;
  friendScheduler.setTimeoutTask('presence_poll', PRESENCE_POLL_MS, () => presencePollTick());
}

async function presencePollTick() {
  if (!presencePollArmed) return;
  try {
    const gids = getWatchlistFriendGids(process.env.FARM_ACCOUNT_ID || '')
      .map(toNum)
      .filter(Boolean);
    if (gids.length === 0 || !isConnected()) return;
    // 批量版 wx 端回空包：退化为单查询（每重点好友一次，小列表成本相同）
    let users = [];
    try {
      users = await batchGetBasicInfo(gids);
    } catch { users = []; }
    if (users.length === 0) {
      const briefs = [];
      for (const gid of gids) {
        try { briefs.push(await briefGetBasicInfo(gid)); } catch { /* 单查失败跳过 */ }
      }
      users = briefs.filter(u => toNum(u && u.gid) > 0);
    }
    const now = Date.now();
    if (!presenceBaselineLogged && users.length === 0) {
      presenceBaselineLogged = true;
      logWarn('好友', '批量在场感知回包为空（RPC 通但无用户，检查回包字段号）', {
        module: 'friend', event: 'presence_baseline_failed', requested: gids.length,
      });
    }
    if (!presenceBaselineLogged && users.length > 0) {
      presenceBaselineLogged = true;
      const sample = users.slice(0, 3).map(u => `${toNum(u.gid)}:last_online=${toNum(u.last_online)}`).join(' ');
      log('好友', `批量在场感知基线建立：${users.length} 位好友（${sample}）`, {
        module: 'friend', event: 'presence_baseline', count: users.length,
      });
    }
    for (const user of Array.isArray(users) ? users : []) {
      const gid = toNum(user && user.gid);
      if (!gid) continue;
      const transition = friendActivity.notePresenceFromBatch(gid, toNum(user.last_online), now);
      if (transition === 'online') {
        const name = watchlistNames.get(gid) || `GID:${gid}`;
        log('好友', `[重点] ${name} 已上线（批量在场感知）`, {
          module: 'friend', event: 'presence_online', friendGid: gid, friendName: name,
        });
        recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'friend_online',
          `好友上线：${name}`);
        // 上线即刻收紧：把该好友的巡田到期时刻提到现在
        if ((watchlistPollNextAt.get(gid) || 0) > now) {
          watchlistPollNextAt.set(gid, now + gaussianInt(500, 1_500));
        }
      }
    }
  } catch (err) {
    // 一次性记录失败原因（接口名/字段不对会永远静默，必须可见）
    if (!presenceBaselineLogged) {
      presenceBaselineLogged = true;
      logWarn('好友', `批量在场感知首轮失败: ${err && err.message}`, {
        module: 'friend', event: 'presence_baseline_failed',
      });
    }
  } finally {
    if (presencePollArmed) {
      friendScheduler.setTimeoutTask('presence_poll', PRESENCE_POLL_MS, () => presencePollTick());
    }
  }
}

async function watchlistPollTick() {
  if (!watchlistPollLoopArmed) return;
  try {
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    const gids = getWatchlistFriendGids(accountId);
    const userState = getUserState();
    if (gids.length === 0 || !userState.gid || !isConnected() || !isAutomationOn('friend_steal')) {
      friendScheduler.setTimeoutTask('watchlist_poll', 30_000, () => watchlistPollTick());
      return;
    }
    // 免打扰期间不巡田
    if (getPauseRemainMs(accountId) > 0) {
      friendScheduler.setTimeoutTask('watchlist_poll', 30_000, () => watchlistPollTick());
      return;
    }
    // 不跟抢收/全量巡查/在线捣乱调度抢通道（互斥：同时 Enter 会串农场）
    if (isCheckingFriends || require('./friend-auto-bad').isAutoBadRunning()
        || stealIsDue() || stealIsImminent(1200)
        || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) {
      friendScheduler.setTimeoutTask('watchlist_poll', watchlistPollTickDelayMs(), () => watchlistPollTick());
      return;
    }
    const now = Date.now();
    const blacklist = new Set(getFriendBlacklist(accountId));
    for (const gid of gids) {
      // 只约束下一个目标，已发起的访问仍可完成。
      if (!watchlistPollLoopArmed || getPauseRemainMs(accountId) > 0) break;
      if (ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
      if (gid === userState.gid || blacklist.has(gid)) continue;
      if ((watchlistPollNextAt.get(gid) || 0) > now) continue;
      // 异常期不再在到期前反复延期（持续 slow 时每次到期都重设更晚时刻会
      // 永远不访问）：首次到期先尝试正常基线读取，实际访问仍受通信硬预算、
      // 免打扰与自己的到点收获保护；额外等待在实际尝试完成后追加。
      let knownRipeAt = Number(watchlistPollRipeAt.get(gid)) || 0;
      // 暂停门证据补齐：巡田时间表没有该目标时，回退读其自身成熟快照
      // （摘要/土地详情都会更新 fertilizer-watch 的逐目标缓存，且缓存过期
      // 判断由 getFriendRipeSnapshot 保留）。逐目标键控——其他目标的快照
      // 不能释放本目标；快照缺失/过期仍按未知处理，只影响暂停门与重排
      // 档位，不改肥料状态机与任何收益链节奏。
      if (!(knownRipeAt > 0)) {
        const ripeSnapshot = getFriendRipeSnapshot(gid, now);
        const snapshotDueAt = Number(ripeSnapshot?.dueAt) || 0;
        if (snapshotDueAt > 0) knownRipeAt = snapshotDueAt;
      }
      // 失效暂停门：该目标被暂停时只跳过普通基线巡田；在线/活跃/HOT/
      // 观察窗等豁免证据仍在时照常进门。跳过不发请求、不写健康日志
      //（未执行不得伪造 ok/failed），按基线节奏重排下一轮。
      if (isWatchlistBaselinePaused(gid, now, Math.max(0, knownRipeAt - now), {
        onlineNow: isFriendOnlineEvidence(gid, now),
        activityEvidence: isFriendActiveEvidence(gid, now),
      })) {
        watchlistPollNextAt.set(gid, scheduleWatchlistPollNext(gid, now, Math.max(0, knownRipeAt - now), getBreakerState(now)));
        continue;
      }
      const name = watchlistNames.get(gid) || `GID:${gid}`;
      const tally = { steal: 0, water: 0, weed: 0, bug: 0, putBug: 0, putWeed: 0 };
      let result = null;
      watchlistVisitInFlight = true;
      try {
        result = await visitFriendForSteal({ gid, name }, tally, userState.gid, accountId);
      } catch { } finally {
        watchlistVisitInFlight = false;
      }
      if (tally.steal > 0) {
        try { await sellAllFruits(); } catch { }
      }
      if (!watchlistPollLoopArmed) break;
      const visitedAt = Date.now();
      // 失败时仍可信的 knownRipeAt 继续决定档位：观察窗内保持 45-75s，
      // 未知/窗口外退慢档。
      let remainMs = Math.max(0, knownRipeAt - visitedAt);
      if (result && result.entered) {
        const ripeAt = Number(result.ripeAtMs) || 0;
        if (ripeAt > visitedAt) {
          remainMs = ripeAt - visitedAt;
          watchlistPollRipeAt.set(gid, ripeAt);
          // 新读到的成熟时刻立即并进偷菜唤醒，不等下一轮巡查
          armStealWakeForWorker();
          // 进入 122 分钟窗口报一次（摘要没有成熟时刻时，这是唯一的窗口日志来源）
          if (remainMs <= getWatchlistWakeBeforeMs()) {
            const announced = watchlistWindowAnnounced.get(gid);
            if (!announced || Math.abs(announced - ripeAt) > 60_000) {
              watchlistWindowAnnounced.set(gid, ripeAt);
              log('好友', `[重点] ${name} 距成熟约 ${formatWatchlistRemain(remainMs)}，进入低频观察窗口`, {
                module: 'friend',
                event: '重点低频观察窗口',
                friendGid: gid,
                friendName: name,
                dueAt: ripeAt,
              });
            }
          }
          if (remainMs <= DUE_PREARM_WATCHLIST_MS) {
            watchFriend(gid, name, { now: visitedAt, ripeAt, mode: 'prearm', reason: 'ripe_prearm' });
          }
        } else if (ripeAt > 0) {
          // 催熟典型形态：成熟时刻在本轮进门期间已经过去（ripeAt 落在读取
          // 与进门结束之间，正是施肥催熟的抢收窗口）。此刻地里站着已成熟的
          // 作物，必须立即 PREARM 重访抢收，不能退 6-8 分钟慢档等下一茬。
          watchlistPollRipeAt.delete(gid);
          watchFriend(gid, name, {
            now: visitedAt,
            ripeAt: visitedAt + 1_000,
            mode: 'prearm',
            reason: 'ripe_during_visit',
          });
          remainMs = DUE_PREARM_WATCHLIST_MS;
        } else {
          // 没有在长的作物（或刚被偷光）：退到慢档，等新一茬
          watchlistPollRipeAt.delete(gid);
          watchlistWindowAnnounced.delete(gid);
          // 不提前关闭治理器的成熟竞速宽限；让 ripeAt 后 60 秒自然过期，
          // 避免“第一轮偷完部分地块”后续抢收失败被误计入异常降速阈值。
          remainMs = 0;
        }
      }
      watchlistPollNextAt.set(gid, scheduleWatchlistPollNext(gid, visitedAt, remainMs, getBreakerState(visitedAt)));
      // 匿名巡检健康日志：仅在实际尝试后记一次，供 24h 复盘基线是否真的执行。
      log('好友', '重点巡田完成', {
        module: 'friend',
        event: 'priority_poll_health',
        result: result && result.entered ? 'ok' : 'failed',
        mode: isWatchlistObservationWindow(remainMs) ? 'observation' : 'baseline',
        nextDelayMs: watchlistPollNextAt.get(gid) - visitedAt,
      });
      if (ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)) break;
      await randomDelay(800, 1500);
    }
  } finally {
    if (watchlistPollLoopArmed) {
      friendScheduler.setTimeoutTask('watchlist_poll', watchlistPollTickDelayMs(), () => watchlistPollTick());
    }
  }
}

function applyStealScheduleFromFriends(rawFriends, { myGid, blacklist, partial = false, lifecycleSeq = null, completeGids }) {
  const now = Date.now();
  if (settledStealSummaries.size) {
    const members = !partial || completeGids ? new Set(completeGids || rawFriends.map(row => toNum(row.gid))) : null;
    for (const gid of settledStealSummaries.keys()) {
      if (blacklist.has(gid) || (members && !members.has(gid))) settledStealSummaries.delete(gid);
    }
    rawFriends = rawFriends.map(friend => effectiveStealSummary(friend, settledStealSummaries, now, CONFIG.stealRediscoveryMinutes));
  }
  lastRipeRefreshAt = now;
  const watchlistSet = new Set(getWatchlistFriendGids(process.env.FARM_ACCOUNT_ID || ''));
  setPriorityGids(watchlistSet);
  // 维护重点好友名字表 + 清掉已移出重点的巡田状态
  for (const friend of Array.isArray(rawFriends) ? rawFriends : []) {
    const gid = toNum(friend && friend.gid);
    if (gid && watchlistSet.has(gid)) {
      watchlistNames.set(gid, friend.remark || friend.name || `GID:${gid}`);
    }
  }
  for (const gid of [...watchlistPollRipeAt.keys()]) {
    if (!watchlistSet.has(gid)) {
      watchlistPollRipeAt.delete(gid);
      watchlistPollNextAt.delete(gid);
      watchlistNames.delete(gid);
    }
  }
  if (watchlistSet.size > 0) ensureWatchlistPollLoop();
  announceWatchlist(rawFriends, watchlistSet, { now, myGid, blacklist });
  noteFriendSummaries(rawFriends, { now, myGid, blacklist });
  nextFriendStealDueAtMs = computeNextStealDueAt(rawFriends, {
    now,
    myGid,
    blacklist,
    ownRipeAtMs: 0,
  });
  nextWatchlistStealDueAtMs = watchlistSet.size > 0
    ? computeNextStealDueAt(
      rawFriends.filter(f => watchlistSet.has(toNum(f && f.gid))),
      { now, myGid, blacklist, ownRipeAtMs: 0 }
    )
    : 0;
  // 完整快照全量重建；部分快照只对已返回目标逐个权威（遗漏目标保留既有
  // due 证据，不再被 clear() 一刀切丢——90s 宽限负责最终收敛）。
  if (!partial) friendSummaryDueByGid.clear();
  friendStealTimesPartial = partial;
  for (const friend of Array.isArray(rawFriends) ? rawFriends : []) {
    const gid = toNum(friend && friend.gid);
    if (!gid || gid === myGid || blacklist.has(gid)) continue;
    const dueAt = computeNextStealDueAt([friend], {
      now,
      myGid,
      blacklist,
      ownRipeAtMs: 0,
    });
    if (dueAt > 0) friendSummaryDueByGid.set(gid, dueAt);
    else {
      friendStealTimesPartial = true;
      if (partial) friendSummaryDueByGid.delete(gid);
    }
  }
  // 目标动作缓存与 due map 同规则写入（守卫仅覆盖本轮新增状态；
  // 外部直调（无 lifecycleSeq）按当前代处理）
  const cacheSeq = Number.isSafeInteger(lifecycleSeq) ? lifecycleSeq : friendReadLifecycleSeq;
  if (cacheSeq === friendReadLifecycleSeq) {
    updateSummaryDueActionCache(rawFriends, { myGid, blacklist, now, partial });
  }
  if (completeGids) {
    const members = new Set(completeGids.filter(gid => gid !== myGid && !blacklist.has(gid)));
    for (const gid of friendSummaryDueByGid.keys()) if (!members.has(gid)) friendSummaryDueByGid.delete(gid);
    for (const gid of summaryDueActionCache.keys()) if (!members.has(gid)) summaryDueActionCache.delete(gid);
    friendStealTimesPartial = [...members].some(gid => !friendSummaryDueByGid.has(gid));
  }
  recomputeFriendSummaryClocks(now);
  const combinedDueAt = getNextStealDueAtMs(now);
  if (externalSchedulerMode && isAutomationOn('friend_steal')) {
    armStealWakeForWorker();
  } else if (combinedDueAt > 0 && isAutomationOn('friend_steal')) {
    markStealDueAt(combinedDueAt <= now ? now : combinedDueAt);
  } else {
    markStealDueAt(0);
  }

  // 自然成熟竞速：ripeAt 在 DUE_PREARM_MS 内的好友提前布控，
  // 到点后走快路径直接进门，不用等下一轮全量扫描
  for (const friend of Array.isArray(rawFriends) ? rawFriends : []) {
    const gid = toNum(friend && friend.gid);
    if (!gid || gid === myGid || blacklist.has(gid)) continue;
    const plant = friend.plant;
    if (!plant || toNum(plant.steal_plant_num) > 0) continue;
    const ripeAt = ripeDueAtMs(
      plant.ripe_time_sec != null ? plant.ripe_time_sec : plant.ripeTimeSec,
      now
    );
    const prearmMs = watchlistSet.has(gid) ? DUE_PREARM_WATCHLIST_MS : DUE_PREARM_MS;
    if (ripeAt > now && ripeAt <= now + prearmMs) {
      watchFriend(gid, friend.remark || friend.name || `GID:${gid}`, {
        now,
        ripeAt,
        mode: 'prearm',
        reason: 'ripe_prearm',
      });
    }
  }

  return combinedDueAt;
}

function getNextStealDueAtMs(now = Date.now()) {
  recomputeFriendSummaryClocks(now);
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const knownEntry = getNextKnownFriendRipeEntry(now, {
    myGid: getUserState().gid,
    blacklist: new Set(getFriendBlacklist(accountId)),
    graceMs: STEAL_OVERDUE_GRACE_MS,
  });
  if (knownEntry) {
    const prearmMs = isPriorityGid(knownEntry.gid)
      ? DUE_PREARM_WATCHLIST_MS
      : DUE_PREARM_MS;
    if (knownEntry.ripeAt <= now + prearmMs) {
      // 精确地块墙钟临近到点时才转 PREARM；远期不占用 HOT/PREARM
      // 活跃容量，到点后可跳过缺 ripe_time_sec 的 wx 摘要直接进门。
      watchFriend(knownEntry.gid, knownEntry.name, {
        now,
        ripeAt: knownEntry.ripeAt,
        mode: 'prearm',
        reason: 'ripe_prearm',
      });
    }
  }
  return mergeDueAt(
    cachedDueWithinGrace(nextFriendStealDueAtMs, now, STEAL_OVERDUE_GRACE_MS),
    knownEntry && knownEntry.ripeAt,
    getNextWatchDueAt(now)
  );
}

/** worker.js 注入 armStealWake；重点巡田读到新时刻后立即重排偷菜唤醒 */
function setArmStealWakeCallback(fn) {
  if (typeof fn === 'function') armStealWakeForWorker = fn;
}

/**
 * 重点监控好友的最近成熟/可偷时刻（Date.now 基准，0 = 没有/未知）。
 * 摘要时刻 + 主动巡田读到的精确时刻合并。
 */
function getNextWatchlistStealDueAtMs(now = Date.now()) {
  recomputeFriendSummaryClocks(now);
  let pollMin = 0;
  for (const ripeAt of watchlistPollRipeAt.values()) {
    const activeDue = cachedDueWithinGrace(ripeAt, now, STEAL_OVERDUE_GRACE_MS);
    if (activeDue > 0) pollMin = pollMin ? Math.min(pollMin, activeDue) : activeDue;
  }
  return mergeDueAt(
    cachedDueWithinGrace(nextWatchlistStealDueAtMs, now, STEAL_OVERDUE_GRACE_MS),
    pollMin
  );
}

/**
 * 距最近一位好友作物成熟还剩多少毫秒（0 = 没有/未知/已到期）。
 */
function getNextStealMatureInMs() {
  const dueAt = getNextStealDueAtMs();
  if (!dueAt) return 0;
  return Math.max(0, dueAt - Date.now());
}

// ===== Exports =====
/** 重点好友当前已知的成熟时刻快照（给面板展示剩余时间用） */
/**
 * 把某好友的下一次巡田立即拉近（2026-09-23 用户定标：发现好友动作后 1 秒内
 * 出手）。推送到达即调用；实际进门仍受 tick 下限（500ms）与通信预算约束。
 */
function pullWatchlistPollToNow(gid, delayMs = 300) {
  const id = toNum(gid);
  if (!id) return;
  const target = Date.now() + Math.max(0, Number(delayMs) || 0);
  const next = watchlistPollNextAt.get(id) || 0;
  if (next > target) watchlistPollNextAt.set(id, target);
}

function getWatchlistRipeSnapshots(now = Date.now()) {
  const list = [];
  for (const [gid, ripeAt] of watchlistPollRipeAt.entries()) {
    if (!cachedDueWithinGrace(ripeAt, now, STEAL_OVERDUE_GRACE_MS)) continue;
    list.push({
      gid,
      name: watchlistNames.get(gid) || `GID:${gid}`,
      ripeAt,
      remainSec: ripeAt > now ? Math.ceil((ripeAt - now) / 1000) : 0,
      matured: ripeAt <= now,
      inWindow: ripeAt - now <= getWatchlistWakeBeforeMs(),
    });
  }
  return list.sort((a, b) => a.ripeAt - b.ripeAt);
}

/** 仅测试用：读取门/阶梯/动作缓存/占位快照（生产路径不调用）。 */
function getFriendReadStateForTests() {
  return {
    lifecycleSeq: friendReadLifecycleSeq,
    gate: { ...summaryReadGate },
    actionCache: [...summaryDueActionCache.entries()].map(([gid, entry]) => ({ gid, ...entry })),
    checkingPlaceholder: checkingPlaceholder ? { ...checkingPlaceholder } : null,
  };
}

/** 仅测试用：复位新增读取状态并推进代次（等价一次真实生命周期转换）。 */
function resetFriendReadStateForTests() {
  return advanceFriendReadLifecycle();
}

module.exports = {
  checkFriends,
  startFriendCheckLoop,
  stopFriendCheckLoop,
  refreshFriendCheckLoop,
  runBadOnceOnStartup,
  isHelpExpLimitReached,
  isCheckingFriendsRunning,
  isFriendVisitBusy,
  isFriendBadPaused,
  clearFriendsListCache,
  syncFriendsFromGids,
  getNextStealMatureInMs,
  getNextStealDueAtMs,
  getNextFarmSummaryWakeAt, isFarmSummaryReadActive: () => checkingPlaceholder?.phase === 'summary',
  hasPartialFriendStealTimes: () => friendStealTimesPartial,
  getNextWatchlistStealDueAtMs,
  getWatchlistRipeSnapshots,
  pullWatchlistPollToNow,
  noteWatchlistEnterAttempt,
  applyWatchlistEnterSuccess,
  applyWatchlistEnterError,
  isWatchlistBaselinePaused,
  getWatchlistStateSnapshot,
  seedWatchlistStateFromMirror,
  applyWatchlistIntent,
  reconcileWatchlistIntents,
  resetWatchlistPauseStateForTests,
  getActivityEvidenceSummary: require('./friend-activity').getActivityEvidenceSummary,
  getWatchlistWakeBeforeMs,
  nextWatchlistPollDelayMs,
  applyStealScheduleFromFriends,
  setArmStealWakeCallback,
  WATCHLIST_WAKE_BEFORE_MS,
  refreshFriendRipeSchedule,
  getFriendReadStateForTests,
  resetFriendReadStateForTests,
};

function bindFriendSessionState() {
  if (friendLoopRunning) {
    setOperationLimitsCallback(updateOperationLimits);
    networkEvents.on('friendApplicationReceived', onFriendApplicationReceived);
  }
  friendScheduler.bindTimeoutTask('friend_check_loop', friendCheckLoop);
  friendScheduler.bindTimeoutTask('friend_check_bootstrap_applications', checkAndAcceptApplications);
  friendScheduler.bindTimeoutTask('watchlist_poll', watchlistPollTick);
  friendScheduler.bindTimeoutTask('presence_poll', presencePollTick);
}

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState, restoreContainer } = require('./business-state');
  registerDataState('services/friend-orchestrator.js', () => ({ isCheckingFriends, watchlistVisitInFlight, friendLoopRunning, externalSchedulerMode, badExecutedOnStartup, consecutiveBadFailureCount, dogInfoBootstrapAttempted, dogInfoBootstrapReadyAt, nextFriendStealDueAtMs, friendStealTimesPartial, friendSummaryDueByGid, friendReadLifecycleSeq, summaryReadGate, summaryDueActionCache, settledStealSummaries, nextWatchlistStealDueAtMs, lastWatchlistKey, watchlistWindowAnnounced, watchlistPollNextAt, watchlistPollRipeAt, watchlistNames, watchlistPollLoopArmed, lastRipeRefreshAt, watchlistPauseRows, watchlistEntryEpochs, watchlistConsumedOpSeq, watchlistStateSeeded, lastWatchlistStatePush, lastInteractActivityAt, presencePollArmed, presenceBaselineLogged }), value => {
      isCheckingFriends = value.isCheckingFriends;
      watchlistVisitInFlight = value.watchlistVisitInFlight;
      friendLoopRunning = value.friendLoopRunning;
      externalSchedulerMode = value.externalSchedulerMode;
      badExecutedOnStartup = value.badExecutedOnStartup;
      consecutiveBadFailureCount = value.consecutiveBadFailureCount;
      dogInfoBootstrapAttempted = value.dogInfoBootstrapAttempted;
      dogInfoBootstrapReadyAt = value.dogInfoBootstrapReadyAt;
      nextFriendStealDueAtMs = value.nextFriendStealDueAtMs;
      friendStealTimesPartial = !!value.friendStealTimesPartial;
      restoreContainer(friendSummaryDueByGid, value.friendSummaryDueByGid);
      friendReadLifecycleSeq = value.friendReadLifecycleSeq;
      restoreContainer(summaryReadGate, value.summaryReadGate);
      restoreContainer(summaryDueActionCache, value.summaryDueActionCache);
      restoreContainer(settledStealSummaries, value.settledStealSummaries ?? new Map());
      nextWatchlistStealDueAtMs = value.nextWatchlistStealDueAtMs;
      lastWatchlistKey = value.lastWatchlistKey;
      restoreContainer(watchlistWindowAnnounced, value.watchlistWindowAnnounced);
      restoreContainer(watchlistPollNextAt, value.watchlistPollNextAt);
      restoreContainer(watchlistPollRipeAt, value.watchlistPollRipeAt);
      restoreContainer(watchlistNames, value.watchlistNames);
      watchlistPollLoopArmed = value.watchlistPollLoopArmed;
      lastRipeRefreshAt = value.lastRipeRefreshAt;
      restoreContainer(watchlistPauseRows, value.watchlistPauseRows);
      restoreContainer(watchlistEntryEpochs, value.watchlistEntryEpochs);
      watchlistConsumedOpSeq = value.watchlistConsumedOpSeq;
      watchlistStateSeeded = value.watchlistStateSeeded;
      lastWatchlistStatePush = value.lastWatchlistStatePush;
      lastInteractActivityAt = value.lastInteractActivityAt;
      presencePollArmed = value.presencePollArmed;
      presenceBaselineLogged = value.presenceBaselineLogged;
  }, { idle: () => !isCheckingFriends && !watchlistVisitInFlight && !checkingPlaceholder, bind: bindFriendSessionState, });
}
