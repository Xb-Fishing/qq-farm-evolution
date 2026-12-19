
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  plant2x2Seed = require('./business-state').wrapBusinessFunction('services/planting-service.js:plant2x2Seed', plant2x2Seed);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  plantPrioritized2x2Crops = require('./business-state').wrapBusinessFunction('services/planting-service.js:plantPrioritized2x2Crops', plantPrioritized2x2Crops);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  plantSeeds = require('./business-state').wrapBusinessFunction('services/planting-service.js:plantSeeds', plantSeeds);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  plantFromBagSeeds = require('./business-state').wrapBusinessFunction('services/planting-service.js:plantFromBagSeeds', plantFromBagSeeds);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  findBestSeed = require('./business-state').wrapBusinessFunction('services/planting-service.js:findBestSeed', findBestSeed);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  findBestSeedFromLocal = require('./business-state').wrapBusinessFunction('services/planting-service.js:findBestSeedFromLocal', findBestSeedFromLocal);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getAvailableSeeds = require('./business-state').wrapBusinessFunction('services/planting-service.js:getAvailableSeeds', getAvailableSeeds);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  autoPlantEmptyLands = require('./business-state').wrapBusinessFunction('services/planting-service.js:autoPlantEmptyLands', autoPlantEmptyLands);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  plantFromShop = require('./business-state').wrapBusinessFunction('services/planting-service.js:plantFromShop', plantFromShop);
}
const { sendMsgAsync: nativeSendMsgAsync, getUserState, getWsErrorState } = require('../utils/network');
const ownQuietPriority = require('./own-quiet-priority');
const sendMsgAsync = ownQuietPriority.wrapSend(nativeSendMsgAsync);
const { types } = require('../utils/proto');
const { toNum, toLong, toTimeSec, getServerTimeSec, log, logWarn } = require('../utils/utils');
const { getPlantNameBySeedId, getPlantGrowTime, formatGrowTime, getAllSeeds, getPlantBySeedId, getPlantById } = require('../config/gameConfig');
const {
  getPlantingStrategy,
  getPreferredSeed,
  getBagSeedPriority,
  getBagSeedLandRule,
  getBagSeedSkip,
  getShopWhenBagSeedsSkipped,
  getBagSeedFallbackStrategy,
  getPrioritize2x2Crops,
  getPlantOrderRandom,
  getPlantDelaySeconds,
} = require('../models/store');
const { shuffleInPlace, pauseSeconds } = require('../utils/behavior');
const { getPlantRankings } = require('./analytics');
const { getBagSeeds } = require('./warehouse');
const { getShopInfo, buyGoods, getSeedShopId } = require('./farm-api');
const { reconcileGold, seedGoldAmounts } = require('./wallet-reconciliation');
const { buildLandMap, getDisplayLandContext } = require('./farm-land-analyzer');
const { runFertilizerByConfig } = require('./farm-fertilizer');
const { removePlant } = require('./farm-api');

const { getLandTypeByLevel } = require('../config/land-types');
const forage = require('./ranch-forage');
const FARM_COLUMNS = 4;
const FARM_ROWS = 6;
let reserved2x2GroupKeys = [];
let last2x2WaitingSignature = '';
// 等待区预留期限：key -> 首次「实际圈住空地」的预留时刻 + 60s。轮询与清空
// 进度都不续期，全生长中（一块空地都没有）的组合不拦 1x1、不消耗该期限，
// 期限只在真的开始 withhold 空地时起算；到期即释放给普通 1x1 种植。
// released 记录释放时「仍被占用地块的作物身份」（植物 + 播种时刻）：同一
// 停滞作物（如已成熟却始终没人收）不得重新圈地；只有某块地被证明换了新
// 种植周期/新占用（出现释放时不存在的作物身份）才作废重来——单纯收割掉
// 一块旧作物、预测成熟时刻的抖动/进度推进都不算新周期。防止 1x1 补种把
// 同一组合永久饿死。
let waiting2x2Deadlines = new Map();
let released2x2Keys = new Map();
const failed2x2Retries = new Map();
const TWO_BY_TWO_RETRY_DELAY_MS = 30_000;
// 2x2 等待预留的硬窗口：只有「剩余植株从现在起 60 秒内必然全部清空」的
// 相邻方块才允许预留，远期成熟/未知数据/未到末季一律不预留，空地立即回到
// 普通 1x1 策略。只做资格过滤，不作为并列组合间的排序容差。
const TWO_BY_TWO_CLEAR_TIME_TOLERANCE_SEC = 60;

// ─── 种植策略标签 ───

const PLANTING_STRATEGY_LABELS = {
  preferred: '优先种植种子',
  level: '最高等级作物',
  max_exp: '最大经验/时',
  max_fert_exp: '最大普通肥经验/时',
  max_profit: '最大净利润/时',
  max_fert_profit: '最大普通肥净利润/时',
  bag_priority: '背包种子优先'
};

function getPlantingStrategyLabel(strategy) {
  return PLANTING_STRATEGY_LABELS[strategy] || strategy;
}

function getCurrentAccountId() {
  const userState = getUserState();
  return String((userState && userState.accountId) || process.env.FARM_ACCOUNT_ID || '').trim();
}

// ─── 编码/解码 ───

/** 编码种植请求 */
function encodePlantRequest(seedId, landIds) {
  return types.PlantRequest.encode(types.PlantRequest.create({
    items: [{
      seed_id: toLong(seedId),
      land_ids: (landIds || []).map(id => toLong(id)),
    }],
  })).finish();
}

/** 根据种子 ID 获取植物占地大小（用于合并种植） */
function getPlantSizeBySeedId(seedId) {
  const plant = getPlantBySeedId(toNum(seedId));
  if (!plant) return 0;
  return Math.max(1, toNum(plant.size) || 1);
}

function isSeedLockedByLevel(seed, userLevel) {
  const requiredLevel = Number(seed && seed.requiredLevel);
  return Number.isFinite(requiredLevel) && requiredLevel > Number(userLevel || 0);
}

function isLockedPlantError(error) {
  const message = String(error && error.message || error || '').toLowerCase();
  return /锁定|未解锁|等级不足|level|lock|unlock/.test(message);
}

function groupKey(landIds) {
  return [...landIds].map(Number).sort((a, b) => a - b).join('-');
}

function isReserved2x2Land(landId) {
  return reserved2x2GroupKeys.some(key => key.split('-').includes(String(landId)));
}

/** 构建所有合法 2x2 组合；协议锚点为左下角。 */
function build2x2LandGroups(lands) {
  const unlockedIds = new Set(
    (Array.isArray(lands) ? lands : [])
      .filter(land => land?.unlocked)
      .map(land => toNum(land.id))
      .filter(Boolean)
  );
  const groups = [];

  for (let bottomRow = 1; bottomRow < FARM_ROWS; bottomRow++) {
    for (let column = 0; column < FARM_COLUMNS - 1; column++) {
      const masterLandId = bottomRow * FARM_COLUMNS + column + 1;
      const landIds = [
        masterLandId,
        masterLandId + 1,
        masterLandId - FARM_COLUMNS,
        masterLandId - FARM_COLUMNS + 1,
      ];
      if (!landIds.every(id => unlockedIds.has(id))) continue;
      groups.push({
        key: groupKey(landIds),
        masterLandId,
        landIds,
      });
    }
  }
  return groups;
}

function getActive2x2Footprints(lands) {
  return (Array.isArray(lands) ? lands : [])
    .map((land) => {
      const masterLandId = toNum(land?.id);
      const slaves = Array.isArray(land?.slave_land_ids)
        ? land.slave_land_ids.map(toNum).filter(Boolean)
        : [];
      const landIds = [masterLandId, ...slaves].filter(Boolean);
      return slaves.length === 3
        ? { key: groupKey(landIds), landIds: new Set(landIds) }
        : null;
    })
    .filter(Boolean);
}

function overlapsLandIds(left, right) {
  return left.some(id => right.has(id));
}

function selectMaximumNonOverlappingGroups(groups, limit) {
  const candidates = [...groups].sort((a, b) => a.masterLandId - b.masterLandId);
  let best = [];

  function search(index, selected, occupied) {
    if (selected.length > best.length) best = [...selected];
    if (selected.length >= limit || index >= candidates.length) return;
    if (selected.length + candidates.length - index <= best.length) return;

    const group = candidates[index];
    if (!group.landIds.some(id => occupied.has(id))) {
      const nextOccupied = new Set(occupied);
      group.landIds.forEach(id => nextOccupied.add(id));
      search(index + 1, [...selected, group], nextOccupied);
    }
    search(index + 1, selected, occupied);
  }

  search(0, [], new Set());
  return best;
}

/**
 * 地块预计清空时刻（秒）。空地=0；成熟/生长中的植株返回
 * max(服务器当前时间, 成熟时刻) + 剩余季数 × 单季生长时长。
 * 任何未知（无阶段数据、成熟时刻缺失、植物配置缺失、多季但单季时长未知）
 * 一律返回 MAX_SAFE_INTEGER：不能把无法证明 60 秒内清空的地块当成可预留。
 */
function getEstimatedLandClearAt(land, emptySet) {
  const landId = toNum(land?.id);
  if (emptySet.has(landId)) return 0;

  const plant = land?.plant;
  const phases = Array.isArray(plant?.phases) ? plant.phases : [];
  if (phases.length === 0) return Number.MAX_SAFE_INTEGER;

  const maturePhase = phases.find(phase => toNum(phase?.phase) === 6);
  const matureAt = toTimeSec(maturePhase?.begin_time);
  if (matureAt <= 0) return Number.MAX_SAFE_INTEGER;

  const plantConfig = getPlantById(toNum(plant.id));
  if (!plantConfig) return Number.MAX_SAFE_INTEGER;

  const currentSeason = Math.max(1, toNum(plant.season) || 1);
  const totalSeasons = Math.max(currentSeason, toNum(plantConfig?.seasons) || currentSeason);
  const remainingSeasons = Math.max(0, totalSeasons - currentSeason);
  const growSeconds = Math.max(0, toNum(getPlantGrowTime(toNum(plant.id))));
  if (remainingSeasons > 0 && growSeconds <= 0) return Number.MAX_SAFE_INTEGER;

  return Math.max(getServerTimeSec(), matureAt) + remainingSeasons * growSeconds;
}

function reset2x2WaitingState() {
  reserved2x2GroupKeys = [];
  last2x2WaitingSignature = '';
  waiting2x2Deadlines = new Map();
  released2x2Keys = new Map();
}

/**
 * 组合内「仍被占用地块」的作物身份表：landId -> `植物ID|播种时刻`。
 * 播种时刻只取 phase 1（播种阶段）的 begin_time——同一植株它永不变；
 * 后续阶段（含成熟时刻）的服务器重算/抖动不进身份。缺播种时刻时记 '?'，
 * 宁可认不出新周期也不把成熟时刻抖动当成新种植。收割（占用变空地）只会
 * 让条目从表里消失，不会凭空造出新身份。
 */
function getGroupCropIdentities(group, landMap, emptySet) {
  const identities = new Map();
  for (const id of group.landIds) {
    if (emptySet.has(id)) continue;
    const plant = landMap.get(id)?.plant;
    const phases = Array.isArray(plant?.phases) ? plant.phases : [];
    const seedPhase = phases.find(phase => toNum(phase?.phase) === 1);
    const plantedAt = toTimeSec(seedPhase?.begin_time);
    identities.set(id, `${toNum(plant?.id)}|${plantedAt > 0 ? plantedAt : '?'}`);
  }
  return identities;
}

function sameCropCycle(released, current) {
  if (released === current) return true;
  const [releasedPlant, releasedAt] = String(released).split('|');
  const [currentPlant, currentAt] = String(current).split('|');
  if (releasedPlant !== currentPlant) return false;
  // 播种时刻一侧未知：无法证明换了周期，按同一周期对待（宁可不放行）。
  return releasedAt === '?' || currentAt === '?';
}

/** 释放后有地块出现了释放时不存在的作物身份 = 被证明的新种植/新占用。 */
function hasProvenNewOccupation(releasedIdentities, currentIdentities) {
  for (const [id, current] of currentIdentities) {
    if (!sameCropCycle(releasedIdentities.get(id), current)) return true;
  }
  return false;
}

/**
 * 优先选择已完全空闲的组合，并且最多保留一个仍在等待清空的组合。
 * 等待组合必须满足硬窗口：从当前服务器时间起 60 秒内全部地块必然清空
 * （空地或末季成熟），未知/远期/未到末季的组合不预留，其空地立即交给
 * 普通 1x1 种植。等待期限自首次「实际圈住空地」起 60 秒，不因轮询或清空
 * 进度续期；到期释放按占用地块作物身份记忆，同一停滞作物（含后续单纯
 * 收割一块旧作物）不重圈，被证明的新种植/新占用才重来。
 */
function select2x2Reservations(groups, emptyLandIds, desiredCount, lands) {
  const emptySet = new Set((emptyLandIds || []).map(toNum).filter(Boolean));
  const landMap = buildLandMap(lands);
  const activeFootprints = getActive2x2Footprints(lands);
  const nowSec = getServerTimeSec();
  const candidates = (groups || []).filter((group) => {
    return !activeFootprints.some(
      footprint => overlapsLandIds(group.landIds, footprint.landIds)
    );
  });
  const ready = candidates
    .filter(group => group.landIds.every(id => emptySet.has(id)));
  // 组合完全清空即进入立种路径：清掉等待期限与释放标记，下次等待从零起算。
  for (const group of ready) {
    waiting2x2Deadlines.delete(group.key);
    released2x2Keys.delete(group.key);
  }
  const selected = selectMaximumNonOverlappingGroups(ready, desiredCount);
  const occupied = new Set(selected.flatMap(group => group.landIds));

  const previousReservations = new Set(reserved2x2GroupKeys);
  const windowEnd = nowSec + TWO_BY_TWO_CLEAR_TIME_TOLERANCE_SEC;
  const waiting = [];
  for (const group of candidates) {
    if (group.landIds.every(id => emptySet.has(id))) continue;
    // 硬窗口过滤：任一剩余地块无法在 60 秒内清空（含一切未知）就不预留。
    let clearAt = nowSec;
    let eligible = true;
    for (const id of group.landIds) {
      if (emptySet.has(id)) continue;
      const est = getEstimatedLandClearAt(landMap.get(id), emptySet);
      if (est > windowEnd) { eligible = false; break; }
      clearAt = Math.max(clearAt, est);
    }
    if (!eligible) continue;
    const currentIdentities = getGroupCropIdentities(group, landMap, emptySet);
    const releasedIdentities = released2x2Keys.get(group.key);
    if (releasedIdentities !== undefined) {
      // 同一停滞作物不得重新圈地：只有出现释放时不存在的作物身份（新种植
      // /新占用）才作废标记重来；单纯又收割掉一块旧作物不算。
      if (!hasProvenNewOccupation(releasedIdentities, currentIdentities)) continue;
      released2x2Keys.delete(group.key);
    }
    const deadline = waiting2x2Deadlines.get(group.key);
    if (deadline !== undefined && deadline <= nowSec) {
      // 等待期限到点：释放给普通种植，记下此刻仍占用地块的作物身份。
      waiting2x2Deadlines.delete(group.key);
      released2x2Keys.set(group.key, currentIdentities);
      continue;
    }
    waiting.push({ group, clearAt });
  }

  waiting.sort((a, b) => {
    // 按真实最早清空时刻严格升序：时间偏好就是优先级。曾经用 60 秒容差把
    // 窗口内组合全部视为并列，早清空偏好被完全吞掉（2026-10-04 反例）。
    if (a.clearAt !== b.clearAt) return a.clearAt - b.clearAt;
    // 真正同一时刻并列才稳定：先保持既有预留避免并列间漂移，再按锚点排序。
    const reservedA = previousReservations.has(a.group.key) ? 1 : 0;
    const reservedB = previousReservations.has(b.group.key) ? 1 : 0;
    if (reservedA !== reservedB) return reservedB - reservedA;
    return a.group.masterLandId - b.group.masterLandId;
  });

  // 已完整空闲的区域可以种植多组；需要等待的区域最多只预留一组。
  for (const { group } of waiting) {
    if (selected.length >= desiredCount) break;
    if (group.landIds.some(id => occupied.has(id))) continue;
    selected.push(group);
    group.landIds.forEach(id => occupied.add(id));
    // 期限只在组合真的圈住空地时起算（全生长中不拦 1x1、不耗预算），
    // 且只记首次起算时刻，之后轮询/清空进度都不改写。
    if (!waiting2x2Deadlines.has(group.key)
      && group.landIds.some(id => emptySet.has(id))) {
      waiting2x2Deadlines.set(group.key, windowEnd);
    }
    break;
  }

  reserved2x2GroupKeys = selected
    .filter(group => !group.landIds.every(id => emptySet.has(id)))
    .map(group => group.key);
  // 期限与释放标记只对当前仍存在的组合有意义：组合消失（锁定/重叠/降级）
  // 即作废，重新出现时从零起算，不残留跨轮次的旧预留痕迹。
  const candidateKeys = new Set(candidates.map(group => group.key));
  for (const key of waiting2x2Deadlines.keys()) {
    if (!candidateKeys.has(key)) waiting2x2Deadlines.delete(key);
  }
  // released 是 Map（key -> 身份表）：按 .keys() 迭代，不能用 Set 的值迭代。
  for (const key of released2x2Keys.keys()) {
    if (!candidateKeys.has(key)) released2x2Keys.delete(key);
  }
  return selected;
}

function expandRemoved2x2Lands(emptyLandIds, removedLandIds, lands) {
  const result = new Set((emptyLandIds || []).map(toNum).filter(Boolean));
  const landMap = buildLandMap(lands);
  for (const rawId of removedLandIds || []) {
    const landId = toNum(rawId);
    if (!landId) continue;
    result.add(landId);
    const land = landMap.get(landId);
    for (const slaveId of land?.slave_land_ids || []) {
      const id = toNum(slaveId);
      if (id) result.add(id);
    }
  }
  return [...result];
}

async function plant2x2Seed(seedId, group) {
  const payload = encodePlantRequest(seedId, group.landIds);
  const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'Plant', payload);
  const reply = types.PlantReply.decode(body);
  const expected = Number(getPlantBySeedId(seedId)?.id);
  const ids = new Set(group.landIds);
  const seen = new Set();
  // The game can return just the four links. If it also provides the crop,
  // that crop and every link touching these plots must agree with this group.
  const linked = (reply?.land || []).every(row => {
    const id = toNum(row.id);
    const master = toNum(row.master_land_id);
    const children = (row.slave_land_ids || []).map(toNum);
    if (!ids.has(id)) return !ids.has(master) && !children.some(child => ids.has(child));
    if (seen.has(id) || (toNum(row.plant?.id) && toNum(row.plant.id) !== expected)) return false;
    seen.add(id);
    if (id !== group.masterLandId) return master === group.masterLandId && children.length === 0;
    return (!master || master === id) && toNum(row.land_size) === 2
      && children.length === 3 && new Set(children).size === 3
      && children.every(child => child !== id && ids.has(child));
  });
  if (!linked || seen.size !== 4 || !seen.has(group.masterLandId)) {
    throw new Error(`服务器未确认 2x2 土地关联: ${group.landIds.join(',')}`);
  }
  return {
    masterLandId: group.masterLandId,
    occupiedLandIds: [...group.landIds],
  };
}

async function plantPrioritized2x2Crops(emptyLandIds, lands, accountId) {
  if (!getPrioritize2x2Crops(accountId)) {
    reset2x2WaitingState();
    return { reservedLandIds: [], plantedMasterIds: [], plantedCount: 0, occupiedCount: 0 };
  }

  let bagSeeds;
  try {
    bagSeeds = await getBagSeeds();
  } catch (err) {
    logWarn('种植', `读取四格种子失败，继续普通种植: ${err.message}`, {
      module: 'farm',
      event: '读取2x2种子',
      result: 'error',
    });
    return { reservedLandIds: [], plantedMasterIds: [], plantedCount: 0, occupiedCount: 0 };
  }
  const userState = getUserState();
  const userLevel = Number(userState && userState.level) || 0;
  const size2SkipIds = new Set(getBagSeedSkip(accountId).map(Number));
  const size2BagSeeds = bagSeeds.filter(seed =>
    Number(seed?.count) > 0 && Number(seed?.plantSize) === 2
  );
  const skippedSize2Seeds = size2BagSeeds.filter(seed => size2SkipIds.has(Number(seed.seedId)));
  if (skippedSize2Seeds.length > 0) {
    log('种植', `已跳过不播种名单中的四格背包种子: ${skippedSize2Seeds.map(seed => seed.name || seed.seedId).join('，')}`, {
      module: 'farm',
      event: '种植2x2作物',
      result: 'skip_configured',
      seedIds: skippedSize2Seeds.map(seed => Number(seed.seedId)),
    });
  }
  const sortedSize2Seeds = sortBagSeedsForPlanting(
    size2BagSeeds.filter(seed => !size2SkipIds.has(Number(seed.seedId))),
    getBagSeedPriority(accountId)
  ).map(seed => ({ ...seed, count: Number(seed.count) || 0 }));
  const lockedByLevelSeeds = sortedSize2Seeds.filter(seed => isSeedLockedByLevel(seed, userLevel));
  const size2Seeds = sortedSize2Seeds.filter(seed => !isSeedLockedByLevel(seed, userLevel));

  if (lockedByLevelSeeds.length > 0) {
    log('种植', `已跳过当前等级未解锁的 2x2 背包种子: ${lockedByLevelSeeds.map(seed => seed.name || seed.seedId).join('，')}`, {
      module: 'farm',
      event: '种植2x2作物',
      result: 'skip_locked',
      seedIds: lockedByLevelSeeds.map(seed => seed.seedId),
      userLevel,
    });
  }

  const totalSeedCount = size2Seeds.reduce((sum, seed) => sum + seed.count, 0);
  if (totalSeedCount <= 0) {
    reset2x2WaitingState();
    return { reservedLandIds: [], plantedMasterIds: [], plantedCount: 0, occupiedCount: 0 };
  }

  const groups = build2x2LandGroups(lands);
  const reservations = select2x2Reservations(
    groups,
    emptyLandIds,
    Math.min(totalSeedCount, groups.length),
    lands
  );
  const reservedLandIdSet = new Set(reservations.flatMap(group => group.landIds));
  const emptySet = new Set((emptyLandIds || []).map(toNum).filter(Boolean));
  const readyGroups = reservations.filter(group => group.landIds.every(id => emptySet.has(id)));
  const plantedMasterIds = [];
  let occupiedCount = 0;

  function release2x2Reservation(group) {
    for (const landId of group.landIds) reservedLandIdSet.delete(landId);
  }

  function hasRetryBlocked2x2Seed(group) {
    const now = Date.now();
    return size2Seeds.some((seed) => {
      if (Number(seed.count || 0) <= 0) return false;
      const retryKey = `${group.key}:${seed.seedId}`;
      const retryAt = failed2x2Retries.get(retryKey) || 0;
      return retryAt > now;
    });
  }

  function pickNext2x2Seed(group) {
    const now = Date.now();
    return size2Seeds.find((seed) => {
      if (Number(seed.count || 0) <= 0) return false;
      const retryKey = `${group.key}:${seed.seedId}`;
      const retryAt = failed2x2Retries.get(retryKey) || 0;
      return retryAt <= now;
    }) || null;
  }

  for (const group of readyGroups) {
    let seed = pickNext2x2Seed(group);
    if (!seed && !hasRetryBlocked2x2Seed(group)) {
      release2x2Reservation(group);
      continue;
    }

    while (seed) {
      const retryKey = `${group.key}:${seed.seedId}`;
      try {
        const result = await plant2x2Seed(seed.seedId, group);
        failed2x2Retries.delete(retryKey);
        seed.count -= 1;
        plantedMasterIds.push(result.masterLandId);
        occupiedCount += result.occupiedLandIds.length;
        result.occupiedLandIds.forEach(id => emptySet.delete(id));
        log('种植', `已优先种植 2x2 作物 ${seed.name}，主地块#${result.masterLandId}，占地 ${result.occupiedLandIds.join(',')}`, {
          module: 'farm',
          event: '种植2x2作物',
          result: 'ok',
          seedId: seed.seedId,
          masterLandId: result.masterLandId,
          landIds: result.occupiedLandIds,
        });
        break;
      } catch (err) {
        if (isLockedPlantError(err)) {
          seed.count = 0;
          failed2x2Retries.delete(retryKey);
          const nextSeed = pickNext2x2Seed(group);
          logWarn('种植', nextSeed
            ? `2x2 作物 ${seed.name} 当前不可种植，已切换其他 2x2 作物: ${err.message}`
            : `2x2 作物 ${seed.name} 当前不可种植，且没有其他可切换的 2x2 作物: ${err.message}`, {
            module: 'farm',
            event: '种植2x2作物',
            result: 'seed_locked',
            seedId: seed.seedId,
            landIds: group.landIds,
          });
          if (!nextSeed && !hasRetryBlocked2x2Seed(group))
            release2x2Reservation(group);
          seed = nextSeed;
          continue;
        }

        failed2x2Retries.set(retryKey, Date.now() + TWO_BY_TWO_RETRY_DELAY_MS);
        logWarn('种植', `2x2 作物 ${seed.name} 种植失败: ${err.message}`, {
          module: 'farm',
          event: '种植2x2作物',
          result: 'error',
          seedId: seed.seedId,
          landIds: group.landIds,
        });
        break;
      }
    }
    await pauseSeconds(getPlantDelaySeconds(getCurrentAccountId()));
  }

  if (reservations.length > readyGroups.length) {
    const readyKeys = new Set(readyGroups.map(group => group.key));
    const waiting = reservations
      .filter(group => !readyKeys.has(group.key))
      .map(group => group.landIds.join(','));
    const waitingSignature = waiting.join('|');
    if (waiting.length > 0 && waitingSignature !== last2x2WaitingSignature) {
      log('种植', `已为 2x2 作物预留土地，等待区域清空: ${waiting.join(' | ')}`, {
        module: 'farm',
        event: '预留2x2土地',
        result: 'waiting',
        groups: waiting,
      });
    }
    last2x2WaitingSignature = waitingSignature;
  } else {
    last2x2WaitingSignature = '';
  }

  return {
    reservedLandIds: [...reservedLandIdSet],
    plantedMasterIds,
    plantedCount: plantedMasterIds.length,
    occupiedCount
  };
}

// ─── 种植核心 ───

// Some replies list the child only on its master, or the master only on
// a child. Neither participant can confirm an independent single plot.
function confirmedSingles(lands, selected, expected) {
  const matched = new Set();
  const blocked = new Set();
  const seen = new Set();
  for (const row of lands || []) {
    const id = toNum(row.id);
    const master = toNum(row.master_land_id);
    const size = toNum(row.land_size);
    if (seen.has(id) || (size !== 0 && size !== 1)) blocked.add(id);
    seen.add(id);
    if (master && master !== id) {
      blocked.add(master);
      blocked.add(id);
    }
    for (const child of row.slave_land_ids || []) {
      blocked.add(id);
      blocked.add(toNum(child));
    }
    if (toNum(row.plant?.id) === expected) matched.add(id);
  }
  return selected.filter(id => matched.has(id) && !blocked.has(id));
}

/**
 * 在指定地块种植指定种子
 * @param {number} seedId - 种子 ID
 * @param {number[]} landIds - 地块 ID 列表
 * @param {object} options - { maxPlantCount, stopOnError }
 * @returns {{ planted, plantedLandIds, occupiedLandIds }} 种植结果
 */
async function plantSeeds(seedId, landIds, options = {}) {
  let planted = 0;
  const plantedLandIds = [];
  const occupiedSet = new Set();
  const maxPlantCount = Math.max(1, toNum(options.maxPlantCount) || 1) || Number.POSITIVE_INFINITY;
  const accountId = getCurrentAccountId();
  const ids = (Array.isArray(landIds) ? landIds : []).map(id => toNum(id)).filter(Boolean);
  if (getPlantOrderRandom(accountId)) shuffleInPlace(ids);
  // Keep the selected order within each tier, including a randomized order.
  if (options.landRanks?.size)
    ids.sort((a, b) => options.landRanks.get(b) - options.landRanks.get(a));
  else if (options.bluePlots?.size)
    ids.sort((a, b) => Number(options.bluePlots.has(b)) - Number(options.bluePlots.has(a)));
  const remainingLandIds = new Set(ids);
  // One PlantItem describes one footprint. Adjacent independent crops
  // must never be encoded as the four cells of a single giant crop.
  const single = getPlantSizeBySeedId(seedId) === 1;
  const expected = options.expectedPlant || Number(getPlantBySeedId(seedId)?.id);
  if (options.batch && single) {
    const selected = [...remainingLandIds].filter(id => Number.isSafeInteger(id) && id > 0).slice(0, maxPlantCount);
    if (!expected || !selected.length || (options.canPlant && !options.canPlant()))
      return { planted, plantedLandIds, occupiedLandIds: [] };
    const items = selected.map(id => ({ seed_id: toLong(seedId), land_ids: [toLong(id)] }));
    try {
      const payload = types.PlantRequest.encode({ items }).finish();
      const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'Plant', payload);
      const reply = types.PlantReply.decode(body);
      plantedLandIds.push(...confirmedSingles(reply.land, selected, expected));
    } catch {
      logWarn('种植', '批量播种未收到完整回执，本轮不再重复播种');
    }
    if (plantedLandIds.length !== selected.length)
      logWarn('种植', '批量播种仅确认 ' + plantedLandIds.length + '/' + selected.length + ' 个地块，下次读取土地后重新判断');
    return { planted: plantedLandIds.length, plantedLandIds, occupiedLandIds: [...plantedLandIds] };
  }

  for (const landId of ids) {
    if (!landId || !remainingLandIds.has(landId)) continue;
    if (planted >= maxPlantCount || (options.canPlant && !options.canPlant())) break;

    try {
      const payload = encodePlantRequest(seedId, [landId]);
      const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'Plant', payload);
      const reply = types.PlantReply.decode(body);
      const replyLands = Array.isArray(reply && reply.land) ? reply.land : [];
      const landMap = buildLandMap(replyLands);
      if (single ? !confirmedSingles(replyLands, [landId], expected).length
        : options.expectedPlant && toNum(landMap.get(landId)?.plant?.id) !== options.expectedPlant)
        throw new Error('播种回执未确认目标作物');
      const tempLand = landMap.get(landId) || { id: landId };
      const displayCtx = getDisplayLandContext(tempLand, landMap);
      const occupiedIds = displayCtx.occupiedLandIds.length > 1
        ? displayCtx.occupiedLandIds
        : [landId];

      planted++;
      plantedLandIds.push(displayCtx.masterLandId || landId);

      for (const occId of occupiedIds) {
        occupiedSet.add(occId);
        remainingLandIds.delete(occId);
      }
    } catch (err) {
      logWarn('种植', `土地#${landId} 失败: ${err.message}`);
      if (options.stopOnError === true) break;
    }
    if (ids.length > 1) await pauseSeconds(getPlantDelaySeconds(accountId));
  }

  return {
    planted,
    plantedLandIds,
    occupiedLandIds: [...occupiedSet]
  };
}

// ─── 背包种子种植 ───

/**
 * 按背包优先级排序背包种子
 * @param {Array} bagSeeds - 背包种子列表
 * @param {Array} priorityList - 优先级种子 ID 列表
 */
function sortBagSeedsForPlanting(bagSeeds, priorityList) {
  const priorityMap = new Map();
  const priorities = Array.isArray(priorityList) ? priorityList : [];
  priorities.forEach((seedId, index) => {
    const num = Number(seedId);
    if (num > 0) priorityMap.set(num, index);
  });

  return [...(Array.isArray(bagSeeds) ? bagSeeds : [])].sort((a, b) => {
    const priorityA = priorityMap.has(a.seedId) ? priorityMap.get(a.seedId) : Number.MAX_SAFE_INTEGER;
    const priorityB = priorityMap.has(b.seedId) ? priorityMap.get(b.seedId) : Number.MAX_SAFE_INTEGER;
    if (priorityA !== priorityB) return priorityA - priorityB;

    const levelA = Number(a.requiredLevel || 0);
    const levelB = Number(b.requiredLevel || 0);
    if (levelA !== levelB) return levelB - levelA;

    return Number(a.seedId || 0) - Number(b.seedId || 0);
  });
}

/**
 * 使用背包种子种植（bag_priority 策略）
 * @param {number[]} emptyLandIds - 空地 ID 列表
 */
async function plantFromBagSeeds(emptyLandIds, accountId = getCurrentAccountId(), lands = [], options = {}) {
  const landIds = (Array.isArray(emptyLandIds) ? emptyLandIds : [])
    .map(id => Number(id))
    .filter(id => id > 0);

  if (landIds.length === 0) {
    return {
      remainingLandIds: [], fallbackAllowed: false,
      plantedLandIds: [], totalPlanted: 0, occupiedCount: 0
    };
  }

  const bagSeeds = options.bagSeeds ?? await getBagSeeds();
  if (!Array.isArray(bagSeeds)) throw new Error('背包种子列表未确认');
  const seedPriority = options.priority ?? getBagSeedPriority(accountId);
  const listed = new Set(seedPriority.map(Number));
  const rule = options.rule ?? getBagSeedLandRule?.(accountId);
  const restricted = rule?.enabled === true;
  const ranks = new Map();
  if (restricted) {
    for (const row of lands) {
      const level = toNum(row?.level);
      if (row?.unlocked && rule.landTypes.includes(getLandTypeByLevel(level))) ranks.set(toNum(row.id), level);
    }
  }
  // The first pass takes only explicitly listed seeds. Once it is complete
  // the ordinary pass cannot use any leftovers, including shop-owned stock.
  const allSeeds = bagSeeds.filter(seed => (!options.foraging || Number(seed?.seedId) !== forage.SEED)
    && (!options.phase || (options.phase === 'listed') === listed.has(Number(seed?.seedId))));

  const skipIds = new Set(getBagSeedSkip(accountId).map(Number));
  const stockedSeeds = allSeeds.filter(seed => Number(seed?.count) > 0);
  const skippedBagSeeds = (options.phase === 'other' ? bagSeeds : stockedSeeds)
    .filter(seed => Number(seed?.count) > 0 && skipIds.has(Number(seed.seedId)));
  const allowedSeeds = stockedSeeds.filter(seed => !skipIds.has(Number(seed.seedId)));
  const plantableBagSeeds = allowedSeeds.filter(seed => Number(seed.plantSize) === 1);

  if (options.phase === 'listed' && listed.has(forage.SEED) && options.foraging?.plots && !skipIds.has(forage.SEED))
    plantableBagSeeds.push({ seedId: forage.SEED, count: options.foraging.plots, name: '牧草', forage: true });

  // 列表内种子按用户顺序排前，列表外种子不丢弃
  const availableSeeds = sortBagSeedsForPlanting(plantableBagSeeds, seedPriority);

  if (skippedBagSeeds.length > 0) {
    log('种植', `已跳过不播种名单中的背包种子: ${skippedBagSeeds.map(s => s.name || s.seedId).join('，')}`, {
      module: 'farm', event: '种植种子', result: 'skip_configured',
      seedIds: skippedBagSeeds.map(s => Number(s.seedId)),
    });
  }

  const bluePlots = new Set(lands.filter(row => row?.unlocked && getLandTypeByLevel(toNum(row.level)) === 'blue')
    .map(row => toNum(row.id)));
  let remainingIds = [...landIds];
  let fallbackAllowed = true;
  let totalPlanted = 0;
  let totalOccupied = 0;
  const allPlantedIds = [];
  const plantedSeedIds = [];
  const batches = [];

  for (const seed of availableSeeds) {
    if (remainingIds.length === 0) break;

    const isListed = listed.has(Number(seed.seedId));
    const eligible = restricted
      ? remainingIds.filter(id => isListed ? ranks.has(id) : rule.fillEmpty || !ranks.has(id))
      : remainingIds;
    const maxCount = Math.min(Number(seed.count || 0), eligible.length);
    if (maxCount <= 0) continue;

    const plantOptions = {
      maxPlantCount: maxCount, stopOnError: true, batch: options.batch === true,
      landRanks: restricted && isListed ? ranks : undefined,
      bluePlots: !restricted && isListed ? bluePlots : undefined,
    };
    const plantResult = seed.forage
      ? await plantForage(options.foraging, eligible, bagSeeds, plantOptions)
      : await plantSeeds(seed.seedId, eligible, plantOptions);
    const occupiedIds = (Array.isArray(plantResult.occupiedLandIds) ? plantResult.occupiedLandIds : [])
      .map(Number).filter(id => id > 0);
    const plantedIds = (Array.isArray(plantResult.plantedLandIds) ? plantResult.plantedLandIds : [])
      .map(Number).filter(id => id > 0);

    if (plantResult.planted > 0) {
      totalPlanted += plantResult.planted;
      totalOccupied += occupiedIds.length > 0 ? occupiedIds.length : plantResult.planted;
      allPlantedIds.push(...plantedIds);
      plantedSeedIds.push(Number(seed.seedId));
      remainingIds = remainingIds.filter(id => !occupiedIds.includes(id));
      batches.push(`${seed.name  }x${  plantResult.planted}`);
    }

    // 如果实际种植数少于请求数，避免误购商店种子
    if (plantResult.planted < (plantResult.requested ?? maxCount) && remainingIds.length > 0) {
      fallbackAllowed = false;
      logWarn('种植', `背包种子 ${seed.name} 实际种植 ${plantResult.planted}/${maxCount}，为避免误购商店种子，本轮不执行第二优先策略`, {
        module: 'farm', event: '种植种子', result: 'partial_bag_failure',
        seedId: seed.seedId, requested: maxCount, planted: plantResult.planted
      });
      break;
    }
  }

  if (batches.length > 0) {
    log('种植', `已按背包优先策略种植: ${batches.join('，')}`, {
      module: 'farm', event: '种植种子', result: 'ok',
      strategy: 'bag_priority', count: totalPlanted,
      plantedSeedIds: [...new Set(plantedSeedIds)],
      outsidePrioritySeedIds: [...new Set(availableSeeds
        .map(seed => Number(seed.seedId))
        .filter(seedId => seedId > 0 && !seedPriority.includes(seedId)))],
    });
  }

  const held = restricted && !rule.fillEmpty ? remainingIds.filter(id => ranks.has(id)) : [];
  if (held.length) remainingIds = remainingIds.filter(id => !ranks.has(id));
  if (options.phase !== 'listed' && fallbackAllowed && remainingIds.length > 0) {
    // Every allowed single-plot stack has now been used. A different footprint
    // or an unmapped seed is still in the bag and is not in the user's skip list.
    const onlySkippedRemain = skippedBagSeeds.length > 0 && allowedSeeds.length === plantableBagSeeds.length;
    if (onlySkippedRemain) {
      fallbackAllowed = getShopWhenBagSeedsSkipped(accountId);
      const decision = fallbackAllowed ? '按第二优先策略补种' : '已关闭「只剩跳过的种子时，到商店补种」，本轮留空';
      log('种植', `背包只剩不播种名单中的种子，${remainingIds.length} 块空地${decision}`, {
        module: 'farm', event: '种植种子', result: 'skip_all', remainingCount: remainingIds.length, fallbackAllowed,
      });
    } else if (availableSeeds.length === 0) {
      log('种植', allowedSeeds.length ? '其余背包种子不适用于单格空地，准备按第二优先策略补种'
        : '背包种子已用完，准备按第二优先策略补种', {
        module: 'farm', event: '种植种子', result: 'fallback_ready', strategy: 'bag_priority',
      });
    }
  }

  return {
    remainingLandIds: remainingIds,
    ...(held.length && { heldLandIds: held }),
    fallbackAllowed,
    plantedLandIds: [...new Set(allPlantedIds)],
    totalPlanted,
    occupiedCount: totalOccupied
  };
}

// ─── 商店购买种植 ───

/**
 * 根据种植策略查找最佳种子
 * @param {string} overrideStrategy - 覆盖策略（可选）
 */
async function findBestSeed(overrideStrategy, accountId = getCurrentAccountId(), excludedSeeds) {
  const seedShopId = await getSeedShopId();
  let shopInfo;
  try {
    shopInfo = await getShopInfo(seedShopId);
  } catch (err) {
    logWarn('商店', `查询种子商店失败: ${err.message}，使用本地备选列表`);
    // 回退到本地种子数据
    return await findBestSeedFromLocal(overrideStrategy, accountId, excludedSeeds);
  }
  if (!shopInfo.goods_list || shopInfo.goods_list.length === 0) {
    logWarn('商店', '种子商店无商品');
    return null;
  }

  const userState = getUserState();
  const candidates = [];

  // 筛选可购买的种子
  for (const goods of shopInfo.goods_list) {
    if (!goods.unlocked) continue;

    let requiredLevel = 0;
    const conds = goods.conds || [];
    for (const cond of conds) {
      if (toNum(cond.type) === 1) {
        requiredLevel = toNum(cond.param);
        if (userState.level < requiredLevel) { requiredLevel = -1; break; }
      }
    }
    if (requiredLevel === -1) continue;

    const seedId = toNum(goods.item_id);
    if (excludedSeeds?.has(seedId) || getPlantSizeBySeedId(seedId) !== 1) continue;
    candidates.push({
      goods, goodsId: toNum(goods.id), seedId,
      price: toNum(goods.price), requiredLevel
    });
  }

  if (candidates.length === 0) {
    logWarn('商店', '没有可购买的种子');
    return null;
  }

  // 商店限购只约束购买。用同一份新鲜库存筛选候选并计算后续补购缺口。
  const bagSeeds = await getBagSeeds();
  if (!Array.isArray(bagSeeds)) {
    logWarn('商店', '背包种子数据异常，本轮跳过补种');
    return null;
  }
  const stock = new Map();
  for (const seed of bagSeeds) {
    const count = seed?.count;
    const quantity = typeof count === 'number' || (typeof count === 'string' && /^\d+$/.test(count))
      ? Number(count) : Number.NaN;
    stock.set(toNum(seed?.seedId), Number.isSafeInteger(quantity) && quantity >= 0 ? quantity : Number.NaN);
  }
  const usableSeeds = candidates.filter(candidate => {
    candidate.ownedStock = stock.get(candidate.seedId) ?? 0;
    const limit = toNum(candidate.goods.limit_count);
    return candidate.ownedStock !== 0 || limit <= 0 || toNum(candidate.goods.bought_num) < limit;
  });
  if (!usableSeeds.length) return null;

  const strategy = overrideStrategy || getPlantingStrategy(accountId);
  const rankingStrategies = {
    max_exp: 'exp',
    max_fert_exp: 'fert',
    max_profit: 'profit',
    max_fert_profit: 'fert_profit'
  };

  const rankingType = rankingStrategies[strategy];

  // 使用排行榜策略
  if (rankingType) {
    try {
      const rankings = getPlantRankings(rankingType);
      const candidateMap = new Map(usableSeeds.map(c => [c.seedId, c]));
      for (const rank of rankings) {
        const seedId = Number(rank && rank.seedId) || 0;
        if (seedId <= 0) continue;

        const level = Number(rank && rank.level);
        if (Number.isFinite(level) && level > userState.level) continue;

        const match = candidateMap.get(seedId);
        if (match) return match;
      }
      logWarn('商店', `策略 ${strategy} 未找到可购买作物，回退最高等级`);
    } catch (err) {
      logWarn('商店', `策略 ${strategy} 计算失败: ${err.message}，回退最高等级`);
    }
    // 回退：按所需等级降序
    return usableSeeds.sort((a, b) => b.requiredLevel - a.requiredLevel)[0];
  }

  if (strategy === 'preferred') {
    const preferredSeed = getPreferredSeed(accountId);
    if (preferredSeed > 0) {
      const match = usableSeeds.find(c => c.seedId === preferredSeed);
      if (match) return match;
      logWarn('商店', `优先种子 ${preferredSeed} 当前不可购买，回退自动选择`);
    }
    usableSeeds.sort((a, b) => b.requiredLevel - a.requiredLevel);
  } else {
    usableSeeds.sort((a, b) => b.requiredLevel - a.requiredLevel);
  }

  return usableSeeds[0];
}

/**
 * 从背包库存中查找最佳种子（商店不可用时的回退）
 */
async function findBestSeedFromLocal(overrideStrategy, accountId = getCurrentAccountId(), excludedSeeds) {
  const userState = getUserState();
  const allSeeds = getAllSeeds();
  if (!allSeeds || allSeeds.length === 0) return null;

  let bagSeeds = [];
  try {
    bagSeeds = await getBagSeeds();
  } catch (err) {
    logWarn('商店', `商店不可用且读取背包种子失败: ${err.message}，已跳过本轮自动种植`);
    return null;
  }

  const ownedSeedMap = new Map(
    (Array.isArray(bagSeeds) ? bagSeeds : [])
      .filter(seed => Number(seed && seed.count) > 0)
      .map(seed => [Number(seed.seedId), seed])
  );

  if (ownedSeedMap.size === 0) {
    logWarn('商店', '商店不可用且背包中没有可种植的种子，已跳过本轮自动种植');
    return null;
  }

  const availableSeeds = allSeeds.reduce((list, seed) => {
    const seedId = Number(seed && seed.seedId) || 0;
    if (seedId <= 0 || excludedSeeds?.has(seedId) || !ownedSeedMap.has(seedId)) return list;
    if (getPlantSizeBySeedId(seedId) !== 1) return list;

    const owned = ownedSeedMap.get(seedId);
    list.push({
      ...seed,
      count: Math.max(0, Number(owned && owned.count) || 0),
    });
    return list;
  }, []);

  if (availableSeeds.length === 0) {
    logWarn('商店', '商店不可用且本地种子库与背包库存未匹配到可种植种子，已跳过本轮自动种植');
    return null;
  }

  const strategy = overrideStrategy || getPlantingStrategy(accountId);

  // 优先种子策略
  if (strategy === 'preferred') {
    const preferredSeed = getPreferredSeed(accountId);
    if (preferredSeed > 0) {
      const match = availableSeeds.find(s => s.seedId === preferredSeed && s.requiredLevel <= userState.level);
      if (match) return match;
    }
  }

  const rankingStrategies = {
    max_exp: 'exp',
    max_fert_exp: 'fert',
    max_profit: 'profit',
    max_fert_profit: 'fert_profit'
  };

  const rankingType = rankingStrategies[strategy];
  if (rankingType) {
    try {
      const rankings = getPlantRankings(rankingType);
      for (const rank of rankings) {
        const seedId = Number(rank && rank.seedId) || 0;
        if (seedId <= 0) continue;
        const level = Number(rank && rank.level);
        if (Number.isFinite(level) && level > userState.level) continue;
        const match = availableSeeds.find(s => s.seedId === seedId);
        if (match && match.requiredLevel <= userState.level) return match;
      }
    } catch { /* fall through */ }
  }

  // 回退策略：按等级降序，选当前等级以下最高等级种子
  const candidates = availableSeeds.filter(s => s.requiredLevel <= userState.level);
  candidates.sort((a, b) => b.requiredLevel - a.requiredLevel);
  return candidates[0] || null;
}

/**
 * 获取所有可用种子列表（供前端展示）
 */
async function getAvailableSeeds() {
  const seedShopId = await getSeedShopId();
  const userState = getUserState();
  let seeds = [];

  try {
    const shopInfo = await getShopInfo(seedShopId);
    if (shopInfo.goods_list) {
      for (const goods of shopInfo.goods_list) {
        let requiredLevel = 0;
        for (const cond of (goods.conds || [])) {
          if (toNum(cond.type) === 1) requiredLevel = toNum(cond.param);
        }
        const limitCount = toNum(goods.limit_count);
        const boughtNum = toNum(goods.bought_num);
        const soldOut = limitCount > 0 && boughtNum >= limitCount;

        seeds.push({
          seedId: toNum(goods.item_id),
          goodsId: toNum(goods.id),
          name: getPlantNameBySeedId(toNum(goods.item_id)),
          price: toNum(goods.price),
          requiredLevel,
          locked: !goods.unlocked || userState.level < requiredLevel,
          soldOut
        });
      }
    }
  } catch (err) {
    const wsError = getWsErrorState();
    if (!wsError || Number(wsError.code) !== 400) {
      logWarn('商店', `获取商店失败: ${err.message}，使用本地备选列表`);
    }
  }

  // 商店不可用时回退到本地种子库
  if (seeds.length === 0) {
    const allSeeds = getAllSeeds();
    seeds = allSeeds.map(s => ({
      ...s, goodsId: 0, price: null,
      unknownMeta: true, locked: false, soldOut: false
    }));
  }

  return seeds.sort((a, b) => {
    const levelA = a.requiredLevel ?? 999;
    const levelB = b.requiredLevel ?? 999;
    return levelA - levelB;
  });
}

/**
 * 自动在空地上种植（主入口）
 * @param {number[]} deadLandIds - 枯死地块（需先铲除）
 * @param {number[]} emptyLandIds - 空地
 */
async function autoPlantEmptyLands(deadLandIds, emptyLandIds, lands = [], options = {}) {
  let allEmptyLands = [...new Set(emptyLandIds)];
  const userState = getUserState();
  const accountId = getCurrentAccountId();
  const result = {
    plantedLands: [],
    plantedCount: 0,
    occupiedCount: 0,
    removedCount: 0,
    reservedLandIds: []
  };

  // 铲除枯死作物
  if (deadLandIds.length > 0) {
    try {
      const reply = await removePlant(deadLandIds);
      const returned = buildLandMap(reply.land);
      const cleared = deadLandIds.filter(id => {
        const land = returned.get(toNum(id));
        return land && !land.plant && !toNum(land.master_land_id);
      });
      // 原批次中没有确认清空的土地在下一次土地快照重新判断。
      allEmptyLands = expandRemoved2x2Lands(allEmptyLands, cleared, lands).filter(id => {
        const land = returned.get(id);
        return !land || (!land.plant && !toNum(land.master_land_id));
      });
      result.removedCount = cleared.length;
      if (cleared.length) {
        log('铲除', `已铲除 ${cleared.length} 块 (${cleared.join(',')})`, {
          module: 'farm', event: '铲除植物', result: 'ok', count: cleared.length
        });
      }
    } catch (err) {
      logWarn('铲除', `批量铲除失败: ${err.message}`, {
        module: 'farm', event: '铲除植物', result: 'error'
      });
      if (options.ownQuietPriority) throw err;
    }
  }

  const strategy = options.bagOnly ? 'bag_priority' : String(getPlantingStrategy(accountId) || '').trim();
  const size2Result = await plantPrioritized2x2Crops(allEmptyLands, lands, accountId);
  const reservedLandSet = new Set(size2Result.reservedLandIds || []);
  let normalEmptyLands = allEmptyLands.filter(id => !reservedLandSet.has(Number(id)));
  result.reservedLandIds = [...reservedLandSet];
  result.plantedLands.push(...(size2Result.plantedMasterIds || []));
  result.plantedCount += Number(size2Result.plantedCount || 0);
  result.occupiedCount += Number(size2Result.occupiedCount || 0);

  if (!options.ownQuietPriority && size2Result.plantedMasterIds.length > 0) {
    await runFertilizerByConfig(size2Result.plantedMasterIds);
  }

  if (allEmptyLands.length === 0) return result;
  if (normalEmptyLands.length === 0) return result;

  // Four-plot reservations always win. A restricted list is applied before
  // every ordinary strategy, including fixed seeds and the local shop fallback.
  const rule = getBagSeedLandRule?.(accountId);
  const restricted = rule?.enabled === true;
  const excludedSeeds = new Set();
  let foraging;
  if (options.automatic || options.ownQuietPriority) {
    try {
      const farmReady = () => {
        const store = require('../models/store');
        return getCurrentAccountId() === accountId && ['farm', 'harvest', 'plant'].every(key => store.isAutomationOn(key, accountId))
          && !getBagSeedSkip(accountId).map(Number).includes(forage.SEED);
      };
      const plan = await require('./ranch-service').getForagePlan?.({ allowRead: !options.ownQuietPriority && !options.bagOnly, farmReady });
      if (plan?.deferToPatrol && options.ownQuietPriority && !options.bagOnly) {
        // 到点保护不能切到牧场读库存。先保住四格作物，再由普通巡田重读空地和草量。
        result.patrolLandIds = normalEmptyLands;
        return result;
      }
      if (plan?.managed) {
        excludedSeeds.add(forage.SEED);
        foraging = { ...plan, plots: forage.plotsNeeded(plan, lands, allEmptyLands, getPlantBySeedId(forage.SEED)) };
      }
    } catch {
      // Keep the normal farm working if the ranch is unavailable. A new
      // scene read may have failed, so leave all grass for a later check.
      excludedSeeds.add(forage.SEED);
      foraging = { plots: 0 };
      logWarn('种植', '牧草储备暂未确认，本轮暂停自种牧草', { module: 'farm', event: '牧草联动', result: 'deferred' });
    }
  }
  let ordinary = { foraging, batch: true };
  if (restricted) {
    const priority = getBagSeedPriority(accountId);
    for (const id of priority) excludedSeeds.add(Number(id));
    for (const id of getBagSeedSkip(accountId)) excludedSeeds.add(Number(id));
    let batch;
    try {
      const bagSeeds = await getBagSeeds();
      if (!Array.isArray(bagSeeds)) throw new Error('背包种子列表未确认');
      ordinary = { rule, priority, bagSeeds, phase: 'other', foraging, batch: true };
      batch = await plantFromBagSeeds(normalEmptyLands, accountId, lands, { ...ordinary, phase: 'listed' });
    } catch (error) {
      logWarn('种植', `限定土地的种子库存未确认，暂停本轮补种: ${error.message}`, {
        module: 'farm', event: '种植种子', result: 'bag_load_error',
      });
      return result;
    }
    result.plantedLands.push(...batch.plantedLandIds);
    result.plantedCount += batch.totalPlanted;
    result.occupiedCount += batch.occupiedCount;
    if (batch.heldLandIds?.length) {
      result.reservedLandIds.push(...batch.heldLandIds);
      if (batch.fallbackAllowed) result.heldLandIds = batch.heldLandIds;
    }
    normalEmptyLands = batch.remainingLandIds;
    if (!options.ownQuietPriority && batch.plantedLandIds.length) await runFertilizerByConfig(batch.plantedLandIds);
    if (!batch.fallbackAllowed || !normalEmptyLands.length) return result;
  }

  if (foraging?.plots && !(restricted && ordinary.priority.map(Number).includes(forage.SEED))) {
    try {
      ordinary.bagSeeds ??= await getBagSeeds();
      const batch = await plantForage(foraging, normalEmptyLands, ordinary.bagSeeds, {});
      result.plantedLands.push(...batch.plantedLandIds);
      result.plantedCount += batch.planted;
      result.occupiedCount += batch.occupiedLandIds.length;
      normalEmptyLands = normalEmptyLands.filter(id => !batch.occupiedLandIds.includes(id));
      if (batch.plantedLandIds.length) await runFertilizerByConfig(batch.plantedLandIds);
      if (batch.planted < batch.requested || !normalEmptyLands.length) return result;
    } catch (error) {
      logWarn('种植', `牧草联动本轮暂停，保留待核对库存。\n${error.message}`, {
        module: 'farm', event: '牧草联动', result: 'unconfirmed',
      });
      return result;
    }
  }

  // Keep giant reservations, restricted tiers and forage ahead of the event.
  // Only the automatic field pass may claim otherwise unused single plots.
  if ((options.automatic || options.ownQuietPriority) && normalEmptyLands.length) {
    try {
      const plum = require('./qingmei-activity').plantingDecision();
      if (plum && !getBagSeedSkip(accountId).map(Number).includes(plum.seed)
        && !(restricted && ordinary.priority.map(Number).includes(plum.seed))) {
        ordinary.bagSeeds ??= await getBagSeeds();
        const findStock = () => ordinary.bagSeeds.find(row => Number(row.seedId) === plum.seed && Number(row.plantSize) === 1);
        let stock = findStock();
        if (!stock && options.allowEventPurchase === true && options.automatic === true
            && !options.bagOnly && !options.ownQuietPriority && plum.replenish) {
          const store = require('../models/store');
          const fieldReady = () => !!accountId && getCurrentAccountId() === accountId
            && !ownQuietPriority.isActive() && store.getPauseRemainMs(accountId) === 0
            && ['farm', 'harvest', 'plant'].every(key => store.isAutomationOn(key, accountId))
            && !getBagSeedSkip(accountId).map(Number).includes(plum.seed)
            && !(getBagSeedLandRule?.(accountId)?.enabled && getBagSeedPriority(accountId).map(Number).includes(plum.seed));
          const emptyField = async () => {
            const fresh = (await require('./farm-api').getAllLands())?.lands;
            if (!Array.isArray(fresh)) return false;
            const map = buildLandMap(fresh);
            if (map.size !== fresh.length) return false;
            return normalEmptyLands.every(id => {
              const land = map.get(Number(id));
              return land?.unlocked === true && !land.plant && !toNum(land.master_land_id)
                && !getDisplayLandContext(land, map).occupiedByMaster;
            });
          };
          if (await plum.replenish(fieldReady, emptyField)) {
            if (!fieldReady() || !plum.ready()) return result;
            ordinary.bagSeeds = await getBagSeeds();
            stock = findStock();
            if (!stock || !Number.isSafeInteger(Number(stock.count)) || Number(stock.count) < 12
                || !fieldReady() || !plum.ready()) return result;
          }
        }
        ordinary.bagSeeds = ordinary.bagSeeds.filter(row => Number(row.seedId) !== plum.seed);
        excludedSeeds.add(plum.seed);
        if (stock && Number.isSafeInteger(Number(stock.count)) && Number(stock.count) > 0 && plum.ready()) {
          const requested = Math.min(normalEmptyLands.length, Number(stock.count));
          const batch = await plantSeeds(plum.seed, normalEmptyLands, { maxPlantCount: requested,
            expectedPlant: plum.expectedPlant, batch: true, canPlant: plum.ready, stopOnError: true });
          result.plantedLands.push(...batch.plantedLandIds);
          result.plantedCount += batch.planted;
          result.occupiedCount += batch.occupiedLandIds.length;
          normalEmptyLands = normalEmptyLands.filter(id => !batch.occupiedLandIds.includes(id));
          if (batch.planted) {
            log('种植', '已播种黑布林 ' + batch.planted + ' 株', { module: 'farm', event: '种植种子', result: 'ok', count: batch.planted });
            if (!options.ownQuietPriority) await runFertilizerByConfig(batch.plantedLandIds);
          }
          if (batch.planted !== requested || !normalEmptyLands.length) return result;
        }
      }
    } catch {
      logWarn('种植', '本次未能核对活动种子，暂停补种以免重复消耗');
      return result;
    }
  }

  // 背包优先策略
  if (strategy === 'bag_priority') {
    let bagResult;
    try {
      bagResult = await plantFromBagSeeds(normalEmptyLands, accountId, lands, ordinary);
    } catch (err) {
      logWarn('种植', `读取背包种子失败，本轮跳过第二优先策略以避免误购: ${err.message}`, {
        module: 'farm', event: '种植种子', result: 'bag_load_error'
      });
      return result;
    }

    const plantedLands = bagResult.plantedLandIds || [];
    result.plantedLands.push(...plantedLands);
    result.plantedCount += Number(bagResult.totalPlanted || 0);
    result.occupiedCount += Number(bagResult.occupiedCount || 0);

    // 背包种完后还有空地 → 使用第二优先策略
    if (!options.bagOnly && bagResult.fallbackAllowed && bagResult.remainingLandIds.length > 0) {
      const fallbackStrategy = getBagSeedFallbackStrategy(accountId) || 'level';
      log('种植', `开始按第二优先策略"${getPlantingStrategyLabel(fallbackStrategy)}"补种剩余空地`, {
        module: 'farm', event: '种植种子', result: 'fallback_start',
        strategy: fallbackStrategy, remainingCount: bagResult.remainingLandIds.length
      });
      for (const id of getBagSeedSkip(accountId)) excludedSeeds.add(Number(id));
      const shopResult = await plantFromShop(bagResult.remainingLandIds, userState, fallbackStrategy, accountId, excludedSeeds);
      const shopPlantedLands = shopResult.plantedLands || [];
      plantedLands.push(...shopPlantedLands);
      result.plantedLands.push(...shopPlantedLands);
      result.plantedCount += Number(shopResult.plantedCount || 0);
      result.occupiedCount += Number(shopResult.occupiedCount || 0);
    }

    // 种植后补肥
    if (!options.ownQuietPriority && plantedLands.length > 0) {
      await runFertilizerByConfig(plantedLands);
    }
    return result;
  }

  // 商店购买种植
  const shopResult = await plantFromShop(normalEmptyLands, userState, undefined, accountId, excludedSeeds);
  result.plantedLands.push(...(shopResult.plantedLands || []));
  result.plantedCount += Number(shopResult.plantedCount || 0);
  result.occupiedCount += Number(shopResult.occupiedCount || 0);
  if (!options.ownQuietPriority && shopResult.plantedLands && shopResult.plantedLands.length > 0) {
    await runFertilizerByConfig(shopResult.plantedLands);
  }
  return result;
}

function applySeedCost(userState, previousGold, amounts) {
  const cost = amounts.reduce((sum, amount) => sum + amount, 0);
  if (amounts.length) {
    if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
      require('../utils/network').correctSessionWallet('seedCost', { amounts, previousGold });
    } else {
      reconcileGold(userState, previousGold, -cost);
    }
  }
  return cost;
}

async function plantForage(plan, landIds, seeds, plantOptions) {
  const goal = Math.min(plan.plots, landIds.length);
  let available = forage.stock(seeds);
  if (!plan.check()) throw new Error('牧草需求已变化');
  if (available < goal && plan.budget > 0) {
    const shop = await getShopInfo(forage.SEED_SHOP);
    const user = getUserState();
    const order = forage.seedOrder(shop.goods_list, user, goal - available, plan.budget);
    if (order) {
      const previousGold = user.gold;
      let result;
      try {
        result = await buyGoods(order.goodsId, order.count, order.price, () => plan.reserve(order.cost));
      } catch (err) {
        if (err.isGovernedRejection || err.isLocalRequestRejection && err.outcome === 'not_sent') plan.settled(false);
        throw err;
      }
      const amounts = seedGoldAmounts(result.cost_items, order.cost);
      const cost = applySeedCost(user, previousGold, amounts);
      if (cost !== order.cost || !forage.seedReceipt(result, order.count))
        throw new Error('牧草种子或金币回执不符，今天不再补购');
      plan.settled(true);
      available += order.count;
      log('购买', `补购牧草种子 ×${order.count}，花费 ${cost} 金币`, {
        module: 'warehouse', event: '购买种子', result: 'ok', seedId: forage.SEED, count: order.count, cost,
      });
    }
  }
  const requested = Math.min(goal, available);
  if (!requested) return { requested, planted: 0, plantedLandIds: [], occupiedLandIds: [] };
  const batch = await plantSeeds(forage.SEED, landIds, { ...plantOptions, maxPlantCount: requested,
    canPlant: plan.check, expectedPlant: forage.PLANT, stopOnError: true });
  if (batch.planted) log('种植', `牧场储备缺 ${plan.missing} 份，已播种 ${batch.planted} 块牧草`, {
    module: 'farm', event: '种植种子', result: 'ok', seedId: forage.SEED, count: batch.planted,
  });
  return { ...batch, requested };
}

function receivedSeed(items, expectedId) {
  const counts = new Map();
  for (const item of items || []) {
    const id = toNum(item.id);
    if (id !== expectedId && !(getPlantBySeedId(id) && getPlantSizeBySeedId(id) === 1)) continue;
    const count = Number(item.count);
    if (!Number.isSafeInteger(count) || count <= 0) continue;
    counts.set(id, (counts.get(id) || 0) + count);
  }
  const id = counts.has(expectedId) || counts.size !== 1 ? expectedId : counts.keys().next().value;
  const count = counts.get(id) || 0;
  return { id, count: Number.isSafeInteger(count) ? count : 0 };
}

/**
 * 从商店购买种子并种植
 * @param {number[]} landIds - 目标地块
 * @param {object} userState - 用户状态
 * @param {string} overrideStrategy - 覆盖策略
 */
async function plantFromShop(landIds, userState, overrideStrategy, accountId = getCurrentAccountId(), excludedSeeds) {
  let bestSeed;
  try {
    bestSeed = await findBestSeed(overrideStrategy, accountId, excludedSeeds);
  } catch (err) {
    logWarn('商店', `查询失败: ${err.message}`);
    return { plantedLands: [], plantedCount: 0, occupiedCount: 0 };
  }

  const result = { plantedLands: [], plantedCount: 0, occupiedCount: 0 };
  if (!bestSeed) return result;

  const plantName = getPlantNameBySeedId(bestSeed.seedId);
  const growTime = getPlantGrowTime(bestSeed.seedId);
  const growTimeStr = growTime > 0 ? ` 生长${formatGrowTime(growTime)}` : '';
  const plantSize = getPlantSizeBySeedId(bestSeed.seedId);
  const footprint = plantSize * plantSize;
  const hasShopData = toNum(bestSeed.goodsId) > 0; // 来自真实商店数据才走购买流程

  log('商店', `最佳种子: ${plantName} (${bestSeed.seedId})${hasShopData ? ` 价格=${bestSeed.price}金币` : ' (本地回退)'}${growTimeStr}`, {
    module: 'warehouse', event: '选择种子', seedId: bestSeed.seedId, price: bestSeed.price, fromShop: hasShopData
  });

  // 合并种植需要占用 footprint 块地
  let plantCount = landIds.length;
  if (footprint > 1) {
    plantCount = Math.floor(landIds.length / footprint);
    if (plantCount <= 0) {
      log('种植', `${plantName} 需要至少 ${footprint} 块空地才能合并种植，当前仅 ${landIds.length} 块可用，已跳过`, {
        module: 'farm', event: '种植种子', result: 'skip',
        seedId: bestSeed.seedId, landFootprint: footprint, emptyCount: landIds.length
      });
      return result;
    }
  }

  const ownedStock = hasShopData ? bestSeed.ownedStock : 0;
  if (!Number.isSafeInteger(ownedStock) || ownedStock < 0) {
    logWarn('商店', '背包种子数量无效，本轮跳过补种', {
      module: 'farm', event: '种植种子', result: 'bag_count_invalid', seedId: bestSeed.seedId
    });
    return result;
  }

  // 缺口购买量：先扣库存，再按金币可负担量与限购余量截断
  let plannedBuy = 0;
  if (hasShopData) {
    const shortfall = Math.max(0, plantCount - ownedStock);
    if (shortfall > 0) {
      const goods = bestSeed.goods || {};
      const price = Number(goods.price);
      const limitCount = Number(goods.limit_count);
      const boughtNum = Number(goods.bought_num);
      // 已解码的普通商店字段缺省为 0；坏值不能被钳成免费或不限购。
      if ([goods.price, goods.limit_count, goods.bought_num].some(value => value == null)
        || ![price, limitCount, boughtNum].every(value => Number.isSafeInteger(value) && value >= 0)) {
        logWarn('商店', '商品价格或限购数据无效，本轮不购买也不种植', {
          module: 'farm', event: '购买种子跳过', result: 'shop_terms_invalid'
        });
        return result;
      }
      const rawGold = Number(userState && userState.gold);
      const gold = Number.isFinite(rawGold) ? Math.max(0, rawGold) : 0;
      let buyCount = shortfall;
      if (price > 0) {
        const affordable = Math.max(0, Math.floor(gold / price));
        if (affordable < buyCount) {
          logWarn('商店', `金币不足! 补购缺口 ${shortfall} 颗需要 ${shortfall * price} 金币, 当前 ${gold} 金币, 本轮仅购买 ${affordable} 颗`, {
            module: 'farm', event: '购买种子跳过', result: 'insufficient_gold',
            need: shortfall * price, current: gold, buyCount: affordable
          });
          buyCount = affordable;
        }
      }
      // 限购余量截断（limit_count=0 为未设限，普通种子商店既有语义保持）
      if (limitCount > 0) {
        buyCount = Math.min(buyCount, Math.max(0, limitCount - boughtNum));
      }
      plannedBuy = buyCount;
    }
    if (ownedStock > 0) {
      log('商店', `背包已有 ${plantName} 种子 x${ownedStock}，先用库存${plannedBuy > 0 ? `，仅补购缺口 ${plannedBuy} 颗` : '，本轮无需购买'}`, {
        module: 'warehouse', event: '库存优先', seedId: bestSeed.seedId,
        stock: ownedStock, buyCount: plannedBuy
      });
    }
  } else {
    // 本地回退：沿用既有库存约束，不新增背包读取与购买
    const availableCount = Math.max(0, Number(bestSeed.count) || 0);
    if (availableCount <= 0) {
      logWarn('种植', `${plantName} 在本地回退候选中无可用库存，已跳过本轮种植`, {
        module: 'farm', event: '种植种子', result: 'skip', seedId: bestSeed.seedId
      });
      return result;
    }
    if (plantCount > availableCount) {
      plantCount = availableCount;
      const stockMsg = plantSize > 1
        ? `背包仅剩 ${availableCount} 颗 ${plantName} 种子，本轮只尝试种植 ${availableCount} 组 ${plantSize}x${plantSize} 作物`
        : `背包仅剩 ${availableCount} 颗 ${plantName} 种子，本轮只尝试种植 ${availableCount} 块地`;
      log('种植', stockMsg, {
        module: 'farm', event: '种植种子', result: 'stock_limit',
        seedId: bestSeed.seedId, count: availableCount
      });
    }
  }

  let finalSeedId = bestSeed.seedId;
  let receivedCount = 0;
  if (hasShopData && plannedBuy > 0) {
    try {
      ownQuietPriority.setPurchase({ ...bestSeed, count: plannedBuy });
      const previousGold = userState.gold;
      const buyResult = await buyGoods(bestSeed.goodsId, plannedBuy, bestSeed.price);
      const received = receivedSeed(buyResult.get_items, bestSeed.seedId);
      finalSeedId = received.id;
      receivedCount = received.count;
      const amounts = seedGoldAmounts(buyResult.cost_items, bestSeed.price * plannedBuy);
      const cost = applySeedCost(userState, previousGold, amounts);
      if (receivedCount > 0) {
        log('购买', `已收到 ${getPlantNameBySeedId(finalSeedId)}种子 x${receivedCount}，花费 ${cost} 金币`, {
          module: 'warehouse', event: '购买种子', result: 'ok',
          seedId: finalSeedId, count: receivedCount, cost
        });
      } else {
        logWarn('购买', '购买回包未确认种子入包，本轮只使用购买前已确认的库存', {
          module: 'warehouse', event: '购买种子', result: 'stock_unconfirmed', seedId: bestSeed.seedId
        });
      }
    } catch (err) {
      // 购买失败不重试，本轮不再继续种植
      logWarn('购买', err.message);
      return { plantedLands: [], plantedCount: 0, occupiedCount: 0 };
    }
  }

  // 最终种植上限 = 所需与（库存 + 实际购买）之最小
  const matchingStock = finalSeedId === bestSeed.seedId ? ownedStock : 0;
  const maxPlantCount = hasShopData ? Math.min(plantCount, matchingStock + receivedCount) : plantCount;
  if (maxPlantCount <= 0 || excludedSeeds?.has(finalSeedId)) return result;

  // 执行种植
  let plantedLands = [];
  try {
    const { planted, plantedLandIds, occupiedLandIds } =
      await plantSeeds(finalSeedId, landIds, { maxPlantCount, batch: true });
    const occupiedCount = occupiedLandIds.length > 0 ? occupiedLandIds.length : planted;
    if (planted > 0) {
      if (plantSize > 1) {
        log('种植', `已种植 ${planted} 组 ${plantSize}x${plantSize} 作物，占用 ${occupiedCount} 块地 (${occupiedLandIds.join(',')})`, {
          module: 'farm', event: '种植种子', result: 'ok',
          seedId: finalSeedId, count: planted, occupiedCount
        });
      } else {
        log('种植', `已在 ${planted} 块地种植 (${plantedLandIds.join(',')})`, {
          module: 'farm', event: '种植种子', result: 'ok',
          seedId: finalSeedId, count: planted
        });
      }
      plantedLands = plantedLandIds;
      result.plantedCount = planted;
      result.occupiedCount = occupiedCount;
    }
  } catch (err) {
    logWarn('种植', err.message);
  }

  result.plantedLands = plantedLands;
  return result;
}

module.exports = {
  encodePlantRequest,
  getPlantSizeBySeedId,
  build2x2LandGroups,
  selectMaximumNonOverlappingGroups,
  select2x2Reservations,
  isReserved2x2Land,
  expandRemoved2x2Lands,
  plant2x2Seed,
  plantPrioritized2x2Crops,
  plantSeeds,
  PLANTING_STRATEGY_LABELS,
  getPlantingStrategyLabel,
  sortBagSeedsForPlanting,
  plantFromBagSeeds,
  findBestSeed,
  getAvailableSeeds,
  autoPlantEmptyLands,
  plantFromShop
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState, restoreContainer } = require('./business-state');
  registerDataState('services/planting-service.js', () => ({ reserved2x2GroupKeys, last2x2WaitingSignature, waiting2x2Deadlines, released2x2Keys, failed2x2Retries }), value => {
      reserved2x2GroupKeys = value.reserved2x2GroupKeys;
      last2x2WaitingSignature = value.last2x2WaitingSignature;
      waiting2x2Deadlines = value.waiting2x2Deadlines;
      released2x2Keys = value.released2x2Keys;
      restoreContainer(failed2x2Retries, value.failed2x2Retries);
  }, { });
}
