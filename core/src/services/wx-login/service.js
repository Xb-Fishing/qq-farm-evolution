"use strict";
const __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.WxLoginService = void 0;
const node_crypto_1 = __importDefault(require("node:crypto"));
const { registerQrSession } = require("./qr-registration");
const { parseQrPoll } = require("./qr-poll");
const { isTransientReadFailure } = require("./transient-read");
const { getNativeWxLoginCode } = require("./native-protocol");
function asRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value
        : {};
}
const QR_CONNECT_URL = "https://open.weixin.qq.com/connect/qrconnect";
const QR_IMAGE_BASE = "https://open.weixin.qq.com/connect/qrcode/";
const QR_POLL_URL = "https://long.open.weixin.qq.com/connect/l/qrconnect";
const CALLBACK_URL = "https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_oauth";
const LOGIN_BUFFER_URL = "https://yybadaccess.3g.qq.com/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth";
const REFRESH_TOKEN_URL = "https://yybadaccess.3g.qq.com/pc_yyb_auth/pcyyb_refresh_token_auth";
const USER_INFO_URL = "https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_get_user_info";
const OAUTH_APP_ID = "wxd44977328b36e647";
const USER_AGENT = "Mozilla/5.0";
const LOGIN_BUFFER_ACCESS_KEY = "wgrdg373hy26ww2";
const DEFAULT_CREDENTIAL_EXPIRES_IN_SECONDS = 7200;
function cookieHeader(cookies) {
    return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}
function storeCookies(cookies, headers) {
    const headerValue = headers.get("set-cookie");
    const extendedHeaders = headers;
    const values = typeof extendedHeaders.getSetCookie === "function"
        ? extendedHeaders.getSetCookie()
        : headerValue ? [headerValue] : [];
    for (const value of values) {
        const pair = value.split(";", 1)[0].trim();
        const separator = pair.indexOf("=");
        if (separator > 0)
            cookies.set(pair.slice(0, separator), pair.slice(separator + 1).trim().replace(/^"([^"]*)"$/, "$1"));
    }
}
const transientQrErrors = new Set(["EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);
// Diagnostic only. A partial response still has an unknown outcome and cannot be replayed.
function requestFailure(error, response, timedOut) {
    const code = error?.code ?? error?.cause?.code;
    if (timedOut || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code))
        return response ? "body_timeout" : "timeout";
    if (response) return "body_read_failed";
    if (error?.name === "AbortError" || code === "ABORT_ERR") return "aborted";
    if (transientQrErrors.has(code) || ["ENOTFOUND", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"].includes(code))
        return "network";
    return "unknown";
}
const stageLabel = {
    qr_page: "微信扫码页面", qr_image: "微信二维码图片", qr_poll: "微信扫码状态",
    refresh_token: "微信凭据续期", login_buffer: "微信登录凭据兑换", user_info: "微信用户信息",
};
// A callback refusal can include a numeric diagnostic. It is optional, and a
// slow or broken error page must never replace the status received in headers.
async function callbackDiagnostic(response) {
    let reader, deadline;
    try {
        reader = response.body?.getReader?.();
        if (!reader) return Buffer.alloc(0);
        const chunks = [];
        let size = 0;
        deadline = setTimeout(() => reader.cancel().catch(() => {}), 250);
        while (true) {
            const { done, value } = await reader.read();
            if (done) return Buffer.concat(chunks);
            size += value.length;
            if (size > 4096) break;
            chunks.push(value);
        }
    } catch { /* Use only the HTTP status. */ }
    finally {
        clearTimeout(deadline);
        reader?.releaseLock();
    }
    return Buffer.alloc(0);
}
async function request(stage, url, cookies, init = {}, timeout = 35e3) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let mayRetry = stage === "qr_page" || stage === "qr_image";
    try {
        let currentUrl = url;
        const method = init.method || "GET";
        for (let redirects = 0; redirects <= 5;) {
            const headers = new Headers(init.headers);
            if (!headers.has("User-Agent"))
                headers.set("User-Agent", USER_AGENT);
            if (cookies.size && !headers.has("Cookie"))
                headers.set("Cookie", cookieHeader(cookies));
            let response;
            try {
                response = await fetch(currentUrl, { ...init, method, headers, redirect: "manual", signal: controller.signal });
                const { status } = response;
                if (status < 200 || status >= 400 || stage === "oauth_callback") {
                    // Only callback headers carry the grant. Never follow its landing page.
                    if (status >= 200 && status < 400) storeCookies(cookies, response.headers);
                    const diagnostic = stage === "oauth_callback" && (!cookies.get("openid") || !cookies.get("accesstoken"))
                        ? await callbackDiagnostic(response) : Buffer.alloc(0);
                    controller.abort();
                    return { status, body: diagnostic, headers: response.headers };
                }
                if (status < 300) {
                    const bytes = Buffer.from(await response.arrayBuffer());
                    storeCookies(cookies, response.headers);
                    return { status, body: bytes, headers: response.headers };
                }
                // Never redirect a credential POST, even on the same origin.
                if (method !== "GET" || init.redirect === "manual" || !response.headers.get("location")) {
                    controller.abort();
                    return { status, body: Buffer.alloc(0), headers: response.headers };
                }
            } catch (error) {
                // The original deadline and registration cover both reads.
                if (mayRetry && method === "GET" && currentUrl === url && !controller.signal.aborted
                    && isTransientReadFailure(error)) {
                    mayRetry = false;
                    continue;
                }
                // Only an identified connection failure before headers qualifies for
                // manual continuation. A partial reply has an unknown outcome.
                const transientTransport = stage === "login_buffer" && !response && !controller.signal.aborted
                    && isTransientReadFailure(error, transientQrErrors);
                throw Object.assign(new Error(`${stageLabel[stage] || "微信授权兑换"}网络异常，请稍后重试`), {
                    wxStage: stage, wxFailure: requestFailure(error, response, controller.signal.aborted),
                    ...(transientTransport ? { transientTransport } : {}),
                });
            }
            response.body?.cancel().catch(() => {});
            let next;
            try { next = new URL(response.headers.get("location"), currentUrl); }
            catch { throw Object.assign(new Error("微信登录请求跳转地址异常"), { wxStage: stage }); }
            if (next.origin !== new URL(currentUrl).origin || next.username || next.password)
                throw Object.assign(new Error("微信登录请求发生跨站跳转，请重新获取二维码"), { wxStage: stage });
            storeCookies(cookies, response.headers);
            currentUrl = next.toString();
            redirects++;
        }
        throw Object.assign(new Error("微信登录请求跳转次数过多"), { wxStage: stage });
    }
    finally {
        clearTimeout(timer);
    }
}
function responseData(response, stage) {
    try {
        return asRecord(JSON.parse(response.body.toString("utf8")));
    } catch {
        throw Object.assign(new Error(stageLabel[stage] + "响应格式异常"), { wxStage: stage, wxFailure: "invalid_json" });
    }
}
function positiveSeconds(value, fallback = DEFAULT_CREDENTIAL_EXPIRES_IN_SECONDS) {
    const seconds = Number.parseInt(String(value || ""), 10);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
}
function pickLoginBuffer(data) {
    const source = asRecord(data);
    const snake = asRecord(asRecord(asRecord(source.ext_info).list_s).login_buffer).value;
    const camel = asRecord(asRecord(asRecord(source.extInfo).listS).loginBuffer).value;
    const value = (Array.isArray(snake) ? snake[0] : undefined)
        || (Array.isArray(camel) ? camel[0] : undefined)
        || "";
    return typeof value === "string" ? value : "";
}
function attachRotatedCredentials(error, refreshToken, accessToken, lifetime = {}) {
    const credentialError = (error instanceof Error ? error : new Error(String(error)));
    credentialError.refreshtoken = refreshToken;
    credentialError.accesstoken = accessToken;
    credentialError.credentialExpiresAt = Number(lifetime.credentialExpiresAt) || 0;
    credentialError.credentialExpiresIn = Number(lifetime.credentialExpiresIn) || 0;
    credentialError.refreshTokenRotated = lifetime.refreshTokenRotated === true;
    credentialError.tokenRefreshSucceeded = true;
    return credentialError;
}
function credentialResponseError(stage, data) {
    const rawCode = data.code;
    const code = (typeof rawCode === "number" || (typeof rawCode === "string" && /^-?\d+$/.test(rawCode)))
        && Number.isSafeInteger(Number(rawCode)) ? Number(rawCode) : null;
    // Keep only a stage and numeric status. Upstream messages may echo credentials.
    const reason = code === 40188 ? "invalid scope" : "credential response rejected";
    const error = new Error(`WeChat ${stage} failed: code=${code ?? "unknown"} ${reason}`);
    error.wxStage = stage;
    error.wxCode = code;
    if (code === null || code === 0) error.wxFailure = "invalid_structure";
    return error;
}
function credentialHttpError(stage, status) {
    const action = stage === "refresh_token" ? "微信凭据续期" : "微信登录凭据兑换";
    const result = status === 403 ? "请求被拒绝" : "请求失败";
    return Object.assign(new Error(`${action}${result}（HTTP ${status}）`), { wxStage: stage, httpStatus: status });
}
function assertRegistration(session) {
    if (session.registration && (session.registration.guid !== session.guid || !session.registration.active()))
        throw Object.assign(new Error("微信扫码连接已断开，请刷新二维码后重新扫码"), { wxStage: "qr_registration" });
}
class WxLoginService {
    async createQrSession() {
        // Register before issuing the QR. Only this short-lived session owns the state.
        const registration = await registerQrSession();
        try {
            const result = await this.requestQrImage(registration.guid);
            result.session.registration = registration;
            assertRegistration(result.session);
            return result;
        } catch (error) {
            registration.release();
            throw error;
        }
    }
    async requestQrImage(guid) {
        const cookies = new Map();
        const params = new URLSearchParams({
            appid: OAUTH_APP_ID,
            redirect_uri: `${CALLBACK_URL}?login_type=WX`,
            response_type: "code",
            scope: "snsapi_login,snsapi_runtime_pcsdk",
            state: guid,
            fast_login: "1",
            self_redirect: "true"
        });
        const page = await request("qr_page", `${QR_CONNECT_URL}?${params}`, cookies);
        if (page.status < 200 || page.status >= 300)
            throw new Error(`Unable to create WeChat QR session (HTTP ${page.status})`);
        const uuid = /\/connect\/qrcode\/([^"'>\s]+)/.exec(page.body.toString("utf8"))?.[1];
        if (!uuid)
            throw new Error("Unable to parse the WeChat QR session");
        const qr = await request("qr_image", `${QR_IMAGE_BASE}${encodeURIComponent(uuid)}`, cookies);
        if (qr.status < 200 || qr.status >= 300)
            throw new Error(`Unable to download WeChat QR image (HTTP ${qr.status})`);
        return { session: { cookies, uuid, guid }, qr: qr.body };
    }
    async poll(session, isCurrent = () => true) {
        if (session.oauthCode || session.oauthCallbackComplete)
            return "authorized";
        const { uuid, guid, registration, cookies } = session;
        const ensureCurrent = () => {
            if (!isCurrent() || session.uuid !== uuid || session.guid !== guid
                || session.registration !== registration || session.cookies !== cookies)
                throw Object.assign(new Error("本次扫码已过期，请重新获取二维码"), { wxStage: "qr_registration" });
            assertRegistration(session);
        };
        ensureCurrent();
        const params = new URLSearchParams({ uuid: String(uuid || ""), _: String(Date.now()) });
        // A failed, cancelled or late poll must not modify the live cookie jar.
        const pending = new Map(cookies);
        const response = await request("qr_poll", `${QR_POLL_URL}?${params}`, pending, {}, 35e3);
        ensureCurrent();
        if (response.status < 200 || response.status >= 300)
            throw Object.assign(new Error(`微信扫码状态查询失败（HTTP ${response.status}）`), {
                wxStage: "qr_poll", httpStatus: response.status,
            });
        const { state, code } = parseQrPoll(response.body);
        if (state !== "cancelled" && state !== "expired") {
            for (const [name, value] of pending) cookies.set(name, value);
        }
        if (state === "authorized") session.oauthCode = code;
        return state;
    }
    async confirm(session) {
        if (session.loginBuffer && session.openid)
            return { openid: session.openid, loginBuffer: session.loginBuffer };
        // Cancellation and expiry clear the GUID while a request is in flight.
        const guid = session.guid;
        const ensureCurrent = () => {
            if (!guid || session.guid !== guid)
                throw new Error("二维码已失效，请重新获取");
        };
        if (!session.oauthCallbackComplete) {
            if (session.oauthCallbackAttempted || !/^[a-f0-9]{32}$/.test(session.guid || "")) {
                throw Object.assign(new Error("扫码授权会话已失效，请重新获取二维码"), { wxStage: "oauth_callback" });
            }
            if (!session.oauthCode)
                throw new Error("Waiting for scan authorization");
            // OAuth code is single-use: resume a failed buffer exchange from cookies,
            // never replay an already consumed authorization callback.
            assertRegistration(session);
            session.oauthCallbackAttempted = true;
            const code = session.oauthCode;
            session.oauthCode = void 0;
            if (session.registration) {
                await session.registration.check();
                // Cancellation or expiry may have won the race with the pong.
                assertRegistration(session);
                ensureCurrent();
            }
            const params = new URLSearchParams({ login_type: "WX", code, state: guid });
            // The callback can grant credentials on a redirect. Its landing page
            // is unrelated to the exchange and must not receive these cookies.
            const cookies = new Map([["guid", guid]]);
            const callback = await request("oauth_callback", `${CALLBACK_URL}?${params}`, cookies, {
                redirect: "manual",
                headers: {
                    "User-Agent": "YYBAppClient/5.10.8200.6949",
                    "Referer": `${new URL(QR_CONNECT_URL).origin}/`,
                    "Ual-Access-Guid": guid,
                },
            }).catch(error => {
                throw Object.assign(new Error("微信授权兑换网络异常，请重新获取二维码"), {
                    wxStage: "oauth_callback", wxFailure: error?.wxFailure,
                });
            }).finally(() => session.registration?.release());
            ensureCurrent();
            const openid = cookies.get("openid");
            const accessToken = cookies.get("accesstoken");
            if (callback.status < 200 || callback.status >= 400 || !openid || !accessToken) {
                let upstreamCode;
                try {
                    const { code } = JSON.parse(callback.body.toString("utf8"));
                    if (Number.isInteger(code) && Math.abs(code) <= 999999)
                        upstreamCode = code;
                } catch { /* Never include response text or credentials in errors. */ }
                const reason = callback.status === 403
                    ? "微信已确认，应用宝拒绝授权兑换（HTTP 403）。原账号未改动，请检查应用宝登录状态后重新获取二维码"
                    : callback.status >= 400
                        ? `微信授权兑换失败（HTTP ${callback.status}），请重新获取二维码并在微信内确认`
                        : "微信授权兑换未返回凭据，请重新获取二维码并在微信内确认";
                throw Object.assign(new Error(reason), {
                    wxStage: "oauth_callback", wxCode: callback.status, httpStatus: callback.status, upstreamCode,
                });
            }
            session.cookies = cookies;
            session.openid = openid;
            session.accesstoken = accessToken;
            session.refreshtoken = session.cookies.get("refreshtoken") || "";
            session.loginType = session.cookies.get("logintype") || "WX";
            session.credentialExpiresIn = positiveSeconds(session.cookies.get("expires_in"));
            session.credentialExpiresAt = Date.now() + session.credentialExpiresIn * 1000;
            session.oauthCallbackComplete = true;
        }
        const openid = session.openid;
        const accessToken = session.accesstoken;
        const refreshToken = session.refreshtoken || "";
        const loginType = session.loginType || "WX";
        const expiresIn = session.credentialExpiresIn;
        const credentialExpiresAt = session.credentialExpiresAt;
        const payload = JSON.stringify({ extInfo: { listS: { unionid: { value: [openid] }, user_id: { value: [openid] }, access_token: { value: [accessToken] } }, listI: { user_type: { value: [0] } } } });
        const timestamp = String(Date.now());
        const nonce = String(node_crypto_1.default.randomInt(1e3, 1e4));
        const signature = node_crypto_1.default.createHash("md5").update(`${payload}${timestamp}${LOGIN_BUFFER_ACCESS_KEY}${nonce}`).digest("hex");
        ensureCurrent();
        // A late Set-Cookie must not repopulate a destroyed session.
        const response = await request("login_buffer", LOGIN_BUFFER_URL, new Map(session.cookies), {
            method: "POST",
            body: payload,
            headers: { "Content-Type": "application/json", "Ual-Access-Businessid": "pc_yyb_auth", "Ual-Access-Timestamp": timestamp, "Ual-Access-Nonce": nonce, "Ual-Access-Signature": signature }
        });
        ensureCurrent();
        if (response.status === 403) this.destroy(session);
        if (response.status < 200 || response.status >= 300)
            throw credentialHttpError("login_buffer", response.status);
        const data = responseData(response, "login_buffer");
        const loginBuffer = data.code === 0 ? pickLoginBuffer(data) : "";
        if (typeof loginBuffer !== "string" || !loginBuffer) {
            throw credentialResponseError("login_buffer", data);
        }
        session.cookies.clear();
        session.openid = openid;
        session.accesstoken = accessToken;
        session.refreshtoken = refreshToken;
        session.loginBuffer = loginBuffer;
        session.loginType = loginType;
        session.credentialExpiresIn = expiresIn;
        session.credentialExpiresAt = credentialExpiresAt;
        session.refreshTokenObservedAt = refreshToken ? Date.now() : 0;
        return { openid, loginBuffer };
    }
    async fetchUserInfo(session) {
        if (!session || !session.openid || !session.accesstoken)
            throw new Error("登录会话未确认，无法获取用户信息");
        const timestamp = String(Date.now());
        const nonce = String(node_crypto_1.default.randomInt(1e3, 1e4));
        // pcyyb_get_user_info 的签名 key 为空串：md5(ts + "" + nonce)
        const signature = node_crypto_1.default.createHash("md5").update(`${timestamp}${nonce}`).digest("hex");
        const response = await request("user_info", USER_INFO_URL, session.cookies, {
            headers: {
                "Ual-Access-Access-Token": session.accesstoken,
                "Ual-Access-Login-Type": "2",
                "Ual-Access-Openid": session.openid,
                "Ual-Access-Businessid": "pc_yyb",
                "Ual-Access-Guid": session.guid || "web",
                "Ual-Access-Nonce": nonce,
                "Ual-Access-Requestid": String(node_crypto_1.default.randomInt(1e3, 1e4)),
                "Ual-Access-Signature": signature,
                "Ual-Access-Timestamp": timestamp
            }
        }, 4000);
        if (response.status < 200 || response.status >= 300)
            throw new Error(`Unable to fetch WeChat user info (HTTP ${response.status})`);
        return responseData(response, "user_info");
    }
    async issueCode(session, appId, isCurrent) {
        if (!session.loginBuffer)
            throw new Error("WeChat login session has not been confirmed");
        return getNativeWxLoginCode(session.loginBuffer, appId, isCurrent);
    }
    async refreshLoginBuffer(session, options = {}) {
        if (!session || !session.openid || !session.refreshtoken)
            throw new Error("缺少刷新凭证（refreshtoken），请重新扫码登录");
        // 字段必须 camelCase（refreshTokenRequest：userInfo/openId/refreshToken/accessToken/loginType），
        // 用 snake_case 服务器解析不到 refreshtoken → code=-109 "RefreshToken empty token"
        const payload = JSON.stringify({ userInfo: { openId: session.openid, refreshToken: session.refreshtoken, accessToken: session.accesstoken || "", loginType: "WX" } });
        const timestamp = String(Date.now());
        const nonce = String(node_crypto_1.default.randomInt(1e3, 1e4));
        const signature = node_crypto_1.default.createHash("md5").update(`${payload}${timestamp}${LOGIN_BUFFER_ACCESS_KEY}${nonce}`).digest("hex");
        const response = await request("refresh_token", REFRESH_TOKEN_URL, session.cookies, {
            method: "POST",
            body: payload,
            headers: {
                "Content-Type": "application/json",
                "Ual-Access-Businessid": "pc_yyb_auth",
                "Ual-Access-Timestamp": timestamp,
                "Ual-Access-Nonce": nonce,
                "Ual-Access-Signature": signature,
                // 显式携带当前账号凭据，避免依赖仅存在于扫码进程的 Cookie。
                // 是否缺少授权范围必须按响应判断，不能由 Cookie 有无推断。
                "Cookie": `openid=${session.openid}; accesstoken=${session.accesstoken || ""}; refreshtoken=${session.refreshtoken}`
            }
        });
        if (response.status < 200 || response.status >= 300)
            throw credentialHttpError("refresh_token", response.status);
        const data = responseData(response, "refresh_token");
        if (data.code !== 0)
            throw credentialResponseError("refresh_token", data);
        const info = asRecord(data.user_info || data.userInfo || asRecord(data.data).user_info || asRecord(data.data).userInfo);
        const accessToken = String(info.access_token || info.accessToken || info.accesstoken || "");
        const refreshToken = String(info.refresh_token || info.refreshToken || info.refreshtoken || session.refreshtoken);
        const expiresIn = positiveSeconds(info.expires_in || info.expiresIn);
        const credentialExpiresAt = Date.now() + expiresIn * 1000;
        const refreshTokenRotated = refreshToken !== String(session.refreshtoken || "");
        if (!accessToken)
            throw Object.assign(new Error("WeChat token refresh response missing access_token"), {
                wxStage: "refresh_token", wxFailure: "invalid_structure",
            });
        // refresh token 为滚动凭证：刷新接口成功后旧 token 已失效，后续 loginBuffer 请求即使失败，
        // 调用方也必须持久化这里的新 token，避免下一次使用旧 token 永久陷入 40030。
        session.accesstoken = accessToken;
        session.refreshtoken = refreshToken;
        // Token rotation is already effective upstream. Commit it before starting
        // the independent buffer request, including when that request never returns.
        if (typeof options.onCredentialsRefreshed === "function") {
            await options.onCredentialsRefreshed({
                refreshtoken: refreshToken, accesstoken: accessToken,
                credentialExpiresAt, credentialExpiresIn: expiresIn, refreshTokenRotated,
            });
        }
        if (typeof options.shouldContinue === "function" && !options.shouldContinue())
            throw new Error("微信更新准备已取消");
        // 用新凭证换新 loginBuffer（凭证放 Cookie 头，服务器可能校验）
        const lbPayload = JSON.stringify({ extInfo: { listS: { unionid: { value: [session.openid] }, user_id: { value: [session.openid] }, access_token: { value: [accessToken] } }, listI: { user_type: { value: [0] } } } });
        const ts2 = String(Date.now());
        const nonce2 = String(node_crypto_1.default.randomInt(1e3, 1e4));
        const sig2 = node_crypto_1.default.createHash("md5").update(`${lbPayload}${ts2}${LOGIN_BUFFER_ACCESS_KEY}${nonce2}`).digest("hex");
        try {
            const lbResp = await request("login_buffer", LOGIN_BUFFER_URL, session.cookies, {
                method: "POST",
                body: lbPayload,
                headers: { "Content-Type": "application/json", "Ual-Access-Businessid": "pc_yyb_auth", "Ual-Access-Timestamp": ts2, "Ual-Access-Nonce": nonce2, "Ual-Access-Signature": sig2, "Cookie": `openid=${session.openid}; accesstoken=${accessToken}; refreshtoken=${refreshToken}` }
            });
            if (lbResp.status < 200 || lbResp.status >= 300)
                throw credentialHttpError("login_buffer", lbResp.status);
            const lbData = responseData(lbResp, "login_buffer");
            const loginBuffer = lbData.code === 0 ? pickLoginBuffer(lbData) : "";
            if (typeof loginBuffer !== "string" || !loginBuffer) {
                throw credentialResponseError("login_buffer", lbData);
            }
            session.loginBuffer = loginBuffer;
            return {
                loginBuffer,
                refreshtoken: refreshToken,
                accesstoken: accessToken,
                credentialExpiresAt,
                credentialExpiresIn: expiresIn,
                refreshTokenRotated,
            };
        }
        catch (error) {
            const credentialError = attachRotatedCredentials(error, refreshToken, accessToken, {
                credentialExpiresAt,
                credentialExpiresIn: expiresIn,
                refreshTokenRotated,
            });
            credentialError.wxStage = "login_buffer";
            throw credentialError;
        }
    }
    destroy(session) {
        session.registration?.release();
        session.cookies.clear();
        session.oauthCode = void 0;
        session.guid = void 0;
        session.oauthCallbackComplete = false;
        session.oauthCallbackAttempted = false;
        session.openid = void 0;
        session.accesstoken = void 0;
        session.refreshtoken = void 0;
        session.loginBuffer = void 0;
        session.loginType = void 0;
        session.credentialExpiresAt = void 0;
        session.credentialExpiresIn = void 0;
        session.refreshTokenObservedAt = void 0;
    }
}
exports.WxLoginService = WxLoginService;
