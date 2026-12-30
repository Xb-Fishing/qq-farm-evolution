const { getPlantRankings } = require("../services/analytics");

const SEED_SHOP_TYPE = 2;
const SHOP_CACHE_TTL_MS = 10 * 60 * 1000;
const LEVEL_COND_TYPE = 1;

/**
 * 把实时种子商店回包压成 seedId -> { price, requiredLevel } 的覆盖表。
 */
function parseSeedShopOverrides(shopReply) {
  const overrides = new Map();
  const goodsList = Array.isArray(shopReply && shopReply.goods_list) ? shopReply.goods_list : [];
  for (const goods of goodsList) {
    const seedId = Number(goods && goods.item_id) || 0;
    if (seedId <= 0) continue;
    let requiredLevel = 0;
    for (const cond of goods.conds || []) {
      if (Number(cond && cond.type) === LEVEL_COND_TYPE) requiredLevel = Number(cond.param) || 0;
    }
    overrides.set(seedId, { price: Number(goods.price) || 0, requiredLevel });
  }
  return overrides;
}

function registerAdminAnalyticsRoutes({ app, provider, getAccountIdFromRequest, canAccessAccount }) {
  const shopCache = new Map();

  async function loadOverrides(accountId) {
    const cached = shopCache.get(accountId);
    if (cached && Date.now() - cached.at < SHOP_CACHE_TTL_MS) return cached.overrides;
    if (!provider || typeof provider.getShopInfo !== "function") return null;
    const shopReply = await provider.getShopInfo(accountId, SEED_SHOP_TYPE);
    const overrides = parseSeedShopOverrides(shopReply);
    if (overrides.size === 0) return null;
    shopCache.set(accountId, { at: Date.now(), overrides });
    return overrides;
  }

  app.get("/api/analytics", async (req, res) => {
    try {
      const sort = req.query.sort || "exp";
      const accountId = typeof getAccountIdFromRequest === "function" ? getAccountIdFromRequest(req) : null;
      const authorized = accountId
        && (typeof canAccessAccount !== "function" || canAccessAccount(req, accountId));
      let overrides = null;
      if (authorized) {
        try {
          overrides = await loadOverrides(accountId);
        } catch {
          // 商店拿不到时退回静态快照，前端据 priceSource 判断是否需要刷新
          overrides = null;
        }
      }
      res.json({
        ok: true,
        data: getPlantRankings(sort, overrides),
        priceSource: overrides ? "shop" : "static",
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });
}

module.exports = { registerAdminAnalyticsRoutes, parseSeedShopOverrides };
