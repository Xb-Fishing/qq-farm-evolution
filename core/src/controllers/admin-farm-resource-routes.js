const { validFriendBadControl } = require("../models/friend-bad-target");
const { getLevelExpProgress } = require("../config/gameConfig");

function sendMissingAccount(res, statusCode = 400) {
  const payload = { ok: false, error: "Missing x-account-id" };
  return statusCode ? res.status(statusCode).json(payload) : res.json(payload);
}

function requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount, missingStatusCode = 400) {
  const accountId = getAccountIdFromRequest(req);
  if (!accountId) {
    sendMissingAccount(res, missingStatusCode);
    return null;
  }

  if (!canAccessAccount(req, accountId)) {
    res.status(403).json({ ok: false, error: "无权访问此账号" });
    return null;
  }

  return accountId;
}

function withLevelProgress(statusPayload) {
  if (statusPayload?.status) {
    const { level, exp } = statusPayload.status;
    statusPayload.levelProgress = getLevelExpProgress(level, exp);
  }
  return statusPayload;
}

function getFertilizerCheckOptions(body = {}) {
  return {
    buyOrganic: body.buyOrganic ?? false,
    buyNormal: body.buyNormal ?? false,
    organicCount: Number(body.organicCount) || 0,
    organicThresholdHours: Number(body.organicThresholdHours) || 0,
    normalCount: Number(body.normalCount) || 0,
    normalThresholdHours: Number(body.normalThresholdHours) || 0,
  };
}

function registerAdminFarmResourceRoutes({
  app,
  provider,
  getAccountIdFromRequest,
  canAccessAccount,
  sendProviderError,
}) {
  app.get("/api/status", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount, null);
    if (!accountId)
      return;

    try {
      const status = withLevelProgress(provider.getStatus(accountId));
      res.json({ ok: true, data: status });
    }
    catch (error) {
      res.json({ ok: false, error: error.message });
    }
  });

  app.post("/api/automation", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    // Retired settings stay readable for old snapshots, but are no longer editable.
    // Reject the entire patch before publishing any current automation settings.
    if (Object.keys(req.body || {}).some(key => key.startsWith("milk_tea_"))) {
      return res.status(410).json({ ok: false, code: "ACTIVITY_RETIRED", error: "奶茶活动已结束，自动化设置不再开放" });
    }

    const patch = req.body || {};
    const scoped = Object.hasOwn(patch, "friend_bad_control");
    if (Object.hasOwn(patch, "friendBadTarget") || (scoped && (
      Object.hasOwn(patch, "friend") || Object.hasOwn(patch, "friend_bad")
      || !validFriendBadControl(patch.friend_bad_control)
    ))) {
      return res.status(400).json({ ok: false, error: "请选择有效的捣乱范围" });
    }

    try {
      let result = null;
      if (scoped)
        result = await provider.setAutomation(accountId, "friend_bad_control", patch.friend_bad_control);
      for (const [key, value] of Object.entries(patch)) {
        if (key === "friend_bad_control") continue;
        result = await provider.setAutomation(accountId, key, value);
      }
      res.json({ ok: true, data: result || {} });
    }
    catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/fertilizer/buy", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const type = String(req.body?.type || "organic");
      const count = Number(req.body?.count) || 0;
      const bought = await provider.buyFertilizer(accountId, type, count);
      res.json({ ok: true, bought });
    }
    catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/fertilizer/check-and-buy", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const result = await provider.checkAndBuyFertilizer(
        accountId,
        getFertilizerCheckOptions(req.body),
      );
      res.json({ ok: true, ...result });
    }
    catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.get("/api/lands", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const lands = req.query?.cachedOnly === '1'
        ? await provider.getLands(accountId, true) : await provider.getLands(accountId);
      res.json({ ok: true, data: lands });
    }
    catch (error) {
      sendProviderError(res, error);
    }
  });

  app.get("/api/dog/skill-gifts", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId) return;
    try {
      res.json({ ok: true, data: await provider.getDogSkillGiftStatus(accountId) });
    } catch (error) {
      sendProviderError(res, error);
    }
  });

  app.post("/api/dog/skill-gifts/claim", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId) return;
    try {
      res.json({ ok: true, data: await provider.claimDogSkillGifts(accountId) });
    } catch (error) {
      sendProviderError(res, error);
    }
  });
}

module.exports = { registerAdminFarmResourceRoutes };
