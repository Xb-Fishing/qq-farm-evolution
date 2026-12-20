const { isTerminalConnectionError, LOGIN_INIT_FAILED } = require('./connection-errors');
const { createScheduler } = require('../services/scheduler');

// 萌宠业务错误元数据校验（2026-09-20 跨 Worker 丢失修复）：
// Worker 回传的 errorMeta 只接受严格布尔标记 + 限定格式固定业务码
// （与 worker.js collectPetDiaryErrorMeta 同一格式，2026-09-24 扩展
// WISH_SIGN_/HAPPY_SHARE_/SEASON_WISH_ 前缀的季节活动手动操作）；
// 缺失、畸形、超长或非标量（含 JSON/structuredClone 往返后的旧式响应）
// 一律按普通错误处理，堆栈、cause 与额外属性不透传。
const PET_DIARY_ERROR_CODE_RE = /^(?:PET_DIARY|WISH_SIGN|HAPPY_SHARE|SEASON_WISH|FESTIVAL)_[A-Z0-9_]{1,48}$/;

function normalizePetDiaryErrorMeta(meta) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
    if (meta.business !== true) return null;
    const code = meta.code;
    if (typeof code !== 'string' || !PET_DIARY_ERROR_CODE_RE.test(code)) return null;
    return { business: true, code, ...(['list', 'group', 'precondition', 'write'].includes(meta.stage) ? { stage: meta.stage } : {}) };
}

// 预算拒绝元数据还原（2026-10-30 奶茶 502 定位修复）：与萌宠业务码共用
// errorMeta 字段但白名单互斥（governed 标记 vs business 标记），校验在
// services/operation-error-meta.js 统一实现；畸形值不还原、维持普通 Error。
const { applyOperationErrorMeta } = require('../services/operation-error-meta');

/**
 * 创建 Worker 管理器
 * 负责账号 Worker 进程/线程的启动、停止、重启、消息处理和 RPC 调用
 */
function createWorkerManager(deps) {
    const {
        fork,
        WorkerThread,
        runtimeMode = 'thread',
        processRef,
        mainEntryPath,
        workerScriptPath,
        workers,
        globalLogs,
        appendRuntimeLog,
        log,
        addAccountLog,
        normalizeStatusForPanel,
        buildConfigSnapshotForAccount,
        getOfflineAutoDeleteMs,
        triggerOfflineReminder,
        addOrUpdateAccount,
        getAccounts,
        deleteAccount,
        scheduleAutoRelogin,
        scheduleKickoutRelogin,
        scheduleAccountRefresh,
        stopAccountRefresh,
        refreshAccountCode,
        updateSystemClientVersion,
        onStatusSync,
        onWorkerLog
    } = deps;

    const scheduler = createScheduler('worker_manager');
    const restartHistory = new Map();
    const credentialRefreshes = new Map();
    const stopGenerations = new Map();
    const pendingRestarts = new Set();
    // RPC 超时定时器全局序号：worker 记录的 reqId 从 1 重置，按账号+reqId
    // 命名会在换代后重名（新请求覆盖旧定时器，旧 promise 永久悬挂）。
    let rpcTimerSeq = 0;

    /** 结算某条 Worker 记录的全部挂起 RPC 并清其计时器（记录被替换/删除前必调） */
    function settleWorkerRequests(wrk) {
        if (!wrk || !wrk.requests || wrk.requests.size === 0) return;
        for (const [id, pending] of wrk.requests) {
            if (pending.timerKey) scheduler.clear(pending.timerKey);
            try { wrk.process?.cancelApi?.(id); } catch { }
            try { pending.reject(new Error('Worker exited')); } catch { }
        }
        wrk.requests.clear();
    }
    const WATCHDOG_PING_MS = 30000;
    const WATCHDOG_TIMEOUT_MS = 90000;
    const WATCHDOG_MAX_RESTARTS = 3;

    /** 是否支持 Thread 模式（非 pkg 打包 + Worker 可用） */
    const threadMode = runtimeMode === 'thread' && !processRef.pkg && typeof WorkerThread === 'function';
    const persistentMode = runtimeMode === 'persistent' && !processRef.pkg;
    const dataDir = persistentMode ? require('../config/runtime-paths').getDataDir() : '';
    const sourceRoot = persistentMode ? require('node:path').resolve(require('node:path').dirname(mainEntryPath), '..') : '';
    const sessionStarts = new Map();
    const businessRecoveries = new Map();
    const businessRecoveryHistory = new Map();
    const controlDiscoveryHistory = new Map();
    let managerClosing = false;

    function cancelBusinessRecovery(id) {
        const job = businessRecoveries.get(String(id));
        if (job) { job.cancelled = true; scheduler.clear(job.timerKey); businessRecoveries.delete(String(id)); }
    }
    // 探查型恢复只做有界确认：控制通道握手与 status 读取均以 5 秒为限，
    // 不影响 proc.refreshSession 的 15 秒、正常 adopt/游戏 RPC 与握手默认值。
    const SESSION_RECOVERY_PROBE_TIMEOUT_MS = 5000;
    function queueBusinessRecovery(accountId, proc, reason = 'SESSION_EVENT_DELIVERY_FAILED') {
        const id = String(accountId);
        if (!persistentMode || managerClosing || (proc.businessInitialized === false && proc.recoverableAttach !== true)
            || businessRecoveries.has(id)) return;
        let record = workers[id]; const account = findAccount(id);
        if (!record || record.process !== proc || record.stopping || !account || account.autoLogin === false
            || record.credentialGeneration !== (account.credentialGeneration || '')
            || record.sessionGeneration !== (account.sessionGeneration || '')) return;
        const stamp = require('./session-registry').bindingIdentity(account);
        const credentialGeneration = account.credentialGeneration || '';
        let discovery = controlDiscoveryHistory.get(id);
        if (!discovery || discovery.binding !== stamp || discovery.credentialGeneration !== credentialGeneration) {
            discovery = { binding: stamp, credentialGeneration, times: [], warned: false };
            controlDiscoveryHistory.set(id, discovery);
        }
        discovery.times = discovery.times.filter(at => Date.now() - at < 600000);
        if (!discovery.times.length) discovery.warned = false;
        const discoveryLimited = () => {
            discovery.times = discovery.times.filter(at => Date.now() - at < 600000);
            if (discovery.times.length < 3) return false;
            if (!discovery.warned) {
                discovery.warned = true;
                log('系统', '常驻控制通道暂不可用，已暂停重复探查，保留后续恢复', {
                    accountId: id, accountName: record.name, event: 'session_control_discovery_limited', reason,
                });
            }
            return true;
        };
        if (discoveryLimited()) return;
        let knownFaultEpoch = proc.businessFaultEpoch || '';
        const job = { cancelled: false, tries: 0, probes: 0, failures: 0, timerKey: `session_business_recovery_${id}` };
        businessRecoveries.set(id, job);
        const accountIdentityCurrent = () => {
            const current = findAccount(id);
            return !managerClosing && !job.cancelled && current?.autoLogin !== false && current
                && !record.stopping
                && (current.credentialGeneration || '') === credentialGeneration
                && require('./session-registry').bindingIdentity(current) === stamp;
        };
        const accountCurrent = () => accountIdentityCurrent() && (!workers[id] || workers[id] === record);
        const owns = () => accountCurrent() && workers[id] === record && record.process === proc && !record.stopping;
        const finish = () => { if (businessRecoveries.get(id) === job) businessRecoveries.delete(id); };
        const schedule = delay => scheduler.setTimeoutTask(job.timerKey, delay, async () => {
            if (!owns()) { finish(); return; }
            // phase 只标记本次探查到达的阶段，供脱敏诊断使用；
            // 不携带账号身份、原始 reason 或错误正文/堆栈。
            let phase = 'refresh';
            try {
                let before; let controlReconnect = false;
                try { before = await proc.refreshSession(); }
                catch {
                    if (!owns()) { finish(); return; }
                    if (discoveryLimited()) { finish(); return; }
                    discovery.times.push(Date.now());
                    phase = 'discover';
                    const found = await require('./session-registry').connectSession(dataDir, findAccount(id), {
                        connectTimeoutMs: SESSION_RECOVERY_PROBE_TIMEOUT_MS,
                        handshakeTimeoutMs: SESSION_RECOVERY_PROBE_TIMEOUT_MS,
                    });
                    if (!owns()) {
                        try { found.client?.close(); } finally { finish(); }
                        return;
                    }
                    if (found.state !== 'present') throw new Error('SESSION_CONTROL_UNAVAILABLE');
                    phase = 'status';
                    try { before = await found.client.call('status', {}, SESSION_RECOVERY_PROBE_TIMEOUT_MS); } finally { found.client.close(); }
                    controlReconnect = true;
                }
                if (!owns()) { finish(); return; }
                const facts = before.facts;
                if (controlReconnect && facts?.host?.hostId && typeof facts.game?.connected === 'boolean') {
                    // A verified status ends discovery failure; separate
                    // business-fault probes retain their existing own budget.
                    discovery.times = []; discovery.warned = false;
                }
                if (facts.game.connected !== true || facts.game.terminal === true) { finish(); return; }
                const hostKey = `${facts.host.hostId}:${facts.host.starttime}`;
                let history = businessRecoveryHistory.get(id);
                if (!history || history.hostKey !== hostKey) history = { hostKey, times: [], warnedEpoch: '' };
                const now = Date.now(); history.times = history.times.filter(at => now - at < 600000);
                businessRecoveryHistory.set(id, history);
                knownFaultEpoch ||= proc.businessFaultEpoch || '';
                const locallyFailed = knownFaultEpoch === facts.business?.epoch;
                if (facts.business?.ready === true && (!controlReconnect || locallyFailed)) {
                    if (locallyFailed) {
                        // The already resident legacy host learns a local fault
                        // only on its next real event rejection. Do not invent a
                        // game event or misreport its stale ready flag as health.
                        if (++job.probes < 7) { schedule(5000); return; }
                        if (history.pendingWarnedEpoch !== facts.business.epoch) {
                            history.pendingWarnedEpoch = facts.business.epoch;
                            log('系统', '业务已暂停，等待宿主事件确认后恢复；游戏连接保持在线', {
                                accountId: id, accountName: record.name, event: 'session_business_recovery_pending', reason,
                            });
                        }
                    }
                    finish(); return;
                }
                if (history.times.length >= 3) {
                    if (history.warnedEpoch !== facts.business.epoch) {
                        history.warnedEpoch = facts.business.epoch;
                        log('系统', '业务会话连续恢复失败，保留连接等待后续恢复', {
                            accountId: id, accountName: record.name, event: 'session_business_recovery_limited', reason,
                        });
                    }
                    finish(); return;
                }
                history.times.push(now);
                job.tries++;
                log('系统', '正在恢复异常业务会话，保留原游戏连接', {
                    accountId: id, accountName: record.name, event: 'session_business_recovering', reason, attempt: job.tries,
                });
                phase = 'adopt';
                const result = await tryAdoptAccountSession(id, { connectedOnly: true, isCurrent: accountCurrent,
                    onRecordReplaced: (previous, replacement) => {
                        // Only this recovery's own adopt-only replacement may
                        // transfer ownership; an independent start cancels it.
                        if (previous === record && accountIdentityCurrent() && workers[id] === replacement) {
                            replacement.process.businessFaultEpoch = knownFaultEpoch;
                            record = replacement; proc = replacement.process;
                        }
                    } });
                if (!accountIdentityCurrent()) { finish(); return; }
                const next = result.facts;
                if (result.state !== 'adopted' || next?.business?.ready !== true || next.game.connected !== true
                    || next.host.hostId !== facts.host.hostId || next.host.starttime !== facts.host.starttime
                    || next.game.connectionEpoch !== facts.game.connectionEpoch
                    || next.game.loginEpoch !== facts.game.loginEpoch || next.game.firstLoginReadyAt !== facts.game.firstLoginReadyAt
                    || (!controlReconnect && next.business.epoch === facts.business.epoch)) throw new Error('SESSION_BUSINESS_RECOVERY_UNCONFIRMED');
                log('系统', '业务会话已恢复，原游戏连接保持在线', {
                    accountId: id, accountName: record.name, event: 'session_business_recovered', reason,
                });
                controlDiscoveryHistory.delete(id);
                finish();
            } catch {
                job.failures++;
                // 有界脱敏诊断：仅阶段/次数/是否耗尽，日志中不出现账号
                // 身份与原始 reason 或错误正文/堆栈；重试预算保持不变。
                if (owns()) {
                    try {
                        log('系统', '常驻会话控制探查失败，保留原连接等待既有恢复预算', {
                            event: 'session_control_recovery_failed', phase, attempt: job.failures,
                            exhausted: job.failures >= 3 || job.tries >= 3,
                        });
                    } catch { /* 诊断写入失败不能打断退避或留下未清理的恢复 job。 */ }
                }
                if (owns() && job.failures < 3 && job.tries < 3) schedule(job.failures > 1 ? 5000 : 1000);
                else finish();
            }
        });
        schedule(0);
    }

    function cleanText(value) {
        return String(value || '').trim();
    }

    function buildQqAvatarUrl(qq) {
        const value = cleanText(qq);
        if (!/^\d+$/.test(value)) return '';
        return `https://q1.qlogo.cn/g?b=qq&nk=${  value  }&s=100`;
    }

    function resolveLoginProfile(status, worker) {
        const data = status && typeof status === 'object' ? status : {};
        const info = data.status && typeof data.status === 'object' ? data.status : {};
        const platform = cleanText(info.platform || data.platform || worker.platform || 'qq').toLowerCase();
        const gid = cleanText(info.gid || data.gid);
        const openId = cleanText(info.openId || info.open_id || data.openId || data.open_id);
        const avatar = cleanText(info.avatar || info.avatarUrl || info.avatar_url || data.avatar || data.avatarUrl || data.avatar_url);
        const qq = cleanText(info.qq || info.uin || data.qq || data.uin || worker.qq || worker.uin);
        const fallbackAvatar = platform === 'qq' ? buildQqAvatarUrl(qq) : '';

        return {
            platform,
            gid,
            openId,
            qq,
            avatar: avatar || fallbackAvatar
        };
    }

    function syncAccountProfile(accountId, msgData, worker) {
        const profile = resolveLoginProfile(msgData, worker);
        const update = { id: accountId };

        if (profile.openId && worker.openId !== profile.openId) {
            update.openId = profile.openId;
        }
        if (profile.gid && worker.gid !== profile.gid) {
            update.gid = profile.gid;
        }
        if (profile.qq && worker.qq !== profile.qq) {
            update.qq = profile.qq;
            update.uin = profile.qq;
        }
        if (profile.avatar && worker.avatar !== profile.avatar) {
            update.avatar = profile.avatar;
        }

        if (Object.keys(update).length <= 1) return;

        addOrUpdateAccount(update);
        if (update.openId) worker.openId = update.openId;
        if (update.gid) worker.gid = update.gid;
        if (update.qq) {
            worker.qq = update.qq;
            worker.uin = update.uin;
        }
        if (update.avatar) worker.avatar = update.avatar;
    }

    /**
     * 创建 Thread Worker
     */
    function createThreadWorker(account) {
        const worker = new WorkerThread(workerScriptPath, {
            workerData: {
                accountId: String(account.id || ''),
                channel: 'thread'
            }
        });
        // 统一 send/kill 接口
        worker.send = (msg) => worker.postMessage(msg);
        worker.kill = () => worker.terminate();
        return worker;
    }

    /**
     * 创建 Fork Worker
     */
    function createForkWorker(account) {
        if (processRef.pkg) {
            // pkg 打包模式：fork 主入口而不是 worker 脚本
            return fork(mainEntryPath, [], {
                execPath: processRef.execPath,
                stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
                env: {
                    ...processRef.env,
                    FARM_WORKER: '1',
                    FARM_ACCOUNT_ID: String(account.id || '')
                }
            });
        }
        return fork(workerScriptPath, [], {
            stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
            env: {
                ...processRef.env,
                FARM_ACCOUNT_ID: String(account.id || '')
            }
        });
    }

    /**
     * 根据运行模式创建 Worker
     */
    function createWorker(account, startOptions = {}) {
        if (persistentMode) return require('./session-worker-proxy').createSessionWorkerProxy({
            dataDir, account, sourceRoot, adoptOnly: startOptions.adoptOnly === true,
            logDir: processRef.env.FARM_SESSION_LOG_DIR,
            onLifecycle: event => handleSessionLifecycle(account.id, event),
        });
        if (threadMode) return createThreadWorker(account);
        return createForkWorker(account);
    }

    /**
     * 启动账号 Worker
     */
    function startWorker(account, startOptions = {}) {
        if (managerClosing || !account || !account.id) return false;
        // 全程使用 canonical latest：restartWorker 闭包捕获的是排队重启时的
        // 快照，两轮扫码并发时旧快照会把上一轮 Code/身份元数据发给新 Worker。
        // 持久层没有该账号时保留传入快照兜底（等价于旧行为）。
        const data = typeof getAccounts === 'function' ? getAccounts() : {};
        let latest = (Array.isArray(data.accounts) ? data.accounts : [])
            .find(item => String(item.id) === String(account.id)) || account;
        if (latest.autoLogin === false) {
            log('系统', `账号 ${latest.name || account.id} 已设为不登录，跳过启动`, {
                accountId: String(account.id),
                accountName: latest.name || account.name || '',
            });
            return false;
        }
        if (workers[latest.id]) return false;
        latest = deps.store?.ensureAccountSessionMetadata?.(latest.id) || latest;

        const startNotice = persistentMode
            ? (startOptions.adoptOnly === true ? '正在接管已有农场连接' : '正在初始化常驻账号管理')
            : '正在启动账号';
        log('系统', `${startNotice}: ${latest.name}`, {
            accountId: String(latest.id),
            accountName: latest.name
        });

        let proc = null;
        try {
            proc = createWorker(latest, startOptions);
        } catch (err) {
            const errorMsg = err && err.message ? err.message : String(err || 'unknown error');
            log('错误', `账号 ${  latest.name  } 启动失败: ${  errorMsg}`, {
                accountId: String(latest.id),
                accountName: latest.name
            });
            addAccountLog('start_failed', `账号 ${  latest.name  } 启动失败`,
                latest.id, latest.name, { reason: errorMsg });
            return false;
        }

        // 注册 Worker 记录
        const worker = workers[latest.id] = {
            process: proc,
            status: null,
            logs: [],
            requests: new Map(),
            reqId: 1,
            name: latest.name,
            username: latest.username || '',
            platform: latest.platform || 'qq',
            credentialGeneration: latest.credentialGeneration || '',
            sessionGeneration: latest.sessionGeneration || '',
            gid: latest.gid || '',
            openId: latest.openId || latest.open_id || '',
            qq: latest.qq || latest.uin || '',
            uin: latest.uin || latest.qq || '',
            avatar: latest.avatar || latest.avatarUrl || '',
            stopping: false,
            startedAt: Date.now(),
            disconnectedSince: 0,
            offlineReminderTriggered: false,
            autoDeleteTriggered: false,
            wsError: null,
            sessionFacts: null,
            lastPongAt: Date.now()
        };

        // 监听 Worker 消息：旧进程迟到消息不得作用于已换代的 Worker 记录
        proc.on('message', (msg) => {
            const current = workers[latest.id];
            if (!current || current.process !== proc) return;
            current.sessionFacts = proc.controlConnected === false ? null : proc.sessionFacts || null;
            handleWorkerMessage(latest.id, msg);
        });

        if (proc.persistentSession) proc.on('session_unknown', () => {
            const current = workers[latest.id];
            if (current?.process !== proc) return;
            current.sessionFacts = null;
            current.status = { ...(current.status || {}), connection: { connected: undefined, state: 'unknown' } };
            queueBusinessRecovery(latest.id, proc, 'SESSION_CONTROL_UNAVAILABLE');
        });

        // 监听 Worker 错误
        proc.on('error', (err) => {
            if (proc.persistentSession) {
                const current = workers[latest.id];
                if (!current || current.process !== proc || current.stopping) return;
                const reason = typeof err?.code === 'string' && /^SESSION_[A-Z_]{1,64}$/.test(err.code) ? err.code : 'SESSION_CONTROL_FAILED';
                const phase = err?.phase === 'attach' ? 'attach' : err?.phase === 'event_delivery' ? 'event_delivery' : 'control';
                log('错误', `${phase === 'attach' ? '常驻业务接管失败' : '常驻业务运行异常'}: ${reason}`, {
                    accountId: String(latest.id), accountName: latest.name, event: 'session_business_error', reason, phase,
                });
                // An initial management attach can also fail on an existing
                // live host. Recovery still verifies it with connectSession;
                // it never retries ensureSession or consumes a fresh Code.
                if (phase !== 'attach' || proc.recoverableAttach === true) queueBusinessRecovery(latest.id, proc, reason);
                return;
            }
            log('系统', `账号 ${  latest.name  } 子进程启动失败: ${
                err && err.message ? err.message : err}`, {
                accountId: String(latest.id),
                accountName: latest.name
            });
        });

        // 监听 Worker 退出
        proc.on('exit', (code, signal) => {
            const wrk = workers[latest.id];
            const displayName = wrk && wrk.name ? wrk.name : latest.name;
            // 同代次守卫：wrk 已是新进程时，本进程不得动新代次的任何状态
            const sameGeneration = !!wrk && wrk.process === proc;

            log('系统', `账号 ${  displayName  } 进程退出 (code=${  code
                }, signal=${  signal || 'none'  })`, {
                accountId: String(latest.id),
                accountName: displayName,
                runtimeMode: persistentMode ? 'persistent' : threadMode ? 'thread' : 'fork'
            });

            // force_kill/restart_fallback 按账号命名：只有本代次还持有
            // workers 记录时才清理，否则旧 exit 会取消新 Worker 已挂的
            // 强杀/重启回退定时器，下一轮重启可能永远完不成。
            if (sameGeneration) {
                scheduler.clear(`force_kill_${  latest.id}`);
                scheduler.clear(`restart_fallback_${  latest.id}`);
            }

            // 清理所有未完成的 API 请求：只清本进程的。若退出事件晚于新
            // Worker 注册（force_kill 与 restart_fallback 竞态），这里的
            // workers[latest.id] 已是新 Worker，绝不能替它拒绝请求。
            if (sameGeneration) settleWorkerRequests(wrk);

            if (sameGeneration) {
                delete workers[latest.id];
                if (!wrk.stopping) deps.onRecoveryWorkerFailed?.(latest.id, wrk);
            }
        });

        startOptions.onWorkerRegistered?.(worker);
        try {
            proc.send({ type: 'start', config: { code: latest.code, platform: latest.platform } });
            proc.send({ type: 'config_sync', config: buildConfigSnapshotForAccount(latest.id) });
        } catch {
            log('错误', '账号启动指令未能送达', { accountId: String(latest.id), accountName: latest.name });
            if (proc.persistentSession || workers[latest.id] !== worker || worker.stopping) return false;
            // The scan owns this child. Wait for its actual exit before recovery can start another.
            worker.stopping = true;
            return new Promise(resolve => {
                const finish = () => {
                    clearTimeout(timer);
                    proc.removeListener('exit', finish);
                    resolve(false);
                };
                const timer = setTimeout(finish, 1000);
                proc.once('exit', finish);
                try {
                    const terminated = proc.kill();
                    if (terminated === false) finish();
                    else if (terminated?.then) Promise.resolve(terminated).catch(finish);
                } catch { finish(); }
            });
        }

        // 每次启动/重启后重新武装微信凭据保活。stopWorker 会清理旧任务，
        // 因此必须由新 Worker 生命周期重新建立，避免重启一次后保活永久消失。
        if (typeof scheduleAccountRefresh === 'function') scheduleAccountRefresh(latest.id, {
            preserveRecovery: startOptions.preserveRecovery === true || startOptions.adoptOnly === true,
        });

        if (persistentMode) return proc.ready.then(() => {
            if (workers[latest.id]?.process === proc && proc.sessionFacts?.game?.connected === true
                && proc.sessionFacts?.business?.ready === true && !proc.businessFaultEpoch) controlDiscoveryHistory.delete(String(latest.id));
            return true;
        }, () => false);
        return true;
    }

    /**
     * 停止账号 Worker
     */
    function stopWorker(accountId, { preserveRecovery = false } = {}) {
        if (!preserveRecovery) {
            const key = String(accountId);
            stopGenerations.set(key, (stopGenerations.get(key) || 0) + 1);
            stopAccountRefresh?.(accountId);
        }
        cancelBusinessRecovery(accountId);
        businessRecoveryHistory.delete(String(accountId));
        controlDiscoveryHistory.delete(String(accountId));
        if (persistentMode) return stopPersistentSession(accountId, { preserveRecovery: true });
        const wrk = workers[accountId];
        if (!wrk || wrk.stopping) return;

        const targetProc = wrk.process;
        wrk.stopping = true;

        // 已退出或关闭 IPC 时仍由强制清理收尾。
        try { wrk.process.send({ type: 'stop' }); } catch { }

        // 1 秒后强制杀死
        scheduler.setTimeoutTask(`force_kill_${  accountId}`, 1000, () => {
            const current = workers[accountId];
            if (current && current.process === targetProc) {
                try { current.process.kill(); } catch { }
                // 记录即将删除而旧 proc 的 exit 可能迟到（甚至已被新记录
                // 顶替后才会触发守卫跳过），必须在这里结算旧 RPC，否则
                // 旧 promise 只能等早已被同名新任务覆盖的超时定时器。
                settleWorkerRequests(current);
                // kill 可能同步触发 exit → doRestart 已注册新 Worker：删除前
                // 重查记录仍是本代次，否则会把新记录一起删掉
                if (workers[accountId] === current) delete workers[accountId];
            }
        });
    }

    /**
     * 重启账号 Worker
     */
    function restartWorker(account, { isCurrent = () => true, preserveRecovery = false, onWorkerRegistered } = {}) {
        if (!account || !isCurrent()) return false;
        const accountId = String(account.id);
        if (pendingRestarts.has(accountId)) return false;
        if (!preserveRecovery && (persistentMode || workers[accountId])) stopAccountRefresh?.(accountId);
        const stopGeneration = stopGenerations.get(accountId);
        const canRestart = () => stopGenerations.get(accountId) === stopGeneration && isCurrent();
        const start = latest => startWorker(latest, { preserveRecovery, onWorkerRegistered });
        if (persistentMode) return (async () => {
            pendingRestarts.add(accountId);
            try {
                await stopPersistentSession(accountId, { preserveRecovery: true });
                const latest = findAccount(accountId);
                return latest && canRestart() ? await start(latest) : false;
            } finally { pendingRestarts.delete(accountId); }
        })();
        const wrk = workers[accountId];
        if (!wrk) return start(account);

        const targetProc = wrk.process;
        let restarted = false;
        let complete;
        const completion = onWorkerRegistered && new Promise(resolve => { complete = resolve; });
        pendingRestarts.add(accountId);

        const doRestart = () => {
            if (restarted) return false;
            restarted = true;
            pendingRestarts.delete(accountId);
            const current = workers[accountId];
            if (!current || current.process === targetProc) scheduler.clear(`restart_fallback_${accountId}`);
            let started = false;
            try {
                if (canRestart() && (!current || current.process === targetProc)) {
                    if (current) {
                        settleWorkerRequests(current);
                        delete workers[accountId];
                    }
                    started = start(findAccount(accountId) || account);
                }
            } catch (error) {
                if (!complete) throw error;
            } finally { complete?.(started); }
            return started;
        };

        if (typeof targetProc.exitCode === 'number' || targetProc.signalCode) return doRestart();

        targetProc.once('exit', doRestart);
        scheduler.setTimeoutTask(`restart_fallback_${accountId}`, 1500, () => {
            const current = workers[accountId];
            if (canRestart() && current?.process === targetProc) {
                try { targetProc.kill(); } catch { }
            }
            doRestart();
        });
        stopWorker(accountId, { preserveRecovery: true });
        if (completion) return completion;
    }

    /**
     * 处理 Worker 消息
     */
    function handleWorkerMessage(accountId, msg) {
        const wrk = workers[accountId];
        if (!wrk || wrk.stopping) return;

        if (msg.type === 'linked_planting_reminder') {
            require('../services/linked-planting-reminder').relayPlantingReminder(String(accountId), msg, workers);
            return;
        }
        if (msg.type === 'linked_harvest_ready' || msg.type === 'linked_harvest_actor') {
            try { require('../services/linked-harvest').relayLinkedHarvest(String(accountId), msg, workers); }
            catch { /* A missing binding or stopping worker leaves the small account waiting. */ }
            return;
        }
        if (msg.type === 'status_sync') {
            // 状态同步
            wrk.status = normalizeStatusForPanel(msg.data, accountId, wrk.name);
            if (wrk.process?.persistentSession) wrk.status.sessionUpgrade = {
                requiresRescan: wrk.process.sessionFacts?.game?.requestPolicy?.supported !== true,
                requestPolicy: wrk.process.sessionFacts?.game?.requestPolicy || null,
            };
            if (typeof onStatusSync === 'function') {
                onStatusSync(accountId, wrk.status, wrk.name);
            }

            syncAccountProfile(accountId, msg.data, wrk);

            // 同步昵称
            if (msg.data && msg.data.status && msg.data.status.name) {
                const nick = String(msg.data.status.name).trim();
                if (nick && nick !== '未知' && nick !== '未登录') {
                    if (wrk.nick !== nick) {
                        const oldNick = wrk.nick;
                        wrk.nick = nick;
                        addOrUpdateAccount({ id: accountId, nick });
                        if (oldNick !== nick) {
                            log('系统', oldNick ? `账号昵称已更新: ${oldNick} -> ${nick}` : `已读取账号昵称: ${nick}`, {
                                accountId, accountName: wrk.name
                            });
                        }
                    }
                }
            }

            // 连接状态追踪和离线提醒
            const game = wrk.sessionFacts?.game;
            const isConnected = msg.data?.connection?.connected === true
                && (!wrk.process.persistentSession || (game?.connected === true && game.terminal !== true));
            if (isConnected) {
                deps.onRecoveryWorkerConnected?.(accountId, wrk);
                wrk.disconnectedSince = 0;
                wrk.offlineReminderTriggered = false;
                wrk.autoDeleteTriggered = false;
                wrk.wsError = null;
            } else if (!wrk.stopping && (!wrk.process.persistentSession || msg.data?.connection?.connected === false)) {
                const now = Date.now();
                if (!wrk.disconnectedSince) wrk.disconnectedSince = now;

                const offlineDuration = now - wrk.disconnectedSince;
                if (!wrk.offlineReminderTriggered && offlineDuration >= 60000) {
                    wrk.offlineReminderTriggered = true;
                    const offlineMinutes = Math.floor(offlineDuration / 60000);
                    log('系统', `账号 ${  wrk.name  } 已离线 ${  offlineMinutes  } 分钟，发送下线提醒`);

                    triggerOfflineReminder({
                        accountId,
                        accountName: wrk.name,
                        username: wrk.username,
                        reason: 'offline',
                        offlineMs: offlineDuration
                    });
                    addAccountLog('offline_reminder',
                        `账号 ${  wrk.name  } 已离线 ${  offlineMinutes  } 分钟，已触发下线提醒`,
                        accountId, wrk.name, { reason: 'offline', offlineMs: offlineDuration });
                }

                const autoDeleteMs = typeof getOfflineAutoDeleteMs === 'function'
                    ? getOfflineAutoDeleteMs(wrk.username)
                    : Infinity;
                if (!wrk.autoDeleteTriggered && offlineDuration >= autoDeleteMs) {
                    wrk.autoDeleteTriggered = true;
                    const offlineMinutes = Math.floor(offlineDuration / 60000);
                    log('系统', `账号 ${  wrk.name  } 持续离线 ${  offlineMinutes  } 分钟，自动删除账号信息`, {
                        accountId: String(accountId),
                        accountName: wrk.name
                    });
                    triggerOfflineReminder({
                        accountId,
                        accountName: wrk.name,
                        username: wrk.username,
                        reason: 'offline_timeout',
                        offlineMs: offlineDuration
                    });
                    addAccountLog('offline_delete',
                        `账号 ${  wrk.name  } 持续离线 ${  offlineMinutes  } 分钟，已自动删除`,
                        accountId, wrk.name, { reason: 'offline_timeout', offlineMs: offlineDuration });
                    stopWorkerForRecovery(accountId);
                    try {
                        if (typeof deleteAccount === 'function') deleteAccount(accountId);
                    } catch (err) {
                        log('错误', `删除离线账号失败: ${  err.message}`);
                    }
                }
            }
        } else if (msg.type === 'log') {
            // 日志消息
            const entry = {
                ...msg.data,
                accountId,
                accountName: wrk.name,
                ts: Date.now(),
                meta: msg.data && msg.data.meta ? msg.data.meta : {}
            };
            entry._searchText = (`${entry.msg || ''  } ${  entry.tag || '' 
                } ${  JSON.stringify(entry.meta || {})}`).toLowerCase();

            wrk.logs.push(entry);
            if (wrk.logs.length > 1000) wrk.logs.shift();

            if (typeof appendRuntimeLog === 'function') appendRuntimeLog(entry);
            else {
                globalLogs.push(entry);
                if (globalLogs.length > 2000) globalLogs.shift();
            }

            if (typeof onWorkerLog === 'function') {
                onWorkerLog(entry, accountId, wrk.name);
            }
        } else if (msg.type === 'session_business_diagnostic') {
            const detail = msg.data || {};
            if (!wrk.process.persistentSession || detail.businessEpoch !== wrk.process.sessionFacts?.business?.epoch) return;
            const reason = /^SESSION_[A-Z_]{1,64}$/.test(detail.reason || '') ? detail.reason : 'SESSION_EVENT_DELIVERY_FAILED';
            log('系统', `常驻业务控制链异常: ${reason}`, { accountId: String(accountId), accountName: wrk.name,
                event: 'session_business_diagnostic', reason, phase: ['sync_channel', 'game_reply'].includes(detail.phase) ? detail.phase : 'event_delivery',
                operation: ['facts', 'query', 'command', 'request'].includes(detail.operation) ? detail.operation : '',
                method: /^[a-z.]{0,96}$/i.test(detail.method || '') ? detail.method || '' : '' });
            queueBusinessRecovery(accountId, wrk.process, reason);
        } else if (msg.type === 'error') {
            log('错误', `账号[${  accountId  }]进程报错: ${  msg.error}`, {
                accountId: String(accountId),
                accountName: wrk.name
            });
        } else if (msg.type === 'ws_error') {
            // WebSocket 错误
            const code = Number(msg.code) || 0;
            const message = msg.message || '';
            wrk.wsError = { code, message, at: Date.now() };

            if (code === LOGIN_INIT_FAILED) {
                addAccountLog('login_init_failed', '登录会话初始化失败，账号已停止', accountId, wrk.name);
                stopWorkerForRecovery(accountId);
                return;
            }
            // Code 400 = 登录失效
            if (code === 400) {
                addAccountLog('ws_400', `账号 ${  wrk.name  } 登录失效，请更新 Code`,
                    accountId, wrk.name);
                if (deps.scheduleInvalidCodeRecovery) {
                    if (deps.onRecoveryWorkerFailed?.(accountId, wrk)) stopWorkerForRecovery(accountId, true);
                    else deps.scheduleInvalidCodeRecovery(accountId, () =>
                        workers[accountId] === wrk && !wrk.stopping && !wrk.wsError
                        && wrk.status?.connection?.connected === true);
                } else if (typeof refreshAccountCode === 'function' && !credentialRefreshes.has(accountId)) {
                    const generation = stopGenerations.get(String(accountId));
                    const isCurrent = () => stopGenerations.get(String(accountId)) === generation
                        && (!workers[accountId] || workers[accountId] === wrk) && !wrk.stopping;
                    const task = Promise.resolve(refreshAccountCode(accountId, 'ws_400'))
                        .then(ok => {
                            if (!ok && isCurrent() && typeof scheduleAutoRelogin === 'function') {
                                scheduleAutoRelogin(accountId, 'ws_400_refresh_failed');
                            }
                        })
                        .finally(() => credentialRefreshes.delete(accountId));
                    credentialRefreshes.set(accountId, task);
                }
            }
        } else if (msg.type === 'watchdog_pong') {
            wrk.lastPongAt = Date.now();
        } else if (msg.type === 'account_kicked') {
            // 被踢下线
            const reason = msg.reason || '未知';
            if (require('./client-runtime-version').isVersionKickout(msg.code, reason)) {
                addAccountLog('client_update_required', '客户端版本过低，已停止账号，请更新后再启动', accountId, wrk.name);
                stopWorkerForRecovery(accountId);
                return;
            }
            const actualStart = wrk.sessionFacts?.game?.firstLoginReadyAt || wrk.startedAt;
            const sessionMs = actualStart ? Date.now() - actualStart : 0;
            log('系统', `账号 ${  wrk.name  } 被踢下线，已自动停止账号`, {
                accountId: String(accountId),
                accountName: wrk.name
            });

            triggerOfflineReminder({
                accountId,
                accountName: wrk.name,
                reason: `kickout:${  reason}`,
                offlineMs: 0
            });
            addAccountLog('kickout_stop',
                `账号 ${  wrk.name  } 被踢下线，已自动停止`,
                accountId, wrk.name, { reason, sessionEvidence: msg.sessionEvidence });

            const retry = deps.onRecoveryWorkerFailed?.(accountId, wrk, 'kickout', `kickout:${reason}`, sessionMs);
            stopWorkerForRecovery(accountId, !!retry);
            if (retry) return;
            const scheduledTakeover = typeof scheduleKickoutRelogin === 'function'
                && scheduleKickoutRelogin(accountId, `kickout:${reason}`, sessionMs);
            if (!scheduledTakeover && !deps.scheduleInvalidCodeRecovery && typeof scheduleAutoRelogin === 'function') {
                scheduleAutoRelogin(accountId, `kickout:${reason}`);
            }
        } else if (msg.type === 'ws_reconnect_failed') {
            const reason = msg.reason || '未知';
            log('系统', `账号 ${  wrk.name  } 连接多次重试失败，已自动停止账号`, {
                accountId: String(accountId),
                accountName: wrk.name
            });

            triggerOfflineReminder({
                accountId,
                accountName: wrk.name,
                reason: `ws_reconnect_failed:${  reason}`,
                offlineMs: 0
            });
            addAccountLog('ws_reconnect_failed',
                `账号 ${  wrk.name  } 连接多次重试失败，已自动停止`,
                accountId, wrk.name, { reason });

            const retry = deps.onRecoveryWorkerFailed?.(accountId, wrk);
            stopWorkerForRecovery(accountId, !!retry);
            if (!retry && typeof scheduleAutoRelogin === 'function') {
                scheduleAutoRelogin(accountId, `ws_reconnect_failed:${reason}`);
            }
        } else if (msg.type === 'client_version_update') {
            const clientVersion = cleanText(msg.clientVersion);
            if (clientVersion && typeof updateSystemClientVersion === 'function') {
                const changed = updateSystemClientVersion(clientVersion, findAccount(accountId)?.platform);
                if (changed) {
                    log('系统', `已根据服务端 WebSocket 回包更新游戏版本: ${clientVersion}`, {
                        accountId: String(accountId), accountName: wrk.name
                    });
                    addAccountLog('client_version_update',
                        `服务端已自动更新游戏版本: ${clientVersion}`,
                        accountId, wrk.name, { previous: cleanText(msg.previous) });
                }
            }
        } else if (msg.type === 'automation_patch') {
            const patch = msg.patch && typeof msg.patch === 'object' ? msg.patch : {};
            if ((patch.automation && typeof patch.automation === 'object')
                || patch.friendBadRetryDate !== undefined) {
                const store = require('../models/store');
                store.applyConfigSnapshot(patch, { accountId });
                const currentWrk = workers[accountId];
                if (currentWrk && currentWrk.process) {
                    currentWrk.process.send({
                        type: 'config_sync',
                        config: buildConfigSnapshotForAccount(accountId)
                    });
                }
            }
        } else if (msg.type === 'watchlist_state_sync') {
            // 重点名单暂停状态镜像（2026-10-07）：Worker 推送 → 主进程落盘。
            // 结构校验（版本/行表/有限整数版本号）失败按畸形丢弃，绝不把
            // 畸形状态写进镜像；写失败只记日志——Worker 业务路径不等落盘，
            // 镜像保留最后一份好快照，下一次状态变更重推。
            const state = msg.state && typeof msg.state === 'object' ? msg.state : null;
            if (state && state.version === 1
                && state.rows && typeof state.rows === 'object' && !Array.isArray(state.rows)
                && Number.isFinite(Number(state.consumedOpSeq))) {
                try {
                    const { writeWatchlistStateMirror } = require('../models/store');
                    // 真实保存函数吞掉磁盘异常并返回 false：false 同样按写失败
                    // 记诊断（最后好快照保留在盘上，下次状态变更重推），不抛
                    // 错、不阻断后续消息处理。
                    const saved = writeWatchlistStateMirror(accountId, state);
                    if (saved !== true) {
                        log('错误', `账号 ${  wrk.name  } 重点名单状态镜像写入失败: 保存函数返回失败`, {
                            accountId: String(accountId),
                            accountName: wrk.name
                        });
                    }
                } catch (err) {
                    log('错误', `账号 ${  wrk.name  } 重点名单状态镜像写入失败: ${  err.message}`, {
                        accountId: String(accountId),
                        accountName: wrk.name
                    });
                }
            }
        } else if (msg.type === 'api_response') {
            // API 响应
            const { id, result, error } = msg;
            const pendingRequest = wrk.requests.get(id);
            if (pendingRequest && pendingRequest.timerKey)
                scheduler.clear(pendingRequest.timerKey);

            const pending = pendingRequest;
            if (pending) {
                if (error) {
                    const err = new Error(error);
                    // 萌宠业务错误元数据还原：校验通过才恢复 business 标记与
                    // 固定 code；旧式仅含 error 字符串的响应仍是普通 Error。
                    // 否则尝试严格预算拒绝元数据还原（governed 原因 + 有限
                    // stage），供路由层区分 429 与普通 502。
                    const meta = normalizePetDiaryErrorMeta(msg.errorMeta);
                    if (meta) {
                        err.business = true;
                        err.code = meta.code;
                        if (meta.stage) err.milkTeaStage = meta.stage;
                    }
                    else {
                        applyOperationErrorMeta(err, msg.errorMeta);
                    }
                    pending.reject(err);
                } else {
                    pending.resolve(result);
                }
                wrk.requests.delete(id);
            }
        } else if (msg.type === 'friend_blacklist_add') {
            // 好友黑名单添加
            const gid = Number(msg.gid) || 0;
            if (gid > 0) {
                const { addFriendToBlacklist } = require('../models/store');
                addFriendToBlacklist(accountId, gid);
                log('好友', `已将好友 ${  msg.friendName || `GID:${  gid}`  } 加入黑名单`, {
                    accountId: String(accountId),
                    accountName: wrk.name,
                    friendGid: gid,
                    friendName: msg.friendName,
                    reason: msg.reason
                });

                // 同步黑名单到 Worker
                const currentWrk = workers[accountId];
                if (currentWrk && currentWrk.process) {
                    currentWrk.process.send({
                        type: 'config_sync',
                        config: buildConfigSnapshotForAccount(accountId)
                    });
                }
            }
        }
    }

    function findAccount(accountId) {
        const data = typeof getAccounts === 'function' ? getAccounts() : { accounts: [] };
        return (data.accounts || []).find(account => String(account.id) === String(accountId));
    }

    async function handleSessionLifecycle(accountId, event) {
        const account = findAccount(accountId);
        if (event.kind === 'gap') {
            addAccountLog('session_event_gap', '连接事件记录存在缺口，已读取当前实际状态', accountId, account?.name || '');
            return;
        }
        if (!account || account.autoLogin === false || event.accountId !== String(accountId)
            || event.binding !== require('./session-registry').bindingIdentity(account)
            || event.credentialGeneration !== account.credentialGeneration) return;
        const wrk = workers[accountId];
        if (typeof deps.onSessionLifecycle === 'function') await deps.onSessionLifecycle(accountId, event, wrk);
        const latest = findAccount(accountId);
        if (!latest || latest.autoLogin === false || event.binding !== require('./session-registry').bindingIdentity(latest)
            || event.credentialGeneration !== latest.credentialGeneration) return;
        const current = workers[accountId];
        if (current && (current.stopping || current.sessionFacts?.host?.hostId !== event.hostId
            || current.sessionFacts?.game?.connectionEpoch !== event.connectionEpoch)) return;
        if (event.kind === 'kickout' || event.kind === 'reconnect_failed' || (event.kind === 'ws_error' && isTerminalConnectionError(event.code))) {
            const message = event.kind === 'kickout' ? { type: 'account_kicked', code: event.code, reason: event.reason || '未知' }
                : event.kind === 'ws_error' ? { type: 'ws_error', code: event.code, message: '' }
                    : { type: 'ws_reconnect_failed', reason: '网络连接多次重试失败' };
            message.sessionEvidence = event;
            if (current) return handleWorkerMessage(accountId, message);
            deps.onReplayedOffline?.(accountId);
            if (event.kind === 'ws_error' && event.code === LOGIN_INIT_FAILED) {
                stopAccountRefresh?.(accountId);
                addAccountLog('login_init_failed', '登录会话初始化失败，账号已停止', accountId, account.name);
            } else if (event.kind === 'ws_error' && event.code === 400) {
                scheduleAutoRelogin?.(accountId, 'ws_400:replayed');
            } else if (event.kind === 'kickout' || event.kind === 'reconnect_failed') {
                if (event.kind === 'kickout' && require('./client-runtime-version').isVersionKickout(event.code, event.reason)) {
                    stopAccountRefresh?.(accountId);
                    addAccountLog('client_update_required', '客户端版本过低，请更新后再启动', accountId, account.name);
                    return;
                }
                const reason = event.kind === 'kickout' ? `kickout:${  event.reason || '未知'}` : 'ws_reconnect_failed:replayed';
                addAccountLog(event.kind === 'kickout' ? 'kickout_stop' : 'ws_reconnect_failed',
                    '已恢复管理停机期间的真实连接事件', accountId, account.name, { reason: event.reason, sessionEvidence: event });
                const sessionMs = Math.max(0, event.observedAt - (event.firstLoginReadyAt || event.loginReadyAt || event.observedAt));
                const scheduled = event.kind === 'kickout' && typeof scheduleKickoutRelogin === 'function'
                    && scheduleKickoutRelogin(accountId, reason, sessionMs);
                if (!scheduled && (event.kind !== 'kickout' || !deps.scheduleInvalidCodeRecovery)) scheduleAutoRelogin?.(accountId, reason);
            }
        }
    }

    function stopWorkerForRecovery(accountId, preserveRecovery = false) {
        const result = stopWorker(accountId, { preserveRecovery });
        if (result && typeof result.catch === 'function') result.catch(() => {
            log('错误', '连接停止确认未完成，账号发送权限已撤销', { accountId: String(accountId) });
        });
    }

    async function stopPersistentSession(accountId, { preserveRecovery = false } = {}) {
        cancelBusinessRecovery(accountId);
        businessRecoveryHistory.delete(String(accountId));
        controlDiscoveryHistory.delete(String(accountId));
        const account = findAccount(accountId); const wrk = workers[accountId];
        if (wrk) wrk.stopping = true;
        if (!preserveRecovery) stopAccountRefresh?.(accountId);
        // Revoke the canonical fence synchronously, even without a proxy record.
        if (account) {
            deps.store.addOrUpdateAccount({ id: accountId }, { revokeSession: true });
            if (preserveRecovery) deps.onRecoverySessionReplaced?.(accountId, account.sessionGeneration,
                findAccount(accountId)?.sessionGeneration);
        }
        try {
            const registry = require('./session-registry');
            // The control channel can close just before delivering the revoke
            // reply. Even then a verified exit plus a free lock resolves closure.
            const closeHost = async (revoke, descriptor) => {
                let failed;
                try { await revoke(); } catch (error) { failed = error; }
                const previous = descriptor();
                if (previous) await registry.waitForSessionRelease(dataDir, accountId, previous);
                if (!failed) return;
                if (!account) throw failed;
                const found = registry.descriptorFor(dataDir, account);
                const hostGone = found.state === 'absent' || (found.state === 'stale'
                    && !registry.processIsLive(found.descriptor?.pid, found.descriptor?.starttime));
                if (!hostGone || registry.lockIsHeld(found.paths.lock)) throw failed;
            };
            if (wrk?.process?.persistentSession) {
                await closeHost(() => wrk.process.kill(), () => wrk.process.descriptor);
            }
            else if (account) {
                const found = await registry.connectSession(dataDir, account);
                if (found.state === 'present') {
                    await closeHost(async () => {
                        try { await found.client.call('revoke'); } finally { found.client.close(); }
                    }, () => found.descriptor);
                } else if (found.state === 'unknown' || (found.state === 'stale'
                    && registry.processIsLive(found.descriptor?.pid, found.descriptor?.starttime)))
                    throw new Error('Existing account session could not be verified for stop');
            }
        } finally {
            if (wrk) { settleWorkerRequests(wrk); if (workers[accountId] === wrk) delete workers[accountId]; }
        }
        return true;
    }

    async function tryAdoptAccountSession(accountOrId, options = {}) {
        if (!persistentMode) return { state: 'absent' };
        const id = String(typeof accountOrId === 'object' ? accountOrId.id : accountOrId);
        const checkConnection = facts => {
            const game = facts?.game;
            if (game?.terminal === true || game?.connected === false) return { state: 'offline', facts };
            if (game?.connected !== true) return { state: 'unknown' };
            return null;
        };
        if (sessionStarts.has(id)) return sessionStarts.get(id);
        const task = (async () => {
            let account = findAccount(id);
            if (!account || account.autoLogin === false) return { state: 'disabled' };
            if (options.isCurrent && !options.isCurrent()) return { state: 'cancelled' };
            account = deps.store.ensureAccountSessionMetadata(id) || account;
            const existing = workers[id];
            if (existing?.process?.persistentSession) {
                const sessionProcess = existing.process;
                const ownsExisting = () => workers[id] === existing && existing.process === sessionProcess
                    && !existing.stopping && (!options.isCurrent || options.isCurrent());
                let verified;
                try { await sessionProcess.ready;
                    if (!ownsExisting()) return { state: 'cancelled' };
                    let actual = await sessionProcess.refreshSession(); verified = actual;
                    if (!ownsExisting()) return { state: 'cancelled' };
                    const state = checkConnection(actual?.facts);
                    if (state && (options.connectedOnly || state.state === 'unknown')) return state;
                    if (actual.facts.game.terminal === true) { await stopPersistentSession(id, { preserveRecovery: true }); return { state: 'absent', recoveredOffline: true }; }
                    if (actual.facts.business?.ready !== true) actual = await sessionProcess.reloadBusiness();
                    if (!ownsExisting()) return { state: 'cancelled' };
                    existing.sessionFacts = actual.facts;
                    return { state: 'adopted', facts: actual.facts };
                } catch {
                    if (!ownsExisting()) return { state: 'cancelled' };
                    // A failed business replacement is not a broken manager
                    // socket. Retain the verified record for a bounded retry.
                    if (verified?.facts.game.connected === true && verified.facts.game.terminal !== true)
                        return { state: 'unhealthy', facts: verified.facts };
                    // Retain ownership until a live host can be verified. A
                    // temporary control failure must remain eligible for retry.
                }
            }
            await require('./session-worker-proxy').replayLifecycle({ dataDir, account, onLifecycle: event => handleSessionLifecycle(id, event) });
            const found = await require('./session-registry').connectSession(dataDir, account);
            if (found.state === 'absent' || (found.state === 'stale'
                && !require('./session-registry').processIsLive(found.descriptor?.pid, found.descriptor?.starttime))) {
                const registry = require('./session-registry');
                if (registry.lockIsHeld((found.paths || registry.pathsFor(dataDir, id)).lock)) return { state: 'unknown' };
                const unavailable = existing?.process?.attachFailed === true
                    || (existing?.process?.businessInitialized === true && existing.process.controlConnected === false);
                if (unavailable && workers[id] === existing && !existing.stopping) {
                    const binding = registry.bindingIdentity(account); const generation = account.credentialGeneration || '';
                    await existing.process.detach().catch(() => {});
                    const latest = findAccount(id);
                    if (!latest || latest.autoLogin === false || registry.bindingIdentity(latest) !== binding
                        || (latest.credentialGeneration || '') !== generation || (options.isCurrent && !options.isCurrent())) return { state: 'cancelled' };
                    if (workers[id] === existing && !existing.stopping) {
                        settleWorkerRequests(existing); delete workers[id];
                    }
                }
                return { state: 'absent' };
            }
            if (found.state !== 'present') return { state: 'unknown' };
            let actual;
            try { actual = await found.client.call('status'); } finally { found.client.close(); }
            if (options.isCurrent && !options.isCurrent()) return { state: 'cancelled' };
            const state = checkConnection(actual?.facts);
            if (state && (options.connectedOnly || state.state === 'unknown')) return state;
            if (actual.facts.game.terminal === true) {
                await stopPersistentSession(id, { preserveRecovery: true }); return { state: 'absent', recoveredOffline: true };
            }
            if (existing) {
                if (workers[id] !== existing) return { state: 'cancelled' };
                settleWorkerRequests(existing);
                await existing.process.detach().catch(() => {});
                if (options.isCurrent && !options.isCurrent()) return { state: 'cancelled' };
                if (workers[id] !== existing) return { state: 'cancelled' };
                delete workers[id];
            }
            const starting = startWorker(account, { adoptOnly: true });
            const replacement = workers[id];
            if (replacement && replacement !== existing) options.onRecordReplaced?.(existing, replacement);
            const started = await starting;
            return started ? { state: 'adopted', facts: workers[id]?.process?.sessionFacts } : { state: 'unknown' };
        })();
        sessionStarts.set(id, task);
        try { return await task; } catch { return { state: 'unknown' }; }
        finally { if (sessionStarts.get(id) === task) sessionStarts.delete(id); }
    }

    async function detachAll() {
        managerClosing = true;
        for (const id of businessRecoveries.keys()) cancelBusinessRecovery(id);
        scheduler.clearAll();
        for (const [id, wrk] of Object.entries(workers)) {
            if (!wrk.process?.persistentSession) continue;
            settleWorkerRequests(wrk);
            await wrk.process.detach();
            if (workers[id] === wrk) delete workers[id];
        }
    }

    scheduler.setIntervalTask('watchdog_tick', WATCHDOG_PING_MS, () => {
        const now = Date.now();
        for (const [accountId, wrk] of Object.entries(workers)) {
            if (!wrk || wrk.stopping) continue;
            if (now - Number(wrk.lastPongAt || 0) > WATCHDOG_TIMEOUT_MS) {
                if (persistentMode) {
                    wrk.lastPongAt = now;
                    queueBusinessRecovery(accountId, wrk.process, 'SESSION_BUSINESS_WATCHDOG');
                    continue;
                }
                const history = (restartHistory.get(accountId) || [])
                    .filter(at => now - at < 60 * 60 * 1000);
                if (history.length >= WATCHDOG_MAX_RESTARTS) {
                    stopWorkerForRecovery(accountId);
                    log('错误', `账号 ${wrk.name} Worker 连续无响应，已停止自动重启`, {
                        accountId, accountName: wrk.name
                    });
                    addAccountLog('worker_watchdog_stopped',
                        `Worker 一小时内已重启 ${WATCHDOG_MAX_RESTARTS} 次，停止账号`,
                        accountId, wrk.name);
                    continue;
                }
                history.push(now);
                restartHistory.set(accountId, history);
                const account = findAccount(accountId);
                log('错误', `账号 ${wrk.name} Worker 超过 90 秒无响应，正在自动重启`, {
                    accountId, accountName: wrk.name
                });
                if (account && !persistentMode) restartWorker(account);
                else if (account) {
                    wrk.lastPongAt = now;
                    tryAdoptAccountSession(account).catch(() => {});
                }
                continue;
            }
            try { wrk.process.send({ type: 'watchdog_ping', at: now }); } catch { }
        }
    }, { preventOverlap: true });

    /**
     * 调用 Worker API（RPC）
     */
    function callWorkerApi(accountId, method, ...args) {
        const wrk = workers[accountId];
        if (!wrk) return Promise.reject(new Error('账号未运行'));

        // 检查最后一个参数是否包含 _timeoutMs
        const lastArg = args.at(-1);
        const customTimeout = lastArg && typeof lastArg === 'object' && lastArg._timeoutMs;
        const timeoutMs = customTimeout
            ? Number(lastArg._timeoutMs) || 10000
            : 10000;

        const actualArgs = customTimeout ? args.slice(0, -1) : args;

        return new Promise((resolve, reject) => {
            const reqId = wrk.reqId++;
            // 计时器名带全局序号：换代后新记录 reqId 从 1 重置，按账号+reqId
            // 命名会重名并互相覆盖，导致旧请求永久悬挂
            const timerKey = `api_timeout_${  accountId  }_${  reqId  }_${  ++rpcTimerSeq}`;
            wrk.requests.set(reqId, { resolve, reject, timerKey });

            // API 超时保护
            scheduler.setTimeoutTask(timerKey, timeoutMs, () => {
                if (wrk.requests.has(reqId)) {
                    try { wrk.process.cancelApi?.(reqId); } catch { }
                    wrk.requests.delete(reqId);
                    reject(new Error('API Timeout'));
                }
            });

            wrk.process.send({
                type: 'api_call',
                id: reqId,
                method,
                args: actualArgs,
                ...(wrk.process.persistentSession && Number.isFinite(timeoutMs) ? { dispatchDeadlineAt: Date.now() + Math.max(0, timeoutMs) } : {}),
            });
        });
    }

    function canCleanStoppedAccount(account) {
        const id = String(account.id);
        if (workers[id] || sessionStarts.has(id) || pendingRestarts.has(id)) return false;
        if (!persistentMode) return true;
        const registry = require('./session-registry');
        const paths = registry.pathsFor(dataDir, id);
        try {
            if (registry.lockIsHeld(paths.lock)) return false;
            let host;
            try { host = registry.privateJson(paths.descriptor); }
            catch (error) { return error.code === 'ENOENT'; }
            return host?.version === 1 && host.accountId === id && Number.isSafeInteger(host.pid)
                && typeof host.starttime === 'string' && !!host.starttime
                && !registry.processIsLive(host.pid, host.starttime);
        } catch { return false; }
    }

    return {
        startWorker,
        stopWorker,
        restartWorker,
        callWorkerApi, tryAdoptAccountSession, detachAll, canCleanStoppedAccount
    };
}

module.exports = { createWorkerManager };
