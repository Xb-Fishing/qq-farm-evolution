const EventEmitter = require('node:events');
const { randomUUID } = require('node:crypto');
const { runtimeConfigEvents } = require('../config/config');
const { validClientVersion } = require('./client-runtime-version');
const { createModuleLogger } = require('../services/logger');
const { getTodayKey, loadPersistedStats } = require('../services/stats');
const { createRuntimeLogHistory } = require('./runtime-log-history');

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

// ==================== 运行时状态工厂 ====================

function createRuntimeState(deps) {
    const {
        store,
        operationKeys = []
    } = deps;

    const workers = {};
    const globalLogs = [];
    const accountLogs = [];
    const logHistory = createRuntimeLogHistory({ globalLogs, accountLogs });
    const runtimeEvents = new EventEmitter();

    let configRevision = Date.now();
    const clientVersionIssuer = randomUUID();
    let clientVersionRevision = 0;
    let lastClientVersion;
    const moduleLogger = createModuleLogger('runtime');

    function appendRuntimeLog(entry) {
        entry._searchText = `${entry.msg || ''} ${entry.tag || ''} ${JSON.stringify(entry.meta || {})}`.toLowerCase();
        globalLogs.push(entry);
        if (globalLogs.length > 2000) globalLogs.shift();
        logHistory.recordRuntime(entry);
    }

    /** 递增配置版本号 */
    function nextConfigRevision() {
        configRevision += 1;
        return configRevision;
    }

    let stopClientVersionListener = null;
    function stopClientRuntimeVersionSync() { stopClientVersionListener?.(); stopClientVersionListener = null; }
    function startClientRuntimeVersionSync(broadcast) {
        stopClientRuntimeVersionSync();
        if (!runtimeConfigEvents || typeof broadcast !== 'function') return;
        const changed = () => { nextConfigRevision(); broadcast(); };
        runtimeConfigEvents.on('clientVersionConfigured', changed);
        stopClientVersionListener = () => runtimeConfigEvents.off('clientVersionConfigured', changed);
    }

    /** 为指定账号构建配置快照 */
    function buildConfigSnapshotForAccount(accountId) {
        const account = store.getAccounts?.()?.accounts?.find(item => String(item.id) === String(accountId));
        const clientVersion = require('./client-runtime-version').configuredClientVersion(account?.platform || 'qq', store.getSystemConfig?.());
        if (validClientVersion(clientVersion) && clientVersion !== lastClientVersion) { lastClientVersion = clientVersion; clientVersionRevision++; }
        const clientRuntime = account && validClientVersion(clientVersion) ? {
            schema: 1, accountId: String(accountId), platform: account.platform || 'qq', clientVersion,
            issuer: clientVersionIssuer, revision: clientVersionRevision,
        } : null;
        const config = store.getConfigSnapshot(accountId);
        return {
            ...(clientRuntime ? { __clientRuntime: clientRuntime } : {}),
            automation: store.getAutomation(accountId),
            requestPolicy: config.requestPolicy,
            stealDelaySeconds: config.stealDelaySeconds,
            bagSeedSkip: config.bagSeedSkip,
            shopWhenBagSeedsSkipped: config.shopWhenBagSeedsSkipped,
            plantingStrategy: store.getPlantingStrategy(accountId),
            preferredSeedId: store.getPreferredSeed(accountId),
            prioritize2x2Crops: store.getPrioritize2x2Crops(accountId),
            intervals: store.getIntervals(accountId),
            friendQuietHours: store.getFriendQuietHours(accountId),
            friendBadTarget: config.friendBadTarget,
            friendBlacklist: store.getFriendBlacklist(accountId),
            watchlistFriendGids: store.getWatchlistFriendGids(accountId),
            watchlistResetMeta: store.getWatchlistResetMeta
                ? store.getWatchlistResetMeta(accountId)
                : null,
            autoBadFriendGids: store.getAutoBadFriendGids
                ? store.getAutoBadFriendGids(accountId)
                : [],
            plantBlacklist: store.getPlantBlacklist(accountId),
            knownFriendGids: store.getKnownFriendGids(accountId),
            bagSeedLandRule: store.getBagSeedLandRule(accountId),
            bagSeedPriority: store.getBagSeedPriority(accountId),
            bagSeedFallbackStrategy: store.getBagSeedFallbackStrategy(accountId),
            autoAcceptFriendMinLevel: store.getAutoAcceptFriendMinLevel(accountId),
            __revision: configRevision
        };
    }

    /** 记录全局日志 */
    function log(tag, msg, meta = {}) {
        const time = formatLocalDateTime24(new Date());
        const level = tag === '错误' ? 'error' : 'info';
        moduleLogger[level](msg, { tag, ...meta });

        const module = tag === '系统' || tag === '错误' ? 'system' : '';
        const accountId = meta && meta.accountId ? String(meta.accountId) : '';
        const accountName = meta && meta.accountName ? String(meta.accountName) : '';
        const entry = {
            time,
            tag,
            msg,
            meta: {
                ...(module ? { module } : {}),
                ...meta
            },
            ts: Date.now(),
            ...meta,
            ...(accountId ? { accountId } : {}),
            ...(accountName ? { accountName } : {})
        };
        entry._searchText = (`${entry.msg || ''  } ${  entry.tag || ''  } ${  JSON.stringify(entry.meta || {})}`).toLowerCase();

        appendRuntimeLog(entry);
        runtimeEvents.emit('log', entry);
    }

    /** 记录账号操作日志 */
    function addAccountLog(action, msg, accountId = '', accountName = '', meta = {}) {
        const entry = {
            time: formatLocalDateTime24(new Date()),
            ts: Date.now(),
            action,
            msg,
            accountId: accountId ? String(accountId) : '',
            accountName: accountName || '',
            ...meta
        };
        accountLogs.push(entry);
        if (accountLogs.length > 2000) accountLogs.shift();
        logHistory.recordAccount(entry);
        runtimeEvents.emit('account_log', entry);
    }

    /** 标准化状态数据供面板使用 */
    function normalizeStatusForPanel(rawStatus, accountId, accountName) {
        const status = rawStatus && typeof rawStatus === 'object' ? rawStatus : {};
        const operations = status.operations && typeof status.operations === 'object'
            ? { ...status.operations }
            : {};

        for (const key of operationKeys) {
            if (operations[key] === undefined || operations[key] === null || Number.isNaN(Number(operations[key]))) {
                operations[key] = 0;
            } else {
                operations[key] = Number(operations[key]);
            }
        }

        const result = { ...status };
        result.accountId = accountId;
        result.accountName = accountName;
        result.operations = operations;
        return result;
    }

    /** 构建默认空状态 */
    function buildEmptyOperations() {
        const ops = {};
        for (const key of operationKeys) ops[key] = 0;
        return ops;
    }

    /** 构建默认状态 */
    function buildDefaultStatus(accountId) {
        const aid = String(accountId || '');
        const ops = buildEmptyOperations();
        let totalSteal = 0;

        if (aid) {
            const persisted = loadPersistedStats(aid);
            const todayKey = getTodayKey();
            if (persisted) {
                if (persisted.date === todayKey && persisted.operations) {
                    for (const key of operationKeys) {
                        if (persisted.operations[key] !== undefined) {
                            ops[key] = Number(persisted.operations[key]) || 0;
                        }
                    }
                }
                if (typeof persisted.totalSteal === 'number') {
                    totalSteal = persisted.totalSteal;
                }
            }
        }

        return {
            connection: { connected: false },
            status: { name: '', level: 0, gold: 0, exp: 0, platform: 'qq' },
            uptime: 0,
            operations: ops,
            totalSteal,
            sessionExpGained: 0,
            sessionGoldGained: 0,
            sessionCouponGained: 0,
            lastExpGain: 0,
            lastGoldGain: 0,
            limits: {},
            wsError: null,
            automation: store.getAutomation(aid),
            preferredSeed: store.getPreferredSeed(aid),
            expProgress: { current: 0, needed: 0, level: 0 },
            configRevision,
            accountId: aid
        };
    }

    /** 过滤日志列表 */
    function filterLogs(logList, filter = {}) {
        const keyword = String(filter.keyword || '').trim().toLowerCase();
        const keywords = keyword ? keyword.split(/\s+/).filter(Boolean) : [];
        const tagFilter = String(filter.tag || '').trim();
        const moduleFilter = String(filter.module || '').trim();
        // 支持逗号分隔多个事件名（同一动作在不同代码路径可能用中英文两种事件名）
        const eventSet = String(filter.event || '').trim()
            ? new Set(String(filter.event).split(',').map(s => s.trim()).filter(Boolean))
            : null;
        const isWarn = filter.isWarn;
        const timeFrom = filter.timeFrom ? Date.parse(String(filter.timeFrom)) : Number.NaN;
        const timeTo = filter.timeTo ? Date.parse(String(filter.timeTo)) : Number.NaN;

        return (logList || []).filter(entry => {
            const ts = Number(entry && entry.ts) || Date.parse(String(entry && entry.time || ''));
            if (Number.isFinite(timeFrom) && Number.isFinite(ts) && ts < timeFrom) return false;
            if (Number.isFinite(timeTo) && Number.isFinite(ts) && ts > timeTo) return false;

            if (tagFilter && String(entry.tag || '') !== tagFilter) return false;

            if (moduleFilter) {
                const entryModule = String((entry.meta || {}).module || '');
                if (moduleFilter === 'system') {
                    const isSystem = String(entry.tag || '') === '系统' || String(entry.tag || '') === '错误';
                    if (entryModule !== 'system' && !isSystem) return false;
                } else {
                    if (entryModule !== moduleFilter) return false;
                }
            }

            if (eventSet && !eventSet.has(String((entry.meta || {}).event || ''))) return false;

            if (isWarn !== undefined && isWarn !== null && String(isWarn) !== '') {
                const targetIsWarn = String(isWarn) === '1' || String(isWarn).toLowerCase() === 'true';
                if (!!entry.isWarn !== targetIsWarn) return false;
            }

            if (keywords.length > 0) {
                const searchText = String(entry._searchText || `${entry.msg || ''  } ${  entry.tag || ''}`).toLowerCase();
                for (const kw of keywords) {
                    if (!searchText.includes(kw)) return false;
                }
            }

            return true;
        });
    }

    return {
        workers,
        globalLogs,
        accountLogs,
        appendRuntimeLog,
        persistLogHistory: logHistory.snapshot,
        runtimeEvents,
        nextConfigRevision,
        buildConfigSnapshotForAccount,
        startClientRuntimeVersionSync,
        stopClientRuntimeVersionSync,
        log,
        addAccountLog,
        normalizeStatusForPanel,
        buildDefaultStatus,
        filterLogs
    };
}

module.exports = { createRuntimeState };
