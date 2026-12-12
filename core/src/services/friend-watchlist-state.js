'use strict';

// Track actual entries, persisted pauses and explicit user intents in one place.
// The scheduler decides which visits are exempt. All callers share one epoch per target.
const { toNum, log } = require('../utils/utils');
const { getWatchlistFriendGids, getWatchlistResetMeta } = require('../models/store');
const { isPriorityGid } = require('./fertilizer-watch');
const { classifyPrecheckFailure, postToMaster } = require('./friend-api');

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

function invalidateWatchlistAttempt(gid) {
  const id = toNum(gid);
  if (watchlistEntryEpochs.has(id)) nextWatchlistEntryEpoch(id);
}

// A reply is authoritative once. Both late completions and replayed callbacks
// must be ignored even after an intervening success with no pause row.
function consumeWatchlistAttempt(attempt) {
  const id = toNum(attempt?.gid);
  if (!id || toNum(attempt.epoch) !== watchlistEntryEpochs.get(id)) return 0;
  nextWatchlistEntryEpoch(id);
  return id;
}

/** 真实 Enter 成功：好友关系仍存活，尾随计数与暂停一并清除（自然恢复）。 */
function applyWatchlistEnterSuccess(attempt) {
  const id = consumeWatchlistAttempt(attempt);
  if (!id) return;
  const row = watchlistPauseRows.get(id);
  if (!row || (row.trailingFailures === 0 && !row.paused)) return;
  row.trailingFailures = 0;
  row.paused = false;
  row.pausedAt = 0;
  pushWatchlistStateToMaster();
}

/** 真实 Enter 失败：只有严格双条件（业务错误 + 1002002）累计尾随次数。 */
function applyWatchlistEnterError(attempt, err) {
  const id = consumeWatchlistAttempt(attempt);
  if (!id) return;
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

function isWatchlistPaused(gid) {
  return watchlistPauseRows.get(toNum(gid))?.paused === true;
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
  // A first entry can be in flight before any pause row has been created.
  for (const gid of watchlistEntryEpochs.keys()) {
    if (!configured.has(gid)) invalidateWatchlistAttempt(gid);
  }
  for (const gid of watchlistPauseRows.keys()) {
    if (!configured.has(gid)) {
      watchlistPauseRows.delete(gid);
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

// Keep the existing session domain and field names for rolling upgrades.
function captureWatchlistState() {
  return { watchlistPauseRows, watchlistEntryEpochs, watchlistConsumedOpSeq, watchlistStateSeeded, lastWatchlistStatePush };
}

function restoreWatchlistState(value, restoreContainer) {
  restoreContainer(watchlistPauseRows, value.watchlistPauseRows);
  restoreContainer(watchlistEntryEpochs, value.watchlistEntryEpochs);
  watchlistConsumedOpSeq = value.watchlistConsumedOpSeq;
  watchlistStateSeeded = value.watchlistStateSeeded;
  lastWatchlistStatePush = value.lastWatchlistStatePush;
}

module.exports = {
  noteWatchlistEnterAttempt,
  applyWatchlistEnterSuccess,
  applyWatchlistEnterError,
  getWatchlistStateSnapshot,
  seedWatchlistStateFromMirror,
  applyWatchlistIntent,
  reconcileWatchlistIntents,
  resetWatchlistPauseStateForTests,
  isWatchlistPaused,
  invalidateWatchlistAttempt,
  captureWatchlistState,
  restoreWatchlistState,
};
