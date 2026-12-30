const { getPlantRankings } = require("../services/analytics");

function registerAdminAnalyticsRoutes({ app, provider, getAccountIdFromRequest, canAccessAccount }) {
  const pending = new Map();

  async function readAccountRankings(req, sort) {
    try {
      const accountId = getAccountIdFromRequest(req);
      if (!accountId || !canAccessAccount(req, accountId)) return;
      const scope = provider.getGamePanelReadScope(accountId);
      if (typeof scope !== "string" || !scope) return;

      const key = JSON.stringify([accountId, scope, sort]);
      let read = pending.get(key);
      if (!read) {
        read = Promise.resolve(provider.doAnalytics(accountId, sort)).finally(() => pending.delete(key));
        pending.set(key, read);
      }

      const data = await read;
      if (Array.isArray(data) && getAccountIdFromRequest(req) === accountId
        && canAccessAccount(req, accountId) && provider.getGamePanelReadScope(accountId) === scope
        && data.every(row => Number.isSafeInteger(row?.seedId) && row.seedId > 0)) {
        return data;
      }
    } catch {
      // 账号、连接或 Worker 不可用时使用本地目录。
    }
  }

  app.get("/api/analytics", async (req, res) => {
    try {
      const sort = typeof req.query.sort === "string" && req.query.sort ? req.query.sort : "exp";
      const data = (await readAccountRankings(req, sort)) ?? getPlantRankings(sort);
      res.json({ ok: true, data, priceSource: data.some(row => row.priceKnown === true) ? "shop" : "static" });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });
}

module.exports = { registerAdminAnalyticsRoutes };
