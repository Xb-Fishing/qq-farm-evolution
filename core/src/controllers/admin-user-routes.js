function registerAdminUserRoutes({
  app,
  requireAdminToken,
  requireAdminRole,
  userStore,
  adminLogger,
  invalidateAdminSessions,
}) {
  function sendResult(res, result) {
    if (!result.ok) {
      const status = result.error === "用户不存在" ? 404 : 400;
      return res.status(status).json(result);
    }
    return res.json({ ok: true, data: result.user || result.invite || null, message: result.message });
  }

  app.get("/api/admin/users", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      res.json({ ok: true, data: userStore.getAllUsers() });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/admin/users/:username/approve", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      const result = userStore.approveUser(req.params.username, req.currentUser?.username || "");
      if (result.ok) {
        adminLogger.info("审核通过用户注册", {
          admin: req.currentUser?.username || "",
          username: req.params.username,
        });
      }
      return sendResult(res, result);
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/admin/users/:username/reject", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      const result = userStore.rejectUser(req.params.username, req.currentUser?.username || "");
      if (result.ok) {
        adminLogger.info("驳回用户注册", {
          admin: req.currentUser?.username || "",
          username: req.params.username,
        });
      }
      return sendResult(res, result);
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/admin/users/:username/expiry", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      const result = userStore.setUserExpiry(req.params.username, req.body?.option);
      if (result.ok) {
        adminLogger.info("设置用户到期时间", {
          admin: req.currentUser?.username || "",
          username: req.params.username,
          option: req.body?.option,
          expiresAt: result.user?.expiresAt || null,
        });
      }
      return sendResult(res, result);
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.delete("/api/admin/users/:username", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      if (req.currentUser?.username === req.params.username) {
        return res.status(400).json({ ok: false, error: "不能删除自己的账号" });
      }
      const result = userStore.deleteUser(req.params.username);
      if (result.ok) {
        invalidateAdminSessions(session => session.username === req.params.username);
        adminLogger.warn("删除用户", {
          admin: req.currentUser?.username || "",
          username: req.params.username,
        });
      }
      return sendResult(res, result);
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.get("/api/admin/invite-codes", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      res.json({ ok: true, data: userStore.listInviteCodes() });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/admin/invite-codes", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      const result = userStore.createInviteCode(req.body || {}, req.currentUser?.username || "");
      if (result.ok) {
        adminLogger.info("生成注册邀请码", {
          admin: req.currentUser?.username || "",
          code: result.invite?.code,
          maxUses: result.invite?.maxUses,
          expiresAt: result.invite?.expiresAt || null,
        });
      }
      return sendResult(res, result);
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.delete("/api/admin/invite-codes/:code", requireAdminToken, requireAdminRole, (req, res) => {
    try {
      const result = userStore.deleteInviteCode(req.params.code);
      if (result.ok) {
        adminLogger.info("删除注册邀请码", {
          admin: req.currentUser?.username || "",
          code: req.params.code,
        });
      }
      return sendResult(res, result);
    } catch (error) {
      return res.status(500).json({ ok: false, error: error.message });
    }
  });
}

module.exports = { registerAdminUserRoutes };
