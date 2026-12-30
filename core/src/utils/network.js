const { LOGIN_INIT_FAILED } = require('../runtime/connection-errors');
const { Buffer } = require('node:buffer');
const EventEmitter = require('node:events');
const { performance } = require('node:perf_hooks');
/**
 * WebSocket 网络层 - 连接/消息编解码/登录/心跳
 */

const process = require('node:process');
const WebSocket = require('ws');
const { CONFIG } = require('../config/config');
const { AceService } = require('../services/ace-service');
const { createScheduler } = require('../services/scheduler');
const { updateStatusFromLogin, updateStatusGold, updateStatusLevel } = require('../services/status');
const { recordOperation, recordTongQiGift, getTongQiGiftCount } = require('../services/stats');
const { types } = require('./proto');
const { toLong, toNum, syncServerTime, log, logWarn } = require('./utils');
const cryptoWasm = require('./crypto-wasm');
const { createGatewayToken } = require('./gateway-token');
const { TsdkRuntime } = require('./tsdk-runtime');
const requestGovernor = require('../services/request-governor');

const { CLIENT_VERSION_RE, isClientVersionUpgrade } = require('../runtime/client-runtime-version');
const PASSIVE_NOTIFICATIONS = new Set([
    'gamepb.achievepb.AchieveRedDotNotify',
    'gamepb.illustratedpb.IllustratedRewardRedDotNotifyV2',
    'gamepb.itempb.ItemUseDailyNotify',
    'gamepb.paypb.RechargeInfoNotify',
    'gamepb.avatarframepb.AvatarFrameRedDotNotify',
]);

function extractServerClientVersion(versionInfo) {
    const source = versionInfo && typeof versionInfo === 'object' ? versionInfo : {};
    const candidates = [source.version_force, source.version_recommend];
    for (const candidate of candidates) {
        const value = String(candidate || '').trim();
        if (CLIENT_VERSION_RE.test(value)) return value;
    }
    return '';
}

function applyServerVersionInfo(versionInfo) {
    const clientVersion = extractServerClientVersion(versionInfo);
    if (!isClientVersionUpgrade(CONFIG.platform, CONFIG.clientVersion, clientVersion)) return false;
    const previous = CONFIG.clientVersion;
    CONFIG.clientVersion = clientVersion;
    log('系统', `服务端版本信息已自动更新客户端版本: ${previous} -> ${clientVersion}`);
    networkEvents.emit('client_version_update', { clientVersion, previous });
    return true;
}

// 延迟加载 store 模块避免循环依赖
let storeModule = null;
function getStoreModule() {
    if (!storeModule) {
        storeModule = require('../models/store');
    }
    return storeModule;
}

// ============ 事件发射器 (用于推送通知) ============
const networkEvents = new EventEmitter();
let sessionTransportHooks = null;
function setSessionTransportHooks(hooks) { sessionTransportHooks = hooks; }
function sessionAuthorityError(serviceName, methodName) {
    if (!sessionTransportHooks?.assertSend) return null;
    try { sessionTransportHooks.assertSend(serviceName, methodName); return null; }
    catch (error) { error.isSessionAuthorityRejection = true; return error; }
}

// ============ 内部状态 ============
let ws = null;
let clientSeq = 1;
let serverSeq = 0;
const pendingCallbacks = new Map();
const activeRequests = new Map();
let nextRequestId = 0;
let requestGeneration = 0;
let requestsStopping = false;
// 风控探针观察：未知推送只记首次类型，不解析、不响应、不重试；上限避免恶意类型刷日志/内存。
const unknownNotifyTypes = new Set();
const MAX_UNKNOWN_NOTIFY_TYPES = 32;
let wsErrorState = { code: 0, at: 0, message: '' };
const networkScheduler = createScheduler('network');
let tsdkRuntime = null;
let aceService = null;
let initialGamePackInfo = '';

function logAce(level, message) {
    if (level === 'warn' || level === 'error') logWarn('ACE', message);
    else log('ACE', message);
}

function createTsdkRuntime(deviceProtocol) {
    const customDevice = deviceProtocol && deviceProtocol.enabled ? deviceProtocol : null;
    return new TsdkRuntime({
        accountId: process.env.FARM_ACCOUNT_ID,
        platform: CONFIG.platform,
        gameId: CONFIG.tsdkGameId,
        appKey: CONFIG.tsdkAppKey,
        deviceInfo: {
            deviceModel: customDevice && customDevice.deviceModel,
            deviceBrand: customDevice && customDevice.deviceBrand,
            deviceId: customDevice && customDevice.deviceId,
            deviceMac: customDevice && customDevice.deviceMac,
            imei: customDevice && customDevice.imei,
            platform: CONFIG.os,
        },
        logger: logAce,
    });
}

async function startSecurityRuntime(deviceProtocol) {
    stopSecurityRuntime('重新初始化');
    if (!CONFIG.tsdkAceEnabled) {
        throw new Error('TSDK/ACE 已通过 FARM_TSDK_ACE_ENABLED=false 关闭，网关请求不会使用伪造 Token');
    }
    tsdkRuntime = createTsdkRuntime(deviceProtocol);
    initialGamePackInfo = '';
    cryptoWasm.setRuntime(tsdkRuntime);
    await tsdkRuntime.init();
}

function startAceService() {
    if (!tsdkRuntime || !tsdkRuntime.ready) throw new Error('TSDK 尚未就绪');
    if (aceService) aceService.stop('重新启动');
    aceService = new AceService({
        runtime: tsdkRuntime,
        sendRequest: sendMsgAsync,
        isConnected,
        types,
        logger: logAce,
    });
    aceService.start();
}

function pauseAceReports() {
    if (aceService) aceService.pause();
}

function resumeAceReports() {
    if (aceService) aceService.resume();
}

function stopSecurityRuntime(reason = '停止') {
    if (aceService) {
        aceService.stop(reason);
        aceService = null;
    }
    if (tsdkRuntime) {
        tsdkRuntime.destroy();
        tsdkRuntime = null;
    }
    initialGamePackInfo = '';
    cryptoWasm.setRuntime(null);
}

function rejectAllPendingRequests(reason = '请求被中断') {
    const stopping = requestsStopping;
    requestsStopping = true;
    requestGeneration += 1;
    delete userState.loginScene;
    const requests = Array.from(activeRequests.values());
    // Capture legacy callbacks too; preparing requests have not entered the
    // response map yet and must be cancelled before scheduler.clearAll().
    const ownedCallbacks = new Set(requests.map(request => request.receive));
    const entries = Array.from(pendingCallbacks.entries()).filter(([, callback]) => !ownedCallbacks.has(callback));
    pendingCallbacks.clear();
    for (const request of requests) {
        try { request.finish(new Error(reason)); } catch { /* Cancel every request. */ }
    }
    for (const [, callback] of entries) {
        try {
            callback(new Error(reason));
        } catch {
            // ignore callback failure
        }
    }
    requestsStopping = stopping;
    return requests.length + entries.length;
}

// ============ 用户状态 (登录后设置) ============
const userState = {
    gid: 0,
    name: '',
    level: 0,
    gold: 0,
    exp: 0,
    coupon: 0, // 点券(ID:1002)
    diamond: 0, // 钻石(ID:1004)
    goldBean: 0, // 金豆豆(ID:1005)
    openId: '',
    avatar: '',
};

function getUserState() { return userState; }
function getWsErrorState() { return { ...wsErrorState }; }
function setWsErrorState(code, message) {
    wsErrorState = { code: Number(code) || 0, at: Date.now(), message: message || '' };
}
function clearWsErrorState() {
    wsErrorState = { code: 0, at: 0, message: '' };
}

function logLoginSummary(loginTimeMs) {
    const lines = [
        `GID: ${userState.gid}`,
        `昵称: ${userState.name}`,
        `等级: ${userState.level}`,
        `金币: ${userState.gold}`,
    ];
    if (loginTimeMs) {
        lines.push(`时间: ${new Date(loginTimeMs).toLocaleString()}`);
    }
    log('系统', `登录摘要\n${lines.join('\n')}`);
}

// The business layer owns the optional read. Never apply a late balance to
// a replacement connection, even when it belongs to the same player.
async function loadInitialWallet() {
    const socket = ws;
    const player = userState.gid;
    try {
        if (sessionTransportHooks?.onInitialBag) { await sessionTransportHooks.onInitialBag(); return; }
        if (!savedWalletReader) return;
        const wallet = await savedWalletReader(userState);
        if (networkStopped || ws !== socket || userState.gid !== player) return;
        if (wallet.diamond !== undefined) userState.diamond = wallet.diamond;
        if (wallet.goldBean !== undefined) userState.goldBean = wallet.goldBean;
    } catch { /* A failed balance read must not interrupt login. */ }
}

function hasOwn(obj, key) {
    return !!obj && Object.hasOwn(obj, key);
}

// ============ 消息编解码 ============
// async function encodeMsg(serviceName, methodName, bodyBytes) {
async function prepareMsgBody(bodyBytes) {
    let finalBody = bodyBytes || Buffer.alloc(0);
    if (finalBody.length > 0) {
        finalBody = await cryptoWasm.encryptBuffer(finalBody);
    }
    return finalBody;
}

function encodeMsg(serviceName, methodName, finalBody, clientSeqValue) {
    const gatewayToken = initialGamePackInfo || createGatewayToken();
    initialGamePackInfo = '';
    const msg = types.GateMessage.create({
        meta: {
            service_name: serviceName,
            method_name: methodName,
            message_type: 1,
            // client_seq: toLong(clientSeq),
            client_seq: toLong(clientSeqValue),
            server_seq: toLong(serverSeq),
        },
        body: finalBody,
        auth_token: gatewayToken,
    });
    // clientSeq++;
    return types.GateMessage.encode(msg).finish();
}

function businessPauseError(serviceName, methodName) {
    // Exact connection-maintenance methods only; no method-name-only exemption.
    if (serviceName === 'gamepb.userpb.UserService'
        && (methodName === 'Heartbeat' || methodName === 'Login' || methodName === 'PlayerLogin')) return null;
    if (serviceName === 'gamepb.globalscenepb.GlobalSceneService'
        && methodName === 'PlayerSceneLogin') return null;
    const remain = getStoreModule().getWirePauseRemainMs(process.env.FARM_ACCOUNT_ID || '');
    if (!(remain > 0)) return null;
    const error = new Error('当前处于重点防护，业务请求已暂停，请到点后重试');
    error.code = 'LOCAL_BUSINESS_PAUSED';
    error.pauseRemainMs = remain;
    return error;
}

function createSendContext(methodName, callback, timeout = undefined) {
    // Internal identity may be allocated before reentrant guards; protocol
    // sequence numbers belong only to requests that actually reach the socket.
    const id = ++nextRequestId;
    const socket = ws;
    const generation = requestGeneration;
    const value = Number(timeout);
    const duration = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    const deadline = timeout === undefined ? Infinity : performance.now() + duration;
    const timeoutKey = `request_timeout_${id}`;
    let settled = false;
    const current = () => socket === ws && generation === requestGeneration
        && !requestsStopping && !networkStopped && socket?.readyState === WebSocket.OPEN;
    const timeoutError = () => Object.assign(new Error(`请求超时: ${methodName} (seq=${request.seq ?? '未发送'}, pending=${pendingCallbacks.size})`), { code: 'LOCAL_REQUEST_TIMEOUT' });
    const connectionError = () => Object.assign(new Error(`连接已关闭或变更: ${methodName}`), { code: 'LOCAL_CONNECTION_CHANGED' });
    const request = { id, seq: null, socket, current, sent: false, expectsReply: typeof callback === 'function',
        finish(error, body, meta) {
            if (settled) return false;
            // A response can be delivered before an overdue timer callback.
            if (!error && !current()) error = connectionError();
            if (!error && performance.now() >= deadline) error = timeoutError();
            settled = true;
            activeRequests.delete(id);
            if (request.seq !== null && pendingCallbacks.get(request.seq) === request.receive) {
                pendingCallbacks.delete(request.seq);
            }
            networkScheduler.clear(timeoutKey);
            if (callback) callback(error, body, meta);
            return true;
        },
        check() {
            if (settled) return false;
            if (!current()) { request.finish(connectionError()); return false; }
            if (performance.now() >= deadline) { request.finish(timeoutError()); return false; }
            return true;
        },
        receive(error, body, meta) {
            if (request.check()) request.finish(error, body, meta);
        },
    };
    activeRequests.set(id, request);
    if (timeout !== undefined) networkScheduler.setTimeoutTask(timeoutKey, duration, () => request.finish(timeoutError()));
    return request;
}

async function sendWithContext(serviceName, methodName, bodyBytes, request, automaticFruitSaleScope, options = {}) {
    try {
        if (!request.check()) return false;
        const beforeEncoding = sessionAuthorityError(serviceName, methodName)
            || businessPauseError(serviceName, methodName);
        if (beforeEncoding) { request.finish(beforeEncoding); return false; }
        if (!request.check()) return false;
        const preparedBody = await prepareMsgBody(bodyBytes);
        if (!request.check()) return false;
        const beforeSend = automaticFruitSaleScope === undefined && (sessionAuthorityError(serviceName, methodName)
            || businessPauseError(serviceName, methodName));
        if (beforeSend) { request.finish(beforeSend); return false; }
        if (!request.check()) return false;
        if (pendingCallbacks.size >= 10) {
            request.finish(Object.assign(new Error(`请求队列已满: ${methodName} (pending=${pendingCallbacks.size})`), { isLocalRequestRejection: true }));
            return false;
        }
        const seq = clientSeq;
        const encoded = encodeMsg(serviceName, methodName, preparedBody, seq);
        if (automaticFruitSaleScope !== undefined) {
            const store = getStoreModule();
            const accountId = process.env.FARM_ACCOUNT_ID || '';
            if (!store.isAutomationOn('sell', accountId) || store.getSellFruitScope(accountId) !== automaticFruitSaleScope
                || store.getPauseRemainMs(accountId) > 0 || require('../services/own-priority-scope').isActive()
                || requestGovernor.urgentModeActive()) {
                request.finish(Object.assign(new Error('自动出售设置或当前保护状态已变化'), { code: 'COMMERCE_PAUSED' }));
                return false;
            }
            const finalPause = businessPauseError(serviceName, methodName) || sessionAuthorityError(serviceName, methodName);
            if (finalPause) { request.finish(finalPause); return false; }
        }
        if (options && Object.hasOwn(options, 'linkedHarvestGuard')) {
            const error = require('../runtime/linked-account-wire').linkedHarvestSendError({
                guard: options.linkedHarvestGuard, service: serviceName, method: methodName, body: bodyBytes,
                account: String(process.env.FARM_ACCOUNT_ID || ''), gameGid: userState.gid, platform: CONFIG.platform,
                types, store: getStoreModule(),
            });
            if (error) { request.finish(error); return false; }
        }
        // Recheck after all synchronous guards; their IO may consume the budget.
        if (!request.check()) return false;
        // No await or user guard between committing the wire identity and
        // attempting send. A send attempt may have written bytes even if it
        // throws, so its sequence must never be rolled back or reused.
        clientSeq += 1;
        request.seq = seq;
        if (request.expectsReply) pendingCallbacks.set(request.seq, request.receive);
        request.sent = true;
        request.socket.send(encoded);
        if (!request.expectsReply) request.finish();
        return true;
    } catch (error) {
        if (request.check()) request.finish(error);
        return false;
    }
}

async function sendMsg(serviceName, methodName, bodyBytes, callback) {
    // Direct Login keeps its existing lack of a response-timeout parameter.
    return sendWithContext(serviceName, methodName, bodyBytes, createSendContext(methodName, callback));
}

let ranchSceneControl;
let ranchSocket;
let ranchSocketEpoch = 0;
const ranchProcessIdentity = require('node:crypto').randomUUID();
function getRanchSceneControl() {
    if (!ranchSceneControl) ranchSceneControl = require('../runtime/ranch-scene-binding').bindRanchScene({
        send: (service, method, body, timeout, options) => sendMsgAsync(service, method, body, timeout, options),
        identity: () => {
            const current = getWs();
            if (current !== ranchSocket) { ranchSocket = current; ranchSocketEpoch++; }
            return { key: `${ranchProcessIdentity}:${ranchSocketEpoch}`, connected: isConnected(), level: userState.level,
                unlockedSceneIds: userState.loginScene?.unlockedSceneIds, revision: 0 };
        },
        profile: () => requestGovernor.getRequestProfile(), urgent: () => requestGovernor.urgentModeActive(),
        onFarmRestored: () => networkEvents.emit('ranchSceneRestored'),
    });
    return ranchSceneControl;
}
function sendSceneAwareRpc(service, method, body, timeout, options) {
    if (process.env.FARM_SESSION_ROLE === 'host') return sendMsgAsync(service, method, body, timeout, options);
    return getRanchSceneControl().send(service, method, body, timeout, options);
}

/** Promise 版发送 */
function sendMsgAsync(serviceName, methodName, bodyBytes, timeout = 20000, options = {}) {
    return new Promise((resolve, reject) => {
        const automaticFruitSaleScope = serviceName === 'gamepb.itempb.ItemService' && methodName === 'Sell'
            ? options.automaticFruitSaleScope : undefined;
        const friend = requestGovernor.isFriendRequest(serviceName, methodName, bodyBytes, userState.gid);
        const rosterLane = requestGovernor.getRosterReadLane(serviceName, methodName, bodyBytes);
        let releaseRosterRead;
        const request = createSendContext(methodName, (err, body, meta) => {
            releaseRosterRead?.();
            if (err) {
                // A socket.send attempt can have written bytes even if it throws.
                if (automaticFruitSaleScope !== undefined && !request.sent) err.isLocalRequestRejection = true;
                if (request.current() && (request.sent || err.code === 'LOCAL_REQUEST_TIMEOUT')
                    && err.code !== 'LOCAL_BUSINESS_PAUSED'
                    && err.isSessionAuthorityRejection !== true && err.isLocalRequestRejection !== true) {
                    const breakerExempt = options.breakerExemptBusinessError === true && err.isServerBusinessError === true;
                    requestGovernor.recordSent(serviceName, methodName, false, Date.now(), { breakerExempt, friend, rosterLane });
                }
                reject(err);
            } else {
                requestGovernor.recordSent(serviceName, methodName, true, Date.now(), { friend, rosterLane });
                resolve({ body, meta });
            }
        }, timeout);
        try {
            if (!request.check()) return;
            const authority = sessionAuthorityError(serviceName, methodName);
            if (authority) { request.finish(authority); return; }
            const paused = businessPauseError(serviceName, methodName);
            if (paused) { request.finish(paused); return; }
            // 请求治理：硬预算过闸 + 异常画像（白名单放行；预算拒绝走正常错误路径）。
            // 注意：被预算拦截的请求不会计入失败窗口，避免降速阈值自我强化。
            const gate = requestGovernor.checkRequest(serviceName, methodName, Date.now(), { friend, rosterLane, reserve: true });
            releaseRosterRead = gate.release;
            if (!gate.allowed) {
                const governedError = new Error(`请求被治理器拦截(${gate.reason}): ${methodName}`);
                // 结构化标记（严格布尔 + 白名单类别）：仅供本地读取观测/警告聚合识别。
                // 不改错误文案、治理决策或发送流程；非预算拒绝不会走到这里。
                if (GOVERNED_BUDGET_REASONS.has(gate.reason)) {
                    governedError.isGovernedRejection = true;
                    governedError.governedReason = gate.reason;
                    if (gate.retryAt) governedError.governedRetryAt = gate.retryAt;
                }
                // Local policy rejection must not enter the communication breaker.
                governedError.isLocalRequestRejection = true;
                request.finish(governedError);
                return;
            }
            if (!request.check()) return;
            if (pendingCallbacks.size >= 10) {
                const error = new Error(`请求队列已满: ${methodName} (pending=${pendingCallbacks.size})`);
                error.isLocalRequestRejection = true;
                request.finish(error);
                return;
            }
            sendWithContext(serviceName, methodName, bodyBytes, request, automaticFruitSaleScope, options).catch(error => request.finish(error));
        } catch (error) { request.finish(error); }
    });
}

// ============ 消息处理 ============
// LandsNotify 推送不带 reason 字段（proto 只有 lands+host_gid），落地时
// 直接解码地块状态做触发源判别（2026-09-28 定标观察：系统自动长草/缺水
// 不触发推送，推送≈有人操作；草/虫 owner 即操作者 gid）。
function summarizeLandsForLog(lands) {
    return (lands || []).map(land => {
        const p = land && land.plant;
        if (!p) return `地${toNum(land && land.id)}:空地`;
        const gids = (arr) => (arr || []).map(toNum).filter(Boolean).join(',');
        const bits = [`地${toNum(land.id)}:${p.name || toNum(p.id)}`];
        if (toNum(p.dry_num) > 0) bits.push(`缺水${toNum(p.dry_num)}`);
        const weed = gids(p.weed_owners);
        const insect = gids(p.insect_owners);
        const stealers = gids(p.stealers);
        if (weed) bits.push(`草by[${weed}]`);
        if (insect) bits.push(`虫by[${insect}]`);
        if (stealers) bits.push(`偷by[${stealers}]`);
        const items = (p.social_items || [])
            .map(it => `${toNum(it && it.owner_gid)}:${toNum(it && it.item_id)}x${toNum(it && it.count)}`)
            .filter(Boolean);
        if (items.length) bits.push(`道具[${items.join(',')}]`);
        return bits.join(' ');
    }).join(' | ');
}

function handleMessage(data) {
    try {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const msg = types.GateMessage.decode(buf);
        const meta = msg.meta;
        if (!meta) return;

        if (meta.server_seq) {
            const seq = toNum(meta.server_seq);
            if (seq > serverSeq) serverSeq = seq;
        }

        const msgType = meta.message_type;

        // Notify
        if (msgType === 3) {
            handleNotify(msg);
            return;
        }

        // Response
        if (msgType === 2) {
            const errorCode = toNum(meta.error_code);
            const clientSeqVal = toNum(meta.client_seq);

            const cb = pendingCallbacks.get(clientSeqVal);
            if (cb) {
                pendingCallbacks.delete(clientSeqVal);
                if (errorCode !== 0) {
                    const error = new Error(`${meta.service_name}.${meta.method_name} 错误: code=${errorCode} ${meta.error_message || ''}`);
                    error.isServerBusinessError = true;
                    error.serverErrorCode = errorCode;
                    cb(error);
                } else {
                    cb(null, msg.body, meta);
                }
                return;
            }

            if (errorCode !== 0) {
                logWarn('错误', `${meta.service_name}.${meta.method_name} code=${errorCode} ${meta.error_message || ''}`);
            }
        }
    } catch (err) {
        logWarn('解码', err.message);
    }
}

function handleNotify(msg) {
    if (!msg.body || msg.body.length === 0) return;
    try {
        const event = types.EventMessage.decode(msg.body);
        const type = event.message_type || '';
        const eventBody = event.body;
        try {
            // Persistent sessions relay these through their host. Thread and
            // fork workers run the decoder and the wallet listener together.
            if (sessionTransportHooks?.onRawNotify) sessionTransportHooks.onRawNotify(type, eventBody);
            else if (type === 'gamepb.paypb.RechargeInfoNotify' || type === 'gamepb.itempb.ItemNotify')
                networkEvents.emit('raw_notify', { type, body: eventBody });
        } catch { /* Preserve canonical notify handling. */ }

        if (process.env.FARM_SESSION_ROLE !== 'host' && ranchSceneControl && type.includes('TaskInfoNotify')
            && !ranchSceneControl.acceptsEvent('taskInfoNotify')) return;

        // 被踢下线
        if (type.includes('Kickout')) {
            delete userState.loginScene;
            log('推送', `被踢下线! ${type}`);
            try {
                const notify = types.KickoutNotify.decode(eventBody);
                log('推送', `原因: ${notify.reason_message || '未知'}（code=${notify.reason || 0}）`);
                networkEvents.emit('kickout', {
                    type,
                    code: toNum(notify.reason),
                    reason: notify.reason_message || '未知',
                });
            } catch { }
            return;
        }

        // 土地状态变化 (被放虫/放草/偷菜等)
        if (type.includes('LandsNotify')) {
            try {
                const notify = types.LandsNotify.decode(eventBody);
                const hostGid = toNum(notify.host_gid);
                const lands = notify.lands || [];
                if (lands.length > 0) {
                    // 如果是自己的农场，触发事件
                    if (hostGid === userState.gid || hostGid === 0) {
                        log('系统', `收到自家 LandsNotify（${lands.length} 块地）`, {
                            module: 'system', event: 'lands_notify_rx', hostGid, lands: lands.length,
                            detail: summarizeLandsForLog(lands),
                        });
                        networkEvents.emit('landsChanged', lands);
                    } else {
                        // 好友农场变化推送（若服务器下发）：催熟/施肥的事件驱动感知。
                        // 2026-09-22 驻留实验：此日志用于验证服务器是否向"在农场里的
                        // 访客"推送好友农场变化——这是唯一可能的真·trigger 通道。
                        log('好友', `收到好友 LandsNotify：GID ${hostGid}（${lands.length} 块地变化）`, {
                            module: 'friend', event: 'friend_lands_notify_rx', hostGid, lands: lands.length,
                            detail: summarizeLandsForLog(lands),
                        });
                        networkEvents.emit('friendLandsChanged', { hostGid, lands });
                    }
                }
            } catch { }
            return;
        }

        if (type.includes('PendingGiftCountNotify')) {
            try {
                const notify = types.PendingGiftCountNotify.decode(eventBody);
                networkEvents.emit('dogSkillGiftPending', Math.max(0, toNum(notify.count)));
            } catch { }
            return;
        }

        // 物品变化通知 (经验/金币等)
        if (type.includes('ItemNotify')) {
            try {
                const notify = types.ItemNotify.decode(eventBody);
                const items = notify.items || [];
                for (const itemChg of items) {
                    const item = itemChg.item;
                    if (!item) continue;
                    const id = toNum(item.id);
                    const count = toNum(item.count);
                    const delta = toNum(itemChg.delta);
                    
                    // 仅使用 ID=1101 作为经验值标准
                    if (id === 1101) {
                        // 优先使用总量；若仅有 delta 也可累加
                        if (count > 0) userState.exp = count;
                        else if (delta !== 0) userState.exp = Math.max(0, Number(userState.exp || 0) + delta);
                        // 这里调用 updateStatusLevel 会触发 status.js -> worker.js -> stats.js 的更新流程
                        updateStatusLevel(userState.level, userState.exp);
                    } else if (id === 1 || id === 1001) {
                        // 金币通知有时只有 delta 没有总量，避免把未提供总量误当 0 覆盖
                        if (count > 0) {
                            userState.gold = count;
                        } else if (delta !== 0) {
                            userState.gold = Math.max(0, Number(userState.gold || 0) + delta);
                        }
                        updateStatusGold(userState.gold);
                    } else if (id === 1002) {
                        // 点券
                        if (count > 0) {
                            userState.coupon = count;
                        } else if (delta !== 0) {
                            userState.coupon = Math.max(0, Number(userState.coupon || 0) + delta);
                        }
                    } else if (id === 1005) {
                        // 金豆豆
                        if (count > 0) {
                            userState.goldBean = count;
                        } else if (delta !== 0) {
                            userState.goldBean = Math.max(0, Number(userState.goldBean || 0) + delta);
                        }
                    } else if (id === 1004) {
                        // 钻石
                        if (count > 0) {
                            userState.diamond = count;
                        } else if (delta !== 0) {
                            userState.diamond = Math.max(0, Number(userState.diamond || 0) + delta);
                        }
                    } else if (id === 101351) {
                        // 同气连枝礼包 - 帮忙好友时有概率获得
                        if (delta > 0 || count > 0) {
                            const giftDelta = delta > 0 ? delta : (count > 0 ? 1 : 0);
                            recordTongQiGift(giftDelta);
                            const currentCount = getTongQiGiftCount();
                            log('好友', `获得同气连枝礼包 +${giftDelta} (今日: ${currentCount})`, {
                                module: 'friend',
                                event: '同气连枝礼包',
                                result: 'ok',
                                count: giftDelta,
                                dailyTotal: currentCount,
                            });
                        }
                    }
                }
            } catch { }
            return;
        }

        // 基本信息变化 (升级等)
        if (type.includes('BasicNotify')) {
            try {
                const notify = types.BasicNotify.decode(eventBody);
                if (notify.basic) {
                    const oldLevel = userState.level;
                    if (hasOwn(notify.basic, 'level')) {
                        const nextLevel = toNum(notify.basic.level);
                        if (Number.isFinite(nextLevel) && nextLevel > 0) userState.level = nextLevel;
                    }
                    let shouldUpdateGoldView = false;
                    if (hasOwn(notify.basic, 'gold')) {
                        const nextGold = toNum(notify.basic.gold);
                        if (Number.isFinite(nextGold) && nextGold >= 0) {
                            userState.gold = nextGold;
                            shouldUpdateGoldView = true;
                        }
                    }
                    if (hasOwn(notify.basic, 'exp')) {
                        const exp = toNum(notify.basic.exp);
                        if (Number.isFinite(exp) && exp >= 0) {
                            userState.exp = exp;
                            updateStatusLevel(userState.level, exp);
                        }
                    }
                    if (shouldUpdateGoldView) {
                        updateStatusGold(userState.gold);
                    }
                    if (userState.level !== oldLevel) {
                        recordOperation('levelUp', 1);
                    }
                }
            } catch { }
            return;
        }

        // 好友申请通知 (微信同玩)
        if (type.includes('FriendApplicationReceivedNotify')) {
            try {
                const notify = types.FriendApplicationReceivedNotify.decode(eventBody);
                const applications = notify.applications || [];
                if (applications.length > 0) {
                    networkEvents.emit('friendApplicationReceived', applications);
                }
            } catch { }
            return;
        }

        // 好友添加成功通知
        if (type.includes('FriendAddedNotify')) {
            try {
                const notify = types.FriendAddedNotify.decode(eventBody);
                const friends = notify.friends || [];
                if (friends.length > 0) {
                    const names = friends.map(f => f.name || f.remark || `GID:${toNum(f.gid)}`).join(', ');
                    log('好友', `新好友: ${names}`);
                    networkEvents.emit('friendAdded', {
                        friends, selfGid: userState.gid, accountId: process.env.FARM_ACCOUNT_ID || '',
                    });
                }
            } catch { }
            return;
        }

        // 商品解锁通知 (升级后解锁新种子等)
        if (type.includes('GoodsUnlockNotify')) {
            try {
                const notify = types.GoodsUnlockNotify.decode(eventBody);
                const goods = notify.goods_list || [];
                if (goods.length > 0) {
                    networkEvents.emit('goodsUnlockNotify', goods);
                }
            } catch { }
            return;
        }

        // 任务状态变化通知
        if (type.includes('TaskInfoNotify')) {
            try {
                const notify = types.TaskInfoNotify.decode(eventBody);
                if (notify.task_info) {
                    networkEvents.emit('taskInfoNotify', notify.task_info);
                }
            } catch { }
            
            return;
        }

        if (PASSIVE_NOTIFICATIONS.has(type)) return;

        // 未识别推送绝不触发新接口或重试，只留一条有界证据给下一轮安全巡检。
        const safeType = String(type || '(empty)')
            .replace(/[^\w.$/-]/g, '?')
            .slice(0, 160);
        if (unknownNotifyTypes.size < MAX_UNKNOWN_NOTIFY_TYPES && !unknownNotifyTypes.has(safeType)) {
            unknownNotifyTypes.add(safeType);
            logWarn('推送', `收到未识别推送类型，仅记录且不响应/不重试: ${safeType}`, {
                module: 'network',
                event: '未知推送风险',
                notifyType: safeType,
                bodyBytes: eventBody ? eventBody.length : 0,
            });
        }
    } catch (e) {
        logWarn('推送', `解码失败: ${e.message}`);
    }
}

// ============ 登录 ============
// 客户端 1.15 起登录拆成两段：先用 PlayerLogin 取账号信息，再用 PlayerSceneLogin
// 进入农场场景。1.18 客户端继续发旧版 Login 会被网关按过期客户端踢下线
// （KickoutNotify code=10「客户端版本过低」），所以按客户端版本二选一。
function usesPlayerSceneLogin(clientVersion = CONFIG.clientVersion) {
    const match = /^(\d+)\.(\d+)/.exec(String(clientVersion || '').trim());
    if (!match) return false;
    const major = Number(match[1]); const minor = Number(match[2]);
    return major > 1 || (major === 1 && minor >= 15);
}

function isWechatPlatform() {
    return ['wx', 'wechat'].includes(String(CONFIG.platform || '').toLowerCase());
}

function buildLoginDeviceInfo(deviceProtocol) {
    const customDevice = deviceProtocol && deviceProtocol.enabled ? deviceProtocol : null;
    if (!customDevice) {
        return {
            client_version: CONFIG.clientVersion,
            sys_software: 'iOS 26.2.1',
            network: 'wifi',
            memory: '7672',
            device_id: 'iPhone X<iPhone18,3>',
        };
    }

    const brand = String(customDevice.deviceBrand || '').trim();
    const model = String(customDevice.deviceModel || '').trim();
    const deviceId = String(customDevice.deviceId || '').trim();
    const imei = String(customDevice.imei || '').trim();
    const mac = String(customDevice.deviceMac || '').trim();
    return {
        client_version: CONFIG.clientVersion,
        sys_software: /android/i.test(customDevice.userAgent || '') ? 'Android' : CONFIG.os,
        sys_hardware: [brand, model].filter(Boolean).join(' '),
        network: 'wifi',
        memory: '7672',
        device_id: deviceId || mac || imei || [brand, model].filter(Boolean).join(' '),
    };
}

function buildLoginBody(deviceProtocol, modern) {
    const deviceInfo = buildLoginDeviceInfo(deviceProtocol);
    if (modern) {
        return types.PlayerLoginRequest.encode(types.PlayerLoginRequest.create({
            sharer_id: toLong(0),
            sharer_open_id: '',
            device_info: deviceInfo,
            share_cfg_id: toLong(0),
            // 微信独立 Code 不提供入口场景；QQ 保留原入口场景值。
            scene_id: isWechatPlatform() ? undefined : '1234567',
            report_data: {
                minigame_channel: isWechatPlatform() ? 'other' : 'other-qq',
                minigame_platid: 2,
            },
            share_key: '',
            game_scene_id: 1,
        })).finish();
    }
    return types.LoginRequest.encode(types.LoginRequest.create({
        sharer_id: toLong(0),
        sharer_open_id: '',
        device_info: deviceInfo,
        share_cfg_id: toLong(0),
        scene_id: '1256',
        report_data: {
            callback: '', cd_extend_info: '', click_id: '', clue_token: '',
            minigame_channel: 'other', minigame_platid: 2, req_id: '', trackid: '',
        },
    })).finish();
}

// 登录第二阶段：进入农场场景。场景登录完成前业务请求会被服务端拒绝。
async function loginGameScene(globalSceneId, current) {
    const sceneId = Number(globalSceneId) || 1;
    const body = types.PlayerSceneLoginRequest.encode(
        types.PlayerSceneLoginRequest.create({ global_scene_id: sceneId })
    ).finish();
    const { body: replyBody } = await sendMsgAsync(
        'gamepb.globalscenepb.GlobalSceneService', 'PlayerSceneLogin', body, 10000
    );
    if (!current()) return;
    const reply = types.PlayerSceneLoginReply.decode(replyBody);
    if (toNum(reply.global_scene_id) !== sceneId) {
        throw new Error(`场景登录回包异常: global_scene_id=${toNum(reply.global_scene_id)}`);
    }
    const serverTime = toNum(reply.server_time);
    if (serverTime > 0) syncServerTime(serverTime > 1e12 ? serverTime : serverTime * 1000);
    return reply;
}

async function sendLogin(onLoginSuccess, deviceProtocol) {
    delete userState.loginScene;
    const socket = ws;
    const generation = requestGeneration;
    const current = () => socket === ws && generation === requestGeneration
        && !networkStopped && !requestsStopping && isConnected();
    const modern = usesPlayerSceneLogin();
    const body = buildLoginBody(deviceProtocol, modern);

    await sendMsg('gamepb.userpb.UserService', modern ? 'PlayerLogin' : 'Login', body, async (err, bodyBytes, _meta) => {
        if (!current()) return;
        if (err) {
            log('登录', `失败: ${err.message}`);
            // 如果是验证失败，直接退出进程
            if (err.message.includes('code=')) {
                log('系统', '账号验证失败，即将停止运行...');
                networkScheduler.setTimeoutTask('login_error_exit', 1000, () => { if (current()) process.exit(0); });
            }
            return;
        }
        let stage = '解码登录回包';
        try {
            const reply = (modern ? types.PlayerLoginReply : types.LoginReply).decode(bodyBytes);
            stage = '初始化登录会话';
            const player = toNum(reply.basic?.gid);
            if (!Number.isInteger(player) || player <= 0) throw new Error('登录回包缺少有效玩家身份');
            applyServerVersionInfo(reply.version_info);
            clearWsErrorState();
            userState.gid = player;
            userState.name = reply.basic.name || '未知';
            userState.level = toNum(reply.basic.level);
            userState.gold = toNum(reply.basic.gold);
            userState.exp = toNum(reply.basic.exp);
            userState.openId = String(reply.basic.open_id || '').trim();
            userState.avatar = String(reply.basic.avatar_url || '').trim();
            if (tsdkRuntime && userState.openId) {
                stage = '初始化安全组件';
                tsdkRuntime.bindUser(userState.openId);
                initialGamePackInfo = tsdkRuntime.getEncryptedInitInfo();
                logAce('info', `ACE 用户身份已绑定：初始化凭据长度 ${initialGamePackInfo.length}`);
            }

            // 更新状态栏
            updateStatusFromLogin({
                gid: userState.gid,
                name: userState.name,
                level: userState.level,
                gold: userState.gold,
                exp: userState.exp,
                openId: userState.openId,
                avatar: userState.avatar,
            });

            log('系统', `登录成功: ${userState.name} (Lv${userState.level})`);

            let loginTimeMs = 0;
            if (reply.time_now_millis) {
                const loginTime = toNum(reply.time_now_millis);
                loginTimeMs = loginTime > 1e12 ? loginTime : loginTime * 1000;
                syncServerTime(loginTimeMs);
            }
            logLoginSummary(loginTimeMs);

            // 两段式登录必须先把农场场景登录完成，业务请求才能下发。
            let sceneReady = !modern;
            if (modern) {
                stage = '农场场景登录';
                try {
                    await loginGameScene(1, current);
                    if (!current()) return;
                    sceneReady = true;
                    log('登录', '农场场景登录完成');
                } catch (sceneError) {
                    if (!current()) return;
                    log('登录', `农场场景登录失败: ${sceneError.message}`, {
                        module: 'system', event: 'login_scene_error', stage: 'scene',
                    });
                }
            }

            // 登录后主动获取背包中的金豆豆数量
            void loadInitialWallet();

            if (!current()) return;
            stage = '启动登录后服务';
            startHeartbeat();
            startAceService();
            if (sceneReady) reconnectAttempts = 0;
            // 仅记录本次正常登录中服务端列出的编号。缺项和空列表都不能证明某场景未解锁。
            const ids = reply.unlocked_scene_ids;
            if (modern && sceneReady && current() && Array.isArray(ids) && ids.length > 0 && ids.length <= 64
                && ids.every(id => Number.isInteger(id) && id > 0 && id <= 0x7FFFFFFF)) {
                userState.loginScene = { farmConfirmedAt: Date.now(), unlockedSceneIds: [...new Set(ids)].sort((a, b) => a - b) };
            }
            if (onLoginSuccess) onLoginSuccess();
        } catch (e) {
            if (!current()) return;
            logWarn('登录', `${stage}失败: ${e.message}`, { event: 'login_init_failed', stage });
            networkEvents.emit('ws_error', { code: LOGIN_INIT_FAILED, message: stage });
            if (current()) stopNetwork();
        }
    });
}

// ============ 心跳 ============
let lastHeartbeatResponse = Date.now();
let heartbeatMissCount = 0;
const HEARTBEAT_TIMEOUT = 30000;
const MAX_HEARTBEAT_MISS = 3;

function startHeartbeat() {
    networkScheduler.clear('heartbeat_interval');
    lastHeartbeatResponse = Date.now();
    heartbeatMissCount = 0;

    networkScheduler.setIntervalTask('heartbeat_interval', CONFIG.heartbeatInterval, () => {
        if (!userState.gid) return;
        const socket = ws;
        const generation = requestGeneration;

        const timeSinceLastResponse = Date.now() - lastHeartbeatResponse;
        if (timeSinceLastResponse > HEARTBEAT_TIMEOUT) {
            heartbeatMissCount++;
            logWarn('心跳', `连接可能已断开 (${Math.round(timeSinceLastResponse/1000)}s 无响应, miss=${heartbeatMissCount}/${MAX_HEARTBEAT_MISS}, pending=${pendingCallbacks.size})`);
            if (heartbeatMissCount >= MAX_HEARTBEAT_MISS) {
                if (!ws || ws.readyState !== WebSocket.OPEN) {
                    log('心跳', '连接已关闭，立即重连...');
                } else {
                    log('心跳', '心跳超时，关闭连接并重连...');
                    try { ws.close(); } catch { }
                }
                networkEvents.emit('disconnect', { code: 'heartbeat_timeout' });
                rejectAllPendingRequests('连接超时，已清理');
                reconnect(null);
                return;
            }
        }

        const body = types.HeartbeatRequest.encode(types.HeartbeatRequest.create({
            gid: toLong(userState.gid),
            client_version: CONFIG.clientVersion,
        })).finish();
        sendMsgAsync('gamepb.userpb.UserService', 'Heartbeat', body).then(({ body: replyBody }) => {
            if (ws !== socket || requestGeneration !== generation || !isConnected()) return;
            lastHeartbeatResponse = Date.now();
            heartbeatMissCount = 0;
            try {
                const reply = types.HeartbeatReply.decode(replyBody);
                applyServerVersionInfo(reply.version_info);
                if (reply.server_time) {
                    const serverTime = toNum(reply.server_time);
                    const serverTimeMs = serverTime > 1e12 ? serverTime : serverTime * 1000;
                    syncServerTime(serverTimeMs);
                }
            } catch { }
        }).catch(() => { });
    });
}

// ============ WebSocket 连接 ============
let savedLoginCallback = null;
let savedWalletReader = null;
let savedCode = null;
let reconnectAttempts = 0;
let networkStopped = false;

function buildWebSocketHeaders(deviceProtocol) {
    const resourceVersion = String(CONFIG.clientVersion || '').split('_')[0];
    const headers = {
        'Origin': 'https://gate-obt.nqf.qq.com',
        'Referer': `https://appservice.qq.com/1112386029/${resourceVersion}/page-frame.html`,
    };
    const userAgent = deviceProtocol && deviceProtocol.enabled
        ? String(deviceProtocol.userAgent || '').trim()
        : '';
    if (userAgent) headers['User-Agent'] = userAgent;
    return headers;
}

const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 30000;

function closeCurrentWs({ terminate = false } = {}) {
    const current = ws;
    if (!current) return;
    ws = null;
    rejectAllPendingRequests('连接已切换');
    current.removeAllListeners();
    try {
        if (terminate && typeof current.terminate === 'function') current.terminate();
        else current.close();
    } catch { }
}

function getReconnectDelayMs() {
    const delay = RECONNECT_BASE_DELAY_MS * (2 ** Math.max(0, reconnectAttempts - 1));
    return Math.min(RECONNECT_MAX_DELAY_MS, delay);
}

function scheduleReconnect(reason) {
    if (networkStopped || !savedLoginCallback) return;
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        const message = `自动重连失败次数过多，已停止重连${reason ? ` (${reason})` : ''}`;
        logWarn('系统', `[WS] ${message}`);
        networkEvents.emit('reconnect_failed', {
            attempts: reconnectAttempts,
            reason: reason || '',
        });
        return;
    }

    reconnectAttempts += 1;
    const delayMs = getReconnectDelayMs();
    networkScheduler.setTimeoutTask('auto_reconnect', delayMs, () => {
        if (networkStopped || !savedLoginCallback) return;
        log('系统', `[WS] 尝试自动重连... (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
        reconnect(null);
    });
}

function connect(code, onLoginSuccess, walletReader = null) {
    savedWalletReader = walletReader;
    networkStopped = false;
    savedLoginCallback = onLoginSuccess;
    if (code) savedCode = code;
    const url = `${CONFIG.serverUrl}?platform=${CONFIG.platform}&os=${CONFIG.os}&ver=${CONFIG.clientVersion}&code=${savedCode}&openID=`;
    closeCurrentWs({ terminate: true });

    // 获取设备协议配置
    let deviceProtocol = null;
    try {
        const store = getStoreModule();
        deviceProtocol = store.getDeviceProtocolForAccount(process.env.FARM_ACCOUNT_ID);
    // eslint-disable-next-line unused-imports/no-unused-vars
    } catch (e) {
        log('system', `failed to load device protocol config: ${e.message}`, {
            module: 'network',
            event: 'device_protocol',
            isWarn: true,
        });
    }

    if (deviceProtocol && deviceProtocol.enabled) {
        log('系统', '已启用自定义设备配置', {
            module: 'network',
            event: '设备协议',
        });
    }

    const socket = new WebSocket(url, {
        headers: buildWebSocketHeaders(deviceProtocol),
    });
    ws = socket;

    socket.binaryType = 'arraybuffer';

    socket.on('open', async () => {
        if (ws !== socket) return;
        try {
            await startSecurityRuntime(deviceProtocol);
            if (ws !== socket || networkStopped) return;
            await sendLogin(onLoginSuccess, deviceProtocol);
        } catch (error) {
            if (ws !== socket) return;
            logWarn('ACE', `安全运行时启动失败，已中止登录：${error.message}`);
            networkEvents.emit('security_error', { message: error.message });
            stopSecurityRuntime('初始化失败');
            closeCurrentWs({ terminate: true });
        }
    });

    socket.on('message', (data) => {
        if (ws !== socket) return;
        handleMessage(Buffer.isBuffer(data) ? data : Buffer.from(data));
    });

    socket.on('close', (code, _reason) => {
        if (ws !== socket) return;
        ws = null;
        logWarn('系统', `[WS] 连接关闭 (code=${code})`);
        networkEvents.emit('disconnect', { code });
        cleanup();
        scheduleReconnect(`close:${code}`);
    });

    socket.on('error', (err) => {
        if (ws !== socket) return;
        const message = err && err.message ? String(err.message) : '';
        logWarn('系统', `[WS] 错误: ${message}`);
        const match = message.match(/Unexpected server response:\s*(\d+)/i);
        if (match) {
            const code = Number.parseInt(match[1], 10) || 0;
            if (code) {
                setWsErrorState(code, message);
                networkEvents.emit('ws_error', { code, message });
            }
        }
    });
}

function cleanup(reason = '网络清理') {
    rejectAllPendingRequests(`请求已中断: ${reason}`);
    networkScheduler.clearAll();
    stopSecurityRuntime(reason);
    // pendingCallbacks.clear();
}

function reconnect(newCode) {
    if (networkStopped || !savedLoginCallback) return false;
    cleanup('主动重连');
    closeCurrentWs({ terminate: true });
    userState.gid = 0;
    connect(newCode || savedCode, savedLoginCallback, savedWalletReader);
    return true;
}

function stopNetwork(reason = '停止网络') {
    networkStopped = true;
    savedLoginCallback = null;
    savedWalletReader = null;
    reconnectAttempts = 0;
    rejectAllPendingRequests(`请求已中断: ${reason}`);
    networkScheduler.clearAll();
    stopSecurityRuntime(reason);
    closeCurrentWs({ terminate: true });
    userState.gid = 0;
}

function getWs() { return ws; }
function isConnected() { return !!(ws && ws.readyState === WebSocket.OPEN); }

const GOVERNED_BUDGET_REASONS = new Set(['budget_total', 'budget_method', 'budget_friend']);
function getAceStatus() {
    if (aceService) return aceService.getStatus();
    return tsdkRuntime ? { running: false, runtime: tsdkRuntime.getStatus() } : null;
}

module.exports = {
    setSessionTransportHooks,
    connect, reconnect, cleanup, stopNetwork, getWs, isConnected,
    sendMsg, sendMsgAsync: sendSceneAwareRpc,
    withRanchScene: (callback, options) => getRanchSceneControl().run(callback, options),
    withRestaurantScene: (callback, options) => getRanchSceneControl().runRestaurant(callback, options),
    getRanchSceneState: () => getRanchSceneControl().snapshot(),
    getUserState,
    getWsErrorState,
    getAceStatus,
    getRequestProfile: requestGovernor.getRequestProfile,
    getBreakerState: requestGovernor.getBreakerState,
    pauseAceReports,
    resumeAceReports,
    buildLoginDeviceInfo,
    buildWebSocketHeaders,
    extractServerClientVersion,
    applyServerVersionInfo,
    networkEvents,
};

require('../runtime/own-quiet-wire').install({ network: module.exports,
    store: require('../models/store'), types: require('./proto').types, accountId: process.env.FARM_ACCOUNT_ID || '' });
