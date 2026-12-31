const {
    findAccountByRef,
    normalizeAccountRef,
    resolveAccountId: resolveAccountIdByList
} = require('../services/account-resolver');
const { getSchedulerRegistrySnapshot } = require('../services/scheduler');
const { bindingIdentity } = require('./session-registry');

/**
 * 创建数据提供器 —— 封装对 Worker 的 API 调用，供 Admin Server 使用
 */
function createDataProvider(deps) {
    const {
        workers,
        globalLogs,
        accountLogs,
        store,
        getAccounts,
        callWorkerApi,
        buildDefaultStatus,
        normalizeStatusForPanel,
        filterLogs,
        nextConfigRevision,
        broadcastConfigToWorkers,
        startWorker,
        stopWorker,
        restartWorker,
        scheduleAutoCodeRefresh,
        stopAutoCodeRefresh,
        refreshAccountCode,
        scheduleRescanRecovery,
        needsWxRescan
    } = deps;

    const pendingStarts = new Set();

    function canCleanStoppedAccount(account, recovery) {
        const id = String(account.id);
        return !workers[id] && !pendingStarts.has(id) && !recovery
            && !deps.hasCodeRefresh?.(id) && deps.canCleanStoppedAccount?.(account) === true;
    }

    function reconcileRecoverySettings(id, refreshChanged) {
        const current = refreshChanged && findAccount(id);
        if (current?.platform === 'wx' && current.wxDefaultsApplied !== true) {
            store.addOrUpdateAccount({ id, wxDefaultsApplied: true });
        }
        deps.updateRecoverySettings?.(id);
    }

    /** 获取账号列表 */
    function getAllAccountList() {
        const data = getAccounts();
        return Array.isArray(data.accounts) ? data.accounts : [];
    }

    /** 解析账号引用（account-ref / accountId） */
    function resolveAccountId(ref) {
        const normalized = normalizeAccountRef(ref);
        if (!normalized) return '';
        const id = resolveAccountIdByList(getAllAccountList(), normalized);
        return id || normalized;
    }

    /** 根据引用查找账号 */
    function findAccount(ref) {
        return findAccountByRef(getAllAccountList(), ref);
    }

    const connectionRecoveryGeneration = new Map();
    function invalidateConnectionRecovery(id) {
        connectionRecoveryGeneration.set(id, (connectionRecoveryGeneration.get(id) || 0) + 1);
    }

    function enableAccountAutoLogin(accountId) {
        store.addOrUpdateAccount({ id: accountId, autoLogin: true });
        if (typeof scheduleAutoCodeRefresh === 'function') scheduleAutoCodeRefresh(accountId);
    }

    // 超时配置
    const FRIEND_TIMEOUT = { _timeoutMs: 180000 };       // 3分钟
    const SYNC_TIMEOUT = { _timeoutMs: 180000 };          // 3分钟
    const DOG_INFO_TIMEOUT = { _timeoutMs: 600000 };     // 10分钟
    function submitMysteryAction(ref, method, quote) {
        // 与 Worker 管理器默认的 10 秒预算一致，迟到的核价不得再触发写入。
        const timeout = 10000;
        return callWorkerApi(resolveAccountId(ref), method, quote, Date.now() + timeout, { _timeoutMs: timeout });
    }
    const panelWorkerIds = new WeakMap();
    let panelWorkerSequence = 0;

    function persistClearedLogs(previousRuntime, previousAccounts) {
        if (!deps.persistLogHistory) return;
        try { if (deps.persistLogHistory()) return; } catch {}
        globalLogs.splice(0, globalLogs.length, ...previousRuntime);
        accountLogs.splice(0, accountLogs.length, ...previousAccounts);
        throw new Error('日志清除未能保存，请稍后重试');
    }

    return {
        getGamePanelReadScope: (ref) => {
            const id = resolveAccountId(ref); const account = findAccount(id); const worker = workers[id];
            if (!account || !worker || worker.status?.connection?.connected !== true) throw new Error('账号连接状态未知');
            if (!panelWorkerIds.has(worker)) panelWorkerIds.set(worker, ++panelWorkerSequence);
            const facts = worker.process?.sessionFacts;
            if (worker.process?.persistentSession && (facts?.game?.connected !== true || facts?.business?.ready !== true)) throw new Error('账号业务尚未就绪');
            return JSON.stringify([id, bindingIdentity(account), panelWorkerIds.get(worker),
                facts?.host?.hostId || '', facts?.game?.connectionEpoch || '', facts?.game?.loginEpoch || '', facts?.business?.epoch || '']);
        },
        feedDog: (ref, request) => callWorkerApi(resolveAccountId(ref), 'feedDog', request),
        getRareSeedShop: (ref) => callWorkerApi(resolveAccountId(ref), 'getRareSeedShop', { _timeoutMs: 18000 }),
        setRareSeedPolicy: (ref, request) => callWorkerApi(resolveAccountId(ref), 'setRareSeedPolicy', request, { _timeoutMs: 10000 }),
        getFriendItems: (ref) => callWorkerApi(resolveAccountId(ref), 'getFriendItems', { _timeoutMs: 30000 }),
        setFriendItemPolicy: (ref, request) => callWorkerApi(resolveAccountId(ref), 'setFriendItemPolicy', request, { _timeoutMs: 55000 }),
        useFriendItem: (ref, request) => callWorkerApi(resolveAccountId(ref), 'useFriendItem', request, { _timeoutMs: 55000 }),
        getPetTravel: (ref) => callWorkerApi(resolveAccountId(ref), 'getPetTravel', { _timeoutMs: 30000 }),
        getPetDiaries: (ref, query = {}) => callWorkerApi(resolveAccountId(ref), 'getPetDiaries', query, { _timeoutMs: 18000 }),
        getTravelFriends: (ref) => callWorkerApi(resolveAccountId(ref), 'getTravelFriends', { _timeoutMs: 55000 }),
        getTravelCards: (ref, query = {}) => callWorkerApi(resolveAccountId(ref), 'getTravelCards', query, { _timeoutMs: 80000 }),
        setPetTravelPolicy: (ref, request) => callWorkerApi(resolveAccountId(ref), 'setPetTravelPolicy', request, { _timeoutMs: 10000 }),
        runPetTravelAction: (ref, request) => callWorkerApi(resolveAccountId(ref), 'runPetTravelAction', request, { _timeoutMs: 100000 }),
        getSnowyWishPanel: (ref) => callWorkerApi(resolveAccountId(ref), 'getSnowyWishPanel', { _timeoutMs: 55000 }),
        setSnowyWishPolicy: (ref, request) => callWorkerApi(resolveAccountId(ref), 'setSnowyWishPolicy', request, { _timeoutMs: 55000 }),
        runSnowyWishAction: (ref, request) => callWorkerApi(resolveAccountId(ref), 'runSnowyWishAction', request, { _timeoutMs: 100000 }),
        getDogReadPanel: (ref) => callWorkerApi(resolveAccountId(ref), 'getDogReadPanel'),
        getCollectionReadPanel: (ref) => callWorkerApi(resolveAccountId(ref), 'getCollectionReadPanel'),
        prepareWxRestart: deps.prepareWxRestart,
        validateWxRestart: deps.validateWxRestart,
        cancelWxRestart: deps.cancelWxRestart,
        /** 获取账号运行状态 */
        getStatus: (ref) => {
            const id = resolveAccountId(ref);
            if (!id) return buildDefaultStatus('');

            const worker = workers[id];
            if (!worker || !worker.status) return worker?.process?.persistentSession
                ? { ...buildDefaultStatus(id), connection: { connected: undefined, state: 'unknown' } } : buildDefaultStatus(id);

            return {
                ...buildDefaultStatus(id),
                ...normalizeStatusForPanel(worker.status, id, worker.name),
                sessionUpgrade: worker.process?.persistentSession ? {
                    requiresRescan: worker.process.sessionFacts?.game?.requestPolicy?.supported !== true,
                    requestPolicy: worker.process.sessionFacts?.game?.requestPolicy || null,
                } : null,
                wsError: worker.wsError || null
            };
        },

        /** 获取日志 */
        getLogs: (ref, opts) => {
            const options = typeof opts === 'object' && opts ? opts : { limit: opts };
            const limit = Math.max(100, Number(options.limit) || 200);

            const normalized = normalizeAccountRef(ref);
            const id = resolveAccountId(ref);

            if (!normalized || normalized === 'all') {
                return filterLogs(globalLogs, options).slice(-limit);
            }

            if (!id) return [];

            const accountIdStr = String(id || '');
            return filterLogs(
                globalLogs.filter(e => String(e.accountId || '') === accountIdStr),
                options
            ).slice(-limit);
        },

        /** 获取账号操作日志 */
        getAccountLogs: (limit) => accountLogs.slice(-limit).reverse(),

        /** 清空日志 */
        clearLogs: (ref) => {
            const normalized = normalizeAccountRef(ref);
            const id = resolveAccountId(ref);
            const previousRuntime = globalLogs.slice();
            const previousAccounts = accountLogs.slice();

            if (!normalized || normalized === 'all') {
                const clearedRuntimeLogs = globalLogs.length;
                const clearedAccountLogs = accountLogs.length;
                globalLogs.length = 0;
                accountLogs.length = 0;
                persistClearedLogs(previousRuntime, previousAccounts);
                return {
                    cleared: 'all',
                    clearedRuntimeLogs,
                    clearedAccountLogs
                };
            }

            const result = {
                cleared: 0,
                clearedRuntimeLogs: 0,
                clearedAccountLogs: 0
            };
            if (!id) return result;

            const idStr = String(id || '');
            const runtimeLogsBefore = globalLogs.length;
            for (let i = globalLogs.length - 1; i >= 0; i--) {
                if (String(globalLogs[i].accountId || '') === idStr) {
                    globalLogs.splice(i, 1);
                }
            }
            const accountLogsBefore = accountLogs.length;
            for (let i = accountLogs.length - 1; i >= 0; i--) {
                if (String(accountLogs[i].accountId || accountLogs[i].id || '') === idStr) {
                    accountLogs.splice(i, 1);
                }
            }

            result.clearedRuntimeLogs = runtimeLogsBefore - globalLogs.length;
            result.clearedAccountLogs = accountLogsBefore - accountLogs.length;
            result.cleared = result.clearedRuntimeLogs + result.clearedAccountLogs;
            persistClearedLogs(previousRuntime, previousAccounts);
            return { ...result, accountId: id };
        },

        // ========== Farm API ==========
        getLands: (ref, cachedOnly) => cachedOnly === true
            ? callWorkerApi(resolveAccountId(ref), 'getLands', true)
            : callWorkerApi(resolveAccountId(ref), 'getLands'),
        getSeeds: (ref) => callWorkerApi(resolveAccountId(ref), 'getSeeds'),
        getBag: (ref) => callWorkerApi(resolveAccountId(ref), 'getBag'),
        getBagSeeds: (ref) => callWorkerApi(resolveAccountId(ref), 'getBagSeeds'),
        getDailyEvents: (ref) => callWorkerApi(resolveAccountId(ref), 'getDailyEvents'),
        clearBreaker: (ref) => callWorkerApi(resolveAccountId(ref), 'clearBreaker'),
        getDogSkillGiftStatus: (ref) => callWorkerApi(resolveAccountId(ref), 'getDogSkillGiftStatus'),
        claimDogSkillGifts: (ref) => callWorkerApi(resolveAccountId(ref), 'claimDogSkillGifts'),
        refreshScheduledRipen: (ref) => {
            const id = resolveAccountId(ref);
            return id && workers[id] ? callWorkerApi(id, 'refreshScheduledRipen') : null;
        },
        doFarmOp: (ref, op) => callWorkerApi(resolveAccountId(ref), 'doFarmOp', op),
        buyFertilizer: (ref, type, count) => callWorkerApi(resolveAccountId(ref), 'buyFertilizer', type, count),
        checkAndBuyFertilizer: (ref, opts) => callWorkerApi(resolveAccountId(ref), 'checkAndBuyFertilizer', opts),
        fertilizeLand: (ref, landId, fertilizerType = 'organic') => callWorkerApi(resolveAccountId(ref), 'fertilizeLand', landId, fertilizerType),
        removePlant: (ref, landId) => callWorkerApi(resolveAccountId(ref), 'removePlant', landId),
        removeAllPlants: (ref) => callWorkerApi(resolveAccountId(ref), 'removeAllPlants'),
        getShopInfo: (ref, shopId) => callWorkerApi(resolveAccountId(ref), 'getShopInfo', shopId),
        // 面板手动购买：携带 confirmed 报价快照走唯一写守护（对象载荷）；
        // 旧图鉴链路的 (goodsId, num, price) 三元组继续原样透传。
        buyGoods: (ref, shopId, goodsId, count) => {
            if (shopId && typeof shopId === 'object' && !Array.isArray(shopId)) {
                return callWorkerApi(resolveAccountId(ref), 'buyGoods', shopId);
            }
            return callWorkerApi(resolveAccountId(ref), 'buyGoods', shopId, goodsId, count);
        },
        doAnalytics: async (ref, sort) => {
            const id = resolveAccountId(ref);
            const worker = workers[id];
            if (!worker) return null;
            const timeout = { _timeoutMs: 2500 };
            const summary = await callWorkerApi(id, 'getAnalytics', sort, { withQuoteRevision: true }, timeout);
            if (workers[id] !== worker || !Array.isArray(summary?.data)) return null;
            if (summary.quoteRevision === null) return summary.data;
            if (!Number.isSafeInteger(summary.quoteRevision) || summary.quoteRevision <= 0) return null;
            // Fork and thread Workers can reconnect without replacing the process.
            // Confirm that the local quote survived until the panel read completed.
            const current = await callWorkerApi(id, 'getAnalytics', sort, { checkQuoteRevision: summary.quoteRevision }, timeout);
            return workers[id] === worker && current === true ? summary.data : null;
        },

        // ========== Friend API ==========
        getFriends: (ref, force = false) => callWorkerApi(resolveAccountId(ref), 'getFriends', force,
            force ? FRIEND_TIMEOUT : undefined),
        syncQqFriends: ref => callWorkerApi(resolveAccountId(ref), 'getFriends', true, 'syncQQ', { _timeoutMs: 110000 }),
        clearFriendsCache: (ref) => callWorkerApi(resolveAccountId(ref), 'clearFriendsCache'),
        // 只读探测：摘要字段在线漂移（gapMs 秒间隔两次全量摘要 diff），超时放宽到 90s。
        probeFriendSummaryDrift: (ref, gapMs = 15_000) => callWorkerApi(
            resolveAccountId(ref), 'probeFriendSummaryDrift', gapMs, 90_000
        ),
        getInteractRecords: (ref) => callWorkerApi(resolveAccountId(ref), 'getInteractRecords'),
        getFriendLands: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'getFriendLands', gid),
        doFriendOp: (ref, gid, op) => callWorkerApi(resolveAccountId(ref), 'doFriendOp', gid, op),
        getFriendDogInfo: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'getFriendDogInfo', gid),
        batchGetFriendDogInfo: (ref, gids) => callWorkerApi(resolveAccountId(ref), 'batchGetFriendDogInfo', gids),
        syncFriendsFromGids: (ref, gids) => callWorkerApi(resolveAccountId(ref), 'syncFriendsFromGids', gids, SYNC_TIMEOUT),
        fetchFriendsDogInfo: (ref) => callWorkerApi(resolveAccountId(ref), 'fetchFriendsDogInfo', DOG_INFO_TIMEOUT),
        delFriend: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'delFriend', gid),

        // ========== 仓库 ==========
        useItem: (ref, itemId, count, uid) => callWorkerApi(resolveAccountId(ref), 'useItem', itemId, count, uid),
        // 面板手动出售（对象载荷 {items, prices, quoteFingerprint, explicitBatch}）
        // 走唯一写守护；旧数组载荷继续原样透传。
        reviewBagSale: (ref, request) => callWorkerApi(resolveAccountId(ref), 'reviewBagSale', request),
        sellItems: (ref, items) => {
            if (items && !Array.isArray(items) && typeof items === 'object') {
                return callWorkerApi(resolveAccountId(ref), 'sellItems', items);
            }
            return callWorkerApi(resolveAccountId(ref), 'sellItems', items);
        },

        // ========== 每日礼包 ==========
        getDailyGifts: (ref) => callWorkerApi(resolveAccountId(ref), 'getDailyGiftOverview'),

        // ========== Mall ==========
        getMallGoods: (ref) => callWorkerApi(resolveAccountId(ref), 'getMallGoods'),
        getMallCatalog: (ref) => callWorkerApi(resolveAccountId(ref), 'getMallCatalog'),
        getMonthCardPanel: (ref) => callWorkerApi(resolveAccountId(ref), 'getMonthCardPanel'),
        buyMallGoods: (ref, order) => callWorkerApi(resolveAccountId(ref), 'buyMallGoods', order),
        getMysteryShop: (ref) => callWorkerApi(resolveAccountId(ref), 'getMysteryShop'),
        buyMysteryShopGoods: (ref, quote) => submitMysteryAction(ref, 'buyMysteryShopGoods', quote),
        abandonMysteryShop: (ref, quote) => submitMysteryAction(ref, 'abandonMysteryShop', quote),

        getRanchFriends: ref => callWorkerApi(resolveAccountId(ref), 'getRanchFriends', { _timeoutMs: 60000 }),
        getRanchFriend: (ref, host, lookup = false) => callWorkerApi(resolveAccountId(ref), 'getRanchFriend', host, lookup, { _timeoutMs: 25000 }),
        getRanchCleanOperation: (ref, id) => callWorkerApi(resolveAccountId(ref), 'getRanchCleanOperation', id),
        getRanchOperation: (ref, id) => callWorkerApi(resolveAccountId(ref), 'getRanchOperation', id),
        reportRanchFriendPanel: ref => callWorkerApi(resolveAccountId(ref), 'reportRanchFriendPanel', { _timeoutMs: 25000 }),
        getRestaurantState: (ref, view, friend) => callWorkerApi(resolveAccountId(ref), 'getRestaurantState', view, friend, { _timeoutMs: 25000 }),
        operateRestaurant: (ref, id) => callWorkerApi(resolveAccountId(ref), 'operateRestaurant', id, { _timeoutMs: 25000 }),
        getRestaurantAutomation: ref => callWorkerApi(resolveAccountId(ref), 'getRestaurantAutomation'),
        setRestaurantAutomation: (ref, body) => callWorkerApi(resolveAccountId(ref), 'setRestaurantAutomation', body),
        getRanchState: (ref, view, shopId) => callWorkerApi(resolveAccountId(ref), 'getRanchState', view, shopId, { _timeoutMs: 25000 }),
        getRanchAutomation: ref => callWorkerApi(resolveAccountId(ref), 'getRanchAutomation'),
        setRanchAutomation: (ref, value) => callWorkerApi(resolveAccountId(ref), 'setRanchAutomation', value),
        prepareRanchAction: (ref, action, input) => callWorkerApi(resolveAccountId(ref), 'prepareRanchAction', action, input, { _timeoutMs: 25000 }),
        operateRanch: (ref, id) => callWorkerApi(resolveAccountId(ref), 'operateRanch', id, { _timeoutMs: 25000 }),
        cancelRanchAction: (ref, id) => callWorkerApi(resolveAccountId(ref), 'cancelRanchAction', id),
        acknowledgeRanch: (ref, id) => callWorkerApi(resolveAccountId(ref), 'acknowledgeRanch', id),

        // ========== Activity ==========
        getActivityDiscoveryList: (ref) => callWorkerApi(resolveAccountId(ref), 'getActivityDiscoveryList'),
        getOfficialAnnouncements: (ref) => callWorkerApi(resolveAccountId(ref), 'getOfficialAnnouncements'),
        // 只读双箱邮件快照与一次有界更新证据采集（Worker 侧 60s 缓存共享）
        getEmailSnapshot: (ref, options) => callWorkerApi(resolveAccountId(ref), 'getEmailSnapshot', options || {}, { _timeoutMs: 30000 }),
        getGameUpdateEvidence: (ref, options) => callWorkerApi(resolveAccountId(ref), 'getGameUpdateEvidence', options || {}, { _timeoutMs: 120000 }),
        getActivityGroupSnapshot: (ref, activityId, uid = '') => callWorkerApi(resolveAccountId(ref), 'getActivityGroupSnapshot', activityId, uid),
        // 奶茶热销中（S4）：默认只读快照 + 显式查询 + 面板手动操作
        getCalendarConnection: ref => callWorkerApi(resolveAccountId(ref), 'getCalendarConnection'),
        getSolarCalendar: (ref, connection) => callWorkerApi(resolveAccountId(ref), 'getSolarCalendar', connection),
        operateSolarCalendar: (ref, action, input, connection) => callWorkerApi(resolveAccountId(ref), 'operateSolarCalendar', action, input, connection),
        // S3 萌宠 / 秋祈良愿 / 快乐不独享已随 S4 轮换下架（2026-10-15 退役）：
        // getBearActivity/getWishActivity/getHappyShareActivity/operatePetDiary/
        // operateSeasonWish 转发与对应 Worker case 一并移除，旧链路不可达。

        // ========== Illustrated ==========
        getIllustratedList: (ref, type, level) => callWorkerApi(resolveAccountId(ref), 'getIllustratedList', type, level),
        claimIllustratedRewards: (ref, type) => callWorkerApi(resolveAccountId(ref), 'claimIllustratedRewards', type),

        // ========== Career ==========
        getCareerInfo: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'getCareerInfo', gid),

        // ========== 配置 ==========
        setAutomation: async (ref, key, value) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            store.setAutomation(key, value, id);
            const rev = nextConfigRevision();
            broadcastConfigToWorkers(id);
            return { automation: store.getAutomation(id), configRevision: rev };
        },

        saveSettings: async (ref, settings) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            const s = settings && typeof settings === 'object' ? settings : {};
            if (s.requestPolicy !== undefined) require('../services/request-policy').validateRequestPolicy(s.requestPolicy);
            const patch = {
                requestPolicy: s.requestPolicy,
                plantingStrategy: s.plantingStrategy !== undefined ? s.plantingStrategy : s.strategy,
                preferredSeedId: s.preferredSeedId !== undefined ? s.preferredSeedId : s.seedId,
                prioritize2x2Crops: s.prioritize2x2Crops,
                intervals: s.intervals,
                friendQuietHours: s.friendQuietHours,
                kickoutRelogin: s.kickoutRelogin,
                autoCodeRefresh: s.autoCodeRefresh,
                stealDelaySeconds: s.stealDelaySeconds,
                plantOrderRandom: s.plantOrderRandom,
                plantDelaySeconds: s.plantDelaySeconds,
                fertilizerBuyOrganicCount: s.fertilizerBuyOrganicCount,
                fertilizerBuyOrganicThresholdHours: s.fertilizerBuyOrganicThresholdHours,
                fertilizerBuyNormalCount: s.fertilizerBuyNormalCount,
                fertilizerBuyNormalThresholdHours: s.fertilizerBuyNormalThresholdHours,
                fertilizerBuyCheckIntervalMinutes: s.fertilizerBuyCheckIntervalMinutes,
                goldenBugKeepCount: s.goldenBugKeepCount,
                goldenBugRoundLimit: s.goldenBugRoundLimit,
                autoAcceptFriendMinLevel: s.autoAcceptFriendMinLevel,
                bagSeedLandRule: s.bagSeedLandRule,
                bagSeedPriority: s.bagSeedPriority,
                bagSeedKnownIds: s.bagSeedKnownIds,
                bagSeedSkip: s.bagSeedSkip,
                shopWhenBagSeedsSkipped: s.shopWhenBagSeedsSkipped,
                bagSeedFallbackStrategy: s.bagSeedFallbackStrategy,
            };
            store.applyConfigSnapshot(patch, { accountId: id });
            const rev = nextConfigRevision();
            broadcastConfigToWorkers(id);
            if (s.autoCodeRefresh !== undefined || s.kickoutRelogin !== undefined) {
                reconcileRecoverySettings(id, s.autoCodeRefresh !== undefined);
            }
            return {
                requestPolicy: store.getConfigSnapshot(id).requestPolicy,
                strategy: store.getPlantingStrategy(id),
                preferredSeed: store.getPreferredSeed(id),
                prioritize2x2Crops: store.getPrioritize2x2Crops(id),
                intervals: store.getIntervals(id),
                friendQuietHours: store.getFriendQuietHours(id),
                kickoutRelogin: store.getKickoutRelogin(id),
                autoCodeRefresh: store.getAutoCodeRefresh(id),
                stealDelaySeconds: store.getStealDelaySeconds(id),
                plantOrderRandom: store.getPlantOrderRandom(id),
                plantDelaySeconds: store.getPlantDelaySeconds(id),
                fertilizerBuyOrganicCount: store.getFertilizerBuyOrganicCount(id),
                fertilizerBuyOrganicThresholdHours: store.getFertilizerBuyOrganicThresholdHours(id),
                fertilizerBuyNormalCount: store.getFertilizerBuyNormalCount(id),
                fertilizerBuyNormalThresholdHours: store.getFertilizerBuyNormalThresholdHours(id),
                fertilizerBuyCheckIntervalMinutes: store.getFertilizerBuyCheckIntervalMinutes(id),
                goldenBugKeepCount: store.getConfigSnapshot(id).goldenBugKeepCount,
                goldenBugRoundLimit: store.getConfigSnapshot(id).goldenBugRoundLimit,
                autoAcceptFriendMinLevel: store.getAutoAcceptFriendMinLevel(id),
                bagSeedLandRule: store.getBagSeedLandRule(id),
                bagSeedPriority: store.getBagSeedPriority(id),
                bagSeedSkip: store.getBagSeedSkip(id),
                shopWhenBagSeedsSkipped: store.getShopWhenBagSeedsSkipped(id),
                bagSeedFallbackStrategy: store.getBagSeedFallbackStrategy(id),
                configRevision: rev
            };
        },

        invalidateAccountCredentialTasks: (ref) => {
            const id = resolveAccountId(ref);
            if (id) invalidateConnectionRecovery(id);
            if (id && typeof deps.invalidateWxCredentialTasks === 'function') deps.invalidateWxCredentialTasks(id);
            else if (id && typeof stopAutoCodeRefresh === 'function') stopAutoCodeRefresh(id);
        },

        saveAutoCodeRefresh: async (ref, config) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            const data = store.setAutoCodeRefresh(id, config || {});
            reconcileRecoverySettings(id, true);
            return { autoCodeRefresh: data };
        },

        recoverAccountConnection: async (ref, options) => {
            const id = resolveAccountId(ref);
            let account = findAccount(id || ref);
            if (!account) return { state: 'missing' };
            if (account.autoLogin === false) {
                if (options?.resumeLogin !== true || account.platform !== 'wx') return { state: 'paused' };
                enableAccountAutoLogin(account.id);
                account = findAccount(id);
                if (account?.autoLogin !== true || account.platform !== 'wx') return { state: 'cancelled' };
            }
            const stamp = value => JSON.stringify([value ? bindingIdentity({ ...value, sessionGeneration: '' }) : '',
                value?.ownerId, value?.userId, value?.uin, value?.openId, value?.credentialGeneration, value?.autoLogin]);
            const captured = stamp(account);
            const sessionGeneration = account.sessionGeneration;
            const generation = connectionRecoveryGeneration.get(id);
            const isLoginCurrent = () => connectionRecoveryGeneration.get(id) === generation
                && stamp(findAccount(id)) === captured;
            const isCurrent = () => isLoginCurrent() && findAccount(id)?.sessionGeneration === sessionGeneration;
            // Replacing a verified offline host rotates the session generation itself.
            const offline = { state: 'offline', connected: false, isCurrent, isLoginCurrent };
            const legacy = workers[id];
            if (legacy && !legacy.process?.persistentSession) {
                const legacyProcess = legacy.process;
                if (legacy.stopping || !legacyProcess || typeof callWorkerApi !== 'function') return { state: 'unknown' };
                let local;
                try { local = await callWorkerApi(id, 'getLocalConnectionState'); }
                catch { return { state: 'unknown' }; }
                if (!isCurrent() || workers[id] !== legacy || legacy.process !== legacyProcess || legacy.stopping)
                    return { state: 'cancelled' };
                if (local?.state === 'online' && local.connected === true) {
                    if (local.businessReady === true) deps.cancelAccountRecovery?.(id);
                    return local.businessReady === true ? { state: 'restored', connected: true, businessReady: true }
                        : { state: 'unhealthy', connected: true };
                }
                if (local?.state === 'offline' && local.connected === false) return offline;
                return { state: 'unknown' };
            }
            if (typeof deps.tryAdoptAccountSession !== 'function') return { state: 'unknown' };
            let result;
            try { result = await deps.tryAdoptAccountSession(account, { connectedOnly: true, isCurrent }); }
            catch { return { state: 'unknown' }; }
            if (!isCurrent()) return { state: 'cancelled' };
            if (result?.state === 'adopted') {
                const facts = result.facts;
                const current = workers[id];
                const live = current?.process?.sessionFacts;
                if (!current || current.stopping || !current.process?.persistentSession
                    || current.process.businessInitialized !== true || !live?.host || !facts?.host)
                    return { state: 'cancelled' };
                const knownFault = current.process.businessFaultEpoch;
                if (live.game?.connected !== true || live.game.terminal === true || live.business?.ready !== true
                    || (knownFault && knownFault === live.business.epoch))
                    return { state: 'unhealthy', connected: live.game?.connected === true };
                const identity = value => JSON.stringify([value.host.hostId, value.host.pid, value.host.starttime,
                    value.game?.connectionEpoch, value.game?.loginEpoch,
                    value.business?.epoch, value.business?.commit, value.business?.sourceFingerprint]);
                if (identity(live) !== identity(facts)) return { state: 'cancelled' };
                if (facts.game?.connected === true && facts.game.terminal !== true && facts.business?.ready === true) {
                    deps.cancelAccountRecovery?.(id);
                    return { state: 'restored', connected: true, businessReady: true };
                }
                return { state: 'unhealthy', connected: live.game?.connected === true };
            }
            if (['absent', 'offline'].includes(result?.state)) return offline;
            return { state: ['disabled', 'cancelled', 'unhealthy'].includes(result?.state) ? result.state : 'unknown',
                ...(result?.facts?.game?.connected === true ? { connected: true } : {}) };
        },

        refreshAccountCode: async (ref, reason, options) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            if (typeof refreshAccountCode !== 'function') throw new Error('自动刷新服务不可用');
            if (reason === 'manual_relogin' && options?.isCurrent?.() !== false
                && findAccount(id)?.platform === 'wx' && findAccount(id)?.autoLogin !== false) {
                if (deps.getAccountRecovery?.(id)?.state === 'retrying' || deps.hasCodeRefresh?.(id)) {
                    return { ok: false, recoveryPending: true };
                }
                deps.cancelAccountRecovery?.(id);
            }
            const ok = options
                ? await refreshAccountCode(id, reason || 'manual', options)
                : await refreshAccountCode(id, reason || 'manual');
            if (ok && typeof ok === 'object') return ok;
            return { ok, ...(!ok && typeof needsWxRescan === 'function' && needsWxRescan(id) === true ? { needScan: true } : {}) };
        },

        // 自助扫码「授权已保存但换码/启动未收口」时的自动恢复排程：沿既有
        // scheduleRelogin（原 intervalMinutes 节奏 + 每日 5 次/连续失败 3 次的
        // 既有预算与退避），只做接线，不改分类/预算/节奏。reason 原样上抛，
        // 由 runtime-engine 接线统一包装为分类器已识别的
        // refresh_failed:rescan:<stage>（裸阶段码不计预算会永远循环）。
        // 预算耗尽或运行时未接线时如实返回 false，保留手动「重试登录农场」。
        scheduleRescanRecovery: (ref, reason) => {
            const id = resolveAccountId(ref);
            if (!id || typeof scheduleRescanRecovery !== 'function') return false;
            try {
                return scheduleRescanRecovery(id, reason || 'rescan_recovery') === true;
            } catch {
                return false;
            }
        },

        setUITheme: async (theme) => {
            const result = store.setUITheme(theme);
            return { ui: result.ui || store.getUI() };
        },

        broadcastConfig: (accountId) => {
            broadcastConfigToWorkers(accountId);
        },

        setRuntimeAccountName: (ref, name) => {
            const id = resolveAccountId(ref);
            if (!id) return;
            const worker = workers[id];
            if (worker) {
                worker.name = String(name || worker.name || id);
            }
        },

        // ========== 账号管理 ==========
        getAccounts: () => {
            const data = getAccounts();
            data.accounts = data.accounts.map(account => {
                const acc = { ...account };
                const worker = workers[acc.id];
                const game = worker?.sessionFacts?.game;
                const recovery = deps.getAccountRecovery?.(acc.id);
                acc.running = worker ? true : (canCleanStoppedAccount(account, recovery) ? false : undefined);
                acc.connected = worker && !worker.stopping
                    && (worker.process?.persistentSession ? game?.connected === true && game.terminal !== true
                        : worker.status?.connection?.connected === true && !worker.wsError) || false;
                delete acc.recovery;
                if (!acc.connected && acc.platform === 'wx' && ['waiting', 'retrying'].includes(recovery?.state)
                    && ['disconnect', 'kickout'].includes(recovery.kind)) {
                    acc.recovery = {
                        kind: recovery.kind, state: recovery.state,
                        nextAt: recovery.state === 'waiting' && Number.isSafeInteger(recovery.nextAt) ? recovery.nextAt : null,
                    };
                }
                acc.autoLogin = store.isAccountAutoLogin(acc);
                acc.hasWxCredential = !!acc.loginBuffer;
                // 微信账号凭据已被判定明确失效、等待用户重新扫码。
                acc.needsWxRescan = acc.platform === 'wx'
                    && typeof needsWxRescan === 'function'
                    && needsWxRescan(acc.id) === true;
                if (acc.httpApiUrl) acc.httpApiConfigured = true;
                delete acc.httpApiUrl;
                delete acc.loginBuffer;
                delete acc.refreshtoken;
                delete acc.accesstoken;
                delete acc.wxCredentialExpiresAt;
                delete acc.wxCredentialExpiresIn;
                delete acc.wxRefreshTokenObservedAt;
                delete acc.wxCredentialLastSuccessAt;
                if (worker && worker.status && worker.status.status && worker.status.status.name) {
                    acc.nick = worker.status.status.name;
                }
                return acc;
            });
            return data;
        },

        canCleanStoppedAccount: ref => {
            const account = findAccount(ref);
            return !!account && String(account.id) === String(ref)
                && canCleanStoppedAccount(account, deps.getAccountRecovery?.(account.id));
        },

        // 自助扫码已换发并落盘新 Code，直接沿现有 Worker 路径恢复，避免再次换码。
        // startWorker 是纯取值器（true=已拉起 / false=拒绝），必须如实透传：
        // 不能把「新授权已保存」冒充成「账号已启动」（2026-10-04 授权后未登录事故）。
        startAccountFromSavedWxCode: (ref, expectedCode, expectedGeneration, observeAttempt) => {
            const id = resolveAccountId(ref);
            const account = findAccount(id || ref);
            if (!account || account.platform !== 'wx' || !account.loginBuffer
                || !expectedCode || account.code !== expectedCode
                || (expectedGeneration !== undefined && (account.credentialGeneration !== expectedGeneration || account.autoLogin === false))) return false;
            enableAccountAutoLogin(account.id);
            const latest = findAccount(id || ref) || account;
            if (typeof observeAttempt !== 'function') return startWorker(latest);
            return startWorker(latest, {
                onWorkerRegistered: worker => {
                    const ownsWorker = () => workers[id] === worker;
                    observeAttempt({
                        ownsWorker,
                        confirmRecovery: async isCurrent => {
                            if (!ownsWorker() || !isCurrent() || worker.stopping || worker.process?.recoverableAttach === true
                                || worker.process?.attachFailed !== true || typeof deps.tryAdoptAccountSession !== 'function') return;
                            // This only verifies/adopts a host. A held lock or unknown host must remain in place.
                            await deps.tryAdoptAccountSession(latest, {
                                connectedOnly: true,
                                isCurrent: () => ownsWorker() && isCurrent(),
                            });
                        },
                    });
                },
            });
        },

        hasCodeRefresh: id => pendingStarts.has(String(id)) || deps.hasCodeRefresh?.(id) === true,
        accountActionGuard: id => {
            const generation = connectionRecoveryGeneration.get(id);
            return () => generation === connectionRecoveryGeneration.get(id);
        },
        startAccount: async (ref, options = {}) => {
            const id = resolveAccountId(ref);
            const account = findAccount(id || ref);
            if (!account || pendingStarts.has(id)) return false;
            if (options.savedHttpApiCode) {
                if (account.platform !== 'qq' || !options.isCurrent?.() || deps.hasCodeRefresh?.(id)
                    || account.code !== options.savedHttpApiCode) return false;
                invalidateConnectionRecovery(id);
                deps.cancelAccountRecovery?.(id);
                enableAccountAutoLogin(id);
                const latest = findAccount(id);
                return options.isCurrent() && latest?.code === options.savedHttpApiCode && startWorker(latest);
            }
            if (deps.getAccountRecovery?.(id)?.state === 'retrying') {
                // Joining a live exchange must happen before enabling auto-login
                // resets its generation. A dispatched Worker is already starting.
                if (!deps.hasCodeRefresh?.(id) || typeof refreshAccountCode !== 'function') return false;
                const joined = await refreshAccountCode(id, 'manual_start');
                return joined === true || joined?.ok === true;
            }
            invalidateConnectionRecovery(id);
            const generation = connectionRecoveryGeneration.get(id);
            const isCurrent = () => connectionRecoveryGeneration.get(id) === generation;
            pendingStarts.add(id);
            try {
                enableAccountAutoLogin(account.id);
                const latest = findAccount(id || ref) || account;
                if (typeof deps.tryAdoptAccountSession === 'function') {
                    const adoption = await deps.tryAdoptAccountSession(latest, { isCurrent });
                    if (!isCurrent()) return false;
                    if (adoption.state === 'adopted'
                        && (!latest.credentialGeneration || adoption.facts?.game?.loginCredentialGeneration === latest.credentialGeneration)) return true;
                    if (!['adopted', 'absent'].includes(adoption.state)) return false;
                }
                if (latest.platform === 'wx' && latest.loginBuffer && typeof refreshAccountCode === 'function') {
                    const refreshed = await refreshAccountCode(latest.id, 'manual_start');
                    if (!isCurrent()) return false;
                    return refreshed === true || refreshed?.ok === true;
                }
                if (latest.platform === 'qq' && latest.httpApiEnabled === true) {
                    if (typeof refreshAccountCode !== 'function') return false;
                    const refreshed = await refreshAccountCode(latest.id, 'manual_start', { isCurrent });
                    return isCurrent() && (refreshed === true || refreshed?.ok === true);
                }
                return await startWorker(latest);
            } finally { pendingStarts.delete(id); }
        },

        stopAccount: (ref) => {
            const id = resolveAccountId(ref);
            const account = findAccount(id || ref);
            if (!account) return false;
            invalidateConnectionRecovery(id);
            // A normal stop cancels work in this process. The explicit
            // hold-offline operation below also changes the next startup.
            if (account.loginType === 'mengka_nt') store.addOrUpdateAccount({ id: account.id, autoLogin: false });
            const result = id ? stopWorker(id) : null;
            return result && typeof result.then === 'function' ? result.then(() => true) : true;
        },

        holdAccountOffline: (ref) => {
            const id = resolveAccountId(ref);
            const account = findAccount(id || ref);
            if (!account) return false;
            invalidateConnectionRecovery(id);
            store.addOrUpdateAccount({ id: account.id, autoLogin: false });
            if (typeof stopAutoCodeRefresh === 'function') stopAutoCodeRefresh(account.id);
            const result = id ? stopWorker(id) : null;
            return result && typeof result.then === 'function' ? result.then(() => true) : true;
        },

        restartAccount: (ref, options) => {
            const id = resolveAccountId(ref);
            const account = findAccount(id || ref);
            if (!account) return false;
            // restartWorker：true/false = 同步 startWorker 的结果；undefined = 重启
            // 已排队（等旧进程退出后拉起）。原样透传，调用方据此区分「已提交
            // 重连」与「真正启动」，绝不把排队冒充已连接。
            deps.cancelAccountRecovery?.(id);
            return restartWorker(account, options);
        },

        isAccountRunning: (ref) => {
            const id = resolveAccountId(ref);
            return !!(id && workers[id]);
        },

        getRunningAccountCount: () => Object.keys(workers).length,

        // ========== 调度器状态 ==========
        getSchedulerStatus: async (ref) => {
            const id = resolveAccountId(ref);
            const runtimeSchedulers = getSchedulerRegistrySnapshot();
            let workerSchedulers = null;
            let workerError = '';

            if (!id) {
                return { accountId: '', runtime: runtimeSchedulers, worker: workerSchedulers, workerError: '' };
            }

            if (!workers[id]) {
                return { accountId: id, runtime: runtimeSchedulers, worker: workerSchedulers, workerError: '账号未运行' };
            }

            try {
                workerSchedulers = await callWorkerApi(id, 'getSchedulers');
            } catch (err) {
                workerError = err && err.message ? err.message : String(err || 'unknown');
            }

            return { accountId: id, runtime: runtimeSchedulers, worker: workerSchedulers, workerError };
        }
    };
}

module.exports = { createDataProvider };
