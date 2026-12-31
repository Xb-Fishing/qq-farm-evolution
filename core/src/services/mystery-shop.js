
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getActiveMysteryShop = require('./business-state').wrapBusinessFunction('services/mystery-shop.js:getActiveMysteryShop', getActiveMysteryShop);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getMysteryShopForPanel = require('./business-state').wrapBusinessFunction('services/mystery-shop.js:getMysteryShopForPanel', getMysteryShopForPanel);
  // eslint-disable-next-line no-func-assign -- Track the quote read and the resulting action together.
  confirmMysteryShop = require('./business-state').wrapBusinessFunction('services/mystery-shop.js:confirmMysteryShop', confirmMysteryShop);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  buyMysteryShopGoods = require('./business-state').wrapBusinessFunction('services/mystery-shop.js:buyMysteryShopGoods', buyMysteryShopGoods);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  abandonMysteryShop = require('./business-state').wrapBusinessFunction('services/mystery-shop.js:abandonMysteryShop', abandonMysteryShop);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkAndAutoBuyMysteryShop = require('./business-state').wrapBusinessFunction('services/mystery-shop.js:checkAndAutoBuyMysteryShop', checkAndAutoBuyMysteryShop);
}
const { getItemById, getItemImageById } = require('../config/gameConfig');
const { sendMsgAsync } = require('../utils/network');
const { types } = require('../utils/proto');
const { toNum, log, logWarn } = require('../utils/utils');
const { getAutomation } = require('../models/store');
const { getGameRequestDeferral } = require('../utils/game-request-deferral');
const { ownership } = require('./commerce-ledger');
const { createFeatureJournal, fingerprint } = require('./feature-journal');
const { mysteryQuote } = require('./mystery-quote');

const SERVICE = 'gamepb.mysteryshoppb.MysteryShopService';
const CURRENCY_NAMES = {
  1001: '金币',
  1002: '点券',
  1005: '金豆豆',
};

// 商人可能在登录完成后才出现，不能只依赖登录时的一次检查。
// 十分钟一次的只读查询可确保限时商品进入自动购买流程，同时避免过于频繁地请求。
const AUTO_BUY_CHECK_INTERVAL_MS = 10 * 60 * 1000;

// 固定间隔是机器指纹：均匀打散 ±25%，均值仍为 10 分钟（防封巡检 2026-08-23）
function nextAutoBuyCheckDelayMs() {
  const spread = Math.floor(AUTO_BUY_CHECK_INTERVAL_MS * 0.25);
  return AUTO_BUY_CHECK_INTERVAL_MS - spread + Math.floor(Math.random() * (spread * 2 + 1));
}

function normalizeNPC(reply) {
  const npc = reply?.npc;
  const itemId = toNum(npc?.item_id);
  const itemInfo = getItemById(itemId);
  const endTime = toNum(reply?.end_time);
  const purchased = !!npc?.purchased;

  return {
    active: !!reply?.active && !purchased && (!endTime || endTime * 1000 > Date.now()),
    npcId: toNum(npc?.npc_id),
    itemId,
    itemType: toNum(npc?.item_type),
    itemName: itemInfo?.name || `物品${itemId}`,
    itemImage: getItemImageById(itemId),
    itemCount: toNum(npc?.item_count),
    currencyId: toNum(npc?.currency_id),
    currencyName: CURRENCY_NAMES[toNum(npc?.currency_id)] || `货币${toNum(npc?.currency_id)}`,
    price: toNum(npc?.price),
    originalPrice: toNum(npc?.original_price),
    discount: toNum(npc?.discount),
    purchased,
    startTime: toNum(reply?.start_time),
    endTime,
  };
}

async function getActiveMysteryShop() {
  const request = types.GetActiveMysteryNPCRequest.encode(
    types.GetActiveMysteryNPCRequest.create({})
  ).finish();
  const { body } = await sendMsgAsync(SERVICE, 'GetActiveNPC', request);
  return normalizeNPC(types.GetActiveMysteryNPCReply.decode(body));
}

// ---- 面板神秘商人读取缓存（下游刷新不穿透腾讯上游，2026-10-03） ----
// 面板横幅 3 小时固定刷新、商城页挂载与账号切换每次都拉 /api/shop/mystery，
// 无缓存时每次直发 MysteryShopService.GetActiveNPC（固定间隔直发属机器指纹）。
// 语义与 warehouse.getBagForPanel 相同：60s 成功缓存 + 在途合并 + 60s 失败
// 冷却；Buy/Abandon 成功返回后在服务内部失效——面板手动购买与自动购买共用
// 这两个写函数，自动买成交后面板缓存同样失效，一处覆盖全部调用方。只供
// 面板读路径使用；自动购买 checkAndAutoBuyMysteryShop 仍走无缓存的
// getActiveMysteryShop()（库存服务端随机、成交决策需要当前态）。
const MYSTERY_PANEL_CACHE_MS = 60 * 1000;
let panelMysteryCache = null;
let panelMysteryCacheAt = 0;
let panelMysteryInFlight = null;
let panelMysteryRetryAfter = 0;

async function getMysteryShopForPanel() {
  const now = Date.now();
  if (panelMysteryCache && now - panelMysteryCacheAt < MYSTERY_PANEL_CACHE_MS) {
    return panelMysteryCache;
  }
  if (panelMysteryInFlight) return panelMysteryInFlight;
  if (now < panelMysteryRetryAfter) {
    throw new Error('神秘商人读取冷却中，请稍后再试');
  }
  const pending = (async () => {
    try {
      const shop = await getActiveMysteryShop();
      if (panelMysteryInFlight === pending) {
        panelMysteryCache = shop;
        panelMysteryCacheAt = Date.now();
        panelMysteryRetryAfter = 0;
      }
      return shop;
    } catch (err) {
      if (panelMysteryInFlight === pending && !getGameRequestDeferral(err)) {
        panelMysteryRetryAfter = Date.now() + MYSTERY_PANEL_CACHE_MS;
      }
      throw err;
    }
  })();
  panelMysteryInFlight = pending;
  try {
    return await pending;
  } finally {
    if (panelMysteryInFlight === pending) panelMysteryInFlight = null;
  }
}

function invalidatePanelMysteryCache(resetCooldown = true) {
  panelMysteryCache = null;
  panelMysteryCacheAt = 0;
  if (resetCooldown) panelMysteryRetryAfter = 0;
  // 在途读取也解除引用：其完成体检查 inFlight === pending 失败，不会写回旧数据
  panelMysteryInFlight = null;
}

// 一场商人只能操作一次。报价可能被缓存或变更，用营业场次而非价格标识去重。
const mysteryOrders = {
  initial: () => ({ orders: [] }),
  validate: data => Array.isArray(data.orders) && data.orders.length <= 128 && data.orders.every(order =>
    /^[a-f0-9]{64}$/.test(order?.visit) && /^[a-f0-9]{64}$/.test(order.quote)
    && Number.isSafeInteger(order.endTime) && order.endTime >= 0
    && ['buy', 'abandon'].includes(order.action) && ['reserved', 'confirmed'].includes(order.status)),
};
const runMysteryOrder = createFeatureJournal('mystery', {
  rpc(action, { owner, offer, deadlineAt }) {
    // 账本落盘也会消耗时间，派发前再确认连接、营业期限和授权。
    const allowed = deadlineAt == null ? autoPurchaseAllowed(offer) : Date.now() < deadlineAt;
    if (!allowed || !owner.valid() || !mysteryQuote(offer)) {
      throw Object.assign(new Error('本次操作尚未发送'), { isLocalRequestRejection: true });
    }
    return action === 'buy' ? buyMysteryShopGoods(offer.npcId, offer) : abandonMysteryShop();
  },
});

function submitMysteryOrder(action, offer, owner, deadlineAt) {
  const visit = fingerprint([offer.npcId, offer.startTime, offer.endTime]);
  return runMysteryOrder(mysteryOrders, async ({ record, save, write, owner: account }) => {
    if (account !== owner.account || !owner.valid()) throw new Error('账号连接已变化，请刷新后重新确认');
    const prior = record.orders.find(order => order.visit === visit);
    if (prior) {
      if (deadlineAt == null) return { skipped: true, reason: prior.status === 'confirmed' ? 'processed' : 'pending' };
      throw new Error(prior.status === 'confirmed' ? '本场神秘商人已处理，不会重复发送' : '本场神秘商人操作结果未确认，请在游戏内核对，不会重复发送');
    }
    // 只在新的营业场次到来时清理已结束的场次。没有结束时间的记录不按冷却淘汰。
    record.orders = record.orders.filter(order => !order.endTime || order.endTime > offer.startTime);
    if (record.orders.length >= 128) throw new Error('神秘商人记录已达上限，已暂停提交');
    const order = { visit, action, quote: fingerprint(mysteryQuote(offer)), endTime: offer.endTime, status: 'reserved' };
    record.orders.push(order);
    const { reply, unsent, rejected } = await write(action, { owner, offer, deadlineAt });
    if (unsent || rejected) {
      record.orders.pop();
      save();
      throw new Error(unsent ? '神秘商人操作尚未发出，请稍后刷新' : '游戏拒绝了神秘商人操作，请刷新后核对');
    }
    if (!reply) {
      invalidatePanelMysteryCache(false);
      throw new Error('神秘商人操作回执未确认，请在游戏内核对，不会重复发送');
    }
    order.status = 'confirmed';
    try { save(); } catch { logWarn('商城', '神秘商人已确认，保留原有操作记录以防重复发送'); }
    return reply;
  });
}

// 同一 Worker 的手动操作和自动检查互斥，冲突时不排队重放。
let mysteryBusy = false;
async function confirmMysteryShop(action, input, deadlineAt) {
  const expected = mysteryQuote(input);
  const checkDeadline = () => {
    if (!Number.isSafeInteger(deadlineAt) || Date.now() >= deadlineAt) throw new Error('神秘商人确认已超时，请刷新后重新确认');
  };
  checkDeadline();
  if (!expected || !['buy', 'abandon'].includes(action)) throw new Error('神秘商人报价无效，请刷新后重新确认');
  if (mysteryBusy) throw new Error('神秘商人操作处理中，请勿重复提交');
  mysteryBusy = true;
  try {
    const owner = ownership();
    // Buy 只接受 npc_id，Abandon 没有参数。写入前不能使用 60 秒面板缓存。
    const offer = await getActiveMysteryShop();
    if (!owner.valid()) throw new Error('账号连接已变化，请刷新后重新确认');
    checkDeadline();
    const actual = mysteryQuote(offer);
    if (!offer.active || !actual || Object.keys(expected).some(key => expected[key] !== actual[key])) {
      invalidatePanelMysteryCache();
      throw new Error('神秘商人或报价已变化，请刷新后重新确认');
    }
    return await submitMysteryOrder(action, offer, owner, deadlineAt);
  } finally {
    mysteryBusy = false;
  }
}

async function buyMysteryShopGoods(npcId, offer) {
  const id = toNum(npcId);
  if (id <= 0) throw new Error('无效的神秘商人 ID');

  const request = types.BuyMysteryShopRequest.encode(
    types.BuyMysteryShopRequest.create({ npc_id: id })
  ).finish();
  const { body } = await sendMsgAsync(SERVICE, 'Buy', request);
  invalidatePanelMysteryCache();
  const reply = types.BuyMysteryShopReply.decode(body);
  const result = {
    reward: {
      itemId: toNum(reply?.reward?.item_id),
      count: toNum(reply?.reward?.count),
    },
    purchased: reply?.npc?.purchased === true,
  };
  const npcFields = { npc_id: id, item_id: offer?.itemId, item_type: offer?.itemType, item_count: offer?.itemCount,
    price: offer?.price, currency_id: offer?.currencyId, original_price: offer?.originalPrice, discount: offer?.discount };
  if (!result.purchased || result.reward.itemId <= 0 || result.reward.count <= 0
      || (offer && (result.reward.itemId !== offer.itemId || result.reward.count !== offer.itemCount
        || Object.entries(npcFields).some(([key, value]) => Object.hasOwn(reply.npc, key) && toNum(reply.npc[key]) !== value)))) {
    throw new Error('神秘商人购买回执未确认，请在游戏内核对');
  }
  return result;
}

async function abandonMysteryShop() {
  const request = types.AbandonMysteryShopRequest.encode(
    types.AbandonMysteryShopRequest.create({})
  ).finish();
  const { body } = await sendMsgAsync(SERVICE, 'Abandon', request);
  invalidatePanelMysteryCache();
  types.AbandonMysteryShopReply.decode(body);
  return { abandoned: true };
}

function isCurrencyAllowed(currencyId, automation = getAutomation() || {}) {
  const keyByCurrency = {
    1001: 'mystery_shop_allow_gold',
    1002: 'mystery_shop_allow_coupon',
    1005: 'mystery_shop_allow_gold_bean',
  };
  const key = keyByCurrency[toNum(currencyId)];
  return !!key && automation[key] === true;
}

function autoPurchaseAllowed(offer) {
  const automation = getAutomation() || {};
  return automation.mystery_shop_auto_buy === true && isCurrencyAllowed(offer.currencyId, automation);
}

async function checkAndAutoBuyMysteryShop() {
  const automation = { ...getAutomation() };
  if (automation.mystery_shop_auto_buy !== true) return { skipped: true, reason: 'disabled' };
  if (mysteryBusy) return { skipped: true, reason: 'busy' };
  mysteryBusy = true;

  try {
    const owner = ownership();
    require('./automation-observability').logAutomationQuery('shop', '正在查询神秘商人商品与购买资格');
    const offer = await getActiveMysteryShop();
    if (!offer.active) {
      require('./automation-observability').logAutomationQuery('shop', '神秘商人查询完成：当前未营业');
      return { skipped: true, reason: 'inactive' };
    }
    if (!isCurrencyAllowed(offer.currencyId, automation)) {
      log('商城', `神秘商人自动购买已跳过：未允许使用${offer.currencyName}`, {
        module: 'shop', event: '神秘商人自动购买', result: 'skip', currencyId: offer.currencyId
      });
      return { skipped: true, reason: 'currency_not_allowed', offer };
    }

    if (!owner.valid() || !mysteryQuote(offer) || !autoPurchaseAllowed(offer)) {
      return { skipped: true, reason: 'changed' };
    }
    const result = await submitMysteryOrder('buy', offer, owner);
    if (result.skipped) return result;
    log('商城', `神秘商人自动购买成功：${offer.itemName} x${offer.itemCount}，花费 ${offer.price} ${offer.currencyName}`, {
      module: 'shop', event: '神秘商人自动购买', result: 'success', itemId: offer.itemId,
      count: offer.itemCount, currencyId: offer.currencyId, price: offer.price
    });
    return { ...result, offer };
  } catch (err) {
    logWarn('商城', `神秘商人自动购买检查失败: ${err.message}`, {
      module: 'shop', event: '神秘商人自动购买', result: 'error', error: err.message
    });
    return { skipped: true, reason: 'error', error: err.message };
  } finally {
    mysteryBusy = false;
  }
}

module.exports = {
  AUTO_BUY_CHECK_INTERVAL_MS,
  nextAutoBuyCheckDelayMs,
  getActiveMysteryShop,
  getMysteryShopForPanel,
  invalidatePanelMysteryCache,
  MYSTERY_PANEL_CACHE_MS,
  confirmMysteryShop,
  buyMysteryShopGoods,
  abandonMysteryShop,
  checkAndAutoBuyMysteryShop,
  isCurrencyAllowed,
  normalizeNPC,
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState } = require('./business-state');
  registerDataState('services/mystery-shop.js', () => ({ panelMysteryCache, panelMysteryCacheAt, panelMysteryRetryAfter }), value => {
      panelMysteryCache = value.panelMysteryCache;
      panelMysteryCacheAt = value.panelMysteryCacheAt;
      panelMysteryRetryAfter = value.panelMysteryRetryAfter;
  }, { idle: () => !panelMysteryInFlight && !mysteryBusy, });
}
