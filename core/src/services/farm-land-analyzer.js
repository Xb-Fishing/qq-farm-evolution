
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  resolveRemovableHarvestedLands = require('./business-state').wrapBusinessFunction('services/farm-land-analyzer.js:resolveRemovableHarvestedLands', resolveRemovableHarvestedLands);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getLandsDetail = require('./business-state').wrapBusinessFunction('services/farm-land-analyzer.js:getLandsDetail', getLandsDetail);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getLandsDetailForPanel = require('./business-state').wrapBusinessFunction('services/farm-land-analyzer.js:getLandsDetailForPanel', getLandsDetailForPanel);
}
const { PlantPhase, PHASE_NAMES } = require('../config/config');
const { getPlantName, getKnownPlantName, getItemById, getPlantExp, getPlantByIdOrSeedId, getPlantGrowTime, getSeedImageBySeedId, isSeedItem, getMutantDisplayPlantId, getMutantPlantImageByPhase, getMutantEffectsByIds } = require('../config/gameConfig');
const { toNum, toTimeSec, getServerTimeSec, logWarn } = require('../utils/utils');
const { getAllLands } = require('./farm-api');
const { getGameRequestDeferral } = require('../utils/game-request-deferral');

const GOLDEN_BUG_ITEM_ID = 301101;
const GOLDEN_BUG_SOCIAL_TYPE = 2;
const { getCurrentPhase, convertServerPhaseToClient } = require('./plant-phase');

function hasGoldenBug(plant) {
  return !!(plant && Array.isArray(plant.social_items) && plant.social_items.some(item => (
    toNum(item && item.item_id) === GOLDEN_BUG_ITEM_ID &&
    toNum(item && item.type) === GOLDEN_BUG_SOCIAL_TYPE
  )));
}

// ─── 辅助函数 ───

function isTransientNetworkError(err) {
  const msg = String(err && err.message || '');
  if (!msg) return false;
  return [
    '连接未打开', '请求超时', '请求已中断',
    '连接关闭', '发送失败', '请求队列已满'
  ].some(pattern => msg.includes(pattern));
}

// ─── 土地映射 ───

/** 构建 id → land 的地图 */
function buildLandMap(lands) {
  const map = new Map();
  const list = Array.isArray(lands) ? lands : [];
  for (const land of list) {
    const landId = toNum(land && land.id);
    if (landId > 0) map.set(landId, land);
  }
  return map;
}

/** 获取从属土地 ID 列表 */
function getSlaveLandIds(land) {
  const slaveIds = Array.isArray(land && land.slave_land_ids) ? land.slave_land_ids : [];
  return [...new Set(slaveIds.map(id => toNum(id)).filter(Boolean))];
}

/** 检查地块是否有植物数据 */
function hasPlantData(land) {
  const plant = land && land.plant;
  return !!(plant && Array.isArray(plant.phases) && plant.phases.length > 0);
}

/**
 * 获取关联的主土地
 * 如果当前土地有 master_land_id 且该主人确实拥有当前土地作为从属
 */
function getLinkedMasterLand(land, landMap) {
  const landId = toNum(land && land.id);
  const masterId = toNum(land && land.master_land_id);
  if (masterId && masterId !== landId) {
    const masterLand = landMap.get(masterId);
    if (masterLand) {
      const slaveIds = getSlaveLandIds(masterLand);
      if (slaveIds.length === 0 || slaveIds.includes(landId)) return masterLand;
    }
  }

  // 部分服务端响应只在主土地上返回 slave_land_ids，从属土地的
  // master_land_id 可能为空；此时通过主土地声明的从属列表反查。
  for (const candidate of landMap.values()) {
    const candidateId = toNum(candidate && candidate.id);
    if (!candidateId || candidateId === landId || !hasPlantData(candidate)) continue;
    if (getSlaveLandIds(candidate).includes(landId)) return candidate;
  }

  return null;
}

/**
 * 获取地块的显示上下文（处理合并种植）
 * @returns {{ sourceLand, occupiedByMaster, masterLandId, occupiedLandIds }} 显示用土地上下文
 */
function getDisplayLandContext(land, landMap) {
  const master = getLinkedMasterLand(land, landMap);
  if (master && hasPlantData(master)) {
    const allIds = [toNum(master.id), ...getSlaveLandIds(master)].filter(Boolean);
    return {
      sourceLand: master,
      occupiedByMaster: true,
      masterLandId: toNum(master.id),
      occupiedLandIds: allIds.length > 1 ? allIds : [toNum(master.id)].filter(Boolean)
    };
  }
  const landId = toNum(land && land.id);
  const slaveIds = hasPlantData(land) ? getSlaveLandIds(land) : [];
  const occupiedLandIds = [landId, ...slaveIds].filter(Boolean);
  return {
    sourceLand: land,
    occupiedByMaster: false,
    masterLandId: landId,
    occupiedLandIds
  };
}

/** 检查是否为被主土地占用的从属土地 */
function isOccupiedSlaveLand(land, landMap) {
  return !!getDisplayLandContext(land, landMap).occupiedByMaster;
}

// ─── 土地状态汇总 ───

function summarizeLandDetails(lands) {
  const summary = {
    harvestable: 0, growing: 0, empty: 0, dead: 0,
    needWater: 0, needWeed: 0, needBug: 0
  };
  for (const land of (Array.isArray(lands) ? lands : [])) {
    if (!land || !land.unlocked) continue;
    const status = String(land.status || '');
    if (status === 'harvestable') summary.harvestable++;
    else if (status === 'dead') summary.dead++;
    else if (status === 'empty') summary.empty++;
    else if (status === 'growing' || status === 'stealable' || status === 'harvested') summary.growing++;

    if (land.needWater) summary.needWater++;
    if (land.needWeed) summary.needWeed++;
    if (land.needBug) summary.needBug++;
  }
  return summary;
}

// ─── 土地分析 ───

/**
 * 分析所有土地状态
 * @param {Array} lands - 地块列表
 * @param {boolean} debug - 是否输出调试信息
 */
function analyzeLands(lands, debug = false) {
  const result = {
    harvestable: [], needWater: [], needWeed: [], needBug: [], needGoldenBug: [],
    growing: [], empty: [], dead: [], unlockable: [], upgradable: [],
    harvestableInfo: [], nextMatureSec: 0, nextMatureLandIds: [], matureSchedule: []
  };

  const serverTime = getServerTimeSec();
  const landMap = buildLandMap(lands);

  for (const land of lands) {
    const landId = toNum(land.id);

    // 未解锁
    if (!land.unlocked) {
      if (land.could_unlock) result.unlockable.push(landId);
      continue;
    }

    if (land.could_upgrade) result.upgradable.push(landId);

    // 跳过被主土地占用的从属土地
    if (isOccupiedSlaveLand(land, landMap)) continue;

    const plant = land.plant;
    if (!plant || !plant.phases || plant.phases.length === 0) {
      result.empty.push(landId);
      continue;
    }

    if (hasGoldenBug(plant)) result.needGoldenBug.push(landId);

    const plantName = plant.name || '未知作物';
    const debugLabel = `土地#${landId}(${plantName})`;
    const currentPhase = getCurrentPhase(plant.phases, debug, debugLabel, plant.id);

    if (!currentPhase) {
      result.empty.push(landId);
      continue;
    }

    const phase = currentPhase.phase;

    // 最后一条阶段记录是服务端给出的成熟墙钟。成熟和生长中的作物都记录，
    // 这样自己的独立收获定时器可直接缓存目标地块，不必到点后再 AllLands。
    const lastPhase = plant.phases[plant.phases.length - 1];
    const matureAt = toTimeSec(lastPhase && lastPhase.begin_time);

    // 枯死
    if (phase === PlantPhase.DEAD) {
      result.dead.push(landId);
      continue;
    }

    // 成熟可收获
    if (phase === PlantPhase.MATURE) {
      result.harvestable.push(landId);
      if (matureAt > 0) result.matureSchedule.push({ landId, matureAtSec: matureAt });
      const rawPlantId = toNum(plant.id);
      const plantConfig = getPlantByIdOrSeedId(rawPlantId);
      const plantId = toNum(plantConfig?.id) || rawPlantId;
      const displayName = getKnownPlantName(plantId) || String(plant.name || '').trim() || getPlantName(plantId);
      const plantExp = getPlantExp(plantId);
      result.harvestableInfo.push({
        landId, plantId,
        name: displayName || plantName,
        exp: plantExp
      });
      continue;
    }

    // 需要浇水（有干旱计数或干燥时间已到）
    const dryNum = toNum(plant.dry_num);
    const dryTime = toTimeSec(currentPhase.dry_time);
    if (dryNum > 0 || (dryTime > 0 && dryTime <= serverTime)) {
      result.needWater.push(landId);
    }

    // 需要除草
    const weedsTime = toTimeSec(currentPhase.weeds_time);
    const hasWeeds = (plant.weed_owners && plant.weed_owners.length > 0) ||
                     (weedsTime > 0 && weedsTime <= serverTime);
    if (hasWeeds) result.needWeed.push(landId);

    // 需要除虫
    const insectTime = toTimeSec(currentPhase.insect_time);
    const hasInsects = (plant.insect_owners && plant.insect_owners.length > 0) ||
                       (insectTime > 0 && insectTime <= serverTime);
    if (hasInsects) result.needBug.push(landId);

    // 记录最早的成熟时间（phases 最后一条即成熟阶段），供调度器到点唤醒收获
    if (matureAt > serverTime) {
      result.matureSchedule.push({ landId, matureAtSec: matureAt });
      if (!result.nextMatureSec || matureAt < result.nextMatureSec) {
        result.nextMatureSec = matureAt;
        result.nextMatureLandIds = [landId];
      } else if (matureAt === result.nextMatureSec) {
        result.nextMatureLandIds.push(landId);
      }
    }

    result.growing.push(landId);
  }

  return result;
}

// ─── 收获后地块分类 ───

function getLandLifecycleState(land) {
  if (!land) return 'unknown';
  const plant = land.plant;
  if (!plant || !Array.isArray(plant.phases) || plant.phases.length === 0) return 'empty';

  const currentPhase = getCurrentPhase(plant.phases, false, '', plant.id);
  if (!currentPhase) return 'empty';

  const phase = toNum(currentPhase.phase);
  if (phase === PlantPhase.DEAD) return 'dead';
  if (phase === PlantPhase.UNKNOWN) return 'empty';
  if (phase >= PlantPhase.SEED && phase <= PlantPhase.MATURE) return 'growing';
  return 'unknown';
}

/** 根据最新土地数据分类收获过的地块 */
function classifyHarvestedLandsByMap(landIds, landMap) {
  const dead = [];
  const empty = [];
  const growing = [];
  const unknown = [];

  for (const landId of landIds) {
    const land = landMap.get(landId);
    if (!land) { unknown.push(landId); continue; }

    const state = getLandLifecycleState(land);
    if (state === 'dead') {
      dead.push(landId);
    } else if (state === 'empty' && !land.plant && !toNum(land.master_land_id) && !isOccupiedSlaveLand(land, landMap)) {
      empty.push(landId);
    } else if (state === 'growing') {
      growing.push(landId);
    } else {
      unknown.push(landId);
    }
  }
  return { empty, dead, growing, unknown };
}

/**
 * 收获后解析可铲除的地块（多季作物进入下一季的情况）
 * @param {number[]} harvestedLandIds - 已收获的地块 ID
 * @param {object} harvestResult - harvest 接口的返回结果
 */
async function resolveRemovableHarvestedLands(harvestedLandIds, harvestResult) {
  const landIds = Array.isArray(harvestedLandIds) ? harvestedLandIds.filter(Boolean) : [];
  if (landIds.length === 0) {
    return { empty: [], dead: [], removable: [], growing: [], fallbackRemoved: 0 };
  }

  // 先用收获结果中的数据构建土地映射
  const resultLandMap = buildLandMap(harvestResult && harvestResult.land);
  const classified = classifyHarvestedLandsByMap(landIds, resultLandMap);

  const empty = [...classified.empty];
  const dead = [...classified.dead];
  const growing = [...classified.growing];
  let unknown = [...classified.unknown];
  const fallbackRemoved = 0;

  // 对于未知状态的地块，重新拉取全农场数据
  if (unknown.length > 0) {
    try {
      const landsReply = await getAllLands();
      const freshLandMap = buildLandMap(landsReply && landsReply.lands);
      const reclassified = classifyHarvestedLandsByMap(unknown, freshLandMap);
      empty.push(...reclassified.empty);
      dead.push(...reclassified.dead);
      growing.push(...reclassified.growing);
      unknown = reclassified.unknown;
    } catch (err) {
      if (!isTransientNetworkError(err)) {
        logWarn('农场', `收后状态补拉失败: ${err.message}`, {
          module: 'farm', event: '收获后状态补拉', result: 'error'
        });
      }
    }
  }

  // 补拉后依然未知时必须保守跳过。收获响应可能省略 2x2 主地块，
  // 或全量土地响应暂时不完整；把未知状态当成枯死会误铲仍在生长/
  // 进入下一季的合种作物。只铲除确认枯死的作物，已确认的空地直接进入补种。
  if (unknown.length > 0) {
    logWarn('农场', `收后仍有 ${unknown.length} 块土地状态未知，已跳过铲除 (${unknown.join(',')})`, {
      module: 'farm',
      event: '收获后状态补拉',
      result: 'skip_unknown',
      landIds: unknown,
    });
  }

  return {
    empty, dead,
    removable: [...new Set([...dead, ...empty])],
    growing: [...new Set(growing)],
    fallbackRemoved
  };
}

// ─── 地块详情（供前端展示）──

const { getLandTypeByLevel } = require('../config/land-types');

function getLandTypeNameByLevel(level) {
  const typeMap = {
    blue: '蓝晶土地',
    purple: '紫土地',
    gold: '金土地',
    black: '黑土地',
    red: '红土地',
    normal: '普通地'
  };
  return typeMap[getLandTypeByLevel(level)] || (toNum(level) > 0 ? `${toNum(level)}级土地` : '未知土地');
}

function getQixiDewStatus(plant) {
  const status = plant && plant.field_40;
  const rewardValue = toNum(status && status.value_1);
  const appliedMarker = toNum(status && status.value_2);
  return {
    applied: rewardValue > 0 && appliedMarker > 0,
    rewardValue,
    appliedMarker
  };
}

function describeLands(landsReply) {
  const result = { lands: [], summary: {} };
  if (!landsReply.lands) return result;
  const serverTime = getServerTimeSec();
  const details = [];
  const landMap = buildLandMap(landsReply.lands);

  for (const land of landsReply.lands) {
    const landId = toNum(land.id);
    const level = toNum(land.level);
    const maxLevel = toNum(land.max_level);
    const landsLevel = toNum(land.lands_level);
    const landSize = toNum(land.land_size);
    const landType = getLandTypeByLevel(level);
    const landTypeName = getLandTypeNameByLevel(level);
    const couldUnlock = !!land.could_unlock;
    const couldUpgrade = !!land.could_upgrade;

    const { sourceLand, occupiedByMaster, masterLandId, occupiedLandIds } =
      getDisplayLandContext(land, landMap);

    // 合种作物只展示主土地；从属土地的信息已经合并到主土地卡片。
    if (occupiedByMaster) continue;

    // 未解锁
    if (!land.unlocked) {
      details.push({
        id: landId, unlocked: false, status: 'locked',
        plantName: '', phaseName: '',
        level, maxLevel, landsLevel, landSize, landType, landTypeName,
        couldUnlock, couldUpgrade,
        currentSeason: 0, totalSeason: 0,
        occupiedByMaster: false, masterLandId: 0,
        occupiedLandIds: [], plantSize: 1
      });
      continue;
    }

    const plant = sourceLand && sourceLand.plant;

    // 空地
    if (!plant || !plant.phases || plant.phases.length === 0) {
      details.push({
        id: landId, unlocked: true, status: 'empty',
        plantName: '', phaseName: '空地',
        level, maxLevel, landsLevel, landSize, landType, landTypeName,
        couldUnlock, couldUpgrade,
        currentSeason: 0, totalSeason: 0,
        occupiedByMaster, masterLandId, occupiedLandIds, plantSize: 1
      });
      continue;
    }

    const rawPlantId = toNum(plant.id);
    const plantConfig = getPlantByIdOrSeedId(rawPlantId);
    const plantId = toNum(plantConfig?.id) || rawPlantId;
    const currentPhase = getCurrentPhase(plant.phases, false, '', plantId);
    if (!currentPhase) {
      details.push({
        id: landId, unlocked: true, status: 'empty',
        plantName: '', phaseName: '',
        level, maxLevel, landsLevel, landSize, landType, landTypeName,
        couldUnlock, couldUpgrade,
        currentSeason: 0, totalSeason: 0,
        occupiedByMaster, masterLandId, occupiedLandIds, plantSize: 1
      });
      continue;
    }

    const phase = toNum(currentPhase.phase);
    const mutantConfigIds = plant.mutant_config_ids || [];
    const displayPlantId = getMutantDisplayPlantId(plantId, mutantConfigIds);
    const runtimeItemName = String(getItemById(rawPlantId)?.name || '')
      .replace(/种子$/, '')
      .trim();
    const displayName = getKnownPlantName(displayPlantId)
      || getKnownPlantName(plantId)
      || String(plant.name || '').trim()
      || runtimeItemName
      || getPlantName(plantId);
    const plantInfo = plantConfig;
    const seedId = toNum(plantInfo?.seed_id)
      || toNum(plant.seed_id)
      || (isSeedItem(rawPlantId) ? rawPlantId : 0);
    const seedImage = seedId > 0 ? getSeedImageBySeedId(seedId) : '';
    const occupiedPlantSize = occupiedLandIds.length > 1
      ? Math.round(Math.sqrt(occupiedLandIds.length))
      : 1;
    const plantSize = Math.max(
      1,
      toNum(plantInfo && plantInfo.size) || 1,
      occupiedPlantSize
    );
    const plantImage = getMutantPlantImageByPhase(plantId, mutantConfigIds, toNum(currentPhase.image_phase));
    const totalSeason = Math.max(1, toNum(plantInfo && plantInfo.seasons) || 1);
    const rawSeason = toNum(plant.season);
    const currentSeason = rawSeason > 0 ? Math.min(rawSeason, totalSeason) : 1;
    const phaseName = currentPhase.phaseName || PHASE_NAMES[phase] || '';

    // 计算剩余成熟时间
    const maturePhaseData = Array.isArray(plant.phases)
      ? plant.phases
        .filter(p => p && toTimeSec(p.begin_time) > 0)
        .sort((left, right) => toTimeSec(right.begin_time) - toTimeSec(left.begin_time))[0]
      : null;
    const matureTime = maturePhaseData ? toTimeSec(maturePhaseData.begin_time) : 0;
    const matureInSec = matureTime > serverTime ? matureTime - serverTime : 0;
    const totalGrowTime = getPlantGrowTime(plantId);
    const phaseStartTime = toTimeSec(currentPhase.begin_time);
    const nextPhaseData = Array.isArray(plant.phases)
      ? plant.phases
        .filter(item => item && toTimeSec(item.begin_time) > phaseStartTime)
        .sort((left, right) => toTimeSec(left.begin_time) - toTimeSec(right.begin_time))[0]
      : null;
    const phaseEndTime = nextPhaseData ? toTimeSec(nextPhaseData.begin_time) : 0;

    // 确定状态
    let status = 'growing';
    if (phase === PlantPhase.MATURE) status = 'harvestable';
    else if (phase === PlantPhase.DEAD) status = 'dead';
    else if (phase === PlantPhase.UNKNOWN || !plant.phases.length) status = 'empty';

    // 是否需要浇水/除草/除虫
    const needWater = toNum(plant.dry_num) > 0 ||
      (toTimeSec(currentPhase.dry_time) > 0 && toTimeSec(currentPhase.dry_time) <= serverTime);
    const needWeed = (plant.weed_owners && plant.weed_owners.length > 0) ||
      (toTimeSec(currentPhase.weeds_time) > 0 && toTimeSec(currentPhase.weeds_time) <= serverTime);
    const needBug = (plant.insect_owners && plant.insect_owners.length > 0) ||
      (toTimeSec(currentPhase.insect_time) > 0 && toTimeSec(currentPhase.insect_time) <= serverTime);

    // 变异效果
    const mutantEffects = getMutantEffectsByIds(mutantConfigIds);
    const qixiDew = getQixiDewStatus(plant);

    details.push({
      id: landId, unlocked: true, status, batchFertilize: true,
      plantName: displayName, plantId, displayPlantId, seedId, seedImage, plantImage,
      phase, imagePhase: toNum(currentPhase.image_phase), phaseName, currentSeason, totalSeason,
      matureInSec, matureAtSec: matureTime, totalGrowTime, phaseStartTime, phaseEndTime,
      needWater, needWeed, needBug,
      stealable: !!plant.stealable,
      level, maxLevel, landsLevel, landSize, landType, landTypeName,
      couldUnlock, couldUpgrade,
      occupiedByMaster, masterLandId, occupiedLandIds,
      plantSize, mutantEffects, qixiDew
    });
  }

  return { lands: details, summary: summarizeLandDetails(details) };
}

async function getLandsDetail({ reportDeferral = false } = {}) {
  try {
    return describeLands(await getAllLands());
  } catch (error) {
    if (reportDeferral && getGameRequestDeferral(error)) throw error;
    return { lands: [], summary: {} };
  }
}

// ---- 面板土地读取缓存（下游刷新不穿透腾讯上游） ----
// FarmPanel 60s 固定轮询 /api/lands；无缓存时每次直发 AllLands（固定间隔
// 机器指纹）。只供面板 RPC 'getLands' 使用；农场 tick、成熟收获链
// （runFarmOperation/harvestOwnAtMaturity）与 removeAllPlants 继续走
// 无缓存的 getAllLands()/getLandsDetail() 新鲜读取。getLandsDetail 吞掉
// 上游普通错误返回空结构并缓存 60s；计划内暂停保留面板已有数据。
const LANDS_PANEL_CACHE_MS = 60 * 1000;
let panelLandsCache = null;
let panelLandsCacheAt = 0;
let panelLandsInFlight = null;
let panelRevision = 0;
let lastHarvestUpdate = 0;
// Keep the last complete layout across invalidations. A push with only the
// harvested plots must not shrink the map, even while its cache is empty.
let panelLandIds = [];

function occupiedCells(land) {
  return land.occupiedLandIds?.length ? land.occupiedLandIds : [land.id];
}

function cachePanelDetail(detail) {
  if (detail.lands.length) panelLandIds = detail.lands.flatMap(occupiedCells);
  panelLandsCache = detail;
  panelLandsCacheAt = Date.now();
}

// The normal status stream carries a timestamp only while the complete
// harvest or replant result is available to a cache-only reader.
function getPanelHarvestAt() {
  if (!panelLandsCache || Date.now() - panelLandsCacheAt >= LANDS_PANEL_CACHE_MS) return 0;
  return panelLandsCache.harvestUpdatedAt || 0;
}

function timedPanelDetail(detail) {
  return { ...detail, serverTimeSec: getServerTimeSec() };
}

async function getLandsDetailForPanel({ cachedOnly = false } = {}) {
  const now = Date.now();
  if (panelLandsCache && now - panelLandsCacheAt < LANDS_PANEL_CACHE_MS) {
    return timedPanelDetail(panelLandsCache);
  }
  // The extra UI update just after a maturity deadline is strictly local.
  // Leave its current map in place when the harvest worker has no full snapshot.
  if (cachedOnly) return null;
  if (panelLandsInFlight) return panelLandsInFlight;
  const pending = (async () => {
    try {
      const detail = await getLandsDetail({ reportDeferral: true });
      if (panelLandsInFlight === pending) cachePanelDetail(detail);
      return timedPanelDetail(panelLandsCache || detail);
    } finally {
      if (panelLandsInFlight === pending) panelLandsInFlight = null;
    }
  })();
  panelLandsInFlight = pending;
  return pending;
}

// A four-cell crop contributes one card, but all four ids remain part of
// the layout. Accept a complete linked group or its master-only equivalent.
function coversPanelLayout(lands, detail, required) {
  const rows = new Map(lands.map(row => [toNum(row?.id), row]));
  if (rows.size !== lands.length) return false;
  const owners = new Map();
  for (const card of detail.lands) {
    const cells = occupiedCells(card);
    if (cells[0] !== card.id || (cells.length !== 1 && cells.length !== 4)
      || (card.plantSize === 2 && cells.length !== 4)) return false;
    const present = cells.filter(id => rows.has(id)).length;
    if (present !== cells.length && present !== 1) return false;
    for (const cell of cells) {
      if (!Number.isSafeInteger(cell) || cell <= 0 || owners.has(cell)) return false;
      owners.set(cell, card.id);
    }
  }
  for (const [id, row] of rows) {
    const parent = toNum(row?.master_land_id);
    if (!owners.has(id) || (parent && parent !== owners.get(id))) return false;
  }
  return [...required].every(id => owners.has(id));
}

// The harvest loop already reads a full snapshot to verify a new season or
// replant. Only publish it if every target is represented and no intervening
// own-land change invalidated the request. Never prime from a partial push.
function capturePanelUpdate(targets) {
  const revision = panelRevision;
  const required = new Set([...targets, ...panelLandIds]);
  return snapshot => {
    if (revision !== panelRevision || !Array.isArray(snapshot?.lands) || !snapshot.lands.length) return false;
    try {
      const detail = describeLands(snapshot);
      if (revision !== panelRevision || !coversPanelLayout(snapshot.lands, detail, required)) return false;
      invalidatePanelLandsCache();
      lastHarvestUpdate = Math.max(Date.now(), lastHarvestUpdate + 1);
      cachePanelDetail({ ...detail, harvestUpdatedAt: lastHarvestUpdate });
      return true;
    } catch {
      // A display failure cannot alter the acknowledged harvest or request a retry.
      return false;
    }
  };
}

function invalidatePanelLandsCache() {
  panelRevision++;
  panelLandsCache = null;
  panelLandsCacheAt = 0;
  // 在途读取解除引用：其完成体检查 inFlight === pending 失败，不写回旧状态
  panelLandsInFlight = null;
}

module.exports = {
  getCurrentPhase,
  convertServerPhaseToClient,
  buildLandMap,
  getDisplayLandContext,
  isOccupiedSlaveLand,
  analyzeLands,
  resolveRemovableHarvestedLands,
  getQixiDewStatus,
  getLandsDetail,
  getLandsDetailForPanel,
  getPanelHarvestAt,
  invalidatePanelLandsCache,
  capturePanelUpdate
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState } = require('./business-state');
  registerDataState('services/farm-land-analyzer.js', () => ({ panelLandsCache, panelLandsCacheAt }), value => {
      panelLandsCache = value.panelLandsCache;
      panelLandsCacheAt = value.panelLandsCacheAt;
      lastHarvestUpdate = Math.max(lastHarvestUpdate, panelLandsCache?.harvestUpdatedAt || 0);
      panelRevision++;
      panelLandIds = panelLandsCache?.lands?.flatMap(occupiedCells) || [];
  }, { idle: () => !panelLandsInFlight, });
}
