'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const codec = require('./ranch-codec');
const model = require('./ranch-model');
const dailyEarnings = require('./ranch-daily-earnings');
const feedAudit = require('./ranch-feed-reconciliation');
const friends = require('./ranch-friend');
const stealAudit = require('./ranch-steal-reconciliation');
const ownAudit = require('./ranch-own-operation-review');
const social = require('./ranch-social');
const handbook = require('./ranch-handbook');
const cans = require('./ranch-task-cans');
const policyTools = require('./ranch-policy');
const { createHusbandryQueue } = require('./ranch-husbandry');
const { SUMMARY_MAX_AGE_MS, createFriendPatrol, ownDeadline, nextHarvestAt } = require('./ranch-patrol');
const { gaussianInt, stealRediscoveryDelayMs } = require('../utils/behavior');
const LOCAL_CODES = new Set(['INVALID_ARGUMENT', 'GOODS_UNAVAILABLE', 'PURCHASE_LIMIT_EXCEEDED', 'INSUFFICIENT_BALANCE']);
const error = (code, message) => Object.assign(new Error(message), { code });
const QUOTE_TTL_MS = 60000;
// Physical socket identity must survive service replacement inside one process,
// otherwise a routine service rebuild would look like a reconnect.
const socketOrigins = new WeakMap();
const EXPIRED_MESSAGE = '本次确认已到期，请重新核对数量和费用';
// Scene entry, possible AllCells fallback, view reads, and two restoration attempts.
const READ_CALLS = { animals: 5, overview: 7, tasks: 6, shop: 7, mallGift: 7 };
const MALL_GIFT_RETRY_MS = 15 * 60_000;
const MALL_GIFT_SLOT = policyTools.SLOTS.findIndex(slot => slot.key === 'mallGift');
const RECEIPT_RECHECK_MS = 30000;
// Scene entry, friend entry/detail, steal, receipt readback, friend leave, two reserved restoration calls.
const STEAL_VISIT_CALLS = 8;
const CLEAN_CHECK_LIMIT = 4;
const FRIEND_PANEL_TASK_ID = '300008';
const FRIEND_PANEL_TASK_RECHECK_MS = 30000;
const FRIEND_SLOTS = policyTools.SLOTS.flatMap((slot, index) => slot.friend ? [index] : []);
const AUTOMATION_LABELS = { harvest: '自动收获', produce: '自动生产', clean: '自动清理', claimTasks: '自动领取任务奖励',
  addGrass: '自动补草', place: '自动放养', buy: '自动购买', sell: '自动出售产物',
  claimMallGift: '自动领取牧场每日礼包',
  stealFriend: '自动偷取好友牧场产物', cleanFriend: '自动帮好友清理牧场' };
const automaticLabel = slot => slot?.key === 'eggSale' ? '自动出售鸡蛋（任务）' : AUTOMATION_LABELS[slot?.action];
const AUTO_STATUS = {
  full: '栏舍已满', no_facility: '没有可用设施', facility_inactive: '栏舍尚未启用，已保留补栏设置',
  facility_unconfirmed: '设施或空位未确认',
  no_inventory: '没有可放养的库存幼崽', inventory_covers_vacancy: '现有库存已覆盖空位',
  inventory_reserve: '购买后仍达不到可放养的库存量', place_daily_limit: '今日放养额度已用完',
  buy_daily_limit: '今日购买额度不足', insufficient_balance: '可用余额不足', shop_limit: '商品达到限购',
  no_product: '没有适配且可购买的商品', shop_unconfirmed: '商店货架未确认', pack_exceeds_vacancy: '商品整组数量超过可补空位',
  no_grass: '可用牧草不足', grass_daily_limit: '今日补草额度已用完',
  no_animals: '暂未放养动物', grass_sufficient: '牧草机还有余草，用完后再补',
  grass_pack_exceeds_deficit: '商品整包数量超过牧草缺口',
  farm_priority: '农场操作优先', request_budget: '本轮请求预算不足', scene_recovery: '等待农场场景恢复',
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
const AUTO_SCAN_REASONS = { RANCH_FARM_PRIORITY: 'farm_priority', RANCH_BUDGET_BUSY: 'request_budget',
  RANCH_SCENE_RECOVERING: 'scene_recovery', RANCH_SHOP_UNAVAILABLE: 'shop_unavailable',
  RANCH_BUSY: 'scene_busy', RANCH_FARM_BUSY: 'scene_busy' };
const READ_STAGES = { scene: '场景切换', scene_data: '场景数据', cells: '地块', facilityDetail: '设施详情', bag: '背包',
  shopProfiles: '商店目录', shop: '商店', mallGift: '牧场每日礼包', tasks: '任务', reportTaskProgress: '任务进度上报', state: '状态整理', friendRoster: '好友名单',
  enterFriend: '进入好友牧场', friendDetail: '好友牧场详情', leaveFriend: '离开好友牧场' };
const readStage = failure => Object.hasOwn(READ_STAGES, failure?.ranchStage) ? failure.ranchStage : 'unknown';
const readKind = failure => ['encode', 'request', 'decode', 'normalize'].includes(failure?.ranchFailureKind) ? failure.ranchFailureKind : 'unknown';
const AUTOMATION_NOT_SENT = new Set(['RANCH_AUTOMATION_PAUSED', 'RANCH_STATE_CHANGED', 'RANCH_QUOTE_EXPIRED',
  'RANCH_RESULT_UNCONFIRMED', 'RANCH_FARM_PRIORITY', 'RANCH_BUDGET_BUSY', 'RANCH_MANUAL_REVIEW', 'RANCH_NO_ELIGIBLE_TARGET']);
const AUTOMATION_RESULT_LABELS = { confirmed: '已确认', reconciled: '已自动核验', partial: '部分确认，程序将自动复查',
  unknown: '回执未确认，程序将自动复查', not_sent: '请求未发出', error: '操作预检失败' };
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const planIdentity = plan => digest({ action: plan.action, route: plan.route, payload: plan.payload,
  costs: plan.costItems, rewards: plan.expectedRewards, targets: plan.resultKeys || null,
  ...(plan.upgradeTarget && { upgradeTarget: plan.upgradeTarget }), ...(plan.friendOffers && { friendOffers: plan.friendOffers }),
  ...(plan.taskSale && { taskSale: plan.taskSale }),
  ...(plan.mallGiftDay && { mallGiftDay: plan.mallGiftDay, mallGiftTerms: plan.mallGiftTerms }) });
function sumItems(items = []) {
  const values = new Map();
  for (const item of items) {
    const parsed = model.itemDto(item); const count = BigInt(parsed.count);
    if (count <= 0n) continue;
    values.set(parsed.id, (values.get(parsed.id) || 0n) + count);
  }
  return [...values].sort(([a], [b]) => a.localeCompare(b)).map(([id, count]) => model.itemDto({ id, count }));
}
const sameItems = (a, b) => JSON.stringify(sumItems(a).map(({ id, count }) => ({ id, count })))
  === JSON.stringify(sumItems(b).map(({ id, count }) => ({ id, count })));

function selectRanchFriend(candidates, cursor, actions) {
  const now = Date.now();
  const needsSummary = actions.every(action => friends.actions.has(action));
  for (let offset = 0; offset < candidates.length; offset++) {
    const index = (cursor + offset) % candidates.length;
    const target = candidates[index];
    const summary = target.ranchSummary;
    const age = now - summary?.observedAt;
    if (needsSummary && !(age >= 0 && age <= SUMMARY_MAX_AGE_MS && actions.some(action =>
      action === 'stealFriend' ? summary.canSteal === true : summary.canHelp === true))) continue;
    return { target, nextCursor: (index + 1) % candidates.length };
  }
  return { target: null, nextCursor: cursor };
}

function automationLog(message, meta, warn = false) {
  try {
    const { log, logWarn } = require('../utils/utils');
    (warn ? logWarn : log)('牧场', message, { module: 'ranch', automationCategory: 'ranch', ...meta });
  } catch { /* Observation cannot affect an operation's result. */ }
}

function automationItemName(item) {
  const name = String(item.name).slice(0, 40);
  return policyTools.targetTypes.cubs[item.id] && !name.endsWith('幼崽') ? `${name}幼崽` : name;
}

function automationTarget({ input }, snapshot) {
  const room = snapshot.facilities.find(row => row.id === (input.ranchId || input.facilityId));
  const cub = snapshot.cubs.find(row => row.id === input.itemId);
  const product = snapshot.shop?.goods.find(row => row.id === input.goodsId)?.reward;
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
  automationLog(`${context.label || AUTOMATION_LABELS[action]}${target ? `（${target}）` : ''}${operation?.reconciliation && outcome === 'unknown' ? '待核账，程序将自动复查' : AUTOMATION_RESULT_LABELS[outcome]}${details.length ? ` · ${details.join(' · ')}` : ''}`,
    { event: 'ranch_automation_action', logKind: 'action', action, result: outcome, count: completed, completed, requested, target, costs, rewards,
      ...(operation?.stealReceipt && { receiptedShelves: operation.stealReceipt.keys.length }) },
    outcome !== 'confirmed' && outcome !== 'reconciled');
}

/** Intents are persisted before writes; a late response or process replacement never replays them. */
function createRanchService({ network, file, now = Date.now, quoteNow = now, canAutomate = () => false,
  getFriendTargets, canVisitFriend = () => true, wallNow = Date.now, stealDelay = () => 0,
  randomInterval = gaussianInt, rediscoveryMinutes = () => null, scheduleChanged: notifyScheduler = () => {} }) {
  const sockets = new WeakMap();
  const inFlight = new Set();
  let autoRunning = false;
  const rediscoveryDelay = () => stealRediscoveryDelayMs(randomInterval, rediscoveryMinutes());
  const patrol = createFriendPatrol({ now, wallNow, stealDelay, rediscoveryDelay });
  const husbandry = createHusbandryQueue();
  let ownStage = { at: Infinity };
  let harvest;
  let automaticRevision = 0;
  function markAutomaticChange() {
    automaticRevision = Math.max(automaticRevision + 1, wallNow());
  }
  let mallGiftNextCheckAt = 0;
  let friendRetryAt = 0;
  let rosterRetryAt = 0;
  let friendDiscoveryAt = 0;
  let lastDiscoveryMinutes;
  let rosterGids = null;
  let ranchRosterScope;
  let farmHints;
  const reportedStatuses = new Map();
  const readRoster = getFriendTargets || require('./ranch-friend-roster').createRanchFriendRoster({
    onRead({ checked, total, canSteal, canHelp, complete }) {
      automationLog(`好友牧场名单已核对 ${checked}/${total} 人 · 可采摘 ${canSteal} 人 · 可清理 ${canHelp} 人${complete ? '' : ' · 下次接着核对'}`,
        { event: 'ranch_roster_scan', logKind: 'query', result: complete ? 'complete' : 'partial', checked, total, canSteal, canHelp });
    },
    network, origin, now: wallNow, types: require('../utils/proto').types,
    platform: () => require('../config/config').CONFIG.platform,
    knownFriends: () => {
      const api = require('./friend-api');
      const snapshot = api.getRosterSnapshot();
      const ids = new Set([...api.getEffectiveKnownQqFriendGids(), ...(snapshot?.gids || [])]);
      const excluded = new Set(snapshot?.ranchExcluded);
      return [...ids].filter(gid => !excluded.has(gid)).map(gid => ({ gid, name: snapshot?.names?.[gid] }));
    },
  });
  let scheduleRecord;
  let patrolOwner;
  let patrolSocket;

  function scheduleChanged() {
    try { notifyScheduler(); } catch { /* The next worker turn still reads the latest deadlines. */ }
  }
  function mallGiftDueAt(data, at) {
    const slot = policyTools.SLOTS[MALL_GIFT_SLOT];
    if (!network.isConnected() || !policyTools.slotEnabled(data.automation.policy, slot) || manualReviewOwns(data, slot)) return Infinity;
    if (mallGiftAttempt(data, model.ranchDay(at))) return model.nextRanchDay(at);
    return Math.max(at, mallGiftNextCheckAt);
  }
  function mallGiftReviewDelay(quote) {
    const at = now();
    const day = model.ranchDay(at);
    if (quote.plan.mallGiftDay < day && quote.mallGiftCheckedDay !== day) return 0;
    const remaining = (quote.mallGiftCheckedAt ?? quote.at)
      + ((quote.mallGiftChecks || 0) < 3 ? RECEIPT_RECHECK_MS : 600_000) - quoteNow();
    return Math.max(0, Math.min(remaining, model.nextRanchDay(at) - at));
  }
  // The receipt can outlive both lastOperation and the bounded quote history.
  // Retain just the original offer, owner and a read-only polling deadline.
  function trackGift(data) {
    const attempt = data.mallGiftAttempt;
    if (!attempt || attempt.outcome !== 'unknown' || attempt.review) return false;
    const quote = data.quotes.find(row => row.id === attempt.id);
    const op = quote?.result || data.lastOperation;
    if (!quote?.plan?.mallGiftDay || (quote.autoRevision === undefined && !quote.mallGiftCheckedAt)
      || attempt.owner !== stealAudit.ownerOf(quote)
      || op?.id !== attempt.id || !stealAudit.unsettled(op.outcome)) return false;
    attempt.review = { id: quote.id, at: quote.at, mallGiftChecks: quote.mallGiftChecks || 0,
      mallGiftCheckedAt: quote.mallGiftCheckedAt, mallGiftCheckedDay: quote.mallGiftCheckedDay,
      plan: { mallGiftDay: quote.plan.mallGiftDay, payload: { goods_id: quote.plan.payload.goods_id },
        expectedRewards: quote.plan.expectedRewards }, operation: op };
    return true;
  }
  function pendingGift(data) {
    const attempt = data.mallGiftAttempt;
    if (attempt?.outcome !== 'unknown' || !attempt.review || inFlight.has(attempt.id) || !network.isConnected()
      || attempt.owner !== String(network.getUserState().gid)) return null;
    return attempt.review;
  }
  function operationReviewDelay(quote, op) {
    if (!quote || inFlight.has(op.id) || !network.isConnected()
      || stealAudit.ownerOf(quote) !== String(network.getUserState().gid)) return Infinity;
    if (quote.plan?.mallGiftDay) return mallGiftReviewDelay(quote);
    const elapsed = (field, interval) => Math.max(0, (quote[field] ?? quote.at) + interval - quoteNow());
    if (quote.action === 'cleanFriend') {
      if (quote.cleanDeferredAt && !canVisitFriend(op.friendGid)) return elapsed('cleanDeferredAt', 300000);
      return elapsed('cleanCheckedAt', (quote.cleanChecks || 0) < 3 ? RECEIPT_RECHECK_MS : 300000);
    }
    if (quote.action === 'stealFriend') return Infinity;
    if (quote.plan?.upgradeTarget) return elapsed('upgradeCheckedAt', RECEIPT_RECHECK_MS);
    if (quote.plan?.taskSale && op.taskSaleReceipt) return elapsed('taskSaleCheckedAt', RECEIPT_RECHECK_MS);
    if (quote.feedBefore || quote.action === 'addGrass') {
      const age = quoteNow() - (quote.feedBefore?.at ?? quote.at);
      const slow = age < 0 || age > feedAudit.OBSERVATION_WINDOW_MS || (quote.feedChecks || 0) >= 3;
      return elapsed('feedCheckedAt', slow ? 600000 : feedAudit.RECHECK_INTERVAL_MS);
    }
    return elapsed('autoCheckedAt', RECEIPT_RECHECK_MS);
  }
  function schedule() {
    scheduleRecord ??= read();
    const state = scheduleRecord.automation;
    const review = nextStealReview(scheduleRecord);
    const gift = pendingGift(scheduleRecord);
    const reviewAt = Math.min(review ? wallNow() + Math.max(0, review.review.nextAt - quoteNow()) : Infinity,
      gift ? wallNow() + mallGiftReviewDelay(gift) : Infinity);
    if (unresolved(scheduleRecord)) {
      const op = scheduleRecord.lastOperation;
      const quote = scheduleRecord.quotes.find(row => row.id === op.id);
      const due = Math.min(reviewAt, wallNow() + operationReviewDelay(quote, op));
      return Number.isFinite(due) ? { farm: true, farmAt: due } : { farm: true };
    }
    if (!state?.policy.enabled) return (review || gift) ? { farm: true, farmAt: reviewAt } : {};
    updateOwner();
    const { policy } = state;
    const farm = policyTools.SLOTS.some(slot => !slot.friend && policyTools.slotEnabled(policy, slot));
    const steal = policy.friendSteal;
    const ownSlot = Number.isFinite(ownStage.at) && policyTools.SLOTS.find(slot => slot.key === ownStage.key);
    const timedFarm = ownSlot && policyTools.slotEnabled(policy, ownSlot) && !manualReviewOwns(scheduleRecord, ownSlot);
    const timedSteal = steal && !manualReviewOwns(scheduleRecord, policyTools.SLOTS.find(slot => slot.action === 'stealFriend'));
    const shelfAt = timedSteal ? patrol.nextStealAt() : Infinity;
    const friendHintAt = timedSteal && patrol.hasStealHint() ? now() : Infinity;
    const knownStealAt = timedSteal ? Math.min(friendHintAt, shelfAt) : Infinity;
    const partial = steal && (rosterGids === null || patrol.hasUnknownTimes(rosterGids));
    const discover = timedSteal && (partial || !rosterGids?.length);
    const at = now();
    const minutes = rediscoveryMinutes();
    if (lastDiscoveryMinutes !== minutes) {
      friendDiscoveryAt = 0;
      lastDiscoveryMinutes = minutes;
    }
    if (discover && !friendDiscoveryAt) {
      const cold = rosterGids === null && !Number.isFinite(knownStealAt);
      friendDiscoveryAt = at + (cold ? randomInterval(800, 2000) : rediscoveryDelay());
    }
    const offset = wallNow() - at;
    const supplies = husbandry.next(policy, i => {
      const expires = manualReviewExpiry(scheduleRecord, policyTools.SLOTS[i]);
      return expires ? at + Math.max(0, expires - quoteNow()) : 0;
    }, at);
    const pageAt = timedSteal && readRoster.nextPageAt?.();
    const rosterAt = Math.min(timedSteal ? friendHintAt : Infinity, discover ? friendDiscoveryAt : Infinity, pageAt ? pageAt - offset : Infinity);
    const nextSteal = Math.min(shelfAt, Math.max(rosterRetryAt, rosterAt));
    return { farm: farm || !!review || !!gift, help: policy.friendClean, steal,
      farmAt: Math.min(reviewAt, supplies.at + offset, timedFarm ? ownStage.at + offset : Infinity, mallGiftDueAt(scheduleRecord, at) + offset),
      knownStealAt: knownStealAt + offset, stealAt: Math.max(friendRetryAt, nextSteal) + offset, partial };
  }
  function observeRoster(snapshot) {
    const data = scheduleRecord ??= read();
    const policy = data.automation?.policy;
    if (!policy?.enabled || (!policy.friendSteal && !policy.friendClean) || !canVisitFriend()) return;
    updateOwner();
    const scope = origin();
    const verified = ranchRosterScope === scope;
    const excluded = new Set(snapshot.ranchExcluded);
    if (!verified) {
      rosterGids = (snapshot.gids || []).map(String).filter(gid => gid !== patrolOwner && !excluded.has(Number(gid)) && canVisitFriend(gid));
      patrol.retain(rosterGids);
    }
    // An omitted ranch is unknown. An explicit false followed by true can
    // identify replenishment even when the next batch contains the same items.
    const members = new Set(rosterGids);
    if (farmHints?.scope !== scope) farmHints = { scope, rows: new Map() };
    for (const [gid, hint] of farmHints.rows) {
      if (!members.has(gid) || wallNow() - hint.observedAt > SUMMARY_MAX_AGE_MS) farmHints.rows.delete(gid);
    }
    for (const [gid, hint] of Object.entries(snapshot.ranchSummaries || {})) {
      if (members.has(gid) && canVisitFriend(gid))
        farmHints.rows.set(gid, { ...hint, observedAt: snapshot.at });
    }
    const rows = Array.from(farmHints.rows, ([gid, ranchSummary]) => ({ gid, ranchSummary }));
    patrol.noteHints(rows);
    if (!autoRunning) scheduleChanged();
  }
  function harvestRemainSec() {
    if (!harvest || harvest.socket !== network.getWs() || harvest.owner !== String(network.getUserState().gid)
      || !network.isConnected() || harvest.at == null) return null;
    return Math.max(0, Math.ceil((harvest.at - now()) / 1000));
  }
  function observeOwn(snapshot, data) {
    harvest = { owner: String(network.getUserState().gid), socket: network.getWs(), at: nextHarvestAt(snapshot, now()) };
    if (!data.automation?.policy.enabled) return;
    updateOwner();
    ownStage = ownDeadline(snapshot, data.automation.policy, now());
    husbandry.observe(snapshot, data.automation, now());
  }
  function updateOwner() {
    const owner = String(network.getUserState().gid);
    const socket = network.getWs();
    if (owner === patrolOwner && socket === patrolSocket) return;
    patrolOwner = owner;
    patrolSocket = socket;
    automaticRevision = 0;
    reportedStatuses.clear();
    const record = scheduleRecord ??= read();
    patrol.reset(record.friendPatrol?.owner === owner ? record.friendPatrol.transitions : []);
    ownStage = { at: Infinity };
    husbandry.reset();
    mallGiftNextCheckAt = 0;
    friendRetryAt = 0;
    rosterRetryAt = 0;
    friendDiscoveryAt = 0;
    rosterGids = null;
    ranchRosterScope = undefined;
    farmHints = undefined;
  }

  function noteAutoStatus(slot, reason, revision, { friendName, failure } = {}) {
    if (reason && !Object.hasOwn(AUTO_STATUS, reason)) return;
    const failureStage = readStage(failure);
    const failureKind = readKind(failure);
    const serverErrorCode = Number.isSafeInteger(failure?.serverErrorCode) ? failure.serverErrorCode : undefined;
    const status = reason === 'read_failed' ? [reason, failureStage, failureKind, serverErrorCode].join(':') : reason && friendName ? [reason, friendName].join(':') : reason;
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
    const step = reason === 'read_failed' && READ_STAGES[failureStage] ? ` · ${READ_STAGES[failureStage]}` : '';
    const subject = friendName ? `${target}（${friendName}）` : target;
    const disposition = emptyPatrol ? '' : '暂缓';
    automationLog(`${subject}${disposition} · ${AUTO_STATUS[reason]}${step}`,
      { event: 'ranch_automation_status', logKind: emptyPatrol ? 'query' : 'status', action: slot.feed ? 'smartFeed' : slot.action || 'stock', result, reason, target,
        ...(reason === 'read_failed' && { failureStage, failureKind, serverErrorCode }) }, result === 'paused');
  }
  function autoState(data) {
    const state = data.automation || { policy: { ...policyTools.DEFAULT_POLICY }, revision: 0, cursor: 0, day: '', usage: {} };
    try {
      state.policy = policyTools.normalizePolicy(state.policy, { fromStorage: true });
      // Discard v2.3.63's private clocks while preserving the rotation, caps and receipts.
      delete state.nextAt;
      delete state.friendNextAt;
      state.friendCursor ??= state.friendCursors?.stealFriend ?? state.friendCursors?.cleanFriend ?? 0;
      state.friendCursors = { stealFriend: state.friendCursors?.stealFriend ?? state.friendCursor,
        cleanFriend: state.friendCursors?.cleanFriend ?? state.friendCursor };
      if (Object.values(state.friendCursors).some(value => !Number.isSafeInteger(value) || value < 0)
        || !Number.isSafeInteger(state.revision) || state.revision < 0
        || !Number.isSafeInteger(state.cursor) || state.cursor < 0 || !state.usage || typeof state.usage !== 'object' || Array.isArray(state.usage)
        || Object.entries(state.usage).some(([key, value]) => !/^(?:(?:buy|place|addGrass|sell):[1-9]\d*|smartFeed:(?:buy:1007|addGrass:7001))$/.test(key) || !/^\d{1,19}$/.test(String(value)))
        || !Number.isSafeInteger(state.friendCursor) || state.friendCursor < 0)
        throw new Error('Invalid automation record');
    } catch { throw error('RANCH_STORAGE_ERROR', '自动化记录不完整，已暂停执行'); }
    if (state.day !== policyTools.dayKey(now())) { state.day = policyTools.dayKey(now()); state.usage = {}; }
    return state;
  }
  function getAutomation() {
    updateOwner();
    return { ...autoState(read()), targetTypes: policyTools.targetTypes, friendMaturities: patrol.upcoming() };
  }
  function setAutomation(value) {
    const data = read(); const state = autoState(data);
    let policy;
    try { policy = policyTools.normalizePolicy(value, { previous: state.policy }); }
    catch (failure) { throw error('RANCH_INVALID_ARGUMENT', failure.message); }
    const cursor = policy.eggSale && !state.policy.eggSale ? policyTools.SLOTS.findIndex(slot => slot.key === 'eggSale')
      : policy.smartFeed && !state.policy.smartFeed ? policyTools.SLOTS.findIndex(slot => slot.feed)
        : policy.sellProducts && !state.policy.sellProducts ? policyTools.SLOTS.findIndex(slot => slot.key === 'sellProducts') : state.cursor;
    data.automation = { ...state, policy, revision: state.revision + 1, cursor };
    if (!policy.enabled) delete data.automationStatuses;
    else if (data.automationStatuses) {
      for (const slot of policyTools.SLOTS) if (!policyTools.slotEnabled(policy, slot)) delete data.automationStatuses[slot.key];
    }
    ownStage = { at: Infinity };
    husbandry.reset();
    if (!state.policy.enabled || !state.policy.mallGift || !policy.mallGift) mallGiftNextCheckAt = 0;
    friendRetryAt = 0;
    if (!policy.enabled || !policy.friendSteal) friendDiscoveryAt = 0;
    save(data);
    scheduleChanged();
    return getAutomation();
  }
  function manualReviewOwns(data, slot) {
    return Boolean(manualReviewExpiry(data, slot));
  }
  function manualReviewExpiry(data, slot) {
    if (!slot?.type && !slot?.feed && !slot?.friend && !['sell', 'claimMallGift'].includes(slot?.action)) return 0;
    const held = data.quotes.findLast(quote => {
      if (quote.autoRevision !== undefined || quote.status !== 'prepared' || quote.expiresAt <= quoteNow()) return false;
      if (['sell', 'claimMallGift'].includes(slot.action)) return quote.action === slot.action && quote.origin === origin();
      if (slot.friend) return friends.actions.has(quote.action) && quote.origin === origin();
      if (slot.feed) return (quote.action === 'addGrass' || (quote.action === 'buy'
        && String(quote.input?.shopId) === policyTools.FEED_SHOP && String(quote.input?.goodsId) === policyTools.FEED_GOODS))
        && quote.origin === origin();
      const targetType = quote.action === 'buy' ? policyTools.targetTypes.goods[quote.input?.goodsId]
        : quote.action === 'place' ? policyTools.targetTypes.cubs[quote.input?.itemId] : undefined;
      return slot.type === targetType && quote.origin === origin();
    });
    return held?.expiresAt || 0;
  }
  function checkAutomaticAction(data, action, revision, slot, input) {
    const state = autoState(data);
    const automationSlot = policyTools.SLOTS[slot];
    if (manualReviewOwns(data, automationSlot))
      throw error('RANCH_AUTOMATION_PAUSED', automationSlot.feed ? '牧草操作正在手动确认，智能供草暂缓'
        : automationSlot.action === 'sell' ? '出售正在手动确认，自动出售暂缓'
          : automationSlot.action === 'claimMallGift' ? '礼包正在手动确认，自动领取暂缓'
          : automationSlot.friend ? '好友牧场操作正在手动确认，自动巡查暂缓' : '同类幼崽正在手动确认，智能补栏暂缓');
    if (!canAutomate() || state.revision !== revision || !policyTools.isAutomaticActionEnabled(state.policy, action, slot))
      throw error('RANCH_AUTOMATION_PAUSED', '该动作的自动化设置已变化或已由智能规则接管');
    if (automationSlot?.friend && !canVisitFriend(input?.hostGid))
      throw error('RANCH_AUTOMATION_PAUSED', '好友巡查已暂停或目标已不适用');
    return state;
  }
  function origin() {
    const socket = network.getWs();
    if (!socket || !network.isConnected()) throw error('RANCH_OFFLINE', '账号尚未连接');
    if (!sockets.has(socket)) {
      let id = socketOrigins.get(socket);
      if (!id) { id = crypto.randomUUID(); socketOrigins.set(socket, id); }
      sockets.set(socket, id);
    }
    return `${String(network.getUserState().gid)}:${sockets.get(socket)}`;
  }
  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.quotes) || data.quotes.length > 30) throw new Error('invalid');
      // Import saved receipts before a new preview can evict old quotes.
      if (data.dailyEarnings?.version !== 2 || data.dailyEarnings.day !== model.ranchDay(now()))
        dailyEarnings.collect(data, now(), network.isConnected?.() ? network.getUserState()?.gid : undefined);
      const migratedGift = trackGift(data);
      if (stealAudit.migrate(data) || migratedGift) save(data);
      return data;
    } catch (failure) {
      if (failure.code === 'ENOENT') return { version: 1, quotes: [], lastOperation: null, lastObservedAt: 0 };
      throw error('RANCH_STORAGE_ERROR', '牧场操作记录暂不可读，已停止新操作');
    }
  }
  function save(data) {
    trackGift(data);
    dailyEarnings.collect(data, now(), network.isConnected?.() ? network.getUserState()?.gid : undefined);
    const target = file(); fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.renameSync(temporary, target); } finally { fs.rmSync(temporary, { force: true }); }
    scheduleRecord = data;
  }
  function visibleOperation(value, quote) {
    if (!value) return null;
    const outcome = value.outcome === 'pending' && !inFlight.has(value.id) ? 'unknown' : value.outcome;
    const cleanReviewStatus = value.action === 'cleanFriend' && ['pending', 'unknown', 'partial'].includes(outcome)
      ? quote?.status === 'prepared' ? 'not_admitted' : value.cleanHeld ? 'deferred' : 'checking'
      : null;
    return { id: value.id, action: value.action, label: value.label, outcome, completed: value.completed || 0,
      requested: value.requested || 0, rewards: value.rewards || [], costs: value.costs || [],
      ...(value.friendGid && { friendGid: value.friendGid }),
      ...(value.reconciliation && { reconciliation: value.reconciliation }),
      ...(value.taskSaleReceipt && { taskSaleReceipt: true }),
      ...(value.action === 'stealFriend' && stealAudit.unsettled(outcome) && quote?.status !== 'prepared' && { stealReview: 'checking' }),
      ...(value.shelfReview && { shelfReview: value.shelfReview }),
      ...((value.automatic || quote?.autoRevision !== undefined) && { automatic: true }),
      ...(value.cleanHeld === true && { cleanHeld: true }),
      ...(cleanReviewStatus && { cleanReview: cleanReviewStatus }),
      message: cleanReviewStatus === 'deferred' ? '程序将在后续正常访问时核对原目标，期间暂停清理这位好友的牧场'
        : cleanReviewStatus === 'checking' ? '程序将读取好友牧场自动核对，原请求保持单次执行'
          : stealAudit.unsettled(outcome) && value.action === 'stealFriend' ? '程序将自动读取原好友的货架，核验本次采摘'
            : (value.automatic || quote?.autoRevision !== undefined) && stealAudit.unsettled(outcome) && !value.reconciliation
              ? '程序将自动复查本次操作的目标与回执' : value.message || (outcome === 'unknown' ? '上一笔操作结果尚未确认，请刷新核对后再操作' : ''), at: value.at };
  }
  function unresolved(data) {
    const op = data.lastOperation;
    if (op?.action === 'claimMallGift' && pendingGift(data)?.id === op.id) return false;
    if (op?.action === 'stealFriend' && !inFlight.has(op.id)) {
      const group = Object.values(data.friendStealChecks || {}).find(row => row.review?.id === op.id);
      if (group) return false;
    }
    return op && !(op.action === 'cleanFriend' && op.cleanHeld === true)
      && ['pending', 'unknown', 'partial'].includes(visibleOperation(op).outcome);
  }
  // A write admitted on the previous physical connection cannot deliver its
  // receipt after a reconnect: the old socket is gone. Once a fresh snapshot
  // has been read on the new connection, retire that unknown result so harvest,
  // produce and automation can continue; the original request is never replayed.
  function dispatchConnectionReplaced(quote) {
    const stored = String(quote?.origin || '');
    if (!stored.includes(':')) return false;
    let current;
    try { current = origin(); } catch { return false; }
    const [owner, ownerSocket] = stored.split(':');
    const [player, socket] = current.split(':');
    return Boolean(owner && ownerSocket && socket && owner === player && ownerSocket !== socket);
  }
  function ownsCleanQuote(quote, playerOrigin) {
    return quote?.action === 'cleanFriend' && typeof quote.origin === 'string'
      && quote.origin.split(':')[0] === playerOrigin.split(':')[0];
  }
  function storedCleanReceipt(data, id, playerOrigin) {
    const owner = playerOrigin.split(':')[0];
    const held = Object.entries(data.friendCleanHolds || {})
      .find(([key, hold]) => key.startsWith(`${owner}:`) && hold.result.id === id)?.[1].result;
    if (held) return held;
    const last = data.lastOperation;
    if (last?.action === 'cleanFriend' && last.id === id && data.lastCleanOwner?.id === id && data.lastCleanOwner.owner === owner)
      return last;
    return null;
  }
  function getCleanOperation(id) {
    const data = read();
    const quote = data.quotes.find(row => row.id === id);
    const currentOrigin = origin();
    if (!ownsCleanQuote(quote, currentOrigin)) {
      const stored = storedCleanReceipt(data, id, currentOrigin);
      if (stored) return visibleOperation(stored);
      throw error('RANCH_CONFIRMATION_MISSING', '清理记录暂不可用');
    }
    const result = data.lastOperation?.id === id ? data.lastOperation : quote.result;
    if (result) return visibleOperation(result, quote);
    const expired = quote.status === 'prepared' && quote.expiresAt <= quoteNow();
    return visibleOperation({ id, action: quote.action, label: quote.plan.label, friendGid: quote.input.hostGid,
      outcome: expired ? 'not_sent' : 'unknown',
      message: expired ? '确认单已过期，本次清理未发出' : '尚未发出清理，可取消本次确认单', at: quote.at }, quote);
  }
  function getOperation(id) {
    const owner = origin().split(':')[0];
    const data = read();
    const quote = data.quotes.find(row => row.id === id);
    const attempt = data.mallGiftAttempt;
    if (attempt?.owner === owner && attempt.id === id && attempt.review?.operation)
      return visibleOperation({ ...attempt.review.operation, automatic: true });
    if (quote?.status === 'prepared' && !friends.actions.has(quote.action) && stealAudit.ownerOf(quote) === owner
      && quote.expiresAt <= quoteNow() && !inFlight.has(id))
      return { id, action: quote.action, label: quote.plan.label, outcome: 'not_sent', message: '确认单已过期，未提交操作' };
    if (quote?.result && !friends.actions.has(quote.action) && stealAudit.ownerOf(quote) === owner)
      return visibleOperation(quote.result, quote);
    if (stealAudit.ownerOf(quote) === owner && (quote.action === 'stealFriend' || quote.autoRevision !== undefined)) {
      if (quote.result) return visibleOperation({ ...quote.result, friendGid: quote.result.friendGid || quote.input?.hostGid }, quote);
      if (quote.status === 'prepared') {
        const expired = quote.expiresAt <= quoteNow();
        return { id, action: quote.action, friendGid: quote.input.hostGid, label: quote.plan.label,
          outcome: expired ? 'not_sent' : 'pending', ...(expired ? {} : { stealReview: 'checking' }),
          message: expired ? '确认单已过期，采摘未发出' : '正在等待本次操作的接收记录' };
      }
    }
    for (const group of Object.values(data.friendStealChecks || {})) {
      if (group.owner === owner && group.review?.id === id) return visibleOperation(group.review.operation);
    }
    throw error('RANCH_CONFIRMATION_MISSING', '操作记录暂不可用');
  }
  async function stage(name, kind, callback) {
    try { return await callback(); }
    catch (failure) {
      // Only local fixed labels leave this boundary; upstream text and payloads stay private.
      if (failure && typeof failure === 'object') {
        failure.ranchStage ||= name; failure.ranchFailureKind ||= kind;
      }
      throw failure;
    }
  }
  async function rpc(routeName, payload = {}, beforeDispatch) {
    const route = codec.ROUTES[routeName]; if (!route) throw error('RANCH_INVALID_ARGUMENT', '不支持的牧场请求');
    const wire = await stage(routeName, 'encode', () => codec.encode(route.request, payload));
    const response = await stage(routeName, 'request', () => {
      if (beforeDispatch) beforeDispatch();
      return network.sendMsgAsync(route.service, route.method, wire, 2500);
    });
    return stage(routeName, 'decode', () => codec.decode(route.reply, response.body));
  }
  async function loadRaw(initial, view = 'animals', shopId = '5', manualOpen = false) {
    let cells;
    if (initial) cells = (await stage('scene_data', 'decode', () => codec.decode('SceneData', initial))).homestead_cells;
    if (!cells) cells = await rpc('cells');
    if (!Number.isInteger(cells.grid_width) || cells.grid_width <= 0 || !Number.isInteger(cells.grid_height) || cells.grid_height <= 0)
      throw error('RANCH_RESPONSE_MISMATCH', '牧场地块信息未完整提供');
    const bag = await rpc('bag', { global_scene_id: 2 });
    if (bag.global_scene_id !== 2) throw error('RANCH_RESPONSE_MISMATCH', '牧场背包场景不匹配');
    const raw = { cells, bag };
    if (view === 'shop') await loadShop(raw, shopId);
    if (view === 'tasks' || view === 'overview') raw.tasks = await rpc('tasks', { global_scene_id: 2 });
    if (view === 'mallGift' || view === 'overview') {
      const day = model.ranchDay(now());
      const opened = manualOpen && view === 'mallGift';
      const readGift = manual => rpc('mallGift', { slot_type: 6, is_manual_open: manual, global_scene_id: 2 });
      raw.mallGift = await readGift(opened);
      // A background listing can omit storefront promotions. Reuse the same
      // read used when the player opens this tab and still verify the offer.
      if (view === 'mallGift' && !opened && model.mallGiftOffer(raw.mallGift, day).status === 'unavailable'
        && day === model.ranchDay(now())) raw.mallGift = await readGift(true);
      if (day !== model.ranchDay(now())) throw error('RANCH_STATE_CHANGED', '牧场礼包已切换日期，请刷新后重试');
      raw.mallGiftDay = day;
      applyMallGiftAttempt(raw, read());
    }
    return raw;
  }
  async function loadShop(raw, shopId) {
    const id = model.positiveId(shopId, '商店');
    if (!['5', '6'].includes(id)) throw error('RANCH_INVALID_ARGUMENT', '不支持的牧场商店');
    const profiles = await rpc('shopProfiles', { global_scene_id: 2 });
    const profile = profiles.shop_profiles.find(row => String(row.shop_id) === id && row.global_scene_ids.includes(2));
    if (!profile) throw error('RANCH_SHOP_UNAVAILABLE', '当前牧场未提供此商店');
    raw.shopId = id;
    raw.shop = await rpc('shop', { shop_id: id });
  }
  function mallGiftAttempt(data, day) {
    const attempt = data.mallGiftAttempt;
    return attempt?.owner === String(network.getUserState().gid) && attempt.day === day ? attempt : null;
  }
  function applyMallGiftAttempt(raw, data) {
    raw.mallGiftOutcome = mallGiftAttempt(data, raw.mallGiftDay)?.outcome;
  }
  function viewFor(action, input) {
    if (action === 'claimMallGift') return 'mallGift';
    if (action === 'buy') return 'shop';
    return action === 'claimTasks' || (action === 'sell' && (input?.taskId !== undefined || input?.autoProducts === true)) ? 'tasks' : 'animals';
  }
  async function inActionScene(action, input, callback, maxCalls, activeScene) {
    if (activeScene) return callback(activeScene);
    if (!friends.actions.has(action)) return withScene(callback, maxCalls);
    return visitFriend(input.hostGid, callback, action === 'stealFriend' && maxCalls === undefined ? STEAL_VISIT_CALLS : 7);
  }
  function nextStealReview(data) {
    if (!data.friendStealChecks || !network.isConnected()) return;
    return stealAudit.nextReview(data, String(network.getUserState().gid), canVisitFriend, inFlight);
  }
  function observeFriendShelves(entry, detail, host, self, finishingId) {
    const friend = friends.describe(entry, detail, host, self);
    const data = read();
    const { result, changed } = stealAudit.observe(data, self, friend, inFlight, finishingId);
    if (changed) save(data);
    if (result) friend.stealOperation = visibleOperation(result);
    if (result && !finishingId) automationLog(result.message, { event: 'ranch_automation_status', logKind: 'status', reason: 'friend_steal_reconciled',
      action: 'stealFriend', result: result.outcome, completed: result.completed, requested: result.requested,
      shelfReview: result.shelfReview });
    updateOwner();
    friend.stealable = patrol.observe({ ...friend, detail });
    return { friend, result };
  }
  async function visitFriend(hostGid, callback, maxCalls = 7, beforeEnter) {
    const host = model.positiveId(hostGid, '好友');
    const self = String(network.getUserState().gid);
    if (host === self) throw error('RANCH_INVALID_ARGUMENT', '请选择好友牧场');
    const visitOrigin = origin();
    let observedFriend;
    let observedHoldId;
    const result = await withScene(async context => {
      let entered = false;
      try {
        beforeEnter?.();
        const entry = await rpc('enterFriend', { host_gid: host, reason: 2 });
        entered = true;
        context.assertCurrent();
        friends.verifyEntry(entry, host);
        const detail = await rpc('friendDetail', { host_gid: host });
        context.assertCurrent();
        if (visitOrigin !== origin()) throw error('RANCH_SESSION_CHANGED', '账号连接已变化');
        const { friend } = await stage('friendDetail', 'normalize', () => observeFriendShelves(entry, detail, host, self));
        observedFriend = { ...friend, self };
        observedHoldId = read().friendCleanHolds?.[cleanHoldKey(self, host)]?.result.id;
        return await callback({ ...context, friend: { ...friend, entry, detail, self } });
      } finally {
        if (entered) {
          try { await rpc('leaveFriend', { host_gid: host }); }
          catch {
            // The scene coordinator will still restore the actor's farm in its finally.
            try { require('../utils/utils').logWarn('牧场', '好友牧场离场未确认，等待恢复原场景', { module: 'ranch', event: 'ranch_friend_leave' }); } catch {}
          }
        }
      }
    }, maxCalls);
    if (observedHoldId && !result.sceneRecoveryRequired && visitOrigin === origin()) {
      const resolved = reconcileCleanHold(observedFriend, observedHoldId);
      if (resolved && result.host === observedFriend.host) {
        result.cleanOperation = resolved;
        delete result.cleanHeld;
      }
    }
    if (observedFriend && !autoRunning && !result.sceneRecoveryRequired && network.isConnected() && visitOrigin === origin()) {
      // A patrol hint is advisory and cannot change the outcome of a manual operation.
      try {
        const data = read();
        const transitions = patrol.transitions();
        if ((transitions.length || data.friendPatrol) && (data.friendPatrol?.owner !== patrolOwner
          || JSON.stringify(data.friendPatrol.transitions) !== JSON.stringify(transitions))) {
          saveFriendPatrol(data, transitions);
        }
      } catch { /* Fresh reads can rebuild these predictions. */ }
      scheduleChanged();
    }
    return result;
  }
  function saveFriendPatrol(data, transitions = patrol.transitions()) {
    data.friendPatrol = { owner: patrolOwner, transitions };
    save(data);
  }
  function cleanHoldKey(owner, host) { return `${owner}:${host}`; }
  function friendCleanHeld(friend) {
    const data = read();
    return Boolean(data.friendCleanHolds?.[cleanHoldKey(friend.self, friend.host)]);
  }
  function reconcileCleanHold(friend, observedId) {
    const data = read();
    const key = cleanHoldKey(friend.self, friend.host);
    const hold = data.friendCleanHolds?.[key];
    if (hold?.result.id !== observedId || !friends.cleaningGoalMet(hold.plan, friend)) return null;
    const result = cleanAcknowledged(hold.result);
    const quote = data.quotes.find(row => row.id === hold.result.id);
    if (quote) { quote.status = result.outcome; quote.result = result; }
    if (data.lastOperation?.id === result.id) data.lastOperation = result;
    delete data.friendCleanHolds[key];
    save(data);
    logCleanAcknowledged(result);
    return visibleOperation(result);
  }
  function cleanAcknowledged(operation) {
    return { ...operation, outcome: 'acknowledged', cleanHeld: false, completed: 0, rewards: [], costs: [],
      message: '自动核对完成，原清理目标已消失，恢复正常巡查' };
  }
  function logCleanAcknowledged(operation) {
    automationLog(operation.message, { event: 'ranch_automation_status', logKind: 'status',
      action: 'cleanFriend', result: 'acknowledged', reason: 'friend_clean_reconciled' });
  }
  async function getFriend(hostGid, lookup = false) {
    const checkLookup = lookup ? () => {
      if (!canVisitFriend()) throw error('RANCH_FRIEND_QUIET', '好友静默时段暂停自动读取');
      if (!canVisitFriend(hostGid)) throw error('RANCH_FRIEND_EXCLUDED', '已按好友黑名单跳过');
    } : undefined;
    checkLookup?.();
    const currentOrigin = origin();
    const previous = read();
    const op = previous.lastOperation;
    const quote = previous.quotes.find(row => row.id === op?.id);
    let goalMet = false;
    const snapshot = await visitFriend(hostGid, ({ friend }) => {
      goalMet = ownsCleanQuote(quote, currentOrigin) && friends.cleaningGoalMet(quote.plan, friend);
      return { name: friend.name, host: friend.host, stealCount: friend.stealable.length, cleanCount: friend.hazards.length,
        ...(friend.stealOperation && { stealOperation: friend.stealOperation }),
        ...(friendCleanHeld(friend) && { cleanHeld: true }) };
    }, 7, checkLookup);
    if (op?.friendGid === snapshot.host && !snapshot.sceneRecoveryRequired && currentOrigin === origin()) {
      const data = read();
      if (data.lastOperation?.id === op.id && unresolved(data) && !inFlight.has(op.id)) {
        const latest = data.quotes.find(row => row.id === op.id);
        if (op.action === 'cleanFriend') {
          if (goalMet && ownsCleanQuote(latest, currentOrigin)) {
            latest.status = 'acknowledged';
            latest.result = data.lastOperation = cleanAcknowledged(data.lastOperation);
            data.lastCleanOwner = { id: op.id, owner: currentOrigin.split(':')[0] };
            save(data);
            snapshot.cleanOperation = visibleOperation(latest.result);
            logCleanAcknowledged(latest.result);
          }
        } else {
          data.lastObservedAt = now(); data.lastObservedOperationId = op.id;
          save(data);
        }
      }
    }
    return snapshot;
  }
  async function loadAction(initial, action, input, assertCurrent, rechecking = false, autoSlot, autoRevision, friend, activeScene) {
    if (friend && social.ACTIONS.has(action)) return { raw: null, plan: friend.taskPlan };
    if (friend) {
      if (autoRevision !== undefined && action === 'stealFriend')
        return { raw: null, plan: friends.plan(action, { ...friend,
          stealable: friend.stealable.filter(offer => patrol.eligibleShelf(friend.host, offer)) }) };
      if (action === 'cleanFriend' && friendCleanHeld(friend))
        throw error('RANCH_RESULT_UNCONFIRMED', '本好友上次清理结果仍未知，原目标消失后才能再次清理');
      return { raw: null, plan: friends.plan(action, friend) };
    }
    const raw = activeScene?.taskRaw || await loadRaw(initial, viewFor(action, input), input.shopId);
    assertCurrent();
    if (activeScene?.taskPlan?.action === action) return { raw, plan: activeScene.taskPlan };
    try {
      const stockType = action === 'place' && policyTools.SLOTS[autoSlot]?.type;
      if (stockType) {
        const { policy, usage } = checkAutomaticAction(read(), action, autoRevision, autoSlot);
        const state = model.normalizeState(raw, now());
        if (policyTools.chooseStock(policy, state, stockType, usage).needsShop === 'place') {
          await loadShop(raw, policyTools.STOCK_SHOP);
          assertCurrent();
        }
      }
      if (action === 'upgrade') {
        const facility = model.selectedFacility(raw.cells.facilities, input.facilityId);
        if (facility.state !== 1) throw error('RANCH_UPGRADE_UNAVAILABLE', '设施尚未建成或未就绪');
        raw.facilityDetail = (await rpc('facilityDetail', { instance_id: String(facility.instance_id) })).info;
        assertCurrent();
      }
      return { raw, plan: model.planAction(action, input, raw, now()) };
    } catch (failure) {
      if (rechecking && action === 'sell' && failure.code === 'RANCH_NO_ELIGIBLE_TARGET')
        throw error('RANCH_STATE_CHANGED', '可售产物或报价已变化，请重新核对');
      if (rechecking && ['upgrade', 'completeUpgrade'].includes(action)
        && ['RANCH_FACILITY_NOT_FOUND', 'RANCH_UPGRADE_UNAVAILABLE', 'RANCH_UPGRADE_PENDING', 'RANCH_PRICE_UNKNOWN', 'INSUFFICIENT_BALANCE'].includes(failure.code))
        throw error('RANCH_STATE_CHANGED', `${failure.message}，请重新核对`);
      throw failure;
    }
  }
  function validateInput(input, automaticFeed) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || JSON.stringify(input).length > 6000)
      throw error('RANCH_INVALID_ARGUMENT', '操作参数无效');
    if (input.count !== undefined && model.positiveCount(input.count) > 999 && !automaticFeed) throw error('RANCH_INVALID_ARGUMENT', '单次数量不能超过999');
    for (const key of ['targets', 'taskIds']) if (input[key] && (!Array.isArray(input[key]) || input[key].length > 50))
      throw error('RANCH_INVALID_ARGUMENT', '本次目标数量过多，请分次操作');
  }
  async function withScene(callback, maxCalls = 10) {
    if (typeof network.withRanchScene !== 'function') throw error('RANCH_CONNECTION_UPDATE_REQUIRED', '当前连接尚未支持牧场，请更新程序后重试');
    return stage('scene', 'request', () => network.withRanchScene(callback, { maxCalls }));
  }
  async function reportFriendPanel() {
    const accountOrigin = origin();
    const owner = model.positiveId(accountOrigin.split(':')[0], '玩家');
    const observed = read().friendPanelTask;
    if (observed?.owner === owner && observed.completed === true) return { completed: true };

    return withScene(async ({ assertCurrent }) => {
      const taskFrom = reply => reply?.task_info && model.taskList(reply)?.find(task =>
        task.id === FRIEND_PANEL_TASK_ID && task.category === 'growth' && task.total === '1');
      const isComplete = task => task?.claimed === true || task?.canClaim === true;
      const stillCurrent = () => {
        assertCurrent();
        if (origin() !== accountOrigin) throw error('RANCH_SESSION_CHANGED', '账号连接已变化，请重新打开好友牧场');
      };
      const confirm = () => {
        stillCurrent();
        const data = read();
        data.friendPanelTask = { owner, completed: true };
        save(data);
        return { completed: true };
      };
      const getTask = async () => taskFrom(await rpc('tasks', { global_scene_id: 2 }));
      const task = await getTask();
      stillCurrent();
      if (isComplete(task)) return confirm();
      if (!task?.unlocked || task.progress !== '0') return { completed: false };

      const previous = read().friendPanelTask;
      // Recheck progress on the next open and give a possibly delivered request time to settle.
      if (previous?.owner === owner && quoteNow() - previous.at < FRIEND_PANEL_TASK_RECHECK_MS)
        return { completed: false };
      const reply = await rpc('reportTaskProgress', { task_id: FRIEND_PANEL_TASK_ID, progress: '1' }, () => {
        stillCurrent();
        const data = read();
        data.friendPanelTask = { owner, at: quoteNow() };
        save(data);
      });
      return isComplete(taskFrom(reply)) || isComplete(await getTask()) ? confirm() : { completed: false };
    }, READ_CALLS.tasks);
  }
  async function getState(view = 'animals', shopId = '5', scan, manualOpen = false) {
    if (!Object.hasOwn(READ_CALLS, view)) throw error('RANCH_INVALID_ARGUMENT', '牧场页面无效');
    const original = read();
    const observedId = original.lastOperation?.id;
    const observedGift = pendingGift(original)?.id;
    const state = await withScene(async ({ initial, assertCurrent }) => {
      const raw = await loadRaw(initial, view, shopId, manualOpen); assertCurrent();
      let snapshot = await stage('state', 'normalize', () => model.normalizeState(raw, now()));
      const needsShop = scan?.feed ? policyTools.chooseSmartFeed(scan.policy, snapshot).needsShop
        : scan?.type && policyTools.chooseStock(scan.policy, snapshot, scan.type, scan.usage).needsShop;
      if (needsShop) {
        await loadShop(raw, scan.feed ? policyTools.FEED_SHOP : policyTools.STOCK_SHOP);
        assertCurrent();
        snapshot = await stage('state', 'normalize', () => model.normalizeState(raw, now()));
      }
      const data = read();
      observeOwn(snapshot, data);
      const reconciled = reconcileObserved(data, raw, observedId);
      const giftReconciled = reconcileMallGift(data, raw, observedGift || observedId);
      const replanned = reconcileAutomaticTargets(data, observedId, raw, snapshot);
      // An upgrade receipt may be lost on the same connection. Use the current
      // facility for subsequent husbandry without replaying or inferring a debit.
      const upgradeQuote = data.quotes.find(row => row.id === observedId && row.plan?.upgradeTarget);
      if (upgradeQuote && data.lastOperation?.id === observedId && unresolved(data) && !inFlight.has(observedId)
        && upgradeQuote.origin === origin()) {
        const target = upgradeQuote.plan.upgradeTarget;
        const facility = snapshot.facilities.find(row => row.id === target.instanceId);
        const original = facility?.facilityId === String(target.fromId) && facility.level === target.fromLevel;
        const upgraded = facility?.facilityId === String(target.toId) && facility.level === target.toLevel;
        if (facility?.active && (original || upgraded) && [0, 1, 2].includes(facility.upgradeState)) {
          const result = { ...data.lastOperation, outcome: 'replanned',
            message: '已重新读取设施等级与容量，恢复巡查。原升级单回执未确认，不会重发' };
          upgradeQuote.result = data.lastOperation = result;
          upgradeQuote.status = result.outcome;
        }
      }
      const pending = data.lastOperation;
      if (pending && pending.id === observedId && !friends.actions.has(pending.action) && !inFlight.has(pending.id) && unresolved(data)) {
        const pendingQuote = data.quotes.find(row => row.id === pending.id);
        if (pendingQuote?.autoRevision === undefined && dispatchConnectionReplaced(pendingQuote)) {
          const reconnectSettled = { ...pending, outcome: 'connection_closed', completed: pending.completed || 0,
            message: '连接已更新，已按新连接重新读取牧场；上一笔操作结果未知但不会重放' };
          data.lastOperation = reconnectSettled;
          if (pendingQuote) { pendingQuote.status = reconnectSettled.outcome; pendingQuote.result = reconnectSettled; }
        }
      }
      if (!data.lastOperation?.friendGid && (data.lastOperation?.action !== 'claimMallGift' || raw.mallGift != null)) {
        data.lastObservedAt = now();
        data.lastObservedOperationId = data.lastOperation?.id === observedId ? observedId || null : null;
      }
      save(data);
      if (replanned && (replanned.reconciliation || replanned.taskSaleReceipt)) automationLog(replanned.message, { event: 'ranch_operation_replanned',
        logKind: 'status', action: replanned.action, result: 'replanned' });
      else logFeedCheck(reconciled);
      if (giftReconciled) automationLog(giftReconciled.message, { event: 'ranch_mall_gift_reconciled',
        action: 'claimMallGift', result: giftReconciled.outcome });
      const operation = data.lastOperation;
      const quote = data.quotes.find(row => row.id === operation?.id);
      const playerOrigin = friends.actions.has(operation?.action) ? origin() : null;
      const visible = playerOrigin ? (operation.action === 'stealFriend'
        ? stealAudit.ownerOf(quote) === playerOrigin.split(':')[0] : ownsCleanQuote(quote, playerOrigin) || storedCleanReceipt(data, operation.id, playerOrigin))
        : !(quote?.autoRevision !== undefined || operation?.automatic) || stealAudit.ownerOf(quote) === String(network.getUserState().gid);
      if ((reconciled || giftReconciled || replanned) && quote?.autoRevision !== undefined) markAutomaticChange();
      return { ...snapshot, view, automaticRevision, dailyEarnings: dailyEarnings.summary(data, network.getUserState().gid, snapshot.serverTime),
        lastOperation: visible ? visibleOperation(operation, quote) : null };
    }, READ_CALLS[scan ? 'shop' : view]);
    if (state.mallGift && model.ranchDay(state.serverTime) !== model.ranchDay(now()))
      throw error('RANCH_STATE_CHANGED', '牧场礼包已切换日期，请刷新后重试');
    if (!autoRunning) scheduleChanged();
    return state;
  }
  async function prepare(action, input = {}, autoRevision, autoSlot, activeScene) {
    if (!['buy', 'place', 'addGrass', 'produce', 'harvest', 'clean', 'sell', 'claimTasks', 'claimMallGift', 'upgrade', 'completeUpgrade'].includes(action)
      && !friends.actions.has(action) && !(social.ACTIONS.has(action) && activeScene?.friend?.taskPlan)
      && !(Object.hasOwn(cans.ROUTES, action) && activeScene?.taskPlan?.action === action))
      throw error('RANCH_INVALID_ARGUMENT', '不支持的牧场操作');
    // Automatic AddFeed is bounded by the live machine capacity and inventory in planAction and allowance.
    validateInput(input, autoRevision !== undefined && action === 'addGrass');
    const accountOrigin = origin();
    const previous = read();
    if (unresolved(previous)) throw error('RANCH_RESULT_UNCONFIRMED', previous.lastOperation.action === 'cleanFriend'
      ? '程序正在核对上一次好友牧场清理' : '上一笔操作结果待核对，请先刷新并确认');
    if (autoRevision !== undefined) checkAutomaticAction(previous, action, autoRevision, autoSlot, input);
    const prepared = await inActionScene(action, input, async ({ initial, assertCurrent, friend }) => {
      const { raw, plan } = await loadAction(initial, action, input, assertCurrent, false, autoSlot, autoRevision, friend, activeScene);
      if (ownAudit.blocks(read().autoOperationHolds, accountOrigin.split(':')[0], plan))
        throw error('RANCH_TARGET_HELD', '程序已核验原目标，等待目标状态变化后再安排同一操作');
      if (origin() !== accountOrigin) throw error('RANCH_SESSION_CHANGED', '账号连接已变化，请重新确认');
      if (plan.count > 50 && ['place', 'produce', 'harvest', 'clean', 'claimTasks'].includes(action))
        throw error('RANCH_INVALID_ARGUMENT', '本次目标数量过多，请分次操作');
      const issuedAt = quoteNow();
      const quote = { id: crypto.randomUUID(), action, input, plan, fingerprint: planIdentity(plan), origin: accountOrigin,
        at: issuedAt, expiresAt: issuedAt + QUOTE_TTL_MS, status: 'prepared' };
      const data = read(); if (unresolved(data)) throw error('RANCH_RESULT_UNCONFIRMED', '上一笔操作尚未确认');
      if (autoRevision !== undefined) {
        const state = checkAutomaticAction(data, action, autoRevision, autoSlot, input);
        if (!policyTools.allowance(state.policy, plan, raw, state.usage, autoSlot, now()))
          throw error('RANCH_AUTOMATION_PAUSED', '自动化设置或可用额度已变化');
        quote.autoRevision = autoRevision;
        if (autoSlot !== undefined) quote.autoSlot = autoSlot;
      }
      data.quotes = data.quotes.filter(row => row.status !== 'prepared' || row.expiresAt > quoteNow()).slice(-19);
      data.quotes.push(quote); save(data);
      return { id: quote.id, action, label: plan.label, count: plan.count,
        costItems: action === 'sell' ? sumItems(plan.costItems) : plan.costItems, expectedRewards: sumItems(plan.expectedRewards), expiresAt: quote.expiresAt };
    }, READ_CALLS[policyTools.SLOTS[autoSlot]?.type ? 'shop' : viewFor(action, input)] + (action === 'upgrade' ? 1 : 0), activeScene);
    // Device clocks can differ from the game clock. Report time left after scene restoration.
    return { ...prepared, validForMs: Math.min(QUOTE_TTL_MS, Math.max(0, prepared.expiresAt - quoteNow())) };
  }
  function verifyReply(plan, reply, before, after, afterFriend) {
    if (Object.hasOwn(cans.ROUTES, plan.action)) return cans.verifyStep(plan, before, reply, after);
    const unknown = message => { throw error('RANCH_RESULT_UNKNOWN', message); };
    let rewards = []; let costs = plan.costItems; let completed = plan.count; let stealReceipt;
    if (plan.action === 'claimMallGift') {
      if (reply.success !== true || reply.goods_id !== plan.payload.goods_id
        || !model.dailyMallLimit(reply.purchase_limit, '1') || !model.mallGiftReward(reply.reward_items, plan.expectedRewards[0]))
        unknown('礼包回执未完全匹配，请刷新商城核对领取状态');
      rewards = reply.reward_items;
    } else if (plan.action === 'buy') {
      if (String(reply.goods?.id) !== plan.payload.goods_id || !sameItems(reply.cost_items, plan.costItems)
        || !sameItems(reply.get_items, plan.expectedRewards)) unknown('购买回执的商品、费用或数量未完全匹配，请核对库存');
      rewards = reply.get_items;
    } else if (plan.action === 'sell') {
      const stacks = rows => JSON.stringify((rows || []).map(row => [String(row.id), String(row.uid), String(row.count)])
        .sort((a, b) => a[1].localeCompare(b[1])));
      if (stacks(reply.sell_items) !== stacks(plan.payload.items) || !sameItems(reply.get_items, plan.expectedRewards))
        unknown('出售回执的产物、数量或所得未完全匹配，请刷新核对');
      rewards = reply.get_items;
    } else if (social.ACTIONS.has(plan.action)) {
      ({ rewards, completed } = social.verify(plan, reply, afterFriend));
    } else if (friends.actions.has(plan.action)) {
      ({ rewards, completed, stealReceipt } = friends.verify(plan, reply));
    } else if (plan.action === 'claimTasks') {
      rewards = reply.items || [];
      if (!sameItems(rewards, plan.expectedRewards)) unknown('任务奖励回执未完全匹配，请核对领取状态');
      const remaining = model.normalizeState({ ...before, tasks: reply }, now()).tasks;
      if (remaining.some(row => plan.payload.ids.includes(row.id) && !row.claimed)) unknown('任务仍显示未领取，请核对结果');
    } else if (plan.upgradeTarget) {
      const target = plan.upgradeTarget;
      const matchesTarget = row => String(row?.instance_id) === target.instanceId && row.facility_id === target.toId && row.level === target.toLevel;
      const current = after && model.selectedFacility(after.cells.facilities, target.instanceId);
      if (plan.action === 'upgrade') {
        const start = reply.upgrade;
        if (String(start?.inst_id) !== target.instanceId || start.target_facility_id !== target.toId || start.target_level !== target.toLevel)
          unknown('升级回执的设施或目标等级不匹配，请刷新核对');
        const progressing = current?.facility_id === target.fromId && current.level === target.fromLevel && [1, 2].includes(current.upgrade_state);
        if (!progressing && !matchesTarget(current)) unknown('设施尚未显示本次升级，请刷新核对');
      } else if (!matchesTarget(reply.facility) || (after && !matchesTarget(current))) {
        unknown('设施实际等级与升级目标不匹配，请刷新核对');
      }
    } else if (plan.action === 'addGrass') {
      if (!sameItems(reply.consumed, plan.costItems)) unknown('补草扣除回执未匹配，请核对牧草数量');
    } else {
      if (!Array.isArray(reply.op_results) || !reply.op_results.length) unknown('游戏尚未返回明确完成的目标');
      const keys = reply.op_results.map(row => `${row.facility_inst_id}:${row.kind}:${row.target_id}`);
      if (new Set(keys).size !== keys.length) unknown('游戏回执包含重复目标');
      if (plan.action === 'place' && reply.op_results.length !== plan.count) unknown('放养数量未匹配，请核对栏舍');
      if (plan.action === 'place') {
        const target = plan.payload.items[0];
        const prior = before.cells.facilities.find(row => String(row.instance_id) === target.ranch_inst_id)?.ranch;
        const current = after?.cells.facilities.find(row => String(row.instance_id) === target.ranch_inst_id)?.ranch;
        for (const row of reply.op_results) {
          const animal = current?.animals.find(value => String(value.animal_inst_id) === String(row.target_id));
          if (String(row.facility_inst_id) !== target.ranch_inst_id || row.kind !== 1
            || !animal || String(animal.animal_id) !== target.animal_id
            || prior?.animals.some(value => String(value.animal_inst_id) === String(row.target_id)))
            unknown('放养回执与新增动物或目标栏舍不匹配，请核对结果');
        }
      }
      if (plan.resultKeys) {
        const facilities = new Map(before.cells.facilities.map(row => [String(row.instance_id), row]));
        for (const [index, key] of keys.entries()) {
          if (plan.resultKeys.includes(key)) continue;
          const row = reply.op_results[index]; const facility = facilities.get(String(row.facility_inst_id));
          const knownAnimal = row.kind === 1 && facility?.ranch?.animals.some(animal => String(animal.animal_inst_id) === String(row.target_id));
          const knownShelf = row.kind === 2 && facility?.ranch?.shelves.some(shelf => String(shelf.slot_index) === String(row.target_id));
          const allAction = plan.payload.op === 1 || plan.action === 'produce' && !plan.payload.targets.length;
          if (allAction && (knownAnimal || plan.action === 'harvest' && knownShelf)) continue;
          if (plan.action === 'clean' && row.kind === 3 && plan.payload.ranch_inst_ids.includes(String(row.facility_inst_id))) continue;
          unknown('回执目标超出本次操作范围');
        }
      }
      completed = reply.op_results.length;
      rewards = reply.op_results.flatMap(row => row.rewards || []);
      if (!costs.length) {
        try { costs = sumItems(reply.op_results.flatMap(row => row.costs || [])); }
        catch { /* Missing cost evidence must not undo a confirmed game result. */ }
      }
    }
    if (['place', 'addGrass', 'upgrade'].includes(plan.action)) {
      if (!after) unknown('写入已回复，但新库存未能读取，请刷新核对');
      for (const cost of plan.costItems) if (BigInt(model.balance(before.bag, cost.id).total) - BigInt(model.balance(after.bag, cost.id).total) !== BigInt(cost.count))
        unknown('库存变化与本次费用未匹配，请核对结果');
    }
    const success = { upgrade: '已开始升级，到时可在设施卡完成升级', completeUpgrade: '设施升级已完成' };
    const partial = (completed < plan.count && plan.action !== 'cleanFriend') || stealReceipt?.valid === false;
    return { outcome: partial ? 'partial' : 'confirmed', completed, requested: plan.count, ...(stealReceipt && { stealReceipt }),
      ...(partial && ['harvest', 'produce', 'clean'].includes(plan.action) && { verifiedKeys: reply.op_results.map(row => `${row.facility_inst_id}:${row.kind}:${row.target_id}`) }),
      rewards: sumItems(rewards), costs, message: partial ? `已确认 ${completed} 项，其余状态发生变化，请刷新核对` : success[plan.action] || '操作已确认' };
  }
  function checkQuote(data, quote, id) {
    if (!quote) {
      if (data.lastOperation?.id === id && !friends.actions.has(data.lastOperation.action))
        return { ...visibleOperation(data.lastOperation), replayed: true };
      if ((data.friendCleanHolds || data.lastCleanOwner?.id === id) && network.isConnected()) {
        const stored = storedCleanReceipt(data, id, origin());
        if (stored) return { ...visibleOperation(stored), replayed: true };
      }
      throw error('RANCH_CONFIRMATION_MISSING', '确认记录已失效，请刷新牧场核对结果');
    }
    if (quote.status !== 'prepared') {
      if (quote.action === 'stealFriend' && (!network.isConnected() || stealAudit.ownerOf(quote) !== String(network.getUserState().gid)))
        throw error('RANCH_CONFIRMATION_MISSING', '采摘记录暂不可用');
      if (quote.action === 'cleanFriend' && (!network.isConnected() || !ownsCleanQuote(quote, origin())))
        throw error('RANCH_CONFIRMATION_MISSING', '清理记录暂不可用');
      const result = quote.result || (data.lastOperation?.id === id && data.lastOperation);
      if (!result) throw error('RANCH_RESULT_UNCONFIRMED', '执行结果待核对，请刷新牧场');
      return { ...visibleOperation(result, quote), replayed: true };
    }
    if (unresolved(data)) throw error('RANCH_RESULT_UNCONFIRMED', '上一笔操作结果待核对');
    if (quote.origin !== origin()) throw error('RANCH_SESSION_CHANGED', '账号连接已变化，请刷新牧场后重新选择操作');
    if (quote.expiresAt <= quoteNow()) throw error('RANCH_QUOTE_EXPIRED', EXPIRED_MESSAGE);
    if (quote.plan?.mallGiftDay && quote.plan.mallGiftDay !== model.ranchDay(now()))
      throw error('RANCH_STATE_CHANGED', '牧场礼包已切换日期，请刷新后重试');
    return null;
  }
  async function execute(id, markOperationNotSent, activeScene) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw error('RANCH_INVALID_ARGUMENT', '确认记录无效');
    let data = read(); let quote = data.quotes.find(row => row.id === id);
    const replay = checkQuote(data, quote, id);
    if (replay) return replay;
    if (social.ACTIONS.has(quote.action) && (!activeScene?.friend?.taskPlan || !activeScene.taskAdmission))
      throw error('RANCH_INVALID_ARGUMENT', '请从成长手册执行该任务');
    if (Object.hasOwn(cans.ROUTES, quote.action) && (!activeScene?.taskPlan || !activeScene.taskAdmission))
      throw error('RANCH_INVALID_ARGUMENT', '请从成长手册使用罐头');
    if (quote.autoRevision !== undefined) checkAutomaticAction(data, quote.action, quote.autoRevision, quote.autoSlot, quote.input);
    let operationAttempted = false;
    const result = await inActionScene(quote.action, quote.input, async ({ initial, assertCurrent, friend }) => {
      const { raw: before, plan } = await loadAction(initial, quote.action, quote.input, assertCurrent, true, quote.autoSlot, quote.autoRevision,
        friend, activeScene);
      data = read(); quote = data.quotes.find(row => row.id === id);
      const settled = checkQuote(data, quote, id);
      if (settled) return settled;
      if (ownAudit.blocks(data.autoOperationHolds, stealAudit.ownerOf(quote), plan))
        throw error('RANCH_TARGET_HELD', '原目标仍在自动防重期间');
      if (planIdentity(plan) !== quote.fingerprint) throw error('RANCH_STATE_CHANGED', '数量、费用或目标状态已变化，请重新核对');
      if (quote.autoRevision !== undefined) {
        const state = checkAutomaticAction(data, quote.action, quote.autoRevision, quote.autoSlot, quote.input);
        if (!policyTools.allowance(state.policy, plan, before, state.usage, quote.autoSlot, now()))
          throw error('RANCH_AUTOMATION_PAUSED', '自动化已暂停或超出费用上限');
        // Reserve before dispatch, in the same durable record as the operation intent.
        for (const cost of plan.costItems) {
          const key = `${policyTools.SLOTS[quote.autoSlot]?.feed ? 'smartFeed:' : ''}${plan.action}:${cost.id}`;
          state.usage[key] = (BigInt(state.usage[key] || 0) + BigInt(cost.count)).toString();
        }
        data.automation = state;
        quote.autoReservation = { day: state.day, costs: plan.costItems };
      }
      if (plan.mallGiftDay && (plan.mallGiftDay !== model.ranchDay(now()) || mallGiftAttempt(data, plan.mallGiftDay)))
        throw error('RANCH_STATE_CHANGED', '牧场礼包领取状态或日期已变化，请刷新后再核对');
      assertCurrent();
      const baseline = feedAudit.capture(plan, before, quoteNow());
      if (!baseline && !friend) quote.reviewLimits = ownAudit.capture(plan, before);
      if (!baseline && plan.action === 'addGrass') throw error('RANCH_STATE_CHANGED', '牧草机数据尚未完整，待刷新后再投喂');
      if (baseline) quote.feedBefore = { ...baseline, owner: String(network.getUserState().gid) };
      const pending = { id, action: quote.action, label: plan.label, outcome: 'pending', at: now(), requested: plan.count,
        ...(quote.autoRevision !== undefined && { automatic: true }),
        ...(friend && { friendGid: friend.host }) };
      quote.status = 'pending'; quote.result = pending; data.lastOperation = pending;
      if (quote.action === 'stealFriend') {
        pending.stealReview = 'checking';
        stealAudit.record(data, quote, pending, quoteNow());
      }
      if (quote.action === 'cleanFriend') data.lastCleanOwner = { id, owner: friend.self };
      if (plan.mallGiftDay) data.mallGiftAttempt = { id, owner: String(network.getUserState().gid), day: plan.mallGiftDay, outcome: 'unknown' };
      save(data); inFlight.add(id);
      let result; let reply; let after = null; let expiredBeforeDispatch = false;
      try {
        try {
          reply = await rpc(plan.route, plan.payload, () => {
            // Persistence and encoding can outlast the preview; only this refusal proves no dispatch.
            if (quote.expiresAt <= quoteNow()) {
              expiredBeforeDispatch = true;
              throw error('RANCH_QUOTE_EXPIRED', EXPIRED_MESSAGE);
            }
            if (quote.autoRevision !== undefined) {
              const latest = read();
              const state = autoState(latest);
              if (manualReviewOwns(latest, policyTools.SLOTS[quote.autoSlot]) || !canAutomate() || state.revision !== quote.autoRevision || state.day !== quote.autoReservation.day
                || !policyTools.isAutomaticActionEnabled(state.policy, plan.action, quote.autoSlot)
                || (friend && !canVisitFriend(friend.host))
                || (plan.action === 'stealFriend' && !plan.friendOffers.every(offer => {
                  const shelf = friend.stealable.find(row => row.ranchId === offer.ranchId && row.slot === offer.slot);
                  return shelf && patrol.eligibleShelf(friend.host, shelf);
                })))
                throw Object.assign(error('RANCH_AUTOMATION_PAUSED', '自动化设置或额度日期已变化'), { isLocalRequestRejection: true });
            }
            if (plan.mallGiftDay && plan.mallGiftDay !== model.ranchDay(now()))
              throw Object.assign(error('RANCH_STATE_CHANGED', '牧场礼包已切换日期，请刷新后重试'), { isLocalRequestRejection: true });
            if (activeScene?.taskAdmission && !activeScene.taskAdmission())
              throw Object.assign(error('RANCH_AUTOMATION_PAUSED', '任务资格或好友巡查设置已变化'), { isLocalRequestRejection: true });
            assertCurrent();
            operationAttempted = true;
          });
          if (plan.action === 'stealFriend' && quote.origin !== origin()) {
            reply = null;
            throw error('RANCH_SESSION_CHANGED', '好友采摘期间账号连接发生变化');
          }
        }
        catch (failure) {
          const local = expiredBeforeDispatch || failure.isLocalRequestRejection === true || failure.isGovernedRejection === true
            || /^SESSION_(?:CONFIG_CHANGED|EPOCH_RETIRED|CONNECTION_CHANGED|BINDING_REVOKED)$/.test(failure.code || '');
          result = { ...pending, outcome: local ? 'not_sent' : 'unknown', completed: 0,
            message: local ? '本次请求未发出，请刷新后重试' : '请求结果尚未确认，不会自动重试；请刷新核对' };
        }
        let receiptProof;
        if (reply || (baseline && operationAttempted && result?.outcome === 'unknown')) {
          let afterFriend;
          if (plan.action === 'placeMosquito') {
            try {
              afterFriend = await rpc('friendDetail', { host_gid: friend.host });
              assertCurrent();
            } catch { afterFriend = null; }
          }
          if (!friend) {
            const view = plan.taskSale ? 'tasks' : plan.mallGiftDay ? 'mallGift' : 'animals';
            try { after = await loadRaw(null, view); assertCurrent(); } catch { after = null; }
          }
          if (baseline) {
            receiptProof = feedAudit.receiptEvidence(plan, reply);
            const comparison = feedAudit.compare(plan, baseline, receiptProof, after, quoteNow());
            result = feedResult(quote, comparison, pending);
          } else {
            try {
              result = { ...pending, ...verifyReply(plan, reply, before, after, afterFriend) };
              if (plan.taskSale && !taskSaleProgressReached(plan, after)) {
                result.outcome = 'unknown';
                result.taskSaleReceipt = true;
                result.message = '鸡蛋已出售，任务进度待自动刷新；不会重复出售';
              }
            }
            catch (failure) { result = { ...pending, outcome: 'unknown', completed: 0, message: failure.message }; }
          }
        }
        result ||= { ...pending, outcome: 'unknown', completed: 0, message: '操作结果尚未确认' };
        if (after) {
          if (plan.action === 'claimTasks') after.tasks = reply;
          if (plan.action === 'buy' && before.shop) {
            try { after.shop = await rpc('shop', { shop_id: before.shopId }); after.shopId = before.shopId; } catch { /* Keep the confirmed purchase and refreshable inventory. */ }
          }
        }
        if (after?.mallGiftDay === plan.mallGiftDay && plan.mallGiftDay && result.outcome === 'confirmed')
          after.mallGiftOutcome = 'confirmed';
        let snapshot = null;
        try { if (after) snapshot = model.normalizeState(after, now()); } catch { /* Preserve a confirmed write when the refreshed DTO is invalid. */ }

        // Read the latest ledger after refresh so a policy saved while awaiting it survives.
        data = read();
        const admittedQuote = quote;
        quote = data.quotes.find(row => row.id === id);
        if (plan.action === 'stealFriend') {
          const late = stealAudit.lateReceipt(data, quote, result);
          if (late) {
            if (!late.replayed) save(data);
            return late;
          }
          if (!quote) {
            const group = data.friendStealChecks?.[`${friend.self}:${friend.host}`];
            if (group?.review?.id !== id) return { ...result, replayed: true };
            data.quotes = data.quotes.slice(-19);
            data.quotes.push(admittedQuote);
            quote = admittedQuote;
          }
        }
        if (result.outcome === 'not_sent' && quote?.autoReservation && data.automation?.day === quote.autoReservation.day) {
          for (const cost of quote.autoReservation.costs) {
            const key = `${policyTools.SLOTS[quote.autoSlot]?.feed ? 'smartFeed:' : ''}${quote.action}:${cost.id}`;
            const remaining = BigInt(data.automation.usage[key] || 0) - BigInt(cost.count);
            data.automation.usage[key] = (remaining > 0n ? remaining : 0n).toString();
          }
        }
        if (quote?.action === 'stealFriend') {
          if (stealAudit.unsettled(result.outcome)) {
            result.stealReview = 'checking';
            result.message = '已保存本次回执，程序将自动读取原好友货架核验';
          } else delete result.stealReview;
          stealAudit.record(data, quote, result, quoteNow());
        }
        if (quote) {
          quote.status = result.outcome; quote.result = result;
          if (receiptProof) quote.feedReceipt = receiptProof;
        }
        if (plan.action !== 'stealFriend' || data.lastOperation?.id === id) data.lastOperation = result;
        if (plan.mallGiftDay && data.mallGiftAttempt?.id === id) {
          if (result.outcome === 'not_sent') delete data.mallGiftAttempt;
          else if (result.outcome === 'confirmed') {
            data.mallGiftAttempt.outcome = 'confirmed';
            delete data.mallGiftAttempt.review;
          } else if (data.mallGiftAttempt.review) data.mallGiftAttempt.review.operation = result;
        }
        if (snapshot) observeOwn(snapshot, data);
        if (!friend && quote?.autoRevision !== undefined && !['not_sent', 'rejected'].includes(result.outcome))
          markAutomaticChange();
        if (friend && plan.action === 'stealFriend' && ['confirmed', 'partial'].includes(result.outcome)) {
          const taken = new Set(result.stealReceipt?.keys || []);
          patrol.consume(friend.host, plan.action, plan.friendOffers.filter(row => taken.has(`${row.ranchId}:${row.slot}`)));
        }
        if (friend && plan.action === 'cleanFriend' && result.outcome !== 'not_sent') patrol.consume(friend.host, plan.action);
        if (snapshot && !plan.mallGiftDay) { data.lastObservedAt = now(); data.lastObservedOperationId = id; }
        try { save(data); } catch { result.storageWarning = true; }
        // Persist the verified reward rows before the follow-up read. A failed read is resumable without another write.
        if (result.stealReview && !result.storageWarning && canVisitFriend(friend.host)) {
          try {
            const detail = await rpc('friendDetail', { host_gid: friend.host });
            assertCurrent();
            if (quote.origin === origin()) {
              const checked = observeFriendShelves(friend.entry, detail, friend.host, friend.self, id);
              if (checked.result?.id === id) result = checked.result;
            }
          } catch { /* The per-friend verification deadline survives restoration and restart. */ }
        }
        if (plan.action === 'sell' && result.outcome === 'confirmed') {
          try {
            const { log } = require('../utils/utils');
            const income = result.rewards.map(row => `${row.name}×${row.count}`).join('、');
            log('牧场', `出售牧场产物已确认 · ${result.completed} 批 · 收益 ${income}`, { module: 'ranch', event: 'ranch_sell_confirmed' });
          } catch { /* Logging does not determine sale confirmation. */ }
        }
        if (expiredBeforeDispatch) {
          if (result.storageWarning) throw error('RANCH_RESULT_UNCONFIRMED', '确认结果未能保存，请刷新牧场核对');
          throw error('RANCH_QUOTE_EXPIRED', EXPIRED_MESSAGE);
        }
        if (plan.mallGiftDay && quote?.autoRevision === undefined && result.outcome === 'confirmed') {
          automationLog(`牧场每日礼包已领取 · ${result.rewards[0].name}×${result.rewards[0].count}`, { event: 'ranch_mall_gift_claimed', action: 'claimMallGift', source: 'manual' });
        }
        if (friend && quote?.autoRevision === undefined && result.outcome === 'confirmed' && !result.replayed) {
          try { require('../utils/utils').log('牧场', `${plan.label}已确认 · ${result.completed} 项`, { module: 'ranch', event: 'ranch_friend_action' }); } catch {}
        }
        const cleanReview = plan.action === 'cleanFriend' && visibleOperation(result, quote).cleanReview;
        return { ...result, ...(cleanReview && { cleanReview }), snapshot,
          refreshRequired: !snapshot && !friend, message: !snapshot && !friend && result.outcome === 'confirmed' ? '操作已确认，页面刷新失败，请稍后刷新' : result.message };
      } finally { inFlight.delete(id); }
    }, undefined, activeScene).catch(failure => {
      if (!operationAttempted && (failure?.isGovernedRejection === true
        || (failure?.isLocalRequestRejection === true && failure.outcome === 'not_sent'))) {
        markOperationNotSent(id);
      }
      throw failure;
    });
    if (!result.storageWarning) result.dailyEarnings = dailyEarnings.summary(data, network.getUserState().gid, now());
    if (result.action === 'claimMallGift' && result.snapshot && model.ranchDay(result.snapshot.serverTime) !== model.ranchDay(now())) {
      return { ...result, snapshot: null, refreshRequired: true,
        message: result.outcome === 'confirmed' ? '操作已确认，礼包日期已切换，请刷新' : result.message };
    }
    if (!autoRunning) scheduleChanged();
    return result;
  }
  function acknowledge(id) {
    if (id && typeof id === 'object' && typeof id.feedReceiptId === 'string' && /^[a-f0-9-]{36}$/.test(id.feedReceiptId)) {
      const receiptId = id.feedReceiptId;
      const data = read();
      const quote = data.quotes.find(row => row.id === receiptId);
      if (!quote) {
        if (data.lastOperation?.id === receiptId) {
          if (data.lastOperation.action === 'cleanFriend') throw error('RANCH_INVALID_ARGUMENT', '此单据不属于牧草核账');
          return visibleOperation(data.lastOperation);
        }
        return { id: receiptId, outcome: 'replanned', completed: 0, message: '旧单据已失效，按当前库存继续，原单不会重发' };
      }
      if (!(quote.action === 'addGrass' || (quote.action === 'buy' && String(quote.input?.shopId) === '6'
        && String(quote.input?.goodsId) === '10001'))) throw error('RANCH_INVALID_ARGUMENT', '此单据不属于牧草核账');
      if (quote.status === 'prepared') cancel(receiptId);
      return visibleOperation(read().quotes.find(row => row.id === receiptId)?.result);
    }
    const data = read(); const op = visibleOperation(data.lastOperation);
    const quote = data.quotes.find(row => row.id === id);
    // A lost HTTP admission can leave only an unconsumed quote. Explicitly
    // cancel it so an older preflight can never dispatch after this response.
    if (quote && (quote.action === 'stealFriend' || quote.autoRevision !== undefined) && !['prepared', 'cancelled'].includes(quote.status)) {
      if (!network.isConnected() || stealAudit.ownerOf(quote) !== String(network.getUserState().gid))
        throw error('RANCH_CONFIRMATION_MISSING', '操作记录暂不可用');
      throw error('RANCH_AUTO_RECONCILING', '程序自动核验此操作');
    }
    if (!unresolved(data) && !inFlight.has(id)) {
      if (quote?.action === 'cleanFriend' && !ownsCleanQuote(quote, origin()))
        throw error('RANCH_CONFIRMATION_MISSING', '清理记录暂不可用');
      if (quote?.status === 'cancelled' && quote.result?.outcome === 'not_sent') return visibleOperation(quote.result);
      if (quote?.status === 'prepared' && cancel(id).cancelled)
        return visibleOperation(read().quotes.find(row => row.id === id).result);
    }
    if (!op || op.id !== id || !['unknown', 'partial'].includes(op.outcome) || inFlight.has(id))
      throw error('RANCH_INVALID_ARGUMENT', '没有可核对的未确认结果');
    if (op.action === 'cleanFriend') throw error('RANCH_AUTO_RECONCILING', '程序正在自动核对好友牧场清理');
    if (op.taskSaleReceipt) throw error('RANCH_AUTO_RECONCILING', '鸡蛋出售已确认，程序将自动刷新任务进度');
    if (quote?.feedBefore || quote?.action === 'addGrass' || op.reconciliation) {
      throw error('RANCH_AUTO_RECONCILING', '牧草账目由程序自动读取并核对');
    }
    if (data.lastObservedOperationId !== op.id)
      throw error('RANCH_REFRESH_REQUIRED', op.friendGid ? '请先刷新本次操作的好友牧场并核对'
        : op.action === 'claimMallGift' ? '请先刷新牧场每日礼包并核对领取状态' : '请先刷新牧场并核对库存与动物状态');
    data.lastOperation = { ...data.lastOperation, outcome: 'acknowledged', message: '已由用户核对，不会重放原请求' }; save(data);
    return visibleOperation(data.lastOperation);
  }
  function feedResult(quote, report, pending) {
    report.report.checking = !report.matches && (quote.feedChecks || 0) < 3 && quoteNow() - quote.feedBefore.at <= feedAudit.OBSERVATION_WINDOW_MS;
    return { ...pending, outcome: report.matches ? 'confirmed' : 'unknown',
      requested: quote.plan.count, completed: report.matches ? quote.plan.count : 0,
      rewards: report.matches ? sumItems(quote.plan.expectedRewards) : [], costs: report.matches ? quote.plan.costItems : [],
      reconciliation: report.report, message: `${report.matches ? '自动核账已确认' : '账目暂未匹配'}。${report.message}` };
  }

  function taskSaleProgressReached(plan, raw) {
    const task = raw?.tasks && model.eggSaleTask(model.taskList(raw.tasks));
    return task?.total === plan.taskSale.total && (task.claimed || BigInt(task.progress) >= BigInt(plan.taskSale.expected));
  }

  function reconcileAutomaticTargets(data, observedId, raw, snapshot) {
    const owner = String(network.getUserState().gid);
    for (const [id, guard] of Object.entries(data.autoOperationHolds || {})) {
      if (guard.owner !== owner) continue;
      const keys = ownAudit.outstanding(guard, snapshot, raw);
      if (keys?.length === 0) delete data.autoOperationHolds[id];
      else if (keys) guard.keys = keys;
    }
    const op = data.lastOperation;
    if (!op || op.id !== observedId || inFlight.has(observedId) || !unresolved(data)) return;
    const quote = data.quotes.find(row => row.id === observedId);
    if (!quote || stealAudit.ownerOf(quote) !== owner) return;
    const guard = ownAudit.create(quote, op) || ownAudit.stalled(quote, op, quoteNow());
    if (!guard) return;
    if (guard.action === 'buy' && !guard.limits) guard.limits = ownAudit.capture(quote.plan, raw);
    const keys = ownAudit.outstanding(guard, snapshot, raw);
    if (!keys) return;
    if (keys.length) (data.autoOperationHolds ||= {})[op.id] = { ...guard, keys };
    const result = { ...op, automatic: quote.autoRevision !== undefined, outcome: 'replanned',
      ...(op.reconciliation && { reconciliation: { ...op.reconciliation, checking: false } }),
      message: keys.length
      ? '已自动核验当前目标，原目标继续防重，其他操作恢复巡查'
      : '已自动核验当前目标，按最新状态恢复巡查' };
    quote.status = result.outcome;
    data.lastOperation = quote.result = result;
    return result;
  }
  function reconcileMallGift(data, raw, observedId) {
    if (!raw.mallGiftDay || raw.mallGiftDay !== model.ranchDay(now())) return null;
    const tracked = pendingGift(data);
    if (tracked && tracked.id === observedId) {
      const offer = model.mallGiftOffer(raw.mallGift, raw.mallGiftDay);
      const changedDay = tracked.plan.mallGiftDay < raw.mallGiftDay;
      if (!changedDay && !(tracked.plan.mallGiftDay === raw.mallGiftDay && offer.status === 'claimed'
        && offer.goodsId === tracked.plan.payload.goods_id && model.mallGiftReward([offer.reward], tracked.plan.expectedRewards[0])))
        return null;
      const result = { ...tracked.operation, automatic: true, outcome: changedDay ? 'replanned' : 'acknowledged',
        message: changedDay ? '昨日礼包已结束，今日按新目录领取' : '已从商城限购确认今日已领，未收到回执的物品不计入收益' };
      const stored = data.quotes.find(row => row.id === tracked.id);
      if (stored) { stored.status = result.outcome; stored.result = result; }
      if (data.lastOperation?.id === tracked.id) data.lastOperation = result;
      tracked.operation = result;
      data.mallGiftAttempt.outcome = changedDay ? 'ended' : 'confirmed';
      return result;
    }
    const entry = data.lastOperation;
    const quote = data.quotes.find(row => row.id === observedId);
    if (quote?.plan?.mallGiftDay && quote.plan.mallGiftDay < raw.mallGiftDay
      && stealAudit.ownerOf(quote) === String(network.getUserState().gid) && entry?.id === observedId
      && !inFlight.has(observedId) && unresolved(data)) {
      const result = { ...entry, automatic: true, outcome: 'replanned', message: '已读取新一天的礼包，昨日原单结束，按实际回执保留收益' };
      quote.status = result.outcome;
      data.lastOperation = quote.result = result;
      return result;
    }
    const attempt = mallGiftAttempt(data, raw.mallGiftDay);
    if (!attempt || attempt.id !== observedId || entry?.id !== observedId || inFlight.has(observedId) || !unresolved(data)) return null;
    const offer = model.mallGiftOffer(raw.mallGift, raw.mallGiftDay);
    if (offer.status !== 'claimed' || offer.goodsId !== quote?.plan?.payload?.goods_id
      || !model.mallGiftReward([offer.reward], quote.plan.expectedRewards[0])) return null;
    const result = { ...entry, outcome: 'acknowledged', message: '商城限购显示今日礼包已领取，到账回执待核实' };
    if (quote) { quote.status = result.outcome; quote.result = result; }
    attempt.outcome = 'confirmed';
    data.lastOperation = result;
    return result;
  }

  function reconcileObserved(data, raw, observedId) {
    const entry = data.lastOperation;
    if (!observedId || entry?.id !== observedId || inFlight.has(observedId) || !unresolved(data)) return null;
    const quote = data.quotes.find(row => row.id === observedId);
    const gid = String(network.getUserState().gid);
    let result;
    if (quote?.plan?.taskSale && entry.taskSaleReceipt === true) {
      if (String(quote.origin).split(':')[0] !== gid || !taskSaleProgressReached(quote.plan, raw)) return null;
      result = { ...entry, outcome: 'confirmed', message: '鸡蛋出售和任务进度均已确认' };
    } else if (feedAudit.legacyFeed(quote, gid)) {
      const observed = feedAudit.observeLegacy(quote, raw, quoteNow());
      if (!observed) return null;
      const { observation, ...update } = observed;
      if (!quote.legacyObservation || observation.at - quote.legacyObservation.at >= feedAudit.RECHECK_INTERVAL_MS)
        quote.legacyObservation = observation;
      result = { ...entry, ...update };
      result.reconciliation.checking = result.outcome === 'unknown' && (quote.feedChecks || 0) < 3;
    } else {
      if (!quote?.feedBefore || quote.feedBefore.owner !== gid) return null;
      const comparison = feedAudit.compare(quote.plan, quote.feedBefore, quote.feedReceipt, raw, quoteNow());
      result = feedResult(quote, comparison, { id: quote.id, action: quote.action, label: quote.plan.label, at: entry.at });
      // The past debit can remain uncertain even when the requested stock or fill level is demonstrably present.
      // Retire that intent separately from a confirmed transaction. Never refund or replay its reserved cost.
      if (!comparison.matches && !quote.feedReceipt?.conflicting) {
        const values = comparison.report;
        const previous = quote.goalObservation;
        const at = quoteNow();
        const met = quote.action === 'buy'
          ? values.observedGrass != null && BigInt(values.observedGrass) >= BigInt(values.expectedGrass)
          : values.observedMachine != null && Number(values.observedMachine) >= quote.plan.count;
        if (met && previous?.met && at - previous.at >= feedAudit.RECHECK_INTERVAL_MS) {
          result.outcome = 'replanned'; result.reconciliation.checking = false;
          result.message = `两次刷新确认目标已达到，历史扣除量仍未核实。原单已结束，按当前库存继续。${comparison.message}`;
        }
        if (!previous || !met || !previous.met || at - previous.at >= feedAudit.RECHECK_INTERVAL_MS)
          quote.goalObservation = { at, met };
      }
    }
    const changed = result.outcome !== entry.outcome || JSON.stringify(entry.reconciliation) !== JSON.stringify(result.reconciliation);
    data.lastOperation = result; quote.result = result; quote.status = result.outcome;
    return changed ? { result, automatic: quote.autoRevision !== undefined } : null;
  }

  function logFeedCheck(update) {
    if (!update) return;
    const { result, automatic } = update;
    if (automatic && result.outcome === 'confirmed') logAutomationResult({ action: result.action }, result);
    else automationLog(result.message, { event: 'ranch_feed_reconciliation', logKind: 'status', result: result.outcome,
      action: result.action, source: automatic ? 'automatic' : 'manual' }, result.outcome === 'unknown');
  }

  function deferCleanRecheck(id, playerOrigin) {
    const data = read();
    const quote = data.quotes.find(row => row.id === id);
    if (!ownsCleanQuote(quote, playerOrigin) || data.lastOperation?.id !== id || !unresolved(data) || inFlight.has(id)) return;
    const { action, payload, resultKeys } = quote.plan;
    const owner = playerOrigin.split(':')[0];
    const result = { ...data.lastOperation, outcome: 'unknown', cleanHeld: true, completed: 0, rewards: [], costs: [] };
    data.friendCleanHolds ||= {};
    data.friendCleanHolds[cleanHoldKey(owner, payload.host_gid)] = { plan: { action, payload, resultKeys }, result };
    data.lastCleanOwner = { id, owner };
    quote.status = result.outcome;
    quote.result = data.lastOperation = result;
    save(data);
  }
  async function recheckUnknownOperation(data) {
    const quote = data.quotes.find(row => row.id === data.lastOperation?.id);
    if (!quote || inFlight.has(quote.id)) return { skipped: true };
    if (quote.autoRevision === undefined && !friends.actions.has(quote.action) && dispatchConnectionReplaced(quote)) {
      const view = quote.plan?.mallGiftDay ? 'mallGift' : quote.plan?.taskSale ? 'tasks' : 'animals';
      await getState(view);
      return { skipped: true };
    }
    if (quote.plan?.upgradeTarget && quote.origin === origin()) {
      const at = quoteNow();
      if (at - (quote.upgradeCheckedAt ?? quote.at) >= RECEIPT_RECHECK_MS) {
        quote.upgradeCheckedAt = at;
        save(data);
        await getState('animals');
      }
      return { skipped: true };
    }
    if (quote.action === 'cleanFriend') {
      const host = data.lastOperation.friendGid;
      const currentOrigin = origin();
      if (!host || !ownsCleanQuote(quote, currentOrigin)) return { skipped: true };
      const at = quoteNow();
      const checks = quote.cleanChecks || 0;
      if (checks >= CLEAN_CHECK_LIMIT) {
        deferCleanRecheck(quote.id, currentOrigin);
        return { skipped: true };
      }
      if (at - (quote.cleanCheckedAt ?? quote.at) < (checks < 3 ? RECEIPT_RECHECK_MS : 5 * 60000))
        return { skipped: true };
      if (!canVisitFriend(host)) {
        if (!quote.cleanDeferredAt) {
          quote.cleanDeferredAt = at;
          save(data);
        } else if (at - quote.cleanDeferredAt >= 300000) deferCleanRecheck(quote.id, currentOrigin);
        return { skipped: true };
      }
      delete quote.cleanDeferredAt;
      quote.cleanChecks = checks + 1;
      quote.cleanCheckedAt = at;
      save(data);
      try { await getFriend(host); }
      finally {
        if (quote.cleanChecks === CLEAN_CHECK_LIMIT && network.isConnected() && currentOrigin === origin())
          deferCleanRecheck(quote.id, currentOrigin);
      }
      return { skipped: true };
    }
    const giftDay = model.ranchDay(now());
    if (quote.plan?.mallGiftDay && stealAudit.ownerOf(quote) === String(network.getUserState().gid)) {
      const checks = quote.mallGiftChecks || 0;
      if (mallGiftReviewDelay(quote) > 0) return { skipped: true };
      quote.mallGiftChecks = checks + 1;
      quote.mallGiftCheckedAt = quoteNow();
      quote.mallGiftCheckedDay = giftDay;
      save(data);
      await getState('mallGift');
      return { skipped: true };
    }
    if (quote.plan?.taskSale && data.lastOperation?.taskSaleReceipt === true) {
      if (quoteNow() - (quote.taskSaleCheckedAt || quote.at) < 30000) return { skipped: true };
      quote.taskSaleCheckedAt = quoteNow();
      quote.taskSaleChecks = (quote.taskSaleChecks || 0) + 1;
      save(data);
      await getState('tasks');
      return { skipped: true };
    }
    const at = quoteNow();
    const gid = String(network.getUserState().gid);
    const legacy = feedAudit.legacyFeed(quote, gid);
    if (!legacy && !quote.feedBefore && !friends.actions.has(quote.action) && stealAudit.ownerOf(quote) === gid) {
      if (at - (quote.autoCheckedAt ?? quote.at) < RECEIPT_RECHECK_MS) return { skipped: true };
      quote.autoCheckedAt = at; save(data);
      await getState(viewFor(quote.action, quote.input), quote.input?.shopId);
      return { skipped: true };
    }
    if (!legacy && (!quote.feedBefore || quote.feedBefore.owner !== gid)) return { skipped: true };
    const expired = !legacy && (at < quote.feedBefore.at || at - quote.feedBefore.at > feedAudit.OBSERVATION_WINDOW_MS);
    const interval = expired || (quote.feedChecks || 0) >= 3 ? 10 * 60000 : feedAudit.RECHECK_INTERVAL_MS;
    if (at - (quote.feedCheckedAt ?? quote.feedBefore?.at ?? 0) < interval) return { skipped: true };
    quote.feedChecks = Math.min(3, (quote.feedChecks || 0) + 1);
    quote.feedCheckedAt = at;
    save(data);
    await getState('animals');
    return { skipped: true };
  }
  function cancel(id) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return { cancelled: false };
    const data = read(); const quote = data.quotes.find(row => row.id === id);
    if (!quote || quote.status !== 'prepared') return { cancelled: false, alreadyDispatched: !!quote && quote.status !== 'prepared' };
    quote.status = 'cancelled'; quote.result = { id, action: quote.action, label: quote.plan.label, outcome: 'not_sent',
      completed: 0, requested: quote.plan.count, message: '已取消尚未发送的操作', at: now() }; save(data);
    if (!autoRunning) scheduleChanged();
    return { cancelled: true };
  }
  async function safe(callback, logReadFailure = true, exposeBudget = !logReadFailure) {
    let quoteId;
    try { return { ok: true, data: await callback(id => { quoteId = id; }) }; }
    catch (failure) {
      const known = /^RANCH_[A-Z_]{1,64}$/.test(failure.code || '') || LOCAL_CODES.has(failure.code);
      const failureStage = readStage(failure);
      const failureKind = readKind(failure);
      if (!known && logReadFailure) {
        try { require('../utils/utils').logWarn('牧场', '牧场读取失败', { module: 'ranch', event: 'ranch_read_failed', failureStage, failureKind }); } catch { /* Diagnostics cannot change request results. */ }
      }
      return { ok: false, failureStage, failureKind, code: known ? (failure.code.startsWith('RANCH_') ? failure.code : `RANCH_${failure.code}`) : 'RANCH_READ_FAILED',
        error: known ? failure.message : `牧场${READ_STAGES[failureStage] || '读取'}失败，请稍后重试`, sceneRecoveryRequired: failure.sceneRecoveryRequired === true,
        ...(exposeBudget && failure.isGovernedRejection === true && { deferred: true,
          ...(failure.governedRetryAt > wallNow() && { retryAfterMs: Math.ceil(failure.governedRetryAt - wallNow()) }) }),
        ...(quoteId && { operationNotSent: true, quoteId }) };
    }
  }
  async function loadFriendRoster(useKnown, force = false, incremental = false) {
    const roster = await stage('friendRoster', 'request', () => readRoster(useKnown, force, incremental));
    return Array.isArray(roster) ? { friends: roster, knownOnly: false } : roster;
  }
  async function getFriends() {
    const scope = origin();
    const roster = await loadFriendRoster(false, true);
    const rows = roster.friends;
    if (scope !== origin()) throw error('RANCH_SESSION_CHANGED', '同步好友名单时连接已变化，请重新刷新');
    updateOwner();
    ranchRosterScope = scope;
    if (canVisitFriend()) {
      const candidates = rows.filter(row => canVisitFriend(row.gid));
      rosterGids = candidates.map(row => row.gid);
      patrol.retain(rosterGids);
      patrol.noteHints(candidates);
      scheduleChanged();
    }
    return { ...roster, friends: rows.map(row => {
      const detail = patrol.detailSummary(row.gid, row.ranchSummary?.observedAt);
      return detail ? { ...row, ranchSummary: detail } : row;
    }) };
  }
  async function friendCandidates(useKnownRoster = false, incremental = false) {
    const self = String(network.getUserState().gid);
    const { friends: roster } = await loadFriendRoster(useKnownRoster, false, incremental);
    ranchRosterScope = origin();
    const targets = new Map();
    for (const row of roster) {
      let gid;
      try { gid = model.positiveId(row?.gid, '好友'); }
      catch { continue; }
      if (gid === self || !canVisitFriend(gid)) continue;
      const signal = farmHints?.scope === ranchRosterScope ? farmHints.rows.get(gid) : null;
      const ranchSummary = signal && signal.observedAt > (row.ranchSummary?.observedAt ?? 0)
        ? signal : row.ranchSummary;
      targets.set(gid, { gid, name: String(row.name || '').slice(0, 42), ranchSummary });
    }
    return [...targets.values()].sort((a, b) => a.gid.length - b.gid.length || a.gid.localeCompare(b.gid));
  }
  async function runFriendTask(action, cursor, canSend) {
    if (!social.ACTIONS.has(action) && !friends.actions.has(action)) throw error('RANCH_INVALID_ARGUMENT', '不支持的好友牧场任务');
    if (!canSend() || !canVisitFriend()) throw error('RANCH_AUTOMATION_PAUSED', '好友牧场任务暂缓');
    if (unresolved(read())) throw error('RANCH_RESULT_UNCONFIRMED', '上一笔牧场操作待核对');
    const candidates = await friendCandidates();
    if (!candidates.length) return { outcome: 'no_friends', nextCursor: cursor };
    const { target, nextCursor } = selectRanchFriend(candidates, cursor, [action]);
    if (!target) return { outcome: 'no_target', nextCursor };
    const taskAdmission = () => canSend() && canVisitFriend(target.gid) && !manualReviewOwns(read(), { friend: true });
    if (!taskAdmission()) throw error('RANCH_AUTOMATION_PAUSED', '好友牧场任务暂缓');
    try {
      return await visitFriend(target.gid, async scene => {
        if (social.ACTIONS.has(action)) {
          const times = await rpc('ranchOpTimes');
          scene.friend.taskPlan = social.plan(action, { ...scene.friend, times });
        } else {
          const offers = action === 'stealFriend' ? scene.friend.stealable : scene.friend.hazards;
          if (offers.length && (action !== 'cleanFriend' || !friendCleanHeld(scene.friend)))
            scene.friend.taskPlan = friends.plan(action, scene.friend);
        }
        if (!scene.friend.taskPlan) return { outcome: 'no_target', nextCursor };
        scene.taskAdmission = taskAdmission;
        scene.assertCurrent();
        const quote = await prepare(action, { hostGid: target.gid }, undefined, undefined, scene);
        const result = await execute(quote.id, () => {}, scene);
        return { ...result, nextCursor };
      }, action === 'placeMosquito' ? 9 : 8);
    } catch (failure) {
      if (failure.code === 'RANCH_FRIEND_UNAVAILABLE') return { outcome: 'no_target', nextCursor };
      throw failure;
    }
  }
  async function runOwnTask(kind, max, canSend) {
    if (!handbook.ACTIONS.has(kind) || !Number.isSafeInteger(max) || max < 1 || max > 50)
      throw error('RANCH_INVALID_ARGUMENT', '不支持的自家牧场任务');
    if (!canSend() || unresolved(read())) throw error('RANCH_AUTOMATION_PAUSED', '自家牧场任务暂缓');
    return withScene(async scene => {
      const raw = await loadRaw(scene.initial, kind === 'gainRanchXp' ? 'tasks' : 'animals');
      const book = kind === 'growAlbum' ? await rpc('ranchBook', { type: 101 }) : null;
      scene.assertCurrent();
      const data = read();
      const { policy } = autoState(data);
      let selected;
      if (kind === 'useCans') {
        const { plan, reason } = cans.planStep(raw, now());
        if (!plan) return { outcome: 'no_target', reason };
        scene.taskPlan = { ...plan, expectedRewards: plan.expectedRewards || [] };
        selected = { action: plan.action, input: {}, preparing: plan.action === 'fillCan' };
      } else {
        selected = handbook.choose(kind, model.normalizeState(raw, now()), { max, reserve: policy.cubReserve, book });
        if (!selected) return { outcome: 'no_target' };
      }
      const type = selected.action === 'place' ? policyTools.targetTypes.cubs[selected.input.itemId] : null;
      scene.taskAdmission = () => canSend() && !manualReviewOwns(read(), { type });
      if (!scene.taskAdmission()) return { outcome: 'not_sent' };
      scene.taskRaw = raw;
      const quote = await prepare(selected.action, selected.input, undefined, undefined, scene);
      const result = await execute(quote.id, () => {}, scene);
      return { ...result, preparing: selected.preparing };
    }, 9);
  }
  function scheduleProductSale(revision, result) {
    if (!(result.outcome === 'confirmed' || result.outcome === 'reconciled' && result.completed > 0)
      || result.replayed || result.sceneRecoveryRequired) return;
    try {
      const data = read();
      const state = autoState(data);
      if (state.revision !== revision || !state.policy.sellProducts) return;
      const slot = policyTools.SLOTS.findIndex(row => row.key === 'sellProducts');
      if (manualReviewOwns(data, policyTools.SLOTS[slot])) return;
      state.cursor = slot;
      data.automation = state;
      save(data);
    } catch { /* The saved regular schedule can continue. */ }
  }
  async function performAutomatic(selected, revision, slot, target, markOperationNotSent, activeScene) {
    const context = { action: selected.action, label: automaticLabel(policyTools.SLOTS[slot]), target, requested: selected.input.count };
    let quoteId;
    try {
      const quote = await prepare(selected.action, selected.input, revision, slot, activeScene);
      quoteId = quote.id;
      context.requested = quote.count;
      const result = await execute(quoteId, markOperationNotSent, activeScene);
      logAutomationResult(context, result);
      return result;
    } catch (failure) {
      if (failure.code === 'RANCH_TARGET_HELD') return { skipped: true };
      let recorded;
      try {
        const last = quoteId && read().lastOperation;
        if (last && last.id === quoteId) recorded = visibleOperation(last);
      } catch { /* Use the preflight disposition if the ledger cannot be read. */ }
      const notSent = AUTOMATION_NOT_SENT.has(failure.code) || failure.isGovernedRejection === true || failure.isLocalRequestRejection === true;
      logAutomationResult(context, recorded, notSent ? 'not_sent' : 'error');
      throw failure;
    }
  }
  async function automateFriend(state, index, markOperationNotSent) {
    const slot = policyTools.SLOTS[index];
    const action = slot.action;
    const steal = action === 'stealFriend';
    let target;
    let candidates;
    const cursor = state.friendCursors[action];
    let nextCursor = cursor;
    let scouting = false;
    try {
      // A predicted shelf gets its own visit at maturity, even if listing
      // is currently out of quota. visitFriend verifies it before any action.
      if (steal) target = patrol.firstDueTarget(canVisitFriend);
      else ({ target, nextCursor } = patrol.knownHelpTarget(rosterGids, cursor, canVisitFriend));
      if (!target) {
        if (steal && now() < rosterRetryAt) return { skipped: true };
        const pageAt = readRoster.nextPageAt?.();
        if (steal && rosterGids?.length && !patrol.hasUnknownTimes(rosterGids)
          && !patrol.hasStealHint() && (!pageAt || pageAt > wallNow())) return { skipped: true };
        candidates = await friendCandidates(steal && patrol.hasStealHint(), true);
      }
      const latest = read();
      if (!canAutomate() || !canVisitFriend() || unresolved(latest) || latest.automation?.revision !== state.revision)
        return { skipped: true };
      if (candidates) {
        rosterGids = candidates.map(row => row.gid);
        patrol.retain(rosterGids);
        ({ target, nextCursor, scouting } = patrol.select(candidates, cursor, {
          steal, help: !steal, discover: true, discoveryDue: steal && friendDiscoveryAt <= now(),
        }));
      }
      if (!target) {
        noteAutoStatus(slot, candidates.length ? 'no_friend_targets' : 'no_ranch_friends', state.revision);
        return { skipped: true };
      }
      const scan = await visitFriend(target.gid, async scene => {
        const friendName = target.name || String(scene.friend.name || '').slice(0, 42);
        if (!steal && friendCleanHeld(scene.friend)) {
          patrol.consume(target.gid, action);
          noteAutoStatus(slot, 'result_unconfirmed', state.revision, { friendName });
          return {};
        }
        const targets = steal ? scene.friend.stealable : scene.friend.hazards;
        if (!targets.length) {
          noteAutoStatus(slot, 'no_friend_targets', state.revision);
          return {};
        }
        if (steal && !targets.some(offer => patrol.eligibleShelf(target.gid, offer))) return {};
        const operation = await performAutomatic({ action, input: { hostGid: target.gid } },
          state.revision, index, friendName, markOperationNotSent, scene);
        noteAutoStatus(slot, undefined, state.revision);
        return { operation };
      }, steal ? STEAL_VISIT_CALLS : 7);
      patrol.finishTurn(scouting);
      const next = steal && patrol.firstDueTarget(canVisitFriend);
      const anotherFriendDue = !!next && next.gid !== target.gid && !scan.sceneRecoveryRequired;
      if (!scan.operation) return { skipped: true, anotherFriendDue, sceneRecoveryRequired: scan.sceneRecoveryRequired };
      const result = { ...scan.operation, results: [scan.operation], anotherFriendDue, sceneRecoveryRequired: scan.sceneRecoveryRequired };
      if (steal) scheduleProductSale(state.revision, result);
      return result;
    } catch (failure) {
      if (failure.code === 'RANCH_AUTOMATION_PAUSED') throw failure;
      const reason = failure.code === 'RANCH_FRIEND_UNAVAILABLE' ? 'friend_unavailable' : AUTO_SCAN_REASONS[failure.code]
        || (failure.isGovernedRejection ? 'request_budget' : 'read_failed');
      const deferred = ['farm_priority', 'request_budget', 'scene_recovery', 'scene_busy'].includes(reason);
      if (deferred) nextCursor = cursor;
      else if (target) patrol.unavailable(target.gid);
      noteAutoStatus(slot, reason, state.revision, { friendName: target?.name, failure });
      if (steal && failure.ranchStage === 'friendRoster' && failure.isGovernedRejection && failure.governedReason === 'budget_method') {
        const retry = readRoster.nextPageAt?.() || failure.governedRetryAt;
        rosterRetryAt = now() + (retry > wallNow() ? retry - wallNow() : randomInterval(2000, 4000));
        return { skipped: true };
      }
      if (steal && (deferred || !target)) friendRetryAt = now() + randomInterval(3000, 12_000);
      if (reason === 'friend_unavailable') return { skipped: true };
      throw failure;
    } finally {
      const latest = read();
      if (latest.automation?.revision === state.revision) {
        // Only the ranch steal turn consumes its own discovery deadline.
        if (steal && friendRetryAt <= now() && friendDiscoveryAt <= now())
          friendDiscoveryAt = now() + rediscoveryDelay();
        latest.automation.friendCursors = { ...state.friendCursors, [action]: nextCursor };
        latest.automation.friendCursor = nextCursor;
        latest.automation.friendRotationPending = false;
        saveFriendPatrol(latest);
      }
    }
  }
  async function automate(markOperationNotSent, lane = 'farm') {
    if (autoRunning || !canAutomate()) return { skipped: true, deferred: true };
    updateOwner();
    const data = read(); const state = autoState(data);
    const gift = lane === 'farm' && pendingGift(data);
    if (gift && mallGiftReviewDelay(gift) <= 0) {
      gift.mallGiftChecks = Math.min(3, gift.mallGiftChecks + 1);
      gift.mallGiftCheckedAt = quoteNow();
      gift.mallGiftCheckedDay = model.ranchDay(now());
      save(data);
      autoRunning = true;
      try { await getState('mallGift'); return { skipped: true }; }
      finally { autoRunning = false; }
    }
    const review = lane === 'farm' && nextStealReview(data);
    if (review && review.review.nextAt <= quoteNow()) {
      stealAudit.postpone(review.review, quoteNow());
      save(data);
      autoRunning = true;
      try { await getFriend(review.host, true); return { skipped: true }; }
      finally { autoRunning = false; }
    }
    if (unresolved(data)) {
      if (lane !== 'farm') return { skipped: true };
      for (const slot of FRIEND_SLOTS) {
        if (state.policy.enabled && policyTools.slotEnabled(state.policy, policyTools.SLOTS[slot]))
          noteAutoStatus(policyTools.SLOTS[slot], 'result_unconfirmed', state.revision);
      }
      autoRunning = true;
      try { return await recheckUnknownOperation(read()); } finally { autoRunning = false; }
    }
    if (!state.policy.enabled || !['farm', 'help', 'steal'].includes(lane)) return { skipped: true };
    autoRunning = true;
    let viewedSlot;
    let attemptingAction = false;
    try {
      const { SLOTS } = policyTools;
      if (lane !== 'farm') {
        const help = lane === 'help';
        const index = SLOTS.findIndex(slot => slot.action === (help ? 'cleanFriend' : 'stealFriend'));
        const slot = SLOTS[index];
        if (!policyTools.slotEnabled(state.policy, slot) || (!help && friendRetryAt > now())) return { skipped: true };
        if (!canVisitFriend() || manualReviewOwns(data, slot)) {
          noteAutoStatus(slot, canVisitFriend() ? 'manual_review' : 'friend_quiet', state.revision);
          return { skipped: true };
        }
        return await automateFriend(state, index, markOperationNotSent);
      }
      const at = now();
      const giftDue = mallGiftDueAt(data, at) <= at;
      const eligibleSlots = SLOTS.flatMap((slot, index) =>
        !slot.friend && (index === MALL_GIFT_SLOT ? giftDue : policyTools.slotEnabled(state.policy, slot) && !manualReviewOwns(data, slot)) ? [index] : []);
      if (!eligibleSlots.length) return { skipped: true };
      const regularSlot = eligibleSlots.find(i => i >= state.cursor % SLOTS.length) ?? eligibleSlots[0];
      const timedSlot = ownStage.at <= at ? eligibleSlots.find(i => SLOTS[i].key === ownStage.key) : undefined;
      ownStage = { at: Infinity };
      const supplies = husbandry.next(state.policy, i => eligibleSlots.includes(i) ? 0 : Infinity, at);
      const stockSlot = supplies.at <= at ? supplies.index : undefined;
      const cursor = timedSlot ?? (giftDue ? MALL_GIFT_SLOT : stockSlot ?? regularSlot);
      if (cursor === regularSlot) state.cursor = (cursor + 1) % SLOTS.length;
      data.automation = state; save(data);
      viewedSlot = SLOTS[cursor];
      const checkingGift = cursor === MALL_GIFT_SLOT;
      if (checkingGift) mallGiftNextCheckAt = Math.min(at + MALL_GIFT_RETRY_MS, model.nextRanchDay(at));
      const { type, feed, view = 'animals' } = viewedSlot;
      const snapshot = await getState(view, state.policy.shopId, (type || feed) && { ...state, type, feed });
      if (checkingGift && snapshot.mallGift?.status === 'claimed') mallGiftNextCheckAt = model.nextRanchDay(at);
      const fresh = autoState(read());
      if (!canAutomate() || fresh.revision !== state.revision) return { skipped: true };
      if (snapshot.sceneRecoveryRequired) {
        noteAutoStatus(viewedSlot, 'scene_recovery', state.revision);
        return { skipped: true, deferred: true };
      }
      const feedSlot = eligibleSlots.find(i => SLOTS[i].feed);
      const urgentFeed = feedSlot !== undefined && cursor !== feedSlot && data.lastOperation?.action !== 'addGrass'
        ? policyTools.chooseSmartFeed(state.policy, snapshot) : null;
      const feedFirst = urgentFeed?.urgent && urgentFeed.selected?.action === 'addGrass';
      const slots = [cursor, ...eligibleSlots.filter(i => i !== cursor && !SLOTS[i].view && !SLOTS[i].type && !SLOTS[i].feed && !SLOTS[i].friend)];
      if (feedFirst) slots.unshift(feedSlot);
      for (const slot of slots) {
        const { selected, reason } = policyTools.inspectAction(state.policy, snapshot, slot, fresh.usage);
        husbandry.attempted(slot, now());
        if (slot === cursor) noteAutoStatus(viewedSlot, reason, state.revision);
        if (!selected) continue;
        if (slot !== cursor) noteAutoStatus(SLOTS[slot], undefined, state.revision);
        attemptingAction = true;
        const result = await performAutomatic(selected, state.revision, slot, automationTarget(selected, snapshot), markOperationNotSent);
        if (checkingGift && result.outcome === 'not_sent') mallGiftNextCheckAt = now() + RECEIPT_RECHECK_MS;
        if (selected.action === 'harvest' && result.snapshot?.inventory?.some(row => row.canSell))
          scheduleProductSale(state.revision, result);
        if (SLOTS[slot].key === 'eggSale' && result.outcome === 'confirmed' && state.policy.tasks) {
          const latest = read(); const current = autoState(latest);
          if (current.revision === state.revision) {
            current.cursor = SLOTS.findIndex(row => row.action === 'claimTasks');
            latest.automation = current; save(latest);
          }
        }
        if (SLOTS[slot].feed && (selected.action === 'buy' || slot !== cursor)
          && result.outcome === 'confirmed' && !result.replayed && !result.sceneRecoveryRequired) {
          try {
            const latest = read();
            const current = autoState(latest);
            if (current.revision === state.revision) {
              // Use a fresh feeding turn after buying, or resume a slot deferred by an urgent feed.
              current.cursor = selected.action === 'buy' ? slot : cursor;
              latest.automation = current; save(latest);
            }
          } catch { /* The regular timer can continue even if its priority update fails. */ }
        }
        return result;
      }
      return { skipped: true };
    } catch (failure) {
      if (viewedSlot && canAutomate() && (!attemptingAction || AUTO_SCAN_REASONS[failure.code] || failure.isGovernedRejection)) {
        const reason = AUTO_SCAN_REASONS[failure.code] || (failure.isGovernedRejection ? 'request_budget' : 'read_failed');
        noteAutoStatus(viewedSlot, reason, state.revision, { failure });
        if (['read_failed', 'shop_unavailable'].includes(reason)) husbandry.attempted(policyTools.SLOTS.indexOf(viewedSlot), now());
        if (['farm_priority', 'request_budget', 'scene_recovery', 'scene_busy'].includes(reason)) {
          if (viewedSlot.key === 'mallGift') mallGiftNextCheckAt = 0;
          const latest = read();
          if (latest.automation?.revision === state.revision) {
            latest.automation.cursor = policyTools.SLOTS.indexOf(viewedSlot);
            save(latest);
          }
        }
      }
      throw failure;
    } finally { autoRunning = false; }
  }
  function claimedGiftDay() {
    if (!scheduleRecord || !network.isConnected()) return null;
    const day = model.ranchDay(now());
    return mallGiftAttempt(scheduleRecord, day)?.outcome === 'confirmed' ? day : null;
  }
  function currentDailyEarnings() {
    if (!scheduleRecord || !network.isConnected()) return null;
    return dailyEarnings.summary(scheduleRecord, network.getUserState().gid, now());
  }
  function stateRevision() {
    return patrolOwner === String(network.getUserState().gid) && patrolSocket === network.getWs() && network.isConnected() ? automaticRevision : 0;
  }
  return { schedule, observeRoster, claimedGiftDay, currentDailyEarnings, harvestRemainSec, stateRevision, getFriends: () => safe(getFriends, true, true), getState: (view, shopId) => safe(() => getState(view, shopId, undefined, true)),
    getFriend: (host, lookup) => safe(() => getFriend(host, lookup), true, lookup === true),
    getCleanOperation: id => safe(() => getCleanOperation(id), false), getOperation: id => safe(() => getOperation(id), false),
    reportFriendPanel: () => safe(reportFriendPanel),
    runFriendTask: (...args) => safe(() => runFriendTask(...args), false),
    runOwnTask: (...args) => safe(() => runOwnTask(...args), false),
    prepare: (action, input, revision, slot) => safe(() => prepare(action, input, revision, slot)),
    getAutomation: () => safe(getAutomation), setAutomation: value => safe(() => setAutomation(value)), automate: lane => safe(mark => automate(mark, lane), false),
    execute: id => safe(markOperationNotSent => execute(id, markOperationNotSent)),
    cancel: (...args) => safe(() => cancel(...args)), acknowledge: (...args) => safe(() => acknowledge(...args)) };
}
let instance;
function service() {
  if (!instance) {
    const account = String(process.env.FARM_ACCOUNT_ID || '');
    if (!account) throw error('RANCH_ACCOUNT_REQUIRED', '牧场请求未绑定账号');
    const suffix = crypto.createHash('sha256').update(account).digest('hex').slice(0, 24);
    instance = createRanchService({ network: require('../utils/network'),
      canAutomate: () => typeof automationAdmission === 'function' && automationAdmission(),
      canVisitFriend: gid => !require('./friend-api').inFriendQuietHours()
        && (gid === undefined || !require('../models/store').getFriendBlacklist(account).some(value => String(value) === gid)),
      file: () => require('../config/runtime-paths').getDataFile(`ranch-operations-${suffix}.json`),
      // Heartbeat clock corrections affect game rules, not the user's review window.
      stealDelay: () => require('../models/store').getStealDelaySeconds(account) * 1000,
      rediscoveryMinutes: () => require('../config/config').CONFIG.stealRediscoveryMinutes ?? null,
      scheduleChanged: () => automationWake?.(),
      quoteNow: () => Math.floor(performance.timeOrigin + performance.now()),
      now: () => require('../utils/utils').getServerTimeMs() });
  }
  return instance;
}
let automationAdmission;
let automationWake;
module.exports = { createRanchService, planIdentity, sumItems,
  runRanchFriendTask: (...args) => service().runFriendTask(...args),
  runRanchOwnTask: (...args) => service().runOwnTask(...args),
  bindRanchAutomation: (callback, wake, farmStealRunning) => {
    require('../runtime/ranch-scene-binding').setFarmStealRunningProbe(farmStealRunning);
    automationAdmission = callback;
    automationWake = wake;
    require('./friend-api').setRanchRosterListener(snapshot => instance?.observeRoster(snapshot));
  },
  getRanchSchedule: () => service().schedule(),
  getRanchClaimedGiftDay: () => instance?.claimedGiftDay() ?? null,
  getRanchStateRevision: () => instance?.stateRevision() ?? 0,
  getRanchDailyEarnings: () => instance?.currentDailyEarnings() ?? null,
  getRanchHarvestRemainSec: () => instance?.harvestRemainSec() ?? null,
  runRanchAutomation: lane => service().automate(lane), getRanchAutomation: () => service().getAutomation(),
  setRanchAutomation: value => service().setAutomation(value),
  getRanchState: (...args) => service().getState(...args), getRanchFriends: () => service().getFriends(), getRanchFriend: (...args) => service().getFriend(...args), prepareRanchAction: (...args) => service().prepare(...args),
  getRanchCleanOperation: id => service().getCleanOperation(id),
  getRanchOperation: id => service().getOperation(id),
  reportRanchFriendPanel: () => service().reportFriendPanel(),
  operateRanch: id => service().execute(id), cancelRanchAction: id => service().cancel(id), acknowledgeRanch: id => service().acknowledge(id) };
if (process.env.FARM_SESSION_BUSINESS === '1') {
  const { wrapBusinessFunction } = require('./business-state');
  for (const name of ['runRanchAutomation', 'runRanchFriendTask', 'runRanchOwnTask', 'getRanchState', 'getRanchFriends', 'getRanchFriend', 'getRanchCleanOperation', 'getRanchOperation', 'reportRanchFriendPanel', 'prepareRanchAction', 'operateRanch', 'acknowledgeRanch', 'setRanchAutomation'])
    module.exports[name] = wrapBusinessFunction(`ranch:${name}`, module.exports[name]);
}
