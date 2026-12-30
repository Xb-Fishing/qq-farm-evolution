
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getMallListBySlotType = require('./business-state').wrapBusinessFunction('services/mall.js:getMallListBySlotType', getMallListBySlotType);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  purchaseMallGoods = require('./business-state').wrapBusinessFunction('services/mall.js:purchaseMallGoods', purchaseMallGoods);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getMallGoodsList = require('./business-state').wrapBusinessFunction('services/mall.js:getMallGoodsList', getMallGoodsList);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  autoBuyOrganicFertilizerViaMall = require('./business-state').wrapBusinessFunction('services/mall.js:autoBuyOrganicFertilizerViaMall', autoBuyOrganicFertilizerViaMall);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  autoBuyFertilizerViaMall = require('./business-state').wrapBusinessFunction('services/mall.js:autoBuyFertilizerViaMall', autoBuyFertilizerViaMall);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  autoBuyOrganicFertilizer = require('./business-state').wrapBusinessFunction('services/mall.js:autoBuyOrganicFertilizer', autoBuyOrganicFertilizer);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  autoBuyFertilizer = require('./business-state').wrapBusinessFunction('services/mall.js:autoBuyFertilizer', autoBuyFertilizer);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  buyFreeGifts = require('./business-state').wrapBusinessFunction('services/mall.js:buyFreeGifts', buyFreeGifts);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkAndBuyFertilizerByThreshold = require('./business-state').wrapBusinessFunction('services/mall.js:checkAndBuyFertilizerByThreshold', checkAndBuyFertilizerByThreshold);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkAndBuyFertilizerBoth = require('./business-state').wrapBusinessFunction('services/mall.js:checkAndBuyFertilizerBoth', checkAndBuyFertilizerBoth);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getRegularShopForPanel = require('./business-state').wrapBusinessFunction('services/mall.js:getRegularShopForPanel', getRegularShopForPanel);
  // eslint-disable-next-line no-func-assign -- Track the complete panel read.
  getMallCatalogForPanel = require('./business-state').wrapBusinessFunction('services/mall.js:getMallCatalogForPanel', getMallCatalogForPanel);
}
/**
 * 商城服务 - 化肥购买、免费礼包领取
 *
 * 功能：
 * - 获取商城商品列表
 * - 购买商品（含价格/限购解析）
 * - 自动购买有机/无机化肥（按余额自适应）
 * - 每日免费礼包领取
 * - 根据化肥容器剩余时间阈值自动补货
 */
const { Buffer } = require('node:buffer');
const { sendMsgAsync } = require('../utils/network');
const { types } = require('../utils/proto');
const { toNum, log, sleep } = require('../utils/utils');
const { getItemById } = require('../config/gameConfig');
const { giftDay, dailyGift, claimState, matchesReceipt } = require('./mall-orders');

// ---- 商品 ID 常量 ----

const ORGANIC_FERTILIZER_MALL_GOODS_ID = 1002;   // 有机化肥
const INORGANIC_FERTILIZER_MALL_GOODS_ID = 1003;  // 无机化肥

// 面板单次购买份数的本地安全上限（不是官方限购语义，仅防误触/防爆仓）
const MALL_PANEL_MAX_COUNT_PER_ORDER = 99;

// 两次购买最小间隔：10分钟
const BUY_COOLDOWN_MS = 10 * 60 * 1000;

// 购买轮次：100轮（防止无限循环）
const MAX_ROUNDS = 100;

// 每轮购买数量：10个
const BUY_PER_ROUND = 10;

// 每日免费礼包 Key
const FREE_GIFTS_DAILY_KEY = 'mall_free_gifts';

// ---- 状态追踪 ----

let lastBuyAt = 0;
let buyDoneDateKey = '';
let buyLastSuccessAt = 0;
let buyPausedNoGoldDateKey = '';

let freeGiftDoneDateKey = '';
let freeGiftLastAt = 0;
let freeGiftLastCheckAt = 0;
let manualGift = null;

// ---- 日期工具 ----

function getDateKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// ---- RPC 调用 ----

async function getMallListBySlotType(slotType = 1) {
  const request = types.GetMallListBySlotTypeRequest.encode(
    types.GetMallListBySlotTypeRequest.create({
      slot_type: Number(slotType) || 1,
      ...(slotType === 5 && { is_manual_open: true, global_scene_id: 1 }),
    })
  ).finish();
  const { body } = await sendMsgAsync('gamepb.mallpb.MallService', 'GetMallListBySlotType', request);
  return types.GetMallListBySlotTypeResponse.decode(body);
}

// 购买参数严格校验：正整数 goodsId / count；count 同时受 int32 与本操作 99 份
// 本地上限约束。禁止 0 变 1、负数、小数、NaN——畸形参数必须就地失败。
const PURCHASE_COUNT_INT32_MAX = 0x7FFFFFFF;

function assertMallPurchaseArgs(goodsId, count) {
  const id = Number(goodsId);
  const num = Number(count);
  if (!Number.isInteger(id) || id <= 0 || id > PURCHASE_COUNT_INT32_MAX) {
    throw new Error(`商城商品参数无效: goodsId=${String(goodsId)}`);
  }
  if (!Number.isInteger(num) || num <= 0 || num > PURCHASE_COUNT_INT32_MAX || num > MALL_PANEL_MAX_COUNT_PER_ORDER) {
    throw new Error(`商城购买数量无效: count=${String(count)}（单次上限 ${MALL_PANEL_MAX_COUNT_PER_ORDER} 份）`);
  }
  return { goodsId: id, count: num };
}

async function purchaseMallGoods(goodsId, count = 1) {
  const { goodsId: safeId, count: safeCount } = assertMallPurchaseArgs(goodsId, count);
  const request = types.PurchaseRequest.encode(
    types.PurchaseRequest.create({
      goods_id: safeId,
      count: safeCount,
    })
  ).finish();
  const { body } = await sendMsgAsync('gamepb.mallpb.MallService', 'Purchase', request);
  const reply = types.PurchaseResponse.decode(body);
  invalidateMallPanelCatalog();
  return reply;
}

/**
 * 获取指定槽位的商品列表
 */
async function getMallGoodsList(slotType = 1) {
  const reply = await getMallListBySlotType(slotType);
  const rawList = Array.isArray(reply && reply.goods_list) ? reply.goods_list : [];
  const goodsList = [];
  for (const raw of rawList) {
    try {
      const row = types.MallGoods.decode(raw);
      const id = toNum(row.goods_id);
      if (!Number.isInteger(id) || id <= 0 || id > PURCHASE_COUNT_INT32_MAX) throw new Error('invalid identifier');
      goodsList.push(row);
    } catch {
      throw new Error('商城目录包含无法解析的商品');
    }
  }
  return goodsList;
}

function verifyDistinctGoods(list) {
  if (new Set(list.map(row => toNum(row.goods_id))).size !== list.length) {
    throw new Error('商品在目录中重复，请稍后刷新');
  }
}

// ---- 字节解析工具// ---- 字节解析工具 ----
// 2026-11-02：原 32 位位运算解析会在价格/限购 >2^31 时截断（截断值可能被当成
// 低价/免费），宽整数也可能因 Number 舍入失真。这里全部改为严格 protobuf
// wire 解析：BigInt 十字节 varint、截断/畸形整体判 invalid，绝不当作 0/免费。

function bytesToBuffer(value) {
  if (value == null) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array || (value.constructor && value.constructor.name === 'Uint8Array')) {
    return Buffer.from(value);
  }
  if (Array.isArray(value)) return value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255) ? Buffer.from(value) : null;
  if (typeof value === 'object') {
    const numKeys = Object.keys(value).filter((k) => /^\d+$/.test(k));
    numKeys.sort((a, b) => Number(a) - Number(b));
    if (numKeys.length === 0) return null;
    const bytes = numKeys.map((k) => value[k]);
    return numKeys.every((k, i) => Number(k) === i) && bytes.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255) ? Buffer.from(bytes) : null;
  }
  return null;
}

/** 严格读取单个 varint（protobuf 上限 10 字节；截断/超长 → null 表示畸形） */
function readVarintStrict(buf, pos) {
  let value = 0n;
  for (let index = 0; index < 10; index++) {
    if (pos >= buf.length) return null; // 截断： continuation 位还在但 buffer 用尽
    const byte = buf[pos++];
    if (index === 9 && byte > 1) return null;
    value |= BigInt(byte & 0x7F) << BigInt(index * 7);
    if ((byte & 0x80) === 0) return { value, next: pos };
  }
  return null; // 超过 10 字节，畸形
}

/**
 * 严格遍历 wire 格式的 varint 字段。
 * 只收集 wireType=0 的字段值（BigInt）；结构损坏（未知 wire type / 长度越界 /
 * varint 截断）时整体判 invalid，绝不部分采信。
 */
function walkVarintFieldsStrict(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarintStrict(buf, pos);
    if (!tag) return { ok: false, fields };
    pos = tag.next;
    const fieldNo = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNo <= 0 || fieldNo > 0x1FFFFFFF) return { ok: false, fields };
    fields.push({ no: fieldNo, wireType });
    if (wireType === 0) {
      const value = readVarintStrict(buf, pos);
      if (!value) return { ok: false, fields };
      pos = value.next;
      fields[fields.length - 1].value = value.value;
    } else if (wireType === 1) {
      pos += 8;
      if (pos > buf.length) return { ok: false, fields };
    } else if (wireType === 2) {
      const length = readVarintStrict(buf, pos);
      if (!length) return { ok: false, fields };
      if (length.value > BigInt(buf.length - length.next)) return { ok: false, fields };
      pos = length.next + Number(length.value);
      if (pos > buf.length) return { ok: false, fields };
    } else if (wireType === 5) {
      pos += 4;
      if (pos > buf.length) return { ok: false, fields };
    } else {
      // wire type 3/4 (group) 已废弃，6/7 非法
      return { ok: false, fields };
    }
  }
  return { ok: true, fields };
}

function bigToLegacy(value) {
  if (value < 0n) return 0;
  if (value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  return value.toString(); // 宽整数：十进制字符串返回，供确认比对，不 Number 舍入
}

function fieldMap(fields) {
  const map = new Map();
  for (const field of fields) {
    if (!map.has(field.no)) map.set(field.no, []); // 重复字段保留全部
    map.get(field.no).push(field.wireType === 0 ? field.value : null);
  }
  return map;
}

/**
 * 精确解析商城价格（corepb.Item: field 1 货币 ID, field 2 数量）。
 * 返回十进制字符串；valid=false 表示畸形/截断，调用方必须拒绝交易而不是当 0。
 */
function parseMallPriceExact(raw) {
  if (raw == null) return { valid: true, absent: true, free: false, currencyId: '0', amount: '' };
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) return { valid: false };
    const text = String(raw);
    return { valid: true, absent: false, free: text === '0', currencyId: '0', amount: text };
  }
  const buf = bytesToBuffer(raw);
  if (!buf) return { valid: false };
  if (!buf.length) return { valid: true, absent: true, free: false, currencyId: '0', amount: '' };
  const walk = walkVarintFieldsStrict(buf);
  if (!walk.ok) return { valid: false };
  const map = fieldMap(walk.fields);
  if (map.has(1) && map.get(1).length > 1) return { valid: false };
  if (map.has(2) && map.get(2).length > 1) return { valid: false };
  const currencyId = map.has(1) ? map.get(1)[0] : 0n;
  const amount = map.has(2) ? map.get(2)[0] : 0n;
  if (currencyId === null || amount === null || currencyId > 0x7FFFFFFFn || amount > 0x7FFFFFFFFFFFFFFFn) return { valid: false };
  if (!map.has(2) && currencyId !== 0n) return { valid: false };
  return {
    valid: true,
    absent: false,
    free: amount === 0n,
    currencyId: currencyId.toString(),
    amount: amount.toString(),
  };
}

/**
 * 精确解析限购信息（field 1 类型, field 2 已购, field 3 限购数）。
 */
function parseMallLimitExact(raw) {
  if (raw == null) return { valid: true, present: false, limitType: '0', boughtNum: '0', limitCount: '0' };
  const buf = bytesToBuffer(raw);
  if (!buf) return { valid: false };
  if (!buf.length) return { valid: true, present: false, limitType: '0', boughtNum: '0', limitCount: '0' };
  const walk = walkVarintFieldsStrict(buf);
  if (!walk.ok) return { valid: false };
  const map = fieldMap(walk.fields);
  for (const no of [1, 2, 3]) if (map.has(no) && map.get(no).length > 1) return { valid: false };
  const limitType = map.has(1) ? map.get(1)[0] : 0n;
  const boughtNum = map.has(2) ? map.get(2)[0] : 0n;
  const limitCount = map.has(3) ? map.get(3)[0] : 0n;
  if ([limitType, boughtNum, limitCount].some(value => value === null || value > 0x7FFFFFFFFFFFFFFFn)) return { valid: false };
  return {
    valid: true,
    present: true,
    limitType: limitType.toString(),
    boughtNum: boughtNum.toString(),
    limitCount: limitCount.toString(),
  };
}

/**
 * 精确解析每份商品的物品列表（MallGoods.item_ids 每项是序列化 corepb.Item）。
 * 任一元素畸形 → 整体 invalid。
 */
function parseMallItemsExact(itemIdsRaw) {
  if (itemIdsRaw == null) return { valid: true, items: [] };
  const list = Array.isArray(itemIdsRaw) ? itemIdsRaw : [itemIdsRaw];
  const items = [];
  for (const entry of list) {
    const buf = bytesToBuffer(entry);
    if (!buf || !buf.length) return { valid: false, items: [] };
    const walk = walkVarintFieldsStrict(buf);
    if (!walk.ok) return { valid: false, items: [] };
    const map = fieldMap(walk.fields);
    for (const no of [1, 2]) if (map.has(no) && map.get(no).length > 1) return { valid: false, items: [] };
    const id = map.has(1) ? map.get(1)[0] : 0n;
    const count = map.has(2) ? map.get(2)[0] : 0n;
    if (id === null || count === null || id <= 0n || id > 0x7FFFFFFFn || count <= 0n || count > 0x7FFFFFFFFFFFFFFFn) return { valid: false, items: [] };
    items.push({ id: id.toString(), count: count.toString() });
  }
  return { valid: true, items };
}

/**
 * 解析商城价格字段（旧接口兼容：小整数返回 number，宽整数返回十进制字符串）
 */
function parseMallPriceInfo(raw) {
  const exact = parseMallPriceExact(raw);
  if (!exact.valid) throw new Error('商城价格数据畸形');
  if (exact.absent) return { currencyId: 0, price: 0 };
  return {
    currencyId: bigToLegacy(BigInt(exact.currencyId)),
    price: bigToLegacy(BigInt(exact.amount)),
  };
}

function parseMallPriceValue(raw) {
  return parseMallPriceInfo(raw).price;
}

/**
 * 解析限购信息（旧接口兼容）
 */
function parseMallLimitInfo(raw) {
  const exact = parseMallLimitExact(raw);
  if (!exact.valid) throw new Error('商城限购数据畸形');
  if (!exact.present) return { limitType: 0, limitCount: 0, boughtNum: 0 };
  return {
    limitType: bigToLegacy(BigInt(exact.limitType)),
    limitCount: bigToLegacy(BigInt(exact.limitCount)),
    boughtNum: bigToLegacy(BigInt(exact.boughtNum)),
  };
}

/**
 * 解析商城物品 ID 列表（旧接口兼容）
 */
function parseMallItemIds(raw) {
  const exact = parseMallItemsExact(raw);
  return exact.valid ? exact.items.map((item) => bigToLegacy(BigInt(item.id))) : [];
}

// ---- 商品查找 ----

function findOrganicFertilizerMallGoods(goodsList) {
  const list = Array.isArray(goodsList) ? goodsList : [];
  return list.find((g) => toNum(g && g.goods_id) === ORGANIC_FERTILIZER_MALL_GOODS_ID) || null;
}

function findInorganicFertilizerMallGoods(goodsList) {
  const list = Array.isArray(goodsList) ? goodsList : [];
  return list.find((g) => toNum(g && g.goods_id) === INORGANIC_FERTILIZER_MALL_GOODS_ID) || null;
}

function findFertilizerMallGoods(goodsList, type = 'organic') {
  if (type === 'normal') return findInorganicFertilizerMallGoods(goodsList);
  return findOrganicFertilizerMallGoods(goodsList);
}

// ---- 官方静态分类目录（只读交叉参照，不制造可买库存） ----

let cachedCatalog = null;
function loadMallCatalog() {
  if (cachedCatalog) return cachedCatalog;
  cachedCatalog = require('./mall-featured').extendCatalog(require('../gameConfig/MallCatalog.json'));
  return cachedCatalog;
}

// ---- 面板确认报价指纹：价格、货币、每份奖励、限购/已购与期次 ----
// 同一商品在写前 fresh 复核时指纹变化（变价/余量变化/期次变化）即拒绝，
// 由 manual-commerce 守护在购买前重算比对。

const quoteCrypto = require('node:crypto');

function buildMallQuote(entry) {
  return {
    goodsId: entry.goodsId,
    free: entry.isFree,
    channel: entry.channel,
    adOnly: entry.adOnly,
    productType: entry.productType,
    currencyId: entry.price.currencyIdDec,
    amount: entry.price.amountDec,
    items: entry.items.map((item) => `${item.idDec}x${item.countDec}`).sort().join(';'),
    limitPresent: entry.limit.present,
    limitType: entry.limit.limitType,
    limitCount: entry.limit.limitCountDec,
    boughtNum: entry.limit.boughtNumDec,
    startTime: entry.startTime,
    endTime: entry.endTime,
    enabled: entry.enabled,
    zone: entry.zone,
  };
}

function mallQuoteFingerprint(quote) {
  return quoteCrypto.createHash('sha256').update(JSON.stringify(quote)).digest('hex');
}

// 限购周期只展示协议描述，重置后的实际额度仍需重新读取。
const LIMIT_PERIOD_LABELS = new Map([[1, '每日'], [2, '每周'], [3, '每月'], [4, '总限购']]);

function getCurrencyName(currencyId) {
  const id = Number(currencyId) || 0;
  if (id === 0) return '';
  const item = getItemById(id);
  if (item && item.name) return String(item.name);
  return { 1001: '金币', 1002: '点券', 1004: '钻石', 1005: '金豆豆' }[id] || `道具#${id}`;
}

/**
 * 把服务端实际下发商品与官方静态目录交叉，产出面板条目。
 * 静态目录只用于分类/命名/限购语义佐证：当前 List 不存在的商品不会出现，
 * 未映射进官方目录的商品标记 catalogMapped=false 且禁止购买。
 */
function buildMallGoodsPanelEntry(liveGoods, sourceOrder) {
  const goodsId = toNum(liveGoods && liveGoods.goods_id);
  if (!Number.isInteger(goodsId) || goodsId <= 0 || goodsId > PURCHASE_COUNT_INT32_MAX) return null;

  const catalog = loadMallCatalog();
  const catalogEntry = (catalog.goods || []).find((entry) => entry.id === goodsId) || null;

  const price = parseMallPriceExact(liveGoods.price);
  const limit = parseMallLimitExact(liveGoods.limit);
  const items = parseMallItemsExact(liveGoods.item_ids);

  // The service uses a non-positive timestamp for absent promotion bounds.
  const liveEnd = toNum(liveGoods.end_time) || 0;
  const starts = toNum(liveGoods.promotion_start_time) || 0;
  const stops = toNum(liveGoods.promotion_end_time) || 0;
  const ends = [liveEnd, stops, catalogEntry?.endTimeSec || 0].filter(value => value > 0);
  const endTime = ends.length ? Math.min(...ends) : 0;
  const startTime = Math.max(0, starts, catalogEntry?.startTimeSec || 0);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const isFree = liveGoods.is_free === true;
  const adOnly = liveGoods.ad_only === true;
  const productType = Object.hasOwn(liveGoods, 'product_type') ? toNum(liveGoods.product_type) : null;
  const channel = liveGoods.share?.share_only === true ? 'share'
    : adOnly || toNum(liveGoods.ad_id) > 0 || catalogEntry?.channel === 'ad' ? 'ad' : 'direct';
  const zeroPrice = price.valid && (price.absent ? catalogEntry?.price?.amount === '0' : price.amount === '0');
  const verifiedFree = isFree && zeroPrice && (catalogEntry?.price?.amount === '0'
    || (catalogEntry?.channel === 'ad' && !price.absent));
  const invalidReason = !catalogEntry || !['featured', 'packages'].includes(catalogEntry.zone) ? '新商品尚无匹配目录，暂只展示'
    : channel === 'share' ? '需在游戏内完成分享'
    : !catalogEntry.priceKnown && !verifiedFree ? '需在游戏内完成领取条件'
    : !price.valid ? '价格数据不完整'
    : !limit.valid ? '限购数据不完整'
    : limit.present && !['1', '2', '3', '4'].includes(limit.limitType) ? '限购周期无法识别'
    : !items.valid || !items.items.length ? '奖励明细不完整'
    : ![liveEnd, starts, stops].every(Number.isSafeInteger) || (endTime && endTime <= startTime) ? '商品有效期异常'
    : (!price.absent && !isFree && price.currencyId === '0' && price.amount !== '0') ? '价格货币缺失'
    : isFree && !verifiedFree ? '免费标记与费用不一致'
    : !isFree && (price.absent || price.amount === '0' || channel === 'ad') ? '商品没有有效的付费报价'
    : liveGoods.is_limited === true && !limit.present ? '缺少限购额度'
    : channel === 'ad' && (!limit.present || limit.limitType !== '1' || limit.limitCount !== '1') ? '广告礼包每日额度不匹配'
    : null;

  let soldOut = false;
  let remaining = null;
  if (limit.valid && limit.present) {
    if (BigInt(limit.limitCount) > 0n) {
      const left = BigInt(limit.limitCount) - BigInt(limit.boughtNum);
      remaining = left > 0n ? left.toString() : '0';
      soldOut = left <= 0n;
    }
    // limitCount=0：未知限额语义，remaining 保持 null（不冒充不限量）
  }

  const period = limit.valid && limit.present ? Number(limit.limitType) : 0;

  const entry = {
    goodsId,
    name: String((liveGoods.name || catalogEntry?.name || '').trim() || `商品 #${goodsId}`),
    zone: catalogEntry ? catalogEntry.zone : null, // featured | packages | null(未映射)
    slotType: catalogEntry ? catalogEntry.slotType : '',
    goodsType: catalogEntry ? catalogEntry.goodsType : null,
    catalogMapped: !!catalogEntry,
    catalogRestricted: catalogEntry ? catalogEntry.restriction : null,
    sourceOrder,
    isFree,
    channel,
    adOnly,
    productType,
    owned: liveGoods.is_owned === true,
    price: {
      valid: price.valid,
      present: !price.absent,
      free: verifiedFree,
      currencyId: price.valid && !price.absent ? Number(price.currencyId) : 0,
      currencyIdDec: price.valid && !price.absent ? price.currencyId : '',
      amountDec: verifiedFree ? '0' : price.valid && !price.absent ? price.amount : '', // 精确十进制，宽整数不丢
      currencyName: price.valid && !price.absent && price.currencyId !== '0' ? getCurrencyName(price.currencyId) : '',
    },
    items: items.valid ? items.items.map((item) => ({
      id: Number(item.id),
      idDec: item.id,
      countDec: item.count,
      count: Number(item.count) <= Number.MAX_SAFE_INTEGER ? Number(item.count) : null,
      name: getItemById(Number(item.id))?.name || `物品#${item.id}`,
    })) : [],
    itemsValid: items.valid,
    limit: {
      valid: limit.valid,
      present: limit.present,
      limitType: period,
      periodLabel: LIMIT_PERIOD_LABELS.get(period) || null,
      limitCountDec: limit.limitCount,
      boughtNumDec: limit.boughtNum,
      remainingDec: remaining,
    },
    soldOut,
    discount: String(liveGoods.discount || catalogEntry?.discountLabel || ''),
    isActivity: liveGoods.is_activity === true || endTime > 0,
    endTime,
    startTime,
    expired: endTime > 0 && nowSeconds >= endTime,
    enabled: (!Object.hasOwn(liveGoods, 'enabled') || liveGoods.enabled === true)
      && (productType === null || productType > 0) && !liveGoods.is_owned && (!startTime || nowSeconds >= startTime),
    invalidReason,
  };
  require('./mall-featured').checkOffer(entry, [liveEnd, stops]);
  entry.quote = buildMallQuote(entry);
  entry.quoteFingerprint = mallQuoteFingerprint(entry.quote);
  return entry;
}

// ---- 面板目录读取：60s 缓存 + 在途合并 + 失败冷却（写成功后失效） ----

const MALL_PANEL_CACHE_MS = 60 * 1000;
const { shops, catalog: mallCatalog } = require('./commerce-panels');
const invalidateRegularShopPanels = shops.clear;
const decodedSeedShop = Symbol('decodedSeedShop');
let seedShopQuoteRevision = 0;

function readCachedSeedShopForAnalytics() {
  const owner = require('./commerce-ledger').ownership();
  return shops.peek('2', owner)?.[decodedSeedShop];
}

async function getRegularShopForPanel(shopId) {
  const id = Number(shopId);
  const forage = require('./ranch-forage');
  if (![1, 2, 3, forage.SEED_SHOP].includes(id)) throw new Error('未核实的商店入口');
  const owner = require('./commerce-ledger').ownership();
  return shops.read(String(id), owner, MALL_PANEL_CACHE_MS, async () => {
    const raw = await require('./farm-api').getShopInfo(id);
    if (id === forage.SEED_SHOP) {
      const item = forage.seedOffer(raw?.goods_list);
      return { goods_list: item ? [item] : [] };
    }
    const panel = types.ShopInfoReply.toObject(raw, { longs: String, defaults: true });
    // Analytics distinguishes omitted wire fields from explicit zero. Keep the
    // decoded reply on the same cache entry without changing the panel payload.
    if (id === 2) Object.defineProperty(panel, decodedSeedShop, {
      value: { reply: raw, revision: ++seedShopQuoteRevision },
    });
    return panel;
  });
}

// Derive the order's source from the reviewed catalogue, never a client slot.
function mallSlotForGoods(goodsId) {
  const item = loadMallCatalog().goods.find(row => String(row.id) === String(goodsId));
  return item?.zone === 'featured' ? 5 : 1;
}

async function buildMallPanelCatalog(owner) {
  const packages = await getMallGoodsList(1);
  verifyDistinctGoods(packages);
  if (!owner.valid()) throw new Error('账号连接已变更，请刷新');
  let featured = [];
  let featuredUnavailable = false;
  try {
    const offers = await getMallGoodsList(5);
    verifyDistinctGoods(offers);
    featured = offers;
  } catch {
    // Never fabricate an offer from the static catalogue or an old price.
    featuredUnavailable = true;
  }
  if (!owner.valid()) throw new Error('账号连接已变更，请刷新');
  const zonesById = new Map(loadMallCatalog().goods.map(row => [row.id, row.zone]));
  const goods = new Map();
  for (const row of packages) {
    const id = toNum(row.goods_id);
    if (zonesById.get(id) !== 'featured') goods.set(id, row);
  }
  for (const row of featured) {
    const id = toNum(row.goods_id);
    if (zonesById.get(id) === 'featured' || (!zonesById.has(id) && !goods.has(id))) goods.set(id, row);
  }
  const goodsList = [...goods.values()];
  const ledger = require('./commerce-ledger');
  const journal = ledger.readJournal(ledger.commerceAccountKey());
  const zones = { featured: [], packages: [], unknown: [] };
  let malformedCount = 0;
  let unmappedCount = 0;
  for (const [sourceOrder, live] of goodsList.entries()) {
    const entry = buildMallGoodsPanelEntry(live, sourceOrder);
    if (!entry) throw new Error('商城商品缺少有效标识');
    if (entry.expired) continue;
    entry.claimState = claimState(entry, journal);
    if (entry.invalidReason) malformedCount += 1;
    if (!entry.catalogMapped) unmappedCount += 1;
    if (entry.zone === 'featured') zones.featured.push(entry);
    else if (entry.zone === 'packages') zones.packages.push(entry);
    else zones.unknown.push(entry);
  }
  const needsBeans = [...zones.featured, ...zones.packages].some(row => row.price?.currencyId === 1005);
  // A failed balance read only disables bean offers.
  let goldBean = '';
  if (needsBeans) {
    try { goldBean = await ledger.readGoldBean(owner); }
    catch { if (!owner.valid()) throw ledger.fail('账号连接已变化', 'COMMERCE_OWNER'); }
  }
  return {
    goldBean,
    source: 'mall-service',
    rpcSlotRead: 1,
    rpcSlotsRead: featuredUnavailable ? [1] : [1, 5],
    featuredUnavailable,
    zones,
    malformedCount,
    unmappedCount,
    fetchedAt: Date.now(),
  };
}

async function getMallCatalogForPanel() {
  const owner = require('./commerce-ledger').ownership();
  const catalog = await mallCatalog.read('catalog', owner, MALL_PANEL_CACHE_MS, () => buildMallPanelCatalog(owner));
  if (!catalog.goldBean) return catalog;
  const goldBean = require('./bag-reader').observedGoldBean();
  return goldBean === catalog.goldBean ? catalog : { ...catalog, goldBean };
}
const invalidateMallPanelCatalog = mallCatalog.clear;

// Keep the existing state format for workers upgraded in place. Cached quotes
// are never reused until the current account and connection have been checked.
function capturePanelCaches() {
  const entry = mallCatalog.snapshot().catalog;
  return {
    regularPanelCache: shops.snapshot(),
    panelCatalogCache: entry?.value ?? null,
    panelCatalogCacheAt: entry?.until ? entry.until - MALL_PANEL_CACHE_MS : 0,
    panelCatalogRetryAfter: entry?.retryAfter ?? 0,
  };
}

// ---- 自动购买 ----

async function autoBuyOrganicFertilizerViaMall() {
  const store = require('../models/store');
  return autoBuyFertilizerViaMall('organic', store.getFertilizerBuyOrganicCount(), { automatic: true });
}

function isAutomaticMallPaused(options) {
  return options?.automatic === true
    && require('../models/store').getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0;
}

function fertilizerAllowed(type, target, options) {
  if (options.automatic !== true) return true;
  const store = require('../models/store');
  const id = process.env.FARM_ACCOUNT_ID || '';
  const cap = type === 'normal' ? store.getFertilizerBuyNormalCount(id) : store.getFertilizerBuyOrganicCount(id);
  return store.isAutomationOn(`fertilizer_buy_${type}`, id) === true && cap === target;
}

function fertilizerEntry(list, type) {
  verifyDistinctGoods(list);
  const raw = findFertilizerMallGoods(list, type);
  if (!raw) return null;
  const entry = buildMallGoodsPanelEntry(raw, 0);
  if (!entry?.enabled || entry.invalidReason || entry.expired || entry.soldOut || entry.isFree
    || entry.channel !== 'direct' || entry.price.currencyId !== 1002
    || (entry.endTime > 0 && entry.endTime <= Date.now() / 1000 + 30)) return null;
  const expected = loadMallCatalog().goods.find(row => row.id === entry.goodsId);
  if (expected?.price?.currencyId !== 1002 || BigInt(entry.price.amountDec) > BigInt(expected.price.amount)
    || expected.items.length !== entry.items.length || !expected.items.every(({ id, count }) =>
      entry.items.some(item => item.id === id && item.countDec === count))) return null;
  return entry;
}

async function autoBuyFertilizerViaMall(type = 'organic', targetCount = 0, options = {}) {
  if (!['organic', 'normal'].includes(type) || !Number.isSafeInteger(targetCount) || targetCount <= 0
    || isAutomaticMallPaused(options) || !fertilizerAllowed(type, targetCount, options)) return 0;
  const ledger = require('./commerce-ledger');
  const owner = options.walletGuard?.owner || ledger.ownership();
  const budget = options.walletGuard || { owner };
  const active = () => owner.valid() && !budget.hold && !isAutomaticMallPaused(options)
    && fertilizerAllowed(type, targetCount, options);
  let totalBought = 0;
  for (let round = 0; round < MAX_ROUNDS && totalBought < targetCount && active(); round++) {
    try {
      const bought = await ledger.exclusive(async () => {
        const list = await getMallGoodsList(1);
        if (!active()) return 0;
        const entry = fertilizerEntry(list, type);
        if (!entry) return 0;
        const balance = ledger.walletBalance(1002);
        if (!balance.known) return 0;
        const price = BigInt(entry.price.amountDec);
        const funds = BigInt(balance.amount);
        if (budget.left === undefined || funds < budget.left) budget.left = funds;
        const affordable = budget.left / price;
        if (affordable <= 0n) {
          buyPausedNoGoldDateKey = getDateKey();
          return 0;
        }
        const remaining = entry.limit.present ? Number(entry.limit.remainingDec) : BUY_PER_ROUND;
        const count = Math.min(BUY_PER_ROUND, targetCount - totalBought, remaining, Number(affordable));
        if (!Number.isSafeInteger(count) || count <= 0 || !active()) return 0;
        await placeMallOrder(owner, entry, count, quoteCrypto.randomUUID());
        budget.left -= price * BigInt(count);
        return count;
      });
      if (!bought) break;
      totalBought += bought;
      if (totalBought < targetCount && active() && budget.left > 0n) await sleep(300);
    } catch (error) {
      if (['COMMERCE_UNKNOWN', 'COMMERCE_PENDING'].includes(error?.code)) budget.hold = true;
      if (owner.valid()) log('商城', budget.hold ? '化肥补购等待核对回执' : '化肥补购已暂缓', {
        module: 'warehouse', event: '购买化肥', result: 'deferred', type,
      });
      break;
    }
  }
  return totalBought;
}

/**
 * 自动购买有机化肥（带冷却检查）
 */
async function autoBuyOrganicFertilizer(force = false) {
  const now = Date.now();
  if (!force && now - lastBuyAt < BUY_COOLDOWN_MS) return 0;

  lastBuyAt = now;

  try {
    const bought = await autoBuyOrganicFertilizerViaMall();
    if (bought > 0) {
      buyDoneDateKey = getDateKey();
      buyLastSuccessAt = Date.now();
      log('商城', `自动购买有机化肥 x${bought}`, {
        module: 'warehouse', event: '购买化肥', result: 'ok', count: bought,
      });
    }
    return bought;
  } catch {
    return 0;
  }
}

/**
 * 自动购买化肥（带冷却检查，通用版）
 */
async function autoBuyFertilizer(force = false, type = 'organic', targetCount = 0, options = {}) {
  if (isAutomaticMallPaused(options)) return 0;
  const now = Date.now();
  if (!force && now - lastBuyAt < BUY_COOLDOWN_MS) return 0;

  lastBuyAt = now;

  try {
    const bought = await autoBuyFertilizerViaMall(type, targetCount, options);
    if (bought > 0) {
      buyDoneDateKey = getDateKey();
      buyLastSuccessAt = Date.now();
      const label = type === 'normal' ? '无机化肥' : '有机化肥';
      log('商城', `自动购买${label} x${bought}`, {
        module: 'warehouse', event: '购买化肥', result: 'ok', count: bought, type,
      });
    }
    return bought;
  } catch {
    return 0;
  }
}

// ---- 免费礼包 ----

// Callers hold the account commerce lock and pass a freshly parsed quote.
async function placeMallOrder(owner, entry, count, operationId, options = {}) {
  const ledger = require('./commerce-ledger');
  const { fail } = ledger;
  const beanWallet = !entry?.isFree && entry?.price?.currencyId === 1005
    ? { goldBean: await ledger.readGoldBean(owner) } : undefined;
  const now = Date.now();
  if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
  if (!entry?.catalogMapped || !entry.enabled || entry.expired || entry.invalidReason
    || (entry.endTime > 0 && now / 1000 >= entry.endTime)) throw fail('商品已变化或不在开放时间，请刷新', 'COMMERCE_STALE');
  if (entry.isFree && entry.channel === 'ad' && entry.adOnly)
    throw fail('请在游戏内观看广告并领取', 'COMMERCE_AD_REQUIRED');
  const unlimited = !entry.limit.present && entry.catalogRestricted === null;
  if (!unlimited && (!entry.limit.present || entry.limit.remainingDec === null)) throw fail('缺少限购额度', 'COMMERCE_LIMIT');
  if (!unlimited && BigInt(entry.limit.remainingDec) < BigInt(count)) throw fail('剩余限购数量不足', 'COMMERCE_LIMIT');
  if (!entry.isFree) ledger.requireAffordable(entry.price.currencyId, entry.price.amountDec, count, beanWallet);
  const day = dailyGift(entry) ? giftDay(now) : '';
  if (day && day !== giftDay(now + 30000)) throw fail('即将刷新今日额度，请稍后重试', 'COMMERCE_PAUSED');
  if (options.day && (options.day !== day || isAutomaticMallPaused({ automatic: true }))) {
    throw fail('领取时段已变化，请重新读取', 'COMMERCE_PAUSED');
  }
  const goodsId = String(entry.goodsId);
  return ledger.guardedWrite(owner, [`mall:${goodsId}`], { goodsId, count: String(count), quote: entry.quoteFingerprint }, operationId,
    () => purchaseMallGoods(goodsId, count),
    reply => owner.valid() && matchesReceipt(entry, count, reply, parseMallItemsExact),
    () => { invalidateMallPanelCatalog(); require('./warehouse').invalidatePanelBagCache(); },
    { mallOrder: true, mallGiftDay: day, adGift: entry.channel === 'ad' });
}

async function collectDailyGifts(owner, day) {
  const ledger = require('./commerce-ledger');
  const list = await getMallGoodsList(1);
  if (!owner.valid() || !list.length || giftDay() !== day) return { complete: false, claimed: 0 };
  verifyDistinctGoods(list);
  // A partial catalogue (only paid, campaign or share offers) does not prove
  // that today's gifts have been collected. Let the ordinary cooldown retry.
  const gifts = list.map(buildMallGoodsPanelEntry).filter(entry => entry?.isFree && !entry.expired
    && entry.channel !== 'share' && entry.catalogRestricted?.type !== 4);
  if (!gifts.length) return { complete: false, claimed: 0 };
  let claimed = 0;
  let manual = 0;
  let confirmed = 0;
  let complete = true;
  for (const entry of gifts) {
    if (!owner.valid() || isAutomaticMallPaused({ automatic: true }) || giftDay() !== day) {
      return { complete: false, claimed };
    }
    if (!dailyGift(entry) || !entry.enabled) { complete = false; continue; }
    const state = claimState(entry, ledger.readJournal(owner.account), day);
    if (state === 'claimed') {
      if (!entry.adOnly) confirmed++;
      continue;
    }
    // An explicit ad-only offer or a confirmed refusal needs a player.
    // An unanswered order still needs a receipt, never assume it was refused.
    if (state === 'requiresAd') { manual++; continue; }
    if (state !== 'available') { complete = false; continue; }
    try {
      await placeMallOrder(owner, entry, 1, quoteCrypto.randomUUID(), { day });
      claimed++;
    } catch (error) {
      if (entry.channel === 'ad' && error?.code === 'COMMERCE_REJECTED') {
        manual++;
        continue;
      }
      complete = false;
      if (owner.valid()) {
        const reason = error?.code === 'COMMERCE_REJECTED' ? error.message
          : error?.code === 'COMMERCE_UNKNOWN' ? '回执不完整，等待核对今日额度' : '本轮暂缓';
        log('商城', `${entry.name} · ${reason}`, {
          module: 'task', event: FREE_GIFTS_DAILY_KEY, result: 'deferred', goodsId: entry.goodsId,
        });
      }
    }
  }
  // Seeing only a manual offer cannot prove a missing regular gift was collected.
  const manualOnly = manual === gifts.length;
  return { complete: complete && claimed + confirmed > 0, claimed, manual, manualOnly };
}

async function buyFreeGifts(force = false) {
  const now = Date.now();
  const day = giftDay(now);
  if (isAutomaticMallPaused({ automatic: true })) return 0;
  if (!force && (day === freeGiftDoneDateKey || (giftDay(freeGiftLastCheckAt) === day
    && now >= freeGiftLastCheckAt && now - freeGiftLastCheckAt < BUY_COOLDOWN_MS))) return 0;
  const ledger = require('./commerce-ledger');
  if (ledger.isCommerceBusy()) return 0;
  try {
    const owner = ledger.ownership();
    freeGiftLastCheckAt = now;
    freeGiftDoneDateKey = '';
    const { claimed, complete, manual, manualOnly } = await ledger.exclusive(() => collectDailyGifts(owner, day));
    if (!owner.valid() || day !== giftDay()) return 0;
    if (manual !== undefined) {
      if (manual && manualGift?.day !== day) {
        log('商城', '广告礼包需在游戏内观看广告并领取', {
          module: 'task', event: FREE_GIFTS_DAILY_KEY, result: 'manual', count: manual,
        });
      }
      manualGift = manual ? { day, only: manualOnly } : null;
    }
    if (complete) freeGiftDoneDateKey = day;
    if (claimed > 0) {
      freeGiftLastAt = Date.now();
      log('商城', `已领取免费礼包 × ${claimed}`, {
        module: 'task', event: FREE_GIFTS_DAILY_KEY, result: 'ok', count: claimed,
      });
    }
    return claimed;
  } catch {
    log('商城', '免费礼包读取暂缓，下轮重新核对', {
      module: 'task', event: FREE_GIFTS_DAILY_KEY, result: 'deferred',
    });
    return 0;
  }
}

// ---- 按阈值补货 ----

/**
 * 根据化肥容器剩余时间阈值自动补货
 */
async function checkAndBuyFertilizerByThreshold(type, count, thresholdHours) {
  const { getBag, getBagItems, getContainerHoursFromBagItems } = require('./warehouse');

  if (count <= 0 || thresholdHours <= 0) {
    return { bought: 0, message: '参数无效' };
  }

  try {
    const bag = await getBag();
    const items = getBagItems(bag);
    const hours = getContainerHoursFromBagItems(items);
    const currentHours = type === 'normal' ? hours.normal : hours.organic;
    const label = type === 'normal' ? '无机化肥' : '有机化肥';

    log('商城', `检测${label}容器: 剩余 ${currentHours.toFixed(1)} 小时，阈值 ${thresholdHours} 小时`, {
      module: 'mall', event: 'check_fertilizer', type, currentHours, thresholdHours,
    });

    if (currentHours < thresholdHours) {
      const bought = await autoBuyFertilizer(true, type, count);
      return { bought, currentHours, thresholdHours, needed: true };
    }

    return { bought: 0, currentHours, thresholdHours, needed: false };
  } catch (err) {
    log('商城', `检测化肥容器失败: ${err.message}`, {
      module: 'mall', event: 'check_fertilizer', result: 'error', error: err.message,
    });
    return { bought: 0, error: err.message };
  }
}

/**
 * 同时检查并补充两种化肥
 */
async function checkAndBuyFertilizerBoth(options = {}) {
  const { getBag, getBagItems, getContainerHoursFromBagItems } = require('./warehouse');

  const {
    buyOrganic = false,
    buyNormal = false,
    organicCount = 0,
    organicThresholdHours = 0,
    normalCount = 0,
    normalThresholdHours = 0,
  } = options || {};

  const result = { organicBought: 0, normalBought: 0, organicCurrentHours: 0, normalCurrentHours: 0 };

  if (!buyOrganic && !buyNormal || isAutomaticMallPaused(options)) return result;

  try {
    const walletGuard = { owner: require('./commerce-ledger').ownership() };
    const bag = await getBag();
    const items = getBagItems(bag);
    const hours = getContainerHoursFromBagItems(items);

    result.organicCurrentHours = hours.organic;
    result.normalCurrentHours = hours.normal;
    if (!walletGuard.owner.valid() || isAutomaticMallPaused(options)) return result;

    // 有机化肥
    if (buyOrganic && organicCount > 0 && organicThresholdHours > 0) {
      log('商城', `检测有机化肥容器: 剩余 ${hours.organic.toFixed(1)} 小时，阈值 ${organicThresholdHours} 小时`, {
        module: 'mall', event: 'check_fertilizer_organic', currentHours: hours.organic, thresholdHours: organicThresholdHours,
      });

      if (hours.organic < organicThresholdHours) {
        result.organicBought = await autoBuyFertilizer(true, 'organic', organicCount, { ...options, walletGuard });
      }
    }

    // 两次购买之间随机间隔 1~3 秒
    if (buyOrganic && buyNormal && result.organicBought > 0) {
      const delay = 1000 + Math.random() * 2000;
      await sleep(delay);
    }

    if (walletGuard.hold || !walletGuard.owner.valid() || isAutomaticMallPaused(options)) return result;
    // 无机化肥
    if (buyNormal && normalCount > 0 && normalThresholdHours > 0) {
      log('商城', `检测无机化肥容器: 剩余 ${hours.normal.toFixed(1)} 小时，阈值 ${normalThresholdHours} 小时`, {
        module: 'mall', event: 'check_fertilizer_normal', currentHours: hours.normal, thresholdHours: normalThresholdHours,
      });

      if (hours.normal < normalThresholdHours) {
        result.normalBought = await autoBuyFertilizer(true, 'normal', normalCount, { ...options, walletGuard });
      }
    }

    return result;
  } catch (err) {
    log('商城', `检测化肥容器失败: ${err.message}`, {
      module: 'mall', event: 'check_fertilizer', result: 'error', error: err.message,
    });
    return { ...result, error: err.message };
  }
}

// ---- 导出 ----

module.exports = {
  autoBuyOrganicFertilizer,
  autoBuyFertilizer,
  checkAndBuyFertilizerByThreshold,
  checkAndBuyFertilizerBoth,
  buyFreeGifts,
  getMallGoodsList,
  purchaseMallGoods,
  placeMallOrder,
  parseMallPriceValue,
  parseMallPriceInfo,
  parseMallLimitInfo,
  parseMallItemIds,
  parseMallPriceExact,
  parseMallLimitExact,
  parseMallItemsExact,
  getRegularShopForPanel,
  readCachedSeedShopForAnalytics,
  invalidateRegularShopPanels,
  assertMallPurchaseArgs,
  getMallCatalogForPanel,
  invalidateMallPanelCatalog,
  loadMallCatalog,
  mallSlotForGoods,
  buildMallGoodsPanelEntry,
  buildMallQuote,
  mallQuoteFingerprint,
  MALL_PANEL_MAX_COUNT_PER_ORDER,

  getFertilizerBuyDailyState: () => ({
    key: 'fertilizer_buy',
    doneToday: buyDoneDateKey === getDateKey(),
    pausedNoGoldToday: buyPausedNoGoldDateKey === getDateKey(),
    lastSuccessAt: buyLastSuccessAt,
  }),

  getFreeGiftDailyState: () => ({
    key: FREE_GIFTS_DAILY_KEY,
    doneToday: freeGiftDoneDateKey === giftDay(),
    adRequired: manualGift?.day === giftDay(),
    adManualOnly: manualGift?.day === giftDay() && manualGift.only,
    lastCheckAt: freeGiftLastCheckAt,
    lastClaimAt: freeGiftLastAt,
  }),
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState } = require('./business-state');
  // panelCatalog* 为 2026-11-02 新增字段：旧 8a 检查点缺省走 optionalKeys 懒迁移
  //（恢复为空缓存，下一次面板读取重新拉取），不新增业务域、不影响 32 域总数。
  registerDataState('services/mall.js', () => ({ lastBuyAt, buyDoneDateKey, buyLastSuccessAt, buyPausedNoGoldDateKey, freeGiftDoneDateKey, freeGiftLastAt, freeGiftLastCheckAt, manualGift, ...capturePanelCaches() }), value => {
      lastBuyAt = value.lastBuyAt;
      buyDoneDateKey = value.buyDoneDateKey;
      buyLastSuccessAt = value.buyLastSuccessAt;
      buyPausedNoGoldDateKey = value.buyPausedNoGoldDateKey;
      freeGiftDoneDateKey = value.freeGiftDoneDateKey;
      freeGiftLastAt = value.freeGiftLastAt;
      freeGiftLastCheckAt = value.freeGiftLastCheckAt;
      manualGift = value.manualGift ?? null;
      shops.restore(value.regularPanelCache);
      mallCatalog.restore({ catalog: {
        value: value.panelCatalogCache ?? null,
        until: value.panelCatalogCache ? Number(value.panelCatalogCacheAt || 0) + MALL_PANEL_CACHE_MS : 0,
        retryAfter: value.panelCatalogRetryAfter ?? 0,
      } });
  }, { optionalKeys: ['panelCatalogCache', 'panelCatalogCacheAt', 'panelCatalogRetryAfter', 'regularPanelCache', 'manualGift'], idle: () => mallCatalog.idle() && shops.idle() });
}
