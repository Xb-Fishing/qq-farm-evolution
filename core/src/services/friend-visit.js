
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runBatchWithFallback = require('./business-state').wrapBusinessFunction('services/friend-visit.js:runBatchWithFallback', runBatchWithFallback);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  doFriendOperation = require('./business-state').wrapBusinessFunction('services/friend-visit.js:doFriendOperation', doFriendOperation);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  visitFriend = require('./business-state').wrapBusinessFunction('services/friend-visit.js:visitFriend', visitFriend);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  fastLaneSteal = require('./business-state').wrapBusinessFunction('services/friend-visit.js:fastLaneSteal', fastLaneSteal);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  maybeLurkLeave = require('./business-state').wrapBusinessFunction('services/friend-visit.js:maybeLurkLeave', maybeLurkLeave);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  visitFriendForSteal = require('./business-state').wrapBusinessFunction('services/friend-visit.js:visitFriendForSteal', visitFriendForSteal);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  visitFriendForHelp = require('./business-state').wrapBusinessFunction('services/friend-visit.js:visitFriendForHelp', visitFriendForHelp);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  placeAutoBadItems = require('./business-state').wrapBusinessFunction('services/friend-visit.js:placeAutoBadItems', placeAutoBadItems);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  visitFriendForAutoBad = require('./business-state').wrapBusinessFunction('services/friend-visit.js:visitFriendForAutoBad', visitFriendForAutoBad);
}
const { cropStamp, alreadyHarvested, rememberHarvest } = require('./friend-harvest-evidence');
const { getPlantByIdOrSeedId, isSeedItem } = require('../config/gameConfig');
const { PlantPhase } = require('../config/config');
const { getCurrentPhase } = require('./plant-phase');
const { getPlantBlacklist, getFriendBlacklist, getStealDelaySeconds, isAutomationOn, getPauseRemainMs,
  getFriendQuietHours, getWirePauseRemainMs } = require('../models/store');
const { parsePauseUntilMs } = require('../utils/pause-until');
const { getUserState, getWs, isConnected } = require('../utils/network');
const { toNum, toTimeSec, getServerTimeSec, log, logWarn, randomDelay, sleep } = require('../utils/utils');
const {
    getGovernedRejectionInfo,
    getGovernedWarnLifecycleSeq,
    noteGovernedWarn,
} = require('./governed-warn-aggregation');
const { stealIsDue } = require('../utils/behavior');
const { recordOperation } = require('./stats');
const { recordEvent } = require('./daily-events');
const { sellAllFruits } = require('./warehouse');
const {
  enterFriendFarm,
  leaveFriendFarm,
  checkCanOperateRemote,
  handleFriendEnterError,
} = require('./friend-api');
const { inspectFriendLands, unwatchFriend, isPriorityGid } = require('./fertilizer-watch');
const friendActivity = require('./friend-activity');
const { analyzeFriendLands } = require('./friend-land-analyzer');
const {
  getRemainingTimes,
  getBadRemainingTimes,
  PUT_BUG_OPERATION_ID,
  PUT_WEED_OPERATION_ID,
  BAD_DAILY_LIMIT,
  canGetExpByCandidates,
  getCanGetHelpExp,
  setCanGetHelpExp,
  helpWater,
  helpWeed,
  helpInsecticide,
  stealHarvest,
  sumHarvestItemCount,
  putInsectsDetailed,
  putWeedsDetailed,
} = require('./friend-operation-limits');

const crypto = require('node:crypto');
const { strictServerBusinessError, strictBudgetRejection } = require('./operation-error-meta');
const { HARVEST_CAPACITY_RETRY_MS, isHarvestCapacityRejection } = require('./harvest-capacity');
// ItemInfo 中带 icon_steal 的好友采摘动作。10004 是放虫，不能用于判断采摘资格。
const FRIEND_HARVEST_OPERATION_ID = 10008;
const visitDiagnosticSalt = crypto.randomBytes(32);
const visitDiagnosticWindows = new Map();
const helpPrecheckWindows = new Map();

function helpStop(check, action) {
  if (check.deferred) return { reason: 'deferred', message: `${action}资格查询暂缓，未取得有效答复，本次未执行` };
  if (check.missingPermission) return { reason: 'missing', message: `${action}资格查询未返回许可标志，本次未执行` };
  return { reason: 'denied', message: `${action}资格查询未通过，服务端未允许本次操作` };
}

function noteHelpStop(opt, check) {
  try {
    // Both automatic routes use the same three actions and three outcomes.
    // Keep one notice per combination in ten minutes, independent of GID.
    const { reason, message } = helpStop(check, opt.action);
    const key = `${opt.id}:${reason}`;
    const now = Date.now();
    const previous = helpPrecheckWindows.get(key);
    if (previous !== undefined && now >= previous && now - previous < 600_000) return;
    helpPrecheckWindows.set(key, now);
    log('好友', message, { module: 'friend', event: 'friend_help_precheck', operationId: opt.id, reason });
  } catch { /* A diagnostic failure cannot interrupt a visit. */ }
}

// The optional query and the subsequent write have separate server replies.
const reportedPrecheckOutcomes = new Set();
function reportPrecheckOutcome(check, action, targets, confirmed) {
  if (!check?.inconclusiveOperationId || targets === 0) return;
  const result = confirmed === targets ? 'ok' : confirmed > 0 ? 'partial' : 'unconfirmed';
  const signature = `${action}:${check.inconclusiveOperationId}:${result}`;
  if (reportedPrecheckOutcomes.has(signature) || reportedPrecheckOutcomes.size >= 64) return;
  try {
    log('好友', `${action}：${targets} 块目标地中，${confirmed} 块对应的请求收到成功回执（资格查询返回 1000020）`, {
      module: 'friend', event: '好友操作回执', result, operationId: check.inconclusiveOperationId,
      action, targetLands: targets, acknowledgedLands: confirmed,
    });
    reportedPrecheckOutcomes.add(signature);
  } catch { /* A diagnostic sink cannot change the action result. */ }
}

function visitTrace(gid) {
  return { visitTrace: crypto.randomUUID(), targetRef: crypto.createHmac('sha256', visitDiagnosticSalt).update(String(gid)).digest('hex').slice(0, 16) };
}
function noteVisitFailure(trace, phase, count, error, details = {}) {
  try {
    const business = strictServerBusinessError(error);
    const budget = strictBudgetRejection(error);
    const category = business ? 'business' : budget ? 'budget' : error ? 'transport' : 'deferred';
    const codeTag = business ? crypto.createHash('sha256').update(String(business.code)).digest('hex').slice(0, 12) : '';
    const key = `${trace.targetRef}:${category}:${codeTag}:${phase}`;
    const now = Date.now();
    for (const [old, at] of visitDiagnosticWindows) if (now - at >= 60_000) visitDiagnosticWindows.delete(old);
    if (visitDiagnosticWindows.has(key) || visitDiagnosticWindows.size >= 128) return;
    visitDiagnosticWindows.set(key, now);
    const message = business ? (details.fallback ? '好友偷菜被服务端拒绝，已结束本次逐地处理' : '好友偷菜被服务端拒绝，本次不再逐地重试')
      : category === 'deferred' ? '好友操作预检查未确认，本次暂缓' : budget ? '好友操作被通信预算暂缓' : '好友操作传输失败，本次停止推进';
    log('好友', message, { module: 'friend', event: 'friend_visit_failure', ...trace,
      phase, landCount: count, category, businessFailureTag: codeTag, ...details });
  } catch { /* Observability must not change the operation. */ }
}

// 仓满属于采摘者。换好友不能恢复容量，换账号也不能继承上个账号的限制。
const capacityStop = Symbol('friend harvest capacity');
let harvestHold = null;
function harvestOwner() {
  const user = getUserState?.();
  if (!user?.gid) return '';
  return JSON.stringify([String(process.env.FARM_ACCOUNT_ID || user.accountId || ''), String(user.gid)]);
}

function capacityRetryAt() {
  if (!harvestHold || harvestHold.owner !== harvestOwner()) return 0;
  const now = Date.now();
  return harvestHold.until > now && harvestHold.until <= now + HARVEST_CAPACITY_RETRY_MS ? harvestHold.until : 0;
}

async function collectFromFriend(gid, ids, options, manual = false) {
  if (!manual && capacityRetryAt()) return capacityStop;
  const owner = harvestOwner();
  const socket = getWs?.();
  try {
    return await stealHarvest(gid, ids, options);
  } catch (error) {
    if (!isHarvestCapacityRejection(error)) throw error;
    if (owner && owner === harvestOwner() && socket === getWs?.() && !capacityRetryAt()) {
      harvestHold = { owner, until: Date.now() + HARVEST_CAPACITY_RETRY_MS };
      logWarn('好友', '仓库已满，自动采摘暂停 2 分钟。清理仓库后可手动采摘。', {
        module: 'friend', event: '好友采摘仓满', result: 'deferred', retryAt: harvestHold.until,
      });
    }
    return capacityStop;
  }
}

function nextStealVisitAt(observed, delayed) {
  if (!delayed) return Number(observed) || 0;
  return observed > Date.now() ? Math.min(observed, delayed) : delayed;
}

// 同一地块只能确认一次。不同作物、相互矛盾的重复行和只有地号的回包均不作凭据。
function receiptLands(entered, reply, ids, resolved) {
  const targets = new Set(ids);
  const matches = new Map();
  for (const land of reply?.land || []) {
    const id = toNum(land?.id);
    if (!targets.has(id) || matches.get(id) === null) continue;
    const before = entered.get(id)?.plant;
    const after = land?.plant;
    // 精简回包可能省略季次。仅比较双方都提供的字段，保留换茬检查。
    const beforeStart = toNum(before?.phases?.[0]?.begin_time);
    const afterStart = toNum(after?.phases?.[0]?.begin_time);
    const sameCrop = before && after && (!toNum(after.id) || toNum(after.id) === toNum(before.id))
      && (!toNum(after.season) || !toNum(before.season) || toNum(before.season) === toNum(after.season))
      && (!beforeStart || !afterStart || beforeStart === afterStart);
    matches.set(id, sameCrop && resolved(after) ? land : null);
  }
  return [...matches.values()].filter(Boolean);
}

function confirmedHarvestIds(entered, reply, ids, actor, host, quantity) {
  const land = receiptLands(entered, reply, ids, plant => (
    plant.stealers?.length
      ? plant.stealers.some(id => String(id) === String(actor))
      : plant.stealable === false && Object.hasOwn(plant, 'stealable')
  ));
  // 只有单地且完全没有地块行时，才能用已收到的果实数量确认该地。
  const count = rememberHarvest({ land }, ids, [...entered.values()], actor, host, reply?.land?.length ? 0 : quantity);
  if (!count) return [];
  return land.length ? land.map(row => toNum(row.id)) : ids;
}

const helpResolved = {
  water: plant => toNum(plant.dry_num) === 0,
  weed: plant => plant.weed_owners?.length === 0,
  bug: plant => plant.insect_owners?.length === 0,
};

// Bind a visit to the socket and account that read the plots. A switch change
// prevents the next send; it cannot cancel an already completed operation.
function bindVisit(gid, myGid, accountId, guard = () => true) {
  const owner = harvestOwner();
  const socket = getWs?.();
  const account = String(getUserState()?.accountId || '');
  const active = String(process.env.FARM_ACCOUNT_ID || account);
  const sequence = captureGovernedWarnSeq();
  const current = () => owner === harvestOwner() && socket === getWs?.()
    && account === String(getUserState()?.accountId || '')
    && (!owner || (isConnected?.() !== false && String(myGid) === String(getUserState().gid)
      && (!accountId || String(accountId) === active)));
  const allowed = key => !!owner && current() && guard() && sequence === captureGovernedWarnSeq()
    && String(gid) !== String(myGid)
    && isAutomationOn('friend', active) && isAutomationOn(key, active)
    && !getFriendBlacklist(active).includes(toNum(gid))
    // Normal patrols finish the current visit at the daily quiet boundary.
    // Explicit pauses and idle protection must still stop any subsequent send.
    && !(parsePauseUntilMs(getFriendQuietHours?.(active)?.pauseUntil) > Date.now())
    && !(getWirePauseRemainMs?.(active) > 0);
  return { current, allowed };
}

async function helpVisitBatch(entered, ids, action, write, onDeferred) {
  let count = 0;
  const help = async targets => {
    const resolved = reply => receiptLands(entered, reply, targets,
      plant => toNum(plant.id) > 0 && helpResolved[action](plant)).length;
    const reply = await write(targets, resolved);
    count += resolved(reply);
  };
  await runBatchWithFallback([...new Set(ids)], help, help, onDeferred);
  return count;
}

function helpAllowed(session, opt, checkExpLimit) {
  return session.allowed('friend_help') && (!checkExpLimit
    || (canGetExpByCandidates(opt.id) && getCanGetHelpExp()));
}

function helpAutomatically(session, gid, entered, opt, checkExpLimit, onDeferred) {
  return helpVisitBatch(entered, opt.list, opt.key, async (ids, confirmed) => {
    if (!helpAllowed(session, opt, checkExpLimit)) throw new Error('当前帮助条件已变化');
    const reply = await opt.fn(gid, ids, checkExpLimit, session.current, confirmed);
    if (!session.current()) throw new Error('好友操作账号或连接已变化');
    return reply;
  }, onDeferred);
}

// A non-business failure can mean an already-sent write has an unknown result.
// Stop this visit and keep its due evidence for a new land read, not a replay.
async function stealVisitBatch(gid, targetLands, analysis, trace, lands, myGid, session, linked) {
  const entered = new Map(lands.map(land => [toNum(land.id), land]));
  const result = { stolen: 0, stolenQty: 0, stolenItems: [], stolenNames: [], interrupted: false };
  const collect = (reply, ids) => {
    const got = sumHarvestItemCount(reply);
    const confirmed = confirmedHarvestIds(entered, reply, ids, myGid, gid, got.total);
    if (!confirmed.length) return;
    result.stolen += confirmed.length;
    result.stolenQty += got.total || 0;
    if (got.detail) result.stolenItems.push(got.detail);
    for (const landId of confirmed) {
      const info = analysis.stealableInfo.find(row => row.landId === landId);
      if (info) result.stolenNames.push(info.name);
    }
  };
  const allowed = () => session.allowed('friend_steal') && (!linked || linked.current());
  const attempt = ids => collectFromFriend(gid, ids, {
    all: false, linkedHarvestGuard: linked?.wireGuard, current: session.current,
  });
  if (!allowed()) return result;
  try {
    const reply = await attempt(targetLands);
    if (!session.current() || reply === capacityStop) return result;
    collect(reply, targetLands);
  }
  catch (error) {
    if (!session.current()) return result;
    if (!strictServerBusinessError(error)) {
      result.interrupted = true;
      noteVisitFailure(trace, 'batch', targetLands.length, error);
    } else if (targetLands.length > 1 && isPriorityGid(gid)) {
      let finalError = error;
      for (const landId of targetLands) {
        if (!allowed()) break;
        try {
          const reply = await attempt([landId]);
          if (!session.current() || reply === capacityStop) return result;
          collect(reply, [landId]);
        }
        catch (singleError) {
          if (!session.current()) return result;
          if (!strictServerBusinessError(singleError)) {
            result.interrupted = true;
            finalError = singleError;
            break;
          }
        }
      }
      if (result.interrupted || result.stolen < targetLands.length) {
        noteVisitFailure(trace, 'summary', targetLands.length - result.stolen, finalError, { fallback: true, confirmedLands: result.stolen });
      }
    } else {
      noteVisitFailure(trace, 'batch', targetLands.length, error, { fallback: false, confirmedLands: 0 });
    }
  }
  return result;
}

// ===== Batch helper =====

/**
 * Run an operation on multiple land IDs. Falls back to single-ID calls if batch fails.
 * Returns the number of successful operations.
 */
async function runBatchWithFallback(landIds, batchFn, singleFn, onDeferred = () => {}) {
  const ids = Array.isArray(landIds) ? landIds.filter(Boolean) : [];
  if (ids.length === 0) return 0;

  try {
    if (await batchFn(ids) === capacityStop) return 0;
    return ids.length;
  } catch (error) {
    if (!strictServerBusinessError(error)) { onDeferred(); return 0; }
    // Repeating a refused single-plot request cannot narrow down a failed batch.
    if (ids.length === 1) return 0;
    let ok = 0;
    for (const id of ids) {
      try {
        if (await singleFn([id]) === capacityStop) break;
        ok++;
      } catch (error) {
        if (!strictServerBusinessError(error)) { onDeferred(); break; }
      }
      await sleep(100);
    }
    return ok;
  }
}

// ===== 重点名单 Enter 记账（2026-10-07 陈旧名单治理）=====
// 真实 Enter 的发起与结局统一在进门边界登记。非重点目标返回
// null，结局回填为 no-op，业务语义不变。预进门复用分支（options.preEnter）
// 不再发 Enter、不在此记账——那次真实 Enter 已在 Worker 预进门处登记，
// 保证每次真实 Enter 恰好登记一次结局。
function noteWatchlistEnter(gid) {
  try {
    return require('./friend-watchlist-state').noteWatchlistEnterAttempt(gid);
  } catch { return null; }
}

function settleWatchlistEnter(attempt, err) {
  if (!attempt) return;
  try {
    const state = require('./friend-watchlist-state');
    if (err) state.applyWatchlistEnterError(attempt, err);
    else state.applyWatchlistEnterSuccess(attempt);
  } catch { /* 记账失败不影响进门主流程 */ }
}

// ===== 治理拦截警告聚合接线（2026-10-13 预算自旋收口）=====
// 四个既有进门 catch 是固定聚合入口（enter_visit/enter_steal/enter_help/
// enter_autobad）：结构化预算拒绝走有界聚合（首条立即、突发内每签名
// 60 秒至多一条计数行），非治理错误与非白名单情形保留原 logWarn 原样。
// 代次在访问函数入口捕获：生命周期复位后的迟到旧代次不占新窗口。
function captureGovernedWarnSeq() {
  return getGovernedWarnLifecycleSeq();
}

/** 返回 true = 聚合已处理（含旧代次静默），调用方跳过原 logWarn。 */
function wireGovernedEnterWarn(entry, err, originSeq) {
  const info = getGovernedRejectionInfo(err);
  if (!info) return false;
  const outcome = noteGovernedWarn(entry, info.reason, { seq: originSeq });
  return outcome.handled;
}

// ===== Single friend operation =====

/**
 * Perform a single operation on a friend's farm (steal/water/weed/bug/bad).
 * Handles entering/leaving the farm and error classification.
 */
async function doFriendOperation(gid, opType) {
  const numericGid = toNum(gid);
  if (!numericGid) {
    return { ok: false, message: '无效好友ID', opType };
  }

  function stoppedByPrecheck(check, helpAction) {
    const message = helpAction ? helpStop(check, helpAction).message
      : check.deferred ? '资格查询暂缓，本次未执行' : '资格查询未通过，本次未执行';
    return { ok: false, opType, count: 0, message };
  }
  function missingReceipt(action, check) {
    const detail = check?.inconclusiveOperationId ? '（资格查询返回 1000020）' : '，请核对好友土地';
    return { ok: false, opType, count: 0, message: `${action}未取得成功回执${detail}` };
  }

  const owner = harvestOwner();
  const account = String(getUserState()?.accountId || '');
  const socket = getWs?.();
  const current = () => !!owner && owner === harvestOwner() && socket === getWs?.()
    && account === String(getUserState()?.accountId || '') && isConnected?.() !== false;
  const stale = { ok: false, opType, count: 0, message: '账号或连接已变化，操作结果未确认' };
  if (!current()) return stale;
  async function checkPermission(operationId) {
    if (!current()) throw new Error(stale.message);
    const check = await checkCanOperateRemote(numericGid, operationId);
    if (!current()) throw new Error(stale.message);
    return check;
  }

  // Enter friend's farm
  let enterReply;
  const wlAttempt = noteWatchlistEnter(numericGid);
  try {
    enterReply = await enterFriendFarm(numericGid, current);
    if (!current()) return stale;
    settleWatchlistEnter(wlAttempt);
  } catch (err) {
    if (!current()) return stale;
    settleWatchlistEnter(wlAttempt, err);
    const handled = handleFriendEnterError(numericGid, `GID:${numericGid}`, err);
    if (handled.handled && handled.kind === 'blacklist') {
      return { ok: true, opType, count: 0, message: '好友已自动加入黑名单' };
    }
    if (handled.handled && handled.kind === 'invalid_removed') {
      return { ok: true, opType, count: 0, message: '好友 GID 已失效，已自动移出已知列表' };
    }
    return { ok: false, message: `进入好友农场失败: ${err.message}`, opType };
  }

  try {
    const lands = enterReply.lands || [];
    const userState = getUserState();
    const plantBlacklist = getPlantBlacklist(userState.accountId);
    inspectFriendLands(numericGid, '', lands);
    const analysis = analyzeFriendLands(lands, userState.gid, '', { plantBlacklist, hostGid: numericGid });

    let okCount = 0;
    const entered = new Map(lands.map(land => [toNum(land.id), land]));

    async function manualHelp(ids, write) {
      const count = await helpVisitBatch(entered, ids, opType, async targets => {
        if (!current()) throw new Error(stale.message);
        const reply = await write(numericGid, targets, false, current);
        if (!current()) throw new Error(stale.message);
        return reply;
      });
      if (!current()) throw new Error(stale.message);
      return count;
    }

    // ---- Steal ----
    if (opType === 'steal') {
      if (!analysis.stealable.length) {
        return { ok: true, opType, count: 0, message: '没有可偷取土地' };
      }

      const canOp = await checkPermission(FRIEND_HARVEST_OPERATION_ID);
      if (!canOp.canOperate) return stoppedByPrecheck(canOp);

      const stealCount = canOp.canStealNum > 0
        ? canOp.canStealNum
        : analysis.stealable.length;
      const targetLands = [...new Set(analysis.stealable.slice(0, stealCount))];

      let stolenQty = 0;
      let full = false;
      const harvest = async ids => {
        if (!current()) return;
        const previous = harvestHold;
        const reply = await collectFromFriend(numericGid, ids, { all: false, current }, true);
        if (reply === capacityStop) { full = true; return capacityStop; }
        if (!current()) return;
        const quantity = sumHarvestItemCount(reply).total;
        const confirmed = confirmedHarvestIds(entered, reply, ids, userState.gid, numericGid, quantity);
        if (!confirmed.length) return;
        okCount += confirmed.length;
        stolenQty += quantity || 0;
        // 手动采摘确认拿到果实才结束本轮仓满暂停，不清掉较新的拒绝。
        if (quantity > 0 && previous && previous === harvestHold && previous.owner === owner) harvestHold = null;
      };
      await runBatchWithFallback(targetLands, harvest, harvest);
      if (!current()) return stale;

      reportPrecheckOutcome(canOp, '偷菜', targetLands.length, okCount);
      if (full && !okCount) return { ok: false, opType, count: 0, message: '仓库已满，请清理后再采摘' };
      if (okCount === 0) return missingReceipt('偷菜', canOp);
      if (okCount > 0) {
        recordOperation('steal', stolenQty || okCount);
        try {
          await sellAllFruits();
        } catch (sellErr) {
          logWarn('仓库', `手动偷取后自动出售失败: ${sellErr.message}`, {
            module: 'warehouse',
            event: '偷菜后出售',
            result: 'error',
            mode: 'manual',
          });
        }
      }

      return {
        ok: true, opType, count: okCount,
        message: full ? `已采摘 ${okCount} 块，仓库已满，剩余地块未继续采摘` : stolenQty > 0
          ? `偷取完成 ${stolenQty} 个（${okCount} 块）`
          : `偷取完成 ${okCount} 块`,
      };
    }

    // ---- Water ----
    if (opType === 'water') {
      if (!analysis.needWater.length) {
        return { ok: true, opType, count: 0, message: '没有可浇水土地' };
      }

      const canOp = await checkPermission(0x2717); // 10007
      if (!canOp.canOperate) return stoppedByPrecheck(canOp, '浇水');

      okCount = await manualHelp(analysis.needWater, helpWater);

      reportPrecheckOutcome(canOp, '浇水', analysis.needWater.length, okCount);
      if (okCount === 0) return missingReceipt('浇水', canOp);
      if (okCount > 0) recordOperation('helpWater', okCount);
      return { ok: true, opType, count: okCount, message: `浇水完成 ${okCount} 块` };
    }

    // ---- Weed ----
    if (opType === 'weed') {
      if (!analysis.needWeed.length) {
        return { ok: true, opType, count: 0, message: '没有可除草土地' };
      }

      const canOp = await checkPermission(0x2715); // 10005
      if (!canOp.canOperate) return stoppedByPrecheck(canOp, '除草');

      okCount = await manualHelp(analysis.needWeed, helpWeed);

      reportPrecheckOutcome(canOp, '除草', analysis.needWeed.length, okCount);
      if (okCount === 0) return missingReceipt('除草', canOp);
      if (okCount > 0) recordOperation('helpWeed', okCount);
      return { ok: true, opType, count: okCount, message: `除草完成 ${okCount} 块` };
    }

    // ---- Bug ----
    if (opType === 'bug') {
      if (!analysis.needBug.length) {
        return { ok: true, opType, count: 0, message: '没有可除虫土地' };
      }

      const canOp = await checkPermission(0x2716); // 10006
      if (!canOp.canOperate) return stoppedByPrecheck(canOp, '除虫');

      okCount = await manualHelp(analysis.needBug, helpInsecticide);

      reportPrecheckOutcome(canOp, '除虫', analysis.needBug.length, okCount);
      if (okCount === 0) return missingReceipt('除虫', canOp);
      if (okCount > 0) recordOperation('helpBug', okCount);
      return { ok: true, opType, count: okCount, message: `除虫完成 ${okCount} 块` };
    }

    // ---- Bad (put weeds & insects) ----
    if (opType === 'bad') {
      let bugCount = 0;
      let weedCount = 0;

      if (!analysis.canPutBug.length && !analysis.canPutWeed.length) {
        return {
          ok: true,
          opType,
          count: 0,
          bugCount: 0,
          weedCount: 0,
          message: '没有可捣乱土地',
        };
      }

      // 额度仍按每次已到达的回包保守扣减，展示只统计本人在该地的操作证据。
      async function manualPlace(targets, write, field) {
        const confirmed = new Set();
        if (targets.length) {
          await write(numericGid, [...new Set(targets)], undefined, {
            current,
            onReceipt(id, reply) {
              if (!current()) return;
              const rows = receiptLands(entered, reply, [id], plant => toNum(plant.id) > 0
                && plant[field]?.some(value => String(value) === String(userState.gid)));
              if (rows.length) confirmed.add(id);
            },
          });
        }
        if (!current()) throw new Error(stale.message);
        return confirmed.size;
      }

      let attempted = false;
      let blockedCheck;

      // Put insects
      if (analysis.canPutBug.length && getBadRemainingTimes() > 0) {
        const canPutBug = await checkPermission(PUT_BUG_OPERATION_ID);
        const remainingBug = Math.min(
          getRemainingTimes(PUT_BUG_OPERATION_ID, BAD_DAILY_LIMIT),
          getBadRemainingTimes()
        );
        const targets = canPutBug.canOperate ? analysis.canPutBug.slice(0, remainingBug) : [];
        if (!canPutBug.canOperate && !blockedCheck?.deferred) blockedCheck = canPutBug;
        if (targets.length) attempted = true;
        bugCount = await manualPlace(targets, putInsectsDetailed, 'insect_owners');
        reportPrecheckOutcome(canPutBug, '放虫', targets.length, bugCount);
        if (bugCount > 0) recordOperation('bug', bugCount);
      }

      // Put weeds
      if (analysis.canPutWeed.length && getBadRemainingTimes() > 0) {
        const canPutWeed = await checkPermission(PUT_WEED_OPERATION_ID);
        const remainingWeed = Math.min(
          getRemainingTimes(PUT_WEED_OPERATION_ID, BAD_DAILY_LIMIT),
          getBadRemainingTimes()
        );
        const targets = canPutWeed.canOperate ? analysis.canPutWeed.slice(0, remainingWeed) : [];
        if (!canPutWeed.canOperate && !blockedCheck?.deferred) blockedCheck = canPutWeed;
        if (targets.length) attempted = true;
        weedCount = await manualPlace(targets, putWeedsDetailed, 'weed_owners');
        reportPrecheckOutcome(canPutWeed, '放草', targets.length, weedCount);
        if (weedCount > 0) recordOperation('weed', weedCount);
      }

      okCount = bugCount + weedCount;

      if (okCount <= 0) {
        const failure = attempted ? missingReceipt('捣乱')
          : blockedCheck ? stoppedByPrecheck(blockedCheck)
            : { ok: false, opType, count: 0, message: '今日捣乱次数已用完' };
        return { ...failure, bugCount, weedCount };
      }

      return {
        ok: true,
        opType,
        count: okCount,
        bugCount,
        weedCount,
        message: `捣乱完成 虫${bugCount}/草${weedCount}`,
      };
    }

    return { ok: false, opType, count: 0, message: '未知操作类型' };
  } catch (err) {
    if (!current()) return stale;
    return { ok: false, opType, count: 0, message: err.message || '操作失败' };
  } finally {
    try {
      if (current()) await leaveFriendFarm(numericGid);
    } catch {
      // Ignore leave errors
    }
  }
}

// ===== Full friend visit =====

/**
 * Visit a friend and perform all enabled operations (help + steal + bad).
 * Tracks per-operation counts in the `tally` object.
 * Returns: { acted, entered }
 */
async function visitFriend(friend, tally, myGid, accountId, { onlyBad = false, guard = () => true } = {}) {
  const { gid, name } = friend;
  const session = bindVisit(gid, myGid, accountId, guard);
  if (!session.current() || !guard()) return { acted: false, entered: false };
  const govWarnSeq = captureGovernedWarnSeq();
  let enterReply;

  // Enter friend's farm
  const wlAttempt = noteWatchlistEnter(gid);
  try {
    enterReply = await enterFriendFarm(gid, session.current);
    settleWatchlistEnter(wlAttempt);
  } catch (err) {
    if (!session.current()) return { acted: false, entered: false };
    settleWatchlistEnter(wlAttempt, err);
    const handled = handleFriendEnterError(gid, name, err);
    if (handled.handled) {
      if (handled.kind === 'blacklist') unwatchFriend(gid);
      return { acted: false, entered: false };
    }
    if (!wireGovernedEnterWarn('enter_visit', err, govWarnSeq)) {
      logWarn('好友', `进入 ${name} 农场失败: ${err.message}`, {
        module: 'friend',
        event: '进入农场',
        result: 'error',
        friendName: name,
        friendGid: gid,
      });
    }
    return { acted: false, entered: false };
  }

  try {
    if (!session.current() || !guard()) return { acted: false, entered: true };
    return await handleFriendVisit({ gid, name, myGid, accountId, tally, onlyBad,
      guard: () => session.allowed('friend_bad'), enterReply, session });
  } finally {
    if (session.current()) await leaveFriendFarm(gid);
  }
}

async function handleFriendVisit({ gid, name, myGid, accountId, tally, onlyBad, guard, enterReply, session }) {
  const diagnosticTrace = visitTrace(gid);
  let stopVisit = false;
  // 好友实时在场信号（2026-09-22 调研，外部参考仓库逆向 field 6/17）：进门
  // 回包自带"好友此刻在不在农场"与最后上线时刻，统一走 friend-activity
  // 的 noteEnterPresence（at_home / last_online 进活跃表）。
  // 2026-09-26 验收修复：必须在空地块早退之前——所有进门路径（含空土地）
  // 都先记录 presence 再返回。
  try {
    const presence = enterReply?.__friendPresence || friendActivity.noteEnterPresence(gid, enterReply);
    if (presence.onlineEdge) {
      recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'friend_online',
        `好友上线：${friendActivity.resolveFriendDisplayName(gid, name)}`);
    }
  } catch { /* 证据记录失败不影响进门主流程 */ }

  const lands = enterReply.lands || [];
  if (lands.length === 0) {
    inspectFriendLands(gid, name, []);
    unwatchFriend(gid);
    return { acted: false, entered: true, ripeAtMs: 0,
      stealSettled: !onlyBad && !!isAutomationOn('friend_steal') && Array.isArray(enterReply.lands) };
  }

  const inspectResult = inspectFriendLands(gid, name, lands) || {};
  const plantBlacklist = getPlantBlacklist(accountId);
  const analysis = analyzeFriendLands(lands, myGid, name, { plantBlacklist, automaticSteal: true, accountId, hostGid: gid });
  const ripeAtMs = nextStealVisitAt(inspectResult.ripeAt, analysis.nextStealAt);
  const actionLogs = [];

  // ---- Steal first (highest priority vs water/weed/bug) ----
  const stealEnabled = !onlyBad && session.allowed('friend_steal');
  let stealSettled = stealEnabled && !analysis.stealable.length;
  if (stealEnabled && analysis.stealable.length > 0 && !capacityRetryAt()) {
    const canOp = await checkCanOperateRemote(gid, FRIEND_HARVEST_OPERATION_ID);
    if (!session.current()) return { acted: false, entered: true };
    if (canOp.deferred === true) { stopVisit = true; noteVisitFailure(diagnosticTrace, 'precheck', analysis.stealable.length, null); }
    if (canOp.canOperate) {
      const stealCount = canOp.canStealNum > 0
        ? canOp.canStealNum
        : analysis.stealable.length;
      const targetLands = [...new Set(analysis.stealable.slice(0, stealCount))];
      const { stolen, stolenQty, stolenItems, stolenNames, interrupted } =
        await stealVisitBatch(gid, targetLands, analysis, diagnosticTrace, lands, myGid, session);
      if (!session.current()) return { acted: false, entered: true };
      stealSettled = stolen === analysis.stealable.length;
      reportPrecheckOutcome(canOp, '偷菜', targetLands.length, stolen);
      if (interrupted) stopVisit = true;
      if (stolen > 0) {
        const namesStr = [...new Set(stolenNames)].join('/');
        actionLogs.push(`偷${stolen}${namesStr ? `(${namesStr})` : ''}`);
        tally.steal += stolen;
        recordOperation('steal', stolenQty || stolen);
        recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'steal',
          stolenQty > 0
            ? `偷取 ${name} ${stolenQty} 个（${stolen} 块地${namesStr ? `，${namesStr}` : ''}）`
            : `偷取 ${name} ${stolen} 块地${namesStr ? `（${namesStr}）` : ''}`);
        if (stolenItems.length) {
          log('好友', `偷菜到手物品：${stolenItems.join(' | ')}`, {
            module: 'friend', event: 'steal_items_detail', friendGid: gid, result: 'ok',
          });
        }
      }
    }
  }

  // ---- Help (weed / bug / water) ----
  const helpEnabled = !onlyBad && session.allowed('friend_help');
  const expLimitEnabled = !!isAutomationOn('friend_help_exp_limit');

  if (!onlyBad && !expLimitEnabled) setCanGetHelpExp(true);

  if (helpEnabled && !stopVisit) {
    // Skip help if exp limit is reached and we haven't been overridden
    if (!expLimitEnabled || getCanGetHelpExp()) {
      const entered = new Map(lands.map(land => [toNum(land.id), land]));
      const helpOptions = [
        {
          id: 0x2715,             // 10005 = weed
          list: analysis.needWeed,
          fn: helpWeed,
          key: 'weed',
          name: '草', action: '除草',
          record: 'helpWeed',
        },
        {
          id: 0x2716,             // 10006 = bug
          list: analysis.needBug,
          fn: helpInsecticide,
          key: 'bug',
          name: '虫', action: '除虫',
          record: 'helpBug',
        },
        {
          id: 0x2717,             // 10007 = water
          list: analysis.needWater,
          fn: helpWater,
          key: 'water',
          name: '水', action: '浇水',
          record: 'helpWater',
        },
      ];

      for (const opt of helpOptions) {
        if (opt.list.length > 0 && helpAllowed(session, opt, expLimitEnabled)) {
          const canOp = await checkCanOperateRemote(gid, opt.id);
          if (!session.current()) return { acted: false, entered: true };
          if (!canOp.canOperate) noteHelpStop(opt, canOp);
          if (canOp.deferred === true) { stopVisit = true; break; }
          if (canOp.canOperate) {
            const okCount = await helpAutomatically(session, gid, entered, opt, expLimitEnabled, () => { stopVisit = true; });
            if (!session.current()) return { acted: false, entered: true };
            reportPrecheckOutcome(canOp, opt.action, opt.list.length, okCount);
            if (okCount > 0) {
              actionLogs.push(`${opt.name}${okCount}`);
              tally[opt.key] += okCount;
              recordOperation(opt.record, okCount);
              if (!stopVisit) await randomDelay(500, 1000);
            }
            if (stopVisit) break;
          }
        }
      }
    }
  }

  if (!session.current()) return { acted: false, entered: true };

  // ---- Bad (put weeds & insects) ----
  const badEnabled = isAutomationOn('friend_bad');
  let badCount = 0;
  let putBugCount = 0;
  let putWeedCount = 0;
  const badFailedMsgs = [];

  if (badEnabled && !stopVisit && guard() && getBadRemainingTimes() > 0) {
    const hasBugTarget = analysis.canPutBug.length > 0 && getRemainingTimes(PUT_BUG_OPERATION_ID, BAD_DAILY_LIMIT) > 0;
    const hasWeedTarget = analysis.canPutWeed.length > 0 && getRemainingTimes(PUT_WEED_OPERATION_ID, BAD_DAILY_LIMIT) > 0;
    const canPutBug = hasBugTarget ? await checkCanOperateRemote(gid, PUT_BUG_OPERATION_ID) : null;
    if (canPutBug?.deferred === true) stopVisit = true;

    // Put insects
    if (!stopVisit && canPutBug?.canOperate && guard() && getBadRemainingTimes() > 0) {
      const remainingBug = Math.min(
        getRemainingTimes(PUT_BUG_OPERATION_ID, BAD_DAILY_LIMIT),
        getBadRemainingTimes()
      );
      const targets = analysis.canPutBug.slice(0, remainingBug);
      const result = await putInsectsDetailed(gid, targets, guard);
      reportPrecheckOutcome(canPutBug, '放虫', targets.length, result.ok);
      const okCount = result.ok;
      badFailedMsgs.push(...(result.failed || []).map(f => `放虫#${f.landId}:${f.reason}`));
      if (okCount > 0) {
        actionLogs.push(`放虫${okCount}`);
        tally.putBug += okCount;
        putBugCount += okCount;
        badCount += okCount;
      }
      if (result.aborted) stopVisit = true;
      if (!stopVisit && hasWeedTarget && getBadRemainingTimes() > 0 && guard()) await randomDelay(500, 1500);
    }

    // Put weeds
    const canPutWeed = !stopVisit && hasWeedTarget && getBadRemainingTimes() > 0 && guard()
      ? await checkCanOperateRemote(gid, PUT_WEED_OPERATION_ID) : null;
    if (canPutWeed?.deferred === true) stopVisit = true;
    if (!stopVisit && canPutWeed?.canOperate && guard() && getBadRemainingTimes() > 0) {
      const remainingWeed = Math.min(
        getRemainingTimes(PUT_WEED_OPERATION_ID, BAD_DAILY_LIMIT),
        getBadRemainingTimes()
      );
      const targets = analysis.canPutWeed.slice(0, remainingWeed);
      const result = await putWeedsDetailed(gid, targets, guard);
      reportPrecheckOutcome(canPutWeed, '放草', targets.length, result.ok);
      const okCount = result.ok;
      badFailedMsgs.push(...(result.failed || []).map(f => `放草#${f.landId}:${f.reason}`));
      if (okCount > 0) {
        actionLogs.push(`放草${okCount}`);
        tally.putWeed += okCount;
        putWeedCount += okCount;
        badCount += okCount;
      }
      if (result.aborted) stopVisit = true;
    }
  }

  if (actionLogs.length > 0) {
    const priority = isPriorityGid(gid);
    log('好友', `${priority ? '[重点] ' : ''}${name}: ${actionLogs.join('/')}`, {
      module: 'friend',
      event: '照顾好友',
      result: 'ok',
      completedActions: actionLogs.filter(action => /^(?:[草虫水]|放[虫草])\d+$/.test(action)),
      friendName: name,
      friendGid: gid,
      actions: actionLogs,
      ...(priority ? { priority: true } : {}),
    });
  }

  return {
    acted: actionLogs.length > 0,
    retryNeeded: stopVisit,
    ...(stealEnabled && !stealSettled && capacityRetryAt() ? { capacityRetryAt: capacityRetryAt() } : {}),
    stealSettled,
    entered: true,
    ripeAtMs,
    count: badCount,
    bugCount: putBugCount,
    weedCount: putWeedCount,
    message: badCount > 0
      ? `捣乱完成 虫${putBugCount}/草${putWeedCount}`
      : badFailedMsgs.slice(-3).join(' | '),
  };
}

// ===== Visit friend for steal only =====

/**
 * Visit a friend specifically to steal crops.
 */
/**
 * 偷取好友成熟作物。options.preEnter = { gid, enterReply } 表示哨兵已提前
 * Enter 驻留（Worker armSentinelPreEnter）：复用其 Enter 回复省一次往返，
 * 不再重复发 Enter；Leave 仍走正常路径。
 */
// ===== 推送直达偷菜（fast-lane，2026-09-24 方案C）=====
// 只为对抗"好友在线施肥催熟秒收"的竞速：推送自带变化地块状态，成熟且还站着
// 的地块直接发 Harvest（协议自包含，无需 Enter/CheckCanOperate——qqfarm-sdk
// 与 既有公开参考证据 双实证）。仅重点好友 + 好友在线（10 秒内有动作/at_home）时
// 启用；失败忽略（多半已被主人收走）。自然成熟的常规偷收仍走 PREARM 布防。

const fastLaneInFlight = new Map(); // gid -> Promise
const fastLaneRecent = new Map(); // gid -> Map<landId, { at, stamp, cancelled }>

function fastLaneRipeLandIds(lands, host, actor = getUserState()?.gid, accountId = process.env.FARM_ACCOUNT_ID || '') {
  const serverSec = getServerTimeSec();
  const delay = getStealDelaySeconds(accountId);
  const excluded = new Set(getPlantBlacklist(accountId));
  const ids = [];
  const seen = new Set();
  const skip = new Set();
  const updates = Array.isArray(lands) ? lands : [];
  for (const land of updates) {
    const id = toNum(land?.id);
    const parent = toNum(land?.master_land_id);
    if (seen.has(id) || (parent && parent !== id)) skip.add(id);
    seen.add(id);
    for (const child of land?.slave_land_ids || []) skip.add(toNum(child));
  }
  for (const land of updates) {
    const plant = land && land.plant;
    const phases = plant && plant.phases;
    const landId = toNum(land && land.id);
    if (!Number.isSafeInteger(landId) || landId <= 0 || skip.has(landId)
      || !Array.isArray(phases) || !phases.length) continue;
    // A compact push can omit stealable. A negative flag sent by the server
    // must still veto the push even if its maturity timestamp is in the past.
    if (Object.hasOwn(plant, 'stealable') && !plant.stealable) continue;
    const raw = toNum(plant.id);
    const config = getPlantByIdOrSeedId(raw);
    const seed = toNum(config?.seed_id) || toNum(plant.seed_id) || (isSeedItem(raw) ? raw : 0);
    if (excluded.has(seed) || alreadyHarvested(plant, actor, host, landId)) continue;
    const last = phases[phases.length - 1];
    const begin = toTimeSec(last?.begin_time ?? last?.beginTime);
    if (!(begin > 0 && begin + delay <= serverSec)) continue;
    if ((toNum(last.phase) || toNum(last.phase_id))
      && getCurrentPhase([last], false, '', toNum(config?.id) || raw)?.phase !== PlantPhase.MATURE) continue;
    ids.push(landId);
  }
  return ids;
}

/**
 * 快车道 daily 记录文案（2026-10-04）：回包带 items 时用权威 getPlantByFruitId
 * 映射的确认果实名+数量，写"偷取"。回包缺 items（或只剩杂物）时不能宣称偷到
 * 任何果实：只如实写"已处理 N 块地"，推送地块上的作物名至多作为"观察作物"
 * 引用，并明确标注"到手果实未确认"；作物也未知时不提作物名。
 */
function fastLaneDailyText(got, targets, lands) {
  if (got && got.fruitSummary) {
    return `快车道偷取 ${got.fruitSummary}（${targets.length} 块地，推送直达）`;
  }
  const names = [];
  const seen = new Set();
  for (const land of Array.isArray(lands) ? lands : []) {
    const landId = toNum(land && land.id);
    if (!targets.includes(landId)) continue;
    const name = String(getPlantByIdOrSeedId(toNum(land && land.plant && land.plant.id))?.name || '').trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  if (names.length > 0) {
    const label = names.length === 1 ? names[0] : `${names.slice(0, 2).join('、')}等`;
    return `快车道已处理 ${targets.length} 块地（推送直达，观察作物：${label}，到手果实未确认）`;
  }
  return `快车道已处理 ${targets.length} 块地（推送直达，到手果实未确认）`;
}

async function fastLaneSteal(gid, lands) {
  if (getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0) return;
  const id = toNum(gid);
  if (!Number.isSafeInteger(id) || id <= 0 || !isPriorityGid(id)) return;
  const socket = getWs();
  const actor = String(getUserState()?.gid || '');
  const account = () => process.env.FARM_ACCOUNT_ID || getUserState()?.accountId || '';
  const accountId = account();
  const current = () => socket && socket === getWs() && isConnected()
    && /^[1-9]\d*$/.test(actor) && actor !== String(id)
    && actor === String(getUserState()?.gid) && account() === accountId;
  const eligible = () => current() && !capacityRetryAt() && isPriorityGid(id) && friendActivity.isFriendOnlineRecently(id)
    && getPauseRemainMs(accountId) <= 0 && isAutomationOn('friend', accountId)
    && isAutomationOn('friend_steal', accountId) && !getFriendBlacklist(accountId).includes(id);
  if (!eligible()) return;
  const ripeIds = fastLaneRipeLandIds(lands, id, actor, accountId);
  const recent = fastLaneRecent.get(id) || new Map();
  const now = Date.now();
  // Older sessions saved a bare timestamp. Keep the three-second cooldown
  // even when a newer partial push cancels a queued plot before dispatch.
  for (const [landId, prior] of recent) {
    if (now - (prior.at ?? prior) > 3_000) recent.delete(landId);
  }
  const stamps = new Map();
  for (const land of Array.isArray(lands) ? lands : []) {
    const landId = toNum(land?.id);
    const stamp = cropStamp(land?.plant);
    stamps.set(landId, stamp);
    const prior = recent.get(landId);
    if (prior && typeof prior === 'object' && (prior.stamp !== stamp || !ripeIds.includes(landId)))
      prior.cancelled = true;
  }
  const queued = new Map();
  for (const landId of ripeIds) {
    if (recent.has(landId)) continue;
    const ticket = { at: now, stamp: stamps.get(landId), cancelled: false };
    recent.set(landId, ticket);
    queued.set(landId, ticket);
  }
  if (!queued.size) return;
  fastLaneRecent.set(id, recent);

  // 串行化：同好友同一时刻只 1 个在途 Harvest，后到的地块并进下一次
  const prev = fastLaneInFlight.get(id) || Promise.resolve();
  const chain = () => prev.catch(() => undefined).then(async () => {
    try {
      if (!eligible()) return;
      const allowed = new Set(fastLaneRipeLandIds(lands, id, actor, accountId));
      const targets = [...queued.keys()].filter(landId => {
        const ticket = queued.get(landId);
        return !ticket.cancelled && recent.get(landId) === ticket && allowed.has(landId);
      });
      if (!targets.length) return;
      const reply = await collectFromFriend(id, targets, { all: false, current });
      if (!current() || reply === capacityStop) return;
      const got = sumHarvestItemCount(reply);
      const entered = new Map(lands.map(land => [toNum(land?.id), land]));
      const confirmed = confirmedHarvestIds(entered, reply, targets, actor, id, got.total);
      // 多地仅返果实时只能确认总数。若回包带地块但都不匹配，不能用果实覆盖冲突。
      const itemsOnly = !reply?.land?.length && got.total > 0;
      if (!confirmed.length && !itemsOnly) {
        recordEvent(accountId, 'info', 'steal', fastLaneDailyText(null, targets, lands));
        return;
      }
      const quantity = got.total || confirmed.length;
      const amount = got.total ? `${quantity} 个` : `${quantity} 块`;
      recordOperation('steal', quantity);
      log('好友', `[重点] 快车道偷菜成功：${amount}（推送直达，未进门）`, {
        module: 'friend', event: '偷好友菜', friendGid: id, priority: true,
        actions: [`偷${confirmed.length || amount}`], mode: 'fast_lane', result: 'ok',
        ...(got.detail ? { stealItems: got.detail } : {}),
      });
      recordEvent(accountId, 'info', 'steal', fastLaneDailyText(got, confirmed.length ? confirmed : targets, lands));
      if (eligible()) void sellAllFruits().catch(() => {});
    } catch { /* 已被主人收走等预期失败，静默 */ }
  });
  const run = globalThis.process?.env?.FARM_SESSION_BUSINESS === '1'
    ? require('./business-state').businessTask('friend:fast-lane-chain', chain) : chain();
  fastLaneInFlight.set(id, run);
  void run.catch(() => {}).then(() => { if (fastLaneInFlight.get(id) === run) fastLaneInFlight.delete(id); });
}

// 驻留实验（2026-09-22）：重点好友进门后不 Leave——验证服务器是否向"驻留在
// 农场里的访客"推送该农场的变化（催熟/收菜的毫秒级真·trigger 通道）。
// 实验结论出来前只对重点好友生效；非重点好友行为不变。
async function maybeLurkLeave(gid) {
  if (isPriorityGid(gid)) return;
  await leaveFriendFarm(gid);
}

async function visitFriendForSteal(friend, tally, myGid, accountId, options = {}) {
  const { gid, name } = friend;
  const session = bindVisit(gid, myGid, accountId);
  if (!session.current()) return { acted: false, entered: false };
  const diagnosticTrace = visitTrace(gid);
  const govWarnSeq = captureGovernedWarnSeq();
  const preEnter = options && options.preEnter && Number(options.preEnter.gid) === Number(gid)
    ? options.preEnter
    : null;
  let enterReply;

  const resumeAt = capacityRetryAt();
  if (resumeAt && !preEnter?.enterReply) return { acted: false, entered: false, capacityRetryAt: resumeAt };

  // 本次结果携带实际 Enter 结局与发起代次（'real'=本次真实 Enter，'reused'=
  // 复用哨兵预进门，epoch 为该次 Enter 的代次）：暂停状态机据此区分
  // "真实 Enter 成功"与"复用旧回复"，成功只能由真实 Enter 证明。
  let enterOutcome = 'none';
  let enterEpoch = 0;

  if (preEnter && preEnter.enterReply) {
    // 哨兵预进门驻留：直接复用 Enter 回复。地块状态到点可能变化，成熟判定
    // 由后续 CheckCanOperate/Harvest 的服务端应答兜底，本地分析仅做选择。
    // 复用不重发 Enter 也不记账（发起处已登记），只透传其代次。
    enterReply = preEnter.enterReply;
    enterOutcome = 'reused';
    enterEpoch = toNum(preEnter.epochAtSend) || 0;
  } else {
    const wlAttempt = noteWatchlistEnter(gid);
    enterOutcome = 'real';
    enterEpoch = wlAttempt ? wlAttempt.epoch : 0;
    try {
      enterReply = await enterFriendFarm(gid, session.current);
      settleWatchlistEnter(wlAttempt);
    } catch (err) {
      enterOutcome = 'failed';
      if (!session.current()) return { acted: false, entered: false, enterOutcome, enterEpoch };
      settleWatchlistEnter(wlAttempt, err);
      const handled = handleFriendEnterError(gid, name, err);
      if (handled.handled) {
        if (handled.kind === 'blacklist') unwatchFriend(gid);
        return { acted: false, entered: false, enterOutcome, enterEpoch };
      }
      if (!wireGovernedEnterWarn('enter_steal', err, govWarnSeq)) {
        logWarn('好友', `进入 ${name} 农场失败: ${err.message}`, {
          module: 'friend',
          event: '进入农场',
          result: 'error',
          friendName: name,
          friendGid: gid,
        });
      }
      return { acted: false, entered: false, enterOutcome, enterEpoch };
    }
  }

  if (!session.current()) return { acted: false, entered: true, enterOutcome, enterEpoch };
  // 好友实时在场信号（同 visitFriend）：统一走 noteEnterPresence。
  // 2026-09-26 验收修复：空地块早退之前记录，所有进门路径不漏。
  try {
    const presence = enterReply?.__friendPresence || friendActivity.noteEnterPresence(gid, enterReply);
    if (presence.onlineEdge) {
      recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'friend_online',
        `好友上线：${friendActivity.resolveFriendDisplayName(gid, name)}`);
    }
  } catch { /* 证据记录失败不影响进门主流程 */ }

  const lands = enterReply.lands || [];
  if (lands.length === 0) {
    inspectFriendLands(gid, name, []);
    unwatchFriend(gid);
    await maybeLurkLeave(gid);
    return { acted: false, entered: true, ripeAtMs: 0, stealSettled: !options.linkedTarget && Array.isArray(enterReply.lands), enterOutcome, enterEpoch };
  }

  const inspectResult = inspectFriendLands(gid, name, lands) || {};
  const plantBlacklist = getPlantBlacklist(accountId);
  const analysis = analyzeFriendLands(lands, myGid, name, { plantBlacklist, automaticSteal: true, accountId, hostGid: gid });
  const ripeAtMs = nextStealVisitAt(inspectResult.ripeAt, analysis.nextStealAt);
  const linked = options.linkedTarget;
  if (linked) {
    const { cropStamp } = require('./linked-harvest');
    const currentPlots = new Set(lands.filter(land => {
      const id = toNum(land.id);
      return linked.landIds.has(id) && linked.crops[id] && linked.crops[id] === cropStamp(land.plant)
        && !land.plant.stealers?.some(actor => String(actor) === String(myGid));
    }).map(land => toNum(land.id)));
    analysis.stealable = toNum(enterReply.basic?.gid) === gid
      ? analysis.stealable.filter(id => currentPlots.has(id)) : [];
  }
  const actionLogs = [];
  let stealAttemptFailed = false;

  if (!analysis.stealable.length) {
    await maybeLurkLeave(gid);
    return { acted: false, entered: true, ripeAtMs, stealSettled: !linked, enterOutcome, enterEpoch };
  }

  // Steal
  let stealSettled = false;
  if (analysis.stealable.length > 0 && !capacityRetryAt() && session.allowed('friend_steal') && (!linked || linked.current())) {
    const canOp = await checkCanOperateRemote(gid, FRIEND_HARVEST_OPERATION_ID, linked ? { requireConfirmation: true } : undefined);
    if (!session.current()) return { acted: false, entered: true, enterOutcome, enterEpoch };
    if (canOp.deferred === true) { stealAttemptFailed = true; noteVisitFailure(diagnosticTrace, 'precheck', analysis.stealable.length, null); }
    if (canOp.canOperate && (!linked || linked.current())) {
      const stealCount = canOp.canStealNum > 0
        ? canOp.canStealNum
        : analysis.stealable.length;
      const targetLands = [...new Set(analysis.stealable.slice(0, stealCount))];
      const { stolen, stolenQty, stolenItems, stolenNames, interrupted } =
        await stealVisitBatch(gid, targetLands, analysis, diagnosticTrace, lands, myGid, session, linked);
      if (!session.current()) return { acted: false, entered: true, enterOutcome, enterEpoch };
      stealSettled = !linked && stolen === analysis.stealable.length;
      reportPrecheckOutcome(canOp, '偷菜', targetLands.length, stolen);
      if (interrupted) stealAttemptFailed = true;
      if (stolen > 0) {
        const namesStr = [...new Set(stolenNames)].join('/');
        actionLogs.push(`偷${stolen}${namesStr ? `(${namesStr})` : ''}`);
        tally.steal += stolen;
        recordOperation('steal', stolenQty || stolen);
        recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'steal',
          stolenQty > 0
            ? `偷取 ${name} ${stolenQty} 个（${stolen} 块地${namesStr ? `，${namesStr}` : ''}）`
            : `偷取 ${name} ${stolen} 块地${namesStr ? `（${namesStr}）` : ''}`);
        if (stolenItems.length) {
          log('好友', `偷菜到手物品：${stolenItems.join(' | ')}`, {
            module: 'friend', event: 'steal_items_detail', friendGid: gid, result: 'ok',
          });
        }
      } else if (targetLands.length > 0) {
        // 已确认有可偷地块且服务端允许操作，但本轮没有采摘成功。
        // 告诉调度器保留短时成熟重试，不能误当成“已被偷光”清掉 due。
        stealAttemptFailed = true;
      }
    }
  }

  if (actionLogs.length > 0) {
    const priority = isPriorityGid(gid);
    log('好友', `${priority ? '[重点] ' : ''}${name}: ${actionLogs.join('/')}`, {
      module: 'friend',
      event: '偷好友菜',
      result: 'ok',
      friendName: name,
      friendGid: gid,
      actions: actionLogs,
      ...(priority ? { priority: true } : {}),
    });
  }

  await maybeLurkLeave(gid);
  return {
    acted: actionLogs.length > 0,
    entered: true,
    ripeAtMs,
    retryNeeded: stealAttemptFailed && !capacityRetryAt() && isPriorityGid(gid),
    ...(!stealSettled && capacityRetryAt() ? { capacityRetryAt: capacityRetryAt() } : {}),
    stealSettled,
    enterOutcome,
    enterEpoch,
  };
}

// ===== Visit friend for help only =====

/**
 * Visit a friend specifically to help (water/weed/bug).
 * Honors experience limit. Guard dog friends bypass the limit.
 */
async function visitFriendForHelp(friend, tally, myGid, accountId, ignoreExpLimit = false, expLimitMode = false) {
  if (isAutomationOn('friend_steal') && stealIsDue()) return { acted: false, entered: false };
  const { gid, name } = friend;
  const session = bindVisit(gid, myGid, accountId);
  if (!session.current()) return { acted: false, entered: false };
  let stopVisit = false;
  const govWarnSeq = captureGovernedWarnSeq();
  const expLimitEnabled = !!isAutomationOn('friend_help_exp_limit');
  const checkExpLimit = expLimitEnabled && !ignoreExpLimit;

  if (!checkExpLimit) setCanGetHelpExp(true);

  // Skip if exp limit reached and no guard dog
  if (checkExpLimit && !getCanGetHelpExp() && !friend.hasGuardDog) {
    return { acted: false, entered: false };
  }

  let enterReply;
  const wlAttempt = noteWatchlistEnter(gid);
  try {
    enterReply = await enterFriendFarm(gid, session.current);
    settleWatchlistEnter(wlAttempt);
  } catch (err) {
    if (!session.current()) return { acted: false, entered: false };
    settleWatchlistEnter(wlAttempt, err);
    const handled = handleFriendEnterError(gid, name, err);
    if (handled.handled) {
      if (handled.kind === 'blacklist') unwatchFriend(gid);
      return { acted: false, entered: false };
    }
    if (!wireGovernedEnterWarn('enter_help', err, govWarnSeq)) {
      logWarn('好友', `进入 ${name} 农场失败: ${err.message}`, {
        module: 'friend',
        event: '进入农场',
        result: 'error',
        friendName: name,
        friendGid: gid,
      });
    }
    return { acted: false, entered: false };
  }

  if (!session.current()) return { acted: false, entered: true };
  // 缓存只用于选人。换狗或缺少当次进场证据时，按普通好友的经验限制处理。
  const hasGuardDog = toNum(enterReply.__briefDogInfo?.dogId) === 90021;

  // 帮助进门也产出在场证据（与其他进门路径共用 noteEnterPresence，
  // 在线证据生产/消费口径与面板 online 定义一致）
  try {
    const presence = enterReply?.__friendPresence || friendActivity.noteEnterPresence(gid, enterReply);
    if (presence.onlineEdge) {
      recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'friend_online',
        `好友上线：${friendActivity.resolveFriendDisplayName(gid, name)}`);
    }
  } catch { /* 证据记录失败不影响进门主流程 */ }

  const lands = enterReply.lands || [];
  if (lands.length === 0) {
    inspectFriendLands(gid, name, []);
    unwatchFriend(gid);
    await leaveFriendFarm(gid);
    return { acted: false, entered: true, ripeAtMs: 0 };
  }

  const inspectResult = inspectFriendLands(gid, name, lands) || {};
  const ripeAtMs = Number(inspectResult.ripeAt) || 0;

  const analysis = analyzeFriendLands(lands, myGid, name, { hostGid: gid });
  const actionLogs = [];

  const entered = new Map(lands.map(land => [toNum(land.id), land]));
  const helpOptions = [
    {
      id: 0x2715,             // 10005 = weed
      list: analysis.needWeed,
      fn: helpWeed,
      key: 'weed',
      name: '草', action: '除草',
      record: 'helpWeed',
    },
    {
      id: 0x2716,             // 10006 = bug
      list: analysis.needBug,
      fn: helpInsecticide,
      key: 'bug',
      name: '虫', action: '除虫',
      record: 'helpBug',
    },
    {
      id: 0x2717,             // 10007 = water
      list: analysis.needWater,
      fn: helpWater,
      key: 'water',
      name: '水', action: '浇水',
      record: 'helpWater',
    },
  ];

  for (const opt of helpOptions) {
    const useExpCheck = !hasGuardDog && checkExpLimit;
    if (opt.list.length > 0 && helpAllowed(session, opt, useExpCheck)) {
      const canOp = await checkCanOperateRemote(gid, opt.id);
      if (!session.current()) return { acted: false, entered: true };
      if (!canOp.canOperate) noteHelpStop(opt, canOp);
      if (canOp.deferred === true) { stopVisit = true; break; }
      if (canOp.canOperate) {
        const okCount = await helpAutomatically(session, gid, entered, opt, useExpCheck, () => { stopVisit = true; });
        if (!session.current()) return { acted: false, entered: true };
        reportPrecheckOutcome(canOp, opt.action, opt.list.length, okCount);
        if (okCount > 0) {
          actionLogs.push(`${opt.name}${okCount}`);
          tally[opt.key] += okCount;
          recordOperation(opt.record, okCount);

          if (expLimitMode && hasGuardDog) {
            log('好友', `[护主犬好友] ✅ ${name}: 除${opt.name}${okCount}`, {
              module: 'friend',
              event: '护主犬好友帮助成功',
              friendName: name,
              operation: opt.name,
              count: okCount,
            });
          }
          if (!stopVisit) await randomDelay(300, 900);
        }
        if (stopVisit) break;
      }
    }
  }

  if (!session.current()) return { acted: false, entered: true };
  if (actionLogs.length > 0) {
    log('好友', `${name}: ${actionLogs.join('/')}`, {
      module: 'friend',
      event: '帮助好友',
      result: 'ok',
      friendName: name,
      friendGid: gid,
      actions: actionLogs,
    });
  }

  await leaveFriendFarm(gid);
  if (stopVisit) return { acted: actionLogs.length > 0, entered: true, ripeAtMs, retryNeeded: true };
  return { acted: actionLogs.length > 0, entered: true, ripeAtMs };
}

// ===== 在线自动捣乱（面板 per-friend 开关，friend-auto-bad 调度调用）=====

/**
 * 随机选 1-3 块可放地块。cap<=0 或无地块时返回空数组——零额度绝不
 * slice 一块（旧实现的 Math.max(1, n) 会在额度为 0 时仍发一次请求）。
 */
function pickRandomLands(list, cap) {
  const shuffled = [...(Array.isArray(list) ? list : [])].sort(() => Math.random() - 0.5);
  const n = Math.min(Number(cap) || 0, shuffled.length, 1 + Math.floor(Math.random() * 3));
  return n > 0 ? shuffled.slice(0, n) : [];
}

/**
 * 对在线好友随机放虫/放草。虫与草相互独立：一方无可放地块/额度/失败
 * 不阻断另一方；总每日额度为 0 时零请求直接返回。
 * impl.guard（可选）在每种写动作前复查：返回 false 立即停止剩余写
 * （暂停/移出名单/让步/代际失效），reasons 记 <kind>_aborted。
 * 返回 { bug, weed, reasons, aborted }（固定原因码，供日志与调度退避归因）。
 * impl 仅供 core/test 注入网络替身，生产留空走真实协议。
 */
async function placeAutoBadItems(gid, analysis, tally, impl = {}) {
  const checkCanOperate = impl.checkCanOperate || checkCanOperateRemote;
  const putInsects = impl.putInsects || putInsectsDetailed;
  const putWeeds = impl.putWeeds || putWeedsDetailed;
  const badRemaining = impl.badRemaining || getBadRemainingTimes;
  const remainingFor = impl.remainingFor || ((opId, limit) => getRemainingTimes(opId, limit));
  const guard = impl.guard || null;
  const result = { bug: 0, weed: 0, reasons: [], aborted: false };

  if (badRemaining() <= 0) {
    result.reasons.push('cap_zero');
    return result;
  }

  const place = async (kind, list, opId, putFn, tallyKey) => {
    // 写动作前复查（2026-09-26 验收）：进门是异步的，进门期间守卫可能翻转
    if (guard && !guard()) {
      result.aborted = true;
      result.reasons.push(`${kind}_aborted`);
      return;
    }
    const remaining = Math.min(remainingFor(opId, BAD_DAILY_LIMIT), badRemaining());
    if (remaining <= 0) {
      result.reasons.push(`${kind}_cap_zero`);
      return;
    }
    if (!Array.isArray(list) || list.length === 0) {
      result.reasons.push(`no_${kind}_plots`);
      return;
    }
    // 单项 check+put 独立 try：虫的远程检查抛错不得跳过草，也不得让
    // 调用方失去 Leave 机会；错误只记固定原因码
    try {
      const canOp = await checkCanOperate(gid, opId);
      if (!canOp || !canOp.canOperate) {
        result.reasons.push(`${kind}_denied`);
        return;
      }
      // 远程 check 是异步的：等待期间暂停/stop/移出名单必须零写——
      // check 完成后、紧贴 put 前再查一次 guard
      if (guard && !guard()) {
        result.aborted = true;
        result.reasons.push(`${kind}_aborted`);
        return;
      }
      const targets = pickRandomLands(list, remaining);
      if (targets.length === 0) {
        result.reasons.push(`no_${kind}_targets`);
        return;
      }
      try {
        const put = await putFn(gid, targets, guard);
        if (put?.aborted) result.aborted = true;
        reportPrecheckOutcome(canOp, kind === 'bug' ? '放虫' : '放草', targets.length, put?.ok || 0);
        if (put && put.ok > 0) {
          result[kind] += put.ok;
          tally[tallyKey] += put.ok;
        } else {
          result.reasons.push(`${kind}_rejected`);
        }
      } catch {
        reportPrecheckOutcome(canOp, kind === 'bug' ? '放虫' : '放草', targets.length, 0);
        result.reasons.push(`${kind}_error`);
      }
    } catch {
      result.reasons.push(`${kind}_error`);
    }
    if (kind === 'bug' && !result.aborted && analysis?.canPutWeed?.length && badRemaining() > 0
      && remainingFor(PUT_WEED_OPERATION_ID, BAD_DAILY_LIMIT) > 0) await randomDelay(500, 1500);
  };

  await place('bug', analysis && analysis.canPutBug, PUT_BUG_OPERATION_ID, putInsects, 'putBug');
  if (!result.aborted) await place('weed', analysis && analysis.canPutWeed, PUT_WEED_OPERATION_ID, putWeeds, 'putWeed');

  log('好友', `在线自动捣乱 → 放虫${result.bug}/放草${result.weed}${result.reasons.length ? `（${result.reasons.join(',')}）` : ''}`, {
    module: 'friend',
    event: '在线自动捣乱',
    result: result.bug + result.weed > 0 ? 'ok' : 'zero',
    friendGid: gid,
    putBug: result.bug,
    putWeed: result.weed,
    reasons: result.reasons,
  });
  return result;
}

/**
 * 在线捣乱专用进门：Enter 回包本身就是在线探测（at_home / last_online，
 * noteEnterPresence 统一入表），在线且未完成会话时才放虫/放草。
 * 调度方（friend-auto-bad）负责名单、守卫、会话与退避。
 * options.guard（可选）在进门后与每种写动作前复查（placeAutoBadItems
 * 内逐项执行）：返回 false 时停止剩余写并带 aborted=true 返回。
 * 返回 { entered, online, bug, weed, reason, aborted, offlineSinceMs }；
 * reason 为固定原因码；offlineSinceMs=at_home=false 且服务端下发
 * last_online 时的离线时刻（墙钟 ms，0=未知）。
 * impl 仅供 core/test 注入网络替身（enter/leave/analyze/place），
 * 生产留空走真实协议。
 */
async function visitFriendForAutoBad(friend, tally, myGid, options = {}) {
  const { gid, name } = friend;
  const allowPlace = options.allowPlace !== false;
  const guard = options.guard || null;
  const impl = options.impl || {};
  const govWarnSeq = captureGovernedWarnSeq();

  const enter = impl.enter || enterFriendFarm;
  const leave = impl.leave || leaveFriendFarm;

  let enterReply;
  // 真实 Enter 边界记账：impl.enter 仅测试注入，非重点目标记账为 no-op
  const wlAttempt = noteWatchlistEnter(gid);
  try {
    enterReply = await enter(gid);
    settleWatchlistEnter(wlAttempt);
  } catch (err) {
    settleWatchlistEnter(wlAttempt, err);
    const handled = handleFriendEnterError(gid, name, err);
    if (handled.handled) {
      if (handled.kind === 'blacklist') unwatchFriend(gid);
      return { entered: false, online: false, bug: 0, weed: 0, reason: 'enter_failed', atHome: null, atHomeDecoded: false };
    }
    if (!wireGovernedEnterWarn('enter_autobad', err, govWarnSeq)) {
      logWarn('好友', `进入 ${name} 农场失败: ${err.message}`, {
        module: 'friend',
        event: '进入农场',
        result: 'error',
        friendName: name,
        friendGid: gid,
      });
    }
    return { entered: false, online: false, bug: 0, weed: 0, reason: 'enter_failed', atHome: null, atHomeDecoded: false };
  }

  // 进门即记录 presence（含空地块早退路径），Enter 回包同时是离线探测
  // atHomeDecoded：回包里真的下发了 at_home 字段才算解码——protobuf 原型
  // 缺省值 false 不能当"下发过 false"，缺字段时 atHome=null（不下结论）
  let atHomeNow = null;
  const atHomeDecoded = Object.prototype.hasOwnProperty.call(enterReply || {}, 'at_home');
  let offlineSinceMs = 0;
  try {
    const presence = enterReply?.__friendPresence || friendActivity.noteEnterPresence(gid, enterReply);
    atHomeNow = atHomeDecoded ? !!presence.atHome : null;
    offlineSinceMs = atHomeDecoded && presence.atHome ? 0 : presence.lastOnlineMs;
    if (presence.onlineEdge) {
      recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'friend_online',
        `好友上线：${friendActivity.resolveFriendDisplayName(gid, name)}`);
    }
  } catch { /* 证据记录失败不影响进门主流程 */ }
  // 在线判定：本次进门 at_home，或 10 秒窗口内的已证实在线证据
  // （at_home/lands_push/presence_online，与快档/面板同口径）
  const online = atHomeNow || friendActivity.isFriendOnlineRecently(gid);

  // 进门是异步的：进门后先复查守卫（暂停/移出名单/让步/代际失效），
  // 失败直接离开，不再做任何写动作
  if (guard && !guard()) {
    await leave(gid);
    return { entered: true, online, bug: 0, weed: 0, reason: 'aborted', aborted: true, offlineSinceMs, atHome: atHomeNow, atHomeDecoded };
  }

  const lands = enterReply.lands || [];
  if (!online || !allowPlace || lands.length === 0) {
    if (lands.length === 0) inspectFriendLands(gid, name, []);
    await leave(gid);
    return {
      entered: true,
      online,
      bug: 0,
      weed: 0,
      reason: !online ? 'not_online' : (!allowPlace ? 'session_done' : 'no_lands'),
      offlineSinceMs,
      atHome: atHomeNow,
      atHomeDecoded,
    };
  }

  inspectFriendLands(gid, name, lands);
  const analysis = (impl.analyze || analyzeFriendLands)(lands, myGid, name, {});
  // 进入成功后 Leave 用 finally 保证：放虫/放草任何异常都不许跳过离开
  let placed = { bug: 0, weed: 0, reasons: [], aborted: false };
  try {
    placed = await placeAutoBadItems(gid, analysis, tally, { guard, ...(impl.place || {}) });
  } catch {
    placed = { bug: 0, weed: 0, reasons: ['place_error'], aborted: false };
  } finally {
    await leave(gid);
  }
  return {
    entered: true,
    online: true,
    bug: placed.bug,
    weed: placed.weed,
    reason: placed.reasons.join(',') || null,
    aborted: placed.aborted,
    offlineSinceMs,
    atHome: atHomeNow,
    atHomeDecoded,
  };
}

// ===== Exports =====
module.exports = {
  fastLaneSteal,
  fastLaneRipeLandIdsForTests: fastLaneRipeLandIds,
  runBatchWithFallback,
  doFriendOperation,
  visitFriend,
  visitFriendForSteal,
  visitFriendForHelp,
  visitFriendForAutoBad,
  placeAutoBadItems,
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState, restoreContainer } = require('./business-state');
  const { plots } = require('./friend-harvest-evidence');
  registerDataState('services/friend-visit.js', () => ({ fastLaneRecent, plots, harvestHold }), value => {
      harvestHold = value.harvestHold ?? null;
      restoreContainer(fastLaneRecent, value.fastLaneRecent);
      restoreContainer(plots, value.plots ?? new Map());
  }, { idle: () => fastLaneInFlight.size === 0, optionalKeys: ['plots', 'harvestHold'],
    validate({ harvestHold: hold }) {
      if (hold != null && (typeof hold.owner !== 'string' || !hold.owner || !Number.isSafeInteger(hold.until)
        || Object.keys(hold).some(key => key !== 'owner' && key !== 'until'))) throw new Error('Invalid harvest hold');
    } });
}
