const fetch = require("node-fetch");
const wxLoginAdapter = require("../services/wx-login-adapter");
const { DEFAULT_WX_CONFIG, getGlobalWxConfig } = require("../models/store");

const ACTIONS = new Set(["getqr", "checkqr", "jslogin"]);
const LEGACY_FAILURE_MESSAGE = "兼容微信登录服务未完成操作，请重试";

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
      if (settings.enabled === false && !["admin", "super_admin"].includes(req.currentUser.role)) {
        return res.status(403).json({ Success: false, Message: "管理员已关闭微信扫码登录" });
      }
      const config = legacyProxyConfig(settings);
      if (config) return res.json(await requestLegacyProxy(config, action, body));

      let data;
      if (action === "getqr") {
        data = await wxLoginAdapter.getQRCode(owner);
      } else if (action === "checkqr") {
        data = await wxLoginAdapter.checkQR(body.uuid, owner);
      } else {
        data = await wxLoginAdapter.getFarmCode(body.wxid || body.Wxid, {
          sessionId: body.sessionId || body.uuid,
          owner,
          accountId: body.accountId,
        });
      }
      if (data?.Success === false) {
        const message = String(data.Message || "");
        const reason = wxLoginAdapter.isWxScopeError(message) ? "authorization_invalid"
          : /过期|会话无效|session.*expired/i.test(message) ? "session_expired"
            : /timeout|超时|无法连接|网络/i.test(message) ? "transport"
              : /callback|授权兑换/i.test(message) ? "oauth_callback"
                : /buffer/i.test(message) ? "credential_exchange" : "unknown";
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
