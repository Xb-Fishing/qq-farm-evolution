// 离线历史费用与动作回归，设置校验继续使用生产兼容实现。
const settings = require('../../src/services/milk-tea-auto-policy');
const { parseExactCount } = settings;
const CONFIG = require('./MilkTeaActivity.json');
const toNum = value => Number(value) || 0;

// 历史本期推荐项保留给兼容调用者；不再限制用户可保存的完整种子目录。
const ACTIVITY_SEED_ITEM_IDS = Object.freeze((CONFIG.activitySeedItemIds || []).map(toNum).filter(id => id > 0));

// 允许自动支付的活动货币：金币 1001、奶茶券 1041。其余（含钻石 1004）零写。
const ALLOWED_AUTO_COST_ITEM_IDS = Object.freeze([1001, 1041]);

const COIN_ITEM_ID = 1001;
const TICKET_ITEM_ID = 1041;

/** 指定雇佣时长的单人费用（itemId/ count 字符串）；未知时长返回 null。 */
function hireDurationCost(durationId) {
    const row = (CONFIG.hireDurations || []).find(item => toNum(item.durationId) === toNum(durationId));
    if (!row || !row.cost) return null;
    const itemId = toNum(row.cost.itemId);
    const count = parseExactCount(String(row.cost.count));
    if (itemId <= 0 || count === null || BigInt(count) <= 0n) return null;
    return { itemId, count };
}

function anyMilkTeaAutoSwitchOn(automation) {
    return automation
        && (automation.milk_tea_auto_rewards === true
            || automation.milk_tea_auto_seeds === true
            || automation.milk_tea_auto_work === true
            || automation.milk_tea_auto_upgrade === true
            || automation.milk_tea_auto_craft === true
            || automation.milk_tea_auto_hire === true
            || automation.milk_tea_auto_open === true
            || automation.milk_tea_auto_boost === true);
}

/**
 * 合并多条费用为 Map<itemId(string), BigInt>。重复同币种相加。
 * 任一条目金额非正整数即返回 null（未知费用零写）。
 */
function mergeCosts(rows) {
    if (!Array.isArray(rows)) return null;
    const totals = new Map();
    for (const row of rows) {
        if (!row || typeof row !== 'object') return null;
        const itemId = Number(row.itemId);
        const count = parseExactCount(row.count);
        if (!Number.isSafeInteger(itemId) || itemId <= 0 || count === null) return null;
        const amount = BigInt(count);
        if (amount <= 0n) return null;
        totals.set(String(itemId), (totals.get(String(itemId)) || 0n) + amount);
    }
    return totals;
}

function costMapToObject(totals) {
    const out = {};
    if (!totals) return out;
    for (const [id, amount] of totals) out[id] = amount.toString();
    return out;
}

/**
 * 计算本次自动购种份数：库存缺口/每份种子数/剩余限购/可用余额/日剩余额度/单次999 共同取最小。
 * 任一未知维度（null）直接返回 0 —— 不把未知当无限、不当 0 额度放行。
 * - stockGap：目标库存 - 当前库存（可为负，按 0 处理）
 * - seedsPerPortion：fresh 商品每份给出的目标种子颗数（>0 已确认）
 * - remainingLimit：null=限购未知（拒绝）；Infinity=已确认未限购
 * - balances/reserves：Map 或对象，itemId -> 精确整数字符串；读取失败传 null 拒绝
 * - dailyRemaining：Map 或对象，允许币种 -> 精确整数字符串；缺币种按 0
 */
function purchasePortionCount({ stockGap, seedsPerPortion, remainingLimit, unitCosts, balances, reserves, dailyRemaining, requestMax = 999 }) {
    if (!Number.isFinite(stockGap)) return 0;
    if (!Number.isSafeInteger(seedsPerPortion) || seedsPerPortion <= 0) return 0;
    if (remainingLimit !== Infinity && (!Number.isSafeInteger(remainingLimit) || remainingLimit < 0)) return 0;
    if (!Number.isSafeInteger(requestMax) || requestMax <= 0) return 0;
    let max = Math.min(requestMax, Math.floor(Math.max(0, stockGap) / seedsPerPortion));
    if (Number.isFinite(remainingLimit)) max = Math.min(max, remainingLimit);
    if (max <= 0) return 0;
    const totals = mergeCosts(unitCostsToArray(unitCosts));
    if (!totals || totals.size === 0) return 0;
    const readAmount = (source, key) => {
        if (source == null) return null;
        if (typeof source.get === 'function') return source.get(String(key));
        return source[String(key)];
    };
    for (const [id, perPortion] of totals) {
        if (!ALLOWED_AUTO_COST_ITEM_IDS.includes(Number(id))) return 0; // 仅金币/奶茶券
        const rawBalance = readAmount(balances, id);
        const balance = parseExactCount(rawBalance);
        if (balance === null) return 0; // 背包读取失败/未知：零写
        const rawReserve = readAmount(reserves, id);
        const reserve = parseExactCount(rawReserve);
        if (reserve === null) return 0;
        const available = BigInt(balance) - BigInt(reserve);
        const affordable = available <= 0n ? 0n : available / perPortion;
        if (affordable < BigInt(max)) max = Number(affordable);
        const rawDaily = readAmount(dailyRemaining, id);
        const daily = rawDaily == null ? 0n : BigInt(parseExactCount(rawDaily) ?? '0');
        const byDaily = daily <= 0n ? 0n : daily / perPortion;
        if (byDaily < BigInt(max)) max = Number(byDaily);
        if (max <= 0) return 0;
    }
    return Math.max(0, Math.min(max, requestMax));
}

// mergeCosts 接受数组；Map/对象输入先转数组
function unitCostsToArray(unitCosts) {
    if (!unitCosts) return null;
    if (Array.isArray(unitCosts)) return unitCosts;
    if (typeof unitCosts.entries === 'function') {
        return [...unitCosts.entries()].map(([itemId, count]) => ({ itemId: Number(itemId), count: count.toString() }));
    }
    if (typeof unitCosts === 'object') {
        return Object.entries(unitCosts).map(([itemId, count]) => ({ itemId: Number(itemId), count: String(count) }));
    }
    return null;
}

module.exports = {
    ...settings,
    ACTIVITY_SEED_ITEM_IDS,
    ALLOWED_AUTO_COST_ITEM_IDS,
    COIN_ITEM_ID,
    TICKET_ITEM_ID,
    hireDurationCost,
    anyMilkTeaAutoSwitchOn,
    mergeCosts,
    costMapToObject,
    purchasePortionCount,
};
