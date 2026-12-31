"use strict";
const __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.checkQR = checkQR;
exports.consumePendingWxInfo = consumePendingWxInfo;
exports.getAccountAvatar = getAccountAvatar;
exports.cancelWxSession = cancelWxSession;
exports.getFarmCode = getFarmCode;
exports.getQRCode = getQRCode;
exports.getWxSessionInfo = getWxSessionInfo;
exports.isDefinitiveWxCredentialError = isDefinitiveWxCredentialError;
exports.isWxScopeError = isWxScopeError;
exports.shouldRefreshWxCredentialForCodeError = shouldRefreshWxCredentialForCodeError;
exports.keepWxCredentialAlive = keepWxCredentialAlive;
exports.peekPendingWxInfo = peekPendingWxInfo;
exports.withAccountCredentialLock = withAccountCredentialLock;
const node_crypto_1 = __importDefault(require("node:crypto"));
const logger_1 = require("./logger");
const service_1 = require("./wx-login/service");
/**
 * 微信登录适配层（vxcode 风格接口）
 * 内部实现：纯 Node 进程内应用宝协议（wx-login service，MMTLS）
 */
const { getAccounts, addOrUpdateAccount, ensureAccountSessionMetadata } = require('../models/store');
const logger = (0, logger_1.createModuleLogger)('wx-login-adapter');
// 农场小游戏 appid（与 ACE 反作弊 tsdk MINI_PROGRAM_APP_ID 一致）
const TARGET_APP_ID = 'wx5306c5978fdb76e4';
const WX_SESSION_TTL_MS = 300 * 1000;
const wxLogin = new service_1.WxLoginService();
// uuid -> { owner, session, openid, loginBuffer, createdAt }
const wxSessions = new Map();
let registrationsInFlight = 0;
const farmCodeRequests = new Map();
const credentialOperations = new Map();
function asRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
// Error text may survive a worker boundary without its structured status.
// Match a complete signed code, including in localized descriptions.
const WX_SCOPE_CODE = /(?:^|[^\w.+-])40188(?!\w|\.\d)/;
const WX_TOKEN_CODE = /(?:^|[^\w.+-])(?:40030|42007)(?!\w|\.\d)/;
function isWxScopeError(message) {
    return WX_SCOPE_CODE.test(message) || /invalid scope|授权范围/i.test(message);
}
function isDefinitiveWxCredentialError(raw) {
    const message = String(raw || '').toLowerCase();
    if (WX_SCOPE_CODE.test(message) || WX_TOKEN_CODE.test(message))
        return true;
    // 上游会把 40188 翻译成“微信授权范围已失效”，此时文本中不一定
    // 保留 token/refresh 关键词，仍应按不可恢复的 OAuth 授权失效处理。
    if (message.includes('授权范围') && (message.includes('失效') || message.includes('无效') || message.includes('重新扫码')))
        return true;
    if (/\bcode=-101(?!\w|\.\d)/.test(message) && message.includes('credential response rejected'))
        return true;
    if (/refresh[ _-]?token/.test(message) && (/(?:^|[^\w.+-])-109(?!\w|\.\d)/.test(message) || message.includes('empty token')))
        return true;
    return /(?:invalid|expired)\s+(?:refresh[ _-]*)?(?:token|credential)\b/.test(message)
        || /(?:refresh[ _-]*)?(?:token|credential)\s+(?:is\s+)?(?:expired|invalid)\b/.test(message)
        || /凭证已?(?:过期|失效)/.test(message);
}
const refusedStages = new Map([
    ['oauth_callback', 'wx_login_callback_http_403'],
    ['refresh_token', 'wx_login_refresh_http_403'],
    ['login_buffer', 'wx_login_buffer_http_403'],
]);
function logCredentialFailure(message, error) {
    const detail = credentialFailureDiagnostic(error);
    const incident = detail.httpStatus === 403 && refusedStages.get(detail.stage);
    if (incident) {
        // The optional reporter accepts a fixed category only, never an account or response.
        try { require('./evolution-issue-inbox').recordRuntimeIssue(incident, 'error'); } catch { /* logging cannot change an authorization outcome */ }
    }
    if (detail.stage === 'oauth_callback') {
        detail.status = detail.httpStatus;
        detail.upstreamCode = Number.isInteger(error.upstreamCode) ? error.upstreamCode : null;
    }
    logger.warn(message, detail);
}
const credentialFailures = new Set(['timeout', 'aborted', 'network', 'body_timeout', 'body_read_failed', 'invalid_json', 'invalid_structure']);
function credentialFailureDiagnostic(error) {
    const source = asRecord(error);
    const stage = ['oauth_callback', 'refresh_token', 'login_buffer', 'issue_code'].includes(source.wxStage)
        ? source.wxStage : 'unknown';
    const httpStatus = Number.isInteger(source.httpStatus) ? source.httpStatus : null;
    const upstreamStatus = Number.isInteger(source.wxCode) ? source.wxCode : httpStatus;
    const detail = { stage, httpStatus, upstreamStatus, refreshStageCompleted: source.tokenRefreshSucceeded === true };
    if (refusedStages.has(stage) && httpStatus === null && (upstreamStatus === null || upstreamStatus === 0))
        detail.failure = credentialFailures.has(source.wxFailure) ? source.wxFailure : 'unknown';
    return detail;
}
const discoveryFailures = new Set(['timeout', 'transient_network', 'network', 'http_status', 'invalid_json', 'invalid_structure', 'unsupported_proxy']);
const linkStages = new Map([
    ['long_link', '微信登录长连接'], ['short_link', '微信登录短连接'],
    ['manual_auth', '微信登录凭据校验'], ['code_exchange', '微信换取登录码'],
]);
function isLinkFailure(error) {
    return error?.wxStage === 'node_discovery' || linkStages.has(error?.wxStage);
}
function linkFailureResult(error) {
    const stage = error.wxStage;
    const label = linkStages.get(stage);
    const status = error.httpStatus;
    const httpStatus = stage === 'code_exchange' && error.wxFailure === 'http_status'
        && Number.isInteger(status) && status >= 100 && status <= 599 && (status < 200 || status >= 300) ? status : null;
    const failure = httpStatus ? 'http_status'
        : ['network', 'timeout', 'unconfirmed'].includes(error.wxFailure) ? error.wxFailure : 'unknown';
    logger.warn('微信取码连接未完成', { stage, failure, httpStatus, refreshStageCompleted: error.tokenRefreshSucceeded === true });
    const detail = failure === 'timeout' ? '超时' : '网络中断';
    const Message = httpStatus ? `${label}失败（HTTP ${httpStatus}），本次未重复提交`
        : stage === 'manual_auth' || stage === 'code_exchange'
            ? `${label}结果未确认，本次未重复提交`
            : `${label}${detail}，请检查运行环境的网络后重试`;
    return { Success: false, definitive: false, Message, wxStage: stage, wxFailure: failure, ...(httpStatus && { httpStatus }) };
}
function nodeDiscoveryDiagnostic(error) {
    const { discoveryKind, discoveryFailure, httpStatus } = error;
    return {
        stage: 'node_discovery',
        kind: discoveryKind === 'long' || discoveryKind === 'short' ? discoveryKind : 'unknown',
        failure: discoveryFailures.has(discoveryFailure) ? discoveryFailure : 'unknown',
        httpStatus: discoveryFailure === 'http_status' && Number.isInteger(httpStatus)
            && httpStatus >= 100 && httpStatus <= 599 && (httpStatus < 200 || httpStatus >= 300) ? httpStatus : null,
        refreshStageCompleted: error.tokenRefreshSucceeded === true,
    };
}
function persistCredentialFields(accountId, updates) {
    try {
        if (typeof addOrUpdateAccount !== 'function') throw new Error('store unavailable');
        addOrUpdateAccount({ id: accountId, ...updates });
    } catch {
        // Storage errors can contain local paths or serialized secrets.
        throw new Error('微信凭据保存失败，请检查本机存储后重试');
    }
}
function shouldRefreshWxCredentialForCodeError(raw) {
    const message = String(raw || '').toLowerCase();
    return message.includes('manualauth rejected')
        || isWxScopeError(message)
        || WX_TOKEN_CODE.test(message)
        || message.includes('credential expired')
        || message.includes('凭证已失效');
}
function buildCredentialMetadata(source, previous = {}, includeSuccess = false) {
    const data = asRecord(source);
    const result = {};
    const expiresAt = Number(data.credentialExpiresAt);
    const expiresIn = Number(data.credentialExpiresIn);
    const observedAt = Number(data.refreshTokenObservedAt);
    const hasRefreshToken = Boolean(String(data.refreshtoken || data.refreshToken || ''));
    if (Number.isFinite(expiresAt) && expiresAt > 0)
        result.wxCredentialExpiresAt = Math.floor(expiresAt);
    if (Number.isFinite(expiresIn) && expiresIn > 0)
        result.wxCredentialExpiresIn = Math.floor(expiresIn);
    if (observedAt > 0 || data.refreshTokenRotated === true
        || (hasRefreshToken && !Number(previous.wxRefreshTokenObservedAt))) {
        result.wxRefreshTokenObservedAt = observedAt > 0 ? Math.floor(observedAt) : Date.now();
    }
    if (includeSuccess) {
        result.wxCredentialLastSuccessAt = Date.now();
        if (hasRefreshToken)
            result.wxRefreshTokenObservedAt = Date.now();
    }
    return result;
}
function asRotatedCredentialError(error) {
    return (error instanceof Error ? error : new Error(String(error)));
}
function findAccountByWxid(openid, accountId = '') {
    if (!openid)
        return null;
    const list = typeof getAccounts === 'function' ? getAccounts() : { accounts: [] };
    const accounts = Array.isArray(list) ? list : list.accounts;
    if (accountId) {
        return accounts.find(account => account && String(account.id) === String(accountId)
            && String(account.wxid || '') === String(openid)) || null;
    }
    return accounts.find(account => account && String(account.wxid || '') === String(openid)) || null;
}
function retireQrSession(id, entry) {
    if (wxSessions.get(id) !== entry) return;
    wxSessions.delete(id);
    clearTimeout(entry.expiry);
    wxLogin.destroy?.(entry.session);
}
function cleanupExpiredSessions() {
    const now = Date.now();
    for (const [uuid, entry] of wxSessions) {
        if (now - entry.createdAt >= WX_SESSION_TTL_MS)
            retireQrSession(uuid, entry);
    }
}
async function withAccountCredentialLock(openid, accountId, operation) {
    // accountId 是稳定身份；换绑 wxid 时也必须与旧账号正在执行的凭证操作互斥。
    const key = accountId ? `account:${String(accountId)}` : `openid:${String(openid)}`;
    const previous = credentialOperations.get(key) || Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    credentialOperations.set(key, current);
    try {
        return await current;
    }
    finally {
        if (credentialOperations.get(key) === current)
            credentialOperations.delete(key);
    }
}
function findOwnedWxSession(sessionId, openid, owner, requireLoginBuffer = false) {
    cleanupExpiredSessions();
    const uuid = String(sessionId || '');
    const targetOpenid = String(openid || '');
    const targetOwner = String(owner || '');
    const entry = wxSessions.get(uuid);
    if (!entry || !uuid || !targetOpenid || !targetOwner)
        return null;
    if (String(entry.owner || '') !== targetOwner || String(entry.openid || '') !== targetOpenid)
        return null;
    if (requireLoginBuffer && !entry.loginBuffer)
        return null;
    return { uuid, entry };
}
function buildPendingWxInfo(matched) {
    if (!matched)
        return null;
    const { uuid, entry } = matched;
    return {
        sessionId: uuid,
        loginBuffer: String(entry.loginBuffer || ''),
        refreshtoken: entry.refreshtoken || '',
        accesstoken: entry.accesstoken || '',
        wxCredentialExpiresAt: Number(entry.credentialExpiresAt) || 0,
        wxCredentialExpiresIn: Number(entry.credentialExpiresIn) || 0,
        wxRefreshTokenObservedAt: Number(entry.refreshTokenObservedAt) || 0,
        wxCredentialLastSuccessAt: Number(entry.credentialLastSuccessAt) || 0,
        avatar: entry.avatar || '',
        nickname: entry.nickname || '',
    };
}
// 从应用宝用户信息响应中取字段（顶层优先，兜底 ext_info.list_s 嵌套）
function pickUserInfoValue(info, keys) {
    const source = asRecord(info);
    for (const k of keys) {
        const v = source[k];
        if (typeof v === 'string' && v)
            return v;
    }
    const nested = asRecord(asRecord(source.ext_info).list_s);
    if (Object.keys(nested).length > 0) {
        for (const k of keys) {
            const v = nested[k];
            if (typeof v === 'string' && v)
                return v;
            const value = asRecord(v).value;
            if (Array.isArray(value)) {
                const first = value.find((item) => typeof item === 'string' && item.length > 0);
                if (first !== undefined)
                    return first;
            }
        }
    }
    return '';
}
// 头像 URL 白名单：仅允许 https 的微信头像域名（qlogo.cn 系），防 SSRF
function isAllowedAvatarUrl(url) {
    if (typeof url !== 'string')
        return false;
    if (!/^https:\/\//i.test(url))
        return false;
    try {
        const host = new URL(url).hostname;
        return host === 'qlogo.cn' || host.endsWith('.qlogo.cn');
    }
    catch {
        return false;
    }
}
/**
 * 取待绑定微信账号的扫码会话数据（loginBuffer/头像/昵称）
 * 时序：JSLogin（getFarmCode）在账号创建前被调用，loginBuffer 需在创建账号时补上
 * 返回会话快照，不在账号持久化成功前消费。
 */
function peekPendingWxInfo(sessionId, openid, owner) {
    return buildPendingWxInfo(findOwnedWxSession(sessionId, openid, owner, true));
}
function consumePendingWxInfo(sessionId, openid, owner) {
    const id = String(sessionId || '');
    const targetOpenid = String(openid || '');
    const entry = wxSessions.get(id);
    if (!entry || entry.openid !== targetOpenid || String(entry.owner || '') !== String(owner || ''))
        return false;
    retireQrSession(id, entry);
    return true;
}
/**
 * 本地扫码会话元数据（属主校验）：返回会话真实起止时刻，供自助重扫页
 * 展示「本地会话截止」倒计时——不是微信侧二维码寿命。
 */
function getWxSessionInfo(sessionId, owner) {
    cleanupExpiredSessions();
    const uuid = String(sessionId || '');
    const targetOwner = String(owner || '');
    const entry = wxSessions.get(uuid);
    if (!uuid || !targetOwner || !entry || String(entry.owner || '') !== targetOwner)
        return null;
    return {
        sessionId: uuid,
        createdAt: Number(entry.createdAt) || 0,
        expiresAt: (Number(entry.createdAt) || 0) + WX_SESSION_TTL_MS,
        confirmed: entry.confirmed === true,
        openid: String(entry.openid || ''),
    };
}
/** 属主匹配时主动取消本地扫码会话（被更新的发送/重扫取代时清理，防悬空授权）。 */
function cancelWxSession(sessionId, owner) {
    const uuid = String(sessionId || '');
    const targetOwner = String(owner || '');
    const entry = wxSessions.get(uuid);
    if (!uuid || !targetOwner || !entry || String(entry.owner || '') !== targetOwner)
        return false;
    retireQrSession(uuid, entry);
    return true;
}
// MMTLS 握手失败错误 → 可读指引（区分凭证失效与网络波动）
function humanizeWxCodeError(raw) {
    const s = String(raw || '').replace(/(\btoken\s+)[^\s,;]+/gi, '$1[REDACTED]');
    if (s.includes('ManualAuth rejected')) {
        return '微信登录凭证已失效，请在面板重新扫码登录';
    }
    if (WX_SCOPE_CODE.test(s) && s.toLowerCase().includes('invalid scope')) {
        return '微信授权范围已失效，需要重新扫码授权';
    }
    if (s.includes('socket read timeout') || s.includes('Unable to establish') || s.includes('invalid HTTP response')) {
        return '无法连接微信服务器（网络波动），请稍后重试；若持续失败请重新扫码登录';
    }
    return s;
}
/**
 * 获取微信登录二维码
 * 返回: { Success, Data: { Uuid, QrBase64 } }
 */
async function getQRCode(owner) {
    if (!owner)
        return { Success: false, Message: '缺少登录用户信息' };
    cleanupExpiredSessions();
    if (wxSessions.size + registrationsInFlight >= 512)
        return { Success: false, Message: '扫码会话繁忙，请稍后再试' };
    registrationsInFlight++;
    try {
        const { session, qr } = await wxLogin.createQrSession();
        const uuid = node_crypto_1.default.randomBytes(16).toString('hex');
        const createdAt = Date.now();
        const entry = { owner: String(owner || ''), session, createdAt };
        entry.expiry = setTimeout(() => retireQrSession(uuid, entry), WX_SESSION_TTL_MS);
        entry.expiry.unref?.();
        wxSessions.set(uuid, entry);
        return {
            Success: true,
            Data: {
                Uuid: uuid,
                CanCancel: true,
                QrBase64: qr.toString('base64'),
                // 本地扫码会话起止（WX_SESSION_TTL_MS），不是微信侧二维码寿命。
                CreatedAt: createdAt,
                ExpiresAt: createdAt + WX_SESSION_TTL_MS,
            },
        };
    }
    catch (error) {
        return { Success: false, Message: `获取二维码失败: ${errorMessage(error)}` };
    } finally {
        registrationsInFlight--;
    }
}
// The phone has granted access, but the game login buffer is still missing.
// The shorter of the local session and the grant lifetime bounds every retry.
function bufferResumeWindow(entry) {
    const { session } = entry;
    if (session.oauthCallbackComplete !== true || !session.guid || !session.openid || !session.accesstoken
        || session.loginBuffer || !Number.isSafeInteger(session.credentialExpiresAt)) return 0;
    return Math.max(0, Math.min(entry.createdAt + WX_SESSION_TTL_MS, session.credentialExpiresAt) - Date.now());
}
/**
 * 轮询扫码状态
 * 返回: { Success, Data: { status } } 或 { Success, Data: { acctSectResp } }
 */
async function checkQR(uuid, owner) {
    const sessionId = String(uuid || '');
    const entry = wxSessions.get(sessionId);
    if (!entry || String(entry.owner || '') !== String(owner || '')) {
        return { Success: false, Message: '二维码已过期，请重新获取' };
    }
    if (Date.now() - entry.createdAt >= WX_SESSION_TTL_MS
        || (!entry.checkPromise && !entry.confirmed && entry.session.oauthCallbackComplete && !bufferResumeWindow(entry))) {
        retireQrSession(sessionId, entry);
        return { Success: false, Message: '二维码已过期，请重新获取' };
    }
    if (!entry.checkPromise) {
        entry.checkPromise = checkSession(sessionId, entry).finally(() => {
            entry.checkPromise = null;
        });
    }
    return entry.checkPromise;
}
// Only repeat a read of the same still-live QR. The existing checkPromise
// covers the delay as well, so concurrent callers cannot multiply requests.
async function pollCurrentSession(entry, expired) {
    const started = Date.now();
    for (let retry = 0; ; retry++) {
        if (expired()) return 'expired';
        try {
            return await wxLogin.poll(entry.session, () => !expired());
        }
        catch (error) {
            if (expired()) return 'expired';
            const temporary = ['poll_empty', 'poll_incomplete', 'poll_unknown_status'].includes(error?.wxFailure);
            if (error?.wxStage !== 'qr_poll' || error.httpStatus != null || !temporary || retry >= 2
                || (retry > 0 && Date.now() - started >= 20000) || entry.session.oauthCode || entry.session.oauthCallbackAttempted
                || entry.session.oauthCallbackComplete || Date.now() + 2000 >= entry.createdAt + WX_SESSION_TTL_MS)
                throw error;
            logger.info?.('微信扫码状态待复查', {
                event: 'wx_qr_poll_retry', reason: error.wxFailure, retry: retry + 1,
                ...(Number.isInteger(error.pollStatus) ? { pollStatus: error.pollStatus } : {}),
            });
            await new Promise(resolve => setTimeout(resolve, 2000));
            if (retry > 0 && Date.now() - started >= 20000) throw error;
        }
    }
}
async function checkSession(sessionId, entry) {
    const expired = () => wxSessions.get(sessionId) !== entry || Date.now() - entry.createdAt >= WX_SESSION_TTL_MS;
    try {
        const status = entry.confirmed ? 'authorized' : await pollCurrentSession(entry, expired);
        if (expired()) return { Success: false, Message: '二维码已过期，请重新获取' };
        switch (status) {
            case 'waiting':
                // 等待扫码
                return { Success: true, Data: { status: 0 } };
            case 'scanned':
                // 已扫码，等待用户确认
                return { Success: true, Data: { status: 1 } };
            case 'authorized': {
                // confirm 只执行一次（OAuth code 一次性，重放已消费的 code 会失败卡死会话）
                if (!entry.confirmed) {
                    if (!entry.confirmPromise) {
                        entry.confirmPromise = (async () => {
                            const { openid } = await wxLogin.confirm(entry.session);
                            if (expired()) {
                                wxLogin.destroy?.(entry.session);
                                throw new Error('二维码已过期，请重新获取');
                            }
                            entry.openid = openid;
                            entry.loginBuffer = entry.session.loginBuffer;
                            entry.refreshtoken = entry.session.refreshtoken || '';
                            entry.accesstoken = entry.session.accesstoken || '';
                            entry.credentialExpiresAt = Number(entry.session.credentialExpiresAt) || 0;
                            entry.credentialExpiresIn = Number(entry.session.credentialExpiresIn) || 0;
                            entry.refreshTokenObservedAt = Number(entry.session.refreshTokenObservedAt) || 0;
                            entry.credentialLastSuccessAt = Date.now();
                            // 拉取应用宝用户信息（真实昵称 + 头像 URL），失败不阻断登录
                            try {
                                const info = await wxLogin.fetchUserInfo(entry.session);
                                entry.nickname = pickUserInfoValue(info, ['nick_name']) || '';
                                entry.avatar = pickUserInfoValue(info, ['head_img_url', 'head_url', 'headimgurl', 'avatar']) || '';
                            }
                            catch (error) {
                                logger.warn('fetch wx user info failed', { error: errorMessage(error) });
                            }
                        })();
                    }
                    try {
                        await entry.confirmPromise;
                        if (expired()) return { Success: false, Message: '二维码已过期，请重新获取' };
                        entry.confirmed = true;
                    }
                    catch (error) {
                        entry.confirmPromise = null;
                        throw error;
                    }
                }
                return {
                    Success: true,
                    Data: {
                        acctSectResp: {
                            userName: entry.openid,
                            nickName: entry.nickname || '微信用户',
                        },
                    },
                };
            }
            case 'cancelled':
                retireQrSession(sessionId, entry);
                return { Success: false, Message: '用户取消扫码' };
            case 'expired':
                retireQrSession(sessionId, entry);
                return { Success: false, Message: '二维码已过期，请重新获取' };
            default:
                return { Success: false, Message: `未知状态: ${status}` };
        }
    }
    catch (error) {
        if (error?.wxStage === 'qr_poll' && error.wxFailure?.startsWith('poll_')) {
            retireQrSession(sessionId, entry);
            return { Success: false, definitive: true, wxStage: 'qr_poll', wxFailure: error.wxFailure,
                ...(Number.isInteger(error.pollStatus) ? { pollStatus: error.pollStatus } : {}),
                Message: error.message };
        }
        const denied = error?.httpStatus === 403 && ['qr_poll', 'oauth_callback', 'login_buffer'].includes(error.wxStage);
        if (error?.wxStage === 'oauth_callback') {
            logCredentialFailure('微信授权兑换未完成', error);
        } else if (error?.wxStage === 'login_buffer') {
            logCredentialFailure('微信登录凭据兑换未完成', error);
        }
        const bufferFailure = error?.wxStage === 'login_buffer';
        const transient = [502, 503, 504].includes(error?.httpStatus)
            || (error?.httpStatus == null && error?.wxCode == null && error?.transientTransport === true);
        const resumeForMs = bufferFailure && transient && !expired() ? bufferResumeWindow(entry) : 0;
        const definitive = denied || ['oauth_callback', 'qr_registration'].includes(error?.wxStage)
            || (bufferFailure && !resumeForMs);
        // Retire only this QR transaction, never the account's saved credentials.
        if (definitive) retireQrSession(sessionId, entry);
        return { Success: false, definitive,
            ...(resumeForMs ? { wxStage: 'login_buffer', resumeForMs } : {}),
            ...(denied ? { wxStage: error.wxStage, httpStatus: 403 } : {}),
            Message: bufferFailure && definitive && !denied
                ? '本次微信登录凭据兑换未完成，请刷新二维码重新扫码'
                : `检查登录状态失败: ${errorMessage(error)}` };
    }
}
/**
 * 获取 QQ 农场登录 code（Farm5 compat: openid + forceRefresh）
 * 数据源：账号持久化的 loginBuffer（扫码 confirm 时保存）→ MMTLS 换 code
 * 返回: { Success, Data: { code } }
 */
async function issueFarmCode(openid, options = {}) {
    if (!openid) {
        return { Success: false, Message: '缺少 openid' };
    }
    // 作用域守卫（可选）：换码意图在排队/await 期间被更新扫码取代后，后续
    // 原生请求与凭据落盘全部停止——旧意图不得用新授权换码，也不得把旧
    // 轮换结果写回覆盖新扫码的凭据。所有返回点前都复查。
    const guard = typeof options.guard === 'function' ? options.guard : null;
    let sessionEntry;
    const sessionCurrent = () => !sessionEntry || (wxSessions.get(options.sessionId) === sessionEntry
        && Date.now() - sessionEntry.createdAt < WX_SESSION_TTL_MS);
    const supersededByGuard = () => sessionCurrent() && (!guard || guard());
    try {
        // 扫码链路必须显式指定当前用户拥有的会话；后台刷新只使用目标账号的持久化凭证。
        let loginBuffer = '';
        let refreshtoken = '';
        let accesstoken = '';
        let credentialMetadata = {};
        let entryAvatar = '';
        const matchedSession = options.sessionId
            ? findOwnedWxSession(options.sessionId, openid, options.owner)
            : null;
        if (options.sessionId && !matchedSession?.entry.confirmed) {
            return { Success: false, Message: '扫码会话无效或已过期，请重新扫码' };
        }
        sessionEntry = matchedSession?.entry;
        if (sessionEntry) {
            if (sessionEntry.loginBuffer)
                loginBuffer = String(sessionEntry.loginBuffer);
            if (sessionEntry.refreshtoken)
                refreshtoken = String(sessionEntry.refreshtoken);
            if (sessionEntry.accesstoken)
                accesstoken = String(sessionEntry.accesstoken);
            credentialMetadata = buildCredentialMetadata(sessionEntry, sessionEntry, true);
            if (sessionEntry.avatar)
                entryAvatar = String(sessionEntry.avatar);
        }
        // 后台链路只读取指定账号，避免相同 openid 的多用户账号互相覆盖凭证。
        const account = sessionEntry ? null : findAccountByWxid(openid, options.accountId);
        if (!sessionEntry && account) {
            if (!loginBuffer && account.loginBuffer)
                loginBuffer = String(account.loginBuffer);
            if (!refreshtoken && account.refreshtoken)
                refreshtoken = String(account.refreshtoken);
            if (!accesstoken && account.accesstoken)
                accesstoken = String(account.accesstoken);
            credentialMetadata = buildCredentialMetadata({
                credentialExpiresAt: account.wxCredentialExpiresAt,
                credentialExpiresIn: account.wxCredentialExpiresIn,
                refreshTokenObservedAt: account.wxRefreshTokenObservedAt,
            }, account, false);
        }
        if (!loginBuffer) {
            return { Success: false, Message: '缺少登录凭证（loginBuffer），请重新扫码登录' };
        }
        // 3. 换 code；loginBuffer 失效（ManualAuth rejected）时用 refreshtoken 自动续期重试
        let code = '';
        try {
            code = await wxLogin.issueCode({ loginBuffer }, TARGET_APP_ID, supersededByGuard);
        }
        catch (issueError) {
            if (!supersededByGuard()) return { Success: false, superseded: true, Message: '请求已取消或被更新的扫码取代' };
            if (isLinkFailure(issueError)) throw issueError;
            const msg = errorMessage(issueError);
            if (refreshtoken && shouldRefreshWxCredentialForCodeError(msg)) {
                try {
                    // refresh 请求使用显式的 openid/access/refresh Cookie，不依赖进程内 OAuth 会话。
                    const refreshed = await wxLogin.refreshLoginBuffer({ openid: String(openid), refreshtoken, accesstoken, cookies: new Map() }, {
                        shouldContinue: supersededByGuard,
                        onCredentialsRefreshed: async (checkpoint) => {
                            const credentialCurrent = sessionCurrent() && (typeof options.credentialGuard === 'function'
                                ? options.credentialGuard() : supersededByGuard());
                            if (!credentialCurrent) throw new Error('请求已被更新的扫码取代');
                            if (account) persistCredentialFields(account.id, {
                                refreshtoken: checkpoint.refreshtoken, accesstoken: checkpoint.accesstoken,
                                ...buildCredentialMetadata(checkpoint, account, false),
                            });
                            if (sessionEntry) Object.assign(sessionEntry, checkpoint);
                        },
                    });
                    loginBuffer = refreshed.loginBuffer;
                    refreshtoken = refreshed.refreshtoken;
                    accesstoken = refreshed.accesstoken || accesstoken;
                    credentialMetadata = buildCredentialMetadata(refreshed, account || sessionEntry || {}, true);
                    const credentialCurrent = sessionCurrent() && (typeof options.credentialGuard === 'function'
                        ? options.credentialGuard() : supersededByGuard());
                    if (!credentialCurrent) {
                        return { Success: false, superseded: true, Message: '请求已被更新的扫码取代' };
                    }
                    // Token rotation has already happened upstream. Persist the complete
                    // checkpoint before the independent Code exchange can fail.
                    if (account) persistCredentialFields(account.id, {
                        loginBuffer, refreshtoken, accesstoken, ...credentialMetadata,
                    });
                    // 编辑重扫随后会保存账号；同步会话中的滚动凭证，避免保存步骤回滚为刷新前的 token。
                    if (sessionEntry) {
                        sessionEntry.loginBuffer = loginBuffer;
                        sessionEntry.refreshtoken = refreshtoken;
                        sessionEntry.accesstoken = accesstoken;
                        sessionEntry.credentialExpiresAt = refreshed.credentialExpiresAt;
                        sessionEntry.credentialExpiresIn = refreshed.credentialExpiresIn;
                        if (refreshed.refreshTokenRotated || !sessionEntry.refreshTokenObservedAt)
                            sessionEntry.refreshTokenObservedAt = Date.now();
                        sessionEntry.credentialLastSuccessAt = Date.now();
                    }
                    if (!supersededByGuard()) return { Success: false, superseded: true, Message: '请求已取消或被更新的扫码取代' };
                    try {
                        code = await wxLogin.issueCode({ loginBuffer }, TARGET_APP_ID, supersededByGuard);
                    } catch (error) {
                        const codeError = asRotatedCredentialError(error);
                        if (!isLinkFailure(codeError)) codeError.wxStage = 'issue_code';
                        codeError.tokenRefreshSucceeded = true;
                        throw codeError;
                    }
                }
                catch (refreshError) {
                    const rotatedError = asRotatedCredentialError(refreshError);
                    const linkFailed = isLinkFailure(rotatedError);
                    if (!linkFailed) logCredentialFailure('wx code credential stage failed', rotatedError);
                    if (!supersededByGuard()) {
                        return { Success: false, superseded: true, Message: '请求已被更新的扫码取代' };
                    }
                    if (linkFailed) throw rotatedError;
                    // token 刷新成功后凭证已滚动；即使换 loginBuffer 失败，也必须保存新 token。
                    if (account && (rotatedError.refreshtoken || rotatedError.accesstoken)
                        && typeof addOrUpdateAccount === 'function') {
                        persistCredentialFields(account.id, {
                            ...(rotatedError.refreshtoken ? { refreshtoken: rotatedError.refreshtoken } : {}),
                            ...(rotatedError.accesstoken ? { accesstoken: rotatedError.accesstoken } : {}),
                            ...buildCredentialMetadata(rotatedError, account, false),
                        });
                    }
                    if (sessionEntry) {
                        if (rotatedError.refreshtoken) sessionEntry.refreshtoken = rotatedError.refreshtoken;
                        if (rotatedError.accesstoken) sessionEntry.accesstoken = rotatedError.accesstoken;
                        if (rotatedError.credentialExpiresAt) sessionEntry.credentialExpiresAt = rotatedError.credentialExpiresAt;
                        if (rotatedError.credentialExpiresIn) sessionEntry.credentialExpiresIn = rotatedError.credentialExpiresIn;
                    }
                    const definitive = isDefinitiveWxCredentialError(rotatedError.message);
                    return { Success: false, definitive, Message: `获取 Code 失败: ${humanizeWxCodeError(rotatedError.message)}${definitive ? '（授权已失效，请重新扫码登录）' : '（暂时续期失败，请稍后重试）'}` };
                }
            }
            else {
                logger.warn('wx code exchange failed', {
                    ...credentialFailureDiagnostic(issueError), stage: 'issue_code',
                });
                return { Success: false, Message: `获取 Code 失败: ${humanizeWxCodeError(msg)}` };
            }
        }
        if (!code) {
            return { Success: false, Message: '获取 Code 失败（服务端未返回 code）' };
        }
        // 4. 成功后将 loginBuffer / refreshtoken / accesstoken / 头像持久化到账号（供自动重登/手动启动刷新 code）
        //    注意：refreshtoken/accesstoken 是滚动续期的（每次刷新返回新值），必须总是更新，否则旧 token 过期后续期断裂
        if (!supersededByGuard()) {
            return { Success: false, superseded: true, Message: '请求已被更新的扫码取代' };
        }
        if (account) {
            const updates = {};
            if (loginBuffer && loginBuffer !== account.loginBuffer)
                updates.loginBuffer = loginBuffer;
            if (refreshtoken && refreshtoken !== account.refreshtoken)
                updates.refreshtoken = refreshtoken;
            if (accesstoken && accesstoken !== account.accesstoken)
                updates.accesstoken = accesstoken;
            Object.assign(updates, credentialMetadata);
            // 头像也总是更新（重新扫码后头像可能变化，否则前端 cache-bust 的 ?v= 不变，面板一直显示旧头像）
            if (entryAvatar && entryAvatar !== account.avatar)
                updates.avatar = entryAvatar;
            if (Object.keys(updates).length > 0) {
                persistCredentialFields(account.id, updates);
            }
        }
        return { Success: true, Data: { code } };
    }
    catch (error) {
        if (linkStages.has(error?.wxStage)) return linkFailureResult(error);
        if (error?.wxStage === 'node_discovery') {
            const diagnostic = nodeDiscoveryDiagnostic(error);
            logger.warn('微信登录节点发现失败', diagnostic);
            const { stage, httpStatus } = diagnostic;
            if (diagnostic.failure === 'unsupported_proxy') {
                return { Success: false, definitive: false, wxStage: stage, wxFailure: diagnostic.failure, Message: '微信登录节点查询需要 HTTP 或 HTTPS 代理，请检查服务的代理设置' };
            }
            if (httpStatus !== null) {
                const Message = httpStatus === 403
                    ? '微信登录节点查询被拒绝（HTTP 403）'
                    : `微信登录节点查询失败（HTTP ${httpStatus}）`;
                return { Success: false, definitive: false, Message, wxStage: stage, httpStatus };
            }
            return { Success: false, definitive: false, wxStage: stage, wxFailure: diagnostic.failure, Message: '获取 Code 失败，微信登录节点发现遇到网络问题，请稍后重试' };
        }
        logger.warn('wx code request failed', credentialFailureDiagnostic(error));
        return { Success: false, Message: `获取 Code 失败: ${humanizeWxCodeError(errorMessage(error))}` };
    }
}
async function getFarmCode(openid, options = {}) {
    const targetOpenid = String(openid || '');
    if (!targetOpenid)
        return { Success: false, Message: '缺少 openid' };
    // intentKey 区分同一账号的不同换码意图（自动保活 vs 手动扫码完成/重试）：
    // 不共享在途 Promise，避免旧授权的在途请求把结果冒充给新授权的调用方。
    const { sessionId = '', accountId = '', owner = '', intentKey = '' } = options;
    if (sessionId && !findOwnedWxSession(sessionId, targetOpenid, owner)?.entry.confirmed) {
        return { Success: false, definitive: true, Message: '扫码会话无效或已过期，请重新扫码' };
    }
    const requestKey = JSON.stringify([targetOpenid, sessionId, accountId, owner, intentKey]);
    const inFlight = farmCodeRequests.get(requestKey);
    if (inFlight)
        return inFlight;
    const operation = () => {
        // 领到锁的第一件事就是复查守卫：排队期间请求已被更新扫码取代的，
        // 不读账号、不发原生请求（旧意图绝不能拿新授权去换码）。
        if (typeof options.guard === 'function' && !options.guard()) {
            return Promise.resolve({ Success: false, superseded: true, Message: '请求已被更新的扫码取代' });
        }
        return issueFarmCode(targetOpenid, options);
    };
    const request = (options.accountId
        ? withAccountCredentialLock(targetOpenid, options.accountId, operation)
        : operation()).finally(() => {
        if (farmCodeRequests.get(requestKey) === request)
            farmCodeRequests.delete(requestKey);
    });
    farmCodeRequests.set(requestKey, request);
    return request;
}
/**
 * 获取账号头像（微信）
 * 账号 avatar 字段（应用宝远程 URL）→ 白名单校验后代理下载
 * 返回 fetch Response（图片流），失败返回 null
 */
async function getAccountAvatar(openid) {
    if (!openid)
        return null;
    const account = findAccountByWxid(openid);
    const storedAvatar = account && account.avatar;
    if (storedAvatar && isAllowedAvatarUrl(storedAvatar)) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 10000);
            try {
                const response = await fetch(storedAvatar, { signal: controller.signal });
                if (response.ok)
                    return response;
            }
            finally {
                clearTimeout(timer);
            }
        }
        catch (error) {
            logger.warn('native avatar download failed', { openid, error: errorMessage(error) });
        }
    }
    return null;
}
/**
 * 微信凭证主动保活：用账号 refreshtoken 刷新 loginBuffer + token。
 * 调度层按服务端 expires_in 只在即将过期时调用；这里只负责一次原子滚动与持久化。
 */
async function keepWxCredentialAlive(acc, { shouldStart } = {}) {
    let account = asRecord(acc);
    if (!account.wxid || !account.refreshtoken || !account.loginBuffer) {
        return { Success: false, Message: '缺少微信凭证（refreshtoken/loginBuffer），请重新扫码登录', definitive: true };
    }
    return withAccountCredentialLock(account.wxid, account.id, async () => {
        const cancelled = { Success: false, superseded: true, Message: '微信账号绑定已变更或任务已取消' };
        const currentAccount = () => {
            const current = findAccountByWxid(account.wxid, account.id);
            return current?.platform === 'wx' && account.platform === 'wx'
                && current.username === account.username
                && current.credentialGeneration === account.credentialGeneration ? current : null;
        };
        const isActive = () => {
            const current = currentAccount();
            return !!current && current.autoLogin !== false && shouldStart?.() !== false;
        };
        let latestAccount = currentAccount();
        if (!isActive()) return cancelled;
        if (!latestAccount.loginBuffer || !latestAccount.refreshtoken) return cancelled;
        if (!latestAccount.credentialGeneration && typeof ensureAccountSessionMetadata === 'function') {
            const initialized = ensureAccountSessionMetadata(latestAccount.id);
            if (!initialized) return cancelled;
            account = initialized;
            latestAccount = initialized;
        }

        try {
            const refreshed = await wxLogin.refreshLoginBuffer({
                openid: String(latestAccount.wxid),
                refreshtoken: String(latestAccount.refreshtoken),
                accesstoken: String(latestAccount.accesstoken || ''),
                cookies: new Map(),
            }, {
                shouldContinue: isActive,
                onCredentialsRefreshed: async (checkpoint) => {
                    // A completed rotation remains usable only for the same authorization.
                    if (!currentAccount()) throw new Error(cancelled.Message);
                    persistCredentialFields(account.id, {
                        refreshtoken: checkpoint.refreshtoken, accesstoken: checkpoint.accesstoken,
                        ...buildCredentialMetadata(checkpoint, latestAccount, false),
                    });
                },
            });
            if (!isActive()) return cancelled;
            if (typeof addOrUpdateAccount === 'function') {
                addOrUpdateAccount({
                    id: account.id,
                    loginBuffer: refreshed.loginBuffer,
                    refreshtoken: refreshed.refreshtoken,
                    accesstoken: refreshed.accesstoken || latestAccount.accesstoken || '',
                    ...buildCredentialMetadata(refreshed, latestAccount, true),
                });
            }
            logger.info('wx credential keepalive ok', {
                accountId: account.id,
                expiresIn: Number(refreshed.credentialExpiresIn) || 0,
                refreshTokenRotated: refreshed.refreshTokenRotated === true,
            });
            return {
                Success: true,
                expiresAt: Number(refreshed.credentialExpiresAt) || 0,
                refreshTokenRotated: refreshed.refreshTokenRotated === true,
            };
        }
        catch (error) {
            if (!currentAccount()) return cancelled;
            const rotatedError = asRotatedCredentialError(error);
            if ((rotatedError.refreshtoken || rotatedError.accesstoken) && typeof addOrUpdateAccount === 'function') {
                addOrUpdateAccount({
                    id: account.id,
                    ...(rotatedError.refreshtoken ? { refreshtoken: rotatedError.refreshtoken } : {}),
                    ...(rotatedError.accesstoken ? { accesstoken: rotatedError.accesstoken } : {}),
                    ...buildCredentialMetadata(rotatedError, latestAccount, false),
                });
            }
            if (!isActive()) return cancelled;
            const message = humanizeWxCodeError(rotatedError.message);
            logCredentialFailure('keepWxCredentialAlive failed', rotatedError);
            return {
                Success: false,
                Message: message,
                definitive: isDefinitiveWxCredentialError(rotatedError.message),
            };
        }
    });
}
