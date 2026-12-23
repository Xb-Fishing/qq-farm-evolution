function registerAdminAccountRuntimeRoutes({
  app,
  provider,
  resolveAccountReference,
  canAccessAccount,
}) {
  function replyPendingRecovery(res, connected) {
    return res.status(409).json({ ok: false, needScan: false,
      connected, recoveryPending: true,
      error: connected
        ? "原游戏连接仍在线，业务接管暂未完成；已保留连接，请稍后重试"
        : "暂时无法确认原连接状态，已停止本次登录，请稍后重试" });
  }

  // 优先恢复原连接，确认离线后才尝试刷新登录凭据。
  app.post("/api/accounts/:id/relogin", async (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }
      const hasResumeIntent = Object.hasOwn(req.body ?? {}, "resumeLogin");
      if (hasResumeIntent && typeof req.body.resumeLogin !== "boolean") {
        return res.status(400).json({ ok: false, error: "resumeLogin 必须为布尔值" });
      }

      // A live physical session takes priority over credential refresh. Unknown
      // or failed adoption must never fall through into a new game login.
      const recovery = typeof provider.recoverAccountConnection === "function"
        ? await (req.body?.resumeLogin === true
          ? provider.recoverAccountConnection(accountId, { resumeLogin: true })
          : provider.recoverAccountConnection(accountId))
        : { state: "unknown" };
      if (recovery?.state === "paused") {
        return res.status(409).json({ ok: false, needScan: false,
          error: "账号已设为不登录，请在账号管理点击「立即登录」恢复" });
      }
      if (recovery?.state === "restored" && recovery.connected === true && recovery.businessReady === true) {
        return res.json({ ok: true, mode: "existing_connection", connected: true, businessReady: true });
      }
      if (recovery?.state !== "offline") {
        return replyPendingRecovery(res, recovery?.connected === true);
      }
      const refreshed = typeof recovery.isCurrent === "function"
        ? await provider.refreshAccountCode(accountId, "manual_relogin", {
          isCurrent: recovery.isCurrent, isLoginCurrent: recovery.isLoginCurrent,
          confirmConnection: () => provider.recoverAccountConnection(accountId),
        })
        : await provider.refreshAccountCode(accountId, "manual_relogin");
      if ((recovery.isLoginCurrent || recovery.isCurrent)?.() === false) {
        return res.status(409).json({ ok: false, needScan: false,
          error: "账号状态已变更，已停止本次登录" });
      }
      if (refreshed?.ok === true && refreshed.mode === "existing_connection"
        && refreshed.connected === true && refreshed.businessReady === true) {
        return res.json(refreshed);
      }
      if (refreshed?.recoveryPending === true) return replyPendingRecovery(res, refreshed.connected === true);
      // provider 返回 { ok }，旧代码按对象真值判断导致失败也报"直接登录成功"，
      // 用户永远等不到扫码入口。必须按 ok 字段判断。
      if (!refreshed || refreshed.ok !== true) {
        const store = require("../models/store");
        const data = typeof store.getAccounts === "function" ? store.getAccounts() : {};
        const account = (Array.isArray(data.accounts) ? data.accounts : [])
          .find(item => String(item.id) === String(accountId));
        const isWxAccount = String(account?.platform || "") === "wx";
        const needScan = refreshed?.needScan === true || !account
          || (isWxAccount ? !account.refreshtoken : true);
        return res.status(409).json({
          ok: false,
          needScan,
          error: !isWxAccount
            ? "QQ 账号自动取码失败，请检查单账号 HTTPAPI 配置或重新扫码授权"
            : needScan ? "微信刷新凭证缺失或已失效，需扫码重新授权" : "登录未完成，请查看账号日志",
        });
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts/:id/start", async (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }

      const started = await provider.startAccount(accountId);
      if (!started) {
        return res.status(404).json({ ok: false, error: "Account not found" });
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts/:id/stop", async (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }

      const stopped = await provider.stopAccount(accountId);
      if (!stopped) {
        return res.status(404).json({ ok: false, error: "Account not found" });
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts/:id/hold-offline", async (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }

      const held = await provider.holdAccountOffline(accountId);
      if (!held) {
        return res.status(404).json({ ok: false, error: "Account not found" });
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts/:id/restart", async (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }

      // 静默期间手动重启 = 立即恢复全部功能
      const store = require("../models/store");
      store.applyConfigSnapshot(
        { friendQuietHours: { pauseUntil: "" } },
        { accountId }
      );

      const restarted = await provider.restartAccount(accountId);
      // provider 约定：true/false = 同步 startWorker 结果；undefined = 重启已排队
      // （等旧进程退出后拉起）。undefined 是「已提交、排队中」，不是 404——
      // 按真假判断会把排队误报成 Account not found；回执须明确未连接，不冒充成功启动。
      if (restarted === undefined) {
        return res.status(202).json({
          ok: true,
          queued: true,
          started: false,
          error: "重启已排队：等待旧进程退出后自动拉起",
        });
      }
      if (!restarted) {
        return res.status(404).json({ ok: false, error: "Account not found" });
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });
}

module.exports = { registerAdminAccountRuntimeRoutes };
