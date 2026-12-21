const { PlantPhase } = require('../config/config');
const { toNum, toTimeSec, getServerTimeSec, log, logWarn, randomDelay } = require('../utils/utils');
const { getWs } = require('../utils/network');
const { getAutomation } = require('../models/store');
const { recordOperation } = require('./stats');
const { getAllLands, fertilize, fertilizeBatch, fertilizeOrganicOnce,
  isPreviousStageFertilizerRejection, NORMAL_FERTILIZER_ID, ORGANIC_FERTILIZER_ID } = require('./farm-api');
const { getCurrentPhase } = require('./farm-land-analyzer');
const { cropStamp } = require('./friend-harvest-evidence');

// ─── 常量 ───

/** 全部可施肥土地类型 */
const { DEFAULT_FERTILIZER_LAND_TYPES, SUPPORTED_FERTILIZER_LAND_TYPES: ALL_FERTILIZER_LAND_TYPES,
  getLandTypeByLevel } = require('../config/land-types');

/** 土地类型中文标签 */
const FERTILIZER_LAND_TYPE_LABELS = {
  blue: '蓝晶土地',
  purple: '紫土地',
  gold: '金土地',
  black: '黑土地',
  red: '红土地',
  normal: '普通土地'
};

const MAX_REJECTED_NORMAL_BATCHES = 128;
const autoNormalBatches = new WeakMap();

// ─── 辅助函数 ───

function isTransientNetworkError(err) {
  const msg = String(err && err.message || '');
  if (!msg) return false;
  return [
    '连接未打开', '请求超时', '请求已中断',
    '连接关闭', '发送失败', '请求队列已满'
  ].some(pattern => msg.includes(pattern));
}

// 同一块地可能同时来自多份快照。相同记录合并，资格冲突等下一轮新快照。
function fertilizerLands(input) {
  const byId = new Map();
  const slaves = new Set();
  for (const land of Array.isArray(input) ? input : []) {
    const id = toNum(land?.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const master = toNum(land.master_land_id);
    if (master && master !== id) slaves.add(id);
    for (const linked of Array.isArray(land.slave_land_ids) ? land.slave_land_ids : []) {
      const other = toNum(linked);
      if (other !== id) slaves.add(other);
    }
    if (!byId.has(id)) byId.set(id, land);
    else if (byId.get(id) && JSON.stringify(byId.get(id)) !== JSON.stringify(land)) byId.set(id, null);
  }
  for (const [id, land] of byId) {
    if (!land || slaves.has(id) || land.unlocked === false) byId.delete(id);
  }
  return byId;
}

function normalBatchKey(ids, lands) {
  const evidence = [];
  for (const id of [...ids].sort((a, b) => a - b)) {
    const plant = lands.get(id)?.plant;
    const stamp = cropStamp(plant);
    if (!stamp || !Object.hasOwn(plant, 'season')) return '';
    const season = Number(plant.season);
    const { phase, phase_id: phaseId } = plant.phases[0];
    if (plant.season == null || !Number.isSafeInteger(season) || season < 0
      || ![phase, phaseId].every(value => Number.isSafeInteger(Number(value)) && Number(value) > 0)) return '';
    evidence.push([id, stamp, Number(phase), Number(phaseId), plant.phases.length]);
  }
  return JSON.stringify(evidence);
}

async function fertilizeAutomaticNormal(ids, lands, connection) {
  if (getWs() !== connection) return 0;
  const key = connection && normalBatchKey(ids, lands);
  let batches;
  if (key) {
    batches = autoNormalBatches.get(connection);
    if (!batches) {
      batches = { pending: new Set(), rejected: new Set() };
      autoNormalBatches.set(connection, batches);
    }
    if (batches.pending.has(key) || batches.rejected.has(key)) return 0;
    batches.pending.add(key);
  }
  try {
    return await fertilize(ids, NORMAL_FERTILIZER_ID, { reportPreviousStageRejection: true });
  } catch (error) {
    if (!isPreviousStageFertilizerRejection(error)) throw error;
    // A batch rejection does not identify any individual plot.
    if (batches && getWs() === connection) {
      const { rejected } = batches;
      if (rejected.size >= MAX_REJECTED_NORMAL_BATCHES) rejected.delete(rejected.values().next().value);
      rejected.add(key);
      logWarn('施肥', '普通肥被游戏明确拒绝：之前阶段已使用该化肥，暂跳过相同目标批次', {
        module: 'farm', event: '常规施肥', result: 'rejected', type: 'normal',
      });
    }
    return 0;
  } finally {
    batches?.pending.delete(key);
  }
}

function organicQuota(plant) {
  if (!plant || !Object.hasOwn(plant, 'left_inorc_fert_times')) return null;
  const left = toNum(plant.left_inorc_fert_times);
  return Number.isSafeInteger(left) && left > 0 ? left : 0;
}

// 只对本轮已选地块轮转。旧协议省略次数时最多施一次，不能靠循环到报错推算余量。
async function fertilizeOrganicLoop(landIds, lands) {
  const queue = landIds.map(id => {
    const plant = lands.get(id)?.plant;
    return { id, plant, left: organicQuota(plant) ?? 1 };
  }).filter(row => row.plant && row.left > 0);
  let successCount = 0;
  while (queue.length) {
    const round = queue.splice(0);
    let updates, depleted;
    try {
      if (round.length === 1) {
        const reply = await fertilizeOrganicOnce(round[0].id);
        updates = reply?.land || [];
        depleted = Object.hasOwn(reply, 'fertilizer') && toNum(reply.fertilizer) <= 0;
      } else {
        const receipt = await fertilizeBatch(round.map(row => row.id), ORGANIC_FERTILIZER_ID);
        updates = receipt.updates;
        depleted = receipt.remainingSec === 0;
      }
    } catch { break; }
    for (const { id, plant, left } of round) {
      const updated = updates.filter(land => toNum(land.id) === id);
      if (updated.length !== 1) {
        logWarn('施肥', '有机肥回执未能确认该地块，本轮不再重复施肥', {
          module: 'farm', event: '常规施肥', result: 'unknown', type: 'organic',
        });
        continue;
      }
      successCount++;
      const next = updated[0].plant;
      const remaining = organicQuota(next);
      if (!depleted && left > 1 && remaining > 0 && remaining < left && updated[0].unlocked
        && toNum(plant.id) > 0 && toNum(next.id) === toNum(plant.id) && toNum(next.season) === toNum(plant.season)) {
        const phase = getCurrentPhase(next.phases, false, '', next.id);
        if (phase && ![PlantPhase.UNKNOWN, PlantPhase.MATURE, PlantPhase.DEAD].includes(phase.phase)) {
          queue.push({ id, plant: next, left: remaining });
        }
      }
    }
    if (queue.length) await randomDelay(200, 300);
  }
  return successCount;
}


/**
 * 从地块列表获取可施有机肥的目标
 * @param {Array} lands - 地块数据列表
 * @returns {number[]} 可施有机肥的地块 ID
 */
function getOrganicFertilizerTargetsFromLands(lands) {
  const list = Array.isArray(lands) ? lands : [];
  const targets = [];
  for (const land of list) {
    if (!land || !land.unlocked) continue;
    const landId = toNum(land.id);
    if (!landId) continue;

    const plant = land.plant;
    if (!plant || !plant.phases || plant.phases.length === 0) continue;

    const currentPhase = getCurrentPhase(plant.phases, false, '', plant.id);
    if (!currentPhase) continue;
    if ([PlantPhase.UNKNOWN, PlantPhase.MATURE, PlantPhase.DEAD].includes(currentPhase.phase)) continue;

    // 检查剩余有机肥次数
    if (Object.hasOwn(plant, 'left_inorc_fert_times')) {
      const remaining = toNum(plant.left_inorc_fert_times);
      if (remaining <= 0) continue;
    }
    targets.push(landId);
  }
  return targets;
}

/**
 * 获取即将成熟的地块（用于智能施肥）
 * @param {Array} lands - 地块数据
 * @param {number} thresholdSec - 距成熟时间阈值（秒），默认 3600（1小时）
 */
function getFastMatureLands(lands, thresholdSec = 3600, organicOnly = true) {
  const list = Array.isArray(lands) ? lands : [];
  const result = [];
  const serverTime = getServerTimeSec();
  const threshold = Math.max(0, toNum(thresholdSec) || 3600);

  for (const land of list) {
    if (!land || !land.unlocked) continue;
    const landId = toNum(land.id);
    if (!landId) continue;

    const plant = land.plant;
    if (!plant || !plant.phases || plant.phases.length === 0) continue;

    const currentPhase = getCurrentPhase(plant.phases, false, '', plant.id);
    if (!currentPhase) continue;
    if (currentPhase.phase === PlantPhase.UNKNOWN || currentPhase.phase === PlantPhase.DEAD) continue;
    if (currentPhase.phase === PlantPhase.MATURE) continue;

    // 查找成熟阶段
    const maturePhase = plant.phases
      .filter(p => p && toTimeSec(p.begin_time) > 0)
      .sort((left, right) => toTimeSec(right.begin_time) - toTimeSec(left.begin_time))[0];
    if (!maturePhase) continue;

    const matureTime = toTimeSec(maturePhase.begin_time);
    if (matureTime <= 0) continue;

    const remaining = matureTime - serverTime;
    if (remaining <= threshold && remaining >= 0) {
      // 检查剩余有机肥次数
      if (organicOnly && Object.hasOwn(plant, 'left_inorc_fert_times')) {
        const left = toNum(plant.left_inorc_fert_times);
        if (left <= 0) continue;
      }
      result.push(landId);
    }
  }
  return result;
}

/**
 * 获取处于成熟前最后一个生长阶段的地块（用于最终阶段施肥）
 * @param {Array} lands - 地块数据
 * @param {object} options - { organicOnly }
 * @returns {number[]} 最终阶段地块 ID
 */
function getFinalStageLands(lands, options = {}) {
  const list = Array.isArray(lands) ? lands : [];
  const result = [];
  const organicOnly = !!options.organicOnly;

  for (const land of list) {
    if (!land || !land.unlocked) continue;
    const landId = toNum(land.id);
    if (!landId) continue;

    const plant = land.plant;
    // 服务端只返回当前阶段及后续阶段，成熟前一阶段应恰好剩两条记录。
    if (!plant || !Array.isArray(plant.phases) || plant.phases.length !== 2) continue;
    if (!plant.phases[0] || !plant.phases[1] || toTimeSec(plant.phases[1].begin_time) <= 0) continue;

    const currentPhase = getCurrentPhase(plant.phases, false, '', plant.id);
    if ([PlantPhase.UNKNOWN, PlantPhase.MATURE, PlantPhase.DEAD].includes(currentPhase.phase)) continue;
    const nextPhase = getCurrentPhase(plant.phases.slice(1), false, '', plant.id);
    if (nextPhase.phase !== PlantPhase.MATURE) continue;

    if (organicOnly && Object.hasOwn(plant, 'left_inorc_fert_times')) {
      const left = toNum(plant.left_inorc_fert_times);
      if (left <= 0) continue;
    }

    result.push(landId);
  }

  return result;
}

/** 根据等级获取土地类型 */
/** 标准化施肥土地类型列表 */
function normalizeFertilizerLandTypes(types) {
  const input = Array.isArray(types) ? types : DEFAULT_FERTILIZER_LAND_TYPES;
  const result = [];
  for (const t of input) {
    const normalized = String(t || '').trim().toLowerCase();
    if (!ALL_FERTILIZER_LAND_TYPES.includes(normalized)) continue;
    if (result.includes(normalized)) continue;
    result.push(normalized);
  }
  return result;
}

/** 格式化土地类型为中文标签 */
function formatFertilizerLandTypes(types) {
  return normalizeFertilizerLandTypes(types).map(t => FERTILIZER_LAND_TYPE_LABELS[t] || t);
}

// ─── 核心施肥逻辑 ───

/**
 * 根据配置执行施肥
 * @param {number[]} explicitLandIds - 指定地块 ID（空数组则自动获取）
 * @param {object} options - { reason, skipNormal }
 * @returns {{ normal: number, organic: number }} 已执行的两类施肥计数
 */
async function runFertilizerByConfig(explicitLandIds = [], options = {}) {
  const automation = getAutomation() || {};
  const mode = automation.fertilizer || 'none';
  const reason = String(options.reason || '').trim().toLowerCase() === 'multi_season' ? 'multi_season' : 'normal';
  const label = reason === 'multi_season' ? '多季补肥' : '常规施肥';
  const eventLabel = reason === 'multi_season' ? '多季节施肥' : '常规施肥';
  const landTypes = normalizeFertilizerLandTypes(automation.fertilizer_land_types);
  const landTypeLabels = formatFertilizerLandTypes(landTypes);

  if (reason === 'multi_season' && mode === 'final_normal') {
    log('施肥', '多季补肥：当前策略为最终阶段普通肥，跳过本轮多季补肥', {
      module: 'farm', event: eventLabel, result: 'skip', reason, type: 'normal'
    });
    return { normal: 0, organic: 0 };
  }

  const explicitIds = [...new Set(
    (Array.isArray(explicitLandIds) ? explicitLandIds : [])
      .map(id => toNum(id))
      .filter(id => Number.isSafeInteger(id) && id > 0)
  )];
  if (explicitLandIds?.length && !explicitIds.length) return { normal: 0, organic: 0 };

  // 没有选中土地类型 → 跳过
  if (landTypes.length === 0) {
    log('施肥', `${label}：未勾选施肥范围，跳过本轮施肥`, {
      module: 'farm', event: eventLabel, result: 'skip', reason, scope: 'none'
    });
    return { normal: 0, organic: 0 };
  }

  const { skipNormal = false } = options;

  // 没有指定地块且非有机模式 → 空返回
  if (explicitIds.length === 0 &&
      mode !== 'organic' && mode !== 'both' &&
      mode !== 'smart' && mode !== 'smart_only' && mode !== 'smart_normal' &&
      mode !== 'final_normal' && mode !== 'final_organic') {
    return { normal: 0, organic: 0 };
  }

  const requested = new Set(explicitIds);
  const autoStageNormal = reason === 'normal' && !requested.size && (mode === 'smart_normal' || mode === 'final_normal');
  const targetConnection = autoStageNormal ? getWs() : null;
  async function readTargets() {
    try {
      const reply = await getAllLands();
      const allowed = fertilizerLands(reply?.lands);
      for (const [id, land] of allowed) {
        if ((requested.size && !requested.has(id)) || !landTypes.includes(getLandTypeByLevel(land.level))) allowed.delete(id);
      }
      return allowed;
    } catch (err) {
      if (!isTransientNetworkError(err)) {
        logWarn('施肥', `${label}：获取土地信息失败，跳过本轮施肥`, {
          module: 'farm', event: eventLabel, result: 'error', reason,
        });
      }
      return new Map();
    }
  }
  let targets = await readTargets();
  if (!targets.size) return { normal: 0, organic: 0 };
  const targetIds = explicitIds.filter(id => targets.has(id));

  let normalCount = 0;
  let organicCount = 0;

  // 普通化肥
  if (!skipNormal && (mode === 'normal' || mode === 'both' || mode === 'smart') && targetIds.length > 0) {
    normalCount = await fertilize(targetIds, NORMAL_FERTILIZER_ID);
    if (normalCount > 0) {
      log('施肥', `${label}：已为 ${normalCount}/${targetIds.length} 块地施普通化肥（范围: ${landTypeLabels.join('、')}）`, {
        module: 'farm', event: eventLabel, result: 'ok', reason, type: 'normal',
        count: normalCount, landTypes
      });
      recordOperation('fertilize', normalCount);
    }
  }

  // 普通肥会改变作物阶段。仅在实际施用后重新读取，纯选地不再多查一次。
  if (normalCount > 0 && (mode === 'both' || mode === 'smart')) targets = await readTargets();
  const allLands = [...targets.values()];
  if (mode === 'organic' || mode === 'both') {
    const organicTargets = getOrganicFertilizerTargetsFromLands(allLands);
    organicCount = await fertilizeOrganicLoop(organicTargets, targets);
    if (organicCount > 0) {
      log('施肥', `${label}：有机化肥循环施肥完成，共施 ${organicCount} 次（范围: ${landTypeLabels.join('、')}）`, {
        module: 'farm', event: eventLabel, result: 'ok', reason, type: 'organic',
        count: organicCount, landTypes
      });
      recordOperation('fertilize', organicCount);
    }
  } else if (mode === 'smart' || mode === 'smart_only' || mode === 'smart_normal' ||
      mode === 'final_normal' || mode === 'final_organic') {
    // 智能/最终阶段施肥：寻找目标作物施肥
    const isFinalStageMode = mode === 'final_normal' || mode === 'final_organic';
    const useOrganic = mode === 'smart' || mode === 'smart_only' || mode === 'final_organic';
    const targetFertilizerLands = isFinalStageMode
      ? getFinalStageLands(allLands, { organicOnly: useOrganic })
      : getFastMatureLands(allLands, toNum(automation.fertilizer_smart_seconds) || 3600, useOrganic);

    if (targetFertilizerLands.length > 0) {
      const typeLabel = useOrganic ? '有机' : '普通';
      const modeLabel = isFinalStageMode ? '最终阶段' : '快成熟';

      if (useOrganic) {
        organicCount = await fertilizeOrganicLoop(targetFertilizerLands, targets);
      } else if (autoStageNormal) {
        normalCount = await fertilizeAutomaticNormal(targetFertilizerLands, targets, targetConnection);
      } else {
        normalCount = await fertilize(targetFertilizerLands, NORMAL_FERTILIZER_ID);
      }

      const totalCount = useOrganic ? organicCount : normalCount;
      if (totalCount > 0) {
        log('施肥', `${typeLabel}化肥${modeLabel}施肥完成，共施 ${totalCount} 次（范围: ${landTypeLabels.join('、')}）`, {
          module: 'farm', event: '施肥', result: 'ok',
          type: useOrganic ? 'organic' : 'normal', count: totalCount
        });
        recordOperation('fertilize', totalCount);
      }
    }
  }

  return { normal: normalCount, organic: organicCount };
}

module.exports = {
  ALL_FERTILIZER_LAND_TYPES,
  FERTILIZER_LAND_TYPE_LABELS,
  runFertilizerByConfig
};
