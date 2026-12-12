const { isRanchCanBalance } = require("../config/ranch-cans");
const { getItemById } = require("../config/gameConfig");
const { bagSaleErrorStatus } = require("../services/operation-error-meta");
const { toNum } = require("../utils/utils");
const {
  buildShareableDailyEventLog,
  buildStealDailyEventLog,
  readPersistedTodayEvents,
  todayKey,
} = require("../services/daily-events");

function rejectBalance(res) {
  return res.status(422).json({ ok: false, code: 'BAG_BALANCE_ONLY', error: '牧场罐头容器是时长余额，请在牧场使用' });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requireAccessibleAccount(
  req,
  res,
  getAccountIdFromRequest,
  canAccessAccount,
  missingAccountError = "Missing x-account-id",
) {
  const accountId = getAccountIdFromRequest(req);
  if (!accountId) {
    const payload = { ok: false };
    if (missingAccountError)
      payload.error = missingAccountError;
    res.status(400).json(payload);
    return null;
  }

  if (!canAccessAccount(req, accountId)) {
    res.status(403).json({ ok: false, error: "无权访问此账号" });
    return null;
  }

  return accountId;
}

function getItemName(itemId) {
  return getItemById(itemId)?.name || `物品${itemId}`;
}

function getBagItemCountMap(bag) {
  const { decimalOf } = require('../services/manual-commerce');
  const counts = new Map();
  for (const item of bag?.originalItems || []) {
    const id = toNum(item.id);
    const count = decimalOf(item.countDec ?? item.count);
    if (count === '' || counts.get(id) === null) counts.set(id, null);
    else counts.set(id, (counts.get(id) ?? 0n) + BigInt(count));
  }
  return counts;
}

function getNewItemsAfterUse(bagBefore, bagAfter, usedItemId) {
  const beforeCounts = getBagItemCountMap(bagBefore);
  const newItems = [];

  for (const [itemId, count] of getBagItemCountMap(bagAfter)) {
    if (itemId === usedItemId)
      continue;

    if (count === null || beforeCounts.get(itemId) === null) continue;
    const countDelta = count - (beforeCounts.get(itemId) ?? 0n);
    if (countDelta > 0n) {
      newItems.push({
        id: itemId,
        count: countDelta <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(countDelta) : countDelta.toString(),
        name: getItemName(itemId),
      });
    }
  }

  return newItems;
}

function buildUseItemMessage(usedItemName, usedCount, newItems) {
  if (newItems.length === 0)
    return `使用 ${usedItemName} x${usedCount}`;

  const rewards = newItems.map((item) => `${item.name} x${item.count}`).join(", ");
  return `使用 ${usedItemName} x${usedCount}，获得: ${rewards}`;
}

async function getDailyEventsWithFallback(provider, accountId) {
  try {
    const events = await provider.getDailyEvents(accountId);
    if (Array.isArray(events)) return events;
  }
  catch {
    // 被踢/断线时 Worker 不存在，改读它退出前已经落盘的当日事件。
  }
  return readPersistedTodayEvents(accountId);
}

async function getInteractRecordsForDownload(provider, accountId) {
  if (!provider || typeof provider.getInteractRecords !== "function")
    return { records: [], available: false };
  try {
    const records = await provider.getInteractRecords(accountId);
    return { records: Array.isArray(records) ? records : [], available: true };
  }
  catch {
    // 断线时仍允许下载已落盘的主动偷菜记录，不把接口错误或身份信息写入附件。
    return { records: [], available: false };
  }
}

async function sellMergedBagItems(provider, accountId, items) {
  const normalized = items.map((item) => ({
    id: toNum(item.id),
    count: Math.max(1, toNum(item.count) || 1),
    uid: toNum(item.uid),
  }));
  const idCounts = new Map();
  for (const item of normalized)
    idCounts.set(item.id, (idCounts.get(item.id) || 0) + 1);

  const uniqueItems = normalized.filter(item => idCounts.get(item.id) === 1);
  const stackedItems = normalized.filter(item => idCounts.get(item.id) > 1);
  const results = [];

  if (uniqueItems.length > 0)
    results.push(await provider.sellItems(accountId, uniqueItems));

  // 同一物品在背包中可能按 UID 分成多个实例；官方客户端逐个 UID 出售。
  for (const item of stackedItems) {
    results.push(await provider.sellItems(accountId, [item]));
    if (stackedItems.length > 1)
      await wait(100);
  }

  return results.length === 1 ? results[0] : results;
}

function registerAdminBagRoutes({
  app,
  provider,
  emitRealtimeLog,
  getAccountIdFromRequest,
  canAccessAccount,
  sendProviderError,
}) {
  app.get("/api/bag", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount, null);
    if (!accountId)
      return;

    try {
      const bag = await provider.getBag(accountId);
      res.json({ ok: true, data: bag });
    }
    catch (error) {
      sendProviderError(res, error);
    }
  });

  app.post("/api/bag/use", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const { itemId, count, uid } = req.body;
      if (!itemId)
        return res.status(400).json({ ok: false, error: "缺少 itemId" });

      const { decimalOf, assertPositiveInt } = require('../services/manual-commerce');
      const usedItemId = Number(assertPositiveInt(itemId, '物品编号', Number.MAX_SAFE_INTEGER));
      if (isRanchCanBalance(usedItemId)) return rejectBalance(res);
      const countText = assertPositiveInt(count ?? 1, '使用数量');
      const usedCount = BigInt(countText) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(countText) : countText;
      const uidText = decimalOf(uid ?? 0);
      if (!uidText) return res.status(400).json({ ok: false, error: '物品 UID 无法精确识别，请刷新背包' });
      const usedUid = BigInt(uidText) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(uidText) : uidText;
      const usedItemName = getItemName(usedItemId);
      const bagBefore = await provider.getBag(accountId);

      await provider.useItem(accountId, usedItemId, usedCount, usedUid);
      await wait(500);

      const bagAfter = await provider.getBag(accountId);
      const newItems = getNewItemsAfterUse(bagBefore, bagAfter, usedItemId);

      emitRealtimeLog({
        accountId,
        time: new Date().toISOString().replace("T", " ").slice(0, 19),
        tag: "背包",
        msg: buildUseItemMessage(usedItemName, usedCount, newItems),
        module: "warehouse",
        event: "use_item",
      });

      res.json({
        ok: true,
        data: {
          items: newItems,
          usedItemName,
          usedCount,
        },
      });
    }
    catch (error) {
      if (error?.code === "COMMERCE_ARGS") return res.status(400).json({ ok: false, error: error.message });
      sendProviderError(res, error);
    }
  });

  async function handleSale(req, res, review) {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      if (review) {
        const result = await provider.reviewBagSale(accountId, req.body);
        return res.json({ ok: true, data: result });
      }
      const { items } = req.body;
      if (!Array.isArray(items) || items.length === 0)
        return res.status(400).json({ ok: false, error: "缺少出售物品列表" });

      if (items.some(item => ['number', 'string'].includes(typeof item?.id) && isRanchCanBalance(item.id))) return rejectBalance(res);
      const result = await provider.sellItems(accountId, { items, quotes: req.body.quotes, operationId: req.body.operationId, explicitBatch: req.body.explicitBatch === true });
      res.json({ ok: true, data: result });
    }
    catch (error) {
      const status = bagSaleErrorStatus(error?.code);
      if (status)
        return res.status(status).json({ ok: false, code: error.code, error: error.message });
      sendProviderError(res, error);
    }
  }
  app.post("/api/bag/sell", (req, res) => handleSale(req, res, false));
  app.post("/api/bag/sell/review", (req, res) => handleSale(req, res, true));

  app.get("/api/bag/seeds", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const seeds = await provider.getBagSeeds(accountId);
      res.json({ ok: true, data: seeds });
    }
    catch (error) {
      sendProviderError(res, error);
    }
  });

  app.get("/api/daily-events", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const events = await getDailyEventsWithFallback(provider, accountId);
      res.json({ ok: true, data: { date: todayKey(), events } });
    }
    catch (error) {
      sendProviderError(res, error);
    }
  });

  app.get("/api/daily-events/download", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const date = todayKey();
      const events = await getDailyEventsWithFallback(provider, accountId);
      const content = buildShareableDailyEventLog(events, { date });
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="farm-events-${date}.txt"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(`\uFEFF${content}`);
    }
    catch (error) {
      sendProviderError(res, error);
    }
  });

  app.get("/api/daily-events/steal-download", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const date = todayKey();
      const [events, incoming] = await Promise.all([
        getDailyEventsWithFallback(provider, accountId),
        getInteractRecordsForDownload(provider, accountId),
      ]);
      const content = buildStealDailyEventLog(events, incoming.records, {
        date,
        incomingAvailable: incoming.available,
      });
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="farm-steal-events-${date}.txt"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(`\uFEFF${content}`);
    }
    catch (error) {
      sendProviderError(res, error);
    }
  });

  app.post("/api/breaker/clear", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount);
    if (!accountId)
      return;

    try {
      const result = await provider.clearBreaker(accountId);
      res.json({ ok: true, data: result });
    }
    catch (error) {
      sendProviderError(res, error);
    }
  });

  app.get("/api/daily-gifts", async (req, res) => {
    const accountId = requireAccessibleAccount(req, res, getAccountIdFromRequest, canAccessAccount, null);
    if (!accountId)
      return;

    try {
      const gifts = await provider.getDailyGifts(accountId);
      res.json({ ok: true, data: gifts });
    }
    catch (error) {
      sendProviderError(res, error);
    }
  });
}

module.exports = {
  registerAdminBagRoutes,
  sellMergedBagItems,
  getDailyEventsWithFallback,
  getInteractRecordsForDownload,
};
