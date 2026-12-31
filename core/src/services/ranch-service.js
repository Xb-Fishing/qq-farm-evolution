'use strict';
const { createRanchOperationStore } = require('./ranch-operation-store');
const { planIdentity, sumItems, verifyReply, claimTaskEvidence } = require('./ranch-operation-receipt');
const { createAutomationStatus, automaticLabel, automationLog, automationTarget, logAutomationResult, readFailure, readMessage } = require('./ranch-automation-log');
const crypto = require('node:crypto');
const codec = require('./ranch-codec');
const model = require('./ranch-model');
const growth = require('./ranch-growth');
const market = require('./ranch-market');
const forage = require('./ranch-forage');
const dailyEarnings = require('./ranch-daily-earnings');
const feedAudit = require('./ranch-feed-reconciliation');
const friends = require('./ranch-friend');
const stealAudit = require('./ranch-steal-reconciliation');
const ownAudit = require('./ranch-own-operation-review');
const social = require('./ranch-social');
const handbook = require('./ranch-handbook');
const cans = require('./ranch-task-cans');
const { classifyWriteFailure, strictBudgetRejection } = require('./operation-error-meta');
const { writeOutcomeUncertain } = require('../runtime/session-codec');
const policyTools = require('./ranch-policy');
const { createHusbandryQueue } = require('./ranch-husbandry');
const { getGameRequestDeferral } = require('../utils/game-request-deferral');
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
const READ_CALLS = { album: 7, shine: 7, lab: 6, exhibit: 6, animals: 5, overview: 7, tasks: 6, shop: 7, market: 7, mallGift: 7 };
const { createMallGiftReview, MALL_GIFT_SLOT } = require('./ranch-mall-gift');
const { reviewDelay, CLEAN_CHECK_LIMIT, CLEAN_DEFER_MS, QUICK_REVIEWS } = require('./ranch-receipt-policy');
const STEAL_VISIT_CALLS = 8;
const FRIEND_PANEL_TASK_ID = '300008';
const FRIEND_PANEL_TASK_RECHECK_MS = 30000;
// Age relaxes the currency lock for unrelated purchases only. Delivery clears the product lock.
const BUY_HOLD_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const FRIEND_SLOTS = policyTools.SLOTS.flatMap((slot, index) => slot.friend ? [index] : []);
const upgradeHoldKey = (owner, instance, action) => `${owner}:${instance}:${action}`;
const AUTO_SCAN_REASONS = { RANCH_FARM_PRIORITY: 'farm_priority', RANCH_BUDGET_BUSY: 'request_budget',
  RANCH_SCENE_RECOVERING: 'scene_recovery', RANCH_SHOP_UNAVAILABLE: 'shop_unavailable',
  RANCH_BUSY: 'scene_busy', RANCH_FARM_BUSY: 'scene_busy' };
const AUTOMATION_NOT_SENT = new Set(['RANCH_AUTOMATION_PAUSED', 'RANCH_STATE_CHANGED', 'RANCH_QUOTE_EXPIRED',
  'RANCH_RESULT_UNCONFIRMED', 'RANCH_FARM_PRIORITY', 'RANCH_BUDGET_BUSY', 'RANCH_MANUAL_REVIEW', 'RANCH_NO_ELIGIBLE_TARGET']);
function selectRanchFriend(candidates, cursor, actions, now) {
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

/** Intents are persisted before writes; a late response or process replacement never replays them. */
function createRanchService({ network, file, readFarmBag, now = Date.now, quoteNow = now, canAutomate = () => false, canQuiet = () => false,
  getFriendTargets, canVisitFriend = () => true, wallNow = Date.now, stealDelay = () => 0,
  randomInterval = gaussianInt, rediscoveryMinutes = () => null, scheduleChanged: notifyScheduler = () => {} }) {
  const sockets = new WeakMap();
  const inFlight = new Set();
  let autoRunning = false;
  let activePatrolTarget;
  const rediscoveryDelay = () => stealRediscoveryDelayMs(randomInterval, rediscoveryMinutes());
  const patrol = createFriendPatrol({ now, wallNow, stealDelay, rediscoveryDelay });
  const husbandry = createHusbandryQueue();
  let ownStage = { at: Infinity };
  let harvest;
  let quietAt;
  let displayRetryAt = 0;
  let salePause;
  let canFollow;
  let automaticRevision = 0;
  function markAutomaticChange() {
    automaticRevision = Math.max(automaticRevision + 1, wallNow());
  }
  const gifts = createMallGiftReview({ network, now, quoteNow, inFlight, manualReviewOwns, unresolved });
  let mosquitoRetryAt = 0;
  let yieldToClean = false;
  let friendRetryAt = 0;
  let rosterRetryAt = 0;
  let friendDiscoveryAt = 0;
  let lastDiscoveryMinutes;
  let rosterGids = null;
  let ranchRosterScope;
  let farmHints;
  const { read: readStored, save } = createRanchOperationStore({
    file, now, gifts, owner: () => network.isConnected?.() ? network.getUserState()?.gid : undefined,
    onSaved: data => { scheduleRecord = data; },
  });
  function read() {
    const data = readStored();
    if (data.upgradeHolds) return data;
    const holds = {};
    for (const quote of data.quotes) {
      const target = quote.plan?.upgradeTarget;
      const owner = stealAudit.ownerOf(quote);
      if (!target || !owner || !policyTools.upgradeActions.has(quote.action)) continue;
      const key = upgradeHoldKey(owner, target.instanceId, quote.action);
      if (['pending', 'unknown', 'partial', 'replanned', 'connection_closed', 'acknowledged'].includes(quote.status)) {
        holds[key] = { ...target, owner, id: quote.id, action: quote.action, checking: true };
      } else if (quote.status === 'confirmed') {
        delete holds[key];
        const started = upgradeHoldKey(owner, target.instanceId, 'upgrade');
        if (quote.action === 'completeUpgrade' && holds[started]?.toId === target.toId) delete holds[started];
      }
    }
    if (Object.keys(holds).length) data.upgradeHolds = holds;
    return data;
  }
  const grass = forage.createForageController({ read, save, now, network, canAutomate, autoState, unresolved,
    load: () => getState('animals'), dayKey: policyTools.dayKey });
  function grassHarvested() {
    if (!scheduleRecord?.automation?.policy.enabled || !scheduleRecord.automation.policy.growGrass) return;
    grass.invalidate();
    husbandry.grassHarvested(now());
    quietAt = Math.min(quietAt ?? Infinity, now() + 3000);
    scheduleChanged();
  }
  const { noteAutoStatus, resetReportedStatuses } = createAutomationStatus({ read, save, wallNow });
  const readRoster = getFriendTargets || require('./ranch-friend-roster').createRanchFriendRoster({
    checkManualResume() {
      if (!canAutomate() || !canVisitFriend()) throw error('RANCH_AUTOMATION_PAUSED', '好友巡查已暂停，请稍后刷新');
    },
    onRead({ checked, total, canSteal, canHelp, complete, pagesComplete = complete }) {
      const message = complete ? '' : pagesComplete ? ' · 分页已完成，部分好友未返回牧场摘要' : ' · 下次接着核对';
      automationLog(`好友牧场名单已核对 ${checked}/${total} 人 · 可采摘 ${canSteal} 人 · 可清理 ${canHelp} 人${message}`,
        { event: 'ranch_roster_scan', logKind: 'query', result: complete ? 'complete' : 'partial', pagesComplete, checked, total, canSteal, canHelp });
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
  function operationReviewDelay(quote, op) {
    if (!quote || inFlight.has(op.id) || !network.isConnected()
      || stealAudit.ownerOf(quote) !== String(network.getUserState().gid)) return Infinity;
    if (quote.plan?.mallGiftDay) return gifts.reviewDelay(quote);
    const canVisit = !quote.cleanDeferredAt || canVisitFriend(op.friendGid);
    return reviewDelay(quote, op, quoteNow(), canVisit);
  }
  function quietSlots(data, includeHeld = false) {
    const policy = data.automation?.policy;
    return policy?.enabled ? policyTools.quietSlots.filter(index => {
      const slot = policyTools.SLOTS[index];
      return policyTools.slotEnabled(policy, slot) && (includeHeld || !manualReviewExpiry(data, slot, true));
    }) : [];
  }

  function quietReview(quote) {
    return quote?.autoRevision !== undefined && policyTools.quietAction(quote.autoSlot, quote.action);
  }

  function schedule() {
    scheduleRecord ??= read();
    const state = scheduleRecord.automation;
    const review = nextStealReview(scheduleRecord);
    const gift = gifts.pending(scheduleRecord);
    const reviewAt = Math.min(review ? wallNow() + Math.max(0, review.review.nextAt - quoteNow()) : Infinity,
      gift ? wallNow() + gifts.reviewDelay(gift) : Infinity);
    if (unresolved(scheduleRecord)) {
      const op = scheduleRecord.lastOperation;
      const quote = scheduleRecord.quotes.find(row => row.id === op.id);
      const checkAt = wallNow() + operationReviewDelay(quote, op);
      const due = Math.min(reviewAt, checkAt);
      if (canQuiet() && quietReview(quote)) return { farm: true, farmAt: due, quietAt: checkAt };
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
    const jobs = canQuiet() ? quietSlots(scheduleRecord, true) : [];
    let quietDue = Infinity;
    if (jobs.length) {
      quietAt ??= at + 30000;
      const releases = jobs.map(index => manualReviewExpiry(scheduleRecord, policyTools.SLOTS[index], true));
      const firstRelease = Math.min(...releases);
      quietDue = firstRelease ? at + Math.max(0, firstRelease - quoteNow()) : quietAt;
    }
    const pageAt = timedSteal && readRoster.nextPageAt?.();
    const rosterAt = Math.min(discover ? friendDiscoveryAt : Infinity, pageAt ? pageAt - offset : Infinity);
    const nextSteal = Math.min(knownStealAt, Math.max(rosterRetryAt, rosterAt));
    return { ...(jobs.length && { quietAt: quietDue + offset }), farm: farm || !!review || !!gift, help: policy.friendClean || !!policy.friendMosquito, steal,
      farmAt: Math.min(reviewAt, supplies.at + offset, timedFarm ? ownStage.at + offset : Infinity,
        gifts.dueAt(scheduleRecord, at) + offset, displayDeadline(scheduleRecord, at) + offset,
        canDeadline(scheduleRecord, at) + offset),
      knownStealAt: knownStealAt + offset, stealAt: Math.max(friendRetryAt, nextSteal) + offset, partial };
  }
  function removeFriend(value) {
    const gid = String(value);
    if (activePatrolTarget === gid) activePatrolTarget = undefined;
    readRoster.remove?.(gid);
    farmHints?.rows.delete(gid);
    if (rosterGids) rosterGids = rosterGids.filter(id => id !== gid);
    patrol.remove(gid);
    try {
      const data = read();
      const saved = data.friendPatrol;
      if (saved?.owner === String(network.getUserState()?.gid) && saved.transitions?.some(row => row.gid === gid)) {
        saved.transitions = saved.transitions.filter(row => row.gid !== gid);
        save(data);
      }
    } finally {
      scheduleChanged();
    }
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
  function canDeadline(data, at) {
    if (!canFollow || canFollow.revision !== data.automation?.revision || canFollow.day !== policyTools.dayKey(at)
      || !data.automation.policy.canEnabled || canFollow.owner !== patrolOwner || canFollow.socket !== patrolSocket
      || !network.isConnected() || canHold(data)) return Infinity;
    const held = manualReviewExpiry(data, policyTools.SLOTS.find(slot => slot.cans));
    return Math.max(canFollow.at, held ? at + Math.max(0, held - quoteNow()) : 0);
  }
  function displayDeadline(data, at) {
    if (!data.automation?.policy.harvest || !harvest?.hasLab || !network.isConnected()
      || harvest.owner !== String(network.getUserState().gid) || harvest.socket !== network.getWs()) return Infinity;
    const held = manualReviewExpiry(data, policyTools.SLOTS.find(slot => slot.key === 'shineGifts'));
    return Math.max(harvest.giftsAt, displayRetryAt, held ? at + Math.max(0, held - quoteNow()) : 0);
  }
  function observeOwn(snapshot, data, placement) {
    require('./ranch-shine').observePlacements(data, snapshot, String(network.getUserState().gid), placement);
    const owner = String(network.getUserState().gid);
    const socket = network.getWs();
    const at = now();
    const previous = harvest?.owner === owner && harvest.socket === socket && harvest.hasLab;
    // Animal and shop reads may omit the decor panel. Keep the last verified
    // deadline on this connection, and discover it once on a fresh scene.
    let giftsAt = previous ? harvest.giftsAt : at;
    const ready = snapshot.giftSlots?.some(gift => !data.autoOperationHolds
      || !ownAudit.blocks(data.autoOperationHolds, owner,
        { action: 'claimShineGift', resultKeys: [gift.identity], costItems: [] }));
    if (ready) giftsAt = at;
    else if (snapshot.shine && snapshot.giftSlots) {
      const times = (snapshot.shine.display?.entries || []).map(row => row.production?.nextAt).filter(Boolean);
      const next = Math.min(...times);
      // Allow the server to settle the drop. A stale timer must not spin.
      giftsAt = !Number.isFinite(next) ? at + 15 * 60000 : next > at ? next + 500 : at + 30000;
    }
    harvest = { owner, socket, at: nextHarvestAt(snapshot, at), giftsAt, hasLab: snapshot.shineLabActive === true };
    if (!data.automation?.policy.enabled) return;
    updateOwner();
    forage.observe(data, snapshot, patrolOwner, policyTools.feedDemand);
    grass.observed(data);
    ownStage = ownDeadline(snapshot, data.automation.policy, now());
    husbandry.observe(snapshot, data.automation, now());
    // A due alarm only triggers a fresh read. Do not poll for purchases when
    // stock is empty, or let an earlier upgrade/production hide a feed deadline.
    const { policy, usage } = data.automation;
    const jobs = quietSlots(data, true);
    quietAt = ownDeadline(snapshot, { ...policy, produce: false, upgradeEnabled: false }, at).at;
    if (jobs.some(index => policyTools.inspectAction(policy, snapshot, index, usage, true).selected))
      quietAt = Math.min(quietAt, at + 15000);
  }
  function updateOwner() {
    const owner = String(network.getUserState().gid);
    const socket = network.getWs();
    if (owner === patrolOwner && socket === patrolSocket) return;
    patrolOwner = owner;
    patrolSocket = socket;
    automaticRevision = 0;
    displayRetryAt = 0;
    canFollow = undefined;
    resetReportedStatuses();
    const record = scheduleRecord ??= read();
    patrol.reset(record.friendPatrol?.owner === owner ? record.friendPatrol.transitions : []);
    ownStage = { at: Infinity };
    husbandry.reset();
    quietAt = undefined;
    gifts.reset();
    friendRetryAt = 0;
    rosterRetryAt = 0;
    friendDiscoveryAt = 0;
    rosterGids = null;
    ranchRosterScope = undefined;
    farmHints = undefined;
  }

  function autoState(data) {
    const state = data.automation || { policy: { ...policyTools.DEFAULT_POLICY }, revision: 0, cursor: 0, day: '', usage: {} };
    try {
      state.policy = policyTools.normalizePolicy(state.policy, { fromStorage: true });
      if (state.policy.shineCollectSet && data.shineCollectionOwner !== String(network.getUserState().gid))
        state.policy.shineResearch = false;
      if (state.policy.canEnabled && data.canOwner !== String(network.getUserState().gid))
        state.policy.canEnabled = state.policy.canRefill = false;
      if (state.policy.marketAllGoods && data.marketAllGoodsOwner !== String(network.getUserState().gid))
        state.policy.marketEnabled = false;
      // Discard v2.3.63's private clocks while preserving the rotation, caps and receipts.
      delete state.nextAt;
      delete state.friendNextAt;
      state.friendCursor ??= state.friendCursors?.stealFriend ?? state.friendCursors?.cleanFriend ?? 0;
      state.friendRotationPending = state.friendRotationPending === true;
      state.friendCursors = { stealFriend: state.friendCursors?.stealFriend ?? state.friendCursor,
        cleanFriend: state.friendCursors?.cleanFriend ?? state.friendCursor };
      if (Object.values(state.friendCursors).some(value => !Number.isSafeInteger(value) || value < 0)
        || !Number.isSafeInteger(state.revision) || state.revision < 0
        || !Number.isSafeInteger(state.cursor) || state.cursor < 0 || !state.usage || typeof state.usage !== 'object' || Array.isArray(state.usage)
        || Object.entries(state.usage).some(([key, value]) => !/^(?:mosquito|upgrade:1007|forage:1001|feedCan:700[34]|fillCan:800[23][1-4]|exchange:(?:7002|1007|1008)|research:(?:1002|1007|1008)|(?:buy|place|addGrass|sell):[1-9]\d*|smartFeed:(?:buy:1007|addGrass:7001))$/.test(key) || !/^\d{1,19}$/.test(String(value)))
        || !Number.isSafeInteger(state.friendCursor) || state.friendCursor < 0)
        throw new Error('Invalid automation record');
    } catch { throw error('RANCH_STORAGE_ERROR', '自动化记录不完整，已暂停执行'); }
    if (state.day !== policyTools.dayKey(now())) { state.day = policyTools.dayKey(now()); state.usage = {}; }
    return state;
  }
  function mosquitoReceipt(data, day) {
    const record = data.mosquitoReceipt;
    if (record?.day === day && record.actor === String(network.getUserState().gid)) return record;
  }
  function getAutomation() {
    updateOwner();
    const data = read();
    const state = autoState(data);
    const ownsForage = data.forageOwner === String(network.getUserState().gid);
    return { ...state, ...(ownsForage && { forage: data.forage, forageOrderPending: data.forageOrder?.day === state.day }),
      mosquitoRemaining: mosquitoReceipt(data, state.day)?.remaining,
      mosquitoPending: !!data.mosquitoHold, upgradePending: upgradePending(data), canPending: !!canHold(data),
      targetTypes: policyTools.targetTypes, friendMaturities: patrol.upcoming() };
  }
  function canHold(data) {
    return data.canHolds?.[String(network.getUserState().gid)];
  }
  function observeCan(data, raw, observedId) {
    const hold = canHold(data);
    if (!hold || hold.id !== observedId || inFlight.has(hold.id) || !cans.observed(hold, raw)) return false;
    delete data.canHolds[String(network.getUserState().gid)];
    const quote = data.quotes.find(row => row.id === observedId);
    if (quote && ['pending', 'unknown'].includes(quote.status)) {
      quote.status = 'replanned';
      quote.result = { ...quote.result, outcome: 'replanned', message: '罐头余额与目标已变化，原操作不重发，预留额度保留' };
      if (data.lastOperation?.id === observedId) data.lastOperation = quote.result;
    }
    return true;
  }
  function upgradePending(data) {
    const owner = String(network.getUserState().gid);
    return Object.values(data.upgradeHolds || {}).some(hold => hold.owner === owner && hold.checking);
  }
  function observeUpgradeHolds(data, snapshot) {
    const owner = String(network.getUserState().gid);
    for (const [key, hold] of Object.entries(data.upgradeHolds || {})) {
      if (hold.owner !== owner || inFlight.has(hold.id)) continue;
      const matches = snapshot.facilities.filter(row => row.id === hold.instanceId);
      const [facility] = matches;
      if (matches.length !== 1 || !facility.active || (hold.moduleType !== undefined && facility.moduleType !== hold.moduleType)) continue;
      const installed = facility.facilityId === String(hold.toId) && facility.level === hold.toLevel;
      const advanced = hold.moduleType !== undefined && facility.level > hold.toLevel && facility.upgrade.status !== 'unknown';
      if (installed || advanced) delete data.upgradeHolds[key];
      else if (hold.action === 'upgrade' && facility.facilityId === String(hold.fromId) && facility.level === hold.fromLevel
        && ['in_progress', 'ready'].includes(facility.upgrade.status)) hold.checking = false;
    }
  }
  function checkUpgradeHold(data, owner, plan) {
    if (!plan.upgradeTarget || !data.upgradeHolds) return;
    const { instanceId } = plan.upgradeTarget;
    if (data.upgradeHolds[upgradeHoldKey(owner, instanceId, plan.action)]
      || (plan.action === 'upgrade' && data.upgradeHolds[upgradeHoldKey(owner, instanceId, 'completeUpgrade')]))
      throw error('RANCH_TARGET_HELD', '该设施原升级阶段仍待核对，请刷新设施状态');
  }
  function setAutomation(value) {
    const data = read(); const state = autoState(data);
    let policy;
    try { policy = policyTools.normalizePolicy(value, { previous: state.policy }); }
    catch (failure) { throw error('RANCH_INVALID_ARGUMENT', failure.message); }
    if (policy.friendMosquito && policy.mosquitoTarget === String(network.getUserState().gid))
      throw error('RANCH_INVALID_ARGUMENT', '不能选择自己的牧场');
    const cursor = policy.eggSale && !state.policy.eggSale ? policyTools.SLOTS.findIndex(slot => slot.key === 'eggSale')
      : (policy.smartFeed && !state.policy.smartFeed || policy.growGrass && !state.policy.growGrass) ? policyTools.SLOTS.findIndex(slot => slot.feed)
        : policy.sellProducts && !state.policy.sellProducts ? policyTools.SLOTS.findIndex(slot => slot.key === 'sellProducts') : state.cursor;
    const owner = String(network.getUserState().gid);
    if (!policy.growGrass || !policy.enabled || data.forageOwner !== owner) delete data.forage;
    if (policy.growGrass) data.forageOwner = owner;
    if (policy.shineCollectSet && policy.shineResearch) data.shineCollectionOwner = model.positiveId(owner);
    else delete data.shineCollectionOwner;
    canFollow = undefined;
    if (!policy.canEnabled || data.canOwner !== owner || !policy.canAdditional.length
      || !cans.roomRules(policy).some(room => room.ranchId === state.nextCanRanchId)) delete state.nextCanRanchId;
    if (policy.canEnabled) data.canOwner = model.positiveId(owner);
    if (policy.marketEnabled && policy.marketAllGoods) data.marketAllGoodsOwner = model.positiveId(owner);
    grass.invalidate();
    data.automation = { ...state, policy, revision: state.revision + 1, cursor };
    if (!policy.enabled) delete data.automationStatuses;
    else if (data.automationStatuses) {
      for (const slot of policyTools.SLOTS) if (!policyTools.slotEnabled(policy, slot)) delete data.automationStatuses[slot.key];
    }
    ownStage = { at: Infinity };
    husbandry.reset();
    quietAt = undefined;
    if (!state.policy.enabled || !state.policy.mallGift || !policy.mallGift) gifts.reset();
    friendRetryAt = 0;
    if (!policy.enabled || !policy.friendSteal) friendDiscoveryAt = 0;
    save(data);
    scheduleChanged();
    return getAutomation();
  }
  function manualReviewOwns(data, slot) {
    return Boolean(manualReviewExpiry(data, slot));
  }
  function manualReviewExpiry(data, slot, quiet = false) {
    if (quiet && ['harvest', 'addGrass', 'place'].includes(slot?.action)) {
      return data.quotes.findLast(quote => quote.action === slot.action && quote.origin === origin()
        && quote.autoRevision === undefined && quote.status === 'prepared' && quote.expiresAt > quoteNow())?.expiresAt || 0;
    }
    if (!slot?.shine && !slot?.type && !slot?.feed && !slot?.friend && !slot?.upgrade && !slot?.cans && !['sell', 'claimMallGift', 'claimAlbum'].includes(slot?.action)) return 0;
    const held = data.quotes.findLast(quote => {
      if (quote.autoRevision !== undefined || quote.status !== 'prepared' || quote.expiresAt <= quoteNow()) return false;
      if (slot.shine || ['sell', 'claimMallGift', 'claimAlbum'].includes(slot.action)) return quote.action === slot.action && quote.origin === origin();
      if (slot.upgrade) return policyTools.upgradeActions.has(quote.action)
        && policyTools.upgradeTargets(data.automation?.policy || {}).some(row => row.facilityId === quote.input.facilityId)
        && quote.origin === origin();
      if (slot.friend) return friends.actions.has(quote.action) && quote.origin === origin();
      if (slot.cans) return Object.hasOwn(cans.ROUTES, quote.action) && quote.origin === origin();
      if (slot.feed) return (quote.action === 'addGrass' || (quote.action === 'buy'
        && String(quote.input?.shopId) === policyTools.FEED_SHOP && String(quote.input?.goodsId) === policyTools.FEED_GOODS))
        && quote.origin === origin();
      const targetType = quote.action === 'buy' ? policyTools.targetTypes.goods[quote.input?.goodsId]
        : quote.action === 'place' ? policyTools.targetTypes.cubs[quote.input?.itemId] : undefined;
      return slot.type === targetType && quote.origin === origin();
    });
    return held?.expiresAt || 0;
  }
  function admitted(action, slot, quiet) {
    return quiet ? policyTools.quietAction(slot, action) && canQuiet() : canAutomate();
  }
  function checkAutomaticAction(data, action, revision, slot, input, quiet) {
    const state = autoState(data);
    const automationSlot = policyTools.SLOTS[slot];
    if (manualReviewExpiry(data, automationSlot, quiet))
      throw error('RANCH_AUTOMATION_PAUSED', automationSlot.feed ? '牧草操作正在手动确认，智能供草暂缓'
        : automationSlot.action === 'sell' ? '出售正在手动确认，自动出售暂缓'
          : automationSlot.action === 'claimAlbum' ? '正在确认图鉴奖励，自动领取暂缓'
          : automationSlot.action === 'claimMallGift' ? '礼包正在手动确认，自动领取暂缓'
          : automationSlot.upgrade ? '设施升级正在手动确认，自动升级暂缓'
            : automationSlot.cans ? '罐头使用正在手动确认，自动加速暂缓'
            : automationSlot.friend ? '好友牧场操作正在手动确认，自动巡查暂缓' : '同类幼崽正在手动确认，智能补栏暂缓');
    if (!admitted(action, slot, quiet) || state.revision !== revision || !policyTools.isAutomaticActionEnabled(state.policy, action, slot))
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
      message: value.action === 'placeMosquito' && value.automatic && stealAudit.unsettled(outcome)
        ? '放蚊子结果未确认，暂停捣乱，后续正常访问原好友牧场时核对'
        : cleanReviewStatus === 'deferred' ? '程序将在后续正常访问时核对原目标，期间暂停清理这位好友的牧场'
        : cleanReviewStatus === 'checking' ? '程序将读取好友牧场自动核对，原请求保持单次执行'
          : stealAudit.unsettled(outcome) && value.action === 'stealFriend' ? '程序将自动读取原好友的货架，核验本次采摘'
            : (value.automatic || quote?.autoRevision !== undefined) && stealAudit.unsettled(outcome) && !value.reconciliation
              ? '程序将自动复查本次操作的目标与回执' : value.message || (outcome === 'unknown' ? '上一笔操作结果尚未确认，请刷新核对后再操作' : ''), at: value.at };
  }
  function hasTaskClaimHold(data) {
    const op = data.lastOperation;
    const hold = data.autoOperationHolds?.[op?.id];
    return op?.action === 'claimTasks' && op.outcome === 'unknown' && !inFlight.has(op.id)
      && hold?.action === op.action && hold.keys?.length > 0;
  }
  function unresolved(data) {
    const op = data.lastOperation;
    // The durable target hold fences only this interaction, including after restart.
    if (hasTaskClaimHold(data)) return false;
    if (op?.action === 'exchange' && op.automatic && !inFlight.has(op.id)
      && Object.values(data.marketOrders || {}).some(row => row.id === op.id)) return false;
    if (op?.action === 'placeMosquito' && op.automatic && !inFlight.has(op.id)) return false;
    if (op?.automatic && policyTools.upgradeActions.has(op.action) && !inFlight.has(op.id)) return false;
    if (op?.automatic && Object.hasOwn(cans.ROUTES, op.action) && !inFlight.has(op.id)
      && Object.values(data.canHolds || {}).some(hold => hold.id === op.id)) return false;
    if (op?.action === 'claimMallGift' && gifts.pending(data)?.id === op.id) return false;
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
  async function loadRanchBag(beforeDispatch) {
    const bag = await rpc('bag', { global_scene_id: 2 }, beforeDispatch);
    if (bag.global_scene_id !== 2) throw error('RANCH_RESPONSE_MISMATCH', '牧场背包场景不匹配');
    return bag;
  }
  // A fresh entry with embedded cells leaves room for one read in the
  // existing scene budget. No extra scene switch, purchase, or timer.
  let unlockMemo, growthMemo;
  async function readUnlocks(raw, assertCurrent, { forUpgrade, refresh } = {}) {
    if (!model.needsUnlocks(raw.bag, forUpgrade)) return;
    const exp = model.balance(raw.bag, '1102').total;
    const key = origin();
    const at = now();
    const current = memo => memo?.key === key && memo.exp === exp && at >= memo.at && at - memo.at < 60000;
    const marks = current(unlockMemo) ? unlockMemo.value : null;
    const remember = tasks => {
      const value = model.taskList(tasks).filter(row => row.ranchLevelTarget);
      growthMemo = { key, exp, at, value };
      return value;
    };
    if (raw.tasks) remember(raw.tasks);
    const recent = current(growthMemo) ? growthMemo.value : null;
    if (!forUpgrade) {
      if (!raw.tasks && recent) raw.recentGrowth = recent;
      if (raw.shopId === '5') return;
      if (current(unlockMemo)) raw.cubUnlocks = marks;
    }
    // Between two shop thresholds a growth task can prove the next
    // upgrade. Cached progress can select a read but never pay for it.
    const floor = marks?.last?.level;
    const gate = forUpgrade && model.upgradeLevel(forUpgrade);
    const confirm = forUpgrade && gate > floor && growth.confirmedLevel(recent, marks) >= gate;
    const gap = refresh && marks && !recent && raw.cells.facilities.some(row => {
      const required = model.upgradeLevel(row);
      return required > floor && required < marks.next?.level;
    });
    if (raw.embeddedCells && (confirm || gap)) {
      growthMemo = undefined;
      const reply = await rpc('tasks', { global_scene_id: 2 });
      assertCurrent();
      if (key !== origin()) throw error('RANCH_STATE_CHANGED', '牧场连接已变化，请重新读取');
      const fresh = remember(reply);
      if (growth.confirmedLevel(fresh, marks)) raw.recentGrowth = fresh;
      return;
    }
    if (!forUpgrade && current(unlockMemo)) return;
    if (!forUpgrade && !refresh) return;
    // Preparation and execution must independently confirm any higher gate.
    unlockMemo = undefined;
    if (!raw.embeddedCells) return;
    let reply;
    try {
      reply = await rpc('shop', { shop_id: '5' });
    } catch (failure) {
      assertCurrent();
      if (forUpgrade) throw failure;
      return;
    }
    assertCurrent();
    if (key !== origin()) throw error('RANCH_STATE_CHANGED', '牧场连接已变化，请重新读取');
    const value = model.cubUnlocks(reply);
    raw.cubUnlocks = value;
    unlockMemo = { key, exp, at, value };
  }
  async function loadRaw(initial, view = 'animals', shopId = '5', manualOpen = false) {
    let cells;
    if (initial) cells = (await stage('scene_data', 'decode', () => codec.decode('SceneData', initial))).homestead_cells;
    const embeddedCells = !!cells;
    if (!cells) cells = await rpc('cells');
    if (!Number.isInteger(cells.grid_width) || cells.grid_width <= 0 || !Number.isInteger(cells.grid_height) || cells.grid_height <= 0)
      throw error('RANCH_RESPONSE_MISMATCH', '牧场地块信息未完整提供');
    const bag = await loadRanchBag();
    const raw = { cells, bag, embeddedCells };
    if (initial && view === 'animals') {
      const scene = require('./ranch-shine').sceneDisplay(initial, codec);
      if (scene) raw.sceneExhibit = scene;
    }
    if (view === 'album') {
      raw.album = require('./ranch-shine').active(model.normalizeState(raw, now()).level)
        ? await rpc('ranchBook', { type: 102 }) : null;
      if (raw.album?.type === 102 && raw.album.has_claimable_reward)
        raw.albumLevels = await rpc('albumLevels', { type: 102 });
    }
    if (['shine', 'lab', 'exhibit'].includes(view)) {
      raw.shineView = true;
      const placements = read().shinePlacements;
      if (Array.isArray(placements))
        raw.shinePlacements = placements.filter(p => p?.owner === String(network.getUserState().gid));
      if (require('./ranch-shine').active(model.normalizeState(raw, now()).level)) {
        if (view !== 'exhibit') raw.lab = await rpc('lab');
        if (view === 'shine' && embeddedCells) {
          const shine = require('./ranch-shine');
          if (shine.needsCoopCheck(cells)) {
            try {
              raw.shineCoopCheck = shine.checkCoops(cells, await rpc('cells'));
            } catch (failure) {
              if (failure?.ranchFailureKind !== 'decode') throw failure;
              raw.shineCoopCheck = { complete: false, recovered: 0 };
            }
          }
        }
        if (view !== 'lab') {
          const scene = initial && require('./ranch-shine').sceneDisplay(initial, codec);
          if (scene) raw.sceneExhibit = scene;
          try {
            raw.exhibit = await rpc('exhibit', { kind: 1 });
          } catch (failure) {
            // A malformed secondary reply must not discard the current scene.
            // Transport, session, budget and write failures still propagate.
            if (view !== 'shine' || !scene || failure?.ranchFailureKind !== 'decode') throw failure;
          }
        }
      }
    }
    if (view === 'market') {
      raw.market = await market.load(rpc, codec, now);
      if (raw.market.reply) raw.market.orders = market.currentOrders(read(), String(network.getUserState().gid), raw.market.period);
    }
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
      gifts.apply(raw, read());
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
    const remember = id === '5' && model.needsUnlocks(raw.bag);
    const key = remember ? origin() : null;
    raw.shop = await rpc('shop', { shop_id: id });
    if (remember && key === origin()) {
      unlockMemo = { key, exp: model.balance(raw.bag, '1102').total,
        at: now(), value: model.cubUnlocks(raw.shop) };
    }
  }
  function viewFor(action, input, autoRevision) {
    if (action === 'research' && autoRevision !== undefined && input?.collectSet === true) return 'shine';
    if (action === 'research' || action === 'activateLab') return 'lab';
    if (action === 'displayShine' || action === 'claimShineGift') return 'exhibit';
    if (action === 'claimAlbum') return 'album';
    if (action === 'claimMallGift') return 'mallGift';
    if (action === 'exchange') return 'market';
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
    const hold = data.mosquitoHold;
    // A fresh visit can retire the intent but cannot manufacture a reward receipt.
    const observed = hold && !inFlight.has(hold.id) && hold.actor === self && hold.host === host
      && detail.ranches.some(room => room.ranch_inst_id === hold.ranchId && room.husbandry_type === hold.husbandryType
        && room.hazards.some(row => row.hazard_type === 1 && row.owner === self && !hold.hazardIds.includes(row.hazard_id)));
    if (observed) delete data.mosquitoHold;
    if (changed || observed) save(data);
    if (result) friend.stealOperation = visibleOperation(result);
    if (result && !finishingId) automationLog(result.message, { event: 'ranch_automation_status', logKind: 'status', reason: 'friend_steal_reconciled',
      action: 'stealFriend', result: result.outcome, completed: result.completed, requested: result.requested,
      shelfReview: result.shelfReview });
    updateOwner();
    friend.stealable = patrol.observe({ ...friend, detail });
    return { friend, result };
  }
  async function visitFriend(hostGid, callback, maxCalls = 7, { beforeEnter, backgroundFriend } = {}) {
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
        if (backgroundFriend) beforeEnter?.();
        friends.verifyEntry(entry, host);
        const detail = await rpc('friendDetail', { host_gid: host });
        context.assertCurrent();
        if (visitOrigin !== origin()) throw error('RANCH_SESSION_CHANGED', '账号连接已变化');
        if (backgroundFriend) beforeEnter?.();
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
    }, maxCalls, backgroundFriend);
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
    }, 7, { beforeEnter: checkLookup });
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
  async function loadAction(initial, action, input, assertCurrent, rechecking = false, autoSlot, autoRevision, friend, activeScene, quiet) {
    if (friend && social.ACTIONS.has(action)) return { raw: null, plan: friend.taskPlan };
    if (friend) {
      if (autoRevision !== undefined && action === 'stealFriend')
        return { raw: null, plan: friends.plan(action, { ...friend,
          stealable: friend.stealable.filter(offer => patrol.eligibleShelf(friend.host, offer)) }) };
      if (action === 'cleanFriend' && friendCleanHeld(friend))
        throw error('RANCH_RESULT_UNCONFIRMED', '本好友上次清理结果仍未知，原目标消失后才能再次清理');
      return { raw: null, plan: friends.plan(action, friend) };
    }
    const raw = activeScene?.taskRaw || await loadRaw(initial, viewFor(action, input, autoRevision), input.shopId);
    assertCurrent();
    if (activeScene?.taskPlan?.action === action) return { raw, plan: activeScene.taskPlan };
    try {
      const stockType = action === 'place' && policyTools.SLOTS[autoSlot]?.type;
      if (stockType && !quiet) {
        const { policy, usage } = checkAutomaticAction(read(), action, autoRevision, autoSlot);
        const state = model.normalizeState(raw, now());
        if (policyTools.chooseStock(policy, state, stockType, usage).needsShop === 'place') {
          await loadShop(raw, policyTools.STOCK_SHOP);
          assertCurrent();
        }
      }
      if (action === 'upgrade' || (action === 'completeUpgrade' && autoRevision !== undefined)) {
        const facility = model.selectedFacility(raw.cells.facilities, input.facilityId);
        if (action === 'upgrade') await readUnlocks(raw, assertCurrent, { forUpgrade: facility });
        if (facility.state !== 1) throw error('RANCH_UPGRADE_UNAVAILABLE', '设施尚未建成或未就绪');
        raw.facilityDetail = (await rpc('facilityDetail', { instance_id: String(facility.instance_id) })).info;
        assertCurrent();
        if (!raw.facilityDetail) throw error('RANCH_UPGRADE_UNAVAILABLE', '设施详情未确认');
      }
      const heldSaleUids = action === 'sell' && autoRevision !== undefined
        ? ownAudit.heldSaleUids(read().autoOperationHolds, String(network.getUserState().gid)) : undefined;
      return { raw, plan: model.planAction(action, input, raw, now(), heldSaleUids) };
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
  async function withScene(callback, maxCalls = 10, backgroundFriend = false) {
    if (typeof network.withRanchScene !== 'function') throw error('RANCH_CONNECTION_UPDATE_REQUIRED', '当前连接尚未支持牧场，请更新程序后重试');
    return stage('scene', 'request', () => network.withRanchScene(callback, { maxCalls, backgroundFriend }));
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
    const observedGift = gifts.pending(original)?.id;
    const observedCan = canHold(original)?.id;

    let includeDisplay = manualOpen && view === 'animals';
    let entered = false;
    const readView = () => withScene(async ({ initial, assertCurrent }) => {
      entered = true;
      const raw = await loadRaw(initial, view, shopId, manualOpen); assertCurrent();
      await readUnlocks(raw, assertCurrent, { refresh: !scan && (view === 'animals' || view === 'overview') });
      let snapshot = await stage('state', 'normalize', () => model.normalizeState(raw, now()));
      // Some clients omit the decoration panel on entry. Keep animal reads
      // usable if the optional panel fails, and recheck it for any claim.
      if (includeDisplay && snapshot.shineLabActive && !raw.sceneExhibit) {
        try {
          raw.exhibit = await rpc('exhibit', { kind: 1 });
          snapshot.giftSlots = require('./ranch-shine').giftSlots(raw, snapshot.level, now());
        } catch { /* Ordinary harvest remains available. */ }
        assertCurrent();
      }
      const needsShop = scan?.feed ? policyTools.chooseSmartFeed(scan.policy, snapshot).needsShop
        : scan?.type && policyTools.chooseStock(scan.policy, snapshot, scan.type, scan.usage).needsShop;
      if (needsShop) {
        await loadShop(raw, scan.feed ? policyTools.FEED_SHOP : policyTools.STOCK_SHOP);
        assertCurrent();
        snapshot = await stage('state', 'normalize', () => model.normalizeState(raw, now()));
      }
      const data = read();
      observeOwn(snapshot, data);
      observeUpgradeHolds(data, snapshot);
      observeCan(data, raw, observedCan);
      if (view === 'shine' && snapshot.shine?.collection) {
        const { policy, usage, revision } = autoState(data);
        if (policy.enabled && policy.shineResearch && policy.shineCollectSet) {
          const choice = require('./ranch-shine').inspect(policy, snapshot, 'research', usage);
          snapshot.shine.collection.plan = { revision,
            animalId: choice.selected?.input.animalId || null, reason: choice.reason || null };
        }
      }
      snapshot.canPending = !!canHold(data);
      const reconciled = reconcileObserved(data, raw, observedId);
      const giftReconciled = gifts.reconcile(data, raw, observedGift || observedId);
      const replanned = reconcileAutomaticTargets(data, observedId, raw, snapshot);
      if (snapshot.giftSlots?.length && data.autoOperationHolds) {
        const owner = String(network.getUserState().gid);
        snapshot.giftSlots = snapshot.giftSlots.filter(gift => !ownAudit.blocks(data.autoOperationHolds, owner,
          { action: 'claimShineGift', resultKeys: [gift.identity], costItems: [] }));
      }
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
      const latest = visible ? visibleOperation(operation, quote) : null;
      // The common operation review blocks unrelated work. Scope the pending
      // result to its own targets once the ledger holds them separately.
      const targetedReview = hasTaskClaimHold(data)
        || (latest?.automatic && (policyTools.upgradeActions.has(latest.action) || latest.action === 'exchange')
          && ['pending', 'unknown', 'partial'].includes(latest.outcome));
      if ((reconciled || giftReconciled || replanned) && quote?.autoRevision !== undefined) markAutomaticChange();
      return { ...snapshot, view, automaticRevision, upgradePending: upgradePending(data),
        dailyEarnings: dailyEarnings.summary(data, network.getUserState().gid, snapshot.serverTime),
        lastOperation: targetedReview ? null : latest };
    }, READ_CALLS[scan && !scan.inventoryOnly ? 'shop' : view] + Number(includeDisplay));
    const state = await readView().catch(failure => {
      // Only a refused admission can drop the optional read. Never re-enter a scene.
      if (!includeDisplay || entered || failure.code !== 'RANCH_BUDGET_BUSY') throw failure;
      includeDisplay = false;
      return readView();
    });
    if (state.mallGift && model.ranchDay(state.serverTime) !== model.ranchDay(now()))
      throw error('RANCH_STATE_CHANGED', '牧场礼包已切换日期，请刷新后重试');
    if (!autoRunning) scheduleChanged();
    return state;
  }
  async function prepare(action, input = {}, autoRevision, autoSlot, activeScene, quiet = false) {
    if (!['activateLab', 'research', 'displayShine', 'claimShineGift', 'buy', 'place', 'addGrass', 'produce', 'harvest', 'clean', 'sell', 'claimTasks', 'claimMallGift', 'claimAlbum', 'upgrade', 'completeUpgrade'].includes(action)
      && !(action === 'exchange' && autoRevision !== undefined)
      && !friends.actions.has(action) && !(social.ACTIONS.has(action) && activeScene?.friend?.taskPlan)
      && !(Object.hasOwn(cans.ROUTES, action) && activeScene?.taskPlan?.action === action))
      throw error('RANCH_INVALID_ARGUMENT', '不支持的牧场操作');
    // Automatic AddFeed is bounded by the live machine capacity and inventory in planAction and allowance.
    validateInput(input, autoRevision !== undefined && action === 'addGrass');
    const accountOrigin = origin();
    const previous = read();
    if (unresolved(previous)) throw error('RANCH_RESULT_UNCONFIRMED', previous.lastOperation.action === 'cleanFriend'
      ? '程序正在核对上一次好友牧场清理' : '上一笔操作结果待核对，请先刷新并确认');
    if (autoRevision !== undefined) checkAutomaticAction(previous, action, autoRevision, autoSlot, input, quiet);
    const prepared = await inActionScene(action, input, async ({ initial, assertCurrent, friend }) => {
      const { raw, plan } = await loadAction(initial, action, input, assertCurrent, false, autoSlot, autoRevision, friend, activeScene, quiet);
      if (ownAudit.blocks(read().autoOperationHolds, accountOrigin.split(':')[0], plan))
        throw error('RANCH_TARGET_HELD', '程序已核验原目标，等待目标状态变化后再安排同一操作');
      if (origin() !== accountOrigin) throw error('RANCH_SESSION_CHANGED', '账号连接已变化，请重新确认');
      if (plan.count > 50 && ['place', 'produce', 'harvest', 'clean', 'claimTasks'].includes(action))
        throw error('RANCH_INVALID_ARGUMENT', '本次目标数量过多，请分次操作');
      const issuedAt = quoteNow();
      const quote = { id: crypto.randomUUID(), action, input, plan, fingerprint: planIdentity(plan), origin: accountOrigin,
        at: issuedAt, expiresAt: issuedAt + QUOTE_TTL_MS, status: 'prepared' };
      const data = read(); if (unresolved(data)) throw error('RANCH_RESULT_UNCONFIRMED', '上一笔操作尚未确认');
      checkUpgradeHold(data, accountOrigin.split(':')[0], plan);
      if (autoRevision !== undefined) {
        const state = checkAutomaticAction(data, action, autoRevision, autoSlot, input, quiet);
        if (!policyTools.allowance(state.policy, plan, raw, state.usage, autoSlot, now(), state.nextCanRanchId, quiet))
          throw error('RANCH_AUTOMATION_PAUSED', '自动化设置或可用额度已变化');
        quote.autoRevision = autoRevision;
        if (quiet) quote.quiet = true;
        if (autoSlot !== undefined) quote.autoSlot = autoSlot;
      }
      data.quotes = data.quotes.filter(row => row.status !== 'prepared' || row.expiresAt > quoteNow()).slice(-19);
      data.quotes.push(quote); save(data);
      return { id: quote.id, action, label: plan.label, count: plan.count,
        ...(plan.shineTerms?.gift && { gift: plan.shineTerms.gift }),
        costItems: action === 'sell' ? sumItems(plan.costItems, { bySource: true }) : plan.costItems,
        expectedRewards: sumItems(plan.expectedRewards), expiresAt: quote.expiresAt };
    }, READ_CALLS[!quiet && policyTools.SLOTS[autoSlot]?.type ? 'shop' : viewFor(action, input, autoRevision)]
      + (action === 'upgrade' || (action === 'completeUpgrade' && autoRevision !== undefined) ? 1 : 0), activeScene);
    // Device clocks can differ from the game clock. Report time left after scene restoration.
    return { ...prepared, validForMs: Math.min(QUOTE_TTL_MS, Math.max(0, prepared.expiresAt - quoteNow())) };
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
  async function execute(id, markOperationNotSent, activeScene, onSaleRefusal) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw error('RANCH_INVALID_ARGUMENT', '确认记录无效');
    let data = read(); let quote = data.quotes.find(row => row.id === id);
    const replay = checkQuote(data, quote, id);
    if (replay) return replay;
    if (social.ACTIONS.has(quote.action) && (!activeScene?.friend?.taskPlan || !activeScene.taskAdmission))
      throw error('RANCH_INVALID_ARGUMENT', '请从成长手册执行该任务');
    if (Object.hasOwn(cans.ROUTES, quote.action) && (!activeScene?.taskPlan || !activeScene.taskAdmission))
      throw error('RANCH_INVALID_ARGUMENT', '请从成长手册使用罐头');
    if (quote.autoRevision !== undefined) checkAutomaticAction(data, quote.action, quote.autoRevision, quote.autoSlot, quote.input, quote.quiet);
    const reward = market.farmReward(quote.plan);
    let farmBefore = null; let delivery;
    if (reward && readFarmBag && !activeScene) {
      if (origin() !== quote.origin) throw error('RANCH_SESSION_CHANGED', '集市连接已变化');
      farmBefore = market.farmStock(await readFarmBag(), reward.id);
      if (origin() !== quote.origin || farmBefore === null)
        throw error('RANCH_RESPONSE_MISMATCH', '农场背包未能核对，未发起集市兑换');
    }
    let operationAttempted = false;
    const result = await inActionScene(quote.action, quote.input, async ({ initial, assertCurrent, friend }) => {
      const taskDay = quote.action === 'claimTasks' ? model.ranchDay(now()) : null;
      function assertTaskContext() {
        assertCurrent();
        if (quote.origin !== origin() || model.ranchDay(now()) !== taskDay)
          throw error('RANCH_SESSION_CHANGED', '任务领取期间连接或结算日发生变化');
      }
      const { raw: before, plan } = await loadAction(initial, quote.action, quote.input, assertCurrent, true, quote.autoSlot, quote.autoRevision,
        friend, activeScene, quote.quiet);
      data = read(); quote = data.quotes.find(row => row.id === id);
      const settled = checkQuote(data, quote, id);
      if (settled) return settled;
      const owner = stealAudit.ownerOf(quote);
      const shineAction = !!plan.shineTerms || (plan.action === 'place' && !!plan.payload.items[0]?.shine_cub_item_id);
      checkUpgradeHold(data, owner, plan);
      if (ownAudit.blocks(data.autoOperationHolds, stealAudit.ownerOf(quote), plan))
        throw error('RANCH_TARGET_HELD', '原目标仍在自动防重期间');
      if (Object.hasOwn(cans.ROUTES, plan.action) && canHold(data))
        throw error('RANCH_TARGET_HELD', '上次罐头操作仍待核对');
      if (planIdentity(plan) !== quote.fingerprint) throw error('RANCH_STATE_CHANGED', '数量、费用或目标状态已变化，请重新核对');
      let allMarketGoods = false;
      if (quote.autoRevision !== undefined) {
        const state = checkAutomaticAction(data, quote.action, quote.autoRevision, quote.autoSlot, quote.input, quote.quiet);
        if (!policyTools.allowance(state.policy, plan, before, state.usage, quote.autoSlot, now(), state.nextCanRanchId, quote.quiet))
          throw error('RANCH_AUTOMATION_PAUSED', '自动化已暂停或超出费用上限');
        allMarketGoods = state.policy.marketAllGoods;
        // Reserve before dispatch, in the same durable record as the operation intent.
        for (const cost of plan.costItems) {
          const key = `${policyTools.SLOTS[quote.autoSlot]?.feed ? 'smartFeed:' : ''}${plan.action}:${cost.id}`;
          state.usage[key] = (BigInt(state.usage[key] || 0) + BigInt(cost.count)).toString();
        }
        if (plan.action === 'placeMosquito') {
          if (data.mosquitoHold) throw error('RANCH_AUTOMATION_PAUSED', '上次放蚊子结果未确认');
          const proof = plan.friendOffers[0];
          const last = mosquitoReceipt(data, state.day);
          // Reject a replayed quota even if a cleaned room is empty again.
          // Only a larger server allowance may increase the remaining budget.
          if (BigInt(state.usage.mosquito || 0) >= BigInt(proof.total)
            || (last && BigInt(proof.remaining) >= BigInt(last.remaining)
              && BigInt(proof.total) <= BigInt(last.total)))
            throw error('RANCH_AUTOMATION_PAUSED', '本次放蚊子额度与上次回执不符');
          state.usage.mosquito = String(BigInt(state.usage.mosquito || 0) + 1n);
          data.mosquitoHold = { id, ...plan.friendOffers[0] };
        }
        data.automation = state;
        quote.autoReservation = { day: state.day, costs: plan.costItems };
        if (plan.canTarget) (data.canHolds ||= {})[owner] = cans.hold(id, plan, before);
      }
      if (plan.mallGiftDay && (plan.mallGiftDay !== model.ranchDay(now()) || gifts.attempt(data, plan.mallGiftDay)))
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
      const orderKey = plan.marketTerms && market.reserve(data, owner, id, plan.marketTerms, now(), allMarketGoods);
      const holdKey = plan.upgradeTarget && upgradeHoldKey(owner, plan.upgradeTarget.instanceId, plan.action);
      if (holdKey) (data.upgradeHolds ||= {})[holdKey] = { ...plan.upgradeTarget, id, owner, action: plan.action, checking: true,
        moduleType: model.selectedFacility(before.cells.facilities, plan.upgradeTarget.instanceId).module_type };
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
              if (plan.action === 'sell' && ownAudit.blocks(latest.autoOperationHolds, owner, plan))
                throw Object.assign(error('RANCH_TARGET_HELD', '原目标仍在自动防重期间'), { isLocalRequestRejection: true });
              if (plan.canTarget || orderKey) {
                const cost = plan.costItems[0];
                const key = `${plan.action}:${cost.id}`;
                const prior = BigInt(state.usage[key] || 0) - BigInt(cost.count);
                const heldId = orderKey ? latest.marketOrders?.[orderKey]?.id : canHold(latest)?.id;
                if (heldId !== id || prior < 0n || quote.origin !== origin()
                  || !policyTools.allowance(state.policy, plan, before, { ...state.usage, [key]: String(prior) }, quote.autoSlot, now(), state.nextCanRanchId))
                  throw Object.assign(error('RANCH_AUTOMATION_PAUSED', orderKey ? '集市报价或剩余额度已变更' : '罐头目标或剩余额度已变更'),
                    { isLocalRequestRejection: true });
              }
              if (manualReviewExpiry(latest, policyTools.SLOTS[quote.autoSlot], quote.quiet) || !admitted(plan.action, quote.autoSlot, quote.quiet) || state.revision !== quote.autoRevision || state.day !== quote.autoReservation.day
                || !policyTools.isAutomaticActionEnabled(state.policy, plan.action, quote.autoSlot)
                || (friend && !canVisitFriend(friend.host))
                || (plan.action === 'stealFriend' && !plan.friendOffers.every(offer => {
                  const shelf = friend.stealable.find(row => row.ranchId === offer.ranchId && row.slot === offer.slot);
                  return shelf && patrol.eligibleShelf(friend.host, shelf);
                })))
                throw Object.assign(error('RANCH_AUTOMATION_PAUSED', '自动化设置或额度日期已变化'), { isLocalRequestRejection: true });
            }
            if (plan.shineTerms?.gift?.nextAt && plan.shineTerms.gift.nextAt <= now() + 2500)
              throw error('RANCH_STATE_CHANGED', '展示位即将产出，请刷新后再领');
            if (plan.shineTerms?.remaining && plan.shineTerms.remaining.resetAt <= now() + 2500)
              throw Object.assign(error('RANCH_STATE_CHANGED', '培育次数即将重置，请重新核对'), { isLocalRequestRejection: true });
            if (plan.marketTerms && (Math.floor(now() / 1000) < plan.marketTerms.startsAt
              || now() + 2500 >= plan.marketTerms.endsAt * 1000))
              throw Object.assign(error('RANCH_STATE_CHANGED', '集市价格或轮次即将变化，已暂停本次兑换'), { isLocalRequestRejection: true });
            if (plan.mallGiftDay && plan.mallGiftDay !== model.ranchDay(now()))
              throw Object.assign(error('RANCH_STATE_CHANGED', '牧场礼包已切换日期，请刷新后重试'), { isLocalRequestRejection: true });
            if (activeScene?.taskAdmission && !activeScene.taskAdmission())
              throw Object.assign(error('RANCH_AUTOMATION_PAUSED', '任务资格或好友巡查设置已变化'), { isLocalRequestRejection: true });
            if (taskDay) {
              try { assertTaskContext(); }
              catch (failure) { failure.isLocalRequestRejection = true; throw failure; }
            } else assertCurrent();
            operationAttempted = true;
          });
          if ((plan.action === 'stealFriend' || plan.canTarget || orderKey) && quote.origin !== origin()) {
            reply = null;
            throw error('RANCH_SESSION_CHANGED', '操作期间账号连接发生变化');
          }
        }
        catch (failure) {
          const canFailure = plan.canTarget && classifyWriteFailure(failure);
          const buying = plan.action === 'buy';
          const buyFailure = buying && !writeOutcomeUncertain(failure) ? classifyWriteFailure(failure) : null;
          // Older budget gates report only the governed marker.
          const legacyBuyBudgetRefusal = buyFailure && failure?.isGovernedRejection === true && failure.governedReason == null
            && failure.outcome === undefined
            && (failure.business === undefined || failure.business === false)
            && (failure.isServerBusinessError === undefined || failure.isServerBusinessError === false)
            && failure.serverErrorCode == null && failure.code == null;
          const buyRefused = buyFailure?.rejected && failure.ranchFailureKind === 'request'
            && failure.code == null
            && failure.isSessionAuthorityRejection !== true
            && network.isConnected() && network.getWs() && quote.origin === origin();
          const selling = plan.productSale && quote.autoRevision !== undefined;
          const local = selling ? !operationAttempted || (!writeOutcomeUncertain(failure) && classifyWriteFailure(failure).unsent)
            : canFailure || buying ? !operationAttempted || canFailure?.unsent || buyFailure?.unsent || legacyBuyBudgetRefusal
            : expiredBeforeDispatch || failure.isLocalRequestRejection === true || failure.isGovernedRejection === true
              || (plan.upgradeTarget || shineAction || orderKey ? !operationAttempted
                : /^SESSION_(?:CONFIG_CHANGED|EPOCH_RETIRED|CONNECTION_CHANGED|BINDING_REVOKED)$/.test(failure.code || ''));
          if (selling && local) onSaleRefusal?.(failure, operationAttempted ? 'dispatch' : 'execute');
          const refusal = shineAction && classifyWriteFailure(failure).rejected;
          const rejected = operationAttempted && (canFailure ? canFailure.rejected : shineAction ? !!refusal
            : buyRefused || plan.upgradeTarget && failure.isServerBusinessError === true);
          result = { ...pending, outcome: local ? 'not_sent' : rejected ? 'rejected' : 'unknown', completed: 0,
            message: local ? '本次请求未发出，请刷新后重试' : rejected ? (plan.canTarget ? '服务端已拒绝本次罐头操作'
              : buyRefused ? '服务端已拒绝本次牧场购买' : refusal ? require('./ranch-shine').refusal(failure, refusal) : '服务端已拒绝本次升级')
              : '请求结果尚未确认，不会自动重试；请刷新核对' };
        }
        let receiptProof; let taskReadback;
        if (reply || (baseline && operationAttempted && result?.outcome === 'unknown')) {
          let afterFriend;
          if (plan.action === 'placeMosquito') {
            try {
              afterFriend = await rpc('friendDetail', { host_gid: friend.host });
              assertCurrent();
            } catch { afterFriend = null; }
          }
          if (!friend) {
            const view = plan.shineTerms ? viewFor(plan.action, quote.input)
              : plan.taskSale ? 'tasks' : plan.mallGiftDay ? 'mallGift' : 'animals';
            try {
              // Inspect decorations before spending. Only the bag and quota affect
              // this receipt. Preserve both scene restore calls even without embedded cells.
              if (plan.action === 'claimTasks') {
                assertTaskContext();
                const evidence = claimTaskEvidence(plan, reply);
                if (evidence) {
                  after = await loadRaw(null, view);
                  after.tasks = evidence;
                } else {
                  taskReadback = await rpc('tasks', { global_scene_id: 2 }, assertTaskContext);
                  assertTaskContext();
                  // Batch task claims leave the current scene cells intact.
                  after = { cells: before.cells, bag: await loadRanchBag(assertTaskContext), tasks: taskReadback };
                }
                assertTaskContext();
              } else if (plan.action === 'claimShineGift') {
                after = { cells: before.cells, shineView: true, bag: await loadRanchBag(), exhibit: await rpc('exhibit', { kind: 1 }) };
              } else if (plan.action === 'claimAlbum') {
                // This free claim changes the album and inventory only. Reuse the same
                // scene's cells so the two restore requests always fit the budget.
                after = { cells: before.cells, bag: await loadRanchBag(), album: await rpc('ranchBook', { type: 102 }) };
              } else {
                after = plan.action === 'research' && quote.autoRevision !== undefined && quote.input.collectSet === true
                  ? { bag: await loadRanchBag(), lab: await rpc('lab') }
                  : await loadRaw(null, view);
              }
              assertCurrent();
              if ((plan.canTarget || orderKey || plan.shineTerms?.gift) && quote.origin !== origin()) after = null;
            } catch { after = null; }
          }
          if (baseline) {
            receiptProof = feedAudit.receiptEvidence(plan, reply);
            const comparison = feedAudit.compare(plan, baseline, receiptProof, after, quoteNow());
            result = feedResult(quote, comparison, pending);
          } else {
            try {
              if (taskDay) assertTaskContext();
              result = { ...pending, ...verifyReply(plan, reply, before,
                taskReadback ? { tasks: taskReadback } : after, afterFriend, now()) };
              if (plan.taskSale && !taskSaleProgressReached(plan, after)) {
                result.outcome = 'unknown';
                result.taskSaleReceipt = true;
                result.message = '鸡蛋已出售，任务进度待自动刷新；不会重复出售';
              }
            }
            catch (failure) {
              result = { ...pending, outcome: 'unknown', completed: 0, message: failure.message };
              if (failure.code === 'RANCH_FARM_DELIVERY' && farmBefore !== null && orderKey && quote.origin === origin()) {
                delivery = { orderKey, origin: quote.origin, fingerprint: quote.fingerprint, checked: {
                  ...pending, outcome: 'confirmed', completed: plan.count, rewards: failure.rewards, costs: plan.costItems,
                  message: '已核对集市扣费和限购，化肥已存入农场背包',
                } };
              }
            }
          }
        }
        result ||= { ...pending, outcome: 'unknown', completed: 0, message: '操作结果尚未确认' };
        if (after) {
          if (plan.action === 'buy' && before.shop) {
            try { after.shop = await rpc('shop', { shop_id: before.shopId }); after.shopId = before.shopId; } catch { /* Keep the confirmed purchase and refreshable inventory. */ }
          }
        }
        if (after?.mallGiftDay === plan.mallGiftDay && plan.mallGiftDay && result.outcome === 'confirmed')
          after.mallGiftOutcome = 'confirmed';
        let snapshot = null;
        try { if (after?.cells) snapshot = model.normalizeState(after, now()); } catch { /* Preserve a confirmed write when the refreshed DTO is invalid. */ }

        // Read the latest ledger after refresh so a policy saved while awaiting it survives.
        data = read();
        const admittedQuote = quote;
        quote = data.quotes.find(row => row.id === id);
        if (plan.canTarget) {
          const held = data.canHolds?.[owner];
          if (held?.id !== id || (quote && quote.status !== 'pending')) return { ...result, replayed: true };
          const confirmed = result.outcome === 'confirmed';
          if (confirmed) held.confirmed = true;
          if (['not_sent', 'rejected'].includes(result.outcome) || (confirmed && (plan.action === 'fillCan' || cans.observed(held, after))))
            delete data.canHolds[owner];
        }
        if (orderKey && data.marketOrders?.[orderKey]?.id === id) {
          if (result.outcome === 'not_sent') delete data.marketOrders[orderKey];
          else if (result.outcome === 'confirmed') data.marketOrders[orderKey].outcome = 'confirmed';
        }
        if (holdKey && data.upgradeHolds?.[holdKey]?.id === id) {
          if (['not_sent', 'rejected'].includes(result.outcome)) delete data.upgradeHolds[holdKey];
          else if (result.outcome === 'confirmed') data.upgradeHolds[holdKey].checking = false;
        }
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
        if (plan.action === 'placeMosquito' && data.mosquitoHold?.id === id
          && ['not_sent', 'confirmed'].includes(result.outcome)) {
          if (result.outcome === 'confirmed') {
            const { actor, total, remaining } = data.mosquitoHold;
            data.mosquitoReceipt = { actor, total, remaining, day: admittedQuote.autoReservation.day };
          } else if (data.automation?.day === admittedQuote.autoReservation.day) {
            const used = BigInt(data.automation.usage.mosquito || 0);
            data.automation.usage.mosquito = String(used > 0n ? used - 1n : 0n);
          }
          delete data.mosquitoHold;
        }
        const reservedQuote = plan.upgradeTarget || plan.canTarget || orderKey ? admittedQuote : quote;
        const settleCan = plan.canTarget && ['confirmed', 'rejected'].includes(result.outcome);
        if (settleCan && data.automation?.revision === reservedQuote?.autoRevision
          && data.automation?.policy.canAdditional?.length && data.canOwner === owner) {
          const target = plan.canTarget.ref.ranch_inst_id;
          const rooms = cans.roomRules(data.automation.policy, target);
          // Prioritize this room after a refill. Rotate after feeding or a
          // definitive rejection so a busy room cannot monopolize the budget.
          data.automation.nextCanRanchId = plan.action === 'fillCan' && result.outcome === 'confirmed'
            ? target : rooms[1].ranchId;
        }
        const refundedRefusal = (shineAction || plan.action === 'buy') && result.outcome === 'rejected';
        if ((result.outcome === 'not_sent' || settleCan || refundedRefusal) && reservedQuote?.autoReservation && data.automation?.day === reservedQuote.autoReservation.day) {
          for (const cost of reservedQuote.autoReservation.costs) {
            const key = `${policyTools.SLOTS[reservedQuote.autoSlot]?.feed ? 'smartFeed:' : ''}${reservedQuote.action}:${cost.id}`;
            const charged = settleCan && result.outcome === 'confirmed' ? BigInt(result.costs[0].count) : 0n;
            const remaining = BigInt(data.automation.usage[key] || 0) - BigInt(cost.count) + charged;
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
          if (plan.action === 'claimTasks' && result.outcome === 'unknown')
            (data.autoOperationHolds ||= {})[id] = ownAudit.create(quote, result);
        }
        if ((!plan.upgradeTarget && !plan.canTarget && plan.action !== 'stealFriend') || data.lastOperation?.id === id) data.lastOperation = result;
        if (plan.mallGiftDay && data.mallGiftAttempt?.id === id) {
          if (result.outcome === 'not_sent') delete data.mallGiftAttempt;
          else if (result.outcome === 'confirmed') {
            data.mallGiftAttempt.outcome = 'confirmed';
            delete data.mallGiftAttempt.review;
          } else if (data.mallGiftAttempt.review) data.mallGiftAttempt.review.operation = result;
        }
        if (snapshot) {
          const cub = plan.action === 'place' && plan.payload.items[0];
          const placed = cub?.shine_cub_item_id && result.outcome === 'confirmed' && owner === String(network.getUserState().gid)
            ? { itemId: cub.shine_cub_item_id, ranchId: cub.ranch_inst_id, ids: reply.op_results.map(row => String(row.target_id)) } : null;
          observeOwn(snapshot, data, placed);
          snapshot.upgradePending = upgradePending(data);
          snapshot.canPending = !!canHold(data);
        }
        if (!friend && quote?.autoRevision !== undefined && !['not_sent', 'rejected'].includes(result.outcome))
          markAutomaticChange();
        if (friend && plan.action === 'stealFriend' && ['confirmed', 'partial'].includes(result.outcome)) {
          const taken = new Set(result.stealReceipt?.keys || []);
          patrol.consume(friend.host, plan.action, plan.friendOffers.filter(row => taken.has(`${row.ranchId}:${row.slot}`)));
        }
        if (friend && plan.action === 'cleanFriend' && result.outcome !== 'not_sent') patrol.consume(friend.host, plan.action);
        if (snapshot && !plan.mallGiftDay && (!(plan.upgradeTarget || plan.canTarget) || data.lastOperation?.id === id)) {
          data.lastObservedAt = now(); data.lastObservedOperationId = id;
        }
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
    if (delivery && result.outcome === 'unknown' && !result.replayed && !result.storageWarning && !result.sceneRecoveryRequired) {
      try {
        // Keep the original reservation until both scene reads and the latest
        // ledger agree. A reconnect or a later action cannot settle this order.
        if (origin() === delivery.origin) {
          const farmAfter = market.farmStock(await readFarmBag(), reward.id);
          const latest = read();
          const held = latest.marketOrders?.[delivery.orderKey];
          const entry = latest.quotes.find(row => row.id === id);
          if (farmAfter !== null && farmAfter - farmBefore === BigInt(reward.count) && origin() === delivery.origin
            && held?.id === id && held.outcome === 'unknown' && held.reward === reward.id
            && entry?.origin === delivery.origin && entry.fingerprint === delivery.fingerprint && entry.action === 'exchange'
            && planIdentity(entry.plan) === delivery.fingerprint && held.goodsId === entry.plan.marketTerms.id
            && held.owner === String(network.getUserState().gid) && entry.result?.outcome === 'unknown'
            && entry.status === 'unknown' && entry.result.id === id && latest.lastOperation?.id === id
            && latest.lastOperation.outcome === 'unknown') {
            held.outcome = 'confirmed';
            entry.status = 'confirmed';
            entry.result = latest.lastOperation = delivery.checked;
            save(latest);
            data = latest;
            Object.assign(result, delivery.checked);
            if (result.snapshot) result.snapshot.lastOperation = visibleOperation(delivery.checked, entry);
          }
        }
      } catch { /* Never re-submit a paid order when the farm read fails. */ }
    }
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
      if (guard.action === 'buy') {
        const now = quoteNow();
        // Legacy records have no reliable creation date. Start the clock on first observation.
        if (!Number.isSafeInteger(guard.at) || guard.at < 1e12 || guard.at > now) guard.at = now;
        guard.currencyReleased = now - guard.at >= BUY_HOLD_TTL_MS
          && guard.keys.length > 0 && guard.keys.every(key => /^[1-9]\d*$/.test(guard.limits?.[key]));
      }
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
      const view = quote.plan?.albumLevels ? 'album' : quote.plan?.mallGiftDay ? 'mallGift'
        : quote.plan?.taskSale || quote.action === 'claimTasks' ? 'tasks' : 'animals';
      await getState(view);
      return { skipped: true };
    }
    if (quote.plan?.upgradeTarget && quote.origin === origin()) {
      const at = quoteNow();
      if (reviewDelay(quote, data.lastOperation, at) === 0) {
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
      if (reviewDelay(quote, data.lastOperation, at) > 0)
        return { skipped: true };
      if (!canVisitFriend(host)) {
        if (!quote.cleanDeferredAt) {
          quote.cleanDeferredAt = at;
          save(data);
        } else if (at - quote.cleanDeferredAt >= CLEAN_DEFER_MS) deferCleanRecheck(quote.id, currentOrigin);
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
    if (quote.plan?.mallGiftDay && stealAudit.ownerOf(quote) === String(network.getUserState().gid)) {
      if (gifts.reviewDelay(quote) > 0) return { skipped: true };
      gifts.markReviewed(quote);
      save(data);
      await getState('mallGift');
      return { skipped: true };
    }
    if (quote.plan?.taskSale && data.lastOperation?.taskSaleReceipt === true) {
      if (reviewDelay(quote, data.lastOperation, quoteNow()) > 0) return { skipped: true };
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
      if (reviewDelay(quote, data.lastOperation, at) > 0) return { skipped: true };
      quote.autoCheckedAt = at; save(data);
      await getState(viewFor(quote.action, quote.input), quote.input?.shopId);
      return { skipped: true };
    }
    if (!legacy && (!quote.feedBefore || quote.feedBefore.owner !== gid)) return { skipped: true };
    if (reviewDelay(quote, data.lastOperation, at) > 0) return { skipped: true };
    quote.feedChecks = Math.min(QUICK_REVIEWS, (quote.feedChecks || 0) + 1);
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
      const deferral = getGameRequestDeferral(failure);
      const known = Boolean(deferral) || /^RANCH_[A-Z_]{1,64}$/.test(failure.code || '') || LOCAL_CODES.has(failure.code);
      const detail = readFailure(failure);
      if (!known && logReadFailure) {
        try { require('../utils/utils').logWarn('牧场', '牧场读取失败', { module: 'ranch', event: 'ranch_read_failed', ...detail }); } catch { /* Diagnostics cannot change request results. */ }
      }
      return { ok: false, ...detail, code: deferral?.code || (known ? (failure.code.startsWith('RANCH_') ? failure.code : `RANCH_${failure.code}`) : 'RANCH_READ_FAILED'),
        error: deferral?.message || (known ? failure.message : `牧场${readMessage(detail)}，请稍后重试`), sceneRecoveryRequired: failure.sceneRecoveryRequired === true,
        ...(exposeBudget && failure.isGovernedRejection === true && { deferred: true,
          ...(failure.governedRetryAt > wallNow() && { retryAfterMs: Math.ceil(failure.governedRetryAt - wallNow()) }) }),
        ...(quoteId && { operationNotSent: true, quoteId }) };
    }
  }
  async function loadFriendRoster(force, beforeRequest) {
    const roster = await stage('friendRoster', 'request', () => readRoster(false, force, !!beforeRequest, beforeRequest));
    return Array.isArray(roster) ? { friends: roster, knownOnly: false } : roster;
  }
  async function getFriends() {
    const scope = origin();
    const roster = await loadFriendRoster(true);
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
  async function friendCandidates(beforeRequest) {
    const self = String(network.getUserState().gid);
    const scope = origin();
    const { friends: roster, partial } = await loadFriendRoster(false, beforeRequest);
    if (scope !== origin()) throw error('RANCH_SESSION_CHANGED', '同步好友名单时连接已变化，请重新刷新');
    ranchRosterScope = scope;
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
    const candidates = [...targets.values()].sort((a, b) => a.gid.length - b.gid.length || a.gid.localeCompare(b.gid));
    return { candidates, partial };
  }
  async function runFriendTask(action, cursor, canSend, automatic) {
    if (!social.ACTIONS.has(action) && !friends.actions.has(action)) throw error('RANCH_INVALID_ARGUMENT', '不支持的好友牧场任务');
    if (!canSend() || !canVisitFriend()) throw error('RANCH_AUTOMATION_PAUSED', '好友牧场任务暂缓');
    if (unresolved(read())) throw error('RANCH_RESULT_UNCONFIRMED', '上一笔牧场操作待核对');
    const checkVisit = () => {
      if (!canSend()) throw error('RANCH_AUTOMATION_PAUSED', '本次好友任务已暂缓');
    };
    const page = await friendCandidates(automatic && checkVisit);
    const candidates = automatic ? page.candidates.filter(row => row.gid === automatic.host) : page.candidates;
    if (!candidates.length) return { outcome: 'no_friends', nextCursor: cursor };
    const { target, nextCursor } = selectRanchFriend(candidates, cursor, [action], wallNow());
    if (!target) return { outcome: 'no_target', nextCursor };
    const taskAdmission = () => canSend() && canVisitFriend(target.gid) && !manualReviewOwns(read(), { friend: true });
    if (!taskAdmission()) throw error('RANCH_AUTOMATION_PAUSED', '好友牧场任务暂缓');
    try {
      return await visitFriend(target.gid, async scene => {
        if (social.ACTIONS.has(action)) {
          const times = await rpc('ranchOpTimes');
          if (automatic) checkVisit();
          scene.friend.taskPlan = social.plan(action, { ...scene.friend, times });
        } else {
          const offers = action === 'stealFriend' ? scene.friend.stealable : scene.friend.hazards;
          if (offers.length && (action !== 'cleanFriend' || !friendCleanHeld(scene.friend)))
            scene.friend.taskPlan = friends.plan(action, scene.friend);
        }
        if (!scene.friend.taskPlan) return { outcome: 'no_target', nextCursor };
        scene.taskAdmission = taskAdmission;
        scene.assertCurrent();
        if (automatic) {
          return performAutomatic({ action, input: { hostGid: target.gid } }, automatic.revision,
            automatic.index, target.name, automatic.markOperationNotSent, scene);
        }
        const quote = await prepare(action, { hostGid: target.gid }, undefined, undefined, scene);
        const result = await execute(quote.id, () => {}, scene);
        return { ...result, nextCursor };
      }, action === 'placeMosquito' ? 9 : 8, automatic ? { backgroundFriend: true, beforeEnter: checkVisit } : {});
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
  // Only the selected batch is deferred. Never persist its identity, delay a
  // different slot, or reuse a quote when the next ordinary turn becomes due.
  function saleBatch(candidate, state) {
    const items = new Map(candidate.inventory.map(row => [row.uid, row]));
    const batch = model.automaticSaleItems(candidate, state.policy.eggSale).map(({ uid, count }) => {
      const { id, sellPrices } = items.get(uid);
      const prices = sellPrices.map(price => [price.id, price.count])
        .sort(([a, countA], [b, countB]) => a.localeCompare(b) || countA.localeCompare(countB));
      return [uid, id, count, prices];
    });
    batch.sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify([origin(), state.revision, state.day, batch]);
  }
  function saleRefusal(batch, failure, failureStage) {
    if (!batch || writeOutcomeUncertain(failure) || failure.isServerBusinessError || failure.business || failure.serverErrorCode != null) return;
    const budget = strictBudgetRejection(failure);
    const reason = budget?.reason || (Object.hasOwn(AUTO_SCAN_REASONS, failure.code) && AUTO_SCAN_REASONS[failure.code])
      || (AUTOMATION_NOT_SENT.has(failure.code) ? failure.code.slice(6).toLowerCase() : 'local');
    if (budget || reason === 'request_budget' || reason === 'farm_priority') {
      const at = wallNow();
      const windowEnd = at + require('./request-governor').WINDOW_MS + 1;
      const retryAt = budget && Number.isSafeInteger(failure.governedRetryAt) && failure.governedRetryAt > at
        ? Math.min(failure.governedRetryAt, windowEnd) : reason === 'farm_priority' ? at + 10000 : windowEnd;
      salePause = { batch, until: retryAt };
    }
    return { failureStage, reason };
  }
  async function performAutomatic(selected, revision, slot, target, markOperationNotSent, activeScene, quiet = false) {
    const config = policyTools.SLOTS[slot];
    const context = { action: selected.action, label: config?.upgrade || config?.cans ? undefined : automaticLabel(config),
      target, requested: selected.input.count };
    let quoteId;
    try {
      const quote = await prepare(selected.action, selected.input, revision, slot, activeScene, quiet);
      quoteId = quote.id;
      context.requested = quote.count;
      const result = await execute(quoteId, markOperationNotSent, activeScene, (failure, stage) => {
        context.saleRefusal = saleRefusal(selected.saleBatch, failure, stage);
      });
      logAutomationResult(context, result);
      return result;
    } catch (failure) {
      if (failure.code === 'RANCH_TARGET_HELD') {
        if (policyTools.SLOTS[slot]?.upgrade) noteAutoStatus(policyTools.SLOTS[slot], 'upgrade_held', revision);
        return { skipped: true };
      }
      let recorded;
      try {
        const last = quoteId && read().lastOperation;
        if (last && last.id === quoteId) recorded = visibleOperation(last);
      } catch { /* Use the preflight disposition if the ledger cannot be read. */ }
      const notSent = AUTOMATION_NOT_SENT.has(failure.code) || failure.isGovernedRejection === true || failure.isLocalRequestRejection === true;
      if (notSent && !recorded) context.saleRefusal = saleRefusal(selected.saleBatch, failure, quoteId ? 'execute' : 'prepare');
      logAutomationResult(context, recorded, notSent ? 'not_sent' : 'error');
      throw failure;
    }
  }
  async function automateCans(state, index, markOperationNotSent) {
    const scope = origin();
    const slot = policyTools.SLOTS[index];
    const original = read();
    const observedId = canHold(original)?.id;
    const follow = canDeadline(original, now()) <= now() ? canFollow : undefined;
    canFollow = undefined;
    return withScene(async scene => {
      const raw = await loadRaw(scene.initial, 'animals');
      scene.assertCurrent();
      const data = read();
      const fresh = autoState(data);
      const admitted = () => canAutomate() && origin() === scope && policyTools.dayKey(now()) === state.day;
      if (!admitted() || fresh.revision !== state.revision || !fresh.policy.enabled
        || !policyTools.slotEnabled(fresh.policy, slot) || unresolved(data) || manualReviewOwns(data, slot)) return { skipped: true };
      if (observeCan(data, raw, observedId)) save(data);
      const { plan, reason } = canHold(data) ? { reason: 'can_pending' } : cans.planStep(raw, now(), fresh.policy, fresh.usage, fresh.nextCanRanchId);
      noteAutoStatus(slot, reason, state.revision);
      if (!plan) return { skipped: true };
      const target = plan.canTarget.ref.ranch_inst_id;
      if (follow?.visited.has(target) || (follow?.refilled && plan.action === 'fillCan')) return { skipped: true };
      scene.taskPlan = { ...plan, expectedRewards: [] };
      scene.taskRaw = raw;
      scene.taskAdmission = admitted;
      const result = await performAutomatic({ action: plan.action, input: {} }, state.revision, index,
        plan.bucketId === '7003' ? '无机罐头' : '有机罐头', markOperationNotSent, scene);
      // One fresh scene per action. Visit each selected room at most once
      // in this sequence, and never chain two refills.
      if (fresh.policy.canAdditional.length && admitted() && result.outcome === 'confirmed'
        && !result.replayed && !result.sceneRecoveryRequired && scheduleRecord?.automation?.revision === state.revision) {
        const visited = follow?.visited || new Set();
        if (plan.action === 'feedCan') visited.add(target);
        if (visited.size < 1 + fresh.policy.canAdditional.length)
          canFollow = { at: now() + 3000, revision: state.revision, day: state.day, owner: patrolOwner, socket: patrolSocket,
            visited, refilled: plan.action === 'fillCan' };
      }
      return result;
    }, 9);
  }

  async function automateMosquito(state, markOperationNotSent) {
    const index = policyTools.SLOTS.findIndex(slot => slot.key === 'friendMosquito');
    const slot = policyTools.SLOTS[index];
    const host = state.policy.mosquitoTarget;
    const scope = origin();
    if (host === String(network.getUserState().gid)) return { skipped: true };
    const allowed = () => activePatrolTarget === host && origin() === scope && canAutomate() && canVisitFriend(host)
      && scheduleRecord.automation?.revision === state.revision && policyTools.dayKey(now()) === state.day;
    activePatrolTarget = host;
    // At most one visit on a shared help turn. Leave subsequent turns to cleaning.
    yieldToClean = state.policy.friendClean;
    mosquitoRetryAt = Math.min(now() + 10 * 60_000, model.nextRanchDay(now()));
    try {
      const result = await runFriendTask('placeMosquito', 0, allowed, { host, index, revision: state.revision, markOperationNotSent });
      const skipped = !result.action;
      noteAutoStatus(slot, skipped ? 'no_friend_targets' : undefined, state.revision);
      return skipped ? { skipped, sceneRecoveryRequired: result.sceneRecoveryRequired } : { ...result, results: [result] };
    } catch (failure) {
      if (failure.code !== 'RANCH_INTERACTION_LIMIT') throw failure;
      mosquitoRetryAt = model.nextRanchDay(now());
      noteAutoStatus(slot, 'mosquito_limit', state.revision);
      return { skipped: true };
    } finally {
      activePatrolTarget = undefined;
    }
  }

  async function automateFriend(state, index, markOperationNotSent) {
    const slot = policyTools.SLOTS[index];
    const action = slot.action;
    const steal = action === 'stealFriend';
    let target;
    let candidates, partial;
    const turnScope = origin();
    const cursor = state.friendCursors[action];
    let nextCursor = cursor;
    let scouting = false;
    try {
      // A predicted shelf gets its own visit at maturity, even if listing
      // is currently out of quota. visitFriend verifies it before any action.
      if (steal) target = patrol.firstDueTarget(canVisitFriend);
      const pageAt = steal && readRoster.nextPageAt?.();
      const resumePage = pageAt && pageAt <= wallNow() && now() >= rosterRetryAt;
      // Consume a fresh signal without a second listing. An unfinished, due
      // page still progresses even if the head of the list is always busy.
      if (!target && !resumePage) ({ target, nextCursor } = patrol.knownTarget(rosterGids, cursor, canVisitFriend, steal));
      if (!target) {
        if (steal && now() < rosterRetryAt) return { skipped: true };
        if (steal && !resumePage && rosterGids?.length && !patrol.hasUnknownTimes(rosterGids)
          && !patrol.hasStealHint()) return { skipped: true };
        ({ candidates, partial } = await friendCandidates(() =>
          checkAutomaticAction(scheduleRecord, action, state.revision, index)));
      }
      const latest = read();
      if (!canAutomate() || !canVisitFriend() || unresolved(latest) || latest.automation?.revision !== state.revision)
        return { skipped: true };
      if (candidates) {
        rosterGids = candidates.map(row => row.gid);
        patrol.retain(rosterGids);
        ({ target, nextCursor, scouting } = patrol.select(candidates, cursor, {
          steal, help: !steal, discover: !partial, discoveryDue: steal && friendDiscoveryAt <= now(),
          // Empty shelves cannot settle an earlier uncertain cleanup.
          needsReview: steal ? undefined : gid => latest.friendCleanHolds?.[cleanHoldKey(patrolOwner, gid)],
        }));
      }
      if (!target) {
        noteAutoStatus(slot, candidates.length ? 'no_friend_targets' : 'no_ranch_friends', state.revision);
        return { skipped: true };
      }
      activePatrolTarget = target.gid;
      const admitted = () => activePatrolTarget === target.gid && canAutomate() && canVisitFriend(target.gid);
      const checkTarget = () => {
        if (!admitted()) throw error('RANCH_AUTOMATION_PAUSED', '好友牧场目标已变化或巡查已暂停');
      };
      const scan = await visitFriend(target.gid, async scene => {
        scene.taskAdmission = admitted;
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
      }, steal ? STEAL_VISIT_CALLS : 7, { beforeEnter: checkTarget, backgroundFriend: true });
      patrol.finishTurn(scouting);
      const next = steal && patrol.firstDueTarget(canVisitFriend);
      const anotherFriendDue = steal && !scan.sceneRecoveryRequired && (next ? next.gid !== target.gid : patrol.hasStealHint(target.gid));
      if (!scan.operation) return { skipped: true, anotherFriendDue, sceneRecoveryRequired: scan.sceneRecoveryRequired };
      const result = { ...scan.operation, results: [scan.operation], anotherFriendDue, sceneRecoveryRequired: scan.sceneRecoveryRequired };
      if (steal) scheduleProductSale(state.revision, result);
      return result;
    } catch (failure) {
      if (failure.code === 'RANCH_AUTOMATION_PAUSED' || failure.code === 'RANCH_SESSION_CHANGED') {
        nextCursor = cursor;
        throw failure;
      }
      const reason = failure.code === 'RANCH_FRIEND_UNAVAILABLE' ? 'friend_unavailable' : AUTO_SCAN_REASONS[failure.code]
        || (failure.isGovernedRejection ? 'request_budget' : 'read_failed');
      const deferred = ['farm_priority', 'request_budget', 'scene_recovery', 'scene_busy'].includes(reason);
      if (deferred) nextCursor = cursor;
      else if (target) patrol.unavailable(target.gid);
      noteAutoStatus(slot, reason, state.revision, { friendName: target?.name, failure });
      if (steal && failure.ranchStage === 'friendRoster' && failure.isGovernedRejection && failure.governedReason === 'budget_method') {
        const retry = Math.max(readRoster.nextPageAt?.() || 0, failure.governedRetryAt || 0);
        rosterRetryAt = now() + (retry > wallNow() ? retry - wallNow() : randomInterval(2000, 4000));
        // A due page may lose its last roster slot while a new hint arrives.
        // Keep the page parked and let the scheduler recheck the target now.
        const anotherFriendDue = !failure.sceneRecoveryRequired && network.isConnected() && origin() === turnScope
          && canAutomate() && canVisitFriend() && patrol.hasStealHint()
          && !!patrol.knownTarget(rosterGids, cursor, canVisitFriend, true).target;
        return { skipped: true, anotherFriendDue };
      }
      if (steal && (deferred || !target)) friendRetryAt = now() + randomInterval(3000, 12_000);
      if (reason === 'friend_unavailable') return { skipped: true };
      throw failure;
    } finally {
      activePatrolTarget = undefined;
      const latest = read();
      if (latest.automation?.revision === state.revision && network.isConnected() && origin() === turnScope) {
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
  async function automateQuiet(markOperationNotSent) {
    if (autoRunning || !canQuiet()) return { skipped: true, deferred: true };
    updateOwner();
    const data = read();
    const state = autoState(data);
    autoRunning = true;
    try {
      if (unresolved(data)) {
        const quote = data.quotes.find(row => row.id === data.lastOperation.id);
        return quietReview(quote) ? await recheckUnknownOperation(data) : { skipped: true };
      }
      if (!quietSlots(data).length) return { skipped: true };
      const owner = origin();
      const snapshot = await getState('animals', undefined, { inventoryOnly: true });
      const latest = read();
      const fresh = autoState(latest);
      if (!canQuiet() || owner !== origin() || fresh.revision !== state.revision || unresolved(latest))
        return { skipped: true };
      if (snapshot.sceneRecoveryRequired) return { skipped: true, deferred: true };
      for (const index of quietSlots(latest)) {
        const { selected } = policyTools.inspectAction(fresh.policy, snapshot, index, fresh.usage, true);
        if (!selected || !policyTools.quietAction(index, selected.action)) continue;
        return await performAutomatic(selected, fresh.revision, index, automationTarget(selected, snapshot),
          markOperationNotSent, undefined, true);
      }
      return { skipped: true };
    } finally { autoRunning = false; }
  }

  async function automate(markOperationNotSent, lane = 'farm') {
    if (lane === 'quiet') return automateQuiet(markOperationNotSent);
    if (autoRunning || !canAutomate()) return { skipped: true, deferred: true };
    updateOwner();
    const data = read(); const state = autoState(data);
    const gift = lane === 'farm' && gifts.pending(data);
    if (gift && gifts.reviewDelay(gift) <= 0) {
      gifts.markReviewed(gift);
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
    let attemptingAction;
    try {
      const { SLOTS } = policyTools;
      if (lane !== 'farm') {
        const help = lane === 'help';
        const cleaningTurn = help && state.policy.friendClean && yieldToClean;
        if (cleaningTurn) yieldToClean = false;
        if (help && !cleaningTurn && state.policy.friendMosquito && now() >= mosquitoRetryAt && canVisitFriend(state.policy.mosquitoTarget)
          && !manualReviewOwns(data, { friend: true })) {
          const reason = data.mosquitoHold ? 'mosquito_pending'
            : !policyTools.mosquitoAllowed(state.policy, state.usage) ? 'mosquito_limit' : '';
          if (!reason) return await automateMosquito(state, markOperationNotSent);
          noteAutoStatus(SLOTS.find(slot => slot.key === 'friendMosquito'), reason, state.revision);
        }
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
      const giftDue = gifts.dueAt(data, at) <= at;
      const checkDisplay = displayDeadline(data, at) <= at;
      const canAt = canDeadline(data, at);
      const eligibleSlots = SLOTS.flatMap((slot, index) =>
        !slot.friend && (slot.key !== 'shineGifts' || checkDisplay)
        && (!slot.cans || !Number.isFinite(canAt) || canAt <= at)
        && (index === MALL_GIFT_SLOT ? giftDue : policyTools.slotEnabled(state.policy, slot) && !manualReviewOwns(data, slot)) ? [index] : []);
      if (!eligibleSlots.length) return { skipped: true };
      const regularSlot = eligibleSlots.find(i => i >= state.cursor % SLOTS.length) ?? eligibleSlots[0];
      const timedSlot = ownStage.at <= at ? eligibleSlots.find(i => SLOTS[i].key === ownStage.key) : undefined;
      ownStage = { at: Infinity };
      const supplies = husbandry.next(state.policy, i => eligibleSlots.includes(i) ? 0 : Infinity, at);
      const stockSlot = supplies.at <= at ? supplies.index : undefined;
      const displaySlot = eligibleSlots.find(i => SLOTS[i].key === 'shineGifts');
      const canSlot = canAt <= at ? eligibleSlots.find(i => SLOTS[i].cans) : undefined;
      const cursor = timedSlot ?? (giftDue ? MALL_GIFT_SLOT : displaySlot ?? canSlot ?? stockSlot ?? regularSlot);
      if (cursor === regularSlot) state.cursor = (cursor + 1) % SLOTS.length;
      data.automation = state; save(data);
      viewedSlot = SLOTS[cursor];
      if (viewedSlot.cans) return await automateCans(state, cursor, markOperationNotSent);
      const checkingGift = cursor === MALL_GIFT_SLOT;
      if (checkingGift) gifts.startCheck(at);
      // Reserve a retry delay before any read. Only a fresh check or a confirmed
      // receipt can advance to the next display without this backoff.
      if (cursor === displaySlot) displayRetryAt = at + 60000;
      const { type, feed } = viewedSlot;
      const view = viewedSlot.key === 'shineResearch' && state.policy.shineCollectSet ? 'shine' : viewedSlot.view || 'animals';
      const snapshot = await getState(view, state.policy.shopId, (type || feed) && { ...state, type, feed });
      if (checkingGift && snapshot.mallGift?.status === 'claimed') gifts.observeClaimed(at);
      const fresh = autoState(read());
      if (!canAutomate() || fresh.revision !== state.revision) return { skipped: true };
      if (snapshot.sceneRecoveryRequired) {
        noteAutoStatus(viewedSlot, 'scene_recovery', state.revision);
        return { skipped: true, deferred: true };
      }
      if (cursor === displaySlot && !snapshot.giftSlots?.length) displayRetryAt = 0;
      if (viewedSlot.upgrade) {
        snapshot.nextUpgrade = fresh.nextUpgrade;
        for (const facility of snapshot.facilities) {
          const pending = scheduleRecord?.upgradeHolds;
          const blocked = action => pending?.[upgradeHoldKey(patrolOwner, facility.id, action)];
          if (blocked('completeUpgrade') || blocked('upgrade') && !facility.upgrade.canComplete)
            facility.upgrade = { ...facility.upgrade, canStart: false, canComplete: false };
        }
      }
      const feedSlot = eligibleSlots.find(i => SLOTS[i].feed);
      const urgentFeed = feedSlot !== undefined && cursor !== feedSlot && data.lastOperation?.action !== 'addGrass'
        ? policyTools.chooseSmartFeed(state.policy, snapshot) : null;
      const feedFirst = urgentFeed?.urgent && urgentFeed.selected?.action === 'addGrass';
      const slots = [cursor, ...eligibleSlots.filter(i => i !== cursor && !SLOTS[i].view && !SLOTS[i].type
        && !SLOTS[i].feed && !SLOTS[i].friend && !SLOTS[i].upgrade && !SLOTS[i].cans)];
      if (feedFirst) slots.unshift(feedSlot);
      for (const slot of slots) {
        const action = SLOTS[slot].action;
        const holds = (action === 'claimTasks' || action === 'sell') && read().autoOperationHolds;
        const owner = holds && String(network.getUserState().gid);
        let candidate = action === 'claimTasks' && holds && snapshot.tasks ? { ...snapshot, tasks: snapshot.tasks.filter(task => !task.canClaim
          || !ownAudit.blocks(holds, owner, { action, payload: { ids: [task.id] }, costItems: [] })) } : snapshot;
        if (action === 'sell' && holds) {
          const heldUids = ownAudit.heldSaleUids(holds, owner);
          candidate = { ...snapshot, inventory: snapshot.inventory.filter(item => !heldUids.has(item.uid)) };
        }
        const { selected, reason } = policyTools.inspectAction(state.policy, candidate, slot, fresh.usage);
        if (selected && SLOTS[slot].key === 'sellProducts') {
          selected.saleBatch = saleBatch(candidate, fresh);
          if (salePause?.batch === selected.saleBatch && salePause.until > wallNow()) continue;
          salePause = undefined;
        }
        if (selected?.action === 'claimTasks')
          selected.input = { taskIds: candidate.tasks.filter(task => task.canClaim).slice(0, 50).map(task => task.id) };
        husbandry.attempted(slot, now());
        if (slot === cursor) noteAutoStatus(viewedSlot, reason, state.revision);
        if (!selected) continue;
        if (slot !== cursor) noteAutoStatus(SLOTS[slot], undefined, state.revision);
        if (SLOTS[slot].upgrade && state.policy.upgradeAdditional.length) {
          // Rotate even after an unaffordable live quote so another facility can progress.
          const targets = policyTools.upgradeTargets(state.policy);
          const index = targets.findIndex(row => row.facilityId === selected.input.facilityId);
          const latest = read();
          if (latest.automation?.revision !== state.revision) return { skipped: true };
          latest.automation.nextUpgrade = targets[(index + 1) % targets.length].facilityId;
          save(latest);
        }
        attemptingAction = selected.action;
        const result = await performAutomatic(selected, state.revision, slot, automationTarget(selected, snapshot), markOperationNotSent);
        if (checkingGift && result.outcome === 'not_sent') gifts.notSent();
        if (selected.action === 'claimShineGift' && result.outcome === 'confirmed' && !result.sceneRecoveryRequired)
          displayRetryAt = now() + 1500;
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
          if (viewedSlot.key === 'mallGift') gifts.reset();
          if (viewedSlot.key === 'shineGifts') displayRetryAt = now() + 8000;
          const latest = read();
          const pausedSale = attemptingAction === 'sell' && viewedSlot.key === 'sellProducts' && salePause?.until > wallNow();
          if (!pausedSale && latest.automation?.revision === state.revision) {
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
    return gifts.attempt(scheduleRecord, day)?.outcome === 'confirmed' ? day : null;
  }
  function currentDailyEarnings() {
    if (!scheduleRecord || !network.isConnected()) return null;
    return dailyEarnings.summary(scheduleRecord, network.getUserState().gid, now());
  }
  function stateRevision() {
    return patrolOwner === String(network.getUserState().gid) && patrolSocket === network.getWs() && network.isConnected() ? automaticRevision : 0;
  }
  return { schedule, grassHarvested, getForagePlan: grass.plan, observeRoster, removeFriend, claimedGiftDay, currentDailyEarnings, harvestRemainSec, stateRevision, getFriends: () => safe(getFriends, true, true), getState: (view, shopId) => safe(() => getState(view, shopId, undefined, true)),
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
      readFarmBag: () => require('./bag-reader').getBag(2500),
      canAutomate: () => typeof automationAdmission === 'function' && automationAdmission(),
      canQuiet: () => automationAdmission?.('quiet') === true,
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
function removeRanchFriend(gid) { instance?.removeFriend(gid); }
let automationAdmission;
let automationWake;
module.exports = { createRanchService, planIdentity, sumItems,
  runRanchFriendTask: (...args) => service().runFriendTask(...args),
  runRanchOwnTask: (...args) => service().runOwnTask(...args),
  bindRanchAutomation: (callback, wake) => {
    automationAdmission = callback;
    automationWake = wake;
    const friendApi = require('./friend-api');
    friendApi.setRanchRosterListener(snapshot => instance?.observeRoster(snapshot));
    friendApi.onFriendRemoved?.(removeRanchFriend);
  },
  getRanchSchedule: () => service().schedule(),
  getForagePlan: options => automationAdmission ? service().getForagePlan(options) : null,
  onGrassHarvest: () => instance?.grassHarvested(),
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
