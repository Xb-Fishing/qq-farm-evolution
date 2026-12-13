// 仅用于旧设置的读取、校验与往返。活动已结束，不再计算购买或雇佣费用。
const CONFIG = require('../gameConfig/MilkTeaActivity.json');

const DEFAULT_SEED_POLICY = Object.freeze({
    targetSeedIds: Object.freeze([]),
    targetStock: 24,
    coinReserve: '1000000',
    coinDailyLimit: '240000',
    ticketReserve: '8000',
    ticketDailyLimit: '0',
});

const MAX_TARGET_STOCK = 9999;
const MAX_TARGET_SEEDS = 4096;
function registeredSeedIds() {
    return require('../config/gameConfig').getAllSeeds().map(row => Number(row.seedId));
}
function isRegisteredSeedId(id) {
    return Number.isSafeInteger(id) && id > 0 && registeredSeedIds().includes(id);
}
const INTERACTION_TYPES = new Set(CONFIG.interactionTypeIds);

const HIRE_DURATION_IDS = Object.freeze(CONFIG.hireDurationIds);
const DEFAULT_HIRE_POLICY = Object.freeze({
    durationId: 1,
    ticketDailyLimit: '480',
    ticketReserve: '8000',
});

/** 严格解析非负整数字符串；不合规返回 null（不猜、不补零）。 */
function parseExactCount(value) {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 ? value.toString() : null;
    }
    if (typeof value !== 'string' || !/^\d+$/.test(value) || value.length > 20) return null;
    if (String(BigInt(value)) !== value) return null; // 拒绝 '007' 这类非规范形式
    return value;
}

/** 完整目录内的正整数种子 ID 列表（去重，保持输入顺序，有限载荷）。 */
function normalizeTargetSeedIds(raw, allowedIds = registeredSeedIds()) {
    if (!Array.isArray(raw)) return null;
    const allowed = new Set(allowedIds);
    const result = [];
    for (const item of raw) {
        const n = Number(item);
        if (!Number.isSafeInteger(n) || n <= 0) return null;
        if (!allowed.has(n)) return null;
        if (!result.includes(n)) result.push(n);
        if (result.length > MAX_TARGET_SEEDS) return null;
    }
    return result;
}

/**
 * failclosed 规范化：任一字段无效时整体关闭购买目标和额度，
 * 不做部分采纳，不继续使用可能更宽的旧购买授权。
 */
function normalizeSeedPolicy(raw, prev = DEFAULT_SEED_POLICY) {
    const base = prev && typeof prev === 'object' ? prev : DEFAULT_SEED_POLICY;
    if (raw === undefined) return cloneSeedPolicy(base);
    if (raw === null) return disabledSeedPolicy();
    if (typeof raw !== 'object' || Array.isArray(raw)) return disabledSeedPolicy();
    const targetSeedIds = normalizeTargetSeedIds(raw.targetSeedIds);
    const targetStock = Number.isSafeInteger(raw.targetStock) && raw.targetStock >= 0 && raw.targetStock <= MAX_TARGET_STOCK
        ? raw.targetStock : null;
    const coinReserve = parseExactCount(raw.coinReserve);
    const coinDailyLimit = parseExactCount(raw.coinDailyLimit);
    const ticketReserve = parseExactCount(raw.ticketReserve);
    const ticketDailyLimit = parseExactCount(raw.ticketDailyLimit);
    if (targetSeedIds === null || targetStock === null || coinReserve === null
        || coinDailyLimit === null || ticketReserve === null || ticketDailyLimit === null) {
        return disabledSeedPolicy();
    }
    return {
        targetSeedIds: Object.freeze([...targetSeedIds]),
        targetStock,
        coinReserve,
        coinDailyLimit,
        ticketReserve,
        ticketDailyLimit,
    };
}

function disabledSeedPolicy() {
    return { targetSeedIds: [], targetStock: 0, coinReserve: '0', coinDailyLimit: '0', ticketReserve: '0', ticketDailyLimit: '0' };
}

function cloneSeedPolicy(policy) {
    const base = policy && typeof policy === 'object' ? policy : DEFAULT_SEED_POLICY;
    return {
        targetSeedIds: [...(base.targetSeedIds || [])],
        targetStock: Number(base.targetStock) || 0,
        coinReserve: String(base.coinReserve ?? '0'),
        coinDailyLimit: String(base.coinDailyLimit ?? '0'),
        ticketReserve: String(base.ticketReserve ?? '0'),
        ticketDailyLimit: String(base.ticketDailyLimit ?? '0'),
    };
}

/** 仅接受历史上登记过的互动类型。 */
function normalizeWorkInteractionType(raw, prev = 1) {
    if (raw === undefined) return INTERACTION_TYPES.has(prev) ? prev : 0;
    if (raw === null) return 0;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || !INTERACTION_TYPES.has(n)) return 0;
    return n;
}

/** failclosed 雇佣预算：任一字段无效即整体关闭（durationId=0），不部分采纳。 */
function normalizeHirePolicy(raw, prev = DEFAULT_HIRE_POLICY) {
    const base = prev && typeof prev === 'object' ? prev : DEFAULT_HIRE_POLICY;
    if (raw === undefined) return cloneHirePolicy(base);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return disabledHirePolicy();
    const durationId = raw.durationId;
    const ticketDailyLimit = parseExactCount(raw.ticketDailyLimit);
    const ticketReserve = parseExactCount(raw.ticketReserve);
    if (!Number.isSafeInteger(durationId) || !HIRE_DURATION_IDS.includes(durationId)
        || ticketDailyLimit === null || ticketReserve === null) {
        return disabledHirePolicy();
    }
    return { durationId, ticketDailyLimit, ticketReserve };
}

function disabledHirePolicy() {
    return { durationId: 0, ticketDailyLimit: '0', ticketReserve: '8000' };
}

function cloneHirePolicy(policy) {
    const base = policy && typeof policy === 'object' ? policy : DEFAULT_HIRE_POLICY;
    return {
        durationId: Number(base.durationId) || 0,
        ticketDailyLimit: String(base.ticketDailyLimit ?? '0'),
        ticketReserve: String(base.ticketReserve ?? '8000'),
    };
}

function defaultMilkTeaAutomation() {
    return {
        milk_tea_auto_seeds: false,
        milk_tea_auto_work: false,
        milk_tea_auto_upgrade: false,
        milk_tea_auto_craft: false,
        milk_tea_auto_hire: false,
        milk_tea_auto_open: false,
        milk_tea_auto_boost: false,
        milk_tea_seed_policy: cloneSeedPolicy(DEFAULT_SEED_POLICY),
        milk_tea_hire_policy: cloneHirePolicy(DEFAULT_HIRE_POLICY),
        milk_tea_work_interaction_type: 1,
    };
}

module.exports = {
    DEFAULT_SEED_POLICY,
    DEFAULT_HIRE_POLICY,
    registeredSeedIds,
    isRegisteredSeedId,
    parseExactCount,
    normalizeTargetSeedIds,
    normalizeSeedPolicy,
    cloneSeedPolicy,
    normalizeHirePolicy,
    cloneHirePolicy,
    normalizeWorkInteractionType,
    defaultMilkTeaAutomation,
};
