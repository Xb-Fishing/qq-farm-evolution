const { isTerminalConnectionError } = require('../runtime/connection-errors');

// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runDailyRoutineStep = require('../services/business-state').wrapBusinessFunction('core/worker.js:runDailyRoutineStep', runDailyRoutineStep);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runDailyRoutines = require('../services/business-state').wrapBusinessFunction('core/worker.js:runDailyRoutines', runDailyRoutines);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runFarmTick = require('../services/business-state').wrapBusinessFunction('core/worker.js:runFarmTick', runFarmTick);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runHelpTick = require('../services/business-state').wrapBusinessFunction('core/worker.js:runHelpTick', runHelpTick);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runOwnHarvestStrike = require('../services/business-state').wrapBusinessFunction('core/worker.js:runOwnHarvestStrike', runOwnHarvestStrike);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runSentinelStrike = require('../services/business-state').wrapBusinessFunction('core/worker.js:runSentinelStrike', runSentinelStrike);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runStealTick = require('../services/business-state').wrapBusinessFunction('core/worker.js:runStealTick', runStealTick);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runUnifiedTick = require('../services/business-state').wrapBusinessFunction('core/worker.js:runUnifiedTick', runUnifiedTick);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  startBot = require('../services/business-state').wrapBusinessFunction('core/worker.js:startBot', startBot);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  stopBot = require('../services/business-state').wrapBusinessFunction('core/worker.js:stopBot', stopBot);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  probeFriendSummaryDrift = require('../services/business-state').wrapBusinessFunction('core/worker.js:probeFriendSummaryDrift', probeFriendSummaryDrift);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  handleApiCall = require('../services/business-state').wrapBusinessFunction('core/worker.js:handleApiCall', handleApiCall);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getDailyGiftOverview = require('../services/business-state').wrapBusinessFunction('core/worker.js:getDailyGiftOverview', getDailyGiftOverview);
}
const process = require('node:process');
const { parentPort, workerData } = require('node:worker_threads');

const { CONFIG } = require('../config/config');
const { setIdleProtectionUntil, getIdleProtectionUntil, planIdleProtection } = require('../utils/idle-protection');
const {
    gaussianInt,
    randInt,
    maybeStretchDelay,
    idleNapMs,
    markStealDueAt,
    stealIsDue,
    stealIsImminent,
    getStealDueAt,
    stealOverdueBackoffMs,
    stealRediscoveryDelayMs,
    markOwnHarvestDueAt,
    ownHarvestIsDue,
    ownHarvestIsImminent,
    markIdleQuietUntil,
} = require('../utils/behavior');
const { getLevelExpProgress } = require('../config/gameConfig');
const {
    getAutomation,
    getFriendBadTarget,
    getPreferredSeed,
    getConfigSnapshot,
    applyConfigSnapshot,
    getFriendQuietHours,
    getPauseRemainMs,
} = require('../models/store');
const {
    checkAndClaimEmails,
    getEmailDailyState
} = require('../services/email');
const {
    checkFarm,
    startFarmCheckLoop,
    stopFarmCheckLoop,
    refreshFarmCheckLoop,
    getLandsDetail,
    getAvailableSeeds,
    runFarmOperation,
    runFertilizerByConfig,
    NORMAL_FERTILIZER_ID,
    ORGANIC_FERTILIZER_ID,
    fertilize,
    removePlant,
    harvestOwnAtMaturity,
    deferOwnHarvestSale,
    flushOwnPriorityDeferred,
    getNextMatureInMs,
    getNextMatureDueAtMs
} = require('../services/farm');
const {
    checkFriends,
    startFriendCheckLoop,
    stopFriendCheckLoop,
    refreshFriendCheckLoop,
    runBadOnceOnStartup,
    runGoldenBugPlacement,
    getFriendsList,
    getFriendLandsDetail,
    doFriendOperation,
    getFriendDogInfo,
    batchGetFriendDogInfo,
    syncFriendsFromGids,
    fetchFriendsDogInfo,
    getNextStealDueAtMs,
    getNextFarmSummaryWakeAt, isFarmSummaryReadActive,
    hasPartialFriendStealTimes,
    getNextWatchlistStealDueAtMs,
    setArmStealWakeCallback,
    getWatchlistWakeBeforeMs,
    delFriend
} = require('../services/friend');
const { mergeDueAt } = require('../services/steal-schedule');
const { getNextWatchDueAt, inspectFriendLands, getDueWatchFriends } = require('../services/fertilizer-watch');
const { getInteractRecords } = require('../services/interact');
const { processInviteCodes } = require('../services/invite');
const {
    autoBuyFertilizer,
    checkAndBuyFertilizerBoth,
    buyFreeGifts,
    getFreeGiftDailyState
} = require('../services/mall');
const {
    performDailyMonthCardGift,
    getMonthCardDailyState
} = require('../services/monthcard');
const {
    performDailyVipGift,
    getVipDailyState
} = require('../services/qqvip');
const {
    createScheduler,
    getSchedulerRegistrySnapshot
} = require('../services/scheduler');
const {
    isDailyRoutineDone,
    markDailyRoutineDone,
    hasManualAdGift,
} = require('../services/daily-routine-state');
const {
    performDailyShare,
    getShareDailyState
} = require('../services/share');
const {
    resetSessionGains,
    recordOperation,
    initStatsWithPersistence,
    saveStats
} = require('../services/stats');
const {
    initStatusBar,
    setStatusPlatform,
    setRecordGoldExpHook,
    statusData
} = require('../services/status');
const {
    cleanupTaskSystem,
    checkAndClaimTasks,
    getTaskClaimDailyState,
    getTaskDailyStateLikeApp,
    getGrowthTaskStateLikeApp
} = require('../services/task');
const {
    sellAllFruits,
    getBag,
    getBagItems,
    openFertilizerGiftPacksSilently
} = require('../services/warehouse');
const {
    connect,
    stopNetwork,
    getWs,
    getUserState,
    networkEvents,
    pauseAceReports,
    resumeAceReports,
    getBreakerState,
    getRanchSceneState,
} = require('../utils/network');
const { loadProto } = require('../utils/proto');
const { setLogHook, log, toNum } = require('../utils/utils');

// 设置环境变量中的账号ID
if (parentPort && workerData && workerData.accountId && !process.env.FARM_ACCOUNT_ID) {
    process.env.FARM_ACCOUNT_ID = String(workerData.accountId);
}

// ==================== IPC 通信 ====================

/** 发送消息给主进程 */
function sendToMaster(message) {
    if (process.send) {
        process.send(message);
        return;
    }
    if (parentPort) {
        parentPort.postMessage(message);
    }
}

const plantingReminders = require('../services/linked-planting-reminder');
const { linkedHarvest, isCurrentLink, currentDelivery } = require('../services/linked-harvest');
linkedHarvest.bind(sendToMaster);

async function onLinkedHarvestReady(msg) {
    const accountId = process.env.FARM_ACCOUNT_ID;
    const gid = toNum(getUserState()?.gid);
    if (!loginReady || !isRunning || !gid || accountId !== msg.mainId || gid === Number(msg.smallGid)
        || !Array.isArray(msg.landIds) || !msg.landIds.length) return;
    const current = () => currentDelivery(msg) && loginReady && isRunning
        && toNum(getUserState()?.gid) === gid && isCurrentLink(msg.smallId, accountId, msg.linkId);
    if (!current()) return;
    sendToMaster({ type: 'linked_harvest_actor', sourceEpoch: process.env.FARM_SESSION_EPOCH || '', at: Date.now(), smallId: msg.smallId,
        smallGid: msg.smallGid, mainGid: gid, linkId: msg.linkId });
    const automation = getAutomation();
    linkedHarvest.noteReady(msg, automation.friend && automation.friend_steal, log);
    if (friendSyncPaused || pauseRemainMsNow() > 0 || !automation.friend || !automation.friend_steal
        || !require('../runtime/linked-account-wire').supportsLinkedHarvestGuard()) return;
    await checkFriends({ onlySteal: true, linkedTarget: {
        gid: Number(msg.smallGid), landIds: new Set(msg.landIds), crops: msg.crops || {}, current,
        wireGuard: { role: 'visitor', smallId: msg.smallId, mainId: accountId, linkId: msg.linkId,
          gameGid: gid, smallGid: msg.smallGid, at: msg.at,
          smallGeneration: msg.smallGeneration, mainGeneration: msg.mainGeneration },
    } });
}

/** 监听主进程消息 */
let sessionMasterHandler = null;
function onMasterMessage(handler) {
    if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') { sessionMasterHandler = handler; return; }
    if (process.send) process.on('message', handler);
    if (parentPort) parentPort.on('message', handler);
}

/** 退出 Worker 进程 */
function exitWorker(code = 0) {
    if (parentPort) {
        try { parentPort.close(); } catch { }
    }
    setImmediate(() => process.exit(code));
}

// ==================== 格式化工具 ====================

function pad2(num) {
    return String(num).padStart(2, '0');
}

function formatLocalDateTime24(date = new Date()) {
    const d = date instanceof Date ? date : new Date();
    const yyyy = d.getFullYear();
    const mm = pad2(d.getMonth() + 1);
    const dd = pad2(d.getDate());
    const hh = pad2(d.getHours());
    const min = pad2(d.getMinutes());
    const ss = pad2(d.getSeconds());
    return `${yyyy  }-${  mm  }-${  dd  } ${  hh  }:${  min  }:${  ss}`;
}

// ==================== 日志/统计钩子 ====================

setLogHook((tag, msg, isWarn, meta) => {
    let observed = { tag, meta: meta || {} };
    try {
        observed = require('../services/automation-observability').observeAutomationLog(
            process.env.FARM_ACCOUNT_ID || '', tag, msg, isWarn, meta || {});
    } catch { /* Optional observation must never drop the original runtime log. */ }
    sendToMaster({
        type: 'log',
        data: {
            time: formatLocalDateTime24(new Date()),
            tag: observed.tag,
            msg,
            isWarn,
            meta: observed.meta
        }
    });
});

setRecordGoldExpHook((gold, exp) => {
    const { recordGoldExp } = require('../services/stats');
    recordGoldExp(gold, exp);
    sendToMaster({
        type: 'stat_update',
        data: { gold, exp }
    });
});

// ==================== 全局状态 ====================

let isRunning = false;
let loginReady = false;
let appliedConfigRevision = 0;
let unifiedSchedulerRunning = false;

// ==================== 工具函数 ====================

/** 判断是否是瞬时网络错误（可忽略） */
function isTransientNetworkError(err) {
    const msg = String(err && err.message || '');
    if (!msg) return false;
    return ['连接未打开', '请求超时', '请求已中断', '连接关闭', '发送失败', '请求队列已满']
        .some(text => msg.includes(text));
}

// ==================== 农场/好友/偷菜 Tick 任务 ====================

let farmTaskRunning = false;
let nextFarmRunAt = 0;
let lastStatusHash = '';
let lastStatusSentAt = 0;
let onSellGain = null;
let onFarmHarvested = null;
let onOwnMaturityChanged = null;
let onDogSkillGiftPending = null;
let harvestSellRunning = false;
let onWsError = null;
let onDisconnectHandler = null;
let onClientVersionUpdate = null;
let wsErrorHandledAt = 0;
let lastDailyRunDate = '';
let lastDailyAttemptAt = 0;
let friendSyncPaused = false;

const workerScheduler = createScheduler('worker');
let ripenClock;
function initializeScheduledRipen() {
    if (!ripenClock) {
        const { createRipenClock } = require('../services/scheduled-ripen-clock');
        const legacyBusinessTimers = process.env.FARM_SESSION_BUSINESS === '1' && !workerScheduler.bindCheckpointScope;
        ripenClock = createRipenClock({
            scheduler: legacyBusinessTimers ? null : createScheduler('scheduled-ripen'),
            runDue: callback => require('../services/business-state').businessProducer('scheduled-ripen:daily-ripen', callback),
            state: require('../services/scheduled-ripen-state'),
            accountId: () => process.env.FARM_ACCOUNT_ID,
            connection: () => {
                const socket = isRunning && loginReady ? getWs() : null;
                return socket?.readyState === 1 ? { socket, gid: getUserState()?.gid } : null;
            },
            paused: () => friendSyncPaused || pauseRemainMsNow() > 0,
            run: options => require('../services/scheduled-ripen').runScheduledRipening(options),
            report: result => log('农场', `定时催熟：${result.message}`, {
                module: 'farm', event: '定时催熟', result: result.status,
            }),
        });
    }
    return ripenClock;
}

function refreshScheduledRipen() {
    initializeScheduledRipen().refresh();
}


/** 每日任务是否启用 */
function isDailyRoutineEnabled() { return true; }

async function runDailyRoutineStep(key, runner, getState, force = false) {
    if (pauseRemainMsNow() > 0) { lastDailyRunDate = ''; return; }
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    if (!force && key !== 'email_rewards' && isDailyRoutineDone(accountId, key)) return;
    await runner(force);
    const state = typeof getState === 'function' ? getState() : null;
    if (state && state.doneToday) markDailyRoutineDone(accountId, key, new Date(), state);
}

/** 获取当天日期键 */
function getLocalDateKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y  }-${  m  }-${  day}`;
}

// ==================== 每日任务 ====================

async function runDailyRoutines(force = false) {
    if (!loginReady || friendSyncPaused || pauseRemainMsNow() > 0) return;
    try {
        await runDailyRoutineStep('email_rewards', checkAndClaimEmails, getEmailDailyState, force);
        await runDailyRoutineStep('daily_share', performDailyShare, getShareDailyState, force);
        await runDailyRoutineStep('month_card_gift', performDailyMonthCardGift, getMonthCardDailyState, force);
        await runDailyRoutineStep('mall_free_gifts', buyFreeGifts, getFreeGiftDailyState, force);
        await runDailyRoutineStep('vip_daily_gift', performDailyVipGift, getVipDailyState, force);
    } catch (err) {
        log('系统', `每日任务调度失败: ${  err.message}`, {
            module: 'system',
            event: '每日任务',
            result: 'error'
        });
    }
}

function stopDailyRoutineTimer() {
    workerScheduler.clear('daily_routine_interval');
}

function startDailyRoutineTimer() {
    stopDailyRoutineTimer();
    // A paused start is still pending; the interval must catch it up after resume.
    lastDailyRunDate = pauseRemainMsNow() > 0 ? '' : getLocalDateKey();
    // 完成态按账号落盘；worker/主进程重启不再把当天已完成项目强制重查一遍。
    lastDailyAttemptAt = Date.now();
    runDailyRoutines(false).catch(() => null);

    // 每 60 秒检查一次日期是否变化
    workerScheduler.setIntervalTask('daily_routine_interval', 60000, onTimer_daily_routine_interval);
}

function canRunRanchAutomation(mode) {
    if (!isRunning || !loginReady || friendSyncPaused) return false;
    if (mode === 'quiet') return unifiedSchedulerRunning && pauseRemainMsNow() > 0 && !getIdleProtectionUntil();
    return pauseRemainMsNow() <= 0;
}
let unifiedTickActive = false;
const ranchScheduler = require('../services/ranch-scheduler').createRanchScheduler({
    read() {
        try { return require('../services/ranch-service').getRanchSchedule(); }
        catch { return {}; }
    },
    ready: () => unifiedSchedulerRunning && isRunning && loginReady && !friendSyncPaused,
    pauseMs: pauseRemainMsNow,
    farmStrikeDue() {
        const auto = getAutomation();
        if (ownHarvestStrikeRunning) return true;
        if (auto.friend === false || !auto.friend_steal) return false;
        const reserved = getStealDueAt();
        const now = Date.now();
        return reserved > 0 && reserved <= now && now - reserved <= 1500
            && (stealTaskRunning || (nextStealRunAt > 0 && nextStealRunAt <= now));
    },
    run: lane => require('../services/ranch-service').runRanchAutomation(lane),
    arm: delay => workerScheduler.setTimeoutTask('ranch_next_tick', delay, onTimer_ranch_next_tick),
    cancel: () => workerScheduler.clear('ranch_next_tick'),
    retryMs: () => randInt(3000, 12000),
    onStatus(reason, lane, knownAt) {
        const action = { quiet: '静默期自家牧场', farm: '自家牧场巡查', help: '好友牧场清理', steal: '好友牧场采摘' }[lane];
        const message = reason === 'farm_priority' ? `${action}暂缓，等待到点抢收结束`
            : reason === 'discover' ? '好友牧场暂无已知成熟时刻，按名单分批核对'
            : knownAt <= Date.now() ? '好友牧场已到采摘时刻，准备检查货架'
            : `好友牧场下次到点检查货架 ${formatLocalDateTime24(new Date(knownAt))}`;
        log('牧场', message, { module: 'ranch', automationCategory: 'ranch', event: 'ranch_schedule',
            logKind: 'status', result: reason, action: lane, ...(knownAt && { knownAt }) });
    },
    onError(err) {
        if (!isTransientNetworkError(err))
            log('牧场', `牧场检查暂缓 ${err.message}`, { module: 'ranch', event: '牧场检查', result: 'error' });
    },
});
function helpExperienceCapped(auto) {
    if (auto.friend_help_exp_limit !== true) return false;
    const limits = require('../services/friend-operation-limits');
    limits.checkDailyReset();
    return !limits.getCanGetHelpExp();
}

function farmCheckTimes(now, auto = getAutomation()) {
    const cropSteal = auto.friend !== false && !!auto.friend_steal;
    const cropDue = cropSteal ? resolveStealDueAt(now) : 0;
    const cropAt = cropSteal ? nextScheduledStealAt() || now : Infinity;
    let freeAt = 0;
    if (auto.farm && auto.harvest && (ownHarvestIsDue(now) || ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS, now)))
        freeAt = Math.max(ownHarvestDueAt() + 200, now + 1000);
    // A farm strike owns the shared scene through its actual attempt, including backoff.
    const ordinaryFreeAt = Math.max(freeAt, cropSteal && stealIsImminent(1500, now) ? cropAt + 200 : 0);
    const farmAt = Math.max(ordinaryFreeAt, nextFarmRunAt || now);
    const dogAt = auto.dog_auto_feed === true && !friendSyncPaused
        ? Math.max(ordinaryFreeAt, require('../services/manual-commerce').getDogAutoFeedingAt(now)) : Infinity;
    const helpExpCapped = helpExperienceCapped(auto);
    const helpEnabled = auto.friend !== false && !!auto.friend_help;
    const sharedHelpAt = Math.max(ordinaryFreeAt, nextHelpRunAt || now);
    let helpAt = Math.max(ordinaryFreeAt, Math.min(sharedHelpAt, helpRetryAt || Infinity));
    if (helpExpCapped) {
        const serverMs = require('../utils/utils').getServerTimeSec() * 1000 || now;
        const day = 86400_000;
        const resetAt = now + day - ((serverMs + 8 * 3600_000) % day);
        // 已启用的帮助保留原巡查间隔，由好友列表筛选护主犬。
        helpAt = helpEnabled ? Math.min(helpAt, resetAt) : resetAt;
    }
    return { farmAt, dogAt, helpAt, sharedHelpAt, helpEnabled, stealAt: Math.max(freeAt, cropAt), stealEnabled: cropSteal,
        knownStealAt: cropDue || Infinity, helpExpCapped, partial: cropSteal && hasPartialFriendStealTimes() };
}

function nextHelpDispatchAt(farm) {
    if (farm.helpExpCapped && ranchScheduler.getRanchSchedule().help)
        return Math.min(farm.sharedHelpAt, farm.helpAt);
    return farm.helpAt;
}

// Both panels show the ordinary patrol and help opportunities offered to the ranch.
// Earlier maturity work and retries still wake their respective dispatchers.
function sharedCheckTimes(now, ranch) {
    const farm = farmCheckTimes(now);
    const hints = ranch.getRanchSchedule();
    return { ...farm, helpAt: farm.helpExpCapped ? farm.helpAt : farm.sharedHelpAt, ranch: {
        farmEnabled: !!hints.farm, helpEnabled: !!hints.help, stealEnabled: !!hints.steal,
        farmAt: hints.farm ? farm.farmAt : Infinity, quietAt: hints.quietAt,
        helpAt: hints.help ? farm.sharedHelpAt : Infinity,
        helpExpCapped: false,
        stealAt: hints.steal ? hints.stealAt ?? Infinity : Infinity,
        knownStealAt: hints.steal ? hints.knownStealAt ?? Infinity : Infinity,
        partial: !!hints.partial,
    } };
}

function nextCheckStatus(now, checks, pauseMs) {
    const remaining = at => Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : 0;
    const resumeAt = now + pauseMs;
    const farmRemainSec = remaining(Math.min(checks.quietAt ?? Infinity, Math.max(resumeAt, checks.farmAt)));
    const helpRemainSec = remaining(Math.max(resumeAt, checks.helpAt));
    const nextSteal = remaining(Math.max(resumeAt, checks.stealAt));
    const stealPending = checks.knownStealAt <= now;
    return {
        farmRemainSec, helpRemainSec, farmEnabled: checks.farmEnabled !== false, helpEnabled: checks.helpEnabled !== false,
        helpExpCapped: checks.helpExpCapped, stealEnabled: checks.stealEnabled, stealScheduled: Number.isFinite(checks.stealAt),
        stealTimePartial: !!checks.partial, stealRemainSec: stealPending ? 0 : nextSteal,
        stealKnownRemainSec: remaining(checks.knownStealAt), stealPending, stealRetryRemainSec: stealPending ? nextSteal : 0,
        friendRemainSec: Math.max(helpRemainSec, stealPending ? 0 : nextSteal),
    };
}

function onRanchScheduleChanged() {
    if (!unifiedSchedulerRunning || !loginReady) return;
    const now = Date.now();
    const due = ranchScheduler.getRanchSchedule();
    const helpAt = due.help ? Math.min(due.helpAt, nextHelpRunAt || now) : Infinity;
    const wake = Math.min(due.farmAt, due.stealAt, helpAt) < getIdleProtectionUntil(now);
    if (wake) setIdleProtectionUntil(0);
    if (!unifiedTickActive && (wake || (due.help && helpExperienceCapped(getAutomation()))))
        scheduleUnifiedNextTick();
    ranchScheduler.refresh();
}
// Older warm checkpoints restore this interval before refreshing the unified scheduler.
function retireRanchInterval() { workerScheduler.clear('ranch_automation'); }
// Old business capsules require a callback for this exact interval key.
function retireSweetPotatoInterval() { workerScheduler.clear('sweet_potato_automation'); }
function retireRestaurantInterval() { workerScheduler.clear('restaurant_tick'); }
function quietTravelDue(now, next) {
    return require('../services/pet-travel-timing').quietDue(getFriendQuietHours(), now, getIdleProtectionUntil(now), next);
}
async function runQuietTravel() {
    const travel = require('../services/shop-travel-actions');
    const now = Date.now();
    if (quietTravelDue(now, travel.nextQuietAt?.() ?? Infinity) > now) return;
    const ws = getWs();
    await travel.tickQuiet(() => {
        const at = Date.now();
        const auto = getAutomation();
        return unifiedSchedulerRunning && isRunning && loginReady && !friendSyncPaused
            && ws === getWs() && ws?.readyState === 1 && quietTravelDue(at, at) === at
            && !farmTaskRunning && !stealTaskRunning && !isFarmSummaryReadActive()
            && !ownHarvestStrikeRunning && !(auto.farm && auto.harvest && ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS, at));
    });
}

async function onTimer_shop_travel() {
    const ws = getWs();
    const current = () => canRunActivityAction(ws);
    await require('../services/shop-travel-actions').tick(current);
    await require('../services/solar-calendar').patrol(current);

    // 仅统一调度可启动新任务。每个动作还需复查原连接、暂停状态及收获优先级。
    const canRunWish = () => unifiedTickActive && unifiedSchedulerRunning && current();
    if (!canRunWish() || snowyWishBusy || Date.now() < snowyWishRetryAt) return;
    snowyWishBusy = true;
    try {
        const wish = require('../services/snowy-wish');
        if (wish.nextAt() <= Date.now()) await wish.tick(canRunWish);
    } catch {
        snowyWishRetryAt = Date.now() + 60_000;
        log('系统', '雪乡巡查未完成，稍后重新核对进度', { module: 'system', event: '雪乡巡查', result: 'error' });
    } finally {
        snowyWishBusy = false;
    }
}

function canRunActivityAction(ws) {
    const auto = getAutomation();
    return canRunRanchAutomation() && ws === getWs() && ws?.readyState === 1
        && !farmTaskRunning && !stealTaskRunning && !isFarmSummaryReadActive()
        && !(auto.farm && auto.harvest && ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS))
        && !(auto.friend !== false && auto.friend_steal && stealIsImminent(1500));
}

// 餐厅复用统一唤醒，但独立判断到期。面板操作也可能新增或消除待核对记录。
let restaurantWakeAt = Infinity;
let restaurantGeneration = 0;
const RESTAURANT_RETRY_MS = 5000;

function refreshRestaurantSchedule(retry = false, invalidate = true) {
    const previous = restaurantWakeAt;
    if (invalidate) restaurantGeneration++;
    restaurantWakeAt = Infinity;
    if (isRunning && loginReady) {
        try {
            const at = require('../services/restaurant-service').getRestaurantNextAt();
            const now = Date.now();
            if (Number.isFinite(at)) restaurantWakeAt = retry && at <= now ? now + RESTAURANT_RETRY_MS : at;
            // 面板请求遇到旧的到期时间时，保留正在等待的场景恢复和巡查退避。
            if (!invalidate && restaurantWakeAt <= now && previous > now && previous <= now + RESTAURANT_RETRY_MS)
                restaurantWakeAt = previous;
        } catch { /* 缺少餐厅模块时保留其余业务时钟。 */ }
    }
    if (previous > 0 && restaurantWakeAt > previous && getIdleProtectionUntil() === previous)
        setIdleProtectionUntil(0);
}

async function onRestaurantTimer() {
    const generation = restaurantGeneration;
    const ws = getWs();
    const restaurantReady = (rosterReader) => {
        if (generation !== restaurantGeneration || !unifiedSchedulerRunning || !canRunRanchAutomation()
            || !ws || ws !== getWs() || ws.readyState !== 1 || getIdleProtectionUntil()
            || ownHarvestStrikeRunning || farmTaskRunning || stealTaskRunning || helpTaskRunning
            || harvestSellRunning || isFarmSummaryReadActive(rosterReader) || ranchScheduler.isRunning() || snowyWishBusy)
            return false;
        const auto = getAutomation();
        const now = Date.now();
        // 过期记录可能要等退避后才清掉。只保护临近、刚到点和仍在执行的收获。
        const reserved = (at, lead) => at > 0 && now - at <= 1500 && at - now <= lead;
        if (auto.farm && auto.harvest && reserved(ownHarvestDueAt(), OWN_HARVEST_RESERVE_MS)) return false;
        return !(auto.friend !== false && auto.friend_steal && (sentinelPreEnter || reserved(getStealDueAt(), 1500)));
    };
    // 场景锁只在发起前检查。进入餐厅后锁由本次巡查持有。
    const scene = getRanchSceneState();
    if (scene.busy || scene.recoveryRequired || !restaurantReady()) {
        restaurantWakeAt = Date.now() + RESTAURANT_RETRY_MS;
        return;
    }
    try {
        const result = await require('../services/restaurant-service').runRestaurantAutomation(restaurantReady);
        if (result?.ok === false && generation === restaurantGeneration)
            log('餐厅', result.error, { module: 'restaurant', event: '餐厅检查', result: 'deferred' });
    } catch {
        log('餐厅', '餐厅巡查未完成，稍后重试', { module: 'restaurant', event: '餐厅检查', result: 'deferred' });
    } finally {
        if (generation === restaurantGeneration) refreshRestaurantSchedule(true);
    }
}

function startRanchAutomationTimer() {
    require('../services/ranch-service').bindRanchAutomation(canRunRanchAutomation, onRanchScheduleChanged);
    retireRanchInterval();
    retireSweetPotatoInterval();
    retireRestaurantInterval();
    if (!loginReady) return;
    ranchScheduler.start();
}

// 神秘商人可能在登录后的任意时间出现；登录后先检查，并持续短周期探测。
function stopMysteryShopAutoBuyTimer() {
    workerScheduler.clear('mystery_shop_auto_buy_initial');
    workerScheduler.clear('mystery_shop_auto_buy_interval');
    workerScheduler.clear('mystery_shop_auto_buy_after_save');
}

function runMysteryShopAutoBuy() {
    if (!loginReady || pauseRemainMsNow() > 0 || getAutomation().mystery_shop_auto_buy !== true) return Promise.resolve();
    const { checkAndAutoBuyMysteryShop } = require('../services/mystery-shop');
    return checkAndAutoBuyMysteryShop();
}

function startMysteryShopAutoBuyTimer() {
    stopMysteryShopAutoBuyTimer();
    // 自排程 + 每次抖动，替代固定 10 分钟 interval（等间隔是机器指纹）；串行天然不重叠
    scheduleMysteryShopCheck(10 * 1000);
}

// ==================== 间隔计算 ====================

function normalizeIntervalRangeSec(minVal, maxVal, defaultVal) {
    const def = Math.max(1, Number.parseInt(defaultVal, 10) || 3);
    let min = Math.max(1, Number.parseInt(minVal, 10) || def);
    let max = Math.max(1, Number.parseInt(maxVal, 10) || def);
    if (min > max) [min, max] = [max, min];
    return { min, max };
}

function applyIntervalsToRuntime(intervals) {
    const iv = intervals && typeof intervals === 'object' ? intervals : {};
    const farmDefault = Math.max(2, Number.parseInt(iv.farm, 10) || 2);
    const farmRange = normalizeIntervalRangeSec(iv.farmMin, iv.farmMax, farmDefault);
    CONFIG.farmCheckIntervalMin = farmRange.min * 1000;
    CONFIG.farmCheckIntervalMax = farmRange.max * 1000;
    CONFIG.farmCheckInterval = CONFIG.farmCheckIntervalMin;

    const helpRange = normalizeIntervalRangeSec(iv.helpMin, iv.helpMax, 30);
    CONFIG.helpCheckIntervalMin = helpRange.min * 1000;
    CONFIG.helpCheckIntervalMax = helpRange.max * 1000;

    const stealRange = normalizeIntervalRangeSec(iv.stealMin, iv.stealMax, 25);
    CONFIG.stealCheckIntervalMin = stealRange.min * 1000;
    CONFIG.stealCheckIntervalMax = stealRange.max * 1000;
    CONFIG.stealRediscoveryMinutes = iv.stealRediscoveryMinutes ?? null;
}

/** 在 [minMs, maxMs] 范围内取一个偏中间的毫秒数 */
function randomIntervalMs(minMs, maxMs) {
    const min = Math.max(1, Math.floor(Number(minMs) || 3));
    const max = Math.max(min, Math.floor(Number(maxMs) || min * 2));
    return gaussianInt(min, max);
}

function ordinarySlowdownFloorMs(kind = 'farm') {
    const state = getBreakerState();
    if (!state.active || state.mode !== 'slowdown') return 0;
    const base = Math.max(30_000, Number(state.recommendedDelayMs) || 90_000);
    return kind === 'help'
        ? gaussianInt(base, Math.floor(base * 1.5))
        : gaussianInt(Math.floor(base * 0.75), Math.floor(base * 1.25));
}

/** 成熟唤醒：农场可带一点余量；偷菜几乎立刻（80-300ms） */
function capDelayByMatureInMs(delayMs, matureInMs, { steal = false } = {}) {
    if (matureInMs > 0 && matureInMs < delayMs) {
        return steal
            ? matureInMs + randInt(80, 300)
            : matureInMs + randInt(300, 2000);
    }
    return delayMs;
}

// ==================== 统一调度时间重置 ====================

function resetUnifiedSchedule({ farm = true, help = true, steal = true } = {}) {
    const now = Date.now();
    if (farm) nextFarmRunAt = now + randomIntervalMs(
        CONFIG.farmCheckIntervalMin || CONFIG.farmCheckInterval || 8000,
        CONFIG.farmCheckIntervalMax || CONFIG.farmCheckInterval || 12000
    );
    if (help) {
        helpRetryAt = 0;
        nextHelpRunAt = now + randomIntervalMs(CONFIG.helpCheckIntervalMin || 30000, CONFIG.helpCheckIntervalMax || 35000);
    }
    if (steal) {
        nextStealRunAt = now + randInt(800, 2000);
        markStealDueAt(getAutomation().friend_steal ? nextStealRunAt : 0);
    }
}

// ==================== 农场 Tick ====================

async function runFarmTick(autoConfig, onPatrol) {
    if (pauseRemainMsNow() > 0) return;
    if (farmTaskRunning || friendSyncPaused) return;
    if (autoConfig.friend !== false && autoConfig.friend_steal && (stealIsDue() || stealIsImminent(1500)) && !ownHarvestIsDue()) return;
    farmTaskRunning = true;

    try {
        onPatrol?.('farm');
        if (autoConfig.farm) await checkFarm();
        if (pauseRemainMsNow() <= 0) await flushOwnPriorityDeferred();
        if (pauseRemainMsNow() > 0) return;
        if (autoConfig.task) await checkAndClaimTasks();
        if (pauseRemainMsNow() > 0) return;
        if (autoConfig.email) await checkAndClaimEmails();
        if (pauseRemainMsNow() > 0) return;
        if (autoConfig.fertilizer_gift) await openFertilizerGiftPacksSilently();
        if (autoConfig.gold_bean_gift === true) {
            const current = () => isRunning && loginReady && !friendSyncPaused && pauseRemainMsNow() <= 0
                && !ownHarvestIsImminent(10000) && getAutomation().gold_bean_gift === true
                && !(autoConfig.friend !== false && autoConfig.friend_steal && (stealIsDue() || stealIsImminent(1500)));
            await require('../services/gold-bean-gift').tick(current).catch(error => {
                if (!['COMMERCE_BUSY', 'COMMERCE_OWNER'].includes(error.code))
                    log('仓库', '金豆豆藏品礼包检查暂缓，请核对背包和操作记录', { module: 'warehouse', event: 'gold_bean_gift_open', result: 'error' });
            });
        }
        if (autoConfig.friend !== false && !ownHarvestIsImminent(10000)) {
            await require('../services/friend-farm-items').tick(() => isRunning && loginReady && !friendSyncPaused
                && pauseRemainMsNow() <= 0 && getAutomation().friend !== false && !ownHarvestIsImminent(10000));
        }
    } catch { } finally {
        const patrol = randomIntervalMs(
            CONFIG.farmCheckIntervalMin || CONFIG.farmCheckInterval || 8000,
            CONFIG.farmCheckIntervalMax || CONFIG.farmCheckInterval || 12000
        );
        const matureMs = getNextMatureInMs();
        const horizon = nextIdleHorizonMs();
        const nap = idleNapMs(horizon, patrol, {
            maxSleepMs: idleMaxSleepMs(),
            minSleepMs: idleMinSleepMs(),
            activeMs: effectiveWakeBeforeMs(),
        });
        const nextDelay = capDelayByMatureInMs(nap, matureMs);
        const normalDelay = nextDelay >= 60_000 || (matureMs > 0 && matureMs < nextDelay)
            ? nextDelay
            : maybeStretchDelay(nextDelay);
        const delay = Math.max(normalDelay, ordinarySlowdownFloorMs('farm'));
        nextFarmRunAt = Date.now() + delay;
        logIdleSleep(delay, horizon, { activeMs: effectiveWakeBeforeMs() });
        if (autoConfig.friend !== false && autoConfig.friend_steal) armStealWake();
        farmTaskRunning = false;
    }
}

// ==================== 帮助 Tick ====================

let helpTaskRunning = false;
let nextHelpRunAt = 0;
let helpRetryAt = 0;

async function runHelpTick(autoConfig, onPatrol, helpExpCapped = false) {
    if (helpTaskRunning || friendSyncPaused) return;
    if (ownHarvestIsDue() || ownHarvestIsImminent(10_000)) return;
    if (autoConfig.friend !== false && autoConfig.friend_steal && (stealIsDue() || stealIsImminent(1500))) return;
    helpTaskRunning = true;
    let deferredUntil = 0;
    const sharedTurn = nextHelpRunAt <= Date.now();
    const retryBlocked = helpRetryAt > Date.now();
    const helpEnabled = autoConfig.friend !== false && autoConfig.friend_help;
    try {
        if (sharedTurn) onPatrol?.('help');
        if (retryBlocked) return;
        if (helpEnabled) await checkFriends({
            onlyHelp: true, onDeferred: until => { deferredUntil = until || Date.now(); },
        });
        if (!helpExpCapped && !deferredUntil && autoConfig.friend_golden_bug) await runGoldenBugPlacement();
    } catch (err) {
        if (!isTransientNetworkError(err)) {
            log('系统', `帮助巡查执行失败: ${  err.message}`, {
                module: 'system',
                event: '帮助巡查',
                result: 'error'
            });
        }
    } finally {
        if (sharedTurn) {
            const patrol = randomIntervalMs(CONFIG.helpCheckIntervalMin || 30000, CONFIG.helpCheckIntervalMax || 35000);
            const horizon = nextIdleHorizonMs();
            const delay = Math.max(ordinarySlowdownFloorMs('help'), idleNapMs(horizon, patrol, {
                maxSleepMs: idleMaxSleepMs(), minSleepMs: idleMinSleepMs(), activeMs: effectiveWakeBeforeMs(),
            }));
            nextHelpRunAt = Date.now() + delay;
            if (!deferredUntil) logIdleSleep(delay, horizon, { activeMs: effectiveWakeBeforeMs() });
        }
        if (!retryBlocked && (!helpExpCapped || helpEnabled)) helpRetryAt = deferredUntil
            ? Math.max(deferredUntil, Date.now() + Math.max(randInt(3000, 12000), ordinarySlowdownFloorMs('help')))
            : 0;
        if (autoConfig.friend !== false && autoConfig.friend_steal) armStealWake();
        helpTaskRunning = false;
    }
}

// ==================== 偷菜 Tick ====================

let stealTaskRunning = false;
let nextStealRunAt = 0;
function idleMaxSleepMs() {
    const minutes = Number((getFriendQuietHours() || {}).maxSleepMinutes) || 120;
    return Math.max(1, Math.min(720, minutes)) * 60 * 1000;
}

function idleMinSleepMs() {
    const minutes = Number((getFriendQuietHours() || {}).minSleepMinutes) || 1;
    return Math.min(idleMaxSleepMs(), Math.max(1, Math.min(720, minutes)) * 60 * 1000);
}

function idleWakeBeforeMs() {
    const minutes = Number((getFriendQuietHours() || {}).wakeBeforeMinutes) || 66;
    return Math.max(5, Math.min(180, minutes)) * 60 * 1000;
}

// 化肥一次最多催熟约 2 小时：重点监控好友在成熟前进入盯梢窗口（分钟数面板可配，
// 默认 122），普通好友仍按 wakeBeforeMinutes（默认 66 分钟）。
function effectiveWakeBeforeMs(now = Date.now()) {
    const watchlistWakeBeforeMs = getWatchlistWakeBeforeMs();
    const watchlistDue = Number(getNextWatchlistStealDueAtMs()) || 0;
    if (watchlistDue > 0 && watchlistDue - now <= watchlistWakeBeforeMs) {
        return watchlistWakeBeforeMs;
    }
    return idleWakeBeforeMs();
}

function formatIdleRemain(ms) {
    const sec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    if (sec < 60) return `${sec}秒`;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (h > 0) return m > 0 ? `${h}小时${m}分` : `${h}小时`;
    return `${m}分`;
}

let lastIdleSleepLogAt = 0;
// 「不长睡」按状态去重：同一类原因只打一次，长睡或原因类别变化后才会再打
let lastIdleAwakeReason = '';

function logIdleSleep(delayMs, horizonMs, options = {}) {
    const delay = Math.max(0, Number(delayMs) || 0);
    const horizon = Math.max(0, Number(horizonMs) || 0);
    const active = Math.max(0, Number(options.activeMs) || idleWakeBeforeMs());
    const now = Date.now();
    if (delay >= 60_000) {
        if (now - lastIdleSleepLogAt < 15_000) return;
        lastIdleSleepLogAt = now;
        lastIdleAwakeReason = '';
        const extra = horizon > 0
            ? `，距下次成熟/可偷约 ${formatIdleRemain(horizon)}`
            : '';
        log('系统', `没事做，先歇 ${formatIdleRemain(delay)} 再看${extra}`, {
            module: 'system',
            event: '空闲歇息',
            sleepMs: delay,
            horizonMs: horizon,
        });
        return;
    }
    let key = 'short';
    let reason = `本次只要 ${formatIdleRemain(delay)}`;
    if (horizon <= 0) {
        key = 'none';
        reason = '没有可等的成熟/可偷时刻';
    }
    else if (horizon <= active) {
        key = 'window';
        reason = `距下次约 ${formatIdleRemain(horizon)}，已在 ${Math.round(active / 60000)} 分钟窗口内`;
    }
    if (key === lastIdleAwakeReason) return;
    lastIdleAwakeReason = key;
    log('系统', `不长睡，${reason}，按正常巡查看`, {
        module: 'system',
        event: '空闲不歇',
        sleepMs: delay,
        horizonMs: horizon,
        wakeBeforeMs: active,
    });
}

function nextIdleHorizonMs(now = Date.now()) {
    const ownMs = getNextMatureInMs();
    const stealDue = mergeDueAt(
        Number(getNextStealDueAtMs()) || 0,
        Number(getStealDueAt()) || 0,
        getNextWatchDueAt(now)
    );
    const stealMs = stealDue > now ? stealDue - now : 0;
    const times = [ownMs, stealMs].filter((ms) => ms > 0);
    return times.length ? Math.min(...times) : 0;
}

function ownHarvestDueAt() {
    return Number(getNextMatureDueAtMs()) || 0;
}

function resolveStealDueAt(now = Date.now()) {
    return mergeDueAt(
        Number(getNextStealDueAtMs()) || 0,
        getNextWatchDueAt(now),
        Number(getNextWatchlistStealDueAtMs()) || 0
    );
}

function nextScheduledStealAt() {
    return Number(nextStealRunAt) || Number(getStealDueAt()) || 0;
}

// ==================== 自己成熟保护器：绝对墙钟长时间武装 ====================
// 服务端成熟点是秒级时间戳；结合最近一次服务器校时换算成本机毫秒墙钟，
// 健康链路在到点后 30-80ms 直接发缓存地块的 Harvest，不先做 AllLands。
const OWN_HARVEST_RESERVE_MS = 10_000;
const OWN_HARVEST_ACT_DELAY_MS = [30, 80];
const OWN_HARVEST_RETRY_WINDOWS_MS = [
    [180, 320],
    [500, 800],
    [1200, 1800],
    [3500, 5500],
    [8000, 12000],
    [20000, 30000],
];
let ownHarvestArmedFor = 0;
let ownHarvestRetryAttempt = 0;
let ownHarvestStrikeRunning = false;
let lastOwnHarvestFailureLogAt = 0;

function clearOwnHarvestGuard(clearDue = false) {
    workerScheduler.clear('own_harvest_guard');
    ownHarvestArmedFor = 0;
    ownHarvestRetryAttempt = 0;
    ownHarvestStrikeRunning = false;
    if (clearDue) markOwnHarvestDueAt(0);
}

function setOwnHarvestGuardTimer(delayMs, dueAt) {
    ownHarvestArmedFor = Number(dueAt) || 0;
    workerScheduler.setTimeoutTask('own_harvest_guard', Math.max(0, delayMs), onTimer_own_harvest_guard);
}

function scheduleOwnHarvestRetry() {
    const index = Math.min(ownHarvestRetryAttempt, OWN_HARVEST_RETRY_WINDOWS_MS.length - 1);
    const [minMs, maxMs] = OWN_HARVEST_RETRY_WINDOWS_MS[index];
    ownHarvestRetryAttempt += 1;
    setOwnHarvestGuardTimer(randInt(minMs, maxMs), ownHarvestDueAt());
}

/** 新土地快照/催熟推送到达即重排；不依赖统一 tick，也不受偷菜时钟覆盖。 */
function armOwnHarvestGuard(now = Date.now()) {
    const dueAt = ownHarvestDueAt();
    const autoConfig = getAutomation();
    if (!loginReady || !autoConfig.farm || !autoConfig.harvest || !dueAt) {
        workerScheduler.clear('own_harvest_guard');
        ownHarvestArmedFor = 0;
        markOwnHarvestDueAt(0);
        return;
    }

    markOwnHarvestDueAt(dueAt);
    if (ownHarvestArmedFor && Math.abs(ownHarvestArmedFor - dueAt) <= 5
        && workerScheduler.has('own_harvest_guard')) return;

    ownHarvestRetryAttempt = 0;
    const actDelay = dueAt > now
        ? randInt(OWN_HARVEST_ACT_DELAY_MS[0], OWN_HARVEST_ACT_DELAY_MS[1])
        : 0;
    setOwnHarvestGuardTimer(Math.max(0, dueAt - now) + actDelay, dueAt);
}

async function runOwnHarvestStrike() {
    if (ownHarvestStrikeRunning) return;
    const dueAt = ownHarvestDueAt();
    const autoConfig = getAutomation();
    if (!loginReady || !autoConfig.farm || !autoConfig.harvest || !dueAt) {
        armOwnHarvestGuard();
        return;
    }

    // Own harvest and its scoped replant outrank quiet; no quiet deadline is cleared.
    const ws = getWs();
    if (friendSyncPaused || !ws || ws.readyState !== 1) {
        scheduleOwnHarvestRetry();
        return;
    }

    ownHarvestStrikeRunning = true;
    const sessionBridge = globalThis.__farmSessionBridge;
    sessionBridge?.setOwnHarvestActive?.(true);
    let saleReady = false;
    try {
        const outcome = await harvestOwnAtMaturity();
        saleReady = outcome?.saleReady === true;
        if (outcome?.requestFarmPatrol && unifiedSchedulerRunning) {
            // Use ordinary scheduling for ranch stock reads, respecting quiet and friend deadlines.
            const patrolAt = Date.now() + 1000;
            nextFarmRunAt = Math.min(nextFarmRunAt || patrolAt, patrolAt);
            if (!unifiedTickActive) scheduleUnifiedNextTick();
        }
        if (Number(outcome && outcome.harvestedCount) > 0) {
            ownHarvestRetryAttempt = 0;
            armOwnHarvestGuard();
            armStealWake();
            return;
        }
        // 快照在执行前已被其他收获更新：只按新的墙钟重新武装，不报假成功。
        armOwnHarvestGuard();
    } catch (err) {
        // A normal farm check can already own this harvest. No second RPC was
        // sent. Keep the backoff unless its result already moved the deadline.
        if (err?.code === 'OWN_FARM_BUSY') {
            if (ownHarvestDueAt() === dueAt) scheduleOwnHarvestRetry();
            else armOwnHarvestGuard();
            return;
        }
        const now = Date.now();
        if (now - lastOwnHarvestFailureLogAt > 5000) {
            lastOwnHarvestFailureLogAt = now;
            log('农场', `到点保护收获失败，将受控重试: ${err.message}`, {
                module: 'farm',
                event: '到点保护收获',
                result: 'retry',
                dueAt,
                retryAttempt: ownHarvestRetryAttempt + 1,
            });
        }
        scheduleOwnHarvestRetry();
    } finally {
        sessionBridge?.setOwnHarvestActive?.(false);
        ownHarvestStrikeRunning = false;
        // The ordinary farm patrol can be many minutes away. Only release
        // the pending sale after replant confirmation and both guards end.
        if (saleReady && loginReady && !friendSyncPaused && !harvestSellRunning
            && getAutomation().sell && pauseRemainMsNow() <= 0 && !ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS)
            && !(autoConfig.friend !== false && autoConfig.friend_steal && (stealIsDue() || stealIsImminent(1500)))) {
            await flushOwnPriorityDeferred({ saleOnly: true });
        }
    }
}

// ==================== 好友成熟哨兵：最后几秒武装，到点即刻出手 ====================
// 自己的菜由下方独立绝对墙钟保护器负责；好友哨兵只处理偷菜，避免两种 due 共用状态。
const SENTINEL_ARM_WATCHLIST_MS = 5_000;  // 重点好友：剩 5s 武装
const SENTINEL_ARM_NORMAL_MS = 2_000;     // 普通好友：剩 2s 武装
const SENTINEL_ACT_DELAY_MS = [30, 80];   // 到点出手延迟区间
// 预进门（2026-09-22，借鉴外部参考项目的蹲守模式）：武装时提前 3s 进目标农场驻留，
// 到点 Strike 跳过 Enter 往返（省一个 RTT，100-300ms → 直接出手）。
const SENTINEL_PRE_ENTER_AHEAD_MS = 3_000;
let sentinelTimer = null;
let sentinelArmedFor = null; // { kind: 'friend', dueAt, gid? }
// 预进门驻留状态：{ gid, dueAt, enteredAt }；Strike 消费或超时清理。
let sentinelPreEnter = null;
let sentinelPreEnterTimer = null;
let sentinelPendingPreEnter = null;
let sentinelEntrySeq = 0;

function clearSentinel() {
    if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') workerScheduler.clear('sentinel_strike');
    if (sentinelTimer) {
        clearTimeout(sentinelTimer);
        sentinelTimer = null;
    }
    sentinelArmedFor = null;
    clearSentinelPreEnter();
}

function clearSentinelPreEnter() {
    if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') workerScheduler.clear('sentinel_pre_enter');
    sentinelPendingPreEnter = null;
    if (sentinelPreEnterTimer) {
        clearTimeout(sentinelPreEnterTimer);
        sentinelPreEnterTimer = null;
    }
    sentinelPreEnter = null;
}

/**
 * 打开成熟抢收紧急窗口（见 request-governor setUrgentMode）。
 * 惰性查找 globalThis.__setUrgentStrikeMode：生产路径在 worker 初始化时
 * 挂上真实实现；测试沙箱（vm context）注入同名桩即可覆盖，不需要 require。
 */
function setUrgentStrikeMode(windowMs) {
    const helper = globalThis.__setUrgentStrikeMode
        || ((ms) => { require('../services/request-governor').setUrgentMode(true, Date.now() + ms); });
    helper(windowMs);
}

/**
 * 预进门驻留：武装成立后提前 3s 进目标农场（请求治理紧急通道放行）。
 * 进门后不做任何操作，纯驻留；到点 Strike 直接发偷取请求。
 * 失败静默（连接断/被踢等）——Strike 走常规完整路径兜底。
 * 不主动 Leave：驻留过期由服务端会话管理，成功 Strike 的业务路径自己会 Leave。
 */
function armSentinelPreEnter(armed) {
    const gid = Number(armed && armed.gid) || 0;
    const dueAt = Number(armed && armed.dueAt) || 0;
    if (!gid || !dueAt) return;
    const now = Date.now();
    const aheadMs = dueAt - now;
    if (aheadMs <= 0 || aheadMs > SENTINEL_PRE_ENTER_AHEAD_MS + 1_500) return;
    clearSentinelPreEnter();
    sentinelPendingPreEnter = { stage: 'enter', gid, dueAt, id: ++sentinelEntrySeq };
    sentinelPreEnterTimer = scheduleSentinelTimer('sentinel_pre_enter', Math.max(0, aheadMs - SENTINEL_PRE_ENTER_AHEAD_MS), onSentinelPreEnterTimer);
    sentinelPreEnterTimer.unref?.();
}

/** 好友哨兵到点动作：走偷菜快路径（含抢收快路径逻辑）。 */
async function runSentinelStrike() {
    const armed = sentinelArmedFor;
    const pauseRemain = pauseRemainMsNow();
    if (armed && pauseRemain > 0) {
        sentinelTimer = scheduleSentinelTimer('sentinel_strike', pauseRemain + 100, runSentinelStrike);
        sentinelTimer.unref?.();
        return;
    }
    sentinelTimer = null;
    sentinelArmedFor = null;
    if (!armed || friendSyncPaused) return;
    const autoConfig = getAutomation();
    const startedAt = Date.now();
    const preEnter = sentinelPreEnter
        && Number(sentinelPreEnter.gid) === Number(armed.gid)
        && sentinelPreEnter.enteredAt > 0
        ? sentinelPreEnter
        : null;
    let nextFriendDue = false;
    try {
        if (autoConfig.friend_steal && !ownHarvestIsImminent(10_000)) {
            // 抢收紧急通道：到点链路（Enter/CheckCanOperate/Harvest/Leave）
            // 不被 60s 硬预算丢弃；窗口 15s，覆盖整次 Strike。
            // 注：用惰性 require 保持测试沙箱（vm context 无 require）可注入桩。
            if (typeof setUrgentStrikeMode === 'function') setUrgentStrikeMode(15_000);
            const handled = await checkFriends({
                onlySteal: true,
                onNextFriendDue: () => { nextFriendDue = true; },
                preEnter: preEnter
                    ? {
                        gid: preEnter.gid,
                        enteredAt: preEnter.enteredAt,
                        enterReply: preEnter.enterReply,
                        // 复用驻留的那次真实 Enter 的发起代次（其结局已在预进门处登记）
                        epochAtSend: Number(preEnter.epochAtSend) || 0,
                    }
                    : null,
            });
            if (preEnter) clearSentinelPreEnter();
            if (!handled) return;
            log('系统', `哨兵抢收完成，成熟到点后 ${Date.now() - startedAt}ms 出手${preEnter ? '（预进门驻留）' : ''}`, {
                module: 'system', event: '哨兵抢收', result: 'ok', preEnter: !!preEnter
            });
        }
    } catch { /* 失败交由常规 tick 兜底 */ }
    finally {
        clearSentinelPreEnter();
        // The completed attempt consumes this turn, including the last known crop maturity.
        armStealWake(Date.now(), true, nextFriendDue);
    }
}

/**
 * 每次重排偷菜唤醒时调用：最近的成熟事件进入武装区间就挂哨兵。
 * 哨兵只在武装窗口内替代唤醒抖动；到点动作本身仍是既有业务路径。
 */
function armMaturitySentinel(now = Date.now()) {
    if (friendSyncPaused) { clearSentinel(); return; }
    // 好友侧最近 due：盯梢目标(重点好友)与普通好友分开取
    const friendDue = Number(getNextStealDueAtMs()) || 0;
    const watchDue = getNextWatchDueAt(now);
    const watchlistDue = Number(getNextWatchlistStealDueAtMs()) || 0;
    const nearestFriendDue = mergeDueAt(friendDue, watchDue, watchlistDue);

    let candidate = null;
    if (nearestFriendDue > now && nearestFriendDue - now <= SENTINEL_ARM_NORMAL_MS) {
        // 普通好友目标在 2s 内
        candidate = { kind: 'friend', dueAt: nearestFriendDue, armMs: SENTINEL_ARM_NORMAL_MS };
    }
    // 重点好友 5s 窗口单独看（比普通好友宽），就武装（自己的菜已在上面处理）
    if (!candidate && nearestFriendDue > now && nearestFriendDue - now <= SENTINEL_ARM_WATCHLIST_MS) {
        const watchlistDueIn = nearestFriendDue - now;
        candidate = { kind: 'friend', dueAt: nearestFriendDue, armMs: watchlistDueIn <= SENTINEL_ARM_WATCHLIST_MS ? SENTINEL_ARM_WATCHLIST_MS : 0 };
    }

    if (!candidate) { clearSentinel(); return; }
    if (sentinelArmedFor && sentinelArmedFor.kind === candidate.kind
        && Math.abs(sentinelArmedFor.dueAt - candidate.dueAt) < 500) return; // 已武装同一目标

    clearSentinel();
    // 目标 gid：优先从到点盯梢（PREARM/HOT）解析；普通好友摘要 due 无 gid 时
    // 不做预进门（armMaturitySentinel 的合并时钟拿不到归属），Strike 走完整路径。
    const dueWatch = getDueWatchFriends(now);
    const dueGid = dueWatch.length > 0 ? Number(dueWatch[0].gid) || 0 : 0;
    sentinelArmedFor = { kind: candidate.kind, dueAt: candidate.dueAt, gid: dueGid };
    const delay = Math.max(0, candidate.dueAt - now) + randInt(SENTINEL_ACT_DELAY_MS[0], SENTINEL_ACT_DELAY_MS[1]);
    sentinelTimer = scheduleSentinelTimer('sentinel_strike', delay, runSentinelStrike);
    sentinelTimer.unref?.();
    if (dueGid) armSentinelPreEnter(sentinelArmedFor);
}

// 偷菜 due 连续「已过期仍未被一轮成功巡查清掉」的次数；恢复到未来 due 即清零。
let stealOverdueStrikes = 0;
let farmStealRetryAt = 0;
let farmDiscoveryAt = 0;

function armStealWake(now = Date.now(), checked = false, nextFriendDue = false) {
    const watchlistDue = Number(getNextWatchlistStealDueAtMs()) || 0;
    const dueAt = mergeDueAt(
        Number(getNextStealDueAtMs()) || 0,
        getNextWatchDueAt(now),
        watchlistDue
    );
    const discoveryNeeded = !dueAt || hasPartialFriendStealTimes();
    if (!discoveryNeeded) farmDiscoveryAt = 0;
    else if (!farmDiscoveryAt || (checked && farmDiscoveryAt <= now))
        farmDiscoveryAt = now + stealRediscoveryDelayMs(undefined, CONFIG.stealRediscoveryMinutes);

    const pageAt = getNextFarmSummaryWakeAt();
    armMaturitySentinel(now);
    if (dueAt > 0 && dueAt <= now) {
        if (nextFriendDue) {
            farmStealRetryAt = stealOverdueStrikes = 0;
        } else if (checked) {
            farmStealRetryAt = now + stealOverdueBackoffMs(stealOverdueStrikes);
            stealOverdueStrikes = Math.min(stealOverdueStrikes + 1, 8);
        }
        nextStealRunAt = farmStealRetryAt || now;
        markStealDueAt(nextStealRunAt);
        return;
    }

    stealOverdueStrikes = 0;
    farmStealRetryAt = 0;
    if (dueAt > now) {
        nextStealRunAt = dueAt + randInt(30, 120);
        if (farmDiscoveryAt) nextStealRunAt = Math.min(nextStealRunAt, farmDiscoveryAt);
        markStealDueAt(dueAt);
    } else {
        nextStealRunAt = farmDiscoveryAt;
        markStealDueAt(0);
    }
    if (pageAt) nextStealRunAt = Math.min(nextStealRunAt || Infinity, Math.max(pageAt, checked ? now + 2000 : now));
}

function onFarmStealEvidence() {
    const auto = getAutomation();
    if (auto.friend === false || !auto.friend_steal) { markStealDueAt(0); return; }
    const previous = nextStealRunAt;
    const now = Date.now();
    armStealWake(now);
    const knownAt = getStealDueAt();
    const wakeIdle = knownAt > 0 && knownAt < getIdleProtectionUntil(now);
    if (wakeIdle) setIdleProtectionUntil(0);
    if (!unifiedTickActive && unifiedSchedulerRunning && loginReady && (wakeIdle || !previous || nextStealRunAt < previous))
        scheduleUnifiedNextTick();
}

async function runStealTick(autoConfig) {
    if (stealTaskRunning || friendSyncPaused) return;
    stealTaskRunning = true;
    try {
        if (autoConfig.farm && autoConfig.harvest && ownHarvestIsDue()) await runOwnHarvestStrike();
        if (ownHarvestIsDue() || ownHarvestIsImminent(10_000)) return;
        let nextFriendDue = false;
        try {
            await checkFriends({ onlySteal: true, onNextFriendDue: () => { nextFriendDue = true; } });
        } finally {
            armStealWake(Date.now(), true, nextFriendDue);
        }
    } catch (err) {
        if (!isTransientNetworkError(err))
            log('系统', `偷菜巡查执行失败: ${err.message}`, { module: 'system', event: '偷菜巡查', result: 'error' });
    } finally { stealTaskRunning = false; }
}

// ==================== 统一调度器 ====================

// ===== 自定义免打扰：pauseUntil 到点前所有检测短路（WS 心跳保留，不掉线）=====
let lastPauseAnnounceAt = 0;

function pauseRemainMsNow() {
    return Math.max(0, getPauseRemainMs(process.env.FARM_ACCOUNT_ID || ''));
}

function nextActivityRewardsAt() {
    let wishAt;
    try {
        wishAt = require('../services/snowy-wish').nextAt?.() ?? Infinity;
        wishAt = Number.isFinite(wishAt)
            ? Math.max(wishAt, snowyWishRetryAt, snowyWishBusy ? Date.now() + 1000 : 0) : Infinity;
    } catch {
        // 单项策略暂不可读时，仍按其他任务的截止时间唤醒。
        wishAt = Date.now() + 60_000;
    }
    return Math.min(wishAt, require('../services/shop-travel-actions').nextAt?.() ?? Infinity,
        require('../services/solar-calendar').nextAt?.() ?? Infinity);
}

async function runUnifiedTick(onPatrol) {
    if (!unifiedSchedulerRunning || !loginReady || friendSyncPaused) return;

    // Own maturity keeps its independent guard; ordinary farm/friend work remains paused.
    armOwnHarvestGuard();
    const pauseRemain = pauseRemainMsNow();
    if (pauseRemain > 0) {
        markIdleQuietUntil(Date.now() + pauseRemain);
        pauseAceReports();
        const now = Date.now();
        if (now - lastPauseAnnounceAt > 10 * 60_000) {
            lastPauseAnnounceAt = now;
            const idleProtected = getIdleProtectionUntil(now) > now;
            log('系统', `${idleProtected ? '重点防护中' : '免打扰中'}，${formatIdleRemain(pauseRemain)}内暂停常规业务，按设置保留自家收获与补种${idleProtected ? '' : '、牧场库存供草和补栏'}`, {
                module: 'system',
                event: '免打扰',
                pauseRemainMs: pauseRemain,
            });
        }
        return;
    }

    resumeAceReports();
    markIdleQuietUntil(0);

    const now = Date.now();
    const autoConfig = getAutomation();
    const ownDue = ownHarvestDueAt();
    if (autoConfig.farm && autoConfig.harvest && ownDue > 0) {
        armOwnHarvestGuard(now);
        if (ownHarvestIsDue(now)) {
            const retryWakeAt = now + 1000;
            if (nextFarmRunAt <= retryWakeAt) nextFarmRunAt = retryWakeAt;
            if (nextHelpRunAt <= retryWakeAt) nextHelpRunAt = retryWakeAt + 300;
            if (nextStealRunAt <= retryWakeAt) nextStealRunAt = retryWakeAt + 500;
            return;
        }
        if (ownHarvestIsImminent(OWN_HARVEST_RESERVE_MS, now)) {
            // 最后十秒不再启动好友/帮助/普通农场事务，给精确定时 Harvest 留出通道。
            const resumeAt = ownDue + 200;
            if (nextFarmRunAt <= resumeAt) nextFarmRunAt = resumeAt;
            if (nextHelpRunAt <= resumeAt) nextHelpRunAt = resumeAt + 300;
            if (nextStealRunAt <= resumeAt) nextStealRunAt = resumeAt + 500;
            return;
        }
    }
    const checks = farmCheckTimes(now, autoConfig);
    if (!checks.stealEnabled) markStealDueAt(0);
    if (now >= checks.stealAt) {
        await runStealTick(autoConfig);
        return;
    }
    if (now >= checks.farmAt) await runFarmTick(autoConfig, onPatrol);
    if (pauseRemainMsNow() <= 0 && Date.now() >= nextHelpDispatchAt(checks)) await runHelpTick(autoConfig, onPatrol, checks.helpExpCapped);
    if (Date.now() >= checks.dogAt) await require('../services/manual-commerce').runDogAutoFeeding().catch(() => null);
}

function scheduleUnifiedNextTick() {
    if (!unifiedSchedulerRunning) return;
    workerScheduler.clear('unified_next_tick');

    if (!loginReady) {
        workerScheduler.setTimeoutTask('unified_next_tick', 500, onTimer_unified_next_tick);
        return;
    }

    const now = Date.now();
    const activityAt = nextActivityRewardsAt(now);
    const checks = farmCheckTimes(now);
    const helpAt = nextHelpDispatchAt(checks);
    const restaurantAt = typeof restaurantWakeAt === 'number' && !friendSyncPaused ? restaurantWakeAt : Infinity;
    const earlier = Math.min(checks.dogAt, activityAt, restaurantAt);
    if (earlier < getIdleProtectionUntil(now)) {
        setIdleProtectionUntil(earlier);
    }
    let pauseRemain = pauseRemainMsNow();
    if (pauseRemain <= 0 && getFriendQuietHours().idleProtectionEnabled === true) {
        const ranch = ranchScheduler.getRanchSchedule();
        const scene = getRanchSceneState();
        const until = planIdleProtection({
            enabled: !ranchScheduler.isRunning() && !scene.busy && !scene.recoveryRequired,
            now, farmAt: Math.min(checks.farmAt, ranch.farmAt, ranch.stealAt, earlier),
            helpAt: Math.min(helpAt, ranch.helpAt),
            ownDueAt: ownHarvestDueAt(), stealDueAt: Math.min(checks.knownStealAt, ranch.knownStealAt ?? Infinity),
            horizonMs: nextIdleHorizonMs(now), activeMs: effectiveWakeBeforeMs(now),
        });
        if (until > now) {
            setIdleProtectionUntil(until);
            pauseRemain = until - now;
            log('系统', `重点防护：空闲期间暂停业务请求，${formatIdleRemain(pauseRemain)}后恢复`, {
                module: 'system', event: '重点防护', sleepMs: pauseRemain, until,
            });
        }
    }
    if (pauseRemain > 0) {
        markIdleQuietUntil(now + pauseRemain);
        pauseAceReports();
        if (typeof ranchScheduler !== 'undefined') ranchScheduler.refresh?.();
        const nextTrip = getFriendQuietHours().enabled === true
            ? require('../services/shop-travel-actions').nextQuietAt?.() ?? Infinity : Infinity;
        const travelDelay = Number.isFinite(nextTrip) ? Math.max(100, quietTravelDue(now, nextTrip) - now) : Infinity;
        workerScheduler.setTimeoutTask('unified_next_tick', Math.min(pauseRemain, travelDelay), onTimer_unified_next_tick);
        return;
    }
    const nearest = Math.min(checks.farmAt, helpAt, checks.stealAt, earlier);
    const waitMs = Math.max(100, nearest - now);
    if (waitMs >= 60_000) {
        markIdleQuietUntil(now + waitMs);
        pauseAceReports();
    } else {
        markIdleQuietUntil(0);
        resumeAceReports();
    }

    workerScheduler.setTimeoutTask('unified_next_tick', waitMs, onTimer_unified_next_tick);
}

function startUnifiedScheduler() {
    if (unifiedSchedulerRunning) return;
    unifiedSchedulerRunning = true;
    resetUnifiedSchedule();
    armOwnHarvestGuard();
    scheduleUnifiedNextTick();
}

function stopUnifiedScheduler() {
    setIdleProtectionUntil(0);
    markIdleQuietUntil(0);
    unifiedSchedulerRunning = false;
    refreshRestaurantSchedule();
    ranchScheduler.stop();
    farmDiscoveryAt = farmStealRetryAt = stealOverdueStrikes = 0;
    helpRetryAt = 0;
    farmTaskRunning = false;
    helpTaskRunning = false;
    stealTaskRunning = false;
    markStealDueAt(0);
    clearOwnHarvestGuard(true);
    workerScheduler.clear('unified_next_tick');
}

// ==================== 配置同步 ====================

function applyRuntimeConfig(config, syncStatusAfter = false) {
    const prevAuto = getAutomation();
    let automationObservation;
    let observedConfig;
    try {
        automationObservation = require('../services/automation-observability');
        observedConfig = automationObservation.snapshotAutomationConfig(prevAuto);
    } catch { /* Configuration application does not depend on its status log. */ }
    const accountId = process.env.FARM_ACCOUNT_ID || '';

    const prevBadTarget = getFriendBadTarget(accountId);
    applyConfigSnapshot(config || {}, {
        persist: false,
        accountId
    });
    if (process.env.FARM_SESSION_BUSINESS !== '1')
        require('../services/request-governor').configurePolicy(require('../models/store').getConfigSnapshot(accountId).requestPolicy);
    try { if (observedConfig) automationObservation.logAutomationConfigChanges(observedConfig, getAutomation()); }
    catch { /* Keep the existing application and scheduling path. */ }
    if (getFriendQuietHours().idleProtectionEnabled !== true) setIdleProtectionUntil(0);

    // 配置侧意图 reconcile（2026-10-07 陈旧名单治理）：配置应用完成后、
    // 进入调度前消费用户恢复/移除意图（更新意图先于一切暂停判定）。
    // 失败不阻塞配置应用，下一次 config_sync 重试。
    try {
        require('../services/friend-orchestrator').reconcileWatchlistIntents();
    } catch { /* reconcile 失败不影响配置应用 */ }

    const revision = Number((config || {}).__revision || 0);
    if (revision > 0) appliedConfigRevision = revision;

    const intervals = config && config.intervals && typeof config.intervals === 'object'
        ? config.intervals : null;
    const { farmCheckIntervalMin, farmCheckIntervalMax, helpCheckIntervalMin, helpCheckIntervalMax, stealRediscoveryMinutes } = CONFIG;
    if (intervals) applyIntervalsToRuntime(intervals);

    if (loginReady) {
        refreshFarmCheckLoop(3000);
        refreshFriendCheckLoop(12000);
        const auto = getAutomation();
        if (require('../services/golden-fruit-sale').reviewStock(auto, prevAuto)) deferOwnHarvestSale();
        const stealEnabled = auto.friend !== false && !!auto.friend_steal;
        resetUnifiedSchedule({
            farm: !nextFarmRunAt || CONFIG.farmCheckIntervalMin !== farmCheckIntervalMin || CONFIG.farmCheckIntervalMax !== farmCheckIntervalMax,
            help: !nextHelpRunAt || CONFIG.helpCheckIntervalMin !== helpCheckIntervalMin || CONFIG.helpCheckIntervalMax !== helpCheckIntervalMax,
            steal: stealEnabled && (!nextStealRunAt || prevAuto.friend === false || !prevAuto.friend_steal),
        });
        if (!stealEnabled) { markStealDueAt(0); clearSentinel(); }
        else if (farmDiscoveryAt && stealRediscoveryMinutes !== CONFIG.stealRediscoveryMinutes) {
            farmDiscoveryAt = 0;
            armStealWake();
        }
        ranchScheduler.refresh();
        armOwnHarvestGuard();
        scheduleUnifiedNextTick();

        const hasAutomation = !!(config && config.automation && typeof config.automation === 'object');
        if (hasAutomation) {
            const newAuto = getAutomation();

            const mysteryShopConfigChanged = [
                'mystery_shop_auto_buy',
                'mystery_shop_allow_gold',
                'mystery_shop_allow_coupon',
                'mystery_shop_allow_gold_bean'
            ].some(key => prevAuto?.[key] !== newAuto?.[key]);
            if (newAuto?.mystery_shop_auto_buy && mysteryShopConfigChanged) {
                workerScheduler.setTimeoutTask('mystery_shop_auto_buy_after_save', 2000, onTimer_mystery_shop_auto_buy_after_save);
            }

            // 每日任务从关变开 → 立即执行一次
            const prevDailyEnabled = isDailyRoutineEnabled(prevAuto);
            const newDailyEnabled = isDailyRoutineEnabled(newAuto);
            if (!prevDailyEnabled && newDailyEnabled) {
                workerScheduler.setTimeoutTask('daily_routine_immediate', 2000, onTimer_daily_routine_immediate);
            }

            // 施肥策略变化 → 立即施肥
            const prevFert = String(prevAuto && prevAuto.fertilizer ? prevAuto.fertilizer : '').toLowerCase();
            const newFert = String(newAuto && newAuto.fertilizer ? newAuto.fertilizer : '').toLowerCase();
            const fertChanged = prevFert !== newFert;
            if (fertChanged && (newFert === 'both' || newFert === 'organic' || newFert === 'smart' || newFert === 'smart_only' || newFert === 'smart_normal' || newFert === 'final_normal' || newFert === 'final_organic')) {
                workerScheduler.setTimeoutTask('fertilizer_immediate_after_save', 1000, onTimer_fertilizer_immediate_after_save);
            }

            const prevBad = !!(prevAuto?.friend && prevAuto.friend_bad);
            const newBad = !!(newAuto?.friend && newAuto.friend_bad);
            const target = getFriendBadTarget(accountId);
            if (!newBad || (prevBadTarget && !target)) {
                workerScheduler.clear('friend_bad_immediate');
            } else if (!prevBad || target !== prevBadTarget) {
                workerScheduler.setTimeoutTask('friend_bad_immediate', 3000, onTimer_friend_bad_immediate);
            }

            const prevGoldenBug = !!(prevAuto && prevAuto.friend_golden_bug);
            const newGoldenBug = !!(newAuto && newAuto.friend_golden_bug);
            if (!prevGoldenBug && newGoldenBug) {
                workerScheduler.setTimeoutTask('friend_golden_bug_immediate', 3000, onTimer_friend_golden_bug_immediate);
            }
        }
    }

    if (syncStatusAfter) syncStatus();
}

// ==================== 主控消息处理 ====================

onMasterMessage(async (msg) => {
    try {
        if (msg.type === 'start') {
            await startBot(msg.config);
        } else if (msg.type === 'stop') {
            await stopBot();
        } else if (msg.type === 'api_call') {
            handleApiCall(msg);
        } else if (msg.type === 'config_sync') {
            applyRuntimeConfig(msg.config || {}, true);
            globalThis.__farmSessionBridge?.setAppliedRevision(appliedConfigRevision);
        } else if (msg.type === 'linked_planting_prompt') {
            if (loginReady && isRunning) plantingReminders.receivePlantingReminder(process.env.FARM_ACCOUNT_ID, msg);
        } else if (msg.type === 'linked_harvest_ready') {
            // Leave the management channel free for config_sync, pause and stop while a visit awaits game I/O.
            void require('../services/business-state').businessTask('linked:harvest', () => onLinkedHarvestReady(msg))
                .catch(() => log('账号联动', '本次联动巡查未完成，小号将重新核对土地', { event: '联动巡查', result: 'deferred' }));
        } else if (msg.type === 'linked_harvest_actor') {
            linkedHarvest.acceptActor(process.env.FARM_ACCOUNT_ID, getUserState()?.gid, msg);
        } else if (msg.type === 'watchdog_ping') {
            sendToMaster({ type: 'watchdog_pong', at: msg.at || Date.now() });
        }
    } catch (err) {
        sendToMaster({ type: 'error', error: err.message });
    }
});

// ==================== 启动/停止 Bot ====================

async function startBot(config) {
    if (isRunning) return;
    isRunning = true;

    const { code, platform } = config;
    CONFIG.platform = platform || 'qq';
    const { configuredClientVersion } = require('../runtime/client-runtime-version');
    CONFIG.clientVersion = configuredClientVersion(CONFIG.platform, require('../models/store').getSystemConfig?.());

    await loadProto();
    log('系统', '正在连接服务器...');

    // 暂停状态镜像加载一次（2026-10-07 陈旧名单治理）：账号上下文确定后、
    // 首次配置应用前播种（镜像缺失/损坏按空状态，不阻塞登录）。
    // 必须先播种再 reconcile：否则本轮刚消费的意图会被旧镜像回滚。
    try {
        const { readWatchlistStateMirror } = require('../models/store');
        require('../services/friend-orchestrator')
            .seedWatchlistStateFromMirror(readWatchlistStateMirror(process.env.FARM_ACCOUNT_ID || ''));
    } catch { /* 镜像不可读按空状态启动 */ }

    applyRuntimeConfig(getConfigSnapshot(), false);
    initStatusBar();
    setStatusPlatform(CONFIG.platform);

    bindWorkerNetworkEvents();

    // 建立连接
    const { readInitialWallet } = require('../services/wallet-reconciliation');
    connect(code, onLoginReady, state => readInitialWallet({ getBag, getBagItems }, state));

    // 定期同步状态
    workerScheduler.setIntervalTask('status_sync', 5000, syncStatus, { preventOverlap: true });
}

async function stopBot() {
    if (!isRunning) return exitWorker(0);
    saveStats();
    isRunning = false;
    loginReady = false;
    ripenClock?.stop();
    friendSyncPaused = false;

    clearSentinel();
    stopUnifiedScheduler();
    stopMysteryShopAutoBuyTimer();

    networkEvents.off('kickout', onKickout);
    networkEvents.off('reconnect_failed', onReconnectFailed);
    networkEvents.off('friendLandsChanged', onFriendLandsChanged);
    networkEvents.off('raw_notify', onWalletNotify);
    networkEvents.off('landsChanged', onOwnLandsPanelChanged);
    if (onClientVersionUpdate) {
        networkEvents.off('client_version_update', onClientVersionUpdate);
        onClientVersionUpdate = null;
    }

    if (onDisconnectHandler) {
        networkEvents.off('disconnect', onDisconnectHandler);
        onDisconnectHandler = null;
    }
    if (onWsError) {
        networkEvents.off('ws_error', onWsError);
        onWsError = null;
    }
    if (onSellGain) {
        networkEvents.off('sell', onSellGain);
        onSellGain = null;
    }
    if (onFarmHarvested) {
        networkEvents.off('farmHarvested', onFarmHarvested);
        onFarmHarvested = null;
    }
    if (onOwnMaturityChanged) {
        networkEvents.off('ownMaturityChanged', onOwnMaturityChanged);
        onOwnMaturityChanged = null;
    }
    if (onDogSkillGiftPending) {
        networkEvents.off('dogSkillGiftPending', onDogSkillGiftPending);
        onDogSkillGiftPending = null;
    }

    stopFarmCheckLoop();
    stopFriendCheckLoop();
    stopDailyRoutineTimer();
    cleanupTaskSystem();
    workerScheduler.clearAll();
    try { require('../services/friend-self-echo').stop(); } catch { }
    stopNetwork('账号停止');

    const ws = getWs();
    if (ws) ws.close();

    exitWorker(0);
}

// ==================== 踢下线处理 ====================

function onKickout(info) {
    if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') return;
    const reason = info && info.reason ? info.reason : '未知';
    log('系统', `检测到踢下线，准备自动停止账号。原因: ${  reason}`);
    require('../services/daily-events').recordEvent(
        process.env.FARM_ACCOUNT_ID || '', 'warn', 'kickout', `被踢下线：${reason}`);
    sendToMaster({ type: 'account_kicked', reason, code: info?.code });
    workerScheduler.setTimeoutTask('kickout_stop', 500, onTimer_kickout_stop);
}

function onReconnectFailed(info) {
    if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') return;
    const reason = info && info.reason ? info.reason : '未知';
    log('系统', `连接多次重试失败，准备停止账号。原因: ${  reason}`);
    require('../services/daily-events').recordEvent(
        process.env.FARM_ACCOUNT_ID || '', 'warn', 'reconnect_failed', '网络连接多次重试失败');
    sendToMaster({ type: 'ws_reconnect_failed', reason });
    stopBot().catch(() => exitWorker(0));
}

function onWalletNotify(event) {
    if (event?.type === 'gamepb.paypb.RechargeInfoNotify') {
        require('../services/bag-reader').recordDiamond(event);
        return;
    }
    if (!event?.type?.includes('ItemNotify')) return;
    require('../services/bag-reader').invalidateWalletNotify(event);
}

function onOwnLandsPanelChanged(lands) {
    // The host already attributes this event to our own farm. Invalidate only;
    // do not start a read, wake automation, or treat a partial notify as a full list.
    if (Array.isArray(lands) && lands.length > 0) require('../services/farm-land-analyzer').invalidatePanelLandsCache();
}

/** 好友农场地块变化推送：检测催熟/施肥痕迹，触发盯梢并立即重排偷菜唤醒 */
function onFriendLandsChanged(info) {
    const hostGid = toNum(info && info.hostGid);
    const lands = info && info.lands;
    if (!hostGid || !Array.isArray(lands) || lands.length === 0) return;
    try {
        // 自回声识别（2026-09-26）：自己写操作（放虫/放草/偷/帮忙回包）触发的
        // 推送不算好友外部活跃。判定保守：必须有本次写 ticket + 写前基线，
        // 且完整 LandInfo 语义差异全部落在该操作允许变化的字段内；不确定一律
        // 照常触发。仅历史 owner 含自己 gid 绝不构成回声证据。
        // tracker 异常 fail-open：按全外部处理，绝不因识别器故障丢真推送。
        let externalLands = lands;
        try {
            const selfEcho = require('../services/friend-self-echo');
            const selfGid = toNum((getUserState() || {}).gid);
            const verdict = selfEcho.classifyPushLands(hostGid, lands, selfGid);
            // 无论是否回声，推送都是"已接收的最新土地状态"，作为后续基线。
            selfEcho.recordLandsBaseline(hostGid, lands);
            externalLands = verdict.externalLands;
        } catch { /* fail-open：externalLands 保持全量 lands */ }
        // LandsNotify 只包含发生变化的地块，必须与既有地块基线合并。
        inspectFriendLands(hostGid, '', lands, Date.now(), { partial: true });
        if (externalLands.length === 0) {
            // 纯自回声：缓存照常合并，但不进入外部触发链（活跃表/巡田拉近/
            // 快车道/唤醒重排）。
            return;
        }
        // 推送即活跃（2026-09-23 实验确认通道存活）：好友农场有动作的毫秒级
        // 证据——进活跃表后巡田自动收紧到 45-75s，施肥证据则直接进 HOT。
        require('../services/friend-activity').recordActivity(hostGid, Date.now(), 'lands_push',
            `${externalLands.length} lands changed`);
        // Passive evidence may update, but a pause must not dispatch online/push actions.
        if (pauseRemainMsNow() > 0) return;
        // 推送即出手窗口（2026-09-23 用户定标）：不等 1s 档 tick，直接把该好友
        // 的巡田拉近到 ~300ms 后——推送→进门→偷 的端到端压到 1 秒内。
        require('../services/friend').pullWatchlistPollToNow(hostGid, 300);
        // 快车道（方案C，2026-09-24）：重点好友在线时，推送里的成熟地块直接开火，
        // 不等巡田循环——与 1 秒档扫地双保险。混合通知只把非回声地块交给快车道。
        const { fastLaneSteal } = require('../services/friend-visit');
        fastLaneSteal(hostGid, externalLands);
        onFarmStealEvidence();
    } catch { }
}

// ==================== API 调用处理 ====================

// 好友面板入口的就绪闸门（2026-09-18 启动竞态收口）：协议加载/登录完成/
// 连接打开任一不满足时，直接按既有响应结构返回本地错误——零上游请求、
// 不等待登录、不轮询、不设置好友同步暂停。协议就绪不等于登录就绪；
// 主进程侧的外层超时也不会取消 Worker 内部任务，所以未就绪必须就地收口。
// 该集合与下方 isFriendSync 三入口保持一致，不得扩散到其他面板方法，
// 更不得接入自己收获/偷菜/HOT/PREARM 等收益链路径。
const FRIEND_PANEL_ENTRY_METHODS = new Set([
    'getFriends',
    'fetchFriendsDogInfo',
    'syncFriendsFromGids',
]);

// 背包面板入口的就绪闸门（2026-10-04 启动窗口 500 收口）：getBag/getBagSeeds
// 用同一组就绪条件，但单独成集合——上方集合与 isFriendSync 三入口绑定不得扩散。
// 未就绪照发时，协议加载窗口内 types.BagRequest 尚未原地发布（proto.js 启动
// 竞态语义），getBag() 以无关键字的 TypeError 失败并污染面板背包 60s 失败冷却
// （warehouse.panelBagRetryAfter），路由侧又按未知错误回 HTTP 500。未就绪就地
// 返回下方固定本地拒绝：零上游请求、零 Bag 编码、不等待登录、不重试、
// 不设置好友同步暂停；就绪后读取立即可用（拒绝不写失败冷却）。
const BAG_PANEL_ENTRY_METHODS = new Set([
    'getBag',
    'getBagSeeds',
]);

// 萌宠手动操作的业务错误元数据（2026-09-20 跨 Worker 丢失修复）：
// pet-diary-operate 抛出的业务拒绝带 business 标记 + 固定 code，旧管理通道
// 只回传 error 字符串导致下游一律按 502 服务故障处理。此处只收集严格布尔
// 标记与限定格式的固定业务码（PET_DIARY_/WISH_SIGN_/HAPPY_SHARE_/SEASON_WISH_
// 前缀，2026-09-24 扩展季节活动手动操作），不序列化整个 Error、堆栈、
// cause 或任意附加属性，也不扩大到其他业务错误。
const PET_DIARY_ERROR_CODE_RE = /^(?:PET_DIARY|WISH_SIGN|HAPPY_SHARE|SEASON_WISH|FESTIVAL)_[A-Z0-9_]{1,48}$/;

function collectPetDiaryErrorMeta(err) {
    if (!err || err.business !== true) return null;
    const code = err.code;
    if (typeof code !== 'string' || !PET_DIARY_ERROR_CODE_RE.test(code)) return null;
    return { business: true, code, ...(['list', 'group', 'precondition', 'write'].includes(err.milkTeaStage) ? { stage: err.milkTeaStage } : {}) };
}

/**
 * 只读探测：好友摘要字段在线漂移验证（2026-09-22）。
 * 拉两次 force-refresh 摘要（间隔 gapMs，默认 15s），逐好友 diff
 * gold/level/tags/plant 子字段，返回漂移明细 + 完整前后快照（脱敏 gid）。
 * 目的：验证「好友在线期间摘要字段会变」是否成立，为在线检测选字段。
 */
async function probeFriendSummaryDrift(gapMs = 15_000) {
    const gap = Math.max(5_000, Math.min(60_000, Number(gapMs) || 15_000));
    const snapshotFields = (friend) => ({
        level: Number(friend && friend.level) || 0,
        gold: Number(friend && friend.gold) || 0,
        tags: friend && friend.tags ? JSON.stringify(friend.tags) : '',
        plant: friend && friend.plant ? {
            stealPlantNum: Number(friend.plant.stealPlantNum ?? friend.plant.steal_plant_num) || 0,
            dryNum: Number(friend.plant.dryNum ?? friend.plant.dry_num) || 0,
            weedNum: Number(friend.plant.weedNum ?? friend.plant.weed_num) || 0,
            insectNum: Number(friend.plant.insectNum ?? friend.plant.insect_num) || 0,
            ripeTimeSec: Number(friend.plant.ripeTimeSec ?? friend.plant.ripe_time_sec) || 0,
        } : null,
    });
    const before = await getFriendsList(true);
    const beforeMap = new Map((before.friends || before || []).map(f => [Number(f.gid), f]));
    await new Promise(resolve => setTimeout(resolve, gap));
    const after = await getFriendsList(true);
    const afterMap = new Map((after.friends || after || []).map(f => [Number(f.gid), f]));

    const drifts = [];
    for (const [gid, friend] of afterMap) {
        const prev = beforeMap.get(gid);
        if (!prev) continue;
        const a = snapshotFields(prev);
        const b = snapshotFields(friend);
        const changed = [];
        if (a.level !== b.level) changed.push(`level ${a.level}→${b.level}`);
        if (a.gold !== b.gold) changed.push(`gold ${a.gold}→${b.gold}`);
        if (a.tags !== b.tags) changed.push('tags');
        if (JSON.stringify(a.plant) !== JSON.stringify(b.plant)) {
            if (a.plant && b.plant) {
                for (const key of Object.keys(a.plant)) {
                    if (a.plant[key] !== b.plant[key]) changed.push(`${key} ${a.plant[key]}→${b.plant[key]}`);
                }
            } else changed.push('plant presence');
        }
        if (changed.length > 0) {
            drifts.push({ name: friend.name || friend.remark || '', changed });
        }
    }
    log('系统', `摘要漂移探测完成：${drifts.length}/${afterMap.size} 位好友字段变化（间隔 ${Math.round(gap / 1000)}s）`,
        {
            module: 'system', event: 'summary_drift_probe', result: 'ok',
            gapMs: gap,
            friends: afterMap.size,
            drifted: drifts.length,
            driftDetail: drifts.map(item => `${item.name}: ${item.changed.join(', ')}`).join(' | ').slice(0, 500),
        });
    return {
        gapMs: gap,
        friendsBefore: beforeMap.size,
        friendsAfter: afterMap.size,
        driftedFriends: drifts.length,
        drifts,
        note: 'drifts>0 说明摘要字段在窗口内变化；结合巡田/趋势触发日志可判断是否与在线活动相关',
    };
}

// 单个账号的手动操作与巡查不能交叠。主进程超时不会终止已经下发的任务。
let snowyWishBusy = false;
let snowyWishRetryAt = 0;

async function handleApiCall(msg) {
    const { id, method, args } = msg;
    let result = null;
    let error = null;
    let errorMeta = null;

    if (FRIEND_PANEL_ENTRY_METHODS.has(method) || BAG_PANEL_ENTRY_METHODS.has(method) || method === 'getOfficialAnnouncements'
        || method === 'getEmailSnapshot' || method === 'getGameUpdateEvidence'
        || method === 'buyMysteryShopGoods' || method === 'abandonMysteryShop'
        || ['getFriendItems', 'setFriendItemPolicy', 'useFriendItem', 'getRareSeedShop', 'setRareSeedPolicy', 'getPetTravel', 'getPetDiaries', 'getTravelFriends', 'getTravelCards', 'setPetTravelPolicy', 'runPetTravelAction'].includes(method)
        || ['getSnowyWishPanel', 'setSnowyWishPolicy', 'runSnowyWishAction'].includes(method)
        || ['getRestaurantState', 'operateRestaurant', 'getRestaurantAutomation', 'setRestaurantAutomation'].includes(method)
        || ['getRanchState', 'getRanchFriends', 'getRanchFriend', 'getRanchCleanOperation', 'getRanchOperation', 'reportRanchFriendPanel', 'prepareRanchAction', 'operateRanch', 'acknowledgeRanch'].includes(method)) {
        const ws = getWs();
        if (!isRunning || !loginReady || !ws || ws.readyState !== 1) {
            sendToMaster({
                type: 'api_response',
                id,
                result: null,
                error: '账号未就绪（未登录或连接未打开），请稍后重试',
            });
            return;
        }
    }

    // 好友同步操作期间暂停自动化
    const isFriendSync = method === 'getFriends' && args[0] === true
        || method === 'fetchFriendsDogInfo'
        || method === 'syncFriendsFromGids';

    if (isFriendSync) {
        friendSyncPaused = true;
        log('系统', '好友同步操作开始，已暂停其他自动化进程', {
            module: 'system', event: '好友同步暂停', method
        });
    }

    try {
        switch (method) {
            case 'refreshScheduledRipen':
                refreshScheduledRipen();
                result = { ok: true };
                break;
            case 'feedDog':
                result = await require('../services/manual-commerce').guardedDogFeeding(args[0]);
                break;
            case 'getFriendItems':
                result = await require('../services/friend-farm-items').panel();
                break;
            case 'setFriendItemPolicy':
                result = await require('../services/friend-farm-items').configure(args[0]);
                break;
            case 'useFriendItem':
                result = await require('../services/friend-farm-items').manual(args[0]);
                break;
            case 'getRareSeedShop':
            case 'setRareSeedPolicy':
            case 'getPetTravel':
            case 'getPetDiaries':
            case 'getTravelFriends':
            case 'getTravelCards':
            case 'setPetTravelPolicy':
            case 'runPetTravelAction':
                result = await require('../services/shop-travel-actions').invoke(method, args[0]);
                if (unifiedSchedulerRunning && !unifiedTickActive && (method.startsWith('set') || method === 'runPetTravelAction'))
                    scheduleUnifiedNextTick();
                break;
            case 'getSnowyWishPanel':
            case 'setSnowyWishPolicy':
            case 'runSnowyWishAction': {
                const action = method === 'runSnowyWishAction';
                const read = method === 'getSnowyWishPanel';
                const ws = getWs();
                const current = () => canRunActivityAction(ws);
                if (snowyWishBusy || (action && !current())) {
                    error = snowyWishBusy ? '雪乡操作进行中，请稍后刷新' : '任务已暂停或正在优先处理农场任务，请稍后操作';
                    errorMeta = { business: true, code: 'SEASON_WISH_SNOWY_BUSY' };
                    break;
                }
                snowyWishBusy = true;
                try {
                    const wish = require('../services/snowy-wish');
                    result = await (read ? wish.panel() : action ? wish.action(args[0], current) : wish.configure(args[0]));
                } catch (failure) {
                    // 仅转交服务明确生成的公开文案，禁止将分享码、请求参数或原始回包写入 IPC。
                    const message = failure?.publicMessage;
                    if (typeof message === 'string' && message.length > 0 && message.length <= 100) {
                        error = message;
                        errorMeta = { business: true, code: 'SEASON_WISH_SNOWY_REFUSED' };
                    } else {
                        error = read ? '暂时无法读取雪乡进度' : '雪乡操作结果未确认，请刷新核对';
                    }
                } finally {
                    snowyWishBusy = false;
                }
                if (!read && !errorMeta) {
                    // 中途暂停可能留下待核对记录。只重算唤醒时间，不重放手动请求。
                    if (!error) snowyWishRetryAt = 0;
                    if (unifiedSchedulerRunning && !unifiedTickActive) scheduleUnifiedNextTick();
                }
                break;
            }
            case 'getDogReadPanel':
                result = await require('../services/game-panel-readonly').getDogReadPanel();
                break;
            case 'getCollectionReadPanel':
                result = await require('../services/game-panel-readonly').getCollectionReadPanel();
                break;
            case 'getLocalConnectionState': {
                const socket = getWs();
                const state = socket?.readyState === 1 ? 'online'
                    : socket?.readyState === 3 || (!socket && isRunning === false && loginReady === false) ? 'offline' : 'unknown';
                result = { state, connected: state === 'online' ? true : state === 'offline' ? false : undefined,
                    businessReady: state === 'online' && isRunning === true && loginReady === true };
                break;
            }
            case 'getLands':
                result = await require('../services/farm-land-analyzer').getLandsDetailForPanel({ cachedOnly: args[0] === true });
                break;
            case 'getFriends':
                result = await getFriendsList(args[0] === true, { throwOnError: true, syncQQ: args[1] === 'syncQQ' });
                break;
            case 'probeFriendSummaryDrift':
                // 只读探测（2026-09-22 在线信号验证）：间隔取两次全量好友摘要并
                // diff 字段（gold/level/tags/plant 微态），输出哪些字段在好友
                // 在线期间发生漂移。两次调用走既有 getAllFriends 通道与治理预算。
                result = await probeFriendSummaryDrift(args[0]);
                break;
            case 'clearFriendsCache':
                require('../services/friend').clearFriendsListCache();
                result = { ok: true };
                break;
            case 'getInteractRecords':
                result = await getInteractRecords();
                break;
            case 'getFriendLands':
                result = await getFriendLandsDetail(args[0]);
                onFarmStealEvidence();
                break;
            case 'doFriendOp':
                result = await doFriendOperation(args[0], args[1]);
                onFarmStealEvidence();
                break;
            case 'getFriendDogInfo':
                result = await getFriendDogInfo(args[0]);
                onFarmStealEvidence();
                break;
            case 'batchGetFriendDogInfo':
                result = await batchGetFriendDogInfo(args[0]);
                onFarmStealEvidence();
                break;
            case 'syncFriendsFromGids':
                result = await syncFriendsFromGids(args[0]);
                break;
            case 'fetchFriendsDogInfo':
                result = await fetchFriendsDogInfo();
                break;
            case 'delFriend':
                result = await delFriend(args[0]);
                break;
            case 'getSeeds':
                result = await getAvailableSeeds();
                break;
            case 'getBag':
                result = await require('../services/warehouse').getBagDetail();
                break;
            case 'getBagSeeds':
                result = await require('../services/warehouse').getBagSeedsForPanel();
                break;
            case 'getDailyEvents':
                result = require('../services/daily-events').getTodayEvents(
                    process.env.FARM_ACCOUNT_ID || '');
                break;
            case 'clearBreaker': {
                const cleared = require('../services/request-governor').clearBreaker();
                if (cleared) {
                    resetUnifiedSchedule({ steal: false });
                    armOwnHarvestGuard();
                    armStealWake();
                    scheduleUnifiedNextTick();
                    log('系统', '异常降速已手动取消，恢复正常巡查', {
                        module: 'system', event: '降速取消', result: 'ok'
                    });
                    require('../services/daily-events').recordEvent(
                        process.env.FARM_ACCOUNT_ID || '', 'info', 'slowdown', '异常降速已手动取消');
                }
                result = { cleared };
                break;
            }
            case 'getDogSkillGiftStatus': {
                const dogGifts = require('../services/dog-skill-gifts');
                result = { pendingCount: dogGifts.getPendingGiftCount(await dogGifts.getDogInfoForPanel()) };
                break;
            }
            case 'claimDogSkillGifts':
                result = await require('../services/dog-skill-gifts').checkAndClaimDogSkillGifts();
                require('../services/dog-skill-gifts').invalidatePanelDogInfoCache();
                break;
            case 'useItem': {
                const { useItem } = require('../services/warehouse');
                const itemId = Number(args[0]) || 0;
                const count = args[1] ?? 1;
                const uid = args[2] ?? 0;
                result = await useItem(itemId, count, uid);
                break;
            }
            case 'reviewBagSale':
                result = await require('../services/manual-commerce').reviewBagSale(args[0]);
                break;
            case 'sellItems': {
                // 面板手动出售（对象载荷）走唯一写守护；旧数组载荷保持原行为
                // （自动出售链路不经此 case）。
                if (args[0] && !Array.isArray(args[0]) && typeof args[0] === 'object') {
                    const { guardedBagSale } = require('../services/manual-commerce');
                    result = await guardedBagSale(args[0]);
                } else {
                    const { sellItems } = require('../services/warehouse');
                    const items = Array.isArray(args[0]) ? args[0] : [];
                    const totalCount = items.reduce((sum, it) => sum + (Number(it.count) || 0), 0);
                    result = await sellItems(items.map(it => ({
                        id: it.id, count: it.count, uid: it.uid || 0
                    })));
                    if (totalCount > 0) recordOperation('sell', totalCount);
                }
                break;
            }
            case 'setAutomation': {
                const item = args && args[0] ? args[0] : {};
                const patch = { [item.key]: item.value };
                applyRuntimeConfig({ automation: patch }, true);
                result = getAutomation();
                break;
            }
            case 'doFarmOp':
                result = await runFarmOperation(args[0]);
                // 面板触发的农场操作（收获/浇水/除草等）同时变更土地与背包
                require('../services/farm-land-analyzer').invalidatePanelLandsCache();
                require('../services/warehouse').invalidatePanelBagCache();
                break;
            case 'buyFertilizer': {
                const fertType = args[0] || 'organic';
                const count = Number(args[1]) || 1;
                result = await autoBuyFertilizer(true, fertType, count);
                require('../services/warehouse').invalidatePanelBagCache();
                break;
            }
            case 'checkAndBuyFertilizer': {
                const opts = args[0] || {};
                result = await checkAndBuyFertilizerBoth(opts);
                require('../services/warehouse').invalidatePanelBagCache();
                break;
            }
            case 'getAnalytics': {
                const { getPlantRankings, parseSeedShopOverrides } = require('../services/analytics');
                const { readCachedSeedShopForAnalytics } = require('../services/mall');
                let quote;
                try {
                    quote = readCachedSeedShopForAnalytics();
                } catch {
                    // 未建立本地连接时仍可提供静态排行。
                }
                const options = args[1];
                if (Number.isSafeInteger(options?.checkQuoteRevision)) {
                    result = quote?.revision === options.checkQuoteRevision;
                    break;
                }
                const overrides = parseSeedShopOverrides(quote?.reply);
                const data = getPlantRankings(args[0], overrides);
                result = options?.withQuoteRevision === true
                    ? { data, quoteRevision: overrides.size ? quote.revision : null }
                    : data;
                break;
            }
            case 'getShopInfo': {
                const { getRegularShopForPanel } = require('../services/mall');
                if (Number(args[0]) === 2) {
                    const { readIllustratedPurchaseSnapshot } = require('../services/manual-commerce');
                    result = await readIllustratedPurchaseSnapshot('seed', () => getRegularShopForPanel(args[0]));
                } else {
                    result = await getRegularShopForPanel(args[0]);
                }
                break;
            }
            case 'buyGoods': {
                if (args[0] && !Array.isArray(args[0]) && typeof args[0] === 'object') {
                    const { guardedShopPurchase, acknowledgeIllustratedPurchase } = require('../services/manual-commerce');
                    const request = args[0];
                    if (request.illustratedReceiptDelivery === true) {
                        result = await acknowledgeIllustratedPurchase(request);
                    } else if (request.illustrated) {
                        try {
                            result = { outcome: 'confirmed', reply: await guardedShopPurchase(request) };
                        } catch (err) {
                            const rejected = ['COMMERCE_ARGS', 'COMMERCE_STALE', 'COMMERCE_COND', 'COMMERCE_QUOTE_CHANGED',
                                'COMMERCE_LIMIT', 'COMMERCE_INSUFFICIENT', 'COMMERCE_BALANCE_UNKNOWN', 'COMMERCE_REJECTED'].includes(err.code)
                                || err.code === 'COMMERCE_PENDING' && err.knownRejection;
                            result = { outcome: rejected ? 'rejected' : 'stopped', error: err.message };
                        }
                    } else {
                        result = await guardedShopPurchase(request);
                    }
                } else {
                    const { buyGoods } = require('../services/farm');
                    result = await buyGoods(args[0], args[1], args[2]);
                }
                break;
            }
            case 'getMallGoods': {
                const { getMallGoodsList } = require('../services/mall');
                result = await getMallGoodsList(0);
                break;
            }
            case 'getMallCatalog': {
                // 面板商城目录：60s 缓存 + 在途合并 + 失败冷却（写成功后失效）。
                const { getMallCatalogForPanel } = require('../services/mall');
                const bag = require('../services/bag-reader');
                void bag.refreshDiamond();
                result = await getMallCatalogForPanel();
                break;
            }
            case 'getMonthCardPanel': {
                // 面板月卡只读视图：首次选月卡分区才读，60s 缓存 + 合并，不轮询。
                const { getMonthCardPanelInfos } = require('../services/monthcard');
                result = await getMonthCardPanelInfos();
                break;
            }
            case 'buyMallGoods': {
                const { guardedMallPurchase } = require('../services/manual-commerce');
                result = await guardedMallPurchase(args[0]);
                break;
            }
            case 'getMysteryShop': {
                // 面板读走 60s 缓存 + 在途合并（2026-10-03 收口）；自动购买
                // 链 checkAndAutoBuyMysteryShop 仍直调无缓存的 getActiveMysteryShop。
                const { getMysteryShopForPanel } = require('../services/mystery-shop');
                result = await getMysteryShopForPanel();
                break;
            }
            case 'buyMysteryShopGoods': {
                const { confirmMysteryShop } = require('../services/mystery-shop');
                result = await confirmMysteryShop('buy', args[0], args[1]);
                break;
            }
            case 'abandonMysteryShop': {
                const { confirmMysteryShop } = require('../services/mystery-shop');
                result = await confirmMysteryShop('abandon', args[0], args[1]);
                break;
            }
            case 'getActivityDiscoveryList': {
                const { getActivityDiscoveryList } = require('../services/activity');
                result = await getActivityDiscoveryList();
                break;
            }
            case 'getOfficialAnnouncements': {
                const { getOfficialAnnouncements } = require('../services/official-announcements');
                result = await getOfficialAnnouncements();
                break;
            }
            case 'getEmailSnapshot': {
                // 只读双箱快照：60s 缓存 + 在途合并，面板刷新不穿透腾讯；无领取动作。
                const { getEmailSnapshot } = require('../services/email');
                result = await getEmailSnapshot(args[0] || {});
                break;
            }
            case 'getRestaurantState':
            case 'operateRestaurant':
            case 'getRestaurantAutomation':
            case 'setRestaurantAutomation':
                try {
                    result = await require('../services/restaurant-service')[method](...args);
                } finally {
                    // 手动操作即使异常也可能已经落盘。只更新唤醒时间，避免冲突请求中断在途巡查。
                    const saved = method === 'setRestaurantAutomation' && result?.ok === true;
                    const reconciled = method === 'getRestaurantState' && result?.data?.pendingChanged === true;
                    if (saved || reconciled || method === 'operateRestaurant') {
                        refreshRestaurantSchedule(false, saved);
                        if (unifiedSchedulerRunning && !unifiedTickActive) scheduleUnifiedNextTick();
                    }
                }
                break;
            case 'getRanchFriends':
            case 'getRanchFriend':
            case 'getRanchCleanOperation':
            case 'getRanchOperation':
            case 'reportRanchFriendPanel':
            case 'getRanchState':
            case 'prepareRanchAction':
            case 'operateRanch':
            case 'cancelRanchAction':
            case 'getRanchAutomation':
            case 'setRanchAutomation':
            case 'acknowledgeRanch': {
                const ranch = require('../services/ranch-service');
                if (method === 'getRanchAutomation') result = await ranch.getRanchAutomation();
                else if (method === 'setRanchAutomation') result = await ranch.setRanchAutomation(args[0]);
                else if (method === 'getRanchFriends') result = await ranch.getRanchFriends();
                else if (method === 'getRanchFriend') result = await ranch.getRanchFriend(args[0], args[1] === true);
                else if (method === 'getRanchCleanOperation') result = await ranch.getRanchCleanOperation(args[0]);
                else if (method === 'getRanchOperation') result = await ranch.getRanchOperation(args[0]);
                else if (method === 'getRanchState') result = await ranch.getRanchState(args[0], args[1]);
                else if (method === 'reportRanchFriendPanel') result = await ranch.reportRanchFriendPanel();
                else if (method === 'prepareRanchAction') result = await ranch.prepareRanchAction(args[0], args[1]);
                else if (method === 'operateRanch') result = await ranch.operateRanch(args[0]);
                else if (method === 'cancelRanchAction') result = await ranch.cancelRanchAction(args[0]);
                else result = await ranch.acknowledgeRanch(args[0]);
                break;
            }
            case 'getGameUpdateEvidence': {
                // 一次有界更新证据采集：公告/邮件/节日/任务/图鉴/商城各一次，只读。
                const { collectGameUpdateEvidence } = require('../services/game-update-evidence');
                result = await collectGameUpdateEvidence(args[0] || {});
                break;
            }
            case 'getActivityGroupSnapshot': {
                const { getActivityGroupSnapshot } = require('../services/activity');
                result = await getActivityGroupSnapshot(args[0], args[1]);
                break;
            }
            case 'getCalendarConnection':
                result = isRunning && loginReady ? require('../services/solar-calendar').calendarConnection(getWs()) : null;
                break;
            case 'getSolarCalendar':
            case 'operateSolarCalendar': {
                const service = require('../services/solar-calendar');
                const connection = method === 'getSolarCalendar' ? args[0] : args[2];
                // Periodic discovery also uses this read without a panel scope.
                if ((method === 'operateSolarCalendar' || connection != null)
                    && (!connection || connection !== service.calendarConnection(getWs()))) {
                    throw new Error('账号连接已变化，请重新读取节令状态');
                }
                const deps = { managed: connection != null,
                    isReady: () => isRunning && loginReady && getWs()?.readyState === 1, getConnection: () => getWs() };
                result = method === 'getSolarCalendar' ? await service.getSolarCalendar(deps) : await service.operateSolarCalendar(args[0], args[1] || {}, deps);
                if (method === 'operateSolarCalendar' && args[0] === 'policy' && result?.ok && unifiedSchedulerRunning)
                    scheduleUnifiedNextTick();
                break;
            }
            // S3 萌宠 / 秋祈良愿 / 快乐不独享（getBearActivity/getWishActivity/
            // getHappyShareActivity/operatePetDiary/operateSeasonWish）已随 S4 轮换
            // 下架（2026-10-15 退役）：Worker case 与 provider 转发一并移除，
            // 旧公开服务入口在任何读取/发包前固定拒绝。
            case 'getIllustratedList': {
                const { getIllustratedListV2 } = require('../services/illustrated');
                const { readIllustratedPurchaseSnapshot } = require('../services/manual-commerce');
                result = await readIllustratedPurchaseSnapshot('illustrated', () => getIllustratedListV2(args[0], args[1]));
                break;
            }
            case 'claimIllustratedRewards': {
                const { claimAllRewardsV2 } = require('../services/illustrated');
                result = await claimAllRewardsV2(args[0]);
                break;
            }
            case 'getCareerInfo': {
                const { getCareerInfo } = require('../services/career');
                result = await getCareerInfo(args[0]);
                break;
            }
            case 'getDailyGiftOverview':
                result = await getDailyGiftOverview();
                break;
            case 'getSchedulers':
                result = getSchedulerRegistrySnapshot();
                break;
            case 'fertilizeLand': {
                const fertilizerType = args[1] === undefined ? 'organic' : args[1];
                if (fertilizerType !== 'normal' && fertilizerType !== 'organic') {
                    error = '无效的肥料类型';
                    break;
                }
                const fertilizerId = fertilizerType === 'normal' ? NORMAL_FERTILIZER_ID : ORGANIC_FERTILIZER_ID;
                if (Array.isArray(args[0])) {
                    try {
                        result = await require('../services/farm-batch').manualFertilize(args[0], fertilizerId);
                    } finally {
                        require('../services/farm-land-analyzer').invalidatePanelLandsCache();
                        require('../services/warehouse').invalidatePanelBagCache();
                    }
                    break;
                }
                const fertilizerName = fertilizerType === 'normal' ? '普通肥料' : '有机肥料';
                const landId = Number(args[0]) || 0;
                if (!landId) {
                    error = '无效的土地ID';
                } else {
                    log('施肥', `正在对土地 ${  landId  } 使用${fertilizerName}施肥`, {
                        module: 'farm', event: '施肥', fertilizerType, landId
                    });
                    const fertilizeCount = await fertilize([landId], fertilizerId);
                    if (fertilizeCount > 0) {
                        log('施肥', `土地 ${  landId  } 施肥请求已确认`, {
                            module: 'farm', event: '施肥', result: 'ok', fertilizerType, landId
                        });
                        result = { success: true, count: fertilizeCount };
                    } else {
                        log('施肥', `土地 ${  landId  } 施肥结果未确认，请查看游戏实际结果`, {
                            module: 'farm', event: '施肥', result: 'error', fertilizerType, landId
                        });
                        result = { success: false, count: 0 };
                    }
                    // 面板施肥同时变更土地与背包化肥数量
                    require('../services/farm-land-analyzer').invalidatePanelLandsCache();
                    require('../services/warehouse').invalidatePanelBagCache();
                }
                break;
            }
            case 'removePlant': {
                const landId = Number(args[0]) || 0;
                if (!landId) {
                    error = '无效的土地ID';
                } else {
                    result = await removePlant([landId]);
                    require('../services/farm-land-analyzer').invalidatePanelLandsCache();
                }
                break;
            }
            case 'removeAllPlants': {
                const landsDetail = await getLandsDetail();
                const lands = landsDetail?.lands || [];
                const occupiedLands = lands
                    .filter(l => l && l.unlocked && l.status !== 'empty' && l.status !== 'locked')
                    .map(l => l.id);

                if (occupiedLands.length === 0) {
                    result = { removed: 0, message: '没有可铲除的作物' };
                } else {
                    await removePlant(occupiedLands);
                    log('铲除', `已铲除 ${  occupiedLands.length  } 块土地上的作物`, {
                        module: 'farm', event: '一键铲除', result: 'ok', count: occupiedLands.length
                    });
                    result = { removed: occupiedLands.length };
                }
                require('../services/farm-land-analyzer').invalidatePanelLandsCache();
                break;
            }
            default:
                error = 'Unknown method';
        }
    } catch (err) {
        error = err.message;
        // 只传递当前方法允许的错误分类，保留已发未确认语义。
        errorMeta = ['sellItems', 'reviewBagSale'].includes(method) && require('../services/operation-error-meta').bagSaleErrorStatus(err.code)
            ? { bagSaleCode: err.code } : collectPetDiaryErrorMeta(err);
        if (!errorMeta && ['getPetTravel', 'getPetDiaries', 'getTravelFriends', 'getTravelCards', 'setPetTravelPolicy', 'runPetTravelAction'].includes(method)) {
            errorMeta = require('../services/operation-error-meta').collectTravelErrorMeta(method, err);
        }
    }

    if (isFriendSync) {
        friendSyncPaused = false;
        onRanchScheduleChanged();
        if (typeof restaurantWakeAt === 'number' && Number.isFinite(restaurantWakeAt) && !unifiedTickActive)
            scheduleUnifiedNextTick();
        log('系统', '好友同步操作完成，已恢复自动化进程', {
            module: 'system', event: '好友同步恢复', method
        });
    }

    sendToMaster({
        type: 'api_response',
        id,
        result,
        error,
        ...(errorMeta ? { errorMeta } : {})
    });
}

// ==================== 每日礼包总览 ====================

async function getDailyGiftOverview() {
    const auto = getAutomation() || {};
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    const withPersistedDone = (key, serviceState) => ({
        ...(serviceState || {}),
        doneToday: !!(serviceState && serviceState.doneToday)
            || isDailyRoutineDone(accountId, key),
    });

    const taskState = getTaskDailyStateLikeApp
        ? await getTaskDailyStateLikeApp()
        : getTaskClaimDailyState ? getTaskClaimDailyState() : { doneToday: false, lastClaimAt: 0 };

    const growthState = getGrowthTaskStateLikeApp
        ? await getGrowthTaskStateLikeApp()
        : { doneToday: false, completedCount: 0, totalCount: 0, tasks: [] };

    const emailState = getEmailDailyState ? getEmailDailyState() : { doneToday: false, lastCheckAt: 0 };

    const freeGiftState = withPersistedDone('mall_free_gifts', getFreeGiftDailyState
        ? getFreeGiftDailyState()
        : { doneToday: false, lastClaimAt: 0 });

    const shareState = withPersistedDone('daily_share', getShareDailyState
        ? getShareDailyState()
        : { doneToday: false, lastClaimAt: 0 });

    const vipState = withPersistedDone('vip_daily_gift', getVipDailyState
        ? getVipDailyState()
        : { doneToday: false, lastClaimAt: 0 });

    const monthCardState = withPersistedDone('month_card_gift', getMonthCardDailyState
        ? getMonthCardDailyState()
        : { doneToday: false, lastClaimAt: 0 });

    return {
        date: new Date().toISOString().slice(0, 10),
        growth: {
            key: 'growth_task',
            label: '成长任务',
            doneToday: !!growthState.doneToday,
            completedCount: Number(growthState.completedCount || 0),
            totalCount: Number(growthState.totalCount || 0),
            tasks: Array.isArray(growthState.tasks) ? growthState.tasks : []
        },
        gifts: [
            {
                key: 'task_claim',
                label: '每日任务',
                enabled: !!auto.task,
                doneToday: !!taskState.doneToday,
                lastAt: Number(taskState.lastClaimAt || 0),
                completedCount: Number(taskState.completedCount || 0),
                totalCount: Number(taskState.totalCount || 0)
            },
            {
                key: 'email_rewards',
                label: '邮箱奖励',
                enabled: true,
                doneToday: !!emailState.doneToday,
                lastAt: Number(emailState.lastCheckAt || 0)
            },
            {
                key: 'mall_free_gifts',
                label: '商城免费礼包',
                enabled: true,
                doneToday: !!freeGiftState.doneToday,
                adRequired: !!freeGiftState.adRequired || (!freeGiftState.lastCheckAt && hasManualAdGift(accountId)),
                adManualOnly: !!freeGiftState.adManualOnly,
                lastAt: Number(freeGiftState.lastClaimAt || 0)
            },
            {
                key: 'daily_share',
                label: '分享礼包',
                enabled: true,
                doneToday: !!shareState.doneToday,
                lastAt: Number(shareState.lastClaimAt || 0)
            },
            {
                key: 'vip_daily_gift',
                label: '会员礼包',
                enabled: true,
                doneToday: !!vipState.doneToday,
                lastAt: Number(vipState.lastClaimAt || vipState.lastCheckAt || 0),
                hasGift: Object.hasOwn(vipState, 'hasGift') ? !!vipState.hasGift : undefined,
                canClaim: Object.hasOwn(vipState, 'canClaim') ? !!vipState.canClaim : undefined,
                result: vipState.result || ''
            },
            {
                key: 'month_card_gift',
                label: '月卡礼包',
                enabled: true,
                doneToday: !!monthCardState.doneToday,
                lastAt: Number(monthCardState.lastClaimAt || monthCardState.lastCheckAt || 0),
                hasCard: Object.hasOwn(monthCardState, 'hasCard') ? !!monthCardState.hasCard : undefined,
                hasClaimable: Object.hasOwn(monthCardState, 'hasClaimable') ? !!monthCardState.hasClaimable : undefined,
                result: monthCardState.result || ''
            }
        ]
    };
}

// ==================== 状态同步 ====================

function syncStatus() {
    if (!process.send && !parentPort) return;

    ripenClock?.refresh(true);
    const userState = getUserState();
    const ws = getWs();
    const connected = globalThis.__farmSessionBridge
        ? globalThis.__farmSessionBridge.readFacts().game.connected === true
        : !!(loginReady && ws && ws.readyState === 1);

    let levelProgress = null;
    const level = userState.level ?? statusData.level ?? 0;
    const exp = userState.exp ?? statusData.exp ?? 0;
    if (level > 0 && exp >= 0) {
        levelProgress = getLevelExpProgress(level, exp);
    }

    const limits = require('../services/friend').getOperationLimits();
    const stats = require('../services/stats').getStats(statusData, userState, connected, limits);
    // Synchronizing a previously missing balance is not a daily earning.
    if (connected && stats.status) {
        const bag = require('../services/bag-reader');
        const beans = bag.observedGoldBean();
        const { amount: diamonds, source, matched, implicit } = bag.diamondDisplay();
        if (diamonds && Number.isSafeInteger(Number(diamonds))) stats.status.diamond = Number(diamonds);
        else if (!stats.status.diamond) stats.status.diamond = null;
        stats.status.diamondSource = source || (stats.status.diamond != null ? 'session' : 'unavailable');
        stats.status.diamondMatched = matched;
        stats.status.diamondImplicit = implicit;
        if (beans && Number.isSafeInteger(Number(beans))) stats.status.goldBean = Number(beans);
    }

    const now = Date.now();
    // A worker can be restored before stats are initialized. Never send
    // during checkpoint preparation. The reader coalesces live-session checks.
    if (connected && loginReady && stats.status && userState.gid)
        void require('../services/bag-reader').refreshDiamond({ background: true });
    const checks = sharedCheckTimes(now, ranchScheduler);
    const slowdownNow = getBreakerState(now);
    stats.slowdown = slowdownNow.active
        ? {
            active: true,
            remainSec: Math.max(0, Math.ceil((slowdownNow.until - now) / 1000)),
            recommendedDelaySec: Math.ceil((slowdownNow.recommendedDelayMs || 0) / 1000),
        }
        : { active: false, remainSec: 0, recommendedDelaySec: 0 };
    // 兼容旧面板字段：新机制不再存在整号硬熔断。
    stats.breaker = { active: false, remainSec: 0 };
    stats.requestProfile = require('../services/request-governor').getRequestProfile();
    const protectionUntil = getFriendQuietHours().idleProtectionEnabled === true
        ? getIdleProtectionUntil(now) : 0;
    stats.idleProtection = {
        enabled: getFriendQuietHours().idleProtectionEnabled === true,
        active: protectionUntil > now,
        remainSec: Math.max(0, Math.ceil((protectionUntil - now) / 1000)),
        until: protectionUntil,
    };

    // 重点监控好友的成熟倒计时快照（面板展示 + 设置参考）
    stats.watchlistRipe = require('../services/friend').getWatchlistRipeSnapshots(now);
    stats.watchlistWakeBeforeMinutes = Math.round(getWatchlistWakeBeforeMs() / 60000);

    const pauseMs = pauseRemainMsNow();
    stats.nextChecks = nextCheckStatus(now, checks, pauseMs);
    stats.ranchNextChecks = nextCheckStatus(now, checks.ranch, pauseMs);
    if (connected) {
        const ranch = require('../services/ranch-service');
        stats.ranchDailyEarnings = ranch.getRanchDailyEarnings();
        stats.ranchClaimedGiftDay = ranch.getRanchClaimedGiftDay();
        stats.ranchStateRevision = ranch.getRanchStateRevision();
        stats.nextChecks.harvestRemainSec = require('../services/farm').getHarvestRemainSec();
        stats.ranchNextChecks.harvestRemainSec = ranch.getRanchHarvestRemainSec();
    }
    stats.automation = getAutomation();
    stats.preferredSeed = getPreferredSeed();
    stats.levelProgress = levelProgress;
    stats.configRevision = appliedConfigRevision;
    const harvestUpdatedAt = require('../services/farm-land-analyzer').getPanelHarvestAt?.();
    if (harvestUpdatedAt) stats.harvestUpdatedAt = harvestUpdatedAt;

    const hash = JSON.stringify(stats);
    const now2 = Date.now();

    if (hash !== lastStatusHash || now2 - lastStatusSentAt > 30000) {
        lastStatusHash = hash;
        lastStatusSentAt = now2;
        sendToMaster({ type: 'status_sync', data: stats });
    }
}

// 仅测试用：好友推送分支的消费者接线可直接驱动（生产入口仍是
// networkEvents 的 friendLandsChanged 事件，见 startNetwork 注册处）。
module.exports = { onFriendLandsChanged };

function bindWorkerReadyEvents() {
    // 出售收益监听
    if (onSellGain) networkEvents.off('sell', onSellGain);
    onSellGain = (sellInfo) => {
        const gold = Number(sellInfo?.gold ?? sellInfo ?? 0);
        const count = Number(sellInfo && sellInfo.count || 0);
        if (sellInfo?.soldGoldenFruit !== true && !(Number.isFinite(gold) && gold > 0)) return;
        if (count > 0) recordOperation('sell', count);
    };
    networkEvents.on('sell', onSellGain);

    // 收获后自动出售
    if (onFarmHarvested) networkEvents.off('farmHarvested', onFarmHarvested);
    onFarmHarvested = async (event = {}) => {
        if (event.quietPriority || pauseRemainMsNow() > 0) { deferOwnHarvestSale(); return; }
        if (!getAutomation().sell) return;
        if (harvestSellRunning) { deferOwnHarvestSale(); return; }
        harvestSellRunning = true;
        try {
            await sellAllFruits();
        } catch (err) {
            log('仓库', `收获后自动出售失败: ${  err.message}`, {
                module: 'warehouse', event: '收获后出售', result: 'error'
            });
        } finally {
            harvestSellRunning = false;
        }
    };
    networkEvents.on('farmHarvested', onFarmHarvested);

    if (onOwnMaturityChanged) networkEvents.off('ownMaturityChanged', onOwnMaturityChanged);
    onOwnMaturityChanged = () => {
        armOwnHarvestGuard();
        // 新墙钟也立即参与下一轮状态与统一调度重算，但自己的精确定时器独立运行。
        if (unifiedSchedulerRunning) scheduleUnifiedNextTick();
    };
    networkEvents.on('ownMaturityChanged', onOwnMaturityChanged);

    if (onDogSkillGiftPending) networkEvents.off('dogSkillGiftPending', onDogSkillGiftPending);
    onDogSkillGiftPending = (count) => {
        const pendingCount = Math.max(0, toNum(count));
        if (!loginReady || pendingCount <= 0 || pauseRemainMsNow() > 0) return;
        require('../services/dog-skill-gifts').checkAndClaimDogSkillGifts(pendingCount, { automatic: true }).catch(() => null);
    };
    networkEvents.on('dogSkillGiftPending', onDogSkillGiftPending);

}

async function onLoginReady() {
    loginReady = true;
    refreshScheduledRipen();

    bindWorkerReadyEvents();

    // 获取背包点券数
    try {
        const bag = await getBag();
        const items = getBagItems(bag);
        if (require('../services/golden-fruit-sale').reviewStock(getAutomation(), null, items)) deferOwnHarvestSale();
        let couponCount = 0;
        for (const item of items || []) {
            if (toNum(item && item.id) === 1002) {
                couponCount = toNum(item.count);
                break;
            }
        }
        const state = getUserState();
            if (globalThis.__farmSessionBridge) globalThis.__farmSessionBridge.network.correctSessionWallet('coupon', { value: couponCount });
            else state.coupon = Math.max(0, couponCount);
    } catch { }

    // 初始化统计数据
    const userState = getUserState();
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    initStatsWithPersistence(
        accountId,
        Number(userState.gold || 0),
        Number(userState.exp || 0),
        Number(userState.coupon || 0),
        userState.gid,
        userState.goldBean
    );
    resetSessionGains();

    // 处理邀请码
    await processInviteCodes();

    // 打开肥料礼包
    if (getAutomation().fertilizer_gift) {
        await openFertilizerGiftPacksSilently().catch(() => 0);
    }

    // 延迟执行放虫放草
    workerScheduler.setTimeoutTask('bad_startup_once', 15000, onTimer_bad_startup_once);

    // 启动各检查循环
    startFarmCheckLoop({ externalScheduler: true });
    startFriendCheckLoop({ externalScheduler: true });
    // 重点巡田读到新成熟时刻时立即重排偷菜唤醒
    setArmStealWakeCallback(onFarmStealEvidence);
    armOwnHarvestGuard();

    // 启动统一调度器
    refreshRestaurantSchedule();
    if (unifiedSchedulerRunning) {
        ranchScheduler.stop();
        farmDiscoveryAt = farmStealRetryAt = stealOverdueStrikes = 0;
        resetUnifiedSchedule();
        scheduleUnifiedNextTick();
    } else {
        startUnifiedScheduler();
    }

    // 启动每日定时器
    startDailyRoutineTimer();
    startMysteryShopAutoBuyTimer();
    startRanchAutomationTimer();

    syncStatus();
}

function bindWorkerNetworkEvents() {
    // WebSocket 错误监听
    if (onWsError) {
        networkEvents.off('ws_error', onWsError);
        onWsError = null;
    }
    onWsError = (wsErr) => {
        if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') return;
        if (!isTerminalConnectionError(wsErr?.code)) return;
        const now = Date.now();
        if (now - wsErrorHandledAt < 5000) return;
        wsErrorHandledAt = now;

        log('系统', Number(wsErr.code) === 400 ? '连接被拒绝，可能需要更新 Code' : '登录会话初始化失败，已停止连接');
        sendToMaster({
            type: 'ws_error',
            code: Number(wsErr.code),
            message: wsErr?.message || ''
        });
        if (isRunning) {
            workerScheduler.setTimeoutTask('ws_error_cleanup', 500, onTimer_ws_error_cleanup);
        }
    };
    networkEvents.on('ws_error', onWsError);
    networkEvents.on('reconnect_failed', onReconnectFailed);
    networkEvents.on('kickout', onKickout);
    networkEvents.on('friendLandsChanged', onFriendLandsChanged);
    networkEvents.off('raw_notify', onWalletNotify);
    networkEvents.off('landsChanged', onOwnLandsPanelChanged);
    networkEvents.on('landsChanged', onOwnLandsPanelChanged);
    networkEvents.on('raw_notify', onWalletNotify);

    if (onClientVersionUpdate) networkEvents.off('client_version_update', onClientVersionUpdate);
    onClientVersionUpdate = ({ clientVersion, previous }) => {
        sendToMaster({
            type: 'client_version_update',
            clientVersion: String(clientVersion || ''),
            previous: String(previous || '')
        });
    };
    networkEvents.on('client_version_update', onClientVersionUpdate);

    // 断线监听
    if (onDisconnectHandler) networkEvents.off('disconnect', onDisconnectHandler);
    onDisconnectHandler = () => {
        if (!loginReady) return;
        loginReady = false;
        refreshRestaurantSchedule();
        ripenClock?.stop();
        log('系统', '连接断开，暂停自动化任务，等待重连...');
    };
    networkEvents.on('disconnect', onDisconnectHandler);


}

function scheduleMysteryShopCheck(delayMs) {
    workerScheduler.setTimeoutTask('mystery_shop_auto_buy_interval', delayMs, onMysteryShopTimer);
}
function onMysteryShopTimer() {
    return runMysteryShopAutoBuy().catch(() => null).finally(() =>
        scheduleMysteryShopCheck(require('../services/mystery-shop').nextAutoBuyCheckDelayMs()));
}

// 登录瞬间的瞬时错误（分享检查超时、会话尚未就绪）不能让每日奖励整日停在未领取。
const DAILY_ROUTINE_RETRY_MS = 15 * 60 * 1000;
const DAILY_ROUTINE_KEYS = ['email_rewards', 'daily_share', 'month_card_gift', 'mall_free_gifts', 'vip_daily_gift'];
function hasPendingDailyRoutine(accountId) {
    return DAILY_ROUTINE_KEYS.some(key => !isDailyRoutineDone(accountId, key));
}

// Named timer bindings are stable across business versions.
function onTimer_daily_routine_interval() {
        if (!loginReady || pauseRemainMsNow() > 0) return;
        const today = getLocalDateKey();
        const isNewDay = today !== lastDailyRunDate;
        if (!isNewDay && !(lastDailyAttemptAt > 0 && Date.now() - lastDailyAttemptAt >= DAILY_ROUTINE_RETRY_MS)) return;
        if (friendSyncPaused) return;
        if (!isNewDay && !hasPendingDailyRoutine(process.env.FARM_ACCOUNT_ID || '')) {
            lastDailyAttemptAt = Date.now();
            return checkAndClaimEmails().catch(() => null);
        }
        lastDailyRunDate = today;
        lastDailyAttemptAt = Date.now();
        return runDailyRoutines(false)
            .then(() => isNewDay ? runBadOnceOnStartup(true) : null)
            .catch(() => null);
    }

async function onTimer_own_harvest_guard() {
        ownHarvestArmedFor = 0;
        await runOwnHarvestStrike();
    }

async function onTimer_unified_next_tick() {
    if (unifiedTickActive) return;
    unifiedTickActive = true;
    try {
        await runUnifiedTick(ranchScheduler.offer);
        if (!unifiedSchedulerRunning || !loginReady || friendSyncPaused) return;
        if (pauseRemainMsNow() > 0) {
            if (getFriendQuietHours().enabled === true) await runQuietTravel();
        } else {
            if (nextActivityRewardsAt() <= Date.now()) await onTimer_shop_travel();
            if (typeof restaurantWakeAt === 'number' && restaurantWakeAt <= Date.now()) await onRestaurantTimer();
        }
    } finally {
        unifiedTickActive = false;
        scheduleUnifiedNextTick();
        ranchScheduler.farmTurnEnded();
    }
}

function onTimer_ranch_next_tick() { return ranchScheduler.tick(); }

function onTimer_mystery_shop_auto_buy_after_save() {
                    return runMysteryShopAutoBuy().catch(() => null);
                }

function onTimer_daily_routine_immediate() {
                    return runDailyRoutines(true).catch(() => null);
                }

async function onTimer_fertilizer_immediate_after_save() {
                    if (!loginReady || pauseRemainMsNow() > 0) return;
                    try {
                        await runFertilizerByConfig([], { skipNormal: true });
                    } catch (err) {
                        log('施肥', `保存配置后立即施肥失败: ${  err.message}`, {
                            module: 'farm', event: '施肥', result: 'error'
                        });
                    }
                }

async function onTimer_friend_bad_immediate() {
                    if (!loginReady) return;
                    try {
                        await runBadOnceOnStartup(true);
                    } catch (err) {
                        log('好友', `开启自动捣乱后立即执行失败: ${  err.message}`, {
                            module: 'friend', event: '开启捣乱立即执行', result: 'error'
                        });
                    }
                }

async function onTimer_friend_golden_bug_immediate() {
                    if (!loginReady) return;
                    await runGoldenBugPlacement({ force: true });
                }

function onTimer_kickout_stop() {
        stopBot().catch(() => exitWorker(0));
    }

async function onTimer_bad_startup_once() {
        try {
            await runBadOnceOnStartup();
        } catch (err) {
            log('好友', `启动时放虫放草执行失败: ${  err.message}`, {
                module: 'friend', event: '启动放虫放草失败', error: err.message
            });
        }
    }

function onTimer_ws_error_cleanup() {
                if (isRunning) stopBot().catch(() => exitWorker(0));
            }

function bindWorkerSessionState() {
    initializeScheduledRipen();
    require('../services/ranch-service').bindRanchAutomation(canRunRanchAutomation, onRanchScheduleChanged);
    workerScheduler.bindIntervalTask('ranch_automation', retireRanchInterval);
    workerScheduler.bindTimeoutTask('ranch_next_tick', onTimer_ranch_next_tick);
    workerScheduler.bindIntervalTask('restaurant_tick', retireRestaurantInterval);
    workerScheduler.bindIntervalTask('sweet_potato_automation', retireSweetPotatoInterval);
    workerScheduler.bindTimeoutTask('sentinel_strike', runSentinelStrike);
    workerScheduler.bindTimeoutTask('sentinel_pre_enter', onSentinelPreEnterTimer);
    bindWorkerNetworkEvents();
    globalThis.__farmSessionBridge.setLoginCallback(onLoginReady);
    if (loginReady) bindWorkerReadyEvents();
    setArmStealWakeCallback(onFarmStealEvidence);
        workerScheduler.bindIntervalTask('daily_routine_interval', onTimer_daily_routine_interval);
        workerScheduler.bindTimeoutTask('own_harvest_guard', onTimer_own_harvest_guard);
        workerScheduler.bindTimeoutTask('unified_next_tick', onTimer_unified_next_tick);
        workerScheduler.bindTimeoutTask('mystery_shop_auto_buy_after_save', onTimer_mystery_shop_auto_buy_after_save);
        workerScheduler.bindTimeoutTask('daily_routine_immediate', onTimer_daily_routine_immediate);
        workerScheduler.bindTimeoutTask('fertilizer_immediate_after_save', onTimer_fertilizer_immediate_after_save);
        workerScheduler.bindTimeoutTask('friend_bad_immediate', onTimer_friend_bad_immediate);
        workerScheduler.bindTimeoutTask('friend_golden_bug_immediate', onTimer_friend_golden_bug_immediate);
        workerScheduler.bindIntervalTask('status_sync', syncStatus);
        workerScheduler.bindTimeoutTask('kickout_stop', onTimer_kickout_stop);
        workerScheduler.bindTimeoutTask('bad_startup_once', onTimer_bad_startup_once);
        workerScheduler.bindTimeoutTask('ws_error_cleanup', onTimer_ws_error_cleanup);
        workerScheduler.bindTimeoutTask('mystery_shop_auto_buy_interval', onMysteryShopTimer);
}

if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
    // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
    onLoginReady = require('../services/business-state').wrapBusinessFunction('worker:loginReady', onLoginReady);
    // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
    onSentinelPreEnterTimer = require('../services/business-state').wrapBusinessFunction('worker:sentinelPreEnter', onSentinelPreEnterTimer);
    module.exports.sessionRuntime = {
        refreshRewardsSchedule: () => {
            refreshScheduledRipen();
            if (typeof refreshRestaurantSchedule === 'function') refreshRestaurantSchedule();
            startRanchAutomationTimer();
            // Active rewardSchedule scope, never the checkpoint preparation gate.
            require('../services/fertilizer-watch').retireFertilizerWatchMode();
            if (unifiedSchedulerRunning) {
                // A warm checkpoint may contain the former quiet-until harvest timer.
                // Re-arm from the preserved crop deadline under the current priority policy.
                workerScheduler.clear('own_harvest_guard');
                ownHarvestArmedFor = 0;
                armOwnHarvestGuard();
                scheduleUnifiedNextTick();
            }
        },
        send: message => sessionMasterHandler(message),
        config: () => ({ ...getConfigSnapshot(), __revision: appliedConfigRevision }),
        restoreConfig(config) {
            globalThis.__farmSessionBridge.observeReadiness(actual => { if (actual.connected !== true) loginReady = false; });
            globalThis.__farmSessionBridge.readFacts();
            CONFIG.platform = config.platform || globalThis.__farmSessionBridge.readFacts().game.platform || 'qq';
            applyConfigSnapshot(config, { persist: false, accountId: process.env.FARM_ACCOUNT_ID });
            applyIntervalsToRuntime(config.intervals);
            this.relabelConfig(config);
        },
        relabelConfig(config) {
            appliedConfigRevision = Number(config.__revision) || 0;
            globalThis.__farmSessionBridge.setAppliedRevision(appliedConfigRevision);
        },
        applyConfig(config, previous) {
            const identity = value => {
                const next = { ...value }; delete next.__revision; delete next.code; delete next.platform;
                const ordered = item => Array.isArray(item) ? item.map(ordered) : item && typeof item === 'object'
                    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, ordered(item[key])])) : item;
                return JSON.stringify(ordered(next));
            };
            if (identity(config) === identity(previous)) this.relabelConfig(config);
            else { applyRuntimeConfig(config, true); this.relabelConfig(config); }
        },
    };
}

function scheduleSentinelTimer(name, delay, callback) {
    return globalThis.process?.env?.FARM_SESSION_BUSINESS === '1'
        ? workerScheduler.setTimeoutTask(name, delay, callback) : setTimeout(callback, delay);
}
async function onSentinelPreEnterTimer() {
    const payload = sentinelPendingPreEnter;
    sentinelPendingPreEnter = null;
    if (!payload) return;
    const { gid, dueAt, id: entryId } = payload;
    if (payload.stage === 'expire') {
        if (sentinelPreEnter?.entryId === entryId) sentinelPreEnter = null;
        return;
    }
        sentinelPreEnterTimer = null;
        const stillArmed = sentinelArmedFor && Number(sentinelArmedFor.gid) === gid;
        if (!stillArmed) return;
        if (pauseRemainMsNow() > 0) return;
        // 真实 Enter 发起记账（2026-10-07 陈旧名单治理）：仅重点名单目标返回
        // attempt，该次 Enter 的结局在此登记（偷取复用分支不再重复记账）。
        // 惰性 require 与请求治理紧急通道同款写法，vm 沙箱测试可注入桩。
        const wlAttempt = (() => {
            try {
                return require('../services/friend-orchestrator').noteWatchlistEnterAttempt(gid);
            } catch { return null; }
        })();
        try {
            setUrgentStrikeMode(15_000);
            const enterReply = await require('../services/friend-api').enterFriendFarm(gid);
            sentinelPreEnter = { gid, dueAt, enteredAt: Date.now(), enterReply, entryId };
            // 发起代次挂在驻留标记上，Strike 复用分支把它透传进偷取结果
            sentinelPreEnter.epochAtSend = wlAttempt ? wlAttempt.epoch : 0;
            try {
                require('../services/friend-orchestrator').applyWatchlistEnterSuccess(wlAttempt);
            } catch { /* 记账失败不影响预进门 */ }
            // 兜底清理：dueAt 后 60s 仍未被 Strike 消费则丢弃驻留标记。
            sentinelPendingPreEnter = { stage: 'expire', gid, id: entryId };
            sentinelPreEnterTimer = scheduleSentinelTimer('sentinel_pre_enter', 60_000, onSentinelPreEnterTimer);
            sentinelPreEnterTimer.unref?.();
        } catch (err) {
            try {
                require('../services/friend-orchestrator').applyWatchlistEnterError(wlAttempt, err);
            } catch { /* 记账失败不影响兜底路径 */ }
            /* 预进门失败：Strike 走完整路径 */
        }
}

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState } = require('../services/business-state');
  registerDataState('core/worker.js', () => ({ isRunning, loginReady, appliedConfigRevision, unifiedSchedulerRunning, farmTaskRunning, nextFarmRunAt, lastStatusHash, lastStatusSentAt, harvestSellRunning, wsErrorHandledAt, lastDailyRunDate, friendSyncPaused, helpTaskRunning, nextHelpRunAt, stealTaskRunning, nextStealRunAt, lastIdleSleepLogAt, lastIdleAwakeReason, ownHarvestArmedFor, ownHarvestRetryAttempt, ownHarvestStrikeRunning, lastOwnHarvestFailureLogAt, sentinelArmedFor, sentinelPreEnter, stealOverdueStrikes, lastPauseAnnounceAt, sentinelPendingPreEnter, sentinelEntrySeq, helpRetryAt, farmDiscoveryAt, farmStealRetryAt, ranchClock: ranchScheduler.snapshot() }), value => {
      ranchScheduler.restore(value.ranchClock);
      farmDiscoveryAt = Number(value.farmDiscoveryAt) || 0;
      farmStealRetryAt = Number(value.farmStealRetryAt) || 0;
      helpRetryAt = Number(value.helpRetryAt) || 0;
      isRunning = value.isRunning;
      loginReady = value.loginReady;
      appliedConfigRevision = value.appliedConfigRevision;
      unifiedSchedulerRunning = value.unifiedSchedulerRunning;
      farmTaskRunning = value.farmTaskRunning;
      nextFarmRunAt = value.nextFarmRunAt;
      lastStatusHash = value.lastStatusHash;
      lastStatusSentAt = value.lastStatusSentAt;
      harvestSellRunning = value.harvestSellRunning;
      wsErrorHandledAt = value.wsErrorHandledAt;
      lastDailyRunDate = value.lastDailyRunDate;
      friendSyncPaused = value.friendSyncPaused;
      helpTaskRunning = value.helpTaskRunning;
      nextHelpRunAt = value.nextHelpRunAt;
      stealTaskRunning = value.stealTaskRunning;
      nextStealRunAt = value.nextStealRunAt;
      lastIdleSleepLogAt = value.lastIdleSleepLogAt;
      lastIdleAwakeReason = value.lastIdleAwakeReason;
      ownHarvestArmedFor = value.ownHarvestArmedFor;
      ownHarvestRetryAttempt = value.ownHarvestRetryAttempt;
      ownHarvestStrikeRunning = value.ownHarvestStrikeRunning;
      lastOwnHarvestFailureLogAt = value.lastOwnHarvestFailureLogAt;
      sentinelArmedFor = value.sentinelArmedFor;
      sentinelPreEnter = value.sentinelPreEnter;
      stealOverdueStrikes = value.stealOverdueStrikes;
      lastPauseAnnounceAt = value.lastPauseAnnounceAt;
      sentinelPendingPreEnter = value.sentinelPendingPreEnter;
      sentinelEntrySeq = value.sentinelEntrySeq;
  }, { idle: () => !ranchScheduler.isRunning() && !farmTaskRunning && !helpTaskRunning && !stealTaskRunning && !ownHarvestStrikeRunning && !harvestSellRunning, bind: bindWorkerSessionState, });
}
