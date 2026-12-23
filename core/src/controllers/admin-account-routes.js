const { prepareMengkaNtAccount } = require('./mengka-nt-bridge');
const { hasAccountSubject } = require('./admin-account-access');
const { stripHarvestLinkFields } = require('../models/harvest-links');
const {
  sanitizeAccountHttpApiConfig,
  isAccountHttpApiConfigured,
  createNapcatClient,
} = require('../services/napcat-qq-login');

const LOG_SNAPSHOT_LIMIT = 100;
const logAccountId = log => String(log.accountId || log.id || "");

function createLogSnapshotEmitter({
  provider, getSocketSession, canAccessAccount, getAccessibleAccountIdsForUser,
}, { afterClear = false } = {}) {
  const runtimeByView = new Map();
  let history;

  return (socket) => {
    const accountId = socket.data.accountId;
    const currentUser = getSocketSession(socket);
    if (typeof accountId !== "string" || !hasAccountSubject(currentUser)) return;
    if (accountId && !canAccessAccount({ currentUser }, accountId)) return;

    const accessibleIds = new Set(getAccessibleAccountIdsForUser(currentUser).map(String));
    const inScope = id => id !== "" && accessibleIds.has(id) && (!accountId || id === accountId);
    const view = accountId || "all";

    if (typeof provider.getLogs === "function") {
      if (!runtimeByView.has(accountId)) {
        const logs = provider.getLogs(accountId, { limit: LOG_SNAPSHOT_LIMIT });
        runtimeByView.set(accountId, Array.isArray(logs) ? logs : []);
      }
      socket.emit("logs:snapshot", {
        accountId: view,
        logs: runtimeByView.get(accountId).filter(log => {
          const id = logAccountId(log);
          return (!accountId && !id) || inScope(id);
        }),
      });
    }
    if (afterClear || typeof provider.getAccountLogs === "function") {
      if (history === undefined) {
        const logs = provider.getAccountLogs?.(afterClear ? 300 : LOG_SNAPSHOT_LIMIT);
        history = Array.isArray(logs) ? logs : [];
      }
      socket.emit("account-logs:snapshot", {
        accountId: view,
        logs: history.filter(log => inScope(logAccountId(log))),
      });
    }
  };
}

function createLogQuery(query) {
  return {
    limit: Number.parseInt(query.limit) || 100,
    tag: query.tag || "",
    module: query.module || "",
    event: query.event || "",
    keyword: query.keyword || "",
    isWarn: query.isWarn,
    timeFrom: query.timeFrom || "",
    timeTo: query.timeTo || "",
  };
}

function isAdminUser(user) {
  return user && (user.role === "admin" || user.role === "super_admin");
}

function hasWxRefreshIdentity(account) {
  return account?.platform === "wx" && !!String(account.wxid || "").trim();
}

const PROTECTED_WX_CREDENTIAL_FIELDS = [
  "loginBuffer",
  "refreshtoken",
  "accesstoken",
  "refreshToken",
  "accessToken",
  "wxCredentialExpiresAt",
  "wxCredentialExpiresIn",
  "wxRefreshTokenObservedAt",
  "wxCredentialLastSuccessAt",
];

function stripProtectedWxCredentials(source) {
  const result = { ...(source && typeof source === "object" ? source : {}) };
  for (const field of PROTECTED_WX_CREDENTIAL_FIELDS) delete result[field];
  return result;
}

const { CLIENT_VERSION_RE, configuredClientVersion } = require('../runtime/client-runtime-version');

function parseOfficialGatewayUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "wss:"
    || url.hostname !== "gate-obt.nqf.qq.com"
    || url.pathname !== "/prod/ws") return null;
  const code = String(url.searchParams.get("code") || "").trim();
  const clientVersion = String(url.searchParams.get("ver") || "").trim();
  if (!code || !CLIENT_VERSION_RE.test(clientVersion)) return null;
  return { code, clientVersion };
}

function syncGatewayClientVersion(gateway, store, updateRuntimeConfig) {
  if (!gateway || !store || typeof store.getSystemConfig !== "function") return false;
  const currentSystemConfig = store.getSystemConfig() || {};
  if (configuredClientVersion(currentSystemConfig.platform || "qq", gateway) !== gateway.clientVersion
      || currentSystemConfig.clientVersion === gateway.clientVersion) return false;
  const savedSystemConfig = store.setSystemConfig({
    ...currentSystemConfig,
    clientVersion: gateway.clientVersion,
  });
  if (savedSystemConfig && typeof updateRuntimeConfig === "function") {
    updateRuntimeConfig(savedSystemConfig);
  }
  return !!savedSystemConfig;
}

function registerHarvestLinkRoutes({ app, store, canAccessAccount }) {
  const path = "/api/accounts/:id/harvest-link";

  function withAccount(handler) {
    return (req, res) => {
      if (!hasAccountSubject(req.currentUser)) {
        return res.status(401).json({ ok: false, error: "未登录" });
      }
      const accountId = String(req.params.id || "").trim();
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }
      try {
        return handler(req, res, accountId);
      } catch {
        return res.status(500).json({ ok: false, error: "无法读取或保存账号关联" });
      }
    };
  }

  app.get(path, withAccount((req, res, accountId) => {
    const data = store.getHarvestLinkSettings(accountId);
    if (!data) return res.status(404).json({ ok: false, error: "账号不存在" });
    return res.json({ ok: true, data });
  }));

  app.put(path, withAccount((req, res, accountId) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || !Object.hasOwn(body, "mainAccountId")
        || (body.mainAccountId !== null && (typeof body.mainAccountId !== "string" || !body.mainAccountId.trim()))) {
      return res.status(400).json({ ok: false, error: "请选择大号，或提交 null 解除关联" });
    }
    const selectedId = body.mainAccountId?.trim() || null;
    if (selectedId && !canAccessAccount(req, selectedId)) {
      return res.status(403).json({ ok: false, error: "无权访问所选账号" });
    }
    const result = store.setHarvestLink(accountId, selectedId);
    if (result.error) return res.status(result.status).json({ ok: false, error: result.error });
    return res.json({ ok: true, data: result.data });
  }));
}

function registerAdminAccountRoutes({
  app,
  provider,
  getIo,
  getSocketSession,
  addOrUpdateAccount,
  deleteAccount,
  findAccountByRef,
  getAccountsForUser,
  getAccountIdFromRequest,
  resolveAccountReference,
  canAccessAccount,
  getAccessibleAccountIdsFromRequest,
  getAccessibleAccountIdsForUser,
  sendProviderError,
  store,
  updateRuntimeConfig,
  httpApiClient,
}) {
  const napcatClient = httpApiClient || createNapcatClient();
  const snapshotOptions = { provider, getSocketSession, canAccessAccount, getAccessibleAccountIdsForUser };

  function accountView(req) {
    const currentUser = req.currentUser;
    if (!currentUser) return { accounts: [], nextId: 1 };
    const data = provider.getAccounts();
    const visible = isAdminUser(currentUser) && req.mengkaNtBridge !== true
      ? data.accounts
      : data.accounts.filter(account => account.username === currentUser.username);
    return { ...data, accounts: visible.map(account => {
      const safe = stripProtectedWxCredentials(account);
      delete safe.sessionGeneration;
      delete safe.credentialGeneration;
      return safe;
    }) };
  }

  app.get("/api/accounts", (req, res) => {
    try {
      res.json({ ok: true, data: accountView(req) });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts/refresh-wx-codes", async (req, res) => {
    try {
      const currentUser = req.currentUser;
      if (!currentUser) {
        return res.status(401).json({ ok: false, error: "未登录" });
      }
      if (!provider || typeof provider.refreshAccountCode !== "function") {
        return res.status(500).json({ ok: false, error: "自动刷新服务不可用" });
      }

      const allAccounts = getAccountsForUser();
      const accessibleAccounts = isAdminUser(currentUser)
        ? allAccounts
        : allAccounts.filter(
            (account) => account && account.username === currentUser.username,
          );
      const targetAccounts = accessibleAccounts.filter(hasWxRefreshIdentity);

      if (targetAccounts.length === 0) {
        return res.json({
          ok: false,
          error: "没有可刷新的微信账号",
          data: { total: 0, success: 0, failed: 0, skipped: accessibleAccounts.length },
        });
      }

      const results = [];
      for (const account of targetAccounts) {
        try {
          const result = await provider.refreshAccountCode(account.id);
          const success = result && result.ok !== false;
          results.push({
            accountId: account.id,
            name: account.name || account.nick || account.id,
            ok: success,
            error: success ? "" : "刷新失败",
          });
        } catch (error) {
          results.push({
            accountId: account.id,
            name: account.name || account.nick || account.id,
            ok: false,
            error: error.message || "刷新失败",
          });
        }
      }

      const success = results.filter((item) => item.ok).length;
      const failed = results.length - success;
      res.json({
        ok: failed === 0,
        data: {
          total: results.length,
          success,
          failed,
          skipped: accessibleAccounts.length - targetAccounts.length,
          results,
        },
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/account/remark", (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const accountRef =
        body.id || body.accountId || body.uin || req.headers["x-account-id"];
      const account = findAccountByRef(getAccountsForUser(), accountRef);
      const accountId = String(account?.id || "");
      if (!accountId || !canAccessAccount(req, accountId)) {
        return res.status(404).json({ ok: false, error: "Account not found" });
      }

      const remark = String(
        body.remark !== undefined ? body.remark : body.name || "",
      ).trim();
      if (!remark) {
        return res.status(400).json({ ok: false, error: "Missing remark" });
      }

      addOrUpdateAccount({ id: accountId, name: remark });
      if (provider && typeof provider.setRuntimeAccountName === "function") {
        provider.setRuntimeAccountName(accountId, remark);
      }
      if (provider && provider.addAccountLog) {
        provider.addAccountLog("update", `更新账号备注: ${  remark}`, accountId, remark);
      }
      res.json({ ok: true, data: accountView(req) });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts", async (req, res) => {
    try {
      const rawBody = req.body && typeof req.body === "object" ? req.body : {};
      let bridgeAccount = null;
      // Older plugin configurations post this exact QQ/UIN payload to the
      // regular account endpoint. Bind it using the same owner and QQ checks.
      const qqBridgePayload = rawBody.platform === 'qq' && rawBody.qq && rawBody.qq === rawBody.uin
        && typeof rawBody.code === 'string' && Object.keys(rawBody).every(key =>
          ['id', 'name', 'code', 'platform', 'uin', 'qq'].includes(key));
      if (req.mengkaNtBridge === true || qqBridgePayload) {
        if (!req.currentUser) return res.status(401).json({ ok: false, error: '未登录' });
        // Authorize before looking up or comparing another account's QQ binding.
        if (rawBody.id && !canAccessAccount(req, resolveAccountReference(rawBody.id))) {
          return res.status(403).json({ ok: false, error: '无权访问此账号' });
        }
        bridgeAccount = prepareMengkaNtAccount(rawBody, getAccountsForUser(), req.currentUser, resolveAccountReference);
        if (bridgeAccount.error) return res.status(bridgeAccount.status).json({ ok: false, error: bridgeAccount.error });
      }
      const body = stripHarvestLinkFields(stripProtectedWxCredentials(bridgeAccount ? bridgeAccount.body : rawBody));
      for (const field of ["running", "connected", "recovery", "needsWxRescan", "sessionGeneration", "credentialGeneration"]) delete body[field];
      const gateway = parseOfficialGatewayUrl(body.gatewayUrl);
      if (body.gatewayUrl && !gateway) {
        return res.status(400).json({ ok: false, error: "WebSocket URL 无效或缺少有效的 code/ver" });
      }
      if (gateway) body.code = gateway.code;
      delete body.gatewayUrl;
      const currentUser = req.currentUser;
      const isUpdate = !!body.id;
      const isAdmin = isAdminUser(currentUser);

      if (isUpdate && currentUser && !isAdmin) {
        if (!canAccessAccount(req, resolveAccountReference(body.id))) {
          return res.status(403).json({ ok: false, error: "无权访问此账号" });
        }
        delete body.username;
      }

      const bridgeResponse = state => ({ source: 'mengka_nt', state, startPolicy: 'new_or_confirmed_offline' });
      if (bridgeAccount?.existing && bridgeAccount.existing.code === body.code
          && bridgeAccount.existing.name === body.name) {
        return res.json({ ok: true, data: accountView(req), startup: { queued: false, autoRefreshEnabled: false },
          bridge: bridgeResponse('unchanged') });
      }

      const resolvedId = isUpdate ? resolveAccountReference(body.id) : "";
      const nextAccount = isUpdate
        ? { ...body, id: resolvedId || String(body.id) }
        : body;
      if (Object.hasOwn(body, "httpApiEnabled") || Object.hasOwn(body, "httpApiUrl")) {
        const existingForHttpApi = isUpdate
          ? getAccountsForUser().find(account => String(account.id) === String(nextAccount.id))
          : null;
        if (String(nextAccount.platform || existingForHttpApi?.platform || "qq") === "wx") {
          return res.status(400).json({ ok: false, error: "仅 QQ 账号支持 HTTPAPI 取码" });
        }
        try {
          const httpConfig = sanitizeAccountHttpApiConfig({
            ...(Object.hasOwn(body, "httpApiEnabled") ? { httpApiEnabled: body.httpApiEnabled } : {}),
            ...(Object.hasOwn(body, "httpApiUrl") ? { httpApiUrl: body.httpApiUrl } : {}),
          }, existingForHttpApi);
          nextAccount.httpApiEnabled = httpConfig.httpApiEnabled;
          nextAccount.httpApiUrl = httpConfig.httpApiUrl;
        } catch (error) {
          return res.status(400).json({ ok: false, error: error.message });
        }
      }

      const wxScan = Boolean(body.wxSessionId && body.wxid && currentUser && nextAccount.platform === "wx");
      const existingWxScan = isUpdate && wxScan;
      if (body.wxSessionId && (!wxScan || typeof body.code !== "string" || !body.code.trim() || body.code.length > 512)) {
        return res.status(400).json({ ok: false, error: "微信扫码会话或农场登录码无效，请重新扫码" });
      }
      // 扫码凭证只允许由同一登录用户持有的短期会话写入账号。
      if (wxScan) {
        const wxLoginAdapter = require("../services/wx-login-adapter");
        const pending = wxLoginAdapter.peekPendingWxInfo(
          body.wxSessionId,
          body.wxid,
          currentUser.username,
        );
        if (!pending) {
          return res.status(400).json({ ok: false, error: "微信扫码会话无效或已过期，请重新扫码" });
        }
        Object.assign(nextAccount, {
          loginBuffer: pending.loginBuffer,
          refreshtoken: pending.refreshtoken,
          accesstoken: pending.accesstoken,
          wxCredentialExpiresAt: pending.wxCredentialExpiresAt,
          wxCredentialExpiresIn: pending.wxCredentialExpiresIn,
          wxRefreshTokenObservedAt: pending.wxRefreshTokenObservedAt,
          wxCredentialLastSuccessAt: pending.wxCredentialLastSuccessAt,
          avatar: pending.avatar || nextAccount.avatar || "",
          wxDefaultsApplied: true,
        });
      }

      // wxid 换绑后旧账号凭据绝不能继续使用；只有新的扫码会话可以重新写入。
      if (isUpdate) {
        const existing = getAccountsForUser().find(
          (account) => String(account.id) === String(nextAccount.id),
        );
        const wxidChanged = existing
          && Object.hasOwn(body, "wxid")
          && String(existing.wxid || "") !== String(body.wxid || "");
        if (wxidChanged && !body.wxSessionId) {
          Object.assign(nextAccount, {
            loginBuffer: "",
            refreshtoken: "",
            accesstoken: "",
            wxCredentialExpiresAt: 0,
            wxCredentialExpiresIn: 0,
            wxRefreshTokenObservedAt: 0,
            wxCredentialLastSuccessAt: 0,
          });
        }
      }

      let wasRunning = false;
      if (isUpdate && provider.isAccountRunning) {
        wasRunning = provider.isAccountRunning(nextAccount.id);
      }

      let onlyRenaming = false;
      if (isUpdate) {
        const accounts = provider.getAccounts();
        const existing = accounts.accounts.find(
          (account) => account.id === nextAccount.id,
        );
        if (existing) {
          const keys = Object.keys(nextAccount);
          const nonRestartKeys = new Set(["id", "name", "httpApiEnabled", "httpApiUrl"]);
          onlyRenaming = keys.includes("id") && keys.every(key => nonRestartKeys.has(key));
        }
      }

      if (!isUpdate && currentUser) nextAccount.username = currentUser.username;
      const wxLoginAdapter = require("../services/wx-login-adapter");
      const lookup = id => getAccountsForUser().find(account => String(account.id) === String(id));
      const original = existingWxScan ? lookup(nextAccount.id) : null;
      if (existingWxScan && (!original || original.platform !== "wx" || !canAccessAccount(req, nextAccount.id))) {
        return res.status(original ? 403 : 404).json({ ok: false, error: "无法为此账号保存微信扫码授权" });
      }
      if (existingWxScan) {
        delete nextAccount.username;
        delete nextAccount.autoLogin;
      }
      const originalGeneration = original?.credentialGeneration;
      const originalOwner = original?.username;
      const scanUser = currentUser?.username;
      const scanOwner = existingWxScan ? originalOwner : scanUser;
      let savedScan;
      let bridgeCodeChanged = false;
      const saveAccount = () => {
        if (bridgeAccount?.existing) {
          const latest = lookup(nextAccount.id);
          if (!latest || latest.platform !== 'qq' || String(latest.qq || latest.uin || '') !== body.qq
              || latest.username !== currentUser.username || !canAccessAccount(req, nextAccount.id)) {
            const error = new Error('账号绑定已变化，请重新读取账号列表后推送');
            error.statusCode = 409;
            throw error;
          }
          if (latest.code !== bridgeAccount.existing.code && latest.code !== body.code) {
            const error = new Error('已有更新的登录码，请重新读取账号后推送');
            error.statusCode = 409;
            throw error;
          }
          bridgeCodeChanged = latest.code !== body.code;
        }
        if (wxScan) {
          const latest = wxLoginAdapter.peekPendingWxInfo(body.wxSessionId, body.wxid, currentUser.username);
          const current = existingWxScan ? lookup(nextAccount.id) : null;
          if (!latest || (existingWxScan && (!current || current.platform !== "wx" || current.username !== originalOwner
            || current.credentialGeneration !== originalGeneration || !canAccessAccount(req, nextAccount.id)))) {
            const error = new Error("微信扫码会话已过期、已保存或账号已变化，请重新扫码");
            error.statusCode = 409;
            throw error;
          }
          Object.assign(nextAccount, {
            loginBuffer: latest.loginBuffer, refreshtoken: latest.refreshtoken, accesstoken: latest.accesstoken,
            wxCredentialExpiresAt: latest.wxCredentialExpiresAt, wxCredentialExpiresIn: latest.wxCredentialExpiresIn,
            wxRefreshTokenObservedAt: latest.wxRefreshTokenObservedAt, wxCredentialLastSuccessAt: latest.wxCredentialLastSuccessAt,
          });
        }
        if (isUpdate && currentUser && !isAdmin && !bridgeAccount?.existing && !existingWxScan
            && !canAccessAccount(req, nextAccount.id)) {
          const error = new Error("无权访问此账号");
          error.statusCode = 403;
          throw error;
        }
        const before = isUpdate ? lookup(nextAccount.id) : null;
        const saved = addOrUpdateAccount(nextAccount, {
          newAuthorization: wxScan,
          invalidateHarvestLinkOnCodeChange: !wxScan && !bridgeAccount?.existing,
        });
        const after = isUpdate
          ? saved.accounts.find(account => String(account.id) === String(nextAccount.id))
          : saved.accounts.at(-1);
        if (wxScan) {
          // The store appends new accounts to this synchronous write result.
          if (after?.id && after.platform === "wx" && after.username === scanOwner
              && after.wxid === body.wxid && after.code === body.code && after.credentialGeneration) {
            savedScan = {
              id: String(after.id), wxid: after.wxid, code: after.code,
              credentialGeneration: after.credentialGeneration,
            };
          }
          wxLoginAdapter.consumePendingWxInfo(body.wxSessionId, body.wxid, scanUser);
        }
        if (before?.platform === "wx" && typeof provider.invalidateAccountCredentialTasks === "function") {
          // Fence old async completions before the credential lock is released.
          const rebound = after && (after.platform !== "wx" || after.wxid !== before.wxid || after.username !== before.username);
          if (existingWxScan || rebound) provider.invalidateAccountCredentialTasks(nextAccount.id);
        }
        return saved;
      };
      // Saving new scan credentials must serialize with old in-flight renewal.
      const data = isUpdate
        ? await wxLoginAdapter.withAccountCredentialLock(nextAccount.wxid || '', nextAccount.id, saveAccount)
        : saveAccount();
      const clientVersionUpdated = !!gateway && (nextAccount.platform || 'qq') === (store.getSystemConfig?.()?.platform || 'qq')
        && syncGatewayClientVersion(gateway, store, updateRuntimeConfig);
      const scanAccountId = savedScan?.id;
      const currentScanAccount = () => {
        if (!savedScan || req.currentUser?.username !== scanUser) return null;
        const current = lookup(scanAccountId);
        return current && current.platform === "wx" && current.username === scanOwner
          && current.wxid === savedScan.wxid && current.code === savedScan.code
          && current.credentialGeneration === savedScan.credentialGeneration
          && canAccessAccount(req, scanAccountId) ? current : null;
      };
      const isCurrentScan = () => !!currentScanAccount();
      let reminder;
      let acceptedScanGeneration;
      if (wxScan && isCurrentScan()) {
        try {
          reminder = require("../services/wx-login-reminder").getSharedWxLoginReminder();
          acceptedScanGeneration = await reminder.noteAcceptedScan(scanAccountId, {
            owner: scanOwner, wxid: savedScan.wxid, guard: isCurrentScan,
          });
        } catch { /* 提醒状态更新失败不阻断已保存的扫码 */ }
      }
      if (provider.addAccountLog && (!wxScan || isCurrentScan())) {
        const accountId = wxScan ? (scanAccountId || "") : isUpdate
          ? String(nextAccount.id)
          : String((data.accounts.at(-1) || {}).id || "");
        const name = nextAccount.name || "";
        try {
          provider.addAccountLog(
            isUpdate ? "update" : "add",
            (isUpdate ? "更新账号: " : "添加账号: ") + (name || accountId),
            accountId,
            name,
          );
        } catch (error) {
          if (!wxScan) throw error;
        }
      }

      let autoRefreshEnabled = false;
      let startQueued = false;
      let recoveryQueued = false;
      let retryAvailable = false;
      let statusCheckRequired = false;
      let startupState;
      let bridgeState = wasRunning ? 'saved_online' : 'saved_offline';
      if (!isUpdate && !wxScan) {
        const created = data.accounts.at(-1);
        if (created) {
          // 启动微信账号会包含凭证续期和 MMTLS 换 Code，不能阻塞新增账号响应。
          // 账号与刷新策略落盘后立即返回，启动任务在后台继续执行。
          startQueued = true;
          Promise.resolve(provider.startAccount(created.id)).catch((error) => {
            if (provider.addAccountLog) {
              provider.addAccountLog(
                "start_failed",
                `账号 ${created.name || created.id} 后台启动失败: ${error.message || error}`,
                created.id,
                created.name || "",
              );
            }
          });
        }
      } else if (wxScan) {
        const canStart = () => {
          const current = currentScanAccount();
          return !!current && current.autoLogin !== false;
        };
        const canStartSavedCode = () => canStart() && !provider.isAccountRunning?.(scanAccountId);
        let startAttempt;
        const canCheckpoint = () => canStart() && (existingWxScan
          || !provider.isAccountRunning?.(scanAccountId) || startAttempt?.ownsWorker() === true);
        const canRecover = existingWxScan ? canStart : canStartSavedCode;
        const current = currentScanAccount();
        if (!current) startupState = "superseded";
        else if (current.autoLogin === false) startupState = "held_offline";
        else {
          try {
            if (existingWxScan && provider.isAccountRunning?.(scanAccountId)) {
              const restarted = await provider.restartAccount(scanAccountId, { isCurrent: canStart });
              startQueued = restarted !== false;
            } else if (canStartSavedCode()) {
              if (typeof provider.saveAutoCodeRefresh === "function") {
                await provider.saveAutoCodeRefresh(scanAccountId, { enabled: true, intervalMinutes: 60 });
                autoRefreshEnabled = true;
              }
              if (canStartSavedCode()) {
                // The panel already exchanged this confirmed scan for a fresh, one-use game code.
                // Launch through the saved-code path instead of trying to refresh it a second time.
                const started = await provider.startAccountFromSavedWxCode?.(
                  scanAccountId, savedScan.code, savedScan.credentialGeneration,
                  existingWxScan ? undefined : attempt => { startAttempt = attempt; },
                );
                startQueued = started === true;
              }
            }
          } catch { /* 已保存的授权必须如实返回，不能当作保存失败重复消费 */ }
          if (!startQueued && canStart() && startAttempt?.ownsWorker()) {
            try { await startAttempt.confirmRecovery(canStart); }
            catch { /* Unknown host state retains the registered attempt. */ }
          }
          if (!startQueued && acceptedScanGeneration && canCheckpoint()) {
            try {
              const checkpoint = await reminder.noteScanCodePending(scanAccountId, {
                generation: acceptedScanGeneration,
                owner: scanOwner,
                wxid: savedScan.wxid,
                stage: "start_pending",
                error: "微信授权已保存，农场登录提交失败",
                guard: canCheckpoint,
              });
              retryAvailable = Boolean(checkpoint) && canRecover();
              if (retryAvailable) {
                recoveryQueued = provider.scheduleRescanRecovery?.(scanAccountId, "start_refused") === true;
              }
            } catch { /* 恢复状态写入失败不改变授权已保存的事实 */ }
          }
          const latest = currentScanAccount();
          startupState = !latest ? "superseded" : latest.autoLogin === false ? "held_offline" : startQueued ? "submitted" : "not_started";
          startQueued = startupState === "submitted";
          statusCheckRequired = startupState === "not_started" && startAttempt?.ownsWorker() === true;
          if (startupState === "not_started" && canRecover()) {
            try { provider.addAccountLog?.("start_failed", "新扫码授权已保存，账号启动未提交，请查看登录状态", scanAccountId, ""); }
            catch { /* 页面仍需要明确的启动结果 */ }
          }
        }
      } else if (bridgeCodeChanged) {
        const codeCurrent = () => {
          const current = lookup(nextAccount.id);
          return current?.autoLogin !== false && current?.code === body.code && current.platform === 'qq'
            && String(current.qq || current.uin) === body.qq && current.username === currentUser.username;
        };
        if (codeCurrent()) {
          const connection = await provider.recoverAccountConnection(nextAccount.id);
          bridgeState = connection?.connected === true || connection?.state === 'restored' ? 'saved_online' : 'saved_offline';
          if (connection?.state === 'offline' && connection.isCurrent() && codeCurrent()) {
            startQueued = (await provider.restartAccount(nextAccount.id, {
              isCurrent: () => connection.isLoginCurrent() && codeCurrent(),
            })) !== false;
            if (startQueued) bridgeState = 'reconnecting';
          }
        }
      } else if (wasRunning && !onlyRenaming && !bridgeAccount) {
        await provider.restartAccount(nextAccount.id);
      }

      res.json({
        ok: true,
        data: accountView(req),
        startup: { queued: startQueued, autoRefreshEnabled, ...(startupState && { state: startupState }),
          ...(wxScan && !existingWxScan && startupState !== "superseded" && { accountId: scanAccountId }),
          ...(statusCheckRequired && { statusCheckRequired }),
          ...(retryAvailable && startupState === "not_started" && { retryAvailable: true, recoveryQueued }) },
        ...(bridgeAccount ? { bridge: bridgeResponse(isUpdate ? bridgeState : 'created') } : {}),
        clientVersion: gateway ? gateway.clientVersion : "",
        clientVersionUpdated,
      });
    } catch (error) {
      res.status(error.statusCode || 500).json({ ok: false, error: error.message });
    }
  });


  app.post("/api/accounts/:id/httpapi", (req, res) => {
    try {
      if (!hasAccountSubject(req.currentUser)) {
        return res.status(401).json({ ok: false, error: "未登录" });
      }
      const accountId = resolveAccountReference(req.params.id) || String(req.params.id || "");
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }
      const account = getAccountsForUser().find(item => String(item.id) === String(accountId));
      if (!account) return res.status(404).json({ ok: false, error: "账号不存在" });
      if (String(account.platform || "qq") === "wx") {
        return res.status(400).json({ ok: false, error: "仅 QQ 账号支持 HTTPAPI 取码" });
      }
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return res.status(400).json({ ok: false, error: "HTTPAPI 配置参数无效" });
      }
      const keys = Object.keys(body);
      if (!keys.length || keys.some(key => !["httpApiEnabled", "httpApiUrl"].includes(key))) {
        return res.status(400).json({ ok: false, error: "HTTPAPI 配置参数无效" });
      }
      let config;
      try {
        config = sanitizeAccountHttpApiConfig(body, account);
      } catch (error) {
        return res.status(400).json({ ok: false, error: error.message });
      }
      addOrUpdateAccount({ id: accountId, ...config });
      if (provider.addAccountLog) {
        try {
          provider.addAccountLog("update", "更新单账号 HTTPAPI 取码设置", accountId, account.name || "");
        } catch { /* 配置已保存 */ }
      }
      return res.json({ ok: true, data: { id: accountId, ...config } });
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts/:id/httpapi-code", async (req, res) => {
    try {
      if (!hasAccountSubject(req.currentUser)) {
        return res.status(401).json({ ok: false, error: "未登录" });
      }
      const accountId = resolveAccountReference(req.params.id) || String(req.params.id || "");
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) {
        return res.status(400).json({ ok: false, error: "请求参数无效" });
      }
      const account = getAccountsForUser().find(item => String(item.id) === String(accountId));
      if (!account) return res.status(404).json({ ok: false, error: "账号不存在" });
      if (String(account.platform || "qq") === "wx") {
        return res.status(400).json({ ok: false, error: "仅 QQ 账号支持 HTTPAPI 取码" });
      }
      if (!isAccountHttpApiConfigured(account)) {
        return res.status(400).json({ ok: false, error: "请先启用并保存当前账号的 HTTPAPI 请求地址" });
      }
      const expected = {
        url: account.httpApiUrl,
        owner: String(account.username || ""),
        name: account.name || "",
      };
      let code;
      try {
        code = await napcatClient.getHttpApiCode({ httpApiEnabled: true, httpApiUrl: expected.url });
      } catch (error) {
        return res.status(error?.code === "HTTP_API_DISABLED" ? 400 : 502).json({
          ok: false,
          error: error?.message || "HTTPAPI 取码失败",
          code: error?.code || "HTTP_API_FAILED",
        });
      }
      if (!hasAccountSubject(req.currentUser)) {
        return res.status(401).json({ ok: false, error: "登录状态已失效" });
      }
      const current = getAccountsForUser().find(item => String(item.id) === String(accountId));
      if (!current || String(current.platform || "qq") === "wx"
          || String(current.username || "") !== expected.owner
          || !isAccountHttpApiConfigured(current)
          || current.httpApiUrl !== expected.url
          || !canAccessAccount(req, accountId)) {
        return res.status(409).json({ ok: false, error: "账号或 HTTPAPI 配置已变化，请重试" });
      }
      addOrUpdateAccount({ id: accountId, code });
      const saved = getAccountsForUser().find(item => String(item.id) === String(accountId));
      if (!saved || saved.code !== code) {
        return res.status(500).json({ ok: false, error: "Code 写入账号失败" });
      }
      let restarting = false;
      let started = false;
      let queued = false;
      let startError = "";
      try {
        restarting = typeof provider.isAccountRunning === "function"
          && provider.isAccountRunning(accountId) === true;
        if (restarting) {
          if (typeof provider.restartAccount !== "function") throw new Error("账号重启服务不可用");
          const result = await provider.restartAccount(accountId);
          queued = result === undefined;
          started = result !== false;
        } else {
          if (typeof provider.startAccount !== "function") throw new Error("账号启动服务不可用");
          started = (await provider.startAccount(accountId)) === true;
        }
      } catch (error) {
        startError = error?.message || "账号启动失败";
      }
      if (provider.addAccountLog) {
        try {
          provider.addAccountLog(
            "update",
            started
              ? `HTTPAPI 取码成功，已更新 Code 并${queued ? "提交重启" : "启动"}账号: ${saved.name || accountId}`
              : "HTTPAPI 取码成功并更新 Code，但账号自动启动失败",
            accountId,
            saved.name || "",
          );
        } catch { /* 账号已更新 */ }
      }
      if (!started) {
        return res.status(500).json({
          ok: false,
          error: startError
            ? `Code 已更新，但账号自动启动失败: ${startError}`
            : "Code 已更新，但账号自动启动失败，请稍后手动点击立即登录",
        });
      }
      return res.json({
        ok: true,
        data: { accountId, code, started: true, queued, restarted: restarting },
      });
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.delete("/api/accounts/:id", async (req, res) => {
    try {
      const accountId =
        resolveAccountReference(req.params.id) || String(req.params.id || "");
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }

      const cleanupOnly = req.query?.ifStopped === "1";
      if (req.query?.ifStopped !== undefined && !cleanupOnly) {
        return res.status(400).json({ ok: false, error: "清理条件无效" });
      }
      if (cleanupOnly && !isAdminUser(req.currentUser)) {
        return res.status(403).json({ ok: false, error: "仅管理员可批量清理账号" });
      }
      const accounts = provider.getAccounts();
      const account = findAccountByRef(accounts.accounts || [], req.params.id);
      if (cleanupOnly) {
        if (!account || String(account.id) !== String(req.params.id) || String(account.id) !== String(accountId)
            || provider.canCleanStoppedAccount?.(accountId) !== true) {
          return res.status(409).json({ ok: false, skipped: true, error: "账号状态已变化，已跳过清理" });
        }
        // No await between rechecking the stopped account and removal.
        provider.invalidateAccountCredentialTasks?.(accountId);
      } else {
        await provider.stopAccount(accountId);
      }
      deleteAccount(accountId);
      if (provider.addAccountLog) {
        provider.addAccountLog(
          "delete",
          `删除账号: ${  (account && account.name) || req.params.id}`,
          accountId,
          account ? account.name : "",
        );
      }
      res.json({ ok: true, data: accountView(req) });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.get("/api/account-logs", (req, res) => {
    try {
      if (!hasAccountSubject(req.currentUser)) {
        return res.status(401).json({ ok: false, error: "未登录" });
      }
      const limit = Number.parseInt(req.query.limit) || 100;
      const requestedAccountId = getAccountIdFromRequest(req);
      if (requestedAccountId && !canAccessAccount(req, requestedAccountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }
      const accessibleIds = new Set(getAccessibleAccountIdsFromRequest(req).map(String));
      const logs = provider.getAccountLogs?.(limit);
      res.json(Array.isArray(logs) ? logs.filter(log => {
        const id = logAccountId(log);
        return id && accessibleIds.has(id) && (!requestedAccountId || id === requestedAccountId);
      }) : []);
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.get("/api/logs", (req, res) => {
    const requestedAccountId = (req.query.accountId || "").toString().trim();
    const accountId = requestedAccountId
      ? requestedAccountId === "all"
        ? ""
        : resolveAccountReference(requestedAccountId)
      : getAccountIdFromRequest(req);
    const currentUser = req.currentUser;
    if (!hasAccountSubject(currentUser)) {
      return res.status(401).json({ ok: false, error: "未登录" });
    }
    if (accountId && !canAccessAccount(req, accountId)) {
      return res.status(403).json({ ok: false, error: "无权访问此账号" });
    }

    if (!accountId) {
      const accessibleIds = new Set(getAccessibleAccountIdsFromRequest(req).map(String));
      const mergedLogs = [];
      const query = createLogQuery(req.query);
      for (const accessibleId of accessibleIds) {
        const logs = provider.getLogs(accessibleId, query);
        if (Array.isArray(logs)) mergedLogs.push(...logs.filter(log => accessibleIds.has(logAccountId(log))));
      }
      mergedLogs.sort((a, b) => (b.time || 0) - (a.time || 0));
      return res.json({ ok: true, data: mergedLogs.slice(0, query.limit) });
    }

    const query = createLogQuery(req.query);
    const logs = provider.getLogs(accountId, query);
    res.json({ ok: true, data: logs });
  });

  app.delete("/api/logs", (req, res) => {
    const accountId = getAccountIdFromRequest(req);
    if (!accountId) {
      return res
        .status(400)
        .json({ ok: false, error: "Missing x-account-id" });
    }
    if (!canAccessAccount(req, accountId)) {
      return res.status(403).json({ ok: false, error: "无权访问此账号" });
    }

    try {
      const data = provider.clearLogs(accountId);
      const io = getIo();
      if (io && provider && typeof provider.getLogs === "function") {
        const emit = createLogSnapshotEmitter(snapshotOptions, { afterClear: true });
        for (const socket of io.sockets.sockets.values()) {
          if (socket.data.accountId === "" || socket.data.accountId === accountId) emit(socket);
        }
      }
      res.json({ ok: true, data });
    } catch (error) {
      sendProviderError(res, error);
    }
  });
  return socket => createLogSnapshotEmitter(snapshotOptions)(socket);
}

module.exports = {
  registerHarvestLinkRoutes,
  parseOfficialGatewayUrl,
  registerAdminAccountRoutes,
  stripProtectedWxCredentials,
  syncGatewayClientVersion,
};
