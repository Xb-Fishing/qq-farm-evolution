'use strict';

/**
 * 琼酿换万金（黑布林）活动 —— 2026-12-18 14:00 ~ 2026-12-25 24:00（UTC+8）
 *
 * 协议槽位沿用 QingMei 系列（2026-08「青酿换万金」同构），但新一期活动的
 * 活动 ID / 道具 / 分享参数全部不同（以 2026-12-18 抓包为准）：
 *   - 活动组 2026121700 / 日种子活动 2026121701 / 主活动（酿造）2026121702
 *   - 黑布林种子 20017（每日 grant_id=5，每日 24 个）、黑布林 40017、金豆豆 1005
 *   - operate_type：查询 7 / 领种子 4（field 103：grant_id）/ 开始酿造 14
 *     （field 112：ingredients[]）/ 继续酿造 15（field 113 空）/
 *     出售 16（field 114：settlement_mode=2，分享 1.5 倍）
 *   - 分享上报 ShareService.ReportShare：field_1=32、field_4=216
 */

const { types } = require('../utils/proto');
const { sendMsgAsync, getUserState, isConnected } = require('../utils/network');
const { toNum } = require('../utils/utils');
const { getBag, getBagItems } = require('./bag-reader');
const { getItemById, getItemImageById } = require('../config/gameConfig');
const { createModuleLogger } = require('./logger');

const activityLogger = createModuleLogger('qingmei');

const QINGMEI_GROUP_ACTIVITY_ID = 2026121700;
const QINGMEI_DAILY_ACTIVITY_ID = 2026121701;
const QINGMEI_BREW_ACTIVITY_ID = 2026121702;
const QINGMEI_SEED_ITEM_ID = 20017;
const QINGMEI_ITEM_ID = 40017;
const QINGMEI_REWARD_ITEM_ID = 1005;
const QINGMEI_DAILY_GRANT_ID = 5;
const QINGMEI_DAILY_SEED_COUNT = 24;
const QINGMEI_QUERY_OPERATE_TYPE = 7;
const QINGMEI_CLAIM_SEED_OPERATE_TYPE = 4;
const QINGMEI_START_BREW_OPERATE_TYPE = 14;
const QINGMEI_CONTINUE_BREW_OPERATE_TYPE = 15;
const QINGMEI_SETTLE_BREW_OPERATE_TYPE = 16;
const QINGMEI_SHARE_SOURCE = 32;
const QINGMEI_SHARE_SCENE = 216;
const QINGMEI_SETTLEMENT_MODE = 2;
const QINGMEI_DAILY_ALREADY_CLAIMED_CODE = 1034014;
const QINGMEI_ACTIVITY_BEGIN_SEC = 1797573600;
const QINGMEI_ACTIVITY_END_SEC = 1798214399;

// 服务端 2026-12-18 抓包确认：领取成功/重复领取（1034014）都代表今日已领取，
// 但部分账号再次查询日种子活动时 claimed 仍为 false。这里按账号 + 当天记住
// 已领取，换号或跨天自动失效。
const claimedSeedDays = new Map();

function localDateKey() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function seedClaimDayKey() {
  const gid = String(getUserState()?.gid || '0');
  return `${gid}:${localDateKey()}`;
}

function markSeedClaimedToday() {
  claimedSeedDays.set(seedClaimDayKey(), localDateKey());
}

function isSeedClaimedToday() {
  return claimedSeedDays.get(seedClaimDayKey()) === localDateKey();
}

function assertActivityConnection(action) {
  if (!isConnected()) {
    throw new Error(`${action || '琼酿换万金操作'}失败: 连接已断开，请等待自动重连后重试`);
  }
}

function itemDto(itemId, count, fallbackName = '') {
  const info = getItemById(itemId);
  return {
    itemId,
    itemCount: toNum(count),
    count: String(toNum(count)),
    itemName: info?.name || fallbackName || '',
    image: getItemImageById(itemId) || '',
  };
}

const SEED_FALLBACK_NAME = '黑布林种子';
const INGREDIENT_FALLBACK_NAME = '黑布林';

function qingmeiIngredients(bagReply) {
  return getBagItems(bagReply)
    .filter((item) => toNum(item?.id) === QINGMEI_ITEM_ID && toNum(item?.count) > 0)
    .map((item) => {
      const uid = String(item?.uid ?? item?.uid ?? '');
      const count = toNum(item?.count);
      return {
        ...itemDto(QINGMEI_ITEM_ID, count, INGREDIENT_FALLBACK_NAME),
        uid,
        itemId: QINGMEI_ITEM_ID,
        count: String(count),
        itemCount: count,
      };
    })
    .sort((a, b) => Number(BigInt(a.uid || 0) - BigInt(b.uid || 0)));
}

function bagItemBalance(bagReply, itemId) {
  return getBagItems(bagReply)
    .filter((item) => toNum(item?.id) === itemId)
    .reduce((sum, item) => sum + BigInt(toNum(item?.count) || 0), 0n)
    .toString();
}

async function operateQingmei(activityId, operateType, extra = {}) {
  assertActivityConnection('琼酿换万金操作');
  const payload = { id: activityId, cmd: operateType, ...extra };
  const request = types.ActivityOperateRequest.encode(types.ActivityOperateRequest.create(payload)).finish();
  const { body } = await sendMsgAsync('gamepb.activitypb.ActivityService', 'Operate', request);
  return types.ActivityOperateReply.decode(body);
}

function qingmeiQuoteDto(quote) {
  if (!quote) return null;
  return {
    round: toNum(quote?.round),
    unitPrice: String(toNum(quote?.unit_price)),
    totalGold: String(toNum(quote?.total_gold)),
    doubled: !!quote?.doubled,
  };
}

function qingmeiDto(reply, ingredients = null, rewardBalance = null, dailySeedOverride = null) {
  const node = reply?.group || {};
  const activity = node?.activity || {};
  const brew = node?.qingmei_brew_data || {};
  const quote = node?.qingmei_quote || reply?.qingmei_quote || null;
  const dailySeed = dailySeedOverride || node?.qingmei_daily_seed || null;
  const currentRound = toNum(brew.current_round);
  const started = toNum(brew.base_gold) > 0;
  const maxRounds = Math.max(1, toNum(brew.max_rounds) || 3);
  const quotePrices = (Array.isArray(brew.quote_prices) ? brew.quote_prices : []).map((v) => String(v));
  const quoteTotals = (Array.isArray(brew.quote_totals) ? brew.quote_totals : []).map((v) => String(v));
  const rules = String(activity?.payload || '');
  // 每日种子领取状态只认日种子活动 2026121701 的 qingmei_daily_seed.claimed，
  // 再加本进程当日已领取记忆兜底（部分账号查询回包 claimed 仍是 false）。
  const dailySeedClaimed = !!dailySeed?.claimed || isSeedClaimedToday();
  const rewardItemId = toNum(brew.reward_item_id) === 0 ? QINGMEI_REWARD_ITEM_ID : toNum(brew.reward_item_id);
  const balance = ingredients === null ? null : ingredients.reduce((sum, item) => sum + BigInt(item.count), 0n).toString();
  return {
    activityId: String(toNum(activity?.id) || QINGMEI_BREW_ACTIVITY_ID),
    dailyActivityId: String(QINGMEI_DAILY_ACTIVITY_ID),
    name: activity?.title || '琼酿换万金',
    startTime: String(toNum(activity?.start_time)),
    endTime: String(toNum(activity?.end_time)),
    rules,
    ingredient: itemDto(QINGMEI_ITEM_ID, balance || 0, INGREDIENT_FALLBACK_NAME),
    ingredients: ingredients || [],
    balance,
    balanceKnown: ingredients !== null,
    baseGold: String(toNum(brew.base_gold)),
    basePrice: String(toNum(brew.base_price)),
    rewardItem: itemDto(rewardItemId, 0),
    rewardBalance: rewardBalance === null ? null : rewardBalance,
    rewardBalanceKnown: rewardBalance !== null,
    currentRound,
    started,
    maxRounds,
    finished: !!brew.finished,
    quotePrices,
    quoteTotals,
    quote: qingmeiQuoteDto(quote),
    dailySeed: {
      claimed: dailySeedClaimed,
      grantId: dailySeed ? String(toNum(dailySeed?.grant?.grant_id) || QINGMEI_DAILY_GRANT_ID) : String(QINGMEI_DAILY_GRANT_ID),
      reward: itemDto(QINGMEI_SEED_ITEM_ID, QINGMEI_DAILY_SEED_COUNT, SEED_FALLBACK_NAME),
    },
    actions: {
      claimSeed: { enabled: !dailySeedClaimed, available: !dailySeedClaimed },
      start: { enabled: ingredients === null || ingredients.length > 0, available: ingredients === null || ingredients.length > 0 },
      continue: { enabled: currentRound < maxRounds && !brew.finished && toNum(brew.base_gold) > 0, available: currentRound < maxRounds && !brew.finished && toNum(brew.base_gold) > 0 },
      settle: { enabled: quoteTotals.length > 0 || !!brew.finished, available: quoteTotals.length > 0 || !!brew.finished },
    },
    active: Math.floor(Date.now() / 1000) >= QINGMEI_ACTIVITY_BEGIN_SEC && Math.floor(Date.now() / 1000) <= QINGMEI_ACTIVITY_END_SEC,
  };
}

async function getQingmeiActivity() {
  const reply = await operateQingmei(QINGMEI_BREW_ACTIVITY_ID, QINGMEI_QUERY_OPERATE_TYPE);
  const node = reply?.group || {};
  if (!node?.activity || toNum(node.activity.id) === 0) return null;
  let dailySeed = node?.qingmei_daily_seed || null;
  if (!dailySeed) {
    try {
      const dailyReply = await operateQingmei(QINGMEI_DAILY_ACTIVITY_ID, QINGMEI_QUERY_OPERATE_TYPE);
      dailySeed = dailyReply?.group?.qingmei_daily_seed || null;
    } catch { /* 日种子查询失败时按未领取展示；手动点击仍由服务端 1034014 兜底校验。 */ }
  }
  let ingredients = null;
  let rewardBalance = null;
  try {
    const bagReply = await getBag();
    ingredients = qingmeiIngredients(bagReply);
    rewardBalance = bagItemBalance(bagReply, QINGMEI_REWARD_ITEM_ID);
  } catch { /* 背包读取失败时按未知展示 */ }
  return qingmeiDto(reply, ingredients, rewardBalance, dailySeed);
}

async function claimQingmeiDailySeed() {
  let reply = null;
  let alreadyClaimed = false;
  try {
    reply = await operateQingmei(QINGMEI_DAILY_ACTIVITY_ID, QINGMEI_CLAIM_SEED_OPERATE_TYPE, {
      qingmei_claim_params: { grant_id: QINGMEI_DAILY_GRANT_ID },
    });
  } catch (error) {
    const code = toNum(error?.serverErrorCode);
    const message = String(error?.message || '');
    if (code === QINGMEI_DAILY_ALREADY_CLAIMED_CODE || message.includes(String(QINGMEI_DAILY_ALREADY_CLAIMED_CODE))) {
      alreadyClaimed = true;
    } else {
      throw error;
    }
  }
  markSeedClaimedToday();
  const rewards = (Array.isArray(reply?.rewards) ? reply.rewards : []).map((item) => itemDto(toNum(item?.id), toNum(item?.count)));
  activityLogger.info(alreadyClaimed ? '琼酿换万金：今日黑布林种子已领取' : '琼酿换万金：黑布林种子领取成功', {
    event: 'qingmei_seed_claim', rewards: rewards.length, alreadyClaimed,
  });
  return {
    rewards,
    message: alreadyClaimed ? '今日黑布林种子已经领取，无需重复领取' : '黑布林种子领取成功',
    snapshot: await getQingmeiActivity().catch(() => null),
  };
}

function parseQingmeiBrewInput(input) {
  const entries = Array.isArray(input) ? input : (Array.isArray(input?.ingredients) ? input.ingredients : null);
  if (!entries || entries.length === 0) throw new Error('至少选择一组黑布林');
  const seen = new Set();
  return entries.map((entry) => {
    const uid = String(entry?.uid ?? '').trim();
    const count = toNum(entry?.count);
    if (!uid || !/^\d+$/.test(uid)) throw new Error('黑布林 UID 无效');
    if (seen.has(uid)) throw new Error(`黑布林 UID ${uid} 重复`);
    seen.add(uid);
    if (!Number.isFinite(count) || count <= 0) throw new Error('黑布林数量无效');
    return { uid, count };
  });
}

async function startQingmeiBrew(input) {
  const ingredients = parseQingmeiBrewInput(input);
  const reply = await operateQingmei(QINGMEI_BREW_ACTIVITY_ID, QINGMEI_START_BREW_OPERATE_TYPE, {
    qingmei_wine_start: { items: ingredients.map((item) => ({ id: item.uid, count: item.count })) },
  });
  const totalCount = ingredients.reduce((sum, item) => sum + BigInt(item.count), 0n).toString();
  const dto = qingmeiDto(reply);
  activityLogger.info('琼酿换万金：开始酿造', { event: 'qingmei_brew_start', totalCount, ingredients: ingredients.length });
  return {
    activity: dto,
    message: `已投入 ${totalCount} 个黑布林开始酿造紫琼酿`,
    snapshot: await getQingmeiActivity().catch(() => null),
  };
}

async function continueQingmeiBrew() {
  const reply = await operateQingmei(QINGMEI_BREW_ACTIVITY_ID, QINGMEI_CONTINUE_BREW_OPERATE_TYPE, { qingmei_wine_brew: {} });
  const quote = qingmeiQuoteDto(reply?.qingmei_quote);
  activityLogger.info('琼酿换万金：继续酿造', { event: 'qingmei_brew_continue', round: quote?.round });
  return {
    quote,
    message: quote
      ? `第 ${quote.round} 轮报价：${quote.totalGold} 金豆豆${quote.doubled ? '（暴击）' : ''}`
      : '酿造进度已更新',
    snapshot: await getQingmeiActivity().catch(() => null),
  };
}

async function reportQingmeiShare() {
  const request = types.ReportShareRequest.encode(types.ReportShareRequest.create({
    field_1: QINGMEI_SHARE_SOURCE,
    field_4: QINGMEI_SHARE_SCENE,
  })).finish();
  await sendMsgAsync('gamepb.sharepb.ShareService', 'ReportShare', request);
}

async function settleQingmeiBrew() {
  await reportQingmeiShare();
  const reply = await operateQingmei(QINGMEI_BREW_ACTIVITY_ID, QINGMEI_SETTLE_BREW_OPERATE_TYPE, {
    qingmei_wine_sell: { multiple: QINGMEI_SETTLEMENT_MODE },
  });
  const settlement = reply?.qingmei_settlement || null;
  const settlementReward = settlement?.reward
    ? [itemDto(toNum(settlement.reward?.id), toNum(settlement.reward?.count))]
    : [];
  const rewards = settlementReward.length > 0
    ? settlementReward
    : (Array.isArray(reply?.rewards) ? reply.rewards : []).map((item) => itemDto(toNum(item?.id), toNum(item?.count)));
  const totalGold = settlement ? String(toNum(settlement.total_gold)) : '0';
  activityLogger.info('琼酿换万金：出售结算', { event: 'qingmei_brew_settle', totalGold });
  return {
    rewards,
    settlement: settlement
      ? { mode: toNum(settlement.settlement_mode), totalGold }
      : { mode: QINGMEI_SETTLEMENT_MODE, totalGold: '0' },
    message: settlement
      ? `分享出售成功（1.5倍），获得 ${totalGold} 金豆豆`
      : '紫琼酿已按分享奖励出售（1.5倍）',
    snapshot: await getQingmeiActivity().catch(() => null),
  };
}

module.exports = {
  QINGMEI_GROUP_ACTIVITY_ID,
  QINGMEI_DAILY_ACTIVITY_ID,
  QINGMEI_BREW_ACTIVITY_ID,
  QINGMEI_SEED_ITEM_ID,
  QINGMEI_ITEM_ID,
  QINGMEI_REWARD_ITEM_ID,
  QINGMEI_DAILY_GRANT_ID,
  QINGMEI_DAILY_SEED_COUNT,
  QINGMEI_SHARE_SOURCE,
  QINGMEI_SHARE_SCENE,
  QINGMEI_ACTIVITY_BEGIN_SEC,
  QINGMEI_ACTIVITY_END_SEC,
  getQingmeiActivity,
  claimQingmeiDailySeed,
  startQingmeiBrew,
  continueQingmeiBrew,
  settleQingmeiBrew,
};
