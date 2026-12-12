const { randomUUID } = require("node:crypto");
const {
  collectBuyableIllustratedItems,
  getSeedShopGoodsMap,
  getUserLevel,
} = require("./admin-illustrated-helpers");
const { getNongmePlantData } = require("../services/nongme-plant-data");
const { decimalOf } = require("../services/manual-commerce");

const BUY_ALL_DELAY_MS = 200;

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseConfirmedTargets(value) {
  if (!Array.isArray(value) || !value.length || value.length > 500) return null;
  const seen = new Set();
  const targets = [];
  for (const row of value) {
    const goodsId = decimalOf(row?.goodsId);
    const price = decimalOf(row?.price);
    if (!goodsId || goodsId === "0" || !price || seen.has(goodsId)) return null;
    seen.add(goodsId);
    targets.push({ goodsId, price });
  }
  return targets;
}

function getAuthorizedAccountId(req, res, { getAccountIdFromRequest, canAccessAccount }) {
  const accountId = getAccountIdFromRequest(req);
  if (!accountId) {
    res.status(400).json({
      ok: false,
      error: "Missing x-account-id",
    });
    return null;
  }

  if (!canAccessAccount(req, accountId)) {
    res.status(403).json({
      ok: false,
      error: "无权访问此账号",
    });
    return null;
  }

  if (req.body?.confirmedAccountId !== undefined && req.body.confirmedAccountId !== String(accountId)) {
    res.status(409).json({ ok: false, error: "购买确认的账号已变化，请重新确认" });
    return null;
  }

  return accountId;
}

function registerAdminIllustratedPurchaseRoutes({
  app,
  provider,
  adminLogger,
  getAccountIdFromRequest,
  canAccessAccount,
  sendProviderError,
}) {
  const routeContext = {
    getAccountIdFromRequest,
    canAccessAccount,
  };

  async function getPurchaseCandidates(accountId, illustratedType) {
    const userLevel = getUserLevel(provider, accountId);
    const [seedGoodsMap, illustratedList, nongmeData] = await Promise.all([
      getSeedShopGoodsMap({ provider, accountId, adminLogger }),
      provider.getIllustratedList(accountId, false, illustratedType),
      getNongmePlantData(),
    ]);
    const items = collectBuyableIllustratedItems(illustratedList?.items || [], {
      seedGoodsMap,
      userLevel,
      nongmeFruitMap: nongmeData.byFruitId,
    });
    return { items, seedGoodsMap, illustratedSnapshotId: illustratedList?.purchaseSnapshotId };
  }

  async function purchase(accountId, candidates, item, expectedPrice) {
    const goods = candidates.seedGoodsMap.get(item.seedId);
    if (!goods.shopSnapshotId || !candidates.illustratedSnapshotId) {
      return { outcome: "stopped", error: "购买快照已失效，请刷新后核对" };
    }
    const confirmation = {
      goodsId: decimalOf(item.goodsId),
      quoteFingerprint: goods.quoteFingerprint,
      operationId: randomUUID(),
    };
    let result;
    try {
      result = await provider.buyGoods(accountId, {
        ...confirmation,
        shopKind: "seed",
        count: 1,
        illustrated: {
          shopSnapshotId: goods.shopSnapshotId,
          illustratedSnapshotId: candidates.illustratedSnapshotId,
          fruitId: item.fruitId,
          seedId: item.seedId,
          seedLevel: item.seedLevel,
          expectedPrice,
        },
      });
    } catch (err) {
      adminLogger.warn("图鉴购买 Worker 调用失联", { accountId, error: err.message });
    }
    if (result?.outcome === "confirmed" && result.reply)
      return { ...result, acknowledgement: confirmation };
    if (["rejected", "stopped"].includes(result?.outcome) && result.error) return result;
    return { outcome: "stopped", error: "未收到购买确认，请刷新或在游戏内核对，系统不会自动重试" };
  }

  app.post("/api/illustrated/buy", async (req, res) => {
    const accountId = getAuthorizedAccountId(req, res, routeContext);
    if (!accountId) return;
    const isActive = () => !req.aborted && !res.destroyed && !res.writableEnded && !res.locals?.requestTimedOut;

    try {
      const goodsId = decimalOf(req.body?.goodsId);
      const price = decimalOf(req.body?.price);
      if (!goodsId || goodsId === "0" || !price) {
        return res.status(400).json({
          ok: false,
          error: "请提供有效的商品 ID 和预期价格",
        });
      }

      const candidates = await getPurchaseCandidates(accountId, Number(req.body?.illustrated_type) || 1);
      const item = candidates.items.find(row => decimalOf(row.goodsId) === goodsId);
      if (!item) return res.json({ ok: false, error: "该商品当前无法用于补录图鉴" });
      if (!isActive()) return;
      const result = await purchase(accountId, candidates, item, price);
      if (!isActive()) return;
      if (result.outcome !== "confirmed") return res.json({ ok: false, error: result.error });
      adminLogger.info("图鉴购买种子成功", {
        accountId,
        goodsId,
        price,
      });

      res.json({
        ok: true,
        data: result.reply,
        acknowledgements: [result.acknowledgement],
      });
    } catch (err) {
      adminLogger.error("图鉴购买种子失败", {
        error: err.message,
        stack: err.stack,
      });
      sendProviderError(res, err);
    }
  });

  app.post("/api/illustrated/buy-all", async (req, res) => {
    const accountId = getAuthorizedAccountId(req, res, routeContext);
    if (!accountId) return;
    const isActive = () => !req.aborted && !res.destroyed && !res.writableEnded && !res.locals?.requestTimedOut;

    try {
      const targets = req.body?.targets === undefined ? undefined : parseConfirmedTargets(req.body.targets);
      if (targets === null) return res.status(400).json({ ok: false, error: "确认的购买清单无效，请刷新后重试" });
      const illustratedType = Number(req.body?.illustrated_type) || 1;
      const candidates = await getPurchaseCandidates(accountId, illustratedType);
      const { items, seedGoodsMap } = candidates;
      const byGoods = new Map(items.map(item => [decimalOf(item.goodsId), item]));
      const buyableItems = targets
        ? targets.map(target => ({ ...target, item: byGoods.get(target.goodsId) }))
        : items.map(item => ({ goodsId: decimalOf(item.goodsId), price: seedGoodsMap.get(item.seedId).priceDec, item }));

      adminLogger.info("图鉴一键购买开始", {
        accountId,
        count: buyableItems.length,
      });

      const results = [];
      const acknowledgements = [];
      let successCount = 0;
      let failCount = 0;
      let stopReason = "";

      for (const target of buyableItems) {
        if (results.length) await delay(BUY_ALL_DELAY_MS);
        if (!isActive()) return;
        const { item } = target;
        if (!item) {
          results.push({ goodsId: target.goodsId, price: target.price, success: false, error: "商品已不符合图鉴购买条件" });
          failCount++;
          continue;
        }
        const { fruitId, seedId, goodsId, price, name } = item;
        const result = await purchase(accountId, candidates, item, target.price);
        const success = result.outcome === "confirmed";
        results.push({ fruitId, seedId, goodsId, price, name, success, ...(success ? {} : { error: result.error }) });
        if (success) {
          successCount++;
          acknowledgements.push(result.acknowledgement);
        } else {
          failCount++;
        }
        if (result.outcome === "stopped") {
          stopReason = result.error;
          break;
        }
      }
      const unexecutedCount = buyableItems.length - results.length;
      if (!isActive()) return;

      adminLogger.info("图鉴一键购买完成", {
        accountId,
        successCount,
        failCount,
        unexecutedCount,
        stopReason,
      });

      res.json({
        ok: true,
        acknowledgements,
        data: {
          total: buyableItems.length,
          successCount,
          failCount,
          unexecutedCount,
          stopped: Boolean(stopReason),
          stopReason,
          results,
        },
      });
    } catch (err) {
      adminLogger.error("图鉴一键购买失败", {
        error: err.message,
        stack: err.stack,
      });
      sendProviderError(res, err);
    }
  });

  app.post("/api/illustrated/acknowledge-purchases", async (req, res) => {
    const accountId = getAuthorizedAccountId(req, res, routeContext);
    if (!accountId) return;
    const rows = req.body?.acknowledgements;
    if (!Array.isArray(rows) || !rows.length || rows.length > 500 || rows.some(row =>
      !decimalOf(row?.goodsId) || decimalOf(row.goodsId) === "0"
      || typeof row.quoteFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(row.quoteFingerprint)
      || typeof row.operationId !== "string" || !/^[\w-]{16,76}$/.test(row.operationId))) {
      return res.status(400).json({ ok: false, error: "购买回执格式无效" });
    }
    let delivered = 0;
    for (const { goodsId, quoteFingerprint, operationId } of rows) {
      if (req.aborted || res.destroyed || res.writableEnded || res.locals?.requestTimedOut) return;
      try {
        const result = await provider.buyGoods(accountId, {
          goodsId, quoteFingerprint, operationId, illustratedReceiptDelivery: true,
        });
        if (result?.delivered === true) delivered++;
      } catch (err) {
        adminLogger.warn("图鉴购买回执确认失败", { accountId, error: err.message });
      }
    }
    return res.json({ ok: delivered === rows.length, delivered });
  });
}

module.exports = { registerAdminIllustratedPurchaseRoutes };
