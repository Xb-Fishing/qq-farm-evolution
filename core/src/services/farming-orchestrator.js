
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  performOwnHarvest = require('./business-state').wrapBusinessFunction('services/farming-orchestrator.js:performOwnHarvest', performOwnHarvest);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  harvestOwnAtMaturity = require('./business-state').wrapBusinessFunction('services/farming-orchestrator.js:harvestOwnAtMaturity', harvestOwnAtMaturity);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkFarm = require('./business-state').wrapBusinessFunction('services/farming-orchestrator.js:checkFarm', checkFarm);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  runFarmOperation = require('./business-state').wrapBusinessFunction('services/farming-orchestrator.js:runFarmOperation', runFarmOperation);
}
const { CONFIG, PlantPhase } = require('../config/config');
const { getUserState, isConnected, networkEvents } = require('../utils/network');
const { toNum, log, logWarn, randomDelay, getServerTimeSec, getServerTimeMs } = require('../utils/utils');
const { isAutomationOn, getAutomation, getPrioritize2x2Crops, getPauseRemainMs } = require('../models/store');
const { recordOperation } = require('./stats');
const { recordEvent } = require('./daily-events');
const { createScheduler } = require('./scheduler');
const { getAllLands, harvest, farming, unlockLand, upgradeLand } = require('./farm-api');
const { analyzeLands, getCurrentPhase, resolveRemovableHarvestedLands, buildLandMap, getDisplayLandContext,
  invalidatePanelLandsCache, capturePanelUpdate } = require('./farm-land-analyzer');
const { runFertilizerByConfig } = require('./farm-fertilizer');
const { autoPlantEmptyLands } = require('./planting-service');
const { startFertilizerBuyCheckTimer, stopFertilizerBuyCheckTimer } = require('./farm-scheduler');
const {
  stealIsDue,
  stealIsImminent,
  ownHarvestIsDue,
  ownHarvestIsImminent,
  markOwnHarvestDueAt,
  isIdleQuiet,
} = require('../utils/behavior');
const friendActivity = require('./friend-activity');
const ownQuietPriority = require('./own-quiet-priority');

// ─── 状态标记 ───

let isCheckingFarm = false;
let isFirstFarmCheck = true;
let farmLoopRunning = false;
let externalSchedulerMode = false;
let lastPushTime = 0;
let shouldRefresh2x2Plan = true;
let lastNextMatureDueAtMs = 0;
let lastNextMatureLandIds = [];
let ownMatureSchedule = new Map();
let ownHarvestInFlight = null;
const { HARVEST_CAPACITY_RETRY_MS, isHarvestCapacityRejection } = require('./harvest-capacity');
const { linkedHarvest } = require('./linked-harvest');
const newOwnQuietState = () => ({ initialized: false, pending: [], retryAt: 0, attempts: 0,
  harvestCrops: {}, capacityRetries: {},
  bagOnly: false, refreshNeeded: false, uncertainHarvest: [], footprints: {}, salePending: false, fertilizerPending: [] });
let ownQuietState = newOwnQuietState();

function rememberOwnLands(lands) {
  for (const land of lands || []) {
    const id = toNum(land?.id);
    if (id) ownQuietState.footprints[id] = [id, ...(land.slave_land_ids || []).map(toNum)].filter(Boolean);
  }
}
function addPendingReplant(ids) {
  const pending = new Set(ownQuietState.pending);
  for (const id of ids) for (const cell of ownQuietState.footprints[id] || [id]) pending.add(cell);
  ownQuietState.pending = [...pending];
}
function ownPriorityRetry() {
  ownQuietState.attempts++;
  ownQuietState.retryAt = Date.now() + Math.min(600_000, 30_000 * 2 ** Math.min(ownQuietState.attempts - 1, 5));
  publishOwnMaturitySchedule('priority_retry');
}
// 只存可比较的作物快照；旧版热交接基线缺少生命周期字段，首次观察只重建。
const ownNudgeLandSnapshots = new Map();

const farmScheduler = createScheduler('farm');

function formatRemain(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  if (n <= 0) return '即将成熟';
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  if (h > 0) return `${h}小时${m}分`;
  if (m > 0) return `${m}分`;
  return `${n}秒`;
}

/**
 * plant.id 是品种，不是植株身份。成熟/收获会把施肥余次重置为默认 0，
 * 换季/重种也会重置状态；只有连续生长快照的变化才可作为施肥证据。
 * phases 是当前及后续阶段的后缀，正常裁剪不会改变成熟墙钟。
 */
function noteOwnFarmNudge(lands, nextMatureSec, matureSchedule = []) {
  const next = toNum(nextMatureSec);
  const matureByLand = new Map();
  for (const item of Array.isArray(matureSchedule) ? matureSchedule : []) {
    const landId = toNum(item && item.landId);
    const matureAtSec = toNum(item && item.matureAtSec);
    if (landId && matureAtSec) matureByLand.set(landId, matureAtSec);
  }

  const serverSec = getServerTimeSec();
  const reasons = new Set();
  const changedLandIds = [];
  const seenLandIds = new Set();
  for (const land of Array.isArray(lands) ? lands : []) {
    const plant = land && land.plant;
    const landId = toNum(land && land.id);
    if (landId) seenLandIds.add(landId);
    if (!landId) continue;
    if (!plant || !Array.isArray(plant.phases) || plant.phases.length === 0) {
      ownNudgeLandSnapshots.delete(landId);
      continue;
    }
    const plantId = toNum(plant.id);
    const currentPhase = getCurrentPhase(plant.phases, false, '', plantId);
    if (!plantId || !currentPhase || currentPhase.phase === PlantPhase.DEAD
      || currentPhase.phase === PlantPhase.UNKNOWN) {
      ownNudgeLandSnapshots.delete(landId);
      continue;
    }
    const fertRaw = plant.left_inorc_fert_times != null
      ? plant.left_inorc_fert_times
      : plant.leftInorcFertTimes;
    const fertLeft = fertRaw == null ? null : toNum(fertRaw);
    const nudged = !!(plant.is_nudged || plant.isNudged);
    const matureAtSec = matureByLand.get(landId) || 0;
    const season = plant.season == null ? null : toNum(plant.season);
    const growing = currentPhase.phase !== PlantPhase.MATURE && matureAtSec > serverSec;
    const phaseCount = plant.phases.length;
    const prev = ownNudgeLandSnapshots.get(landId);
    const sameCycle = prev && prev.version === 2 && prev.plantId === plantId
      && prev.season === season && prev.matureAtSec > 0 && matureAtSec > 0
      && matureAtSec <= prev.matureAtSec + 25 && phaseCount <= prev.phaseCount;
    if (sameCycle && prev.growing && prev.matureAtSec > serverSec) {
      const evidence = [];
      // 真正把未来成熟点提前（含直接催熟）仍可识别；自然到点不满足此前提。
      if (matureAtSec < prev.matureAtSec - 25) evidence.push('mature_time_advanced');
      // 成熟、枯死或收获后的默认计数/标志绝不能单独证明施肥。
      if (growing) {
        if (prev.fertLeft != null && fertLeft != null && fertLeft < prev.fertLeft) evidence.push('fertilizer_count_decreased');
        if (nudged && !prev.nudged) evidence.push('nudged_rising');
      }
      if (evidence.length) {
        changedLandIds.push(landId);
        for (const reason of evidence) reasons.add(reason);
      }
    }
    ownNudgeLandSnapshots.set(landId, { version: 2, plantId, season, matureAtSec, fertLeft, nudged, growing, phaseCount });
  }
  for (const landId of [...ownNudgeLandSnapshots.keys()]) {
    if (!seenLandIds.has(landId)) ownNudgeLandSnapshots.delete(landId);
  }

  if (isFirstFarmCheck || reasons.size === 0) return false;
  const remain = next > 0 ? Math.max(0, next - serverSec) : 0;
  const timing = remain > 0 ? `下次收获约 ${formatRemain(remain)}后` : '作物已成熟，请及时收获';
  log('农场', `自己农场检测到催熟/化肥，${timing}`, {
    module: 'farm',
    event: '催熟',
    result: 'ok',
    remainSec: remain,
    landIds: changedLandIds,
    reasons: [...reasons].sort(),
  });
  return true;
}

/** 把服务器秒级成熟时间转换为本机绝对毫秒墙钟，保留最近一次校时的小数部分。 */
function serverMatureSecToLocalMs(matureSec, localNow = Date.now(), serverNowMs = getServerTimeMs()) {
  const sec = toNum(matureSec);
  if (!sec) return 0;
  return Math.round(localNow + (sec * 1000 - serverNowMs));
}

function publishOwnMaturitySchedule(source = 'snapshot') {
  let dueAt = 0;
  const nextIds = [];
  const now = Date.now();
  const serverNowMs = getServerTimeMs();
  for (const [landId, matureAtSec] of ownMatureSchedule) {
    if (!matureAtSec) continue;
    const landDueAt = Math.max(serverMatureSecToLocalMs(matureAtSec, now, serverNowMs),
      ownQuietState.capacityRetries[landId]?.retryAt || 0, linkedHarvest.retryAt(landId));
    if (!dueAt || landDueAt < dueAt) {
      dueAt = landDueAt;
      nextIds.length = 0;
      nextIds.push(landId);
    } else if (landDueAt === dueAt) {
      nextIds.push(landId);
    }
  }

  nextIds.sort((a, b) => a - b);
  const changed = Math.abs(dueAt - lastNextMatureDueAtMs) > 5
    || nextIds.join(',') !== lastNextMatureLandIds.join(',');
  lastNextMatureDueAtMs = dueAt;
  lastNextMatureLandIds = nextIds;
  markOwnHarvestDueAt(
    isAutomationOn('farm') && isAutomationOn('harvest') ? getNextMatureDueAtMs() : 0
  );

  if (changed) {
    networkEvents.emit('ownMaturityChanged', {
      dueAt,
      landIds: [...nextIds],
      source,
    });
  }
}

function isNewHarvestCrop(previous, next, previousMatureSec) {
  return (previous.plantId && next.plantId && previous.plantId !== next.plantId)
    || (previous.season != null && next.season != null && previous.season !== next.season)
    || (next.matureAtSec && (previous.matureAtSec
      ? next.matureAtSec !== previous.matureAtSec : next.matureAtSec > previousMatureSec));
}

/** 合并实际作物与成熟点。缺失 begin_time 时沿用同茬被拒绝时的合成成熟秒。 */
function updateOwnMaturitySchedule(lands, analysis, { replace = false, futureOnly = false } = {}) {
  const observed = new Map(analysis.matureSchedule.map(item => [toNum(item.landId), toNum(item.matureAtSec)]));
  const mature = new Set(analysis.harvestable);
  const now = Date.now();
  const serverNowMs = getServerTimeMs();
  const serverNowSec = Math.floor(serverNowMs / 1000);
  if (replace) {
    ownMatureSchedule = new Map();
    ownQuietState.harvestCrops = {};
  }

  for (const land of lands) {
    const id = toNum(land?.id);
    if (!id) continue;
    const matureAtSec = observed.get(id) || 0;
    if (futureOnly && matureAtSec * 1000 <= serverNowMs + 100) continue;
    const crop = { plantId: toNum(land.plant?.id),
      season: land.plant?.season == null ? null : toNum(land.plant.season), matureAtSec };
    let retry = ownQuietState.capacityRetries[id];
    if (retry && (retry.retryAt <= now || (!matureAtSec && !mature.has(id))
      || isNewHarvestCrop(retry.crop, crop, retry.matureSec))) {
      delete ownQuietState.capacityRetries[id];
      retry = undefined;
    }
    if (retry && !retry.crop.matureAtSec && matureAtSec) retry.crop = crop;
    if (matureAtSec || mature.has(id)) {
      ownMatureSchedule.set(id, matureAtSec || retry?.matureSec || serverNowSec);
      ownQuietState.harvestCrops[id] = crop;
    } else {
      ownMatureSchedule.delete(id);
      delete ownQuietState.harvestCrops[id];
    }
  }
  if (replace) {
    for (const id of Object.keys(ownQuietState.capacityRetries)) {
      if (!ownMatureSchedule.has(Number(id))) delete ownQuietState.capacityRetries[id];
    }
  }
}

/** 用完整 AllLands 快照替换自己的成熟日程。 */
function replaceOwnMaturitySchedule(lands, analysis) {
  ownQuietState.initialized = true;
  updateOwnMaturitySchedule(lands, analysis, { replace: true });
  publishOwnMaturitySchedule('all_lands');
}

/** 收获返回是增量快照：只替换本次目标，保留其他地块的已知成熟墙钟。 */
function reconcileOwnMaturityAfterHarvest(landIds, harvestReply) {
  const targets = new Set((Array.isArray(landIds) ? landIds : []).map(toNum).filter(Boolean));
  for (const landId of targets) {
    ownMatureSchedule.delete(landId);
    delete ownQuietState.harvestCrops[landId];
    delete ownQuietState.capacityRetries[landId];
  }

  const replyLands = Array.isArray(harvestReply && harvestReply.land) ? harvestReply.land : [];
  if (replyLands.length > 0) {
    // 本次已接受的成熟收获不再重挂；只接续多季作物的新一季未来墙钟。
    updateOwnMaturitySchedule(replyLands, analyzeLands(replyLands, false), { futureOnly: true });
  }
  publishOwnMaturitySchedule('harvest_reply');
}

function capacityRetryActive(id, now) {
  return (ownQuietState.capacityRetries[id]?.retryAt || 0) > now || linkedHarvest.retryAt(id) > now;
}

/**
 * 自己的所有收获请求共用一个在途 Promise，防止成熟定时器、farm tick 和推送重复发 Harvest。
 */
async function performOwnHarvest(landIds, options = {}) {
  const now = Date.now();
  let ids = [...new Set((Array.isArray(landIds) ? landIds : []).map(toNum).filter(Boolean))]
    .filter(id => options.manual === true || !capacityRetryActive(id, now));
  if (ids.length === 0) return { harvestedCount: 0, landIds: [], reply: null };
  if (ownHarvestInFlight) return options.exactCrop
    ? { harvestedCount: 0, landIds: [], reply: null, busy: true } : ownHarvestInFlight;

  const sentCrops = ids.map(id => [id, ownMatureSchedule.get(id),
    ownQuietState.capacityRetries[id]?.crop || ownQuietState.harvestCrops[id] || {}]);
  const task = (async () => {
    let reply;
    try {
      reply = options.exactCrop
        ? await harvest(ids, { all: false, exactCrop: options.exactCrop, beforeDispatch: options.beforeDispatch,
          checkCurrent: options.checkCurrent })
        : await harvest(ids);
      const checkedIds = reply?.exactHarvestLandIds ?? reply?.linkedHarvestLandIds;
      if (checkedIds) {
        ids = checkedIds;
        if (!ids.length) {
          publishOwnMaturitySchedule('linked_wait');
          return { harvestedCount: 0, landIds: [], reply };
        }
      }
    } catch (error) {
      if (!isHarvestCapacityRejection(error)) throw error;
      const retryAt = Date.now() + HARVEST_CAPACITY_RETRY_MS;
      for (const [id, matureSec, crop] of sentCrops) {
        if (error.linkedHarvestAttemptedLandIds && !error.linkedHarvestAttemptedLandIds.includes(id)) continue;
        const currentSec = ownMatureSchedule.get(id);
        const currentCrop = ownQuietState.harvestCrops[id] || {};
        if (matureSec && currentSec && !isNewHarvestCrop(crop, currentCrop, matureSec)) {
          ownQuietState.capacityRetries[id] = { matureSec, crop, retryAt };
          ownMatureSchedule.set(id, currentCrop.matureAtSec || matureSec);
        }
      }
      publishOwnMaturitySchedule('harvest_capacity');
      logWarn('收获', '仓库已满，请及时清理', { module: 'farm', event: '收获作物', result: 'error' });
      return { harvestedCount: 0, landIds: [], reply: null, ...(options.exactCrop ? { capacityBlocked: true } : {}) };
    }
    // 成功收获即结束旧茬；即使两次巡田之间已同种补种，也不得比较旧基线。
    for (const landId of ids) ownNudgeLandSnapshots.delete(landId);
    invalidatePanelLandsCache?.();
    if (options.priority || getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0) addPendingReplant(ids);
    reconcileOwnMaturityAfterHarvest(ids, reply);
    const dueAt = Number(options.dueAt) || 0;
    const latencyMs = dueAt > 0 ? Math.max(0, Date.now() - dueAt) : null;
    log('收获', `${options.priority ? '到点保护收获' : '收获'}完成 ${ids.length} 块土地`, {
      module: 'farm', event: options.priority ? '到点保护收获' : '收获作物', result: 'ok',
      count: ids.length, landIds: [...ids], priority: !!options.priority,
      ...(latencyMs == null ? {} : { dueAt, latencyMs })
    });
    recordOperation('harvest', ids.length);
    recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'harvest',
      `${options.priority ? '到点保护' : '收获'} ${ids.length} 块土地`);
    if (require('./ranch-forage').harvested(reply, sentCrops, ids)) {
      try { require('./ranch-service').onGrassHarvest(); }
      catch { /* A missed wake-up is covered by the regular ranch patrol. */ }
    }
    // Only the acknowledged plots and product types are useful to
    // listeners. Keep inventory instances and the raw reply local.
    const cropIds = sentCrops.filter(([id]) => ids.includes(id)).map(([, , crop]) => crop.plantId);
    const fruitIds = (Array.isArray(reply?.items) ? reply.items : [])
      .filter(item => toNum(item?.count) > 0).map(item => toNum(item.id));
    networkEvents.emit('farmHarvested', {
      cropIds: [...new Set(cropIds.filter(id => id > 0))],
      fruitIds: [...new Set(fruitIds.filter(id => id > 0))],
      count: ids.length,
      landIds: [...ids],
      opType: options.opType || 'harvest',
      priority: !!options.priority,
      quietPriority: ownQuietPriority.inScope(),
      latencyMs,
    });
    return { harvestedCount: ids.length, landIds: ids, reply };
  })();

  ownHarvestInFlight = task;
  try {
    return await task;
  } finally {
    if (ownHarvestInFlight === task) ownHarvestInFlight = null;
  }
}

async function harvestScheduledLand(landId, { crop, checkCurrent, beforeDispatch }) {
  const result = await performOwnHarvest([landId], { opType: 'scheduled_ripening', exactCrop: crop, checkCurrent, beforeDispatch });
  if (result.harvestedCount) return 'harvested';
  if (result.capacityBlocked) return 'harvest_rejected';
  if (result.reply?.cropChanged) return 'skipped';
  if (result.reply?.exactHarvestLandIds || result.reply?.linkedHarvestAttemptedLandIds?.length) return 'harvest_unconfirmed';
  if ((result.reply?.linkedHarvestLandIds || linkedHarvest.retryAt(landId) > Date.now())
      && require('../models/store').getHarvestLink(process.env.FARM_ACCOUNT_ID).mainAccountId) return 'linked_waiting';
  return 'skipped';
}

/** A single own-only transaction. Quiet deadlines and friend dispatch remain unchanged. */
async function harvestOwnAtMaturity() {
  const dueAt = getNextMatureDueAtMs();
  if (!isAutomationOn('farm') || !isAutomationOn('harvest') || !isConnected()) return { harvestedCount: 0 };
  if (isCheckingFarm) throw Object.assign(new Error('自己农场事务仍在执行'), { code: 'OWN_FARM_BUSY' });
  if (dueAt > Date.now() + 100) return { harvestedCount: 0 };
  isCheckingFarm = true;
  let outcome = { harvestedCount: 0, landIds: [], reply: null, dueAt };
  let deferReplantUntil = 0;
  try {
    await ownQuietPriority.run({ landIds: Array.from({ length: 24 }, (_, i) => i + 1),
      onPurchaseAttempt: () => { ownQuietState.bagOnly = true; } }, async scope => {
      // Only a bounded own snapshot initializes an unknown schedule or reconciles an uncertain reply.
      const needsFootprint = lastNextMatureLandIds.some(id => !ownQuietState.footprints[id]);
      if (!ownQuietState.initialized || ownQuietState.refreshNeeded || needsFootprint) {
        scope.phase = 'snapshot';
        const snapshot = await getAllLands();
        if (!Array.isArray(snapshot.lands) || !snapshot.lands.length) throw new Error('自己土地快照暂不可用');
        const analysis = analyzeLands(snapshot.lands, false);
        const resolved = new Set([...analysis.empty, ...analysis.dead]);
        addPendingReplant(ownQuietState.uncertainHarvest.filter(id => resolved.has(id)));
        ownQuietState.uncertainHarvest = [];
        rememberOwnLands(snapshot.lands);
        replaceOwnMaturitySchedule(snapshot.lands, analysis);
        ownQuietState.refreshNeeded = false;
      }
      const nowSec = Math.floor(getServerTimeMs() / 1000);
      const now = Date.now();
      const ids = [...ownMatureSchedule].filter(([id, sec]) => sec <= nowSec && !capacityRetryActive(id, now)).map(([id]) => id);
      if (ids.length) {
        scope.phase = 'harvest'; scope.landIds = ids;
        ownQuietState.uncertainHarvest = [...new Set([...ownQuietState.uncertainHarvest, ...ids])];
        try { outcome = await performOwnHarvest(ids, { opType: 'maturity_guard', priority: true, dueAt }); }
        catch (error) { ownQuietState.refreshNeeded = true; throw error; }
        ownQuietState.uncertainHarvest = ownQuietState.uncertainHarvest.filter(id => !ids.includes(id));
      }
      if (!ownQuietState.pending.length) return;
      // 连续成熟合并：plant 开且下一块自己作物 10 秒内到期时，跳过本轮收后读地/补种，
      // 待下一趟到点事务一并批量处理（每块的 AllLands×2/Plant 请求坍缩为最后一批）。
      if (isAutomationOn('plant')) {
        const nowMs = Date.now();
        const nextHealthyMaturity = Math.min(...[...ownMatureSchedule]
          .filter(([id]) => !capacityRetryActive(id, nowMs))
          .map(([, sec]) => serverMatureSecToLocalMs(sec, nowMs)));
        if (nextHealthyMaturity > nowMs && nextHealthyMaturity <= nowMs + 10_000) {
          deferReplantUntil = nextHealthyMaturity;
          return;
        }
      }
      // Harvest can start another season: query before removing or planting anything.
      scope.phase = 'snapshot'; scope.landIds = [...ownQuietState.pending];
      const updateHarvest = capturePanelUpdate?.(ownQuietState.pending);
      const snapshot = await getAllLands();
      if (!Array.isArray(snapshot.lands) || !snapshot.lands.length) throw new Error('收后土地快照暂不可用');
      updateHarvest?.(snapshot);
      const analysis = analyzeLands(snapshot.lands, false);
      rememberOwnLands(snapshot.lands); replaceOwnMaturitySchedule(snapshot.lands, analysis);
      const targets = new Set(ownQuietState.pending);
      const dead = analysis.dead.filter(id => targets.has(id));
      const empty = analysis.empty.filter(id => targets.has(id));
      const occupied = new Set([...analysis.growing, ...analysis.harvestable]);
      const landMap = buildLandMap(snapshot.lands);
      for (const id of [...occupied]) {
        const footprint = getDisplayLandContext(landMap.get(id), landMap).occupiedLandIds;
        for (const cell of footprint) occupied.add(cell);
      }
      ownQuietState.pending = ownQuietState.pending.filter(id => !occupied.has(id));
      if (!isAutomationOn('plant')) { ownQuietState.pending = []; return; }
      if (dead.length || empty.length) {
        scope.phase = 'replant'; scope.landIds = [...ownQuietState.pending];
        const retryBagOnly = ownQuietState.bagOnly;
        // The scoped BuyGoods sender persists bagOnly immediately before a real purchase attempt.
        // Earlier read/removal failures must not disable future seed purchases.
        let result;
        try {
          result = await autoPlantEmptyLands(dead, empty, snapshot.lands,
            { ownQuietPriority: true, bagOnly: retryBagOnly });
        } finally {
          invalidatePanelLandsCache?.();
        }
        const planted = result?.plantedLands || [];
        if (planted.length) {
          ownQuietState.fertilizerPending = [...new Set([...ownQuietState.fertilizerPending, ...planted])];
          recordOperation('plant', Number(result.occupiedCount || result.plantedCount) || 0);
        }
        scope.phase = 'snapshot'; scope.landIds = [...targets];
        // Fresh post-plant maturity is required for a second crop inside the same quiet window.
        const updateReplant = capturePanelUpdate?.(targets);
        const after = await getAllLands();
        if (!Array.isArray(after.lands) || !after.lands.length) throw new Error('补种后土地快照暂不可用');
        updateReplant?.(after);
        const fresh = analyzeLands(after.lands, false);
        rememberOwnLands(after.lands); replaceOwnMaturitySchedule(after.lands, fresh);
        const remaining = new Set([...fresh.empty, ...fresh.dead]);
        const confirmed = new Set(after.lands.map(land => toNum(land.id)));
        // Explicitly held plots and forage handoffs only leave the retry queue
        // after a fresh snapshot confirms they are empty. Unknown/dead plots retry.
        const released = new Set([...(result?.heldLandIds || []), ...(result?.patrolLandIds || [])]);
        for (const id of fresh.empty) if (released.has(id)) remaining.delete(id);
        if (result?.patrolLandIds?.some(id => targets.has(id) && fresh.empty.includes(id))) outcome.requestFarmPatrol = true;
        ownQuietState.pending = [...targets].filter(id => !confirmed.has(id) || remaining.has(id));
      }
    });
    if (ownQuietState.pending.length && deferReplantUntil) {
      // 收尾跨过成熟点也立即唤醒；正常合并不能变成失败退避。
      ownQuietState.retryAt = deferReplantUntil;
    } else if (ownQuietState.pending.length) ownPriorityRetry();
    else { ownQuietState.retryAt = 0; ownQuietState.attempts = 0; ownQuietState.bagOnly = false; }
    publishOwnMaturitySchedule('priority_settled');
  } catch (error) {
    ownPriorityRetry();
    throw error;
  } finally { isCheckingFarm = false; }
  if (ownQuietState.salePending && !ownQuietState.pending.length && !ownQuietState.refreshNeeded
    && !ownQuietState.uncertainHarvest.length) outcome.saleReady = true;
  return outcome;
}

/** Deferred optional work runs only after quiet, outside the own-only request scope. */
async function flushOwnPriorityDeferred({ saleOnly = false } = {}) {
  if (ownQuietPriority.isActive() || getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0) return;
  if (ownQuietState.salePending && !ownQuietState.pending.length && !ownQuietState.refreshNeeded
    && !ownQuietState.uncertainHarvest.length) {
    ownQuietState.salePending = false;
    networkEvents.emit('farmHarvested', { deferred: true });
  }
  if (saleOnly) return;
  if (ownQuietState.fertilizerPending.length && isAutomationOn('farm') && isAutomationOn('plant')) {
    const ids = ownQuietState.fertilizerPending;
    ownQuietState.fertilizerPending = [];
    await runFertilizerByConfig(ids);
  }
}
function deferOwnHarvestSale() { ownQuietState.salePending = true; }

// ─── 辅助函数 ───

/** 判断是否为临时性网络错误 */
function isTransientNetworkError(err) {
  const msg = String(err && err.message || '');
  if (!msg) return false;
  return [
    '连接未打开', '请求超时', '请求已中断',
    '连接关闭', '发送失败', '请求队列已满'
  ].some(pattern => msg.includes(pattern));
}

// ─── 核心巡田逻辑 ───

/**
 * 检查并执行农场操作
 * @returns {boolean} 是否有需要执行的操作
 */
async function checkFarm(options = {}) {
  if (getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0) return false;
  const userState = getUserState();
  if (isCheckingFarm || !userState.gid || !isAutomationOn('farm') || !isConnected()) {
    return false;
  }
  if (!options.fromPush && (stealIsDue() || stealIsImminent(800)) && !ownHarvestIsDue()) {
    return false;
  }

  isCheckingFarm = true;
  try {
    const result = await runFarmOperation('all', { automatic: true });
    isFirstFarmCheck = false;
    return !!(result && result.hadWork);
  } catch (err) {
    if (!isTransientNetworkError(err)) {
      logWarn('巡田', `检查失败: ${err.message}`);
    }
    return false;
  } finally {
    isCheckingFarm = false;
  }
}

/**
 * 执行农场操作
 * @param {string} opType - 操作类型：'all' | 'harvest' | 'plant' | 'clear' | 'upgrade'
 */
async function runFarmOperation(opType, options = {}) {
  if (ownQuietPriority.isActive()) return { hadWork: false, actions: [], harvestedCount: 0 };
  const automaticPaused = () => options.automatic === true && (getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0 || ownQuietPriority.isActive());
  if (automaticPaused()) return { hadWork: false, actions: [], harvestedCount: 0 };
  // Capture the owner before reading. A manual farm action never lights fireworks.
  let cleanup;
  if (opType === 'all' && options.automatic === true && process.env.FARM_ACCOUNT_ID
    && (isAutomationOn('farm_clear_props') || isAutomationOn('farm_light_fireworks'))) {
    try { cleanup = require('./farm-placement-cleanup').begin(); } catch { /* Connection not ready. */ }
  }
  const landsReply = await getAllLands();
  if (automaticPaused()) return { hadWork: false, actions: [], harvestedCount: 0 };
  if (!landsReply.lands || landsReply.lands.length === 0) {
    if (opType !== 'all') log('农场', '没有土地数据');
    return { hadWork: false, actions: [], harvestedCount: 0 };
  }

  const lands = landsReply.lands;
  rememberOwnLands(lands);
  const analysis = analyzeLands(lands, isFirstFarmCheck);
  noteOwnFarmNudge(lands, analysis.nextMatureSec, analysis.matureSchedule);
  replaceOwnMaturitySchedule(lands, analysis);
  if (opType === 'all' && options.automatic === true) {
    require('./linked-planting-reminder').observeLinkedEmptyPlots(process.env.FARM_ACCOUNT_ID, analysis.empty,
      isAutomationOn('plant'), linkedHarvest.notify);
  }
  const labels = [];

  // 构建状态标签
  if (analysis.harvestable.length) labels.push(`收:${  analysis.harvestable.length}`);
  if (analysis.needWeed.length) labels.push(`草:${  analysis.needWeed.length}`);
  if (analysis.needBug.length) labels.push(`虫:${  analysis.needBug.length}`);
  if (analysis.needGoldenBug.length) labels.push(`金虫:${  analysis.needGoldenBug.length}`);
  if (analysis.needWater.length) labels.push(`水:${  analysis.needWater.length}`);
  if (analysis.dead.length) labels.push(`枯:${  analysis.dead.length}`);
  if (analysis.empty.length) labels.push(`空:${  analysis.empty.length}`);
  if (analysis.unlockable.length) labels.push(`解:${  analysis.unlockable.length}`);
  if (analysis.upgradable.length) labels.push(`升:${  analysis.upgradable.length}`);
  labels.push(`长:${  analysis.growing.length}`);

  const actions = [];

  // ── 收获：永远先于务农、种植、升级和好友偷菜让路判断 ──
  let harvestedLands = [];
  let harvestResult = null;
  let removeResult = null;
  const pausedResult = () => ({ hadWork: actions.length > 0, actions, harvestedCount: harvestedLands.length });

  if (opType === 'harvest' || (opType === 'all' && isAutomationOn('harvest'))) {
    if (analysis.harvestable.length > 0) {
      try {
        const outcome = await performOwnHarvest(analysis.harvestable, {
          opType, manual: opType === 'harvest' && options.automatic !== true,
        });
        harvestResult = outcome.reply;
        harvestedLands = [...outcome.landIds];
        if (outcome.harvestedCount > 0) actions.push(`收获${outcome.harvestedCount}`);
      } catch (err) {
        logWarn('收获', err.message, { module: 'farm', event: '收获作物', result: 'error' });
        recordEvent(process.env.FARM_ACCOUNT_ID || '', 'error', 'harvest_failed', `收获失败: ${err.message}`);
      }
    }
  }

  if (automaticPaused()) return pausedResult();

  // 保护自己的下一批成熟作物：最后十秒不再启动非必要业务；若好友已到点，
  // 也只在自己的当批收获完成后才让出执行权。
  if (opType === 'all' && ownHarvestIsImminent(10_000)) {
    return { hadWork: actions.length > 0, actions, harvestedCount: harvestedLands.length };
  }
  if (stealIsDue()) {
    return { hadWork: actions.length > 0, actions, harvestedCount: harvestedLands.length };
  }

  // ── 一键务农（浇水/除草/除虫）──
  if (opType === 'all' || opType === 'clear') {
    const skipOwnWeedBug = opType === 'all' && isAutomationOn('skip_own_weed_bug');
    const ordinaryLandIds = skipOwnWeedBug
      ? [...analysis.needWater]
      : [...analysis.needWeed, ...analysis.needBug, ...analysis.needWater];
    const goldenBugLandIds = isAutomationOn('golden_bug_clear')
      ? analysis.needGoldenBug
      : [];
    const farmingLandIds = [...new Set([...ordinaryLandIds, ...goldenBugLandIds])];

    if (farmingLandIds.length > 0) {
      try {
        await farming(farmingLandIds);
        const parts = [];
        if (!skipOwnWeedBug && analysis.needWeed.length > 0) {
          parts.push(`草${analysis.needWeed.length}`);
          recordOperation('weed', analysis.needWeed.length);
        }
        if (!skipOwnWeedBug && analysis.needBug.length > 0) {
          parts.push(`虫${analysis.needBug.length}`);
          recordOperation('bug', analysis.needBug.length);
        }
        if (analysis.needWater.length > 0) {
          parts.push(`水${analysis.needWater.length}`);
          recordOperation('water', analysis.needWater.length);
        }
        if (goldenBugLandIds.length > 0) {
          parts.push(`黄金虫${goldenBugLandIds.length}`);
          recordOperation('goldenBugClear', goldenBugLandIds.length);
        }
        actions.push(`一键务农${parts.join('/')}`);
        recordOperation('farming', farmingLandIds.length);
        log('农场', `一键务农处理 ${farmingLandIds.length} 块地（${parts.join('/') || '无附加动作'}）`, {
          module: 'farm', event: '一键务农', result: 'ok', count: farmingLandIds.length, logKind: 'action', automationCategory: 'farm',
        });
        recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'farming',
          `一键务农：${parts.join('/') || '无动作'}`);
      } catch (err) {
        logWarn('一键务农', err.message);
        recordEvent(process.env.FARM_ACCOUNT_ID || '', 'error', 'farming_failed', `一键务农失败: ${err.message}`);
      }
    }
  }

  if (automaticPaused()) return pausedResult();

  // ── 种植 ──
  if (opType === 'plant' || (opType === 'all' && isAutomationOn('plant'))) {
    let emptyLands = [...new Set(analysis.empty)];
    let deadLands = [...new Set(analysis.dead)];

    // 收获后检查可铲除的地块
    if (opType === 'all' && harvestedLands.length > 0) {
      await randomDelay(200, 800);
      if (automaticPaused()) return pausedResult();
      removeResult = await resolveRemovableHarvestedLands(harvestedLands, harvestResult);
      deadLands = [...new Set([...deadLands, ...removeResult.dead])];
      emptyLands = [...new Set([...emptyLands, ...removeResult.empty])];
    }

    if (automaticPaused()) return pausedResult();
    const shouldRefresh2x2 = shouldRefresh2x2Plan && getPrioritize2x2Crops();
    if (deadLands.length > 0 || emptyLands.length > 0 || shouldRefresh2x2) {
      try {
        const plantResult = await autoPlantEmptyLands(deadLands, emptyLands, lands, {
          automatic: opType === 'all', allowEventPurchase: opType === 'all' && options.automatic === true,
        });
        const removedCount = Number(plantResult && plantResult.removedCount) || 0;
        const plantedCount = Number(plantResult && (plantResult.occupiedCount || plantResult.plantedCount)) || 0;
        if (removedCount > 0) {
          actions.push(`铲除${  removedCount}`);
          recordOperation('remove', removedCount);
        }
        if (plantedCount > 0) {
          actions.push(`种植${  plantedCount}`);
          recordOperation('plant', plantedCount);
          recordEvent(process.env.FARM_ACCOUNT_ID || '', 'info', 'plant',
            `种植 ${plantedCount} 块${removedCount > 0 ? `（铲除 ${removedCount}）` : ''}`);
        }
      } catch (err) {
        logWarn('种植', err.message);
        recordEvent(process.env.FARM_ACCOUNT_ID || '', 'error', 'plant_failed', `种植失败: ${err.message}`);
      } finally {
        shouldRefresh2x2Plan = false;
      }
    }
  }

  if (automaticPaused()) return pausedResult();

  // ── 多季作物补肥 ──
  if (opType === 'all' && removeResult && Array.isArray(removeResult.growing) &&
      removeResult.growing.length > 0 && isAutomationOn('fertilizer_multi_season') &&
      (getAutomation().fertilizer || 'none') !== 'final_normal') {
    const multiSeasonLands = [...new Set(
      removeResult.growing.map(id => toNum(id)).filter(Boolean)
    )];
    if (multiSeasonLands.length > 0) {
      log('施肥', `检测到多季作物进入后续季，准备执行多季补肥，目标地块 ${multiSeasonLands.length} 块`, {
        module: 'farm', event: '多季节施肥', result: 'trigger',
        count: multiSeasonLands.length, landIds: multiSeasonLands
      });
      try {
        await runFertilizerByConfig(multiSeasonLands, { reason: 'multi_season' });
      } catch (err) {
        logWarn('施肥', `多季补肥执行失败: ${err.message}`, {
          module: 'farm', event: '多季节施肥', result: 'error'
        });
      }
    }
  }

  if (automaticPaused()) return pausedResult();

  // ── 土地升级/解锁 ──
  const shouldUpgrade = opType === 'all' && isAutomationOn('land_upgrade');
  if (shouldUpgrade || opType === 'upgrade') {
    // 解锁土地
    if (analysis.unlockable.length > 0) {
      let unlockedCount = 0;
      for (const landId of analysis.unlockable) {
        if (automaticPaused()) break;
        try {
          await unlockLand(landId, false);
          log('解锁', `土地#${landId} 解锁成功`, {
            module: 'farm', event: '解锁土地', result: 'ok', landId
          });
          unlockedCount++;
        } catch (err) {
          logWarn('解锁', `土地#${landId} 解锁失败: ${err.message}`, {
            module: 'farm', event: '解锁土地', result: 'error', landId
          });
        }
        await randomDelay(200, 500);
      }
      if (unlockedCount > 0) actions.push(`解锁${  unlockedCount}`);
    }

    // 升级土地
    if (analysis.upgradable.length > 0) {
      let upgradedCount = 0;
      for (const landId of analysis.upgradable) {
        if (automaticPaused()) break;
        try {
          const result = await upgradeLand(landId);
          const newLevel = result.land ? toNum(result.land.level) : '?';
          log('升级', `土地#${landId} 升级成功 → 等级${newLevel}`, {
            module: 'farm', event: '升级土地', result: 'ok', landId, level: newLevel
          });
          upgradedCount++;
        } catch (err) {
          log('升级', `土地#${landId} 升级失败: ${err.message}`, {
            module: 'farm', event: '升级土地', result: 'error', landId
          });
        }
        await randomDelay(200, 500);
      }
      if (upgradedCount > 0) {
        actions.push(`升级${  upgradedCount}`);
        recordOperation('upgrade', upgradedCount);
      }
    }
  }

  if (automaticPaused()) return pausedResult();

  // ── 智能施肥（巡田时触发）──
  if (opType === 'all') {
    const fertilizerMode = getAutomation().fertilizer || 'none';
    if (fertilizerMode === 'smart' || fertilizerMode === 'smart_only' || fertilizerMode === 'smart_normal' ||
        fertilizerMode === 'final_normal' || fertilizerMode === 'final_organic') {
      try {
        const fertResult = await runFertilizerByConfig([], { skipNormal: true });
        if (fertResult.organic > 0) actions.push(`有机肥${  fertResult.organic}`);
        else if (fertResult.normal > 0) actions.push(`普通肥${  fertResult.normal}`);
      } catch (err) {
        logWarn('施肥', `巡田时施肥失败: ${err.message}`);
      }
    }
  }

  // Reuse this patrol's scene and the next natural read for confirmation.
  if (cleanup) {
    try {
      const ready = () => !automaticPaused() && isAutomationOn('farm') && !ownHarvestIsImminent(10000)
        && !stealIsDue() && !stealIsImminent(800);
      actions.push(...await cleanup(landsReply, ready));
    } catch (error) {
      if (!['COMMERCE_OWNER', 'COMMERCE_BUSY'].includes(error?.code))
        logWarn('场上道具', '本轮未能核对清理记录，保留原操作状态');
    }
  }

  // ── 日志输出 ──
  const summary = actions.length > 0 ? ` → ${actions.join('/')}` : '';
  if (actions.length > 0) {
    log('农场', `[${labels.join(' ')}]${summary}`, {
      module: 'farm', event: '农场循环', opType, actions
    });
  }

  return { hadWork: actions.length > 0, actions, harvestedCount: harvestedLands.length };
}

/**
 * 距最近一块作物成熟还剩多少毫秒（0 = 没有/未知）。
 * ponytail: 基于上一轮巡田的快照，两轮之间新种的作物要等下一轮才纳入，误差由常规轮询兜底。
 */
function getNextMatureInMs() {
  const due = getNextMatureDueAtMs();
  return due ? Math.max(0, due - Date.now()) : 0;
}

// 复用账号自己的成熟日程。页面查询不会拉取地块或改变收获优先级。
function getCropProgress(plantId) {
  if (!farmLoopRunning || !Number.isSafeInteger(plantId) || plantId <= 0
    || (!ownQuietState.initialized && !ownMatureSchedule.size)) return null;
  let count = 0;
  let nextAt = null;
  for (const [id, sec] of ownMatureSchedule) {
    if (ownQuietState.harvestCrops[id]?.plantId !== plantId || !Number.isSafeInteger(sec) || sec <= 0) continue;
    count++;
    if (nextAt === null || sec < nextAt) nextAt = sec;
  }
  return { count, nextAt };
}

// Display crop maturity only. Discovery, capacity and retry timers are not harvests.
function getHarvestRemainSec() {
  let next = Infinity;
  for (const sec of ownMatureSchedule.values()) {
    if (sec > 0 && sec < next) next = sec;
  }
  return Number.isFinite(next) ? Math.max(0, Math.ceil(next - getServerTimeMs() / 1000)) : null;
}

/** 最近一块自己作物的绝对成熟墙钟；到期后仍保留，直到确认发出收获。 */
function getNextMatureDueAtMs() {
  if (!ownQuietState.initialized && farmLoopRunning && getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0) return ownQuietState.retryAt || Date.now();
  const retry = ownQuietState.pending.length || ownQuietState.refreshNeeded ? (ownQuietState.retryAt || Date.now()) : 0;
  const mature = lastNextMatureDueAtMs;
  // A failed request must reconcile before another direct harvest, sharing the same bounded retry deadline.
  if (ownQuietState.refreshNeeded && ownQuietState.retryAt > Date.now()) return ownQuietState.retryAt;
  return retry && mature ? Math.min(retry, mature) : retry || mature;
}

// ── 定时巡田循环 ──

function scheduleNextFarmCheck(intervalMs = CONFIG.farmCheckInterval) {
  if (externalSchedulerMode) return;
  if (!farmLoopRunning) return;
  farmScheduler.setTimeoutTask('farm_check_loop', Math.max(0, intervalMs), onFarmLoopTimer);
}

function startFarmCheckLoop(options = {}) {
  if (farmLoopRunning) return;
  externalSchedulerMode = !!options.externalScheduler;
  farmLoopRunning = true;
  shouldRefresh2x2Plan = true;
  networkEvents.on('landsChanged', onLandsChangedPush);
  networkEvents.on('ownFertilized', onFertilized);
  if (!externalSchedulerMode) scheduleNextFarmCheck(1000); // 1 秒后首次检查
  startFertilizerBuyCheckTimer();
}

// A fertilizer acknowledgement is a partial snapshot. It need not trigger
// LandsNotify, and it must not replace the deadlines of untouched plots.
function onFertilized(updates) {
  if (!farmLoopRunning || !isAutomationOn('farm') || !isAutomationOn('harvest')) return;
  const lands = updates.filter(land => {
    const known = ownQuietState.harvestCrops[toNum(land.id)];
    return land.unlocked && land.plant?.phases?.length && toNum(land.plant.id) > 0
      && (!known || (known.plantId === toNum(land.plant.id)
        && (known.season == null || known.season === toNum(land.plant.season))));
  });
  if (!lands.length) return;
  const analysis = analyzeLands(lands, false);
  const dated = new Set([...analysis.harvestable, ...analysis.matureSchedule.map(item => toNum(item.landId))]);
  const valid = lands.filter(land => dated.has(toNum(land.id)));
  if (!valid.length) return;
  updateOwnMaturitySchedule(valid, analysis);
  rememberOwnLands(valid);
  publishOwnMaturitySchedule('fertilizer_reply');
}

/** 收到地块变化推送时的响应 */
function onLandsChangedPush(lands) {
  // 自家农场地块推送里 social_items 的 owner_gid/created_at = 谁在我家放
  // 了道具+何时放（2026-09-22 好友活跃证据，零成本搭车）。
  // weed_owners/insect_owners = 谁在我家放了草/虫（2026-09-28，无放置时间戳，
  // 以推送到达为上界，只算活跃不算在线）。
  try {
    friendActivity.noteSocialItems(lands, getUserState().gid, Date.now());
    friendActivity.noteMischiefOwners(lands, getUserState().gid, Date.now());
  } catch { /* 证据失败不影响主流程 */ }
  // LandsNotify is partial: merge affected own deadlines without dropping other crops.
  if (isAutomationOn('farm') && isAutomationOn('harvest') && Array.isArray(lands)) {
    updateOwnMaturitySchedule(lands, analyzeLands(lands, false));
    rememberOwnLands(lands); publishOwnMaturitySchedule('own_push');
  }
  if (getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0) return;
  if (!isAutomationOn('farm_push')) return;
  if (isIdleQuiet()) return;
  shouldRefresh2x2Plan = true;
  if (isCheckingFarm) return;
  const now = Date.now();
  if (now - lastPushTime < 500) return; // 500ms 去抖
  lastPushTime = now;
  log('农场', `收到推送: ${lands.length}块土地变化，检查中...`, {
    module: 'farm', event: '土地推送通知', result: 'trigger_check', count: lands.length
  });
  farmScheduler.setTimeoutTask('farm_push_check', 1000, onFarmPushTimer);
}

function stopFarmCheckLoop() {
  farmLoopRunning = false;
  externalSchedulerMode = false;
  farmScheduler.clearAll();
  networkEvents.removeListener('landsChanged', onLandsChangedPush);
  networkEvents.removeListener('ownFertilized', onFertilized);
  stopFertilizerBuyCheckTimer();
}

function refreshFarmCheckLoop(delayMs = 0) {
  if (!farmLoopRunning) return;
  startFertilizerBuyCheckTimer();
  shouldRefresh2x2Plan = true;
  scheduleNextFarmCheck(delayMs);
}

module.exports = {
  checkFarm,
  runFarmOperation,
  harvestOwnAtMaturity,
  harvestScheduledLand,
  deferOwnHarvestSale,
  flushOwnPriorityDeferred,
  getNextMatureInMs,
  getNextMatureDueAtMs,
  getHarvestRemainSec,
  getCropProgress,
  serverMatureSecToLocalMs,
  startFarmCheckLoop,
  stopFarmCheckLoop,
  refreshFarmCheckLoop,
  noteOwnFarmNudgeForTests: noteOwnFarmNudge,
  resetOwnNudgeBaselineForTests() {
    ownNudgeLandSnapshots.clear();
    isFirstFarmCheck = false;
  },
};

async function onFarmLoopTimer() {
  if (!farmLoopRunning) return;
  await checkFarm();
  if (farmLoopRunning) scheduleNextFarmCheck(CONFIG.farmCheckInterval);
}
async function onFarmPushTimer() {
  if (!isCheckingFarm && getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') <= 0) await checkFarm({ fromPush: true });
}
function bindFarmSessionState() {
  if (farmLoopRunning) {
    networkEvents.on('landsChanged', onLandsChangedPush);
    networkEvents.on('ownFertilized', onFertilized);
  }
  farmScheduler.bindTimeoutTask('farm_check_loop', onFarmLoopTimer);
  farmScheduler.bindTimeoutTask('farm_push_check', onFarmPushTimer);
}

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState, restoreContainer } = require('./business-state');
  registerDataState('services/farming-orchestrator.js', () => ({ isCheckingFarm, isFirstFarmCheck, farmLoopRunning, externalSchedulerMode, lastPushTime, shouldRefresh2x2Plan, lastNextMatureDueAtMs, lastNextMatureLandIds, ownMatureSchedule, ownNudgeLandSnapshots, ownQuietState }), value => {
      isCheckingFarm = value.isCheckingFarm;
      isFirstFarmCheck = value.isFirstFarmCheck;
      farmLoopRunning = value.farmLoopRunning;
      externalSchedulerMode = value.externalSchedulerMode;
      lastPushTime = value.lastPushTime;
      shouldRefresh2x2Plan = value.shouldRefresh2x2Plan;
      lastNextMatureDueAtMs = value.lastNextMatureDueAtMs;
      lastNextMatureLandIds = value.lastNextMatureLandIds;
      ownMatureSchedule = value.ownMatureSchedule;
      ownQuietState = { ...newOwnQuietState(), initialized: ownMatureSchedule.size > 0, ...value.ownQuietState };
      for (const [id, retry] of Object.entries(ownQuietState.capacityRetries)) {
        if (!retry?.crop || !Number.isFinite(retry.matureSec) || !Number.isFinite(retry.retryAt) || retry.retryAt <= Date.now()) {
          delete ownQuietState.capacityRetries[id];
        }
      }
      restoreContainer(ownNudgeLandSnapshots, value.ownNudgeLandSnapshots);
  }, { optionalKeys: ['ownQuietState'], idle: () => !isCheckingFarm && !ownHarvestInFlight, bind: bindFarmSessionState, });
}
