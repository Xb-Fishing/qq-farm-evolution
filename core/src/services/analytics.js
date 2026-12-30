/**
 * 种植分析服务 - 植物排名计算
 *
 * 功能：
 * - 解析生长时间、化肥减少时间
 * - 按经验/化肥经验/金币/利润/等级对各植物进行排名
 */
const { getAllPlants, getFruitPrice, getSeedPrice, getItemImageById, getSeedLevel } = require('../config/gameConfig');
const { decimalOf } = require('./item-amounts');

const SECONDS_PER_HOUR = 3600;

function safeAmount(value) {
  const decimal = decimalOf(value);
  const amount = Number(decimal);
  return decimal && Number.isSafeInteger(amount) ? amount : undefined;
}

function parseSeedShopOverrides(shopReply) {
  const overrides = new Map();
  const seen = new Set();
  const goodsList = shopReply?.goods_list;
  if (!Array.isArray(goodsList)) return overrides;

  const { shopRequiredLevel } = require('./manual-commerce');
  for (const goods of goodsList) {
    const seedId = safeAmount(goods?.item_id);
    if (!seedId) continue;
    if (seen.has(seedId)) {
      overrides.delete(seedId);
      continue;
    }
    seen.add(seedId);
    // This calculation uses a per-seed cost. A pack quote gives the cost of
    // the whole pack and cannot be used as the price of one seed.
    const price = Object.hasOwn(goods, 'price') && safeAmount(goods.item_count) === 1
      ? safeAmount(goods.price) : undefined;
    let requiredLevel;
    if (Array.isArray(goods.conds) &&
        goods.conds.every(cond => safeAmount(cond?.type) === 1 &&
          Object.hasOwn(cond, 'param') && safeAmount(cond.param) !== undefined)) {
      requiredLevel = shopRequiredLevel(goods);
    }
    if (price !== undefined || requiredLevel !== undefined) overrides.set(seedId, { price, requiredLevel });
  }
  return overrides;
}

/**
 * 解析生长阶段字符串中的总时间（秒）
 * 格式如 "phase1:300;phase2:600;..."
 */
function parseGrowTime(growPhases) {
  if (!growPhases) return -1;
  const phases = growPhases.split(';').filter((p) => p.length > 0);
  let totalSec = 0;
  for (const phase of phases) {
    const match = phase.match(/:(\d+)$/);
    if (match) totalSec += Number.parseInt(match[1], 10);
  }
  return totalSec;
}

/**
 * 解析普通化肥减少时间（第一个阶段的时长即为化肥减少量）
 */
function parseNormalFertilizerReduceSec(growPhases) {
  if (!growPhases) return 0;
  const phases = String(growPhases).split(';').filter((p) => p.length > 0);
  if (!phases.length) return 0;
  const first = phases[0];
  const match = first.match(/:(\d+)$/);
  return match ? Number.parseInt(match[1], 10) || 0 : 0;
}

/**
 * 格式化秒数为人类可读时间
 */
function formatTime(secs) {
  if (secs < 60) return `${secs}秒`;
  if (secs < 3600) return `${Math.floor(secs / 60)}分${secs % 60}秒`;
  const hours = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  return mins > 0 ? `${hours}时${mins}分` : `${hours}时`;
}

/**
 * 获取植物排名列表
 * @param {'exp'|'fert'|'gold'|'profit'|'fert_profit'|'level'} sortBy - 排序方式
 * @param {Map<number, {price?: number, requiredLevel?: number}>|object|null} priceOverrides
 *   种子商店覆盖表（key 为 seedId）。缺失的字段各自回退到本地目录。
 */
function getPlantRankings(sortBy = 'exp', priceOverrides = null) {
  const allPlants = getAllPlants();
  const eligiblePlants = allPlants.filter(
    (p) => p.seed_id > 0 && p.grow_phases
  );

  const rankings = [];

  for (const plant of eligiblePlants) {
    const growTime = parseGrowTime(plant.grow_phases);
    if (growTime <= 0) continue;

    const seasons = Number(plant.seasons) || 1;
    const isMultiSeason = seasons === 2;

    // 有效生长时间（多季作物 ×1.5）
    const effectiveGrowTime = isMultiSeason ? growTime * 1.5 : growTime;

    const expPerHarvest = Number.parseInt(plant.exp, 10) || 0;
    const totalExp = isMultiSeason ? expPerHarvest * 2 : expPerHarvest;

    // 经验/小时
    const expPerHour = totalExp / effectiveGrowTime * SECONDS_PER_HOUR;

    const reduceSec = parseNormalFertilizerReduceSec(plant.grow_phases);
    const reduceSecApplied = isMultiSeason ? reduceSec * 1.5 : reduceSec;
    const fertGrowTime = effectiveGrowTime - reduceSecApplied;
    const fertEffectiveTime = fertGrowTime > 0 ? fertGrowTime : effectiveGrowTime;

    // 化肥后经验/小时
    const normalFertilizerExpPerHour = totalExp / fertEffectiveTime * SECONDS_PER_HOUR;

    // 金币计算
    const fruitId = Number(plant.fruit && plant.fruit.id) || 0;
    const fruitCountPerHarvest = Number(plant.fruit && plant.fruit.count) || 0;
    const fruitPrice = getFruitPrice(fruitId);
    const seedId = Number(plant.seed_id) || 0;
    const override = priceOverrides
      ? (priceOverrides instanceof Map ? priceOverrides.get(seedId) : priceOverrides[seedId])
      : null;
    const overridePrice = safeAmount(override?.price);
    const seedPrice = overridePrice ?? getSeedPrice(seedId);

    // 总收入
    const income = fruitCountPerHarvest * fruitPrice * (isMultiSeason ? 2 : 1);
    const netProfit = income - seedPrice;

    // 金币/小时 和 利润/小时
    const goldPerHour = income / effectiveGrowTime * SECONDS_PER_HOUR;
    const profitPerHour = netProfit / effectiveGrowTime * SECONDS_PER_HOUR;
    const fertProfitPerHour = netProfit / fertEffectiveTime * SECONDS_PER_HOUR;

    const staticLevel = getSeedLevel(seedId);
    const level = safeAmount(override?.requiredLevel) ?? (staticLevel > 0 ? staticLevel : null);

    rankings.push({
      id: plant.id,
      seedId: plant.seed_id,
      name: plant.name,
      seasons,
      level,
      growTime: effectiveGrowTime,
      growTimeStr: formatTime(effectiveGrowTime),
      reduceSec,
      reduceSecApplied,
      expPerHour: Number.parseFloat(expPerHour.toFixed(2)),
      normalFertilizerExpPerHour: Number.parseFloat(normalFertilizerExpPerHour.toFixed(2)),
      goldPerHour: Number.parseFloat(goldPerHour.toFixed(2)),
      profitPerHour: Number.parseFloat(profitPerHour.toFixed(2)),
      normalFertilizerProfitPerHour: Number.parseFloat(fertProfitPerHour.toFixed(2)),
      income,
      netProfit,
      fruitId,
      fruitCount: fruitCountPerHarvest,
      fruitPrice,
      seedPrice,
      priceKnown: overridePrice !== undefined,
      image: getItemImageById(plant.seed_id),
    });
  }

  // 排序；并列时按有效周期升序，保证同收益档位的先后可预期
  const byValue = (key) => (a, b) => (b[key] - a[key]) || (a.growTime - b.growTime) || (a.seedId - b.seedId);
  if (sortBy === 'exp') {
    rankings.sort(byValue('expPerHour'));
  } else if (sortBy === 'fert') {
    rankings.sort(byValue('normalFertilizerExpPerHour'));
  } else if (sortBy === 'gold') {
    rankings.sort(byValue('goldPerHour'));
  } else if (sortBy === 'profit') {
    rankings.sort(byValue('profitPerHour'));
  } else if (sortBy === 'fert_profit') {
    rankings.sort(byValue('normalFertilizerProfitPerHour'));
  } else if (sortBy === 'level') {
    const levelVal = (v) => (v === null || v === undefined ? -Infinity : Number(v));
    rankings.sort((a, b) => (levelVal(b.level) - levelVal(a.level)) || (a.growTime - b.growTime) || (a.seedId - b.seedId));
  }

  return rankings;
}

module.exports = {
  getPlantRankings,
  parseSeedShopOverrides,
};
