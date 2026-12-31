const { createHash } = require("node:crypto");
const fetch = require("node-fetch");
const wxLoginAdapter = require("../services/wx-login-adapter");
const { DEFAULT_WX_CONFIG, getGlobalWxConfig } = require("../models/store");

const ACTIONS = new Set(["getqr", "checkqr", "jslogin", "cancelqr"]);
const LEGACY_FAILURE_MESSAGE = "兼容微信登录服务未完成操作，请重试";
const SCAN_SESSION_TTL = 300_000;
const MAX_SCAN_SESSIONS = 512;
const scanText = value => typeof value === "string" && value.length <= 512 ? value.trim() : "";
const invalidScan = () => ({ Success: false, definitive: true, Message: "扫码会话无效或已过期，请重新扫码" });

function projectLegacyReply(data, action) {
  const native = data.Success === true;
  if (!native && !(data.Success === undefined && data.code === 0)) {
    if (data.Success === undefined && action === "checkqr" && (data.code === -1 || data.code === -2)) {
      return { code: data.code };
    }
    if (data.Success === false || Number.isSafeInteger(data.code)) {
      return { Success: false, Message: LEGACY_FAILURE_MESSAGE, definitive: data.definitive === true };
    }
    throw new Error("Invalid WeChat proxy reply");
  }

  const payload = native ? data.Data : (data.data || data.Data);
  const firstText = (...values) => values.find(value => typeof value === "string" && value) || "";
  if (action === "getqr") {
    const uuid = firstText(payload?.Uuid, payload?.uuid);
    const qrBase64 = firstText(payload?.QrBase64, payload?.qrBase64);
    if (uuid && qrBase64) return native
      ? { Success: true, Data: { Uuid: uuid, QrBase64: qrBase64 } }
      : { code: 0, data: { uuid, qrBase64 } };
  } else if (action === "jslogin") {
    const code = firstText(payload?.code, payload?.Code);
    if (code) return native ? { Success: true, Data: { code } } : { code: 0, data: { code } };
  } else {
    const details = native ? (payload?.acctSectResp || payload?.AcctSectResp) : payload;
    const identity = firstText(details?.wxid, details?.Wxid, details?.userName, details?.UserName);
    if (identity) {
      const nickname = firstText(details.nickname, details.Nickname, details.nickName, details.NickName);
      const avatar = firstText(details.avatar, details.Avatar, details.avatarUrl, details.AvatarUrl,
        details.headImgUrl, details.HeadImgUrl);
      return native
        ? { Success: true, Data: { acctSectResp: { userName: identity, nickName: nickname, avatar } } }
        : { code: 0, data: { wxid: identity, nickname, avatar } };
    }
    if (!native) return { code: -1 };
    if (payload?.status === 0 || payload?.status === 1) return { Success: true, Data: { status: payload.status } };
  }
  throw new Error("Invalid WeChat proxy reply");
}

function legacyProxyConfig(config) {
  const envKey = process.env.WX_PROXY_API_KEY?.trim();
  if (envKey) {
    return {
      apiKey: envKey,
      url: process.env.WX_PROXY_API_URL?.trim(),
      appId: process.env.WX_PROXY_APP_ID?.trim() || DEFAULT_WX_CONFIG.appId,
    };
  }
  const apiKey = config.apiKey?.trim();
  return apiKey ? {
    apiKey,
    url: config.proxyApiUrl || DEFAULT_WX_CONFIG.proxyApiUrl,
    appId: config.appId || DEFAULT_WX_CONFIG.appId,
  } : null;
}

async function requestLegacyProxy(config, action, payload) {
  const target = new URL(config.url);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password || target.hash) {
    throw new Error("Invalid WeChat proxy configuration");
  }
  target.searchParams.set("api_key", config.apiKey);
  target.searchParams.set("action", action);

  let body = {};
  if (action === "checkqr") body = { uuid: payload.uuid };
  if (action === "jslogin") body = { wxid: payload.wxid || payload.Wxid || "", appid: config.appId };
  const response = await fetch(target.toString(), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(action === "getqr" ? 85_000 : 110_000),
    size: 2 * 1024 * 1024,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("Unexpected WeChat proxy HTTP status");
  const data = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid WeChat proxy reply");
  return projectLegacyReply(data, action);
}

function registerAdminProxyRoutes({ app, logger }) {
  const legacySessions = new Map();
  // Logging only. The adapter still checks every poll and returns the same
  // expired response regardless of ownership or cancellation history.
  const recentlyCancelled = new Map();
  const cancelKey = (owner, id) => createHash("sha256").update(JSON.stringify([owner, id])).digest("hex");
  function noteCancellation(owner, id) {
    const now = Date.now();
    for (const [key, at] of recentlyCancelled) {
      if (now < at || now - at >= 30000) recentlyCancelled.delete(key);
    }
    if (recentlyCancelled.size >= MAX_SCAN_SESSIONS)
      recentlyCancelled.delete(recentlyCancelled.keys().next().value);
    recentlyCancelled.set(cancelKey(owner, id), now);
  }
  function consumeCancellation(owner, id) {
    if (!recentlyCancelled.size) return false;
    const key = cancelKey(owner, id);
    const at = recentlyCancelled.get(key);
    if (!recentlyCancelled.delete(key)) return false;
    const age = Date.now() - at;
    return age >= 0 && age < 30000;
  }
  function sameProxy(a, b) {
    return !!b && a.url === b.url && a.appId === b.appId && a.apiKey === b.apiKey;
  }
  async function legacyScan(config, action, owner, sessionId, wxid, privileged) {
    const stillAllowed = () => {
      const settings = getGlobalWxConfig();
      return (privileged || settings.enabled !== false) && sameProxy(config, legacyProxyConfig(settings));
    };
    if (action === "getqr") {
      for (const [id, session] of legacySessions) {
        if (session.expiresAt <= Date.now()) legacySessions.delete(id);
      }
      const startedAt = Date.now();
      if (legacySessions.size >= MAX_SCAN_SESSIONS) return { Success: false, Message: "扫码会话繁忙，请稍后重试" };
      const result = await requestLegacyProxy(config, action, {});
      if (result.Success === false) return result;
      const id = scanText(result.Data?.Uuid || result.data?.uuid);
      if (!id || !stillAllowed() || startedAt + SCAN_SESSION_TTL <= Date.now()
        || legacySessions.has(id) || legacySessions.size >= MAX_SCAN_SESSIONS) return invalidScan();
      legacySessions.set(id, { owner, config, expiresAt: startedAt + SCAN_SESSION_TTL, identity: "", pending: false });
      return result;
    }

    const session = legacySessions.get(sessionId);
    const current = () => legacySessions.get(sessionId) === session && session.expiresAt > Date.now();
    if (!session || session.owner !== owner || !current()
      || !sameProxy(session.config, config)
      || (action === "jslogin" && (!wxid || session.identity !== wxid))) return invalidScan();
    if (session.pending) return { Success: false, Message: "扫码请求处理中，请稍后重试" };
    session.pending = true;
    try {
      const result = await requestLegacyProxy(config, action, { uuid: sessionId, wxid });
      if (!current() || !stillAllowed()) {
        if (legacySessions.get(sessionId) === session) legacySessions.delete(sessionId);
        return invalidScan();
      }
      if (result.definitive || (action === "jslogin" && result.Success !== false)) legacySessions.delete(sessionId);
      else if (action === "checkqr") {
        const identity = scanText(result.Data?.acctSectResp?.userName || result.data?.wxid);
        if (identity && session.identity && identity !== session.identity) {
          legacySessions.delete(sessionId);
          return invalidScan();
        } else if (identity) session.identity = identity;
      }
      return result;
    } finally {
      session.pending = false;
    }
  }

  app.post("/api/proxy", async (req, res) => {
    const owner = req.currentUser?.username;
    if (!owner) return res.status(401).json({ code: -1, msg: "未登录" });

    const body = req.body;
    const action = body?.action;
    if (!ACTIONS.has(action) || Array.isArray(body)) {
      return res.status(400).json({ code: -1, msg: "不支持的微信登录操作" });
    }

    try {
      const settings = getGlobalWxConfig();
      const privileged = ["admin", "super_admin"].includes(req.currentUser.role);
      if (settings.enabled === false && !privileged) {
        return res.status(403).json({ Success: false, Message: "管理员已关闭微信扫码登录" });
      }
      const sessionId = scanText(action === "jslogin" ? body.sessionId ?? body.uuid : body.uuid);
      const wxid = scanText(body.wxid ?? body.Wxid);
      if ((action !== "getqr" && !sessionId) || (action === "jslogin" && !wxid)) return res.json(invalidScan());
      // Cancel only an unconfirmed local QR owned by this panel user. Never
      // forward cancellation or reveal whether another user's session exists.
      if (action === "cancelqr") {
        const current = wxLoginAdapter.getWxSessionInfo(sessionId, owner);
        if (current && !current.confirmed && wxLoginAdapter.cancelWxSession(sessionId, owner) === true)
          noteCancellation(owner, sessionId);
        return res.json({ Success: true });
      }
      const config = legacyProxyConfig(settings);
      if (config) return res.json(await legacyScan(config, action, owner, sessionId, wxid, privileged));

      let data;
      if (action === "getqr") {
        data = await wxLoginAdapter.getQRCode(owner);
        if (data?.Success && data.Data?.Uuid && recentlyCancelled.size)
          recentlyCancelled.delete(cancelKey(owner, data.Data.Uuid));
      } else if (action === "checkqr") {
        data = await wxLoginAdapter.checkQR(sessionId, owner);
      } else {
        const session = wxLoginAdapter.getWxSessionInfo(sessionId, owner);
        if (!session?.confirmed || session.openid !== wxid) return res.json(invalidScan());
        data = await wxLoginAdapter.getFarmCode(wxid, { sessionId, owner, intentKey: "browser-scan" });
      }
      if (data?.Success === false) {
        const { wxStage, httpStatus } = data;
        if (action === "checkqr" && wxStage === "qr_poll" && data.definitive === true && data.wxFailure) {
          const reason = ["poll_empty", "poll_incomplete", "poll_unknown_status", "poll_format", "poll_conflict",
            "poll_invalid_grant", "poll_oversize", "poll_page"].includes(data.wxFailure) ? data.wxFailure : "unknown";
          const status = data.pollStatus;
          logger.warn?.("微信扫码状态未确认", {
            event: "wx_login_stage_failure", phase: action, stage: wxStage, reason,
            ...(reason === "poll_unknown_status" && Number.isInteger(status) && status >= 100 && status <= 999
              ? { pollStatus: status } : {}),
          });
          // The browser uses Success. Generic request diagnostics use ok.
          return res.json({ ...data, ok: false });
        }
        if (action === "jslogin" && (wxStage === "node_discovery" || wxStage === "code_exchange")
          && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
          && (httpStatus < 200 || httpStatus >= 300)) {
          const reason = httpStatus === 403 ? "upstream_http_refused" : "upstream_http_error";
          logger.warn?.("微信登录阶段未完成", {
            event: "wx_login_stage_failure", phase: action, reason, stage: wxStage, httpStatus,
          });
          return res.json(data);
        }
        if (action === "jslogin" && ["node_discovery", "long_link", "short_link", "manual_auth", "code_exchange"].includes(wxStage)
          && ["network", "transient_network", "timeout", "unsupported_proxy", "invalid_json", "invalid_structure", "unconfirmed"].includes(data.wxFailure)) {
          logger.warn?.("微信登录阶段未完成", {
            event: "wx_login_stage_failure", phase: action, reason: data.wxFailure, stage: wxStage,
          });
          return res.json(data);
        }
        const message = String(data.Message || "");
        const reason = wxLoginAdapter.isWxScopeError(message) ? "authorization_invalid"
          : /过期|会话无效|session.*expired/i.test(message) ? "session_expired"
            : /timeout|超时|无法连接|网络/i.test(message) ? "transport"
              : /callback|授权兑换/i.test(message) ? "oauth_callback"
                : /buffer/i.test(message) ? "credential_exchange" : "unknown";
        if (action === "checkqr" && reason === "session_expired" && consumeCancellation(owner, sessionId))
          logger.info?.("已拒绝主动取消的旧二维码", { event: "wx_scan_cancelled", phase: action });
        else
          logger.warn?.("微信登录阶段未完成", { event: "wx_login_stage_failure", phase: action, reason });
      }
      return res.json(data);
    } catch {
      logger.error("微信登录请求失败", { phase: action });
      return res.status(502).json({ code: -1, msg: "微信登录服务暂不可用，请稍后重试" });
    }
  });
}

module.exports = { registerAdminProxyRoutes };
