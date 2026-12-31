'use strict';

const policyTools = require('./ranch-policy');
const { getGameRequestDeferral } = require('../utils/game-request-deferral');

const AUTOMATION_LABELS = { activateLab: '自动启用培育所', research: '自动培育闪耀幼崽', displayShine: '自动放置闪耀装扮', harvest: '自动收获', produce: '自动生产', clean: '自动清理', claimTasks: '自动领取任务奖励',
  exchange: '自动兑换集市商品', addGrass: '自动补草', place: '自动放养', buy: '自动购买', sell: '自动出售产物',
  claimAlbum: '自动领取五色图鉴等级奖励', claimShineGift: '自动收获闪耀礼包', claimMallGift: '自动领取牧场每日礼包',
  feedCan: '自动加速动物', fillCan: '自动补充罐头桶',
  upgrade: '自动开始设施升级', completeUpgrade: '自动完成设施升级',
  placeMosquito: '自动在指定好友牧场放蚊子',
  stealFriend: '自动偷取好友牧场产物', cleanFriend: '自动帮好友清理牧场' };
const automaticLabel = slot => slot?.cans ? '罐头加速' : slot?.key === 'eggSale' ? '自动出售鸡蛋（任务）' : AUTOMATION_LABELS[slot?.action];
const AUTO_STATUS = {
  shine_shelf: '先收取空位上的货架产物，保留闪耀幼崽和空位',
  shine_priority: '优先放养已有闪耀幼崽', shine_no_cub: '暂无可放养的闪耀幼崽', shine_full: '等窝舍腾出空位再放养',
  album_locked: '牧场 26 级开放五色图鉴', album_collected: '当前图鉴等级奖励已领完', album_levels_unavailable: '图鉴与等级明细不一致，本轮保留奖励',
  shine_locked: '牧场 26 级并启用培育所后开放', shine_slots: '装扮位已满或展示数据不可用', shine_no_decor: '暂无匹配的装扮',
  shine_complete: '四个闪耀品种已集齐，不再重复培育',
  shine_collection_unavailable: '装扮或在养清单不完整，保留培育材料',
  shine_refresh: '下一轮读取培育次数', shine_quota: '可用次数已用完，等次数刷新', shine_budget: '可用材料或剩余额度不足',
  can_no_target: '指定栏舍和阶段暂无可用此类罐头的动物', can_unavailable: '罐头库存或动物阶段未确认',
  can_limit: '剩余加速额度不足', can_balance: '扣除保留时长后罐头余额不足',
  can_fill_limit: '今日补罐次数已用完', can_inventory: '保留后没有能一次补足缺口的库存罐头',
  can_pending: '等待核对上次罐头操作，其他任务继续',
  mosquito_limit: '今日放蚊子额度已用完', mosquito_pending: '上次放蚊子结果未确认，暂停捣乱',
  full: '栏舍已满', no_facility: '没有可用设施', facility_inactive: '栏舍尚未启用，已保留补栏设置',
  facility_unconfirmed: '设施或空位未确认',
  market_closed: '集市未开放或轮次变化', market_no_offer: '本轮没有符合兑换条件、折扣、限购及余额设置的未兑换商品',
  upgrade_limit: '今日升级金券额度已用完',
  upgrade_target_reached: '设施已达到目标等级', upgrade_unavailable: '当前升级条件未确认或不满足',
  upgrade_in_progress: '设施正在升级，等待完成时间', upgrade_held: '等待核对该设施的原升级阶段',
  no_inventory: '没有可放养的库存幼崽', inventory_covers_vacancy: '现有库存已覆盖空位',
  inventory_reserve: '购买后仍达不到可放养的库存量', place_daily_limit: '今日放养额度已用完',
  buy_daily_limit: '今日购买额度不足', insufficient_balance: '可用余额不足', shop_limit: '商品达到限购',
  no_product: '没有适配且可购买的商品', shop_unconfirmed: '商店货架未确认', pack_exceeds_vacancy: '商品整组数量超过可补空位',
  no_grass: '可用牧草不足', grass_daily_limit: '今日补草额度已用完',
  no_animals: '暂未放养动物', grass_sufficient: '牧草机已满或余量高于补草阈值',
  grass_pack_exceeds_deficit: '商品整包数量超过牧草缺口',
  farm_priority: '等待到点收获或抢收结束', request_budget: '本轮请求预算不足', scene_recovery: '等待农场场景恢复',
  shop_unavailable: '牧场未提供所需商店', read_failed: '本轮状态查询失败',
  no_sellable_eggs: '缺少已确认售价的未锁定鸡蛋',
  no_sellable_products: '没有可出售的剩余产物',
  no_ranch_friends: '当前没有可巡查的好友',
  no_friend_targets: '本次巡查没有可操作目标',
  friend_unavailable: '该好友的牧场尚未开放或无法访问',
  friend_quiet: '好友静默时段',
  manual_review: '等待手动确认',
  result_unconfirmed: '程序正在核验上一笔牧场操作',
  scene_busy: '场景正在处理其他操作',
  mall_gift_claimed: '牧场每日礼包已领取', mall_gift_unavailable: '今日暂不可领取牧场礼包',
  mall_gift_unconfirmed: '商城未返回完整的免费领取条件，稍后自动复查',
};
const READ_STAGES = { scene: '场景切换', scene_data: '场景数据', cells: '地块', facilityDetail: '设施详情', bag: '背包',
  ranchBook: '牧场图鉴', albumLevels: '图鉴等级奖励',
  ranchMarket: '牧场集市', shopProfiles: '商店目录', shop: '商店', mallGift: '牧场每日礼包', tasks: '任务', reportTaskProgress: '任务进度上报', state: '状态整理', friendRoster: '好友名单',
  enterFriend: '进入好友牧场', friendDetail: '好友牧场详情', leaveFriend: '离开好友牧场' };
const readStage = failure => Object.hasOwn(READ_STAGES, failure?.ranchStage) ? failure.ranchStage : 'unknown';
const readKind = failure => ['encode', 'request', 'decode', 'normalize'].includes(failure?.ranchFailureKind) ? failure.ranchFailureKind : 'unknown';
const AUTOMATION_RESULT_LABELS = { confirmed: '已确认', reconciled: '已自动核验', partial: '部分确认，程序将自动复查',
  unknown: '回执未确认，程序将自动复查', not_sent: '请求未发出', rejected: '请求已拒绝', error: '操作预检失败' };

// 不传播上游消息。分类只依据明确的本地代码或业务标志，未知错误保留未知。
const failureLabels = { business: '服务端拒绝', budget: '请求额度不足', paused: '本地暂停',
  connection: '连接发生变化', timeout: '请求超时', local: '本地未发出' };

function categoryOf(failure) {
  if (failure?.isServerBusinessError === true || failure?.business === true) return 'business';
  if (getGameRequestDeferral(failure)) return 'paused';
  if (['LOCAL_REQUEST_TIMEOUT', 'SESSION_REQUEST_TIMEOUT', 'ETIMEDOUT'].includes(failure?.code)) return 'timeout';
  if (['LOCAL_CONNECTION_CHANGED', 'SESSION_CONNECTION_CHANGED', 'SESSION_EPOCH_RETIRED', 'RANCH_SESSION_CHANGED', 'RANCH_OFFLINE'].includes(failure?.code)) return 'connection';
  if (failure?.isGovernedRejection === true || failure?.code === 'RANCH_BUDGET_BUSY') return 'budget';
  if (failure?.isLocalRequestRejection === true) return 'local';
  return 'unknown';
}

function readFailure(failure) {
  const failureCategory = categoryOf(failure);
  const code = failure?.serverErrorCode;
  return { failureStage: readStage(failure), failureKind: readKind(failure), failureCategory,
    ...(failureCategory === 'business' && Number.isSafeInteger(code) && { serverErrorCode: code }) };
}

function readMessage({ failureStage, failureCategory }) {
  const area = READ_STAGES[failureStage] || '读取';
  const label = failureLabels[failureCategory];
  return label ? `${area} · ${label}` : `${area}失败`;
}

function automationLog(message, meta, warn = false) {
  try {
    const { log, logWarn } = require('../utils/utils');
    (warn ? logWarn : log)('牧场', message, { module: 'ranch', automationCategory: 'ranch', ...meta });
  } catch { /* Observation cannot affect an operation's result. */ }
}

function automationItemName(item) {
  const name = String(item.name).slice(0, 40);
  if (name === `物品${item.id}`) return '未命名物品';
  return policyTools.targetTypes.cubs[item.id] && !name.endsWith('幼崽') ? `${name}幼崽` : name;
}

function automationTarget({ input }, snapshot) {
  const room = snapshot.facilities.find(row => row.id === (input.ranchId || input.facilityId));
  const cub = snapshot.cubs.find(row => row.id === input.itemId);
  const product = (snapshot.market || snapshot.shop)?.goods.find(row => row.id === input.goodsId)?.reward;
  return [room?.name, cub && automationItemName(cub), product && automationItemName(product)]
    .filter(Boolean).map(name => String(name).slice(0, 42)).join(' · ');
}

function automationItems(items) {
  return (items || []).slice(0, 5).map(item => ({ name: automationItemName(item), count: String(item.count) }));
}

function logAutomationResult(context, operation, fallback = 'error') {
  if (operation?.replayed) return;
  const { action, target } = context;
  const outcome = Object.hasOwn(AUTOMATION_RESULT_LABELS, operation?.outcome) ? operation.outcome : fallback;
  const completed = operation?.completed || 0;
  const requested = operation?.requested ?? context.requested;
  const costs = automationItems(operation?.costs);
  const rewards = automationItems(operation?.rewards);
  const details = [];
  if (action === 'cleanFriend' && completed > requested) details.push(`清理 ${completed} 项`);
  else if (requested || completed) details.push(`${completed}/${requested || completed} 项`);
  const format = items => items.map(item => `${item.name}×${item.count}`).join('、');
  if (costs.length) details.push(`消耗 ${format(costs)}`);
  if (rewards.length) details.push(`获得 ${format(rewards)}`);
  if (operation?.reconciliation || operation?.shelfReview) details.push(operation.message);
  const outcomeLabel = action === 'exchange' && outcome === 'unknown' ? '回执待核对，本轮保留额度与兑换记录'
    : action === 'placeMosquito' && outcome === 'unknown' ? '结果未确认，后续正常访问时核对'
      : operation?.reconciliation && outcome === 'unknown' ? '待核账，程序将自动复查' : AUTOMATION_RESULT_LABELS[outcome];
  automationLog(`${context.label || AUTOMATION_LABELS[action]}${target ? `（${target}）` : ''}${outcomeLabel}${details.length ? ` · ${details.join(' · ')}` : ''}`,
    { event: 'ranch_automation_action', logKind: 'action', action, result: outcome, count: completed, completed, requested, target, costs, rewards,
      ...(outcome === 'not_sent' && context.saleRefusal),
      ...(operation?.stealReceipt && { receiptedShelves: operation.stealReceipt.keys.length }) },
    outcome !== 'confirmed' && outcome !== 'reconciled');
}

function createAutomationStatus({ read, save, wallNow }) {
  const reportedStatuses = new Map();
  function noteAutoStatus(slot, reason, revision, { friendName, failure } = {}) {
    if (reason && !Object.hasOwn(AUTO_STATUS, reason)) return;
    const detail = reason === 'read_failed' ? readFailure(failure) : null;
    const status = detail ? [reason, detail.failureStage, detail.failureKind, detail.failureCategory, detail.serverErrorCode].join(':')
      : reason && friendName ? [reason, friendName].join(':') : reason;
    const emptyPatrol = reason === 'no_friend_targets';
    try {
      const data = read();
      if (data.automation?.revision !== revision) return;
      const statuses = data.automationStatuses || {};
      if (statuses[slot.key] !== status) {
        if (status) statuses[slot.key] = status;
        else delete statuses[slot.key];
        data.automationStatuses = statuses;
        save(data);
      }
      const rateLimited = emptyPatrol || ['farm_priority', 'request_budget', 'scene_busy'].includes(reason);
      const reportKey = rateLimited ? `${slot.key}:${reason}` : slot.key;
      const last = reportedStatuses.get(reportKey);
      const reportStatus = rateLimited ? reason : status;
      if (reportStatus && last?.status === reportStatus && wallNow() - last.at < 600_000) return;
      if (reportStatus) reportedStatuses.set(reportKey, { status: reportStatus, at: wallNow() });
      else reportedStatuses.delete(reportKey);
    } catch { return; /* Observation must never block or corrupt automation. */ }
    if (!reason) return;
    const target = emptyPatrol ? '好友牧场巡查'
      : slot.feed ? '智能供草' : slot.type === 1 ? '窝补齐' : slot.type === 2 ? '棚补齐' : automaticLabel(slot);
    const result = ['facility_unconfirmed', 'shop_unconfirmed', 'scene_recovery', 'read_failed', 'result_unconfirmed'].includes(reason) ? 'paused' : 'skipped';
    const step = detail ? ` · ${readMessage(detail)}` : '';
    const subject = friendName ? `${target}（${friendName}）` : target;
    const disposition = emptyPatrol ? '' : '暂缓';
    automationLog(`${subject}${disposition} · ${AUTO_STATUS[reason]}${step}`,
      { event: 'ranch_automation_status', logKind: emptyPatrol ? 'query' : 'status', action: slot.cans ? 'feedCan' : slot.feed ? 'smartFeed' : slot.action || 'stock', result, reason, target,
        ...detail }, result === 'paused');
  }

  return { noteAutoStatus, resetReportedStatuses: () => reportedStatuses.clear() };
}

module.exports = { createAutomationStatus, automaticLabel, automationLog, automationTarget, logAutomationResult, readFailure, readMessage };
