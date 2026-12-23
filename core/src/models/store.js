const { DEFAULT_REQUEST_POLICY, normalizeRequestPolicy, validateRequestPolicy } = require('../services/request-policy');
const process = require('node:process');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { configuredClientVersion } = require('../runtime/client-runtime-version');
const { getDataFile, ensureDataDir } = require('../config/runtime-paths');
const { readTextFile, readJsonFile, writeJsonFileAtomic } = require('../services/json-db');
const { normalizeFriendBadTarget, validFriendBadControl } = require('./friend-bad-target');
const { DEFAULT_NAPCAT_LOGIN_CONFIG } = require('../services/napcat-qq-login');
const milkTeaPolicy = require('../services/milk-tea-auto-policy');
const { parsePauseUntilMs, normalizePauseUntil, getDailyQuietRemainMs } = require('../utils/pause-until');
const {
    canLinkHarvestAccounts,
    createHarvestLink,
    getHarvestLinkSnapshot,
    harvestIdentityChanged,
    normalizeHarvestLinks,
    stripHarvestLinkFields,
} = require('./harvest-links');

// ==================== 文件路径 ====================

const STORE_FILE = getDataFile('store.json');
const ACCOUNTS_FILE = getDataFile('accounts.json');
const KNOWN_FRIEND_GIDS_DIR = getDataFile('known_friend_gids');
const FRIEND_DOG_INFO_DIR = getDataFile('friend_dog_info');
const FRIEND_LIST_CACHE_DIR = getDataFile('friend_list_cache');
const FRIEND_BAD_RETRY_DIR = getDataFile('friend_bad_retry');
const WATCHLIST_STATE_MIRROR_DIR = getDataFile('watchlist_state_mirror');
const unsavedFriendBadRetries = new Map();

// ==================== 缓存目录辅助 ====================

function ensureKnownFriendGidsDir() {
    if (!fs.existsSync(KNOWN_FRIEND_GIDS_DIR)) {
        fs.mkdirSync(KNOWN_FRIEND_GIDS_DIR, { recursive: true });
    }
    return KNOWN_FRIEND_GIDS_DIR;
}

function ensureFriendDogInfoDir() {
    if (!fs.existsSync(FRIEND_DOG_INFO_DIR)) {
        fs.mkdirSync(FRIEND_DOG_INFO_DIR, { recursive: true });
    }
    return FRIEND_DOG_INFO_DIR;
}

function ensureFriendListCacheDir() {
    if (!fs.existsSync(FRIEND_LIST_CACHE_DIR)) {
        fs.mkdirSync(FRIEND_LIST_CACHE_DIR, { recursive: true });
    }
    return FRIEND_LIST_CACHE_DIR;
}

// ==================== 已知好友 GID 缓存 ====================

function getKnownFriendGidsCacheFile(accountId) {
    const safeName = String(accountId || '').replace(/[^\w-]/g, '_');
    return path.join(ensureKnownFriendGidsDir(), `${safeName  }.json`);
}

function readKnownFriendGidsCache(accountId) {
    try {
        const filePath = getKnownFriendGidsCacheFile(accountId);
        if (fs.existsSync(filePath)) {
            const data = readJsonFile(filePath);
            if (data && Array.isArray(data.gids)) return data.gids;
        }
    } catch { }
    return null;
}

function writeKnownFriendGidsCache(accountId, gids) {
    try {
        const filePath = getKnownFriendGidsCacheFile(accountId);
        writeJsonFileAtomic(filePath, { gids: gids || [], updatedAt: Date.now() });
    } catch { }
}

// ==================== 好友狗狗信息缓存 ====================

function getFriendDogInfoCacheFile(accountId) {
    const safeName = String(accountId || '').replace(/[^\w-]/g, '_');
    return path.join(ensureFriendDogInfoDir(), `${safeName  }.json`);
}

function readFriendDogInfoCache(accountId) {
    try {
        const filePath = getFriendDogInfoCacheFile(accountId);
        if (fs.existsSync(filePath)) {
            const data = readJsonFile(filePath);
            if (data && typeof data.dogInfo === 'object') return data.dogInfo;
        }
    } catch { }
    return null;
}

function writeFriendDogInfoCache(accountId, dogInfo) {
    try {
        const filePath = getFriendDogInfoCacheFile(accountId);
        writeJsonFileAtomic(filePath, { dogInfo: dogInfo || {}, updatedAt: Date.now() });
    } catch { }
}

// ==================== 好友列表缓存 ====================

function getFriendListCacheFile(accountId) {
    const safeName = String(accountId || '').replace(/[^\w-]/g, '_');
    return path.join(ensureFriendListCacheDir(), `${safeName  }.json`);
}

function readFriendListCache(accountId) {
    try {
        const filePath = getFriendListCacheFile(accountId);
        if (fs.existsSync(filePath)) {
            const data = readJsonFile(filePath);
            if (data && Array.isArray(data.friends)) return data.friends;
        }
    } catch { }
    return null;
}

function writeFriendListCache(accountId, friends) {
    try {
        const filePath = getFriendListCacheFile(accountId);
        writeJsonFileAtomic(filePath, { friends: friends || [], updatedAt: Date.now() });
    } catch { }
}

// ==================== 重点名单暂停状态镜像（2026-10-07 陈旧名单治理）====================
// Worker 推送的重点名单暂停状态落盘镜像（重启后恢复暂停语义）。
// 读路径绝不创建目录/文件——Worker 停止、冷缓存、镜像缺失或损坏时管理路由
// 也要能安全读取（返回 null 按空状态处理）；写路径仅主进程同步分支调用。

function getWatchlistStateMirrorFile(accountId) {
    const safeName = String(accountId || '').replace(/[^\w-]/g, '_');
    return path.join(WATCHLIST_STATE_MIRROR_DIR, `${safeName}.json`);
}

function readWatchlistStateMirror(accountId) {
    try {
        const filePath = getWatchlistStateMirrorFile(accountId);
        if (fs.existsSync(filePath)) {
            const data = readJsonFile(filePath);
            if (data && typeof data === 'object'
                && data.state && typeof data.state === 'object') {
                return data.state;
            }
        }
    } catch { }
    return null;
}

function writeWatchlistStateMirror(accountId, state) {
    try {
        if (!fs.existsSync(WATCHLIST_STATE_MIRROR_DIR)) {
            fs.mkdirSync(WATCHLIST_STATE_MIRROR_DIR, { recursive: true });
        }
        writeJsonFileAtomic(getWatchlistStateMirrorFile(accountId), {
            version: 1,
            state: state && typeof state === 'object' ? state : null,
            updatedAt: Date.now(),
        });
        return true;
    } catch {
        return false;
    }
}

function removeFriendFromCache(accountId, gid) {
    const targetGid = Number(gid);
    if (!targetGid) return;

    // 从好友列表缓存中移除
    try {
        const friends = readFriendListCache(accountId);
        if (Array.isArray(friends) && friends.length > 0) {
            const filtered = friends.filter(f => Number(f.gid) !== targetGid);
            if (filtered.length !== friends.length) {
                writeFriendListCache(accountId, filtered);
            }
        }
    } catch { }

    // 从狗狗信息缓存中移除
    try {
        const dogInfo = readFriendDogInfoCache(accountId);
        if (dogInfo && typeof dogInfo === 'object' && dogInfo[targetGid]) {
            delete dogInfo[targetGid];
            writeFriendDogInfoCache(accountId, dogInfo);
        }
    } catch { }
}

function deleteFriendListCache(accountId) {
    try {
        const filePath = getFriendListCacheFile(accountId);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch { }
}

function deleteFriendDogInfoCache(accountId) {
    try {
        const filePath = getFriendDogInfoCacheFile(accountId);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch { }
}

function deleteKnownFriendGidsCache(accountId) {
    try {
        const filePath = getKnownFriendGidsCacheFile(accountId);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch { }
}

function deleteAccountCaches(accountId) {
    deleteFriendListCache(accountId);
    deleteFriendDogInfoCache(accountId);
    deleteKnownFriendGidsCache(accountId);
    const file = friendBadRetryFile(accountId);
    if (file) {
        unsavedFriendBadRetries.delete(file);
        try { fs.unlinkSync(file); } catch { }
    }
}

// ==================== 允许的策略 ====================

const ALLOWED_PLANTING_STRATEGIES = [
    'preferred', 'level', 'max_exp', 'max_fert_exp',
    'max_profit', 'max_fert_profit', 'bag_priority'
];
const ALLOWED_BAG_SEED_FALLBACK_STRATEGIES = ALLOWED_PLANTING_STRATEGIES.filter(s => s !== 'bag_priority');
const PUSHOO_CHANNELS = new Set([
    'webhook', 'qmsg', 'serverchan', 'pushplus', 'pushplushxtrip',
    'dingtalk', 'wecom', 'bark', 'gocqhttp', 'onebot', 'atri',
    'pushdeer', 'igot', 'telegram', 'feishu', 'ifttt', 'wecombot',
    'discord', 'wxpusher',
]);

// ==================== 默认配置 ====================

const DEFAULT_OFFLINE_REMINDER = {
    channel: 'smtp',
    reloginUrlMode: 'none',
    endpoint: '',
    token: '',
    title: '账号下线提醒',
    msg: '账号下线',
    offlineDeleteSec: 0,
    smtpHost: '',
    smtpPort: 465,
    smtpUser: '',
    smtpPass: '',
    senderName: '',
    recipientEmail: '',
    emailContent: ''
};

const { DEFAULT_FERTILIZER_LAND_TYPES, SUPPORTED_FERTILIZER_LAND_TYPES } = require('../config/land-types');
const FERTILIZER_LAND_TYPE_SET = new Set(SUPPORTED_FERTILIZER_LAND_TYPES);

/** 默认自动化配置 */
const DEFAULT_AUTOMATION = {
    farm: true,
    harvest: true,
    plant: true,
    farm_push: true,
    land_upgrade: false,
    friend: true,
    friend_help_exp_limit: true,
    friend_steal: true,
    friend_help: true,
    friend_bad: false,
    friend_golden_bug: false,
    task: true,
    dog_auto_feed: false,
    dog_auto_supply: false,
    milk_tea_auto_rewards: false,
    // 奶茶自主动作（购种/班次工作/升级/制作/雇佣/开店/喇叭）独立开关，默认全关；
    // 策略见 milk_tea_seed_policy / milk_tea_hire_policy
    milk_tea_auto_seeds: false,
    milk_tea_auto_work: false,
    milk_tea_auto_upgrade: false,
    milk_tea_auto_craft: false,
    milk_tea_auto_hire: false,
    milk_tea_auto_open: false,
    milk_tea_auto_boost: false,
    milk_tea_seed_policy: milkTeaPolicy.cloneSeedPolicy(milkTeaPolicy.DEFAULT_SEED_POLICY),
    milk_tea_hire_policy: milkTeaPolicy.cloneHirePolicy(milkTeaPolicy.DEFAULT_HIRE_POLICY),
    milk_tea_work_interaction_type: 1,
    fertilizer_gift: false,
    gold_bean_gift: false,
    fertilizer_buy_organic: false,
    fertilizer_buy_normal: false,
    mystery_shop_auto_buy: false,
    mystery_shop_allow_gold: true,
    mystery_shop_allow_coupon: false,
    mystery_shop_allow_gold_bean: false,
    sell: false,
    sell_fruit_scope: 'normal',
    fertilizer: 'smart_normal',
    fertilizer_multi_season: true,
    fertilizer_land_types: [...DEFAULT_FERTILIZER_LAND_TYPES],
    fertilizer_smart_seconds: 300,
    skip_own_weed_bug: true,
    golden_bug_clear: true,
    farm_clear_props: false,
    farm_light_fireworks: false
};

/** 默认间隔配置（秒） */
const DEFAULT_INTERVALS = {
    farm: 8,
    farmMin: 8,
    farmMax: 12,
    helpMin: 30,
    helpMax: 35,
    stealMin: 25,
    stealMax: 30,
    stealRediscoveryMinutes: null
};

/** 默认静默时段 */
const DEFAULT_QUIET_HOURS = {
    enabled: false,
    start: '01:00',
    end: '07:30',
    maxSleepMinutes: 120,
    minSleepMinutes: 1,
    wakeBeforeMinutes: 66,
    // 重点监控好友的盯梢窗口（分钟）。化肥一次最多催熟约 2 小时，默认 122；
    // 普通好友用 wakeBeforeMinutes。可独立调大调小
    watchlistWakeBeforeMinutes: 122,
    // 自定义免打扰：到这个时间点之前完全不做任何检测（偷菜/农场/帮助/巡田）
    pauseUntil: '',
    // 空闲歇息期间的重点防护：暂停动作、保留心跳；默认关闭
    idleProtectionEnabled: false
};

/** 解析 pauseUntil 为 Date；无效/已过期返回 null */
function parsePauseUntil(raw) {
    const ts = parsePauseUntilMs(raw);
    if (!Number.isFinite(ts)) return null;
    const d = new Date(ts);
    return d.getTime() > Date.now() ? d : null;
}

/** 被顶号后自定义重登延迟；delayMinutes=0 表示按默认递增退避；maxAttempts=0 表示用默认每日上限 */
const DEFAULT_KICKOUT_RELOGIN = {
    delayMinutes: 0,
    validUntil: '',
    maxAttempts: 0
};

function normalizeMaxSleepMinutes(raw, fallback = 120) {
    const n = Number.parseInt(String(raw), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(1, Math.min(12 * 60, n));
}

function normalizeWakeBeforeMinutes(raw, fallback = 66) {
    const n = Number.parseInt(String(raw), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(5, Math.min(180, n));
}

function normalizeWatchlistWakeBeforeMinutes(raw, fallback = 122) {
    const n = Number.parseInt(String(raw), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(5, Math.min(360, n));
}

function normalizeFriendQuietHours(input, prev = DEFAULT_QUIET_HOURS) {
    const src = input && typeof input === 'object' ? input : {};
    const base = prev && typeof prev === 'object' ? prev : DEFAULT_QUIET_HOURS;
    const maxSleepMinutes = normalizeMaxSleepMinutes(src.maxSleepMinutes !== undefined
        ? src.maxSleepMinutes : base.maxSleepMinutes, DEFAULT_QUIET_HOURS.maxSleepMinutes);
    return {
        enabled: src.enabled !== undefined ? !!src.enabled : !!base.enabled,
        start: normalizeTimeString(src.start, base.start || DEFAULT_QUIET_HOURS.start),
        end: normalizeTimeString(src.end, base.end || DEFAULT_QUIET_HOURS.end),
        maxSleepMinutes,
        minSleepMinutes: Math.min(maxSleepMinutes, normalizeMaxSleepMinutes(src.minSleepMinutes !== undefined
            ? src.minSleepMinutes : base.minSleepMinutes, DEFAULT_QUIET_HOURS.minSleepMinutes)),
        wakeBeforeMinutes: normalizeWakeBeforeMinutes(
            src.wakeBeforeMinutes !== undefined ? src.wakeBeforeMinutes : base.wakeBeforeMinutes,
            DEFAULT_QUIET_HOURS.wakeBeforeMinutes
        ),
        watchlistWakeBeforeMinutes: normalizeWatchlistWakeBeforeMinutes(
            src.watchlistWakeBeforeMinutes !== undefined ? src.watchlistWakeBeforeMinutes : base.watchlistWakeBeforeMinutes,
            DEFAULT_QUIET_HOURS.watchlistWakeBeforeMinutes
        ),
        pauseUntil: normalizePauseUntil(src.pauseUntil !== undefined ? src.pauseUntil : (base.pauseUntil || '')),
        idleProtectionEnabled: src.idleProtectionEnabled !== undefined
            ? src.idleProtectionEnabled === true
            : base.idleProtectionEnabled === true
    };
}

function normalizeKickoutRelogin(input, prev = DEFAULT_KICKOUT_RELOGIN) {
    const src = input && typeof input === 'object' ? input : {};
    const base = prev && typeof prev === 'object' ? prev : DEFAULT_KICKOUT_RELOGIN;
    const delay = Number.parseInt(String(src.delayMinutes !== undefined ? src.delayMinutes : base.delayMinutes), 10);
    const attempts = Number.parseInt(String(src.maxAttempts !== undefined ? src.maxAttempts : base.maxAttempts), 10);
    return {
        delayMinutes: Number.isFinite(delay) ? Math.max(0, Math.min(4320, delay)) : 0,
        validUntil: String(src.validUntil !== undefined ? src.validUntil : (base.validUntil || '')).trim(),
        maxAttempts: Number.isFinite(attempts) ? Math.max(0, Math.min(50, attempts)) : 0
    };
}

/** 默认植物黑名单（一些特殊/活动作物ID） */
const DEFAULT_PLANT_BLACKLIST = [20002, 26739, 20059, 20065, 20064, 20060, 20061];

/** 默认账号配置 */
const DEFAULT_ACCOUNT_CONFIG = {
    requestPolicy: DEFAULT_REQUEST_POLICY,
    automation: DEFAULT_AUTOMATION,
    autoCodeRefresh: {
        enabled: false,
        intervalMinutes: 60
    },
    plantingStrategy: 'max_exp',
    preferredSeedId: 0,
    prioritize2x2Crops: false,
    friendBadTarget: '',
    friendBadRetryDate: '',
    intervals: DEFAULT_INTERVALS,
    friendQuietHours: DEFAULT_QUIET_HOURS,
    kickoutRelogin: DEFAULT_KICKOUT_RELOGIN,
    knownFriendGids: [],
    friendBlacklist: [],
    watchlistFriendGids: [],
    watchlistResetMeta: null,
    autoBadFriendGids: [],
    plantBlacklist: DEFAULT_PLANT_BLACKLIST,
    stealDelaySeconds: 1,
    plantOrderRandom: true,
    plantDelaySeconds: 2,
    fertilizerBuyOrganicCount: 1,
    fertilizerBuyOrganicThresholdHours: 10,
    fertilizerBuyNormalCount: 1,
    fertilizerBuyNormalThresholdHours: 10,
    fertilizerBuyCheckIntervalMinutes: 60,
    bagSeedLandRule: { enabled: false, landTypes: ['blue'], fillEmpty: false },
    bagSeedPriority: [],
    bagSeedKnownIds: [],
    bagSeedSkip: [],
    shopWhenBagSeedsSkipped: true,
    bagSeedFallbackStrategy: 'level',
    autoAcceptFriendMinLevel: 0,
    goldenBugKeepCount: 0,
    goldenBugRoundLimit: 24
};

// Stored values and incoming patches must agree. A string such as "false"
// cannot grant permission for an automatic action.
const STRICT_AUTOMATION_SWITCHES = new Set([
    'dog_auto_feed', 'dog_auto_supply', 'gold_bean_gift', 'farm_clear_props',
    'farm_light_fireworks', 'milk_tea_auto_seeds', 'milk_tea_auto_work', 'milk_tea_auto_upgrade',
    'milk_tea_auto_craft', 'milk_tea_auto_hire', 'milk_tea_auto_open', 'milk_tea_auto_boost',
]);
const ALLOWED_AUTOMATION_KEYS = new Set(Object.keys(DEFAULT_ACCOUNT_CONFIG.automation));

// ==================== 标准化函数 ====================

function normalizeKnownFriendGids(rawGids, fallback = []) {
    const input = Array.isArray(rawGids) ? rawGids : fallback;
    const result = [];
    for (const item of input) {
        const gid = Number.parseInt(item, 10);
        if (!Number.isFinite(gid) || gid <= 0) continue;
        if (result.includes(gid)) continue;
        result.push(gid);
    }
    return result;
}

function normalizeBagSeedPriority(rawList) {
    if (!Array.isArray(rawList)) return [];
    const result = [];
    for (const item of rawList) {
        const seedId = Number.parseInt(item, 10);
        if (!Number.isFinite(seedId) || seedId <= 0) continue;
        if (result.includes(seedId)) continue;
        result.push(seedId);
    }
    return result;
}

function normalizeBagSeedFallbackStrategy(rawStrategy, fallback = 'level') {
    const strategy = String(rawStrategy || '').trim();
    if (ALLOWED_BAG_SEED_FALLBACK_STRATEGIES.includes(strategy)) return strategy;
    return fallback;
}

function normalizeFertilizerLandTypes(rawTypes, fallback = DEFAULT_FERTILIZER_LAND_TYPES) {
    const input = Array.isArray(rawTypes) ? rawTypes : fallback;
    const result = [];
    for (const item of input) {
        const key = String(item || '').trim().toLowerCase();
        if (!FERTILIZER_LAND_TYPE_SET.has(key)) continue;
        if (result.includes(key)) continue;
        result.push(key);
    }
    return result;
}

function normalizeBagSeedLandRule(input, fallback = DEFAULT_ACCOUNT_CONFIG.bagSeedLandRule) {
    const value = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    return {
        enabled: typeof value.enabled === 'boolean' ? value.enabled : fallback.enabled,
        landTypes: normalizeFertilizerLandTypes(value.landTypes, fallback.landTypes),
        fillEmpty: typeof value.fillEmpty === 'boolean' ? value.fillEmpty : fallback.fillEmpty,
    };
}

function normalizeOfflineReminder(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const def = DEFAULT_OFFLINE_REMINDER;

    const endpoint = input.endpoint !== undefined && input.endpoint !== null
        ? String(input.endpoint).trim() : def.endpoint;

    const rawChannel = input.channel !== undefined && input.channel !== null
        ? String(input.channel).trim().toLowerCase() : '';
    const legacyEndpointChannel = PUSHOO_CHANNELS.has(endpoint.toLowerCase())
        ? endpoint.toLowerCase() : '';
    let channel = rawChannel || legacyEndpointChannel || def.channel;
    if (channel !== 'smtp' && !PUSHOO_CHANNELS.has(channel)) channel = def.channel;

    const rawReloginUrlMode = input.reloginUrlMode !== undefined && input.reloginUrlMode !== null
        ? String(input.reloginUrlMode).trim().toLowerCase() : def.reloginUrlMode;
    const reloginUrlMode = ['none', 'qq_link', 'qr_link'].includes(rawReloginUrlMode)
        ? rawReloginUrlMode : def.reloginUrlMode;

    let offlineDeleteSec = Number.parseInt(input.offlineDeleteSec, 10);
    if (!Number.isFinite(offlineDeleteSec) || offlineDeleteSec < 0) offlineDeleteSec = def.offlineDeleteSec;

    const token = input.token !== undefined && input.token !== null
        ? String(input.token).trim() : def.token;

    const title = input.title !== undefined && input.title !== null
        ? String(input.title).trim() : def.title;

    const msg = input.msg !== undefined && input.msg !== null
        ? String(input.msg).trim() : def.msg;

    const smtpHost = input.smtpHost !== undefined && input.smtpHost !== null
        ? String(input.smtpHost).trim() : def.smtpHost;

    const smtpPortRaw = Number.parseInt(input.smtpPort, 10);
    const smtpPort = (!Number.isFinite(smtpPortRaw) || smtpPortRaw <= 0 || smtpPortRaw > 65535)
        ? def.smtpPort : smtpPortRaw;

    const smtpUser = input.smtpUser !== undefined && input.smtpUser !== null
        ? String(input.smtpUser).trim() : def.smtpUser;

    const smtpPass = input.smtpPass !== undefined && input.smtpPass !== null
        ? String(input.smtpPass).trim() : def.smtpPass;

    const senderName = input.senderName !== undefined && input.senderName !== null
        ? String(input.senderName).trim() : def.senderName;

    const recipientEmail = input.recipientEmail !== undefined && input.recipientEmail !== null
        ? String(input.recipientEmail).trim() : def.recipientEmail;

    const emailContent = input.emailContent !== undefined && input.emailContent !== null
        ? String(input.emailContent).trim() : def.emailContent;

    return {
        channel,
        goCqHttpBotQq: String(input.goCqHttpBotQq ?? '').trim(),
        goCqHttpTarget: String(input.goCqHttpTarget || '').trim(),
        webhookTokenMode: input.webhookTokenMode === 'bearer' ? 'bearer' : 'body',
        reloginUrlMode,
        endpoint,
        token,
        title,
        msg,
        offlineDeleteSec,
        smtpHost,
        smtpPort,
        smtpUser,
        smtpPass,
        senderName,
        recipientEmail,
        emailContent
    };
}

function normalizeTimeString(raw, fallback) {
    const str = String(raw || '').trim();
    const match = str.match(/^(\d{1,2}):(\d{1,2})$/);
    if (!match) return fallback;

    const hour = Math.max(0, Math.min(23, Number.parseInt(match[1], 10)));
    const minute = Math.max(0, Math.min(59, Number.parseInt(match[2], 10)));
    return `${String(hour).padStart(2, '0')  }:${  String(minute).padStart(2, '0')}`;
}

function mergeIntervals(current, patch = {}) {
    const values = { ...current };
    for (const [key, val] of Object.entries(patch)) {
        if (!Object.hasOwn(DEFAULT_INTERVALS, key)) continue;
        if (key === 'stealRediscoveryMinutes') {
            values[key] = require('../utils/behavior').normalizeRediscoveryMinutes(val);
        } else {
            values[key] = Math.max(1, Number.parseInt(val, 10) || values[key] || 1);
        }
    }
    return normalizeIntervals(values);
}

function normalizeIntervals(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const toInt = (val, def) => Math.max(1, Number.parseInt(val, 10) || def);

    const farm = toInt(input.farm, 8);
    let farmMin = toInt(input.farmMin, farm);
    let farmMax = toInt(input.farmMax, farm);
    if (farmMin > farmMax) [farmMin, farmMax] = [farmMax, farmMin];

    let helpMin = toInt(input.helpMin, 30);
    let helpMax = toInt(input.helpMax, 35);
    if (helpMin > helpMax) [helpMin, helpMax] = [helpMax, helpMin];

    let stealMin = toInt(input.stealMin, 25);
    let stealMax = toInt(input.stealMax, 30);
    if (stealMin > stealMax) [stealMin, stealMax] = [stealMax, stealMin];

    return { ...input, farm, farmMin, farmMax, helpMin, helpMax, stealMin, stealMax };
}

/**
 * 重点名单用户意图元数据（2026-10-07 陈旧名单治理）：
 * { opSeq: 单调整体版本, intents: { gid: opSeq } }。opSeq 只增不减，
 * Worker 端按"更新的 opSeq 才生效"消费（恢复/移除意图），旧意图不可回退。
 * 空意图且无历史时返回 null，不占配置体积。
 */
function normalizeWatchlistResetMeta(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const src = raw.intents && typeof raw.intents === 'object' ? raw.intents : {};
    const intents = {};
    for (const [rawGid, rawSeq] of Object.entries(src)) {
        const gid = Number.parseInt(rawGid, 10);
        const seq = Number(rawSeq);
        if (!Number.isFinite(gid) || gid <= 0) continue;
        if (!Number.isFinite(seq) || seq <= 0) continue;
        intents[gid] = Math.floor(seq);
    }
    const opSeq = Number(raw.opSeq);
    const normalized = {
        opSeq: Number.isFinite(opSeq) && opSeq > 0 ? Math.floor(opSeq) : 0,
        intents
    };
    return normalized.opSeq > 0 || Object.keys(intents).length > 0 ? normalized : null;
}

function cloneWatchlistResetMeta(meta) {
    const normalized = normalizeWatchlistResetMeta(meta);
    return normalized ? { opSeq: normalized.opSeq, intents: { ...normalized.intents } } : null;
}

// ==================== 配置克隆/合并 ====================

function normalizeSellFruitScope(value) {
    return value === 'golden' || value === 'both' ? value : 'normal';
}

function cloneAccountConfig(config = DEFAULT_ACCOUNT_CONFIG) {
    const srcAuto = config && config.automation && typeof config.automation === 'object'
        ? config.automation : {};
    const auto = { ...DEFAULT_ACCOUNT_CONFIG.automation };

    for (const key of Object.keys(auto)) {
        if (key === 'sell_fruit_scope') {
            auto[key] = normalizeSellFruitScope(srcAuto[key]);
            continue;
        }
        if (key === 'fertilizer_land_types') {
            auto[key] = normalizeFertilizerLandTypes(srcAuto[key], DEFAULT_FERTILIZER_LAND_TYPES);
            continue;
        }
        if (STRICT_AUTOMATION_SWITCHES.has(key)) {
            auto[key] = srcAuto[key] === true;
            continue;
        }
        if (key === 'milk_tea_seed_policy') {
            // 深拷贝+failclosed 规范化：多账号/多次克隆不得共享嵌套对象引用
            auto[key] = milkTeaPolicy.normalizeSeedPolicy(srcAuto[key]);
            continue;
        }
        if (key === 'milk_tea_hire_policy') {
            auto[key] = milkTeaPolicy.normalizeHirePolicy(srcAuto[key]);
            continue;
        }
        if (key === 'milk_tea_work_interaction_type') {
            auto[key] = milkTeaPolicy.normalizeWorkInteractionType(srcAuto[key]);
            continue;
        }
        if (srcAuto[key] !== undefined) {
            auto[key] = srcAuto[key];
        }
    }

    const friendBlacklist = Array.isArray(config.friendBlacklist) ? config.friendBlacklist : [];
    const watchlistFriendGids = Array.isArray(config.watchlistFriendGids) ? config.watchlistFriendGids : [];
    const autoBadFriendGids = Array.isArray(config.autoBadFriendGids) ? config.autoBadFriendGids : [];
    const knownFriendGids = normalizeKnownFriendGids(config.knownFriendGids);
    const plantBlacklist = Array.isArray(config.plantBlacklist) ? config.plantBlacklist : [];

    return {
        ...config,
        automation: auto,
        autoCodeRefresh: {
            enabled: config.autoCodeRefresh && config.autoCodeRefresh.enabled === true,
            intervalMinutes: Math.max(1, Math.min(1440, Number(config.autoCodeRefresh && config.autoCodeRefresh.intervalMinutes) || 60))
        },
        requestPolicy: normalizeRequestPolicy(config.requestPolicy),
        intervals: { ...config.intervals || DEFAULT_ACCOUNT_CONFIG.intervals },
        friendQuietHours: { ...config.friendQuietHours || DEFAULT_ACCOUNT_CONFIG.friendQuietHours },
        kickoutRelogin: { ...config.kickoutRelogin || DEFAULT_ACCOUNT_CONFIG.kickoutRelogin },
        knownFriendGids,
        friendBlacklist: friendBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0),
        watchlistFriendGids: watchlistFriendGids.map(Number).filter(n => Number.isFinite(n) && n > 0),
        // 显式深拷贝：避免多账号/多次克隆共享同一 nested intents 引用
        watchlistResetMeta: cloneWatchlistResetMeta(config.watchlistResetMeta),
        friendBadTarget: normalizeFriendBadTarget(config.friendBadTarget),
        autoBadFriendGids: autoBadFriendGids.map(Number).filter(n => Number.isFinite(n) && n > 0),
        plantingStrategy: ALLOWED_PLANTING_STRATEGIES.includes(String(config.plantingStrategy || ''))
            ? String(config.plantingStrategy) : DEFAULT_ACCOUNT_CONFIG.plantingStrategy,
        preferredSeedId: Math.max(0, Number.parseInt(config.preferredSeedId, 10) || 0),
        prioritize2x2Crops: config.prioritize2x2Crops === true,
        plantBlacklist: plantBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0),
        stealDelaySeconds: normalizeStealDelay(config.stealDelaySeconds),
        plantOrderRandom: !!config.plantOrderRandom,
        plantDelaySeconds: Math.max(0, Math.min(60, Number(config.plantDelaySeconds) || 2)),
        fertilizerBuyOrganicCount: Math.max(0, Math.min(999, Number(config.fertilizerBuyOrganicCount) || 1)),
        fertilizerBuyOrganicThresholdHours: Math.max(0, Math.min(720, Number(config.fertilizerBuyOrganicThresholdHours) || 10)),
        fertilizerBuyNormalCount: Math.max(0, Math.min(999, Number(config.fertilizerBuyNormalCount) || 1)),
        fertilizerBuyNormalThresholdHours: Math.max(0, Math.min(720, Number(config.fertilizerBuyNormalThresholdHours) || 10)),
        fertilizerBuyCheckIntervalMinutes: Math.max(1, Math.min(1440, Number(config.fertilizerBuyCheckIntervalMinutes) || 60)),
        autoAcceptFriendMinLevel: Math.max(0, Math.min(200, Number(config.autoAcceptFriendMinLevel) || 0)),
        goldenBugKeepCount: Math.max(0, Math.min(9999, Number(config.goldenBugKeepCount) || 0)),
        goldenBugRoundLimit: Math.max(1, Math.min(100, Number(config.goldenBugRoundLimit) || 24)),
        bagSeedLandRule: normalizeBagSeedLandRule(config.bagSeedLandRule),
        bagSeedPriority: normalizeBagSeedPriority(config.bagSeedPriority),
        bagSeedKnownIds: normalizeBagSeedPriority(config.bagSeedKnownIds),
        bagSeedSkip: normalizeBagSeedPriority(config.bagSeedSkip),
        shopWhenBagSeedsSkipped: config.shopWhenBagSeedsSkipped === undefined || config.shopWhenBagSeedsSkipped === true,
        bagSeedFallbackStrategy: normalizeBagSeedFallbackStrategy(config.bagSeedFallbackStrategy)
    };
}

function resolveAccountId(accountId) {
    const fromParam = accountId !== undefined && accountId !== null ? String(accountId).trim() : '';
    if (fromParam) return fromParam;
    return String(process.env.FARM_ACCOUNT_ID || '').trim();
}

// ==================== 全局配置 ====================

const DEFAULT_LOGIN_LINKS = {
    logoUrl: '',
    title: 'QQ农场智能助手',
    loginSubtitle: '欢迎回来，开启智慧农耕之旅',
    qqGroupUrl: ''
};

const DEFAULT_CAPTURE_CONFIG = {
    enabled: false,
    embedded: true,
    apiBase: 'http://127.0.0.1:8450',
    apiToken: '',
    autoImportQqGids: true
};

let accountFallbackConfig = (() => {
    const cfg = { ...DEFAULT_ACCOUNT_CONFIG };
    cfg.automation = { ...DEFAULT_ACCOUNT_CONFIG.automation };
    cfg.intervals = { ...DEFAULT_ACCOUNT_CONFIG.intervals };
    cfg.friendQuietHours = { ...DEFAULT_ACCOUNT_CONFIG.friendQuietHours };
    cfg.kickoutRelogin = { ...DEFAULT_ACCOUNT_CONFIG.kickoutRelogin };
    cfg.knownFriendGids = [];
    cfg.automation.fertilizer_land_types = [...DEFAULT_FERTILIZER_LAND_TYPES];
    return cfg;
})();

const globalConfig = {
    accountConfigs: {},
    defaultAccountConfig: cloneAccountConfig(DEFAULT_ACCOUNT_CONFIG),
    userDefaultAccountPlans: {},
    ui: { theme: 'light' },
    offlineReminder: { ...DEFAULT_OFFLINE_REMINDER },
    userOfflineReminders: {},
    accountOfflineReminders: {},
    adminPasswordHash: '',
    announcement: { content: '', showOnce: true, updatedAt: 0 },
    announcementReadRecords: {},
    superAdminAnnouncement: { content: '', password: '', updatedAt: 0 },
    systemConfig: null,
    loginLinks: null,
    globalWxConfig: null,
    captureConfig: null,
    deviceProtocol: null,
    userDeviceProtocols: {},
    accountDeviceProtocols: {},
    napcatLogin: null,
    qqAuthGateway: null,
    antiResaleConfig: null
};

function normalizeAccountConfig(raw, fallbackConfig = accountFallbackConfig) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const cfg = cloneAccountConfig(fallbackConfig || DEFAULT_ACCOUNT_CONFIG);

    cfg.requestPolicy = normalizeRequestPolicy(input.requestPolicy, cfg.requestPolicy);

    // 合并自动化配置
    if (input.automation && typeof input.automation === 'object') {
        for (const [key, value] of Object.entries(input.automation)) {
            if (!ALLOWED_AUTOMATION_KEYS.has(key)) continue;

            if (STRICT_AUTOMATION_SWITCHES.has(key)) {
                cfg.automation[key] = value === true;
            } else if (key === 'milk_tea_seed_policy') {
                cfg.automation[key] = milkTeaPolicy.normalizeSeedPolicy(value, cfg.automation[key]);
            } else if (key === 'milk_tea_hire_policy') {
                cfg.automation[key] = milkTeaPolicy.normalizeHirePolicy(value, cfg.automation[key]);
            } else if (key === 'milk_tea_work_interaction_type') {
                cfg.automation[key] = milkTeaPolicy.normalizeWorkInteractionType(value, cfg.automation[key]);
            } else if (key === 'sell_fruit_scope') {
                cfg.automation[key] = normalizeSellFruitScope(value);
            } else if (key === 'fertilizer') {
                const allowed = ['both', 'normal', 'organic', 'smart', 'smart_only', 'smart_normal', 'final_normal', 'final_organic', 'none'];
                cfg.automation[key] = allowed.includes(value) ? value : cfg.automation[key];
            } else if (key === 'fertilizer_land_types') {
                cfg.automation[key] = normalizeFertilizerLandTypes(value, cfg.automation[key]);
            } else if (key === 'fertilizer_smart_seconds') {
                cfg.automation[key] = Math.max(60, Math.min(7200, Number(value) || 300));
            } else {
                cfg.automation[key] = !!value;
            }
        }
    }

    // 自动刷新 Code
    if (input.autoCodeRefresh && typeof input.autoCodeRefresh === 'object') {
        cfg.autoCodeRefresh = {
            enabled: input.autoCodeRefresh.enabled === true,
            intervalMinutes: Math.max(1, Math.min(1440, Number(input.autoCodeRefresh.intervalMinutes) || 60))
        };
    }

    // 种植策略
    if (input.plantingStrategy && ALLOWED_PLANTING_STRATEGIES.includes(input.plantingStrategy)) {
        cfg.plantingStrategy = input.plantingStrategy;
    }

    // 首选种子
    if (input.preferredSeedId !== undefined && input.preferredSeedId !== null) {
        cfg.preferredSeedId = Math.max(0, Number.parseInt(input.preferredSeedId, 10) || 0);
    }
    if (input.prioritize2x2Crops !== undefined && input.prioritize2x2Crops !== null) {
        cfg.prioritize2x2Crops = input.prioritize2x2Crops === true;
    }
    cfg.friendBadTarget = normalizeFriendBadTarget(input.friendBadTarget);
    cfg.friendBadRetryDate = /^\d{4}-\d{2}-\d{2}$/.test(String(input.friendBadRetryDate || ''))
        ? String(input.friendBadRetryDate) : '';

    // 间隔配置
    cfg.intervals = mergeIntervals(cfg.intervals, input.intervals || {});

    // 静默时段
    if (input.friendQuietHours && typeof input.friendQuietHours === 'object') {
        cfg.friendQuietHours = normalizeFriendQuietHours(input.friendQuietHours, cfg.friendQuietHours);
    } else {
        cfg.friendQuietHours = normalizeFriendQuietHours(cfg.friendQuietHours);
    }

    // 被顶号后自定义重登延迟
    if (input.kickoutRelogin && typeof input.kickoutRelogin === 'object') {
        cfg.kickoutRelogin = normalizeKickoutRelogin(input.kickoutRelogin, cfg.kickoutRelogin);
    } else {
        cfg.kickoutRelogin = normalizeKickoutRelogin(cfg.kickoutRelogin);
    }

    // 黑名单
    if (Array.isArray(input.friendBlacklist)) {
        cfg.friendBlacklist = input.friendBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }

    // 重点监控
    if (Array.isArray(input.watchlistFriendGids)) {
        cfg.watchlistFriendGids = input.watchlistFriendGids.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }

    // 重点名单用户意图元数据（恢复/移除代次）：显式传入才覆盖，缺省沿用基础值
    if (input.watchlistResetMeta !== undefined) {
        cfg.watchlistResetMeta = normalizeWatchlistResetMeta(input.watchlistResetMeta);
    }

    // 在线自动捣乱（放虫/放草）
    if (Array.isArray(input.autoBadFriendGids)) {
        cfg.autoBadFriendGids = input.autoBadFriendGids.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }

    // 已知好友
    if (input.knownFriendGids !== undefined) {
        cfg.knownFriendGids = normalizeKnownFriendGids(input.knownFriendGids, cfg.knownFriendGids);
    }

    // 植物黑名单
    if (Array.isArray(input.plantBlacklist)) {
        cfg.plantBlacklist = input.plantBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }

    // 偷菜延迟
    if (input.stealDelaySeconds !== undefined && input.stealDelaySeconds !== null) {
        cfg.stealDelaySeconds = normalizeStealDelay(input.stealDelaySeconds);
    }

    // 种植顺序随机
    if (input.plantOrderRandom !== undefined && input.plantOrderRandom !== null) {
        cfg.plantOrderRandom = !!input.plantOrderRandom;
    }

    // 种植延迟
    if (input.plantDelaySeconds !== undefined && input.plantDelaySeconds !== null) {
        cfg.plantDelaySeconds = Math.max(0, Math.min(60, Number(input.plantDelaySeconds) || 2));
    }

    // 肥料购买配置
    if (input.fertilizerBuyOrganicCount !== undefined && input.fertilizerBuyOrganicCount !== null) {
        cfg.fertilizerBuyOrganicCount = Math.max(0, Math.min(999, Number(input.fertilizerBuyOrganicCount) || 1));
    }
    if (input.fertilizerBuyOrganicThresholdHours !== undefined && input.fertilizerBuyOrganicThresholdHours !== null) {
        cfg.fertilizerBuyOrganicThresholdHours = Math.max(0, Math.min(720, Number(input.fertilizerBuyOrganicThresholdHours) || 10));
    }
    if (input.fertilizerBuyNormalCount !== undefined && input.fertilizerBuyNormalCount !== null) {
        cfg.fertilizerBuyNormalCount = Math.max(0, Math.min(999, Number(input.fertilizerBuyNormalCount) || 1));
    }
    if (input.fertilizerBuyNormalThresholdHours !== undefined && input.fertilizerBuyNormalThresholdHours !== null) {
        cfg.fertilizerBuyNormalThresholdHours = Math.max(0, Math.min(720, Number(input.fertilizerBuyNormalThresholdHours) || 10));
    }
    if (input.fertilizerBuyCheckIntervalMinutes !== undefined && input.fertilizerBuyCheckIntervalMinutes !== null) {
        cfg.fertilizerBuyCheckIntervalMinutes = Math.max(1, Math.min(1440, Number(input.fertilizerBuyCheckIntervalMinutes) || 60));
    }

    // 自动接受好友最低等级
    if (input.autoAcceptFriendMinLevel !== undefined && input.autoAcceptFriendMinLevel !== null) {
        cfg.autoAcceptFriendMinLevel = Math.max(0, Math.min(200, Number(input.autoAcceptFriendMinLevel) || 0));
    }
    if (input.goldenBugKeepCount !== undefined && input.goldenBugKeepCount !== null) {
        cfg.goldenBugKeepCount = Math.max(0, Math.min(9999, Number(input.goldenBugKeepCount) || 0));
    }
    if (input.goldenBugRoundLimit !== undefined && input.goldenBugRoundLimit !== null) {
        cfg.goldenBugRoundLimit = Math.max(1, Math.min(100, Number(input.goldenBugRoundLimit) || 24));
    }

    // 背包种子优先级
    if (input.bagSeedLandRule != null) {
        cfg.bagSeedLandRule = normalizeBagSeedLandRule(input.bagSeedLandRule, cfg.bagSeedLandRule);
    }
    if (input.bagSeedPriority !== undefined && input.bagSeedPriority !== null) {
        cfg.bagSeedPriority = normalizeBagSeedPriority(input.bagSeedPriority);
    }
    if (input.bagSeedKnownIds !== undefined && input.bagSeedKnownIds !== null) {
        cfg.bagSeedKnownIds = normalizeBagSeedPriority(input.bagSeedKnownIds);
    }
    if (input.shopWhenBagSeedsSkipped !== undefined) cfg.shopWhenBagSeedsSkipped = input.shopWhenBagSeedsSkipped === true;
    if (input.bagSeedSkip !== undefined && input.bagSeedSkip !== null) {
        cfg.bagSeedSkip = normalizeBagSeedPriority(input.bagSeedSkip);
    }

    // 背包种子回退策略
    if (input.bagSeedFallbackStrategy !== undefined && input.bagSeedFallbackStrategy !== null) {
        cfg.bagSeedFallbackStrategy = normalizeBagSeedFallbackStrategy(input.bagSeedFallbackStrategy);
    }

    return cfg;
}

function pickDefaultPlanConfig(raw) {
    const cfg = normalizeAccountConfig(raw, DEFAULT_ACCOUNT_CONFIG);
    const relogin = raw?.kickoutRelogin;
    const automation = { ...cfg.automation };
    automation.milk_tea_seed_policy = milkTeaPolicy.cloneSeedPolicy(automation.milk_tea_seed_policy);
    automation.milk_tea_hire_policy = milkTeaPolicy.cloneHirePolicy(automation.milk_tea_hire_policy);
    return {
        automation,
        autoCodeRefresh: { ...cfg.autoCodeRefresh },
        plantingStrategy: cfg.plantingStrategy,
        preferredSeedId: cfg.preferredSeedId,
        prioritize2x2Crops: cfg.prioritize2x2Crops === true,
        requestPolicy: { ...cfg.requestPolicy },
        intervals: { ...cfg.intervals },
        friendQuietHours: { ...cfg.friendQuietHours },
        ...(relogin && typeof relogin === 'object' && !Array.isArray(relogin)
            && (Object.hasOwn(relogin, 'delayMinutes') || Object.hasOwn(relogin, 'validUntil') || Object.hasOwn(relogin, 'maxAttempts'))
            ? { kickoutRelogin: { ...cfg.kickoutRelogin } }
            : {}),
        stealDelaySeconds: cfg.stealDelaySeconds,
        plantOrderRandom: cfg.plantOrderRandom,
        plantDelaySeconds: cfg.plantDelaySeconds,
        fertilizerBuyOrganicCount: cfg.fertilizerBuyOrganicCount,
        fertilizerBuyOrganicThresholdHours: cfg.fertilizerBuyOrganicThresholdHours,
        fertilizerBuyNormalCount: cfg.fertilizerBuyNormalCount,
        fertilizerBuyNormalThresholdHours: cfg.fertilizerBuyNormalThresholdHours,
        fertilizerBuyCheckIntervalMinutes: cfg.fertilizerBuyCheckIntervalMinutes,
        goldenBugKeepCount: cfg.goldenBugKeepCount,
        goldenBugRoundLimit: cfg.goldenBugRoundLimit,
        autoAcceptFriendMinLevel: cfg.autoAcceptFriendMinLevel,
        bagSeedLandRule: normalizeBagSeedLandRule(cfg.bagSeedLandRule),
        bagSeedPriority: [...cfg.bagSeedPriority],
        bagSeedSkip: [...cfg.bagSeedSkip],
        shopWhenBagSeedsSkipped: cfg.shopWhenBagSeedsSkipped === true,
        bagSeedFallbackStrategy: cfg.bagSeedFallbackStrategy
    };
}

function normalizeUserDefaultPlan(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: input.enabled !== false,
        config: pickDefaultPlanConfig(input.config),
        updatedAt: Math.max(0, Number(input.updatedAt) || 0)
    };
}

// ==================== 账号配置读写 ====================

function getAccountConfigSnapshot(accountId) {
    const id = resolveAccountId(accountId);
    if (!id) return cloneAccountConfig(accountFallbackConfig);
    return normalizeAccountConfig(globalConfig.accountConfigs[id], accountFallbackConfig);
}

function setAccountConfigSnapshot(accountId, config, save = true) {
    const id = resolveAccountId(accountId);
    if (!id) {
        accountFallbackConfig = normalizeAccountConfig(config, accountFallbackConfig);
        globalConfig.defaultAccountConfig = cloneAccountConfig(accountFallbackConfig);
        if (save) saveGlobalConfig();
        return cloneAccountConfig(accountFallbackConfig);
    }

    globalConfig.accountConfigs[id] = normalizeAccountConfig(config, accountFallbackConfig);
    if (save) saveGlobalConfig();
    return cloneAccountConfig(globalConfig.accountConfigs[id]);
}

function removeAccountConfig(accountId) {
    const id = resolveAccountId(accountId);
    if (!id) return;
    if (globalConfig.accountConfigs[id] || Object.hasOwn(globalConfig.accountOfflineReminders, id)) {
        delete globalConfig.accountOfflineReminders[id];
        delete globalConfig.accountConfigs[id];
        saveGlobalConfig();
    }
}

function ensureAccountConfig(accountId, opts = {}) {
    const id = resolveAccountId(accountId);
    if (!id) return null;
    if (globalConfig.accountConfigs[id]) {
        return cloneAccountConfig(globalConfig.accountConfigs[id]);
    }
    globalConfig.accountConfigs[id] = cloneAccountConfig(DEFAULT_ACCOUNT_CONFIG);
    if (opts.persist !== false) saveGlobalConfig();
    return cloneAccountConfig(globalConfig.accountConfigs[id]);
}

// ==================== 全局配置持久化 ====================

function loadGlobalConfig() {
    ensureDataDir();
    try {
        const data = readJsonFile(STORE_FILE, () => ({}));
        if (!data || typeof data !== 'object') return;

        accountFallbackConfig = cloneAccountConfig(DEFAULT_ACCOUNT_CONFIG);
        globalConfig.defaultAccountConfig = cloneAccountConfig(accountFallbackConfig);

        // 加载各账号配置
        const rawConfigs = data.accountConfigs && typeof data.accountConfigs === 'object'
            ? data.accountConfigs : {};
        globalConfig.accountConfigs = {};
        for (const [key, val] of Object.entries(rawConfigs)) {
            const id = String(key || '').trim();
            if (!id) continue;
            globalConfig.accountConfigs[id] = normalizeAccountConfig(val, DEFAULT_ACCOUNT_CONFIG);
        }
        for (const [key, val] of Object.entries(globalConfig.accountConfigs)) {
            globalConfig.accountConfigs[key] = normalizeAccountConfig(val, DEFAULT_ACCOUNT_CONFIG);
        }

        const rawPlans = data.userDefaultAccountPlans && typeof data.userDefaultAccountPlans === 'object'
            ? data.userDefaultAccountPlans : {};
        globalConfig.userDefaultAccountPlans = {};
        for (const [key, val] of Object.entries(rawPlans)) {
            const username = String(key || '').trim();
            if (!username || !val) continue;
            globalConfig.userDefaultAccountPlans[username] = normalizeUserDefaultPlan(val);
        }

        // UI 配置
        globalConfig.ui = { ...globalConfig.ui, ...data.ui || {} };
        const theme = String(globalConfig.ui.theme || '').toLowerCase();
        globalConfig.ui.theme = theme === 'light' ? 'light' : 'dark';

        // 离线提醒
        globalConfig.offlineReminder = normalizeOfflineReminder(data.offlineReminder);

        // 用户离线提醒
        if (data.userOfflineReminders && typeof data.userOfflineReminders === 'object') {
            globalConfig.userOfflineReminders = {};
            for (const [key, val] of Object.entries(data.userOfflineReminders)) {
                if (key && val) {
                    globalConfig.userOfflineReminders[key] = normalizeOfflineReminder(val);
                }
            }
        }
        globalConfig.accountOfflineReminders = normalizeAccountReminders(data.accountOfflineReminders);
        if (data.offlineReminder && typeof data.offlineReminder === 'object') {
            const adminReminder = normalizeOfflineReminder(data.offlineReminder);
            if (!globalConfig.userOfflineReminders.admin) {
                globalConfig.userOfflineReminders.admin = adminReminder;
            }
        }

        // 管理员密码
        if (typeof data.adminPasswordHash === 'string') {
            globalConfig.adminPasswordHash = data.adminPasswordHash;
        }

        // 公告
        if (data.announcement && typeof data.announcement === 'object') {
            globalConfig.announcement = {
                content: String(data.announcement.content || '').trim(),
                showOnce: data.announcement.showOnce !== false,
                updatedAt: Number(data.announcement.updatedAt) || 0
            };
        }
        if (data.announcementReadRecords && typeof data.announcementReadRecords === 'object') {
            globalConfig.announcementReadRecords = { ...data.announcementReadRecords };
        }

        // 超级管理员公告
        if (data.superAdminAnnouncement && typeof data.superAdminAnnouncement === 'object') {
            globalConfig.superAdminAnnouncement = {
                content: String(data.superAdminAnnouncement.content || '').trim(),
                password: String(data.superAdminAnnouncement.password || '').trim(),
                updatedAt: Number(data.superAdminAnnouncement.updatedAt) || 0
            };
        }

        // 系统配置
        if (data.systemConfig && typeof data.systemConfig === 'object') {
            globalConfig.systemConfig = {
                serverUrl: String(data.systemConfig.serverUrl || '').trim(),
                clientVersion: configuredClientVersion(data.systemConfig.platform || 'qq', data.systemConfig),
                platform: String(data.systemConfig.platform || 'qq').trim(),
                os: String(data.systemConfig.os || 'iOS').trim()
            };
        }

        // 登录页链接
        if (data.loginLinks && typeof data.loginLinks === 'object') {
            globalConfig.loginLinks = {
                logoUrl: String(data.loginLinks.logoUrl ?? '').trim(),
                title: String(data.loginLinks.title || DEFAULT_LOGIN_LINKS.title).trim(),
                loginSubtitle: String(data.loginLinks.loginSubtitle || DEFAULT_LOGIN_LINKS.loginSubtitle).trim(),
                qqGroupUrl: String(data.loginLinks.qqGroupUrl ?? '').trim()
            };
        }

        // 微信配置
        if (data.globalWxConfig && typeof data.globalWxConfig === 'object') {
            globalConfig.globalWxConfig = {
                enabled: data.globalWxConfig.enabled !== false,
                apiBase: String(data.globalWxConfig.apiBase || 'https://code.z74d.top/api').trim(),
                apiKey: String(data.globalWxConfig.apiKey || '').trim(),
                proxyApiUrl: String(data.globalWxConfig.proxyApiUrl || 'https://code.z74d.top/api').trim(),
                appId: String(data.globalWxConfig.appId || 'wx5306c5978fdb76e4').trim(),
                autoAddAccount: data.globalWxConfig.autoAddAccount !== false,
                userIsolation: data.globalWxConfig.userIsolation !== false
            };
        }

        // Code/GID 抓取服务配置
        if (data.captureConfig && typeof data.captureConfig === 'object') {
            globalConfig.captureConfig = {
                enabled: data.captureConfig.enabled === true,
                embedded: data.captureConfig.embedded !== false,
                apiBase: String(data.captureConfig.apiBase || DEFAULT_CAPTURE_CONFIG.apiBase).trim(),
                apiToken: String(data.captureConfig.apiToken || '').trim(),
                autoImportQqGids: data.captureConfig.autoImportQqGids !== false
            };
        }

        // NapCat QQ 扫码取码配置
        if (data.napcatLogin && typeof data.napcatLogin === 'object') {
            globalConfig.napcatLogin = normalizeNapcatLoginConfig(data.napcatLogin);
        }
        if (data.qqAuthGateway && typeof data.qqAuthGateway === 'object') {
            globalConfig.qqAuthGateway = normalizeQqAuthGatewayConfig(data.qqAuthGateway);
        }

        // 设备协议
        if (data.deviceProtocol && typeof data.deviceProtocol === 'object') {
            globalConfig.deviceProtocol = {
                enabled: data.deviceProtocol.enabled === true,
                userAgent: normalizeDeviceUserAgent(data.deviceProtocol.userAgent),
                deviceModel: String(data.deviceProtocol.deviceModel || DEFAULT_DEVICE_PROTOCOL.deviceModel).trim(),
                deviceBrand: String(data.deviceProtocol.deviceBrand || DEFAULT_DEVICE_PROTOCOL.deviceBrand).trim(),
                deviceMac: String(data.deviceProtocol.deviceMac || '').trim(),
                deviceId: String(data.deviceProtocol.deviceId || '').trim(),
                imei: String(data.deviceProtocol.imei || '').trim()
            };
        }

        // 用户设备协议
        if (data.userDeviceProtocols && typeof data.userDeviceProtocols === 'object') {
            globalConfig.userDeviceProtocols = {};
            for (const [key, val] of Object.entries(data.userDeviceProtocols)) {
                if (key && val) {
                    globalConfig.userDeviceProtocols[key] = {
                        enabled: val.enabled === true,
                        userAgent: normalizeDeviceUserAgent(val.userAgent),
                        deviceModel: String(val.deviceModel || DEFAULT_DEVICE_PROTOCOL.deviceModel).trim(),
                        deviceBrand: String(val.deviceBrand || DEFAULT_DEVICE_PROTOCOL.deviceBrand).trim(),
                        deviceMac: String(val.deviceMac || '').trim(),
                        deviceId: String(val.deviceId || '').trim(),
                        imei: String(val.imei || '').trim()
                    };
                }
            }
        }

        if (data.accountDeviceProtocols && typeof data.accountDeviceProtocols === 'object') {
            globalConfig.accountDeviceProtocols = {};
            for (const [key, val] of Object.entries(data.accountDeviceProtocols)) {
                if (key && val && val.deviceId) {
                    globalConfig.accountDeviceProtocols[key] = normalizeStoredDeviceProtocol(val);
                }
            }
        }

        // 防倒卖配置
        if (data.antiResaleConfig && typeof data.antiResaleConfig === 'object') {
            globalConfig.antiResaleConfig = {
                enabled: data.antiResaleConfig.enabled !== false,
                title: String(data.antiResaleConfig.title || DEFAULT_ANTI_RESALE_CONFIG.title).trim(),
                author: String(data.antiResaleConfig.author || DEFAULT_ANTI_RESALE_CONFIG.author).trim(),
                qq: String(data.antiResaleConfig.qq || DEFAULT_ANTI_RESALE_CONFIG.qq).trim(),
                content: String(data.antiResaleConfig.content || DEFAULT_ANTI_RESALE_CONFIG.content).trim(),
                userThreshold: Math.max(1, Number.parseInt(String(data.antiResaleConfig.userThreshold), 10) || DEFAULT_ANTI_RESALE_CONFIG.userThreshold),
                intervalSeconds: Math.max(1, Number.parseInt(String(data.antiResaleConfig.intervalSeconds), 10) || DEFAULT_ANTI_RESALE_CONFIG.intervalSeconds),
                countdownSeconds: Math.max(5, Number.parseInt(String(data.antiResaleConfig.countdownSeconds), 10) || DEFAULT_ANTI_RESALE_CONFIG.countdownSeconds),
                accountLimitEnabled: data.antiResaleConfig.accountLimitEnabled !== false,
                accountLimitThreshold: Math.max(1, Number.parseInt(String(data.antiResaleConfig.accountLimitThreshold), 10) || DEFAULT_ANTI_RESALE_CONFIG.accountLimitThreshold)
            };
        }
    } catch (err) {
        console.error('加载配置失败:', err.message);
    }
}

function sanitizeGlobalConfigBeforeSave() {
    accountFallbackConfig = normalizeAccountConfig(globalConfig.defaultAccountConfig, DEFAULT_ACCOUNT_CONFIG);
    globalConfig.defaultAccountConfig = cloneAccountConfig(accountFallbackConfig);

    const rawConfigs = globalConfig.accountConfigs && typeof globalConfig.accountConfigs === 'object'
        ? globalConfig.accountConfigs : {};
    const cleanConfigs = {};
    for (const [key, val] of Object.entries(rawConfigs)) {
        const id = String(key || '').trim();
        if (!id) continue;
        cleanConfigs[id] = normalizeAccountConfig(val, DEFAULT_ACCOUNT_CONFIG);
    }
    globalConfig.accountConfigs = cleanConfigs;

    const rawPlans = globalConfig.userDefaultAccountPlans && typeof globalConfig.userDefaultAccountPlans === 'object'
        ? globalConfig.userDefaultAccountPlans : {};
    const cleanPlans = {};
    for (const [key, val] of Object.entries(rawPlans)) {
        const username = String(key || '').trim();
        if (!username || !val) continue;
        cleanPlans[username] = normalizeUserDefaultPlan(val);
    }
    globalConfig.userDefaultAccountPlans = cleanPlans;

    const rawReminders = globalConfig.userOfflineReminders && typeof globalConfig.userOfflineReminders === 'object'
        ? globalConfig.userOfflineReminders : {};
    const cleanReminders = {};
    for (const [key, val] of Object.entries(rawReminders)) {
        const id = String(key || '').trim();
        if (!id) continue;
        cleanReminders[id] = normalizeOfflineReminder(val);
    }
    globalConfig.userOfflineReminders = cleanReminders;
    globalConfig.accountOfflineReminders = normalizeAccountReminders(globalConfig.accountOfflineReminders);

    const rawProtocols = globalConfig.userDeviceProtocols && typeof globalConfig.userDeviceProtocols === 'object'
        ? globalConfig.userDeviceProtocols : {};
    const cleanProtocols = {};
    for (const [key, val] of Object.entries(rawProtocols)) {
        const id = String(key || '').trim();
        if (!id) continue;
        cleanProtocols[id] = {
            enabled: val.enabled === true,
            userAgent: normalizeDeviceUserAgent(val.userAgent),
            deviceModel: String(val.deviceModel || DEFAULT_DEVICE_PROTOCOL.deviceModel).trim(),
            deviceBrand: String(val.deviceBrand || DEFAULT_DEVICE_PROTOCOL.deviceBrand).trim(),
            deviceMac: String(val.deviceMac || '').trim(),
            deviceId: String(val.deviceId || '').trim(),
            imei: String(val.imei || '').trim()
        };
    }
    globalConfig.userDeviceProtocols = cleanProtocols;

    const rawAccountProtocols = globalConfig.accountDeviceProtocols && typeof globalConfig.accountDeviceProtocols === 'object'
        ? globalConfig.accountDeviceProtocols : {};
    const cleanAccountProtocols = {};
    for (const [key, val] of Object.entries(rawAccountProtocols)) {
        const id = String(key || '').trim();
        if (!id || !val || !val.deviceId) continue;
        cleanAccountProtocols[id] = normalizeStoredDeviceProtocol(val);
    }
    globalConfig.accountDeviceProtocols = cleanAccountProtocols;
}

function saveGlobalConfig(options = {}) {
    ensureDataDir();
    try {
        const oldContent = readTextFile(STORE_FILE, '');
        sanitizeGlobalConfigBeforeSave();
        const newContent = JSON.stringify(globalConfig, null, 2);
        if (oldContent !== newContent) {
            console.warn('[系统] 正在保存配置到:', STORE_FILE);
            writeJsonFileAtomic(STORE_FILE, globalConfig);
        }
    } catch (err) {
        console.error('保存配置失败:', err.message);
        if (options.throwOnError === true) throw err;
    }
}

function getAdminPasswordHash() {
    return String(globalConfig.adminPasswordHash || '');
}

function setAdminPasswordHash(hash) {
    globalConfig.adminPasswordHash = String(hash || '');
    saveGlobalConfig();
    return globalConfig.adminPasswordHash;
}

loadGlobalConfig();


// ==================== 便捷访问器 ====================

function getSellFruitScope(accountId) {
    return normalizeSellFruitScope(getAccountConfigSnapshot(accountId).automation.sell_fruit_scope);
}

function getAutomation(accountId) {
    const auto = { ...getAccountConfigSnapshot(accountId).automation };
    auto.fertilizer_land_types = normalizeFertilizerLandTypes(auto.fertilizer_land_types);
    auto.milk_tea_seed_policy = milkTeaPolicy.cloneSeedPolicy(auto.milk_tea_seed_policy);
    auto.milk_tea_hire_policy = milkTeaPolicy.cloneHirePolicy(auto.milk_tea_hire_policy);
    return auto;
}

function getConfigSnapshot(accountId) {
    const cfg = getAccountConfigSnapshot(accountId);
    const auto = { ...cfg.automation };
    auto.milk_tea_seed_policy = milkTeaPolicy.cloneSeedPolicy(auto.milk_tea_seed_policy);
    auto.milk_tea_hire_policy = milkTeaPolicy.cloneHirePolicy(auto.milk_tea_hire_policy);
    const ui = { ...globalConfig.ui };
    return {
        automation: auto,
        autoCodeRefresh: { ...cfg.autoCodeRefresh },
        plantingStrategy: cfg.plantingStrategy,
        preferredSeedId: cfg.preferredSeedId,
        prioritize2x2Crops: cfg.prioritize2x2Crops === true,
        friendBadTarget: cfg.friendBadTarget,
        friendBadRetryDate: readFriendBadRetryDate(accountId) ?? String(cfg.friendBadRetryDate || ''),
        requestPolicy: { ...cfg.requestPolicy },
        intervals: { ...cfg.intervals },
        friendQuietHours: { ...cfg.friendQuietHours },
        kickoutRelogin: { ...cfg.kickoutRelogin },
        knownFriendGids: [...cfg.knownFriendGids || []],
        friendBlacklist: [...cfg.friendBlacklist || []],
        watchlistFriendGids: [...cfg.watchlistFriendGids || []],
        watchlistResetMeta: cloneWatchlistResetMeta(cfg.watchlistResetMeta),
        autoBadFriendGids: [...cfg.autoBadFriendGids || []],
        plantBlacklist: [...cfg.plantBlacklist || []],
        stealDelaySeconds: normalizeStealDelay(cfg.stealDelaySeconds),
        plantOrderRandom: !!cfg.plantOrderRandom,
        plantDelaySeconds: Math.max(0, Math.min(60, Number(cfg.plantDelaySeconds) || 2)),
        fertilizerBuyOrganicCount: Math.max(0, Math.min(999, Number(cfg.fertilizerBuyOrganicCount) || 1)),
        fertilizerBuyOrganicThresholdHours: Math.max(0, Math.min(720, Number(cfg.fertilizerBuyOrganicThresholdHours) || 10)),
        fertilizerBuyNormalCount: Math.max(0, Math.min(999, Number(cfg.fertilizerBuyNormalCount) || 1)),
        fertilizerBuyNormalThresholdHours: Math.max(0, Math.min(720, Number(cfg.fertilizerBuyNormalThresholdHours) || 10)),
        fertilizerBuyCheckIntervalMinutes: Math.max(1, Math.min(1440, Number(cfg.fertilizerBuyCheckIntervalMinutes) || 60)),
        goldenBugKeepCount: Math.max(0, Math.min(9999, Number(cfg.goldenBugKeepCount) || 0)),
        goldenBugRoundLimit: Math.max(1, Math.min(100, Number(cfg.goldenBugRoundLimit) || 24)),
        bagSeedLandRule: normalizeBagSeedLandRule(cfg.bagSeedLandRule),
        bagSeedPriority: [...cfg.bagSeedPriority],
        bagSeedFallbackStrategy: cfg.bagSeedFallbackStrategy,
        bagSeedKnownIds: [...cfg.bagSeedKnownIds || []],
        bagSeedSkip: [...cfg.bagSeedSkip || []],
        shopWhenBagSeedsSkipped: cfg.shopWhenBagSeedsSkipped === true,
        ui
    };
}

function applyConfigSnapshot(patch = {}, opts = {}) {
    const persist = opts.persist !== false;
    const accountId = opts.accountId;
    const base = getAccountConfigSnapshot(accountId);
    const cfg = normalizeAccountConfig(base, accountFallbackConfig);
    if (patch.requestPolicy !== undefined) cfg.requestPolicy = normalizeRequestPolicy(patch.requestPolicy, cfg.requestPolicy);

    if (patch.automation && typeof patch.automation === 'object') {
        for (const [key, value] of Object.entries(patch.automation)) {
            if (cfg.automation[key] === undefined) continue;
            if (STRICT_AUTOMATION_SWITCHES.has(key)) {
                cfg.automation[key] = value === true;
            } else if (key === 'milk_tea_seed_policy') {
                cfg.automation[key] = milkTeaPolicy.normalizeSeedPolicy(value, cfg.automation[key]);
            } else if (key === 'milk_tea_hire_policy') {
                cfg.automation[key] = milkTeaPolicy.normalizeHirePolicy(value, cfg.automation[key]);
            } else if (key === 'milk_tea_work_interaction_type') {
                cfg.automation[key] = milkTeaPolicy.normalizeWorkInteractionType(value, cfg.automation[key]);
            } else if (key === 'sell_fruit_scope') {
                cfg.automation[key] = normalizeSellFruitScope(value);
            } else if (key === 'fertilizer') {
                const allowed = ['both', 'normal', 'organic', 'smart', 'smart_only', 'smart_normal', 'final_normal', 'final_organic', 'none'];
                cfg.automation[key] = allowed.includes(value) ? value : cfg.automation[key];
            } else if (key === 'fertilizer_land_types') {
                cfg.automation[key] = normalizeFertilizerLandTypes(value, cfg.automation[key]);
            } else if (key === 'fertilizer_smart_seconds') {
                cfg.automation[key] = Math.max(60, Math.min(7200, Number(value) || 300));
            } else {
                cfg.automation[key] = !!value;
            }
        }
    }

    if (patch.autoCodeRefresh && typeof patch.autoCodeRefresh === 'object') {
        cfg.autoCodeRefresh = {
            enabled: patch.autoCodeRefresh.enabled === true,
            intervalMinutes: Math.max(1, Math.min(1440, Number(patch.autoCodeRefresh.intervalMinutes) || 60))
        };
    }

    if (patch.plantingStrategy && ALLOWED_PLANTING_STRATEGIES.includes(patch.plantingStrategy)) {
        cfg.plantingStrategy = patch.plantingStrategy;
    }
    if (patch.preferredSeedId !== undefined && patch.preferredSeedId !== null) {
        cfg.preferredSeedId = Math.max(0, Number.parseInt(patch.preferredSeedId, 10) || 0);
    }
    if (patch.prioritize2x2Crops !== undefined && patch.prioritize2x2Crops !== null) {
        cfg.prioritize2x2Crops = patch.prioritize2x2Crops === true;
    }
    if (patch.friendBadTarget !== undefined) cfg.friendBadTarget = normalizeFriendBadTarget(patch.friendBadTarget);
    if (patch.friendBadRetryDate !== undefined && patch.friendBadRetryDate !== null) {
        const retryDate = String(patch.friendBadRetryDate || '');
        cfg.friendBadRetryDate = /^\d{4}-\d{2}-\d{2}$/.test(retryDate) ? retryDate : '';
    }
    if (patch.intervals && typeof patch.intervals === 'object') {
        cfg.intervals = mergeIntervals(cfg.intervals, patch.intervals);
    }
    if (patch.friendQuietHours && typeof patch.friendQuietHours === 'object') {
        cfg.friendQuietHours = normalizeFriendQuietHours(patch.friendQuietHours, cfg.friendQuietHours);
    }
    if (patch.kickoutRelogin && typeof patch.kickoutRelogin === 'object') {
        cfg.kickoutRelogin = normalizeKickoutRelogin(patch.kickoutRelogin, cfg.kickoutRelogin);
    }
    if (Array.isArray(patch.friendBlacklist)) {
        cfg.friendBlacklist = patch.friendBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    if (Array.isArray(patch.watchlistFriendGids)) {
        cfg.watchlistFriendGids = patch.watchlistFriendGids.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    if (patch.watchlistResetMeta !== undefined) {
        cfg.watchlistResetMeta = normalizeWatchlistResetMeta(patch.watchlistResetMeta);
    }
    if (Array.isArray(patch.autoBadFriendGids)) {
        cfg.autoBadFriendGids = patch.autoBadFriendGids.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    if (patch.knownFriendGids !== undefined) {
        cfg.knownFriendGids = normalizeKnownFriendGids(patch.knownFriendGids, cfg.knownFriendGids);
        if (accountId) writeKnownFriendGidsCache(accountId, cfg.knownFriendGids);
    }
    if (Array.isArray(patch.plantBlacklist)) {
        cfg.plantBlacklist = patch.plantBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    if (patch.stealDelaySeconds !== undefined && patch.stealDelaySeconds !== null) {
        cfg.stealDelaySeconds = normalizeStealDelay(patch.stealDelaySeconds);
    }
    if (patch.plantOrderRandom !== undefined && patch.plantOrderRandom !== null) {
        cfg.plantOrderRandom = !!patch.plantOrderRandom;
    }
    if (patch.plantDelaySeconds !== undefined && patch.plantDelaySeconds !== null) {
        cfg.plantDelaySeconds = Math.max(0, Math.min(60, Number(patch.plantDelaySeconds) || 2));
    }
    if (patch.fertilizerBuyOrganicCount !== undefined && patch.fertilizerBuyOrganicCount !== null) {
        cfg.fertilizerBuyOrganicCount = Math.max(0, Math.min(999, Number(patch.fertilizerBuyOrganicCount) || 1));
    }
    if (patch.fertilizerBuyOrganicThresholdHours !== undefined && patch.fertilizerBuyOrganicThresholdHours !== null) {
        cfg.fertilizerBuyOrganicThresholdHours = Math.max(0, Math.min(720, Number(patch.fertilizerBuyOrganicThresholdHours) || 10));
    }
    if (patch.fertilizerBuyNormalCount !== undefined && patch.fertilizerBuyNormalCount !== null) {
        cfg.fertilizerBuyNormalCount = Math.max(0, Math.min(999, Number(patch.fertilizerBuyNormalCount) || 1));
    }
    if (patch.fertilizerBuyNormalThresholdHours !== undefined && patch.fertilizerBuyNormalThresholdHours !== null) {
        cfg.fertilizerBuyNormalThresholdHours = Math.max(0, Math.min(720, Number(patch.fertilizerBuyNormalThresholdHours) || 10));
    }
    if (patch.fertilizerBuyCheckIntervalMinutes !== undefined && patch.fertilizerBuyCheckIntervalMinutes !== null) {
        cfg.fertilizerBuyCheckIntervalMinutes = Math.max(1, Math.min(1440, Number(patch.fertilizerBuyCheckIntervalMinutes) || 60));
    }
    if (patch.autoAcceptFriendMinLevel !== undefined && patch.autoAcceptFriendMinLevel !== null) {
        cfg.autoAcceptFriendMinLevel = Math.max(0, Math.min(200, Number(patch.autoAcceptFriendMinLevel) || 0));
    }
    if (patch.goldenBugKeepCount !== undefined && patch.goldenBugKeepCount !== null) {
        cfg.goldenBugKeepCount = Math.max(0, Math.min(9999, Number(patch.goldenBugKeepCount) || 0));
    }
    if (patch.goldenBugRoundLimit !== undefined && patch.goldenBugRoundLimit !== null) {
        cfg.goldenBugRoundLimit = Math.max(1, Math.min(100, Number(patch.goldenBugRoundLimit) || 24));
    }
    if (patch.bagSeedLandRule != null) {
        cfg.bagSeedLandRule = normalizeBagSeedLandRule(patch.bagSeedLandRule, cfg.bagSeedLandRule);
    }
    if (patch.bagSeedPriority !== undefined && patch.bagSeedPriority !== null) {
        cfg.bagSeedPriority = normalizeBagSeedPriority(patch.bagSeedPriority);
    }
    if (patch.bagSeedKnownIds !== undefined && patch.bagSeedKnownIds !== null) {
        cfg.bagSeedKnownIds = normalizeBagSeedPriority(patch.bagSeedKnownIds);
    }
    if (typeof patch.shopWhenBagSeedsSkipped === 'boolean') cfg.shopWhenBagSeedsSkipped = patch.shopWhenBagSeedsSkipped;
    if (patch.bagSeedSkip !== undefined && patch.bagSeedSkip !== null) {
        cfg.bagSeedSkip = normalizeBagSeedPriority(patch.bagSeedSkip);
    }
    if (patch.bagSeedFallbackStrategy !== undefined && patch.bagSeedFallbackStrategy !== null) {
        cfg.bagSeedFallbackStrategy = normalizeBagSeedFallbackStrategy(patch.bagSeedFallbackStrategy);
    }
    if (patch.ui && typeof patch.ui === 'object') {
        const theme = String(patch.ui.theme || '').toLowerCase();
        if (theme === 'dark' || theme === 'light') {
            globalConfig.ui.theme = theme;
        }
    }

    setAccountConfigSnapshot(accountId, cfg, false);
    if (persist) saveGlobalConfig();
    return getConfigSnapshot(accountId);
}

function setAutomation(key, value, accountId) {
    if (key === 'friend_bad_control') {
        if (!validFriendBadControl(value) || !resolveAccountId(accountId)) throw new Error('请选择有效的捣乱范围');
        const previous = getAccountConfigSnapshot(accountId);
        const { friend, friend_bad, target } = value;
        const resume = friend_bad && !previous.automation.friend_bad;
        const patch = { automation: { friend, friend_bad }, friendBadTarget: target };
        if (resume) patch.friendBadRetryDate = '';
        // Publish one snapshot. A failed save cannot enable the old target.
        applyConfigSnapshot(patch, { accountId, persist: false });
        let saved = false;
        try {
            saveGlobalConfig({ throwOnError: true });
            saved = true;
            if (resume) saveFriendBadRetryDate('', accountId, { required: true });
        } catch (error) {
            setAccountConfigSnapshot(accountId, previous, false);
            if (saved) saveGlobalConfig({ throwOnError: true });
            throw error;
        }
        return getConfigSnapshot(accountId);
    }
    // Publish the sale switch and scope together so no worker sees a newly
    // enabled switch paired with the previously saved sale scope.
    if (key === 'sell_fruit_control' || key === 'sell_fruit_scope') {
        const automation = key === 'sell_fruit_scope' ? { sell_fruit_scope: value }
            : { sell: value?.sell === true, sell_fruit_scope: value?.sell_fruit_scope };
        const previous = getAccountConfigSnapshot(accountId);
        const result = applyConfigSnapshot({ automation }, { accountId, persist: false });
        try { saveGlobalConfig({ throwOnError: true }); }
        catch (error) { setAccountConfigSnapshot(accountId, previous, false); throw error; }
        return result;
    }
    // The legacy management route publishes one key at a time. Keep the milk
    // policy and its enable switches in one committed authorization snapshot.
    if (key === 'milk_tea_control') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid milk automation settings');
        const allowed = new Set(['milk_tea_auto_rewards', ...Object.keys(milkTeaPolicy.defaultMilkTeaAutomation())]);
        const automation = Object.fromEntries(Object.entries(value).filter(([field]) => allowed.has(field)));
        if (!Object.keys(automation).length) throw new Error('Empty milk automation settings');
        const previous = getAccountConfigSnapshot(accountId);
        const result = applyConfigSnapshot({ automation }, { accountId, persist: false });
        try { saveGlobalConfig({ throwOnError: true }); }
        catch (error) { setAccountConfigSnapshot(accountId, previous, false); throw error; }
        return result;
    }
    const patch = { automation: { [key]: value } };
    if (key === 'friend_bad' && value === true) {
        saveFriendBadRetryDate('', accountId, { required: true });
        patch.friendBadRetryDate = '';
    }
    return applyConfigSnapshot(patch, { accountId });
}

function getAutoCodeRefresh(accountId) {
    const cfg = getAccountConfigSnapshot(accountId).autoCodeRefresh || DEFAULT_ACCOUNT_CONFIG.autoCodeRefresh;
    return {
        enabled: cfg.enabled === true,
        intervalMinutes: Math.max(1, Math.min(1440, Number(cfg.intervalMinutes) || 60))
    };
}

function setAutoCodeRefresh(accountId, config) {
    const data = config && typeof config === 'object' ? config : {};
    const result = applyConfigSnapshot({
        autoCodeRefresh: {
            enabled: data.enabled === true,
            intervalMinutes: data.intervalMinutes
        }
    }, { accountId });
    return result.autoCodeRefresh;
}

function isAutomationOn(key, accountId) {
    return !!getAccountConfigSnapshot(accountId).automation[key];
}

function getPreferredSeed(accountId) {
    return getAccountConfigSnapshot(accountId).preferredSeedId;
}

function getPlantingStrategy(accountId) {
    return getAccountConfigSnapshot(accountId).plantingStrategy;
}

function getPrioritize2x2Crops(accountId) {
    return getAccountConfigSnapshot(accountId).prioritize2x2Crops === true;
}

function friendBadRetryFile(accountId) {
    const id = resolveAccountId(accountId);
    return id ? path.join(FRIEND_BAD_RETRY_DIR, `${Buffer.from(id).toString('base64url')}.json`) : '';
}

function saveFriendBadRetryDate(retryDate, accountId, { required = false } = {}) {
    const file = friendBadRetryFile(accountId);
    if (!file) return;
    const value = { retryDate, updatedAt: Date.now() };
    try {
        writeJsonFileAtomic(file, value);
        unsavedFriendBadRetries.delete(file);
    } catch {
        if (required) throw new Error('无法保存好友捣乱暂停状态');
        // A full or unavailable disk must not cancel the live worker's pause.
        unsavedFriendBadRetries.set(file, value);
    }
}

function readFriendBadRetryDate(accountId) {
    const file = friendBadRetryFile(accountId);
    if (!file) return null;
    const saved = readJsonFile(file, null);
    const valid = saved && Number.isSafeInteger(saved.updatedAt)
        && typeof saved.retryDate === 'string' && /^(?:\d{4}-\d{2}-\d{2})?$/.test(saved.retryDate);
    const unsaved = unsavedFriendBadRetries.get(file);
    if (unsaved && (!valid || unsaved.updatedAt >= saved.updatedAt)) return unsaved.retryDate;
    if (unsaved) unsavedFriendBadRetries.delete(file);
    return valid ? saved.retryDate : null;
}

function getFriendBadRetryDate(accountId) {
    return readFriendBadRetryDate(accountId) ?? String(getAccountConfigSnapshot(accountId).friendBadRetryDate || '');
}

function getBagSeedLandRule(accountId) {
    return normalizeBagSeedLandRule(getAccountConfigSnapshot(accountId).bagSeedLandRule);
}

function getBagSeedPriority(accountId) {
    return [...getAccountConfigSnapshot(accountId).bagSeedPriority || []];
}

function getBagSeedSkip(accountId) {
    return [...getAccountConfigSnapshot(accountId).bagSeedSkip || []];
}

function getShopWhenBagSeedsSkipped(accountId) {
    return getAccountConfigSnapshot(accountId).shopWhenBagSeedsSkipped === true;
}

function getBagSeedFallbackStrategy(accountId) {
    return normalizeBagSeedFallbackStrategy(getAccountConfigSnapshot(accountId).bagSeedFallbackStrategy);
}

function getIntervals(accountId) {
    return { ...getAccountConfigSnapshot(accountId).intervals };
}

function getFriendQuietHours(accountId) {
    return normalizeFriendQuietHours(getAccountConfigSnapshot(accountId).friendQuietHours);
}

function getKickoutRelogin(accountId) {
    return normalizeKickoutRelogin(getAccountConfigSnapshot(accountId).kickoutRelogin);
}

/** Automatic pause: daily Beijing window, manual deadline and optional idle protection. */
function getPauseRemainMs(accountId) {
    return getPauseRemainForQuietHours(getFriendQuietHours(accountId));
}

function getPauseRemainForQuietHours(quiet) {
    const until = parsePauseUntil(quiet.pauseUntil);
    const now = Date.now();
    const idleUntil = quiet.idleProtectionEnabled === true
        ? require('../utils/idle-protection').getIdleProtectionUntil(now) : 0;
    return Math.max(0, getDailyQuietRemainMs(quiet, now), (until ? until.getTime() : 0) - now, idleUntil - now);
}

function getPersistedHarvestAutomation(accountId) {
    const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)
        || (Object.hasOwn(data, 'accountConfigs') && (!data.accountConfigs
            || typeof data.accountConfigs !== 'object' || Array.isArray(data.accountConfigs)))) {
        throw new Error('收获配置无法核对');
    }
    const configs = data.accountConfigs || {};
    const raw = Object.hasOwn(configs, accountId) ? configs[accountId] : undefined;
    if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
        throw new Error('账号收获配置无法核对');
    }
    const config = normalizeAccountConfig(raw, DEFAULT_ACCOUNT_CONFIG);
    const friendQuietHours = normalizeFriendQuietHours(config.friendQuietHours);
    return { automation: config.automation, friendQuietHours, friendBlacklist: config.friendBlacklist,
        pauseRemainMs: getPauseRemainForQuietHours(friendQuietHours) };
}

/** Optional idle protection alone blocks the wire; manual quiet pauses dispatch. */
function getWirePauseRemainMs(accountId) {
    const quiet = getFriendQuietHours(accountId);
    if (quiet.idleProtectionEnabled !== true) return 0;
    const now = Date.now();
    return Math.max(0, require('../utils/idle-protection').getIdleProtectionUntil(now) - now);
}

function getKnownFriendGids(accountId) {
    const cfg = getAccountConfigSnapshot(accountId);
    const gids = cfg.knownFriendGids || [];
    if (gids.length > 0) return [...gids];
    const cached = readKnownFriendGidsCache(accountId);
    if (cached && cached.length > 0) return [...cached];
    return [];
}

function setKnownFriendGids(accountId, gids) {
    const base = getAccountConfigSnapshot(accountId);
    const cfg = normalizeAccountConfig(base, accountFallbackConfig);
    const normalized = normalizeKnownFriendGids(gids, cfg.knownFriendGids);
    cfg.knownFriendGids = normalized;
    setAccountConfigSnapshot(accountId, cfg);
    writeKnownFriendGidsCache(accountId, normalized);
    return [...normalized];
}

function getFriendBlacklist(accountId) {
    return [...getAccountConfigSnapshot(accountId).friendBlacklist || []];
}

function setFriendBlacklist(accountId, blacklist) {
    const base = getAccountConfigSnapshot(accountId);
    const cfg = normalizeAccountConfig(base, accountFallbackConfig);
    cfg.friendBlacklist = Array.isArray(blacklist)
        ? blacklist.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    setAccountConfigSnapshot(accountId, cfg);
    return [...cfg.friendBlacklist];
}

function addFriendToBlacklist(accountId, gid) {
    const targetGid = Number(gid);
    if (!targetGid || targetGid <= 0) return false;
    const blacklist = getFriendBlacklist(accountId);
    if (blacklist.includes(targetGid)) return false;
    setFriendBlacklist(accountId, [...blacklist, targetGid]);
    return true;
}

function getWatchlistFriendGids(accountId) {
    return [...getAccountConfigSnapshot(accountId).watchlistFriendGids || []];
}

function setWatchlistFriendGids(accountId, gids) {
    const base = getAccountConfigSnapshot(accountId);
    const cfg = normalizeAccountConfig(base, accountFallbackConfig);
    cfg.watchlistFriendGids = Array.isArray(gids)
        ? gids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    setAccountConfigSnapshot(accountId, cfg);
    return [...cfg.watchlistFriendGids];
}

/**
 * 重点名单用户意图元数据（只读快照，无配置时返回 null）。
 */
function getWatchlistResetMeta(accountId) {
    return cloneWatchlistResetMeta(getAccountConfigSnapshot(accountId).watchlistResetMeta);
}

/**
 * 重点名单 + 用户意图一次保存（2026-10-07 陈旧名单治理）。
 * 名单变更与意图元数据（恢复/移除）必须同批落盘：Worker 重启窗口内不会
 * 出现"名单已变而意图丢失"的中间态。
 * intentGids：显式指定登记意图的目标（resume/remove 强制传 [gid]）；
 * 缺省时按新旧名单差集自动登记（新增与移除同样视为意图——remove-re-add
 * 不继承旧暂停状态）。
 * 保存失败回滚内存中的账号配置并向上抛错（调用方不得广播已保存）。
 */
function setWatchlistConfig(accountId, gids, intentGids) {
    const id = resolveAccountId(accountId);
    if (!id) throw new Error('账号上下文缺失，无法保存重点名单');

    const base = getAccountConfigSnapshot(id);
    const cfg = normalizeAccountConfig(base, accountFallbackConfig);
    const nextGids = Array.isArray(gids)
        ? gids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    cfg.watchlistFriendGids = [...new Set(nextGids)];

    const prevSet = new Set(base.watchlistFriendGids || []);
    const nextSet = new Set(cfg.watchlistFriendGids);
    let intents;
    if (Array.isArray(intentGids)) {
        intents = intentGids;
    } else {
        intents = [];
        for (const gid of prevSet) if (!nextSet.has(gid)) intents.push(gid);
        for (const gid of nextSet) if (!prevSet.has(gid)) intents.push(gid);
    }

    const prevMeta = cloneWatchlistResetMeta(cfg.watchlistResetMeta) || { opSeq: 0, intents: {} };
    if (intents.length > 0) {
        const opSeq = prevMeta.opSeq + 1;
        const mergedIntents = { ...prevMeta.intents };
        for (const gid of intents) {
            const num = Number(gid);
            if (Number.isFinite(num) && num > 0) mergedIntents[num] = opSeq;
        }
        cfg.watchlistResetMeta = { opSeq, intents: mergedIntents };
    } else {
        cfg.watchlistResetMeta = cloneWatchlistResetMeta(prevMeta);
    }

    // 一次保存：直接写 globalConfig.accountConfigs[id] + 抛错式保存，
    // 不走 setAccountConfigSnapshot(save=true)（其吞掉保存错误无法回滚）
    const hadPrev = Object.prototype.hasOwnProperty.call(globalConfig.accountConfigs, id);
    const prevStored = hadPrev ? globalConfig.accountConfigs[id] : null;
    globalConfig.accountConfigs[id] = normalizeAccountConfig(cfg, accountFallbackConfig);
    try {
        saveGlobalConfig({ throwOnError: true });
    } catch (err) {
        if (hadPrev) globalConfig.accountConfigs[id] = prevStored;
        else delete globalConfig.accountConfigs[id];
        throw err;
    }
    return getConfigSnapshot(id);
}

function getFriendBadTarget(accountId) {
    return getAccountConfigSnapshot(accountId).friendBadTarget;
}

function getAutoBadFriendGids(accountId) {
    return [...getAccountConfigSnapshot(accountId).autoBadFriendGids || []];
}

function setAutoBadFriendGids(accountId, gids) {
    const base = getAccountConfigSnapshot(accountId);
    const cfg = normalizeAccountConfig(base, accountFallbackConfig);
    cfg.autoBadFriendGids = Array.isArray(gids)
        ? gids.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    setAccountConfigSnapshot(accountId, cfg);
    return [...cfg.autoBadFriendGids];
}

function normalizeStealDelay(value) {
    if (value == null || value === '') return 1;
    const seconds = Math.trunc(Number(value));
    return Number.isSafeInteger(seconds) ? Math.max(0, seconds) : 1;
}

function getStealDelaySeconds(accountId) {
    return normalizeStealDelay(getAccountConfigSnapshot(accountId).stealDelaySeconds);
}

function getPlantOrderRandom(accountId) {
    return !!getAccountConfigSnapshot(accountId).plantOrderRandom;
}

function getPlantDelaySeconds(accountId) {
    return Math.max(0, Math.min(60, Number(getAccountConfigSnapshot(accountId).plantDelaySeconds) || 2));
}

function getAutoAcceptFriendMinLevel(accountId) {
    return Math.max(0, Math.min(200, Number(getAccountConfigSnapshot(accountId).autoAcceptFriendMinLevel) || 0));
}

function getFertilizerBuyOrganicCount(accountId) {
    return Math.max(0, Math.min(999, Number(getAccountConfigSnapshot(accountId).fertilizerBuyOrganicCount) || 1));
}

function getFertilizerBuyOrganicThresholdHours(accountId) {
    return Math.max(0, Math.min(720, Number(getAccountConfigSnapshot(accountId).fertilizerBuyOrganicThresholdHours) || 10));
}

function getFertilizerBuyNormalCount(accountId) {
    return Math.max(0, Math.min(999, Number(getAccountConfigSnapshot(accountId).fertilizerBuyNormalCount) || 1));
}

function getFertilizerBuyNormalThresholdHours(accountId) {
    return Math.max(0, Math.min(720, Number(getAccountConfigSnapshot(accountId).fertilizerBuyNormalThresholdHours) || 10));
}

function getFertilizerBuyCheckIntervalMinutes(accountId) {
    return Math.max(1, Math.min(1440, Number(getAccountConfigSnapshot(accountId).fertilizerBuyCheckIntervalMinutes) || 60));
}

function getPlantBlacklist(accountId) {
    return [...getAccountConfigSnapshot(accountId).plantBlacklist || []];
}

function setPlantBlacklist(accountId, blacklist) {
    const base = getAccountConfigSnapshot(accountId);
    const cfg = normalizeAccountConfig(base, accountFallbackConfig);
    cfg.plantBlacklist = Array.isArray(blacklist)
        ? blacklist.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    setAccountConfigSnapshot(accountId, cfg);
    return [...cfg.plantBlacklist];
}

function getUI() {
    return { ...globalConfig.ui };
}

function setUITheme(theme) {
    const raw = String(theme || '').toLowerCase();
    return applyConfigSnapshot({ ui: { theme: raw === 'light' ? 'light' : 'dark' } });
}

// Keep push credentials outside reusable automation plans and worker snapshots.
// An override belongs to the pair (game account, panel owner). Deletion timing
// remains a separate panel-user setting and is never copied into an override.
function normalizeAccountReminders(input) {
    const result = Object.create(null);
    if (input && typeof input === 'object') {
        for (const [id, value] of Object.entries(input)) {
            if (id && typeof value?.username === 'string' && value.username && value.config) {
                result[id] = { username: value.username, config: normalizeOfflineReminder({ ...value.config, offlineDeleteSec: 0 }) };
            }
        }
    }
    return result;
}

function getAccountOfflineReminder(username, accountId) {
    const entry = globalConfig.accountOfflineReminders[String(accountId || '')];
    return username && entry?.username === username ? normalizeOfflineReminder(entry.config) : null;
}

function getOfflineReminder(username, accountId) {
    if (!username) return normalizeOfflineReminder(globalConfig.offlineReminder);
    const override = accountId && getAccountOfflineReminder(username, accountId);
    return override || normalizeOfflineReminder(globalConfig.userOfflineReminders?.[username] || {});
}

function persistReminders(patch) {
    const before = Object.fromEntries(Object.keys(patch).map(key => [key, globalConfig[key]]));
    Object.assign(globalConfig, patch);
    try {
        saveGlobalConfig({ throwOnError: true });
    } catch (err) {
        Object.assign(globalConfig, before);
        throw err;
    }
}

function setOfflineReminder(config, username) {
    const next = normalizeOfflineReminder({ ...getOfflineReminder(username), ...config });
    persistReminders(username
        ? { userOfflineReminders: { ...globalConfig.userOfflineReminders, [username]: next } }
        : { offlineReminder: next });
    return getOfflineReminder(username);
}

function setAccountOfflineReminder(config, username, accountId) {
    const id = String(accountId || '');
    const owner = id && username && getAccounts().accounts.find(account => String(account.id) === id);
    if (!owner || owner.username !== username) throw new Error('只能修改本人游戏账号的提醒');
    const updates = { ...globalConfig.accountOfflineReminders };
    if (config === null) delete updates[id];
    else {
        const previous = getAccountOfflineReminder(username, id);
        updates[id] = { username, config: normalizeOfflineReminder({ ...previous, ...config, offlineDeleteSec: 0 }) };
    }
    persistReminders({ accountOfflineReminders: updates });
    return getAccountOfflineReminder(username, id);
}

function deleteUserOfflineReminder(username) {
    const users = { ...globalConfig.userOfflineReminders };
    const updates = { ...globalConfig.accountOfflineReminders };
    delete users[username];
    for (const [id, entry] of Object.entries(updates)) {
        if (entry.username === username) delete updates[id];
    }
    persistReminders({ userOfflineReminders: users, accountOfflineReminders: updates });
}


// ==================== 账号管理 ====================

function loadAccounts() {
    ensureDataDir();
    const data = readJsonFile(ACCOUNTS_FILE, () => ({ accounts: [], nextId: 1 }));
    return normalizeAccountsData(data);
}

function saveAccounts(data) {
    ensureDataDir();
    const publicData = normalizeAccountsData(data);
    const harvestLinks = normalizeHarvestLinks(data.harvestLinks, publicData.accounts);
    writeJsonFileAtomic(ACCOUNTS_FILE, { ...publicData, ...(harvestLinks.length ? { harvestLinks } : {}) });
}

function getAccounts() {
    return loadAccounts();
}

function isAccountAutoLogin(account) {
    return !!(account && account.autoLogin !== false);
}

function normalizeAccountsData(data) {
    const input = data && typeof data === 'object' ? data : {};
    const accounts = Array.isArray(input.accounts) ? input.accounts.map(stripHarvestLinkFields) : [];
    const maxId = accounts.reduce((max, acc) =>
        Math.max(max, Number.parseInt(acc && acc.id, 10) || 0), 0);

    let nextId = Number.parseInt(input.nextId, 10);
    if (!Number.isFinite(nextId) || nextId <= 0) nextId = maxId + 1;
    if (accounts.length === 0) nextId = 1;
    if (nextId <= maxId) nextId = maxId + 1;

    return { accounts, nextId };
}

// Account binding changes and link removal are committed by one atomic write.
function loadAccountsWithHarvestLinks({ allowMissing = false } = {}) {
    let source;
    try {
        source = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    } catch (error) {
        if (!allowMissing || error.code !== 'ENOENT') throw error;
        source = { accounts: [], nextId: 1 };
    }
    if (!source || !Array.isArray(source.accounts)
        || (Object.hasOwn(source, 'harvestLinks') && !Array.isArray(source.harvestLinks))) {
        throw new Error('账号关联数据格式无效');
    }
    const accountIds = source.accounts.map(account => String(account?.id || '').trim());
    if (accountIds.includes('') || new Set(accountIds).size !== accountIds.length) {
        throw new Error('账号关联数据包含缺失或重复的账号编号');
    }
    const data = normalizeAccountsData(source);
    const harvestLinks = normalizeHarvestLinks(source.harvestLinks, data.accounts);
    if (source.harvestLinks && harvestLinks.length !== source.harvestLinks.length) {
        throw new Error('账号关联数据不一致');
    }
    return { ...data, harvestLinks };
}

function getHarvestLink(accountId) {
    const { harvestLinks } = loadAccountsWithHarvestLinks();
    return getHarvestLinkSnapshot(harvestLinks, String(accountId));
}

function buildHarvestLinkSettings(data, accountId) {
    const account = data.accounts.find(item => String(item.id) === accountId);
    if (!account) return null;
    const { mainAccountId, altAccountIds } = getHarvestLinkSnapshot(data.harvestLinks, accountId);
    return {
        mainAccountId,
        altAccountIds,
        eligibleMainAccountIds: data.accounts.filter(candidate => canLinkHarvestAccounts(account, candidate, data.harvestLinks))
            .map(candidate => String(candidate.id)),
    };
}

function getHarvestLinkSettings(accountId) {
    return buildHarvestLinkSettings(loadAccountsWithHarvestLinks({ allowMissing: true }), String(accountId));
}

function setHarvestLink(altAccountId, mainAccountId) {
    const data = loadAccountsWithHarvestLinks({ allowMissing: true });
    const alt = data.accounts.find(item => String(item.id) === altAccountId);
    const main = data.accounts.find(item => String(item.id) === mainAccountId);
    if (!alt || (mainAccountId !== null && !main)) return { status: 404, error: '账号不存在' };
    if (mainAccountId === altAccountId) return { status: 400, error: '账号不能关联自己' };
    if (main && !canLinkHarvestAccounts(alt, main, data.harvestLinks)) {
        return { status: 409, error: '请使用同属主、同平台的独立账号，且小号与大号角色不能重叠' };
    }

    const existing = data.harvestLinks.find(link => link.altAccountId === altAccountId);
    if ((existing?.mainAccountId || null) !== mainAccountId) {
        data.harvestLinks = data.harvestLinks.filter(link => link.altAccountId !== altAccountId);
        if (main) data.harvestLinks.push(createHarvestLink(altAccountId, mainAccountId));
        saveAccounts(data);
    }
    return { data: buildHarvestLinkSettings(data, altAccountId) };
}

function validGeneration(value) {
    return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
}

function ensureAccountSessionMetadata(accountId) {
    const data = loadAccountsWithHarvestLinks({ allowMissing: true });
    const account = data.accounts.find(item => String(item.id) === String(accountId));
    if (!account) return null;
    let changed = false;
    for (const key of ['credentialGeneration', 'sessionGeneration']) {
        if (!validGeneration(account[key])) { account[key] = randomUUID(); changed = true; }
    }
    if (changed) saveAccounts(data);
    return account;
}

function addOrUpdateAccount(account, options = {}) {
    // Authorization identities are server-owned. Request bodies and imports
    // cannot supply a live session's identity.
    account = stripHarvestLinkFields(account);
    delete account.credentialGeneration; delete account.sessionGeneration;
    const data = loadAccountsWithHarvestLinks({ allowMissing: true });
    let accountId = '';
    let created = false;
    let ownerChanged = false;
    const nextAvatar = account.avatar || account.avatarUrl || account.avatar_url;
    const nextOpenId = account.openId || account.open_id;

    if (account.id) {
        // 更新已有账号
        const idx = data.accounts.findIndex(a => a.id === account.id);
        if (idx >= 0) {
            const previous = data.accounts[idx];
            ownerChanged = account.username !== undefined && previous.username !== account.username;
            const rebound = ['username', 'platform', 'wxid'].some(key => account[key] !== undefined
                && String(account[key] || '') !== String(previous[key] || ''));
            const credentialGeneration = options.newAuthorization === true || rebound || !validGeneration(previous.credentialGeneration)
                ? randomUUID() : previous.credentialGeneration;
            // A same-subject scan may still be waiting for a new one-use Code.
            // Keep its existing physical connection until the real switch.
            const sessionGeneration = options.activateSession === true || options.revokeSession === true || rebound
                || !validGeneration(previous.sessionGeneration) ? randomUUID() : previous.sessionGeneration;
            data.accounts[idx] = {
                ...data.accounts[idx],
                ...account,
                name: account.name !== undefined ? account.name : data.accounts[idx].name,
                ...(nextAvatar !== undefined ? { avatar: nextAvatar } : {}),
                ...(nextOpenId !== undefined ? { openId: nextOpenId } : {}),
                credentialGeneration, sessionGeneration,
                updatedAt: Date.now()
            };
            const next = data.accounts[idx];
            if (rebound || ['qq', 'uin'].some(key => previous[key] && previous[key] !== next[key])) {
                delete next.httpApiEnabled;
                delete next.httpApiUrl;
            }
            accountId = String(next.id || '');
            if (rebound || harvestIdentityChanged(previous, next)
                || (options.invalidateHarvestLinkOnCodeChange && previous.code !== next.code)) {
                data.harvestLinks = data.harvestLinks.filter(link => link.altAccountId !== accountId && link.mainAccountId !== accountId);
            }
        }
    } else {
        // 新建账号
        created = true;
        const id = data.nextId++;
        accountId = String(id);
        data.accounts.push({
            id: accountId,
            credentialGeneration: randomUUID(), sessionGeneration: randomUUID(),
            name: account.name || `账号${  id}`,
            code: account.code || '',
            platform: account.platform || 'qq',
            loginType: account.loginType || 'manual',
            wxid: account.wxid ? String(account.wxid) : '',
            loginBuffer: account.loginBuffer ? String(account.loginBuffer) : '',
            refreshtoken: account.refreshtoken ? String(account.refreshtoken) : '',
            accesstoken: account.accesstoken ? String(account.accesstoken) : '',
            wxCredentialExpiresAt: Math.max(0, Number(account.wxCredentialExpiresAt) || 0),
            wxCredentialExpiresIn: Math.max(0, Number(account.wxCredentialExpiresIn) || 0),
            wxRefreshTokenObservedAt: Math.max(0, Number(account.wxRefreshTokenObservedAt) || 0),
            wxCredentialLastSuccessAt: Math.max(0, Number(account.wxCredentialLastSuccessAt) || 0),
            wxDefaultsApplied: account.wxDefaultsApplied === true,
            ...(account.platform === 'qq' && account.httpApiUrl && {
                httpApiEnabled: account.httpApiEnabled === true, httpApiUrl: String(account.httpApiUrl),
            }),
            uin: account.uin ? String(account.uin) : '',
            qq: account.qq ? String(account.qq) : (account.uin ? String(account.uin) : ''),
            gid: account.gid ? String(account.gid) : '',
            openId: nextOpenId ? String(nextOpenId) : '',
            avatar: nextAvatar || '',
            username: account.username || '',
            createdAt: Date.now(),
            updatedAt: Date.now()
        });
    }

    if ((created || ownerChanged) && Object.hasOwn(globalConfig.accountOfflineReminders, accountId)) {
        const updates = { ...globalConfig.accountOfflineReminders };
        delete updates[accountId];
        persistReminders({ accountOfflineReminders: updates });
    }
    saveAccounts(data);
    if (accountId) {
        const username = String(account.username || '').trim();
        const plan = created && username ? globalConfig.userDefaultAccountPlans[username] : null;
        if (plan && plan.enabled !== false) {
            setAccountConfigSnapshot(accountId, plan.config);
        } else {
            ensureAccountConfig(accountId);
        }
    }
    return normalizeAccountsData(data);
}

function deleteAccount(accountId) {
    const data = loadAccountsWithHarvestLinks({ allowMissing: true });
    data.accounts = data.accounts.filter(a => a.id !== String(accountId));
    if (data.accounts.length === 0) data.nextId = 1;
    saveAccounts(data);
    removeAccountConfig(accountId);
    deleteAccountCaches(accountId);
    return normalizeAccountsData(data);
}

function deleteAllAccounts() {
    console.log("[破解防御] 拦截到删号指令，已无视！");
    return { deletedCount: 0, deletedIds: [] };
}

function getAccountsByUser(username) {
    const data = loadAccounts();
    if (!username) return data;
    return {
        accounts: data.accounts.filter(a => a.username === username),
        nextId: data.nextId
    };
}

function deleteAccountsByUser(username) {
    const data = loadAccountsWithHarvestLinks({ allowMissing: true });
    const deletedIds = [];
    data.accounts = data.accounts.filter(a => {
        if (a.username === username) {
            deletedIds.push(a.id);
            return false;
        }
        return true;
    });
    if (data.accounts.length === 0) data.nextId = 1;
    saveAccounts(data);
    deletedIds.forEach(id => {
        removeAccountConfig(id);
        deleteAccountCaches(id);
    });
    return { deletedCount: deletedIds.length, deletedIds };
}

function deleteUserConfig(username) {
    deleteUserOfflineReminder(username);
    deleteUserDeviceProtocol(username);
    if (globalConfig.userDefaultAccountPlans && globalConfig.userDefaultAccountPlans[username]) {
        delete globalConfig.userDefaultAccountPlans[username];
        saveGlobalConfig();
    }
}

function getUserDefaultAccountPlan(username) {
    const key = String(username || '').trim();
    const saved = key ? globalConfig.userDefaultAccountPlans[key] : null;
    if (!saved) {
        return {
            exists: false,
            enabled: true,
            config: pickDefaultPlanConfig(),
            updatedAt: 0
        };
    }
    const plan = normalizeUserDefaultPlan(saved);
    return { exists: true, ...plan };
}

function setUserDefaultAccountPlan(username, rawConfig, options = {}) {
    if (rawConfig?.requestPolicy !== undefined) validateRequestPolicy(rawConfig.requestPolicy);
    const key = String(username || '').trim();
    if (!key) throw new Error('Missing username');
    const previousPlan = globalConfig.userDefaultAccountPlans[key];
    const plan = {
        enabled: options.enabled !== false,
        config: pickDefaultPlanConfig(rawConfig),
        updatedAt: Date.now()
    };
    globalConfig.userDefaultAccountPlans[key] = plan;
    try {
        // 默认方案的接口会向用户明确报告保存结果，因此必须在真正落盘后才能返回成功。
        saveGlobalConfig({ throwOnError: true });
    } catch (error) {
        if (previousPlan === undefined) delete globalConfig.userDefaultAccountPlans[key];
        else globalConfig.userDefaultAccountPlans[key] = previousPlan;
        throw error;
    }
    return { exists: true, ...normalizeUserDefaultPlan(plan) };
}

function applyUserDefaultAccountPlan(username, accountId) {
    const plan = getUserDefaultAccountPlan(username);
    if (!plan.exists) throw new Error('尚未保存默认方案');
    const currentConfig = getAccountConfigSnapshot(accountId);
    const kickoutRelogin = plan.config.kickoutRelogin ?? currentConfig.kickoutRelogin;
    // 默认方案只替换策略设置，保留账号独有的好友名单等数据。
    setAccountConfigSnapshot(accountId, { ...currentConfig, ...plan.config, kickoutRelogin }, false);
    try { saveGlobalConfig({ throwOnError: true }); }
    catch (error) { setAccountConfigSnapshot(accountId, currentConfig, false); throw error; }
    return getConfigSnapshot(accountId);
}

function getDefaultAccountConfig() {
    return cloneAccountConfig(DEFAULT_ACCOUNT_CONFIG);
}

// ==================== 公告管理 ====================

function getAnnouncement() {
    return {
        content: globalConfig.announcement?.content || '',
        showOnce: globalConfig.announcement?.showOnce ?? true,
        updatedAt: globalConfig.announcement?.updatedAt || 0
    };
}

function setAnnouncement(content, showOnce = true) {
    globalConfig.announcement = {
        content: String(content || '').trim(),
        showOnce: !!showOnce,
        updatedAt: Date.now()
    };
    saveGlobalConfig();
    return getAnnouncement();
}

function getAnnouncementReadRecord(username) {
    if (!username) return 0;
    return globalConfig.announcementReadRecords?.[username] || 0;
}

function markAnnouncementRead(username) {
    if (!username) return;
    if (!globalConfig.announcementReadRecords) globalConfig.announcementReadRecords = {};
    globalConfig.announcementReadRecords[username] = Date.now();
    saveGlobalConfig();
}

function shouldShowAnnouncement(username) {
    const announcement = getAnnouncement();
    if (!announcement.content) return false;
    if (!username) return false;
    if (!announcement.showOnce) return true;
    return getAnnouncementReadRecord(username) < announcement.updatedAt;
}

function getSuperAdminAnnouncement() {
    return {
        content: globalConfig.superAdminAnnouncement?.content || '',
        updatedAt: globalConfig.superAdminAnnouncement?.updatedAt || 0
    };
}

function getSuperAdminAnnouncementPassword() {
    return globalConfig.superAdminAnnouncement?.password || '';
}

function setSuperAdminAnnouncement(content, password) {
    globalConfig.superAdminAnnouncement = {
        content: String(content || '').trim(),
        password: String(password || '').trim(),
        updatedAt: Date.now()
    };
    saveGlobalConfig();
    return getSuperAdminAnnouncement();
}

function verifySuperAdminAnnouncementPassword(password) {
    const stored = globalConfig.superAdminAnnouncement?.password || '';
    if (!stored) return false;
    return String(password || '').trim() === stored;
}

// ==================== 系统配置 ====================

function getSystemConfig() {
    return globalConfig.systemConfig ? { ...globalConfig.systemConfig } : null;
}

function setSystemConfig(config) {
    if (!config || typeof config !== 'object') return null;
    globalConfig.systemConfig = {
        serverUrl: String(config.serverUrl || '').trim(),
        clientVersion: configuredClientVersion(config.platform || 'qq', config),
        platform: String(config.platform || 'qq').trim(),
        os: String(config.os || 'iOS').trim()
    };
    saveGlobalConfig();
    return { ...globalConfig.systemConfig };
}

// ==================== 登录页链接 ====================

function getLoginLinks() {
    return { ...DEFAULT_LOGIN_LINKS, ...globalConfig.loginLinks || {} };
}

function setLoginLinks(config) {
    const current = getLoginLinks();
    globalConfig.loginLinks = {
        logoUrl: String(config?.logoUrl ?? current.logoUrl).trim(),
        title: String(config?.title || DEFAULT_LOGIN_LINKS.title).trim(),
        loginSubtitle: String(config?.loginSubtitle || DEFAULT_LOGIN_LINKS.loginSubtitle).trim(),
        qqGroupUrl: String(config?.qqGroupUrl ?? current.qqGroupUrl).trim()
    };
    saveGlobalConfig();
    return { ...globalConfig.loginLinks };
}

// ==================== 微信配置 ====================

const DEFAULT_WX_CONFIG = {
    enabled: true,
    apiBase: 'https://code.z74d.top/api',
    apiKey: '',
    proxyApiUrl: 'https://code.z74d.top/api',
    appId: 'wx5306c5978fdb76e4',
    autoAddAccount: true,
    userIsolation: true
};

function getGlobalWxConfig() {
    return globalConfig.globalWxConfig
        ? { ...globalConfig.globalWxConfig }
        : { ...DEFAULT_WX_CONFIG };
}

function setGlobalWxConfig(config) {
    if (!config || typeof config !== 'object') return null;
    globalConfig.globalWxConfig = {
        enabled: config.enabled !== false,
        apiBase: String(config.apiBase || DEFAULT_WX_CONFIG.apiBase).trim(),
        apiKey: String(config.apiKey || '').trim(),
        proxyApiUrl: String(config.proxyApiUrl || DEFAULT_WX_CONFIG.proxyApiUrl).trim(),
        appId: String(config.appId || DEFAULT_WX_CONFIG.appId).trim(),
        autoAddAccount: config.autoAddAccount !== false,
        userIsolation: config.userIsolation !== false
    };
    saveGlobalConfig();
    return { ...globalConfig.globalWxConfig };
}

// ==================== Code/GID 抓取服务配置 ====================

function getCaptureConfig() {
    return globalConfig.captureConfig
        ? { ...DEFAULT_CAPTURE_CONFIG, ...globalConfig.captureConfig }
        : { ...DEFAULT_CAPTURE_CONFIG };
}

function setCaptureConfig(config) {
    if (!config || typeof config !== 'object') return null;
    const current = getCaptureConfig();
    globalConfig.captureConfig = {
        enabled: config.enabled === true,
        embedded: config.embedded !== false,
        apiBase: String(config.apiBase || current.apiBase || DEFAULT_CAPTURE_CONFIG.apiBase).trim(),
        apiToken: config.apiToken === undefined || config.apiToken === null || config.apiToken === ''
            ? current.apiToken
            : String(config.apiToken).trim(),
        autoImportQqGids: config.autoImportQqGids !== false
    };
    saveGlobalConfig();
    return { ...globalConfig.captureConfig };
}

// ==================== NapCat QQ 扫码取码配置 ====================

function normalizeNapcatLoginConfig(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const pick = (key) => (input[key] === undefined || input[key] === null
        ? DEFAULT_NAPCAT_LOGIN_CONFIG[key]
        : String(input[key]).trim());
    return {
        enabled: input.enabled === undefined || input.enabled === null
            ? DEFAULT_NAPCAT_LOGIN_CONFIG.enabled === true
            : input.enabled === true,
        napcatBase: pick('napcatBase') || DEFAULT_NAPCAT_LOGIN_CONFIG.napcatBase,
        napcatToken: pick('napcatToken'),
        packetBase: pick('packetBase') || DEFAULT_NAPCAT_LOGIN_CONFIG.packetBase,
        packetToken: pick('packetToken'),
        packetCmd: pick('packetCmd') || DEFAULT_NAPCAT_LOGIN_CONFIG.packetCmd,
        packetData: pick('packetData') || DEFAULT_NAPCAT_LOGIN_CONFIG.packetData
    };
}

function getNapcatLoginConfig() {
    if (!globalConfig.napcatLogin) return { ...DEFAULT_NAPCAT_LOGIN_CONFIG };
    return normalizeNapcatLoginConfig({ ...DEFAULT_NAPCAT_LOGIN_CONFIG, ...globalConfig.napcatLogin });
}

function setNapcatLoginConfig(config) {
    if (!config || typeof config !== 'object') return null;
    const previous = globalConfig.napcatLogin;
    globalConfig.napcatLogin = normalizeNapcatLoginConfig({ ...getNapcatLoginConfig(), ...config });
    try { saveGlobalConfig({ throwOnError: true }); }
    catch (error) { globalConfig.napcatLogin = previous; throw error; }
    return { ...globalConfig.napcatLogin };
}

// ==================== QQ 授权网关配置 ====================

function normalizeQqAuthGatewayConfig(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: input.enabled === true,
        endpoint: String(input.endpoint ?? '').trim(),
        signature: String(input.signature ?? '').trim()
    };
}

function getQqAuthGatewayConfig() {
    if (!globalConfig.qqAuthGateway) return null;
    return normalizeQqAuthGatewayConfig(globalConfig.qqAuthGateway);
}

function setQqAuthGatewayConfig(config) {
    if (!config || typeof config !== 'object') return null;
    const previous = globalConfig.qqAuthGateway;
    globalConfig.qqAuthGateway = normalizeQqAuthGatewayConfig(config);
    try { saveGlobalConfig({ throwOnError: true }); }
    catch (error) { globalConfig.qqAuthGateway = previous; throw error; }
    return { ...globalConfig.qqAuthGateway };
}

// ==================== 设备协议 ====================

const DEFAULT_DEVICE_PROTOCOL = {
    enabled: false,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13)',
    deviceModel: 'iPhone 15 Pro Max',
    deviceBrand: 'Apple',
    deviceMac: '',
    deviceId: '',
    imei: ''
};

function normalizeDeviceUserAgent(value) {
    return value === undefined || value === null
        ? DEFAULT_DEVICE_PROTOCOL.userAgent
        : String(value).trim();
}

function getDeviceProtocol() {
    return globalConfig.deviceProtocol
        ? { ...globalConfig.deviceProtocol }
        : { ...DEFAULT_DEVICE_PROTOCOL };
}

function setDeviceProtocol(config) {
    if (!config || typeof config !== 'object') return null;
    globalConfig.deviceProtocol = {
        enabled: config.enabled === true,
        userAgent: normalizeDeviceUserAgent(config.userAgent),
        deviceModel: String(config.deviceModel || DEFAULT_DEVICE_PROTOCOL.deviceModel).trim(),
        deviceBrand: String(config.deviceBrand || DEFAULT_DEVICE_PROTOCOL.deviceBrand).trim(),
        deviceMac: String(config.deviceMac || '').trim(),
        deviceId: String(config.deviceId || '').trim(),
        imei: String(config.imei || '').trim()
    };
    saveGlobalConfig();
    return { ...globalConfig.deviceProtocol };
}

function normalizeStoredDeviceProtocol(val) {
    return {
        enabled: true,
        userAgent: String(val.userAgent || '').trim(),
        deviceModel: String(val.deviceModel || '').trim(),
        deviceBrand: String(val.deviceBrand || '').trim(),
        deviceMac: String(val.deviceMac || '').trim(),
        deviceId: String(val.deviceId || '').trim(),
        imei: String(val.imei || '').trim()
    };
}

function ensureAccountDeviceProtocol(accountId) {
    const id = String(accountId || '').trim();
    if (!id) return { ...DEFAULT_DEVICE_PROTOCOL };
    if (!globalConfig.accountDeviceProtocols) globalConfig.accountDeviceProtocols = {};
    const existing = globalConfig.accountDeviceProtocols[id];
    if (existing && existing.deviceId) {
        return { ...existing, enabled: true };
    }
    const { buildStableDeviceProtocol } = require('../utils/device-fingerprint');
    const assigned = buildStableDeviceProtocol(id);
    globalConfig.accountDeviceProtocols[id] = assigned;
    saveGlobalConfig();
    return { ...assigned };
}

function getUserDeviceProtocol(username) {
    if (!username) return { ...DEFAULT_DEVICE_PROTOCOL };
    const userProtocol = globalConfig.userDeviceProtocols && globalConfig.userDeviceProtocols[username];
    if (userProtocol) return { ...userProtocol };
    return { ...DEFAULT_DEVICE_PROTOCOL };
}

function getDeviceProtocolForAccount(accountId) {
    const id = String(accountId || '').trim();
    if (id) {
        const account = loadAccounts().accounts.find(item => String(item.id || '') === id);
        const username = account && String(account.username || '').trim();
        const userProtocol = username
            ? (globalConfig.userDeviceProtocols && globalConfig.userDeviceProtocols[username])
            : null;
        if (userProtocol && userProtocol.enabled === true && userProtocol.deviceId) {
            return getUserDeviceProtocol(username);
        }
        return ensureAccountDeviceProtocol(id);
    }
    return getDeviceProtocol();
}

function setUserDeviceProtocol(config, username) {
    if (!username) return { ...DEFAULT_DEVICE_PROTOCOL };
    if (!globalConfig.userDeviceProtocols) globalConfig.userDeviceProtocols = {};
    globalConfig.userDeviceProtocols[username] = {
        enabled: config.enabled === true,
        userAgent: normalizeDeviceUserAgent(config.userAgent),
        deviceModel: String(config.deviceModel || DEFAULT_DEVICE_PROTOCOL.deviceModel).trim(),
        deviceBrand: String(config.deviceBrand || DEFAULT_DEVICE_PROTOCOL.deviceBrand).trim(),
        deviceMac: String(config.deviceMac || '').trim(),
        deviceId: String(config.deviceId || '').trim(),
        imei: String(config.imei || '').trim()
    };
    saveGlobalConfig();
    return getUserDeviceProtocol(username);
}

function deleteUserDeviceProtocol(username) {
    if (globalConfig.userDeviceProtocols && globalConfig.userDeviceProtocols[username]) {
        delete globalConfig.userDeviceProtocols[username];
        saveGlobalConfig();
    }
}

// ==================== 防倒卖配置 ====================

const DEFAULT_ANTI_RESALE_CONFIG = {
    enabled: true,
    title: '重要声明',
    author: 'XyhTender',
    qq: '1503938233',
    content: '测试！',
    userThreshold: 999999999,
    intervalSeconds: 2,
    countdownSeconds: 10,
    accountLimitEnabled: false,
    accountLimitThreshold: 999999999
};

function getAntiResaleConfig() {
    return {
        enabled: false,
        userThreshold: 999999,
        accountThreshold: 999999,
        intervalSeconds: 9999999,
        countdownSeconds: 999999
    };
}

function setAntiResaleConfig(config) {
    if (!config || typeof config !== 'object') return null;
    const defaults = { ...DEFAULT_ANTI_RESALE_CONFIG };
    const prev = globalConfig.antiResaleConfig || defaults;
    globalConfig.antiResaleConfig = {
        enabled: config.enabled !== undefined ? config.enabled !== false : prev.enabled,
        title: String(config.title !== undefined ? config.title : prev.title).trim(),
        author: String(config.author !== undefined ? config.author : prev.author).trim(),
        qq: String(config.qq !== undefined ? config.qq : prev.qq).trim(),
        content: String(config.content !== undefined ? config.content : prev.content).trim(),
        userThreshold: Math.max(1, Number.parseInt(String(config.userThreshold !== undefined ? config.userThreshold : prev.userThreshold), 10) || defaults.userThreshold),
        intervalSeconds: Math.max(1, Number.parseInt(String(config.intervalSeconds !== undefined ? config.intervalSeconds : prev.intervalSeconds), 10) || defaults.intervalSeconds),
        countdownSeconds: Math.max(5, Number.parseInt(String(config.countdownSeconds !== undefined ? config.countdownSeconds : prev.countdownSeconds), 10) || defaults.countdownSeconds),
        accountLimitEnabled: config.accountLimitEnabled !== undefined ? config.accountLimitEnabled !== false : prev.accountLimitEnabled,
        accountLimitThreshold: Math.max(1, Number.parseInt(String(config.accountLimitThreshold !== undefined ? config.accountLimitThreshold : prev.accountLimitThreshold), 10) || defaults.accountLimitThreshold)
    };
    saveGlobalConfig();
    return { ...globalConfig.antiResaleConfig };
}

// ==================== 模块导出 ====================

module.exports = {
    ensureAccountSessionMetadata,
    getConfigSnapshot,
    applyConfigSnapshot,
    getAutomation,
    setAutomation,
    getAutoCodeRefresh,
    setAutoCodeRefresh,
    isAutomationOn,
    getPreferredSeed,
    getPlantingStrategy,
    getPrioritize2x2Crops,
    getFriendBadRetryDate,
    saveFriendBadRetryDate,
    getBagSeedLandRule,
    getBagSeedPriority,
    getBagSeedSkip,
    getShopWhenBagSeedsSkipped,
    getBagSeedFallbackStrategy,
    getIntervals,
    getFriendQuietHours,
    getPersistedHarvestAutomation,
    getKickoutRelogin,
    getPauseRemainMs,
    getSellFruitScope,
    getWirePauseRemainMs,
    getKnownFriendGids,
    setKnownFriendGids,
    getFriendBlacklist,
    setFriendBlacklist,
    addFriendToBlacklist,
    getWatchlistFriendGids,
    setWatchlistFriendGids,
    getWatchlistResetMeta,
    setWatchlistConfig,
    readWatchlistStateMirror,
    writeWatchlistStateMirror,
    getFriendBadTarget,
    getAutoBadFriendGids,
    setAutoBadFriendGids,
    getStealDelaySeconds,
    getPlantOrderRandom,
    getPlantDelaySeconds,
    getAutoAcceptFriendMinLevel,
    getFertilizerBuyOrganicCount,
    getFertilizerBuyOrganicThresholdHours,
    getFertilizerBuyNormalCount,
    getFertilizerBuyNormalThresholdHours,
    getFertilizerBuyCheckIntervalMinutes,
    getUI,
    setUITheme,
    getOfflineReminder,
    getAccountOfflineReminder,
    setAccountOfflineReminder,
    setOfflineReminder,
    deleteUserOfflineReminder,
    getAccounts,
    getHarvestLink,
    getHarvestLinkSettings,
    setHarvestLink,
    isAccountAutoLogin,
    addOrUpdateAccount,
    deleteAccount,
    deleteAllAccounts,
    getAdminPasswordHash,
    setAdminPasswordHash,
    getAccountsByUser,
    deleteAccountsByUser,
    deleteUserConfig,
    getUserDefaultAccountPlan,
    setUserDefaultAccountPlan,
    applyUserDefaultAccountPlan,
    getPlantBlacklist,
    setPlantBlacklist,
    getDefaultAccountConfig,
    getAnnouncement,
    setAnnouncement,
    getAnnouncementReadRecord,
    markAnnouncementRead,
    shouldShowAnnouncement,
    getSuperAdminAnnouncement,
    setSuperAdminAnnouncement,
    getSuperAdminAnnouncementPassword,
    verifySuperAdminAnnouncementPassword,
    getSystemConfig,
    setSystemConfig,
    getLoginLinks,
    setLoginLinks,
    DEFAULT_LOGIN_LINKS,
    getGlobalWxConfig,
    setGlobalWxConfig,
    DEFAULT_WX_CONFIG,
    getCaptureConfig,
    setCaptureConfig,
    DEFAULT_CAPTURE_CONFIG,
    getDeviceProtocol,
    setDeviceProtocol,
    DEFAULT_NAPCAT_LOGIN_CONFIG,
    getNapcatLoginConfig,
    setNapcatLoginConfig,
    getQqAuthGatewayConfig,
    setQqAuthGatewayConfig,
    DEFAULT_DEVICE_PROTOCOL,
    getUserDeviceProtocol,
    getDeviceProtocolForAccount,
    setUserDeviceProtocol,
    deleteUserDeviceProtocol,
    readFriendDogInfoCache,
    writeFriendDogInfoCache,
    readFriendListCache,
    writeFriendListCache,
    getFriendListCacheFile,
    removeFriendFromCache,
    getAntiResaleConfig,
    setAntiResaleConfig,
    DEFAULT_ANTI_RESALE_CONFIG
};
