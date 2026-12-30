
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getBagForPanel = require('./business-state').wrapBusinessFunction('services/warehouse.js:getBagForPanel', getBagForPanel);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  sellItems = require('./business-state').wrapBusinessFunction('services/warehouse.js:sellItems', sellItems);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  useItem = require('./business-state').wrapBusinessFunction('services/warehouse.js:useItem', useItem);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  batchUseItems = require('./business-state').wrapBusinessFunction('services/warehouse.js:batchUseItems', batchUseItems);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  autoOpenFertilizerGiftPacks = require('./business-state').wrapBusinessFunction('services/warehouse.js:autoOpenFertilizerGiftPacks', autoOpenFertilizerGiftPacks);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  openFertilizerGiftPacksSilently = require('./business-state').wrapBusinessFunction('services/warehouse.js:openFertilizerGiftPacksSilently', openFertilizerGiftPacksSilently);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getCurrentTotalsFromBag = require('./business-state').wrapBusinessFunction('services/warehouse.js:getCurrentTotalsFromBag', getCurrentTotalsFromBag);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getBagDetail = require('./business-state').wrapBusinessFunction('services/warehouse.js:getBagDetail', getBagDetail);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  sellAllFruits = require('./business-state').wrapBusinessFunction('services/warehouse.js:sellAllFruits', sellAllFruits);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getBagSeeds = require('./business-state').wrapBusinessFunction('services/warehouse.js:getBagSeeds', getBagSeeds);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getBagSeedsForPanel = require('./business-state').wrapBusinessFunction('services/warehouse.js:getBagSeedsForPanel', getBagSeedsForPanel);
}
/**
 * 仓库服务 - 背包管理、果实出售、化肥使用
 *
 * 功能：
 * - 获取背包/背包详情
 * - 批量/单个出售作物果实
 * - 使用物品
 * - 自动使用化肥礼包
 * - 化肥容器时间计算
 */
const {
  getFruitName,
  getPlantByFruitId,
  getPlantById,
  getPlantBySeedId,
  getItemById,
  getItemImageById,
  getSeedImageBySeedId,
  getSeedImageByName,
  getPlantImageByPhase,
  isSeedItem,
} = require('../config/gameConfig');
const { isAutomationOn, getPauseRemainMs, getSellFruitScope } = require('../models/store');
const { sendMsgAsync: nativeSendMsgAsync, networkEvents, getUserState } = require('../utils/network');
const ownQuietPriority = require('./own-quiet-priority');
const sendMsgAsync = ownQuietPriority.wrapSend(nativeSendMsgAsync);
const { types } = require('../utils/proto');
const { toLong, toNum, log, logWarn, sleep } = require('../utils/utils');
const { updateStatusGold } = require('./status');
const { reconcileGold } = require('./wallet-reconciliation');
const { isGoldItem, isExperienceItem } = require('./item-amounts');
const { auditBagSeedCoverage } = require('./seed-catalog-audit');
const { isInvalidSeedId } = require('../config/invalidPlants');
const { catalog, waitForLabels } = require('./upstream-seed-catalog');

// ---- 常量 ----

// 批量出售大小
const SELL_BATCH_SIZE = 15;

// 化肥容器上限（小时）
const FERTILIZER_CONTAINER_LIMIT_HOURS = 990;

// 容器物品 ID
const NORMAL_CONTAINER_ID = 1011;
const ORGANIC_CONTAINER_ID = 1012;

// 化肥相关物品 ID 集合
const FERTILIZER_RELATED_IDS = new Set([
  100003, 100004, 100005, 100006, 100007, 100008, 100009, 100010, 100011, 100012,
]);

// 普通化肥每小时提供时间（按物品 ID）
// 79873→1h, 80514→4h, 80003→8h, 80132→12h
const NORMAL_FERTILIZER_ITEM_HOURS = new Map([
  [79873, 1],
  [80514, 4],
  [80003, 8],
  [80132, 12],
]);

// 有机化肥每小时提供时间（按物品 ID）
// 80011→1h, 80012→4h, 80013→8h, 80014→12h
const ORGANIC_FERTILIZER_ITEM_HOURS = new Map([
  [80011, 1],
  [80012, 4],
  [80013, 8],
  [80014, 12],
]);

// ---- 状态追踪 ----

let fertilizerGiftDoneDateKey = '';
let fertilizerGiftLastOpenAt = 0;

// ---- 日期工具 ----

function getDateKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const { getBag, getBagItems, inspectBagItemShows, bagShowStates } = require('./bag-reader');
const { createPanelCache } = require('./commerce-panels');

// Only dashboard inventory and the seed picker may reuse a completed read.
const BAG_PANEL_CACHE_MS = 60 * 1000;
const panelBag = createPanelCache('背包读取冷却中，请稍后再试', '背包已更新，请刷新');
const invalidatePanelBagCache = panelBag.clear;

function needsSeedMetadata(id) {
  if (!Number.isSafeInteger(id) || id <= 0 || isInvalidSeedId(id)
    || getPlantBySeedId(id) || getPlantByFruitId(id)) return false;
  const info = getItemById(id);
  return !info || (!info.catalogOnly && (isSeedItem(id) || isActivitySeedInfo(info)));
}

function refreshBagCatalog(items) {
  if (items.some(item => toNum(item?.count) > 0 && needsSeedMetadata(toNum(item?.id))))
    return catalog.refresh();
}

function releasedSeed(id) {
  const extra = catalog.get(id);
  if (!extra || !needsSeedMetadata(id)) return;
  const local = getItemById(id);
  if (local?.name && local.name !== extra.item.name) return;
  if (extra.plant && getPlantById(extra.plant.id)) return { item: extra.item };
  return extra;
}

const bagLookup = {
  getItemById: id => getItemById(id) || releasedSeed(id)?.item,
  getPlantBySeedId: id => getPlantBySeedId(id) || releasedSeed(id)?.plant,
  isSeedItem: id => isSeedItem(id) || Boolean(releasedSeed(id)),
  getSeedImageBySeedId,
};

async function getBagForPanel() {
  return panelBag.read('inventory', require('./commerce-ledger').ownership(), BAG_PANEL_CACHE_MS, async () => {
    const bag = await getBag();
    await waitForLabels(refreshBagCatalog(getBagItems(bag)));
    return bag;
  });
}

function toSellItem(raw, exactMaterial = false) {
  // 2026-11-02：手动出售统一按 64 位精确编码（Long.fromString），不再经
  // toNumber 往返（>2^53 的 UID/数量/单价会失真）。小整数语义不变。
  const Long = require('long');
  const exactCount = (value) => {
    if (Long.isLong(value)) return value;
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return Long.fromString(value);
    return Long.fromNumber(toNum(value));
  };
  if (exactMaterial) {
    const item = { id: toLong(raw.id), count: exactCount(raw.count) };
    if (raw.uid != null && BigInt(String(raw.uid)) > 0n) item.uid = Long.fromString(String(raw.uid));
    return item;
  }
  const id = toNum(raw && raw.id);
  const item = { id: toLong(id), count: exactCount(raw && raw.count) };
  const uid = toNum(raw && raw.uid);
  const uidText = raw && raw.uid != null ? String(raw.uid) : '';
  if (uid > 0 || /^\d+$/.test(uidText) && BigInt(uidText) > 0n) item.uid = exactCount(raw.uid);
  return item;
}

const { isRanchCanBalance } = require('../config/ranch-cans');

function assertBagItemActionable(itemId, selling = false) {
  if (Object.hasOwn(require('./friend-item-catalog.json'), String(itemId)))
    throw new Error('互动道具请在好友页指定目标农场');
  if (isRanchCanBalance(itemId)) {
    throw Object.assign(new Error('牧场罐头容器是时长余额，请在牧场使用'), { code: 'BAG_BALANCE_ONLY' });
  }
  if (getItemById(itemId)?.catalogOnly && !(selling && require('./bag-sale').getSaleQualification(itemId).goldenName)) {
    throw Object.assign(new Error('该物品仅用于目录展示，暂无背包操作'), { code: 'BAG_ITEM_CATALOG_ONLY' });
  }
}

async function sellItems(items, guard, automaticScope) {
  for (const item of items) assertBagItemActionable(item?.id, true);
  const materialIds = require('../gameConfig/MilkTeaActivity.json').fruitItemIds;
  const includesMaterials = items.some(item => materialIds.includes(toNum(item?.id)));
  // Guarded sales invalidate the cache only while their connection still owns the operation.
  const send = guard
    ? () => guard(() => sendSellItems(items, materialIds, false, automaticScope))
    : () => sendSellItems(items, materialIds);
  if (includesMaterials) {
    return require('./milk-tea-activity').withMilkTeaMaterialSale(items, send);
  }
  return send();
}

async function sendSellItems(items, materialIds, invalidateCache = true, automaticScope) {
  const request = types.SellRequest.encode(
    types.SellRequest.create({ items: items.map(item => toSellItem(item, materialIds.includes(toNum(item?.id)))) })
  ).finish();
  const { body } = automaticScope === undefined
    ? await sendMsgAsync('gamepb.itempb.ItemService', 'Sell', request)
    : await sendMsgAsync('gamepb.itempb.ItemService', 'Sell', request, undefined, { automaticFruitSaleScope: automaticScope });
  if (invalidateCache) invalidatePanelBagCache();
  return types.SellReply.decode(body);
}

// Only the automatic opener may use this one verified pack from a fresh bag.
// Keep display-only items blocked in manual, batch and sale operations.
const goldBeanPack = Symbol('goldBeanPack');
function useGoldBeanGift(uid) {
  const id = require('./gold-bean-gift').ITEM_ID;
  const pack = getItemById(id);
  if (id !== 101619 || pack?.type !== 33 || pack.name !== '金豆豆藏品礼包' || pack.can_use !== 1
    || pack.target_id != null || pack.interaction_type != null || uid == null)
    throw new Error('金豆豆藏品礼包信息不匹配');
  return useItem(id, 1, uid, goldBeanPack);
}

/**
 * 使用背包物品。官方请求要求携带物品 UID；未显式传入时从背包查找。
 */
async function useItem(itemId, count = 1, uid = 0, scope) {
  const { decimalOf, assertPositiveInt } = require('./commerce-ledger');
  const idText = assertPositiveInt(itemId, '物品编号');
  if (scope !== goldBeanPack) assertBagItemActionable(idText);
  const countText = assertPositiveInt(count, '使用数量');
  let itemUid = decimalOf(uid);
  if (!itemUid) throw new Error('物品 UID 必须为精确的非负64位整数');
  if (itemUid === '0' && scope !== goldBeanPack) {
    const bag = await getBag();
    const bagItem = getBagItems(bag).find((item) =>
      toNum(item && item.id) === toNum(itemId) && toNum(item && item.count) > 0
    );
    itemUid = decimalOf(bagItem?.uid ?? 0);
    if (!itemUid) throw new Error('背包物品 UID 无法精确识别');
  }

  const request = types.UseRequest.encode(
    types.UseRequest.create({
      item: {
        id: toLong(idText),
        count: toLong(countText),
        uid: toLong(itemUid),
      },
    })
  ).finish();
  const { body } = await sendMsgAsync('gamepb.itempb.ItemService', 'Use', request);
  invalidatePanelBagCache();
  return types.UseReply.decode(body);
}

async function batchUseItems(entries) {
  const { decimalOf, assertPositiveInt } = require('./commerce-ledger');
  const items = (entries || []).map((e) => {
    const uid = decimalOf(e.uid ?? 0);
    if (!uid) throw new Error('物品 UID 必须为精确的非负64位整数');
    const id = assertPositiveInt(e.itemId, '物品编号');
    assertBagItemActionable(id);
    return { id: toLong(id),
      count: toLong(assertPositiveInt(e.count ?? 1, '使用数量')), uid: toLong(uid) };
  });

  const request = types.BatchUseRequest.encode(
    types.BatchUseRequest.create({ items })
  ).finish();

  const { body } = await sendMsgAsync('gamepb.itempb.ItemService', 'BatchUse', request);
  invalidatePanelBagCache();
  return types.BatchUseReply.decode(body);
}

// ---- 数据解析 ----

function isFruitItemId(id) {
  return !!getPlantByFruitId(Number(id));
}

function isGoldenFruitItem(id, info) {
  return (Number(info?.type) === 17 && /^104\d{4}$/.test(String(id)))
    || getPlantByFruitId(Number(id))?.name?.startsWith('黄金·') === true;
}

function isActivitySeedInfo(info) {
  return !!(info && !Number(info.type) && String(info.name || '').trim().endsWith('种子'));
}

/**
 * 判断是否为化肥相关物品
 */
function isFertilizerRelatedItemId(itemId) {
  const id = Number(itemId) || 0;
  if (id <= 0) return false;
  if (id === 1001 || id === 1002) return false;
  if (FERTILIZER_RELATED_IDS.has(id)) return true;

  const info = getItemById(id);
  if (!info || typeof info !== 'object') return false;
  const interactionType = String(info.interaction_type || '').toLowerCase();
  return interactionType === 'fertilizer' || interactionType === 'fertilizerpro';
}

function getContainerHoursFromBagItems(items) {
  let normal = 0;
  let organic = 0;

  for (const item of items || []) {
    const id = toNum(item && item.id);
    const count = Math.max(0, toNum(item && item.count));
    if (id === NORMAL_CONTAINER_ID) normal = count;
    if (id === ORGANIC_CONTAINER_ID) organic = count;
  }

  // 容器值存储为秒，转换为小时
  return {
    normal: normal / 3600,
    organic: organic / 3600,
  };
}

/**
 * 获取化肥物品类型和每小时提供时间
 */
function getFertilizerItemTypeAndHours(itemId) {
  const id = Number(itemId) || 0;

  if (NORMAL_FERTILIZER_ITEM_HOURS.has(id)) {
    return { type: 'normal', perItemHours: NORMAL_FERTILIZER_ITEM_HOURS.get(id) };
  }
  if (ORGANIC_FERTILIZER_ITEM_HOURS.has(id)) {
    return { type: 'organic', perItemHours: ORGANIC_FERTILIZER_ITEM_HOURS.get(id) };
  }

  const info = getItemById(id) || {};
  const interactionType = String(info.interaction_type || '').toLowerCase();

  if (interactionType === 'fertilizer') return { type: 'normal', perItemHours: 1 };
  if (interactionType === 'fertilizerpro') return { type: 'organic', perItemHours: 1 };

  return { type: 'other', perItemHours: 0 };
}

// Read a fresh bag for every turn and issue at most one stack per pass.
const refill = require('./fertilizer-refill').createRefill({
  getBag, batchUseItems,
  eligible: isFertilizerRelatedItemId,
  capacity(id, items) {
    const { type, perItemHours } = getFertilizerItemTypeAndHours(id);
    if (type === 'other') return Number.MAX_SAFE_INTEGER;
    const hours = getContainerHoursFromBagItems(items)[type];
    return Math.floor((FERTILIZER_CONTAINER_LIMIT_HOURS - hours) / perItemHours);
  },
  notify: message => require('./automation-observability').logAutomationQuery('fertilizer', message),
});

async function autoOpenFertilizerGiftPacks() {
  try {
    const used = await refill();
    if (used > 0) {
      fertilizerGiftDoneDateKey = getDateKey();
      fertilizerGiftLastOpenAt = Date.now();
      log('仓库', `自动使用化肥类道具 x${used}`, {
        module: 'warehouse', event: '开启化肥礼包', result: 'ok', count: used,
      });
    }
    return used;
  } catch (err) {
    if (err.code !== 'COMMERCE_BUSY') logWarn('仓库', '化肥填充暂缓，等待下次背包核对', {
      module: 'warehouse', event: '开启化肥礼包', result: 'error',
    });
    return 0;
  }
}

async function openFertilizerGiftPacksSilently() {
  return autoOpenFertilizerGiftPacks();
}

// ---- 金币计算 ----

/**
 * 从物品列表获取金币数量（ID=1001）
 */
function getGoldFromItems(items) {
  for (const item of items || []) {
    const id = toNum(item.id);
    if (isGoldItem(id)) {
      const count = toNum(item.count);
      if (count > 0) return count;
    }
  }
  return 0;
}

/**
 * 从出售回复推导金币变动
 */
function deriveGoldGainFromSellReply(reply, prevGold) {
  // 尝试 get_items 字段
  const getItemsGold = (reply?.get_items || []).reduce((sum, item) =>
    isGoldItem(toNum(item.id)) ? sum + Math.max(0, toNum(item.count)) : sum, 0);
  if (getItemsGold > 0) {
    return { gain: getItemsGold, nextKnownGold: prevGold };
  }

  // 回退：items / sell_items
  const itemsGold = getGoldFromItems(reply && (reply.items || reply.sell_items) || []);
  if (itemsGold <= 0) return { gain: 0, nextKnownGold: prevGold };

  if (prevGold > 0 && itemsGold >= prevGold) {
    return { gain: itemsGold - prevGold, nextKnownGold: itemsGold };
  }

  return { gain: itemsGold, nextKnownGold: prevGold };
}

function getCurrentTotals() {
  const state = getUserState() || {};
  return {
    gold: Number(state.gold || 0),
    exp: Number(state.exp || 0),
  };
}

async function getCurrentTotalsFromBag() {
  const bag = await getBag();
  const items = getBagItems(bag);
  let gold = null;
  let exp = null;
  for (const item of items) {
    const id = toNum(item.id);
    const count = toNum(item.count);
    if (isGoldItem(id)) gold = count;
    if (isExperienceItem(id)) exp = count;
  }
  return { gold, exp };
}

// Use the same exact stack identifiers for the panel and automatic batches.
// A damaged historical ledger only affects the materials it could reserve.
function availableMaterials(rows) {
  const stacks = rows.map(row => ({ id: row.id, uid: row.uidDec ?? row.uid, row }));
  try {
    const free = require('./milk-tea-activity').unreservedMilkTeaMaterials(stacks);
    return new Set(free.map(stack => stack.row));
  } catch {
    return null;
  }
}

// ---- 背包详情 ----

async function getBagDetail() {
  const bag = await getBagForPanel();
  const items = getBagItems(bag);

  // 原始物品列表（countDec/uidDec 为精确十进制；小整数 count/uid 保持旧字段兼容）
  const originalItems = [];
  for (const item of items || []) {
    const id = toNum(item.id);
    const count = toNum(item.count);
    const uid = toNum(item.uid);
    const countDec = String(item.count ?? '');
    const uidDec = String(item.uid ?? 0);
    if (id <= 0 || count <= 0) continue;
    originalItems.push({ id, count, uid, countDec, uidDec, mutantTypes: (item.mutant_types || []).map(String), locked: item.locked === true || item.is_locked === true });
  }

  // 按 ID 去重合并
  const merged = new Map();
  for (const item of items || []) {
    const id = toNum(item.id);
    const count = toNum(item.count);
    if (id <= 0 || count <= 0) continue;

    const info = bagLookup.getItemById(id) || null;
    const seedPlant = bagLookup.getPlantBySeedId(id);
    const serverShowName = String(item && item.showName || '').trim();
    let name = info && info.name ? String(info.name) : serverShowName;
    let category = 'item';

    if (isGoldItem(id)) { name = '金币'; category = 'gold'; }
    else if (id === 1002) { name = '点券'; category = 'coupon'; }
    else if (isExperienceItem(id)) { name = name || '经验'; category = 'exp'; }
    else if (getPlantByFruitId(id)) {
      if (!name) name = `${getFruitName(id)  }果实`;
      category = 'fruit';
    } else if (Number(info && info.type) === 4 || Number(info && info.type) === 17) {
      // 活动产出物可能尚未进入 Plant.json，但活动回包已确认它是果实/产出物。
      // type 17 = 已登记黄金果实（官方提取 type 语义，如无本地 Plant 映射的
      // 1040525）；展示分类本身不代表物品可自动出售。
      category = 'fruit';
    } else if (seedPlant || bagLookup.isSeedItem(id) || isActivitySeedInfo(info) || serverShowName.endsWith('种子')) {
      if (!name) name = `${seedPlant?.name || serverShowName.replace(/种子$/, '') || '未知'}种子`;
      category = 'seed';
    }

    if (!name) name = `物品${  id}`;

    const interactionType = info && info.interaction_type ? String(info.interaction_type) : '';
    const catalogOnly = info?.catalogOnly === true || isRanchCanBalance(id);
    const priceInfo = catalogOnly ? undefined : info;
    const priceId = Number(priceInfo?.price_id) || 0;
    const directSell = String(priceInfo?.sells || '').match(/^(\d+):(\d+)$/);
    const effectivePriceId = directSell ? Number(directSell[1]) : priceId;
    const effectivePrice = directSell ? Number(directSell[2]) : Number(priceInfo?.price) || 0;
    const priceDec = directSell ? directSell[2] : String(priceInfo?.price ?? 0);
    const priceUnit =
      effectivePriceId === 1005 ? '金豆豆' :
      effectivePriceId === 1002 || effectivePriceId === 200 ? '点券' : '金';

    if (!merged.has(id)) {
      merged.set(id, {
        id,
        count: 0,
        countDec: '0',
        name,
        image: getItemImageById(id)
          || (category === 'seed' ? getSeedImageByName(name) || getPlantImageByPhase(0, 1) : ''),
        category,
        itemType: info ? Number(info.type) || 0 : 0,
        ...(isGoldenFruitItem(id, info) ? { goldenFruit: true } : {}),
        priceId: effectivePriceId,
        price: effectivePrice,
        priceDec,
        priceUnit: catalogOnly ? '' : priceUnit,
        ...(catalogOnly ? { catalogOnly: true } : {}),
        sellable: Boolean(directSell || getPlantByFruitId(id)),
        usable: !catalogOnly && (Number(info && info.can_use) === 1 || interactionType === 'use'),
        level: info ? Number(info.level) || 0 : 0,
        plantSize: seedPlant ? Math.max(1, Number(seedPlant.size || 1)) : category === 'seed' ? 0 : 1,
        interactionType,
        hoursText: '',
      });
    }
    merged.get(id).count += count;
    const rawCountDec = String(item.count ?? '0');
    if (/^\d+$/.test(rawCountDec)) {
      merged.get(id).countDec = (BigInt(merged.get(id).countDec) + BigInt(rawCountDec)).toString();
    }
  }

  const { bagItemQuote, bagSalePanelState, saleHolds } = require('./bag-sale');
  const { quoteFingerprint } = require('./commerce-ledger');
  const journal = bagSalePanelState();
  for (const item of merged.values()) {
    const quote = bagItemQuote(item.id, originalItems, journal.saleReviews?.[item.id]);
    const holds = saleHolds(item.id, journal);
    if (holds.length) item.saleHolds = holds;
    item.saleQuoteFingerprint = quoteFingerprint(quote);
    item.sellable = !journal.unavailable && quote.sellable && quote.price !== '' && quote.priceId > 0 && BigInt(quote.price) > 0n;
    if (item.goldenFruit && quote.sellable && quote.priceId === 1005 && quote.price) {
      if (quote.goldenName) item.name = quote.goldenName;
      item.priceId = 1005;
      item.priceDec = quote.price;
      item.price = Number(quote.price);
      item.priceUnit = '金豆豆';
      if (quote.extraGold) item.extraGold = quote.extraGold;
      const prices = new Map(quote.stacks.map(stack => [stack.uid, stack]));
      for (const row of originalItems) {
        if (row.id !== item.id) continue;
        const batch = prices.get(row.uidDec);
        row.salePriceDec = batch?.unitPrice ?? null;
        if (quote.extraGold) row.saleGoldDec = batch?.goldPrice ?? null;
      }
    } else if (item.goldenFruit && !quote.sellable) {
      item.priceId = 0;
      item.priceDec = '0';
      item.price = 0;
      item.priceUnit = '';
    }
    if (quote.sellable && getItemById(item.id)?.sell_cond && quote.priceId === 1001) {
      item.priceId = quote.priceId;
      item.priceDec = quote.price;
      item.price = Number(quote.price);
      item.priceUnit = '金币';
      item.afterEventSale = true;
      const materials = originalItems.filter(row => row.id === item.id);
      const free = availableMaterials(materials);
      const unitPrices = new Map(quote.stacks.map(stack => [stack.uid, stack.unitPrice]));
      for (const row of materials) {
        row.salePriceDec = unitPrices.get(row.uidDec) ?? null;
        if (!free?.has(row)) row.reservedForCraft = true;
      }
      if (!free?.size) item.sellable = false;
      if (!free) item.materialGuardUnavailable = true;
      else if (materials.length > free.size) item.reservedStacks = materials.length - free.size;
    }
  }

  // 计算容器时间显示
  const resultItems = Array.from(merged.values()).map((entry) => {
    if (entry.interactionType === 'fertilizerbucket' && entry.count > 0) {
      const hours = Math.floor(entry.count / 3600 * 10) / 10;
      entry.hoursText = `${hours.toFixed(1)  }小时`;
    }
    return entry;
  });

  // 排序：按物品类型排序，同类型按数量降序
  const typeOrder = new Map([[1, 1], [2, 2], [4, 3]]);
  resultItems.sort((a, b) => {
    const typeA = Number(a.itemType || 0);
    const typeB = Number(b.itemType || 0);
    const orderA = typeOrder.has(typeA) ? typeOrder.get(typeA) : (typeA > 0 ? 1000 + typeA : Number.MAX_SAFE_INTEGER);
    const orderB = typeOrder.has(typeB) ? typeOrder.get(typeB) : (typeB > 0 ? 1000 + typeB : Number.MAX_SAFE_INTEGER);
    if (orderA !== orderB) return orderA - orderB;
    const countB = Number(b.count || 0);
    const countA = Number(a.count || 0);
    if (countB !== countA) return countB - countA;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  return {
    totalKinds: resultItems.length,
    items: resultItems,
    originalItems,
    seedRecognition: auditBagSeedCoverage(originalItems, getBagSeedsFromItems(items), bagLookup),
  };
}

// ---- 出售果实 ----

function getActiveFruitSaleScope() {
  if (!isAutomationOn('sell') || getPauseRemainMs?.() > 0 || ownQuietPriority.inScope?.() || ownQuietPriority.isActive()) return null;
  return getSellFruitScope?.() ?? 'normal';
}

let automaticSaleInFlight;
async function sellAllFruits() {
  if (automaticSaleInFlight) return automaticSaleInFlight;
  const scope = getActiveFruitSaleScope();
  if (!scope) return;
  const { withAutomaticBagSale } = require('./bag-sale');
  automaticSaleInFlight = withAutomaticBagSale(sale => runAutomaticFruitSale(sale, scope), getBag)
    .catch(err => {
      if (err.code !== 'COMMERCE_BUSY' && err.code !== 'COMMERCE_OWNER') logWarn('仓库', `出售失败: ${err.message}`);
    })
    .finally(() => { automaticSaleInFlight = null; });
  return automaticSaleInFlight;
}

async function runAutomaticFruitSale(sale, scope) {
  const { decimalOf } = require('./commerce-ledger');
  const { getSaleQualification } = require('./bag-sale');
  const canSell = () => sale.valid() && getActiveFruitSaleScope() === scope;
  const assertCanSell = () => {
    if (canSell()) return;
    throw Object.assign(new Error('自动出售设置、限时保护或账号连接已变化'), {
      code: 'COMMERCE_PAUSED', isLocalRequestRejection: true,
    });
  };
  if (!canSell()) return;
  const bag = await getBag();
  if (!canSell()) return;
  const fruits = [];
  const targetCounts = new Map();
  const lockedTargets = new Set();

  for (const item of getBagItems(bag)) {
    const id = decimalOf(item.id);
    const uid = item.uid == null ? '0' : decimalOf(item.uid);
    const count = decimalOf(item.count);
    if (!id || !uid) continue;
    const key = `${id}:${uid}`;
    targetCounts.set(key, (targetCounts.get(key) || 0) + 1);
    if (item.locked === true || item.is_locked === true) {
      lockedTargets.add(`bag:${key}`);
      continue;
    }
    const info = getItemById(Number(id));
    if (!count || count === '0' || isRanchCanBalance(id)) continue;
    const golden = isGoldenFruitItem(id, info);
    const quote = golden && getSaleQualification(id);
    if ((info?.catalogOnly || info?.auto_sell === false) && !quote?.goldenName) continue;
    const material = info?.sell_cond && !info.sells ? getSaleQualification(id) : null;
    if (material && !material.sellable) continue;
    if (id === '40017') continue; // Reserved for the seasonal brewing recipe.
    if (golden) {
      if (scope === 'normal' || !info || (info.sell_cond && !quote.extraGold)) continue;
      const { sellable, priceId, price } = quote;
      if (!sellable || priceId !== 1005 || !price || BigInt(price) <= 0n) continue;
    } else if (scope === 'golden' || !isFruitItemId(id)) continue;
    const explicitlyOpen = ['locked', 'is_locked'].some(field => Object.hasOwn(item, field) && item[field] === false);
    fruits.push({ id, uid, count, key, explicitlyOpen, golden,
      ...(golden && { beanPrice: quote.price, extraGold: quote.extraGold, goldenName: quote.goldenName }),
      ...(material && { materialPrice: material.price }),
      ...((material || golden) && { mutantTypes: item.mutant_types ?? item.mutantTypes }) });
  }

  const observedTargets = Array.isArray(bag?.item_bag?.items)
    ? new Set([...targetCounts.keys()].map(key => `bag:${key}`)) : null;
  const unique = fruits.filter(row => targetCounts.get(row.key) === 1);
  const materials = unique.filter(row => row.materialPrice);
  let eligible = unique;
  if (materials.length) {
    const free = availableMaterials(materials);
    if (!free) logWarn('仓库', '无法读取历史制作预留，已保留本轮森野果实');
    eligible = unique.filter(row => !row.materialPrice || free?.has(row));
  }
  const batches = sale.plan(eligible, lockedTargets, observedTargets, SELL_BATCH_SIZE);
  if (fruits.length && !batches.length) {
    log('仓库', '本轮没有可提交的果实，请在背包查看锁定状态或核对出售记录', {
      module: 'warehouse', event: 'sell_done', result: 'skipped',
    });
    return;
  }
  if (fruits.length === 0) {
    log('仓库', '无果实可出售');
    return;
  }

  const totalsBefore = getCurrentTotals();
  const prevGold = totalsBefore.gold;
  let totalGoldFromReply = 0;
  let totalGoldBeans = 0n;
  let soldOrdinaryFruit = false;
  let soldGoldenFruit = false;
  let derivedGold = prevGold;
  const soldLabels = [];
  let soldTotalCount = 0n;
  let interrupted = false;

  for (const [index, batch] of batches.entries()) {
    if (!sale.valid()) return;
    if (!canSell()) {
      interrupted = true;
      break;
    }
    try {
      const reply = await sellItems(batch, send => {
        assertCanSell();
        for (const row of batch) {
          if (!row.golden) continue;
          const current = getSaleQualification(row.id);
          if (!current.sellable || current.priceId !== 1005 || current.price !== row.beanPrice
            || current.extraGold !== row.extraGold || current.goldenName !== row.goldenName)
            throw Object.assign(new Error('黄金果实出售条件已变化'), { code: 'COMMERCE_PAUSED', isLocalRequestRejection: true });
        }
        if (batch.some(row => row.materialPrice && getSaleQualification(row.id).price !== row.materialPrice))
          throw Object.assign(new Error('森野果实出售条件已变化'), { code: 'COMMERCE_PAUSED', isLocalRequestRejection: true });
        return sale.sell(batch, () => {
          assertCanSell();
          return send();
        }, invalidatePanelBagCache);
      }, scope);
      if (batch.some(fruit => !fruit.golden || fruit.extraGold)) {
        soldOrdinaryFruit = true;
        const { gain, nextKnownGold } = deriveGoldGainFromSellReply(reply, derivedGold);
        derivedGold = nextKnownGold;
        totalGoldFromReply += Math.max(0, toNum(gain));
      }
      if (batch.some(fruit => fruit.golden)) {
        soldGoldenFruit = true;
        for (const item of reply?.get_items || []) {
          const count = decimalOf(item.count);
          if (toNum(item.id) === 1005 && count) totalGoldBeans += BigInt(count);
        }
      }
      for (const fruit of batch) {
        const name = fruit.golden ? (fruit.goldenName || getItemById(Number(fruit.id))?.name) : getFruitName(Number(fruit.id));
        soldLabels.push(`${name || getFruitName(Number(fruit.id))}x${fruit.count}`);
        soldTotalCount += BigInt(fruit.count);
      }
    } catch (err) {
      if (!sale.valid()) return;
      interrupted = true;
      const result = err.code === 'COMMERCE_REJECTED' ? 'rejected' : err.code === 'COMMERCE_UNKNOWN' ? 'unknown' : 'paused';
      logWarn('仓库', `本轮自动出售已停止: ${err.message}`, {
        module: 'warehouse', event: 'sell_done', result, serverErrorCode: err.serverErrorCode, count: batch.length,
      });
      break;
    }
    if (index + 1 < batches.length) await sleep(300);
  }

  if (!soldLabels.length || !sale.valid()) return;

  // 等待金币更新
  let finalGold = prevGold;
  if (soldOrdinaryFruit && !interrupted) {
    const deadline = Date.now() + 3000;
    for (let remaining = 15; remaining > 0 && canSell() && Date.now() < deadline; remaining--) {
      const stateGold = Number(getUserState()?.gold ?? prevGold);
      if (stateGold !== prevGold) { finalGold = stateGold; break; }
      await sleep(200);
    }
  }

  if (!sale.valid()) return;
  const totalsAfter = getCurrentTotals();
  const goldByState = finalGold > prevGold ? finalGold - prevGold : 0;
  const goldDelta = totalsAfter.gold - totalsBefore.gold;
  const expDelta = totalsAfter.exp - totalsBefore.exp;

  // 金币结算：优先用状态差值，回退到出售响应
  let bagGoldGain = 0;
  if (soldOrdinaryFruit && !interrupted && canSell() && goldByState <= 0 && totalGoldFromReply <= 0) {
    try {
      const bagAfter = await getBag();
      const bagGold = getGoldFromItems(getBagItems(bagAfter));
      if (canSell() && bagGold > prevGold) bagGoldGain = bagGold - prevGold;
    } catch {}
  }

  if (!sale.valid()) return;
  // A concurrent grant must not be attributed to a sale with a known receipt.
  const totalGoldGain = totalGoldFromReply || Math.max(goldByState, bagGoldGain);

  // 若状态未更新但出售有响应，手动修正状态
  if (!interrupted && canSell() && goldByState <= 0 && totalGoldGain > 0) {
    const state = getUserState();
    if (state) {
      if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
        require('../utils/network').correctSessionWallet('saleFallback', { previousGold: prevGold, gain: totalGoldGain });
      } else if (reconcileGold(state, prevGold, totalGoldGain)) {
        updateStatusGold(state.gold);
      }
    }
  }

  const goldBean = String(totalGoldBeans);
  const reportSale = totalGoldGain > 0 || soldGoldenFruit;
  const goldMessage = totalGoldGain > 0 ? `，获得 ${totalGoldGain} 金币` : '';
  const goldBeanMessage = totalGoldBeans > 0n ? `，获得 ${goldBean} 金豆豆` : '，金豆豆收益待确认';
  const message = soldGoldenFruit
    ? `出售 ${soldTotalCount} 个果实${goldBeanMessage}${goldMessage}（${soldLabels.join(', ')}）`
    : `出售 ${soldLabels.join(', ')}${goldMessage}`;
  log('仓库', message, {
    module: 'warehouse',
    event: reportSale ? 'sell_success' : 'sell_done',
    result: reportSale ? 'ok' : 'unknown_gain',
    count: soldLabels.length,
    soldCount: Number(soldTotalCount),
    gold: totalGoldGain,
    goldBean,
    totalsBefore,
    totalsAfter,
    totalsDeltaGold: goldDelta,
    totalsDeltaExp: expDelta,
  });

  if (reportSale) {
    networkEvents.emit('sell', { gold: totalGoldGain, goldBean, soldGoldenFruit, count: Number(soldTotalCount) });
  }
}

// ---- 种子列表 ----

/**
 * 获取背包中的种子列表
 */
let lastUnclassifiedSignature = '';
const lastUnclassifiedReportedIds = new Set();
let lastFallbackSeedSignature = '';
const lastFallbackSeedReportedIds = new Set();

function sampleUnclassifiedIds(ids) {
  return [...ids].sort((a, b) => a - b).slice(0, 20);
}

function getBagSeedsFromItems(items) {
  const seedMap = new Map();
  const fallbackSeedIds = [];
  const unknownIds = new Set();

  for (const item of items || []) {
    const id = toNum(item && item.id);
    const count = toNum(item && item.count);
    if (id <= 0 || count <= 0) continue;

    const extra = releasedSeed(id);
    const plant = getPlantBySeedId(id) || extra?.plant;
    const info = getItemById(id) || extra?.item || null;
    const serverShowName = String(item && item.showName || '').trim();
    const seedLike = !!plant || !!extra || isSeedItem(id) || isActivitySeedInfo(info)
      || (!info && serverShowName.endsWith('种子'));
    if (!seedLike) {
      // 只记录本地索引完全没有条目的未知物品（可能是新活动种子/道具）；
      // 已知果实、化肥、货币等非种子物品不算识别缺口，不记录避免刷屏。
      if (!info && Number.isFinite(id)) unknownIds.add(id);
      continue;
    }

    if (!plant && fallbackSeedIds.length < 20) fallbackSeedIds.push(id);

    const rawName = plant && plant.name
      ? `${plant.name}种子`
      : String(info && info.name || serverShowName || `未知种子${id}`);
    const name = rawName.endsWith('??') ? rawName.slice(0, -2) : rawName;
    const requiredLevel = plant
      ? Math.max(0, Number(plant.land_level_need || 0))
      : 0; // ItemInfo.level is display metadata; an unmapped seed has no verified land requirement.
    const plantSize = plant ? Math.max(1, Number(plant.size || 1)) : 0;

    const existing = seedMap.get(id) || {
      seedId: id,
      name,
      count: 0,
      requiredLevel,
      image: getSeedImageBySeedId(id)
        || getItemImageById(id)
        || getSeedImageByName(name)
        || getPlantImageByPhase(0, 1),
      plantSize,
      ...(extra?.plant ? { releasedPlantId: extra.plant.id } : {}),
      mappingStatus: plant ? 'mapped' : extra || info?.evidence ? 'item_only' : 'unknown',
    };
    existing.count += count;
    if (item.locked === true || item.is_locked === true) existing.lockedCount = (existing.lockedCount || 0) + count;
    seedMap.set(id, existing);
  }

  // 先去重、排序再采样，使签名与背包行顺序和重复行无关。
  const unclassifiedIds = sampleUnclassifiedIds(unknownIds);
  const unclassifiedSignature = unclassifiedIds.join(',');
  if (unclassifiedIds.length > 0 && unclassifiedSignature !== lastUnclassifiedSignature) {
    lastUnclassifiedSignature = unclassifiedSignature;
    const added = unclassifiedIds.filter(id => !lastUnclassifiedReportedIds.has(id));
    for (const id of unclassifiedIds) lastUnclassifiedReportedIds.add(id);
    log('warehouse', `bag contains items missing from local item index: ${unclassifiedSignature}`, {
      module: 'warehouse',
      event: 'bag_unclassified_item',
      result: 'unknown_item_ids',
      count: unclassifiedIds.length,
      unclassifiedItemIds: unclassifiedIds,
      addedItemIds: added,
    });
    // 新增未识别 ID 同步进自动进化待办收件箱：自动进化每天只在固定窗口跑一轮，
    // 当日出现的新活动种子/道具靠这里进入待办，不会被“扫描 up-to-date”假清零。
    // 只有真正出现新 ID（added 非空）才上报；同签名重复 tick 与纯消失不刷次数。
    if (added.length > 0) {
      try {
        require('./evolution-issue-inbox').recordRuntimeIssue('bag_unclassified', 'warn');
      } catch {
        // 收件箱写失败不影响背包识别主链路
      }
    }
  }
  if (unclassifiedIds.length === 0 && lastUnclassifiedSignature) {
    // 全部补齐后复位，未来再出现新未识别物品可重新报告
    lastUnclassifiedSignature = '';
    lastUnclassifiedReportedIds.clear();
  }

  const uniqueFallbackIds = [...new Set(fallbackSeedIds)].sort((a, b) => a - b);
  const fallbackSignature = uniqueFallbackIds.join(',');
  if (uniqueFallbackIds.length > 0 && fallbackSignature !== lastFallbackSeedSignature) {
    lastFallbackSeedSignature = fallbackSignature;
    const added = uniqueFallbackIds.filter(id => !lastFallbackSeedReportedIds.has(id));
    for (const id of uniqueFallbackIds) lastFallbackSeedReportedIds.add(id);
    const activityOnly = uniqueFallbackIds.filter(id => Boolean(getItemById(id)?.evidence));
    const names = uniqueFallbackIds.map(id => getItemById(id)?.name || '未知种子');
    log('warehouse', `活动种子植物映射待补齐：${names.join('、')}`, {
      module: 'warehouse',
      event: 'bag_seed_detect',
      result: activityOnly.length === uniqueFallbackIds.length ? 'activity_seed_without_plant_mapping' : 'fallback',
      count: uniqueFallbackIds.length,
      pendingPlantMappingIds: activityOnly,
      fallbackSeedIds: uniqueFallbackIds,
      addedSeedIds: added,
    });
    if (added.length > 0) {
      try { require('./evolution-issue-inbox').recordRuntimeIssue('bag_seed_mapping', 'warn'); }
      catch { /* 待办写失败不阻断已有背包与种植链 */ }
    }
  }
  if (uniqueFallbackIds.length === 0 && lastFallbackSeedSignature) {
    lastFallbackSeedSignature = '';
    lastFallbackSeedReportedIds.clear();
  }

  return Array.from(seedMap.values());
}

async function getBagSeeds() {
  const items = getBagItems(await getBag());
  // Never hold a live planting decision open for a network lookup. Newly
  // resolved metadata applies on the next pass with a fresh inventory.
  void refreshBagCatalog(items);
  return getBagSeedsFromItems(items);
}

// 面板专用（worker RPC 'getBagSeeds'）：走 60s 缓存，下游固定轮询不穿透上游。
// 种植路径继续用无缓存的 getBagSeeds()，保证种下的是新鲜背包数量。
async function getBagSeedsForPanel() {
  const bag = await getBagForPanel();
  return getBagSeedsFromItems(getBagItems(bag));
}

// ---- ?? ----
module.exports = {
  getBag,
  getBagDetail,
  sellItems,
  useItem,
  useGoldBeanGift,
  batchUseItems,
  openFertilizerGiftPacksSilently,
  getFertilizerGiftDailyState: () => ({
    key: 'fertilizer_gift_open',
    doneToday: fertilizerGiftDoneDateKey === getDateKey(),
    lastOpenAt: fertilizerGiftLastOpenAt,
  }),
  sellAllFruits,
  getBagItems,
  getCurrentTotalsFromBag,
  getBagSeeds,
  getBagSeedsForPanel,
  getBagForPanel,
  invalidatePanelBagCache,
  BAG_PANEL_CACHE_MS,
  getContainerHoursFromBagItems,
  getBagSeedsFromItems,
  releasedSeed,
  inspectBagItemShows,
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState, restoreContainer } = require('./business-state');
  registerDataState('services/warehouse.js', () => ({ fertilizerGiftDoneDateKey, fertilizerGiftLastOpenAt, bagShowStates, lastUnclassifiedSignature, lastUnclassifiedReportedIds, lastFallbackSeedSignature, lastFallbackSeedReportedIds }), value => {
      fertilizerGiftDoneDateKey = value.fertilizerGiftDoneDateKey;
      fertilizerGiftLastOpenAt = value.fertilizerGiftLastOpenAt;
      restoreContainer(bagShowStates, value.bagShowStates);
      // Never reuse a former worker's inventory without its live connection.
      invalidatePanelBagCache();
      const previousIds = new Set(value.lastUnclassifiedSignature.split(',').map(Number)
        .filter(id => Number.isFinite(id) && id > 0));
      lastUnclassifiedSignature = sampleUnclassifiedIds(previousIds).join(',');
      restoreContainer(lastUnclassifiedReportedIds, value.lastUnclassifiedReportedIds);
      lastFallbackSeedSignature = value.lastFallbackSeedSignature;
      restoreContainer(lastFallbackSeedReportedIds, value.lastFallbackSeedReportedIds);
  }, { idle: panelBag.idle, });
}
