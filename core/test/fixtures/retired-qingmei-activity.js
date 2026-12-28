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

const { types } = require('../../src/utils/proto');
const QINGMEI_GROUP_ACTIVITY_ID = 2026121700;
const QINGMEI_DAILY_ACTIVITY_ID = 2026121701;
const QINGMEI_BREW_ACTIVITY_ID = 2026121702;
const { QINGMEI_SEED_ITEM_ID, QINGMEI_ACTIVITY_BEGIN_SEC, QINGMEI_ACTIVITY_END_SEC,
  QINGMEI_SEED_END_SEC } = require('../../src/services/black-plum-season');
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

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const network = require('../../src/utils/network');
const clock = require('../../src/utils/utils');
const bag = require('../../src/services/bag-reader');
const supply = require('./retired-qingmei-supply');
const receipts = require('./retired-qingmei-receipts');
const { getDataFile } = require('../../src/config/runtime-paths');
const { createActivityReadCache } = require('../../src/controllers/activity-read-cache');
const { writeJsonFileAtomic } = require('../../src/services/json-db');
const { classifyWriteFailure } = require('../../src/services/operation-error-meta');
const day = () => Math.floor((clock.getServerTimeSec() + 28800) / 86400);
const active = () => clock.getServerTimeSec() >= QINGMEI_ACTIVITY_BEGIN_SEC
  && clock.getServerTimeSec() <= QINGMEI_ACTIVITY_END_SEC;
const positive = n => Number.isSafeInteger(Number(n)) && Number(n) > 0;
const quantity = n => Number.isSafeInteger(n) && n >= 0;
const previews = new Map();
const panelReads = createActivityReadCache({ ttlMs: 15000, now: () => Date.now() });
const panelKey = 'qingmei';
let panelSlot;
let writing = false;
let generation = 0;
let latestProgress;
let nextCheck = Date.now() + 4000;
let lastSupplyCheck = null;
let waitingForFruit = null;
let lastHarvest = null;
const sowBefore = duration => QINGMEI_ACTIVITY_END_SEC - Number(duration) - 300;

function policyOf(journal) {
  const saved = journal.policy;
  const rounds = saved?.rounds;
  return {
    revision: Number.isSafeInteger(saved?.revision) ? saved.revision : 0,
    claim: saved?.claim === true,
    plant: saved?.plant === true,
    brew: saved?.brew === true,
    share: saved?.share === true,
    rounds: rounds === undefined ? 3 : [1, 2, 3].includes(rounds) ? rounds : null,
    fruitLimit: quantity(saved?.fruitLimit) ? saved.fruitLimit : null,
    fruitReserve: quantity(saved?.fruitReserve) ? saved.fruitReserve : null,
  };
}

// A saved choice is scoped to this account and this period only.
function setQingmeiPolicy(input) {
  const preview = previews.get(input?.stamp);
  if (!preview || writing || input.confirm !== true) throw new Error('请刷新后再保存托管设置');
  const { ctx } = preview;
  check(ctx);
  const journal = readJournal(ctx);
  const old = policyOf(journal);
  const value = input.policy;
  if (old.revision !== value?.revision || JSON.parse(preview.state).policy.revision !== old.revision
      || old.revision >= Number.MAX_SAFE_INTEGER)
    throw new Error('托管设置已变化，请刷新');
  const { fruitLimit, fruitReserve } = old;
  const next = { ...old, revision: old.revision + 1 };
  if (input.clearLimits === true) {
    if (old.brew || old.share || Object.hasOwn(journal, 'brew') || Object.keys(value).some(key => key !== 'revision'))
      throw new Error('请先停止酿造与出售并核对上一笔投料，再单独清除用量设置');
    next.fruitLimit = null;
    next.fruitReserve = null;
  }
  for (const field of ['claim', 'plant', 'brew', 'share', 'rounds']) {
    if (!Object.hasOwn(value, field)) continue;
    if (field === 'rounds' ? ![1, 2, 3].includes(value[field]) : typeof value[field] !== 'boolean')
      throw new Error('托管选项或轮次无效');
    next[field] = value[field];
  }
  for (const field of ['fruitLimit', 'fruitReserve']) {
    if (!Object.hasOwn(value, field)) continue;
    if (value[field] === null && old[field] === null) continue;
    if (!quantity(value[field])) throw new Error('黑布林上限和留存须为非负安全整数');
    next[field] = value[field];
  }
  if (next.brew && !old.brew && (next.fruitLimit === null || next.fruitReserve === null))
    throw new Error('开启自动酿造须填写本期上限和最少留存');
  const expands = (next.fruitLimit !== null && (fruitLimit === null || next.fruitLimit > fruitLimit))
    || (next.fruitReserve !== null && (fruitReserve === null || next.fruitReserve < fruitReserve))
    || (next.brew && (!old.brew || (next.rounds !== null && (old.rounds === null || next.rounds > old.rounds))));
  if ((next.plant && !old.plant && input.plant !== true) || (expands && input.useStock !== true)
      || (next.share && !old.share && input.share !== true))
    throw new Error('请单独确认播种、酿造和分享出售的授权');
  supply.configure(journal, input, next, clock.getServerTimeSec());
  journal.policy = next;
  writeJsonFileAtomic(ctx.file, journal);
  generation++;
  invalidatePanelRead();
  previews.clear();
  waitingForFruit = null;
  nextCheck = Date.now() + 2000;
  return { message: input.clearLimits === true ? '已清除用量设置，本期消耗记录已保留' : '已保存本期琼酿托管设置', policy: journal.policy };
}

function plantingDecision() {
  if (!active() || !network.isConnected?.() || !/^[1-9]\d*$/.test(String(network.getUserState?.()?.gid))) return null;
  const ctx = session();
  const start = readJournal(ctx);
  const saved = policyOf(start);
  if (!saved.plant) return null;
  const config = require('../../src/config/gameConfig');
  const plant = config.getPlantBySeedId(QINGMEI_SEED_ITEM_ID);
  const duration = plant && config.getPlantGrowTime(plant.id);
  const ready = () => {
    try {
      check(ctx);
      const policy = policyOf(readJournal(ctx));
      return policy.plant && policy.revision === saved.revision && Number(plant?.size) === 1 && positive(duration)
        && clock.getServerTimeSec() < sowBefore(duration);
    } catch { return false; }
  };
  const plan = { seed: QINGMEI_SEED_ITEM_ID, expectedPlant: Number(plant?.id), ready };
  if (!saved.claim || !supply.eligible(start.seedSupply, clock.getServerTimeSec())) return plan;
  const replenish = async (fieldReady, emptyField) => {
    const now = () => clock.getServerTimeSec();
    if (writing || !ready() || !fieldReady()) return false;
    const journal = readJournal(ctx);
    if (!supply.eligible(journal.seedSupply, now()) || journal.brew
        || (journal.claimDay === ctx.day && journal.claimedDay !== ctx.day)
        || (journal.lastResult?.action === 'claimSeed' && Date.now() < journal.lastResult.at + 60000)) return false;
    if (lastSupplyCheck?.gid === ctx.gid && lastSupplyCheck.socket === ctx.socket
        && lastSupplyCheck.revision === saved.revision && lastSupplyCheck.day === ctx.day
        && Date.now() < lastSupplyCheck.until) return false;
    lastSupplyCheck = { gid: ctx.gid, socket: ctx.socket, day: ctx.day, revision: saved.revision, until: Date.now() + 300000 };
    const original = JSON.stringify(journal.seedSupply);
    writing = true;
    try {
      return await supply.replenish({ journal, now, emptyField,
        ready: () => ready() && fieldReady() && JSON.stringify(readJournal(ctx).seedSupply) === original,
        grantClaimed: async () => {
          const daily = await readDailyGrant(ctx);
          return expectedGrant(daily) && daily.claimed === true;
        },
        persist: () => {
          // Another activity read may have reconciled the independent brewing receipt.
          const latest = readJournal(ctx);
          latest.seedSupply = journal.seedSupply;
          writeJsonFileAtomic(ctx.file, latest);
          generation++;
          previews.clear();
          invalidatePanelRead();
        },
      });
    } finally { writing = false; }
  };
  return { ...plan, replenish };
}

function chooseNext(state) {
  if (!state) return null;
  const { policy, actions } = state;
  if (policy.claim && actions.claimSeed.enabled) return 'claimSeed';
  if (policy.rounds === null) return null;
  if (actions.settle.enabled && policy.share
      && (state.currentRound >= policy.rounds || !actions.continue.enabled)) return 'settle';
  if (actions.continue.enabled && policy.brew && state.currentRound < policy.rounds) return 'continue';
  if (actions.start.enabled && policy.brew && autoAllowance(state) > 0) return 'start';
  return null;
}

const validBrewIntent = value => value && ['start', 'continue', 'settle'].includes(value.action) && quantity(value.round);

function fruitUsage(journal) {
  const used = Object.hasOwn(journal, 'autoFruitUsed') ? journal.autoFruitUsed : 0;
  let pending = 0;
  if (Object.hasOwn(journal, 'brew')) {
    const intent = journal.brew;
    if (!validBrewIntent(intent)) pending = null;
    else if (Object.hasOwn(intent, 'autoFruit')) {
      pending = intent.action === 'start' && quantity(intent.autoFruit) && intent.autoFruit > 0 ? intent.autoFruit : null;
    }
  }
  return { used: quantity(used) ? used : null, pending };
}

const { order, autoAllowance, autoIngredients, manualSelection } = require('../../src/services/black-plum-batches');

function session() {
  const gid = String(network.getUserState()?.gid);
  if (!network.isConnected() || !/^[1-9]\d*$/.test(gid)) throw new Error('请先连接游戏账号');
  return { gid, socket: network.getWs(), day: day(), file: getDataFile('black-plum-202612-' + gid + '.json') };
}

function check(ctx) {
  if (!active() || !network.isConnected() || ctx.socket !== network.getWs()
      || ctx.gid !== String(network.getUserState()?.gid) || ctx.day !== day())
    throw new Error('活动时间或账号已变化，请刷新');
}

function invalidatePanelRead() {
  panelSlot = undefined;
  panelReads.clear(panelKey);
}

// A stock notification is only a reason to read again. It cannot select a
// batch, authorize a write, replace a receipt or bypass the worker's quiet gate.
function onBagDelta(changes) {
  if (writing || !active() || !Array.isArray(changes)) return;
  let gain = false, touched = false;
  for (const row of changes) {
    const id = Number(row?.item?.id);
    if (id !== QINGMEI_ITEM_ID && id !== QINGMEI_SEED_ITEM_ID) continue;
    touched = true;
    if (id === QINGMEI_ITEM_ID && positive(row?.delta)) gain = true;
  }
  if (touched) {
    latestProgress = undefined;
    invalidatePanelRead();
  }
  return gain && advanceFruitCheck();
}

function advanceFruitCheck() {
  if (!waitingForFruit) return false;
  const ctx = waitingForFruit;
  waitingForFruit = null;
  try { check(ctx); } catch { return false; }
  const at = Date.now() + 3000;
  if (nextCheck <= at) return false;
  nextCheck = at;
  return true;
}

// Some harvest replies name only the plots. Match the crop on those plots
// or an explicit fruit gain, then let the ordinary patrol re-read the bag.
function onHarvested(event) {
  if (!active() || writing) return false;
  const contains = (list, id) => Array.isArray(list) && list.includes(id);
  if (!contains(event?.fruitIds, QINGMEI_ITEM_ID) && !contains(event?.cropIds, 1020017)) return false;
  try { lastHarvest = { ctx: session(), at: Date.now() }; } catch { return false; }
  latestProgress = undefined;
  invalidatePanelRead();
  return advanceFruitCheck();
}

function getHarvestAt() {
  if (!lastHarvest) return 0;
  const age = Date.now() - lastHarvest.at;
  if (age < 0 || age >= 120000) return 0;
  try { check(lastHarvest.ctx); } catch { return 0; }
  return lastHarvest.at;
}

function checkPanelSlot(slot) {
  if (panelSlot !== slot) throw new Error('活动面板已变化，请刷新');
  try {
    check(slot.ctx);
    if (generation !== slot.generation || slot.closed !== (clock.getServerTimeSec() >= QINGMEI_SEED_END_SEC))
      throw new Error('活动面板已变化，请刷新');
  } catch (error) {
    invalidatePanelRead();
    throw error;
  }
}

function panelSlotFor(ctx) {
  const closed = clock.getServerTimeSec() >= QINGMEI_SEED_END_SEC;
  if (!panelSlot || panelSlot.ctx.gid !== ctx.gid || panelSlot.ctx.socket !== ctx.socket
      || panelSlot.ctx.day !== ctx.day || panelSlot.closed !== closed || panelSlot.generation !== generation
      || (panelSlot.harvestAt && clock.getServerTimeSec() >= panelSlot.harvestAt)) {
    invalidatePanelRead();
    panelSlot = { ctx, closed, generation };
  }
  return panelSlot;
}

function readJournal(ctx) {
  if (!fs.existsSync(ctx.file)) return {};
  const saved = JSON.parse(fs.readFileSync(ctx.file, 'utf8'));
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('无法读取酿造记录');
  return saved;
}

async function operate(ctx, id, cmd, extra = {}) {
  let bytes;
  try {
    check(ctx);
    if (id === QINGMEI_DAILY_ACTIVITY_ID && clock.getServerTimeSec() >= QINGMEI_SEED_END_SEC)
      throw new Error('本期领种已截止');
    bytes = types.BlackPlumRequest.encode({ id, cmd, ...extra }).finish();
  } catch (error) {
    error.isLocalRequestRejection = true;
    throw error;
  }
  const result = await network.sendMsgAsync('gamepb.activitypb.ActivityService', 'Operate', bytes);
  check(ctx);
  const reply = types.BlackPlumReply.decode(result.body);
  if ((Number(reply.id) && Number(reply.id) !== id) || (reply.cmd && reply.cmd !== cmd))
    throw new Error('活动回执与请求不匹配');
  return reply;
}

function validNode(node, id) {
  const info = node?.activity;
  if (!info || ![id, QINGMEI_GROUP_ACTIVITY_ID].includes(Number(info.id))) return false;
  const now = clock.getServerTimeSec();
  return (!Number(info.start_time) || now >= Number(info.start_time))
    && (!Number(info.end_time) || now <= Number(info.end_time));
}

function ingredient(entry) {
  const uid = String(entry?.uid);
  const count = String(entry?.count);
  if (!/^[1-9]\d{0,18}$/.test(uid) || BigInt(uid) > 9223372036854775807n
      || (typeof entry.uid === 'number' && !Number.isSafeInteger(entry.uid))
      || !/^[1-9]\d*$/.test(count) || !positive(count)) throw new Error('黑布林批次或数量无效');
  return { uid, count };
}

function picks(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('至少选择一组黑布林');
  const items = entries.map(ingredient);
  if (new Set(items.map(item => item.uid)).size !== items.length) throw new Error('黑布林批次重复');
  return items;
}

async function readDailyGrant(ctx) {
  check(ctx);
  const body = types.ActivityGetGroupRequest.encode({ id: QINGMEI_GROUP_ACTIVITY_ID }).finish();
  const response = await network.sendMsgAsync('gamepb.activitypb.ActivityService', 'GetGroup', body);
  check(ctx);
  const { group } = types.BlackPlumGroupReply.decode(response.body);
  if (!validNode(group, QINGMEI_GROUP_ACTIVITY_ID)) return null;
  const children = group.children.filter(node => Number(node.activity?.id) === QINGMEI_DAILY_ACTIVITY_ID);
  if (children.length !== 1 || !validNode(children[0], QINGMEI_DAILY_ACTIVITY_ID)) return null;
  const parent = Number(children[0].activity.parent_id);
  if (parent && parent !== QINGMEI_GROUP_ACTIVITY_ID) return null;
  return children[0].qingmei_daily_seed;
}

function expectedGrant(daily) {
  const grant = daily?.grant;
  return Number(grant?.grant_id) === QINGMEI_DAILY_GRANT_ID
    && Number(grant.item?.id) === QINGMEI_SEED_ITEM_ID && Number(grant.item.count) === QINGMEI_DAILY_SEED_COUNT;
}

async function read(ctx, slot) {
  const startedAt = generation;
  const { group } = await operate(ctx, QINGMEI_BREW_ACTIVITY_ID, QINGMEI_QUERY_OPERATE_TYPE);
  if (slot) checkPanelSlot(slot);
  if (!validNode(group, QINGMEI_BREW_ACTIVITY_ID)) return null;
  const brew = group.qingmei_brew_data;
  const currentRound = Number(brew?.current_round || 0);
  const maxRounds = Number(brew?.max_rounds || 0);
  const baseGold = Number(brew?.base_gold ?? 0);
  const started = baseGold > 0;
  const usable = !!brew && quantity(baseGold) && positive(maxRounds) && Number.isSafeInteger(currentRound)
    && currentRound >= 0 && currentRound <= maxRounds
    && (!Number(brew.reward_item_id) || Number(brew.reward_item_id) === QINGMEI_REWARD_ITEM_ID)
    && (!brew.ingredient_item_ids.length || brew.ingredient_item_ids.every(id => Number(id) === QINGMEI_ITEM_ID));
  const closed = clock.getServerTimeSec() >= QINGMEI_SEED_END_SEC;
  let daily;
  if (!closed) {
    try {
      daily = await readDailyGrant(ctx);
    } catch { check(ctx); }
  }
  if (slot) checkPanelSlot(slot);
  const known = expectedGrant(daily);
  let ingredients = [], balance = null, rewardBalance = null, seedBalance = null;
  try {
    const items = bag.getBagItems(await bag.getBag());
    const seeds = items.filter(i => Number(i.id) === QINGMEI_SEED_ITEM_ID && !i.is_locked && !i.isLocked && !i.locked);
    if (seeds.every(item => /^\d+$/.test(String(item.count))))
      seedBalance = seeds.reduce((sum, item) => sum + BigInt(String(item.count)), 0n).toString();
    const fruit = items.filter(i => Number(i.id) === QINGMEI_ITEM_ID && String(i.count) !== '0'
      && !i.is_locked && !i.isLocked && !i.locked);
    ingredients = fruit.length ? order(picks(fruit), fruit) : [];
    rewardBalance = items.filter(i => Number(i.id) === QINGMEI_REWARD_ITEM_ID)
      .reduce((sum, item) => sum + BigInt(String(item.count)), 0n).toString();
    balance = ingredients.reduce((sum, item) => sum + BigInt(item.count), 0n).toString();
  } catch { ingredients = []; }
  if (slot) checkPanelSlot(slot);
  else check(ctx);
  if (startedAt !== generation) throw new Error('活动记录已变化，请刷新');
  const journal = readJournal(ctx);
  if (!writing && supply.reconcile(journal)) {
    writeJsonFileAtomic(ctx.file, journal);
    generation++;
    previews.clear();
  }
  // A successful grant can become visible after Operate has returned. A
  // same-day intent and this period's unique, exact child are both required.
  if (!writing && known && daily.claimed === true && journal.claimDay === ctx.day && journal.claimedDay !== ctx.day) {
    receipts.recoverGrant(journal, ctx.day, seedBalance, Date.now());
    writeJsonFileAtomic(ctx.file, journal);
    generation++;
    previews.clear();
    if (!slot) invalidatePanelRead();
    require('../../src/services/warehouse').invalidatePanelBagCache();
  }
  const claimed = (known && daily.claimed === true) || journal.claimedDay === ctx.day;
  const pending = journal.brew;
  // A missing response never authorizes another write. Only a new server state releases the hold.
  if (usable && validBrewIntent(pending) && ((pending.action === 'start' && started)
      || (pending.action === 'continue' && (currentRound > pending.round || brew.finished))
      || (pending.action === 'settle' && !started && currentRound === 0))) {
    const usage = fruitUsage(journal);
    const reserved = Object.hasOwn(pending, 'autoFruit');
    if (!reserved || (pending.action === 'start' && usage.used !== null && usage.pending > 0
        && usage.pending <= Number.MAX_SAFE_INTEGER - usage.used)) {
      if (reserved) journal.autoFruitUsed = usage.used + usage.pending;
      delete journal.brew;
      if (pending.action === 'settle' || pending.action === 'start') delete journal.shared;
      writeJsonFileAtomic(ctx.file, journal);
      generation++;
    }
  }
  const quoteTotals = (brew?.quote_totals || []).map(String);
  const quote = group.qingmei_quote;
  const unconfirmedBrew = Object.hasOwn(journal, 'brew');
  const canBrew = usable && !unconfirmedBrew;
  const snapshot = {
    active: true, name: group.activity.title || '琼酿换万金', activityId: String(QINGMEI_BREW_ACTIVITY_ID),
    dailyActivityId: String(QINGMEI_DAILY_ACTIVITY_ID), ingredients, balance, rewardBalance, seedBalance,
    seedSupply: supply.view(journal, clock.getServerTimeSec()),
    receipts: receipts.recent(journal.receipts),
    policy: policyOf(journal), fruitUsage: fruitUsage(journal), lastResult: journal.lastResult || null,
    currentRound, maxRounds, baseGold: String(brew?.base_gold || 0), quoteTotals,
    quote: quote ? { round: Number(quote.round), totalGold: String(quote.total_gold), doubled: quote.doubled } : null,
    dailySeed: { claimed, known, closed, verifying: !closed && !claimed && journal.claimDay === ctx.day,
      reward: { itemId: QINGMEI_SEED_ITEM_ID, itemCount: QINGMEI_DAILY_SEED_COUNT } },
    pending: unconfirmedBrew || (!claimed && journal.claimDay === ctx.day),
    actions: {
      claimSeed: { enabled: !closed && known && !claimed && journal.claimDay !== ctx.day },
      start: { enabled: canBrew && !started && !brew.finished && currentRound === 0 && ingredients.length > 0 },
      continue: { enabled: canBrew && started && !brew.finished && currentRound < maxRounds },
      settle: { enabled: canBrew && started && currentRound > 0 && (quoteTotals.some(positive) || positive(quote?.total_gold)) },
    },
  };
  // This snapshot contains the reconciled journal and belongs to the new generation.
  if (slot) slot.generation = generation;
  return snapshot;
}

// 只读建议不进入交易凭据。施肥造成的时间变化不能使同一份酿造报价失效。
function seasonGuide(snapshot) {
  const config = require('../../src/config/gameConfig');
  const crop = config.getPlantBySeedId(QINGMEI_SEED_ITEM_ID);
  if (Number(crop?.size) !== 1 || Number(crop?.fruit?.id) !== QINGMEI_ITEM_ID) return null;
  const baseSeconds = config.getPlantGrowTime(crop.id);
  const seedDays = Math.floor((QINGMEI_SEED_END_SEC + 28800) / 86400)
    - Math.floor((QINGMEI_ACTIVITY_BEGIN_SEC + 28800) / 86400);
  const fruitPerSeed = Number(crop.fruit.count);
  const standard = seedDays * QINGMEI_DAILY_SEED_COUNT * fruitPerSeed;
  if (![baseSeconds, seedDays, fruitPerSeed, standard].every(n => Number.isSafeInteger(n) && n > 0)) return null;
  const { policy } = snapshot;
  const { isAutomationOn } = require('../../src/models/store');
  const farm = isAutomationOn('farm');
  const field = require('../../src/services/farming-orchestrator').getCropProgress(Number(crop.id));
  const serverNow = clock.getServerTimeSec();
  const lastSowBefore = sowBefore(baseSeconds);
  return {
    baseSeconds, seedDays, fruitPerSeed, field, harvestAt: getHarvestAt(),
    serverNow, lastSowBefore, stopSeedAt: QINGMEI_SEED_END_SEC, closeAt: QINGMEI_ACTIVITY_END_SEC + 1,
    sow: serverNow < lastSowBefore,
    autoPlant: !!(farm && isAutomationOn('plant')), autoHarvest: !!(farm && isAutomationOn('harvest')),
    budget: { limit: policy.fruitLimit ?? standard, reserve: policy.fruitReserve ?? 0, rounds: policy.rounds ?? 3 },
  };
}

async function getQingmeiActivity({ forPanel } = {}) {
  if (!active()) {
    if (forPanel) invalidatePanelRead();
    return null;
  }
  let ctx;
  try {
    ctx = session();
  } catch (error) {
    if (forPanel) invalidatePanelRead();
    throw error;
  }
  let snapshot;
  if (forPanel) {
    const slot = panelSlotFor(ctx);
    try {
      ({ value: snapshot } = await panelReads.read(panelKey, async () => {
        checkPanelSlot(slot);
        const value = await read(ctx, slot);
        checkPanelSlot(slot);
        return value;
      }));
    } catch (error) {
      checkPanelSlot(slot);
      throw error;
    }
    checkPanelSlot(slot);
  } else {
    snapshot = await read(ctx);
  }
  if (!snapshot) return null;
  const stamp = randomUUID();
  if (previews.size >= 16) previews.delete(previews.keys().next().value);
  previews.set(stamp, { ctx, at: Date.now(), state: JSON.stringify(snapshot) });
  const auto = chooseNext(snapshot);
  const reasons = { claimSeed: '领取今日种子', start: '投入可用黑布林', continue: '继续下一轮酿造', settle: '分享出售本轮紫琼酿' };
  const policy = snapshot.policy;
  let next = reasons[auto];
  if (!next) {
    if (snapshot.pending) next = snapshot.fruitUsage.pending === null ? '投料记录异常，请核对本期记录' : '核对上次操作回执';
    else if (snapshot.actions.settle.enabled && !policy.share) next = '已保留报价，可手动出售';
    else if (policy.claim && !snapshot.dailySeed.known && !snapshot.dailySeed.closed) next = '重新核对当天发种资格';
    else if ((policy.brew || policy.share) && policy.rounds === null) next = '请重新保存目标轮次';
    else if (policy.brew && (policy.fruitLimit === null || policy.fruitReserve === null)) next = '自动投入已暂停，请保存本期上限和最少留存';
    else if (policy.brew && snapshot.balance === null) next = '重新读取背包';
    else if (policy.brew && (snapshot.fruitUsage.used === null || snapshot.fruitUsage.pending === null)) next = '自动投入已暂停，需核对本期用量记录';
    else if (policy.brew && snapshot.fruitUsage.used >= policy.fruitLimit) next = '已达到本期自动投入上限';
    else if (policy.brew && snapshot.balance === '0') next = '等待收获黑布林';
    else if (policy.brew && snapshot.ingredients.every(item => !item.priceFactor))
      next = '已保留特殊变异批次，等待可自动投入的黑布林';
    else if (policy.brew && BigInt(snapshot.balance) <= BigInt(policy.fruitReserve)) next = '等待库存高于最少留存';
    else if (policy.claim && snapshot.dailySeed.claimed && !snapshot.dailySeed.closed) next = '次日巡查时领种';
    else if (policy.plant) next = '巡田时检查可用空地';
    else next = '按需手动操作';
  }
  if (auto && process.env.FARM_ACCOUNT_ID) {
    const pauseMs = require('../../src/models/store').getPauseRemainMs(process.env.FARM_ACCOUNT_ID);
    if (pauseMs > 0) {
      const at = new Date(Date.now() + pauseMs + 28800000).toISOString().slice(11, 16);
      next = '免打扰至 ' + at + '（北京），恢复巡查后' + next;
    }
  }
  const guide = seasonGuide(snapshot);
  if (forPanel && panelSlot && guide?.autoHarvest && positive(guide.field?.count)
      && quantity(guide.field?.nextAt) && guide.field.nextAt > guide.serverNow) {
    panelSlot.harvestAt = guide.field.nextAt;
  }
  if (!auto && !snapshot.pending && policy.plant && guide && !guide.sow && !policy.brew && !policy.share
      && (!policy.claim || snapshot.dailySeed.closed)) next = '新播种已赶不上本期酿造';
  if (guide?.field?.count && next === '按需手动操作')
    next = guide.autoHarvest ? '成熟后自动收获黑布林' : '黑布林成熟后可收获';
  const nextFruit = auto === 'start' ? autoAllowance(snapshot) : 0;
  return { ...snapshot, stamp, next, guide, nextFruit, selection: manualSelection(snapshot) };
}

// The status stream carries only a timestamp. Read the worker's post-action
// snapshot without querying the game, extending its stamp or reserving stock.
function getQingmeiProgress() {
  const saved = latestProgress;
  if (!saved || writing || saved.generation !== generation) return null;
  const preview = previews.get(saved.snapshot.stamp);
  if (!preview || Date.now() < preview.at || Date.now() - preview.at >= 120000) return null;
  try { check(preview.ctx); } catch { return null; }
  const snapshot = saved.snapshot;
  const now = clock.getServerTimeSec();
  if (!snapshot.guide) return snapshot;
  if (snapshot.dailySeed.closed !== (now >= QINGMEI_SEED_END_SEC)
      || snapshot.guide.sow !== (now < snapshot.guide.lastSowBefore)) return null;
  return { ...snapshot, guide: { ...snapshot.guide, serverNow: now } };
}

async function execute(action, input, patrolPermit) {
  const preview = previews.get(input?.stamp);
  if (writing || !preview || input.confirm !== true) throw new Error('请刷新活动，并确认本次操作');
  const { ctx } = preview;
  const permit = patrolPermit || (() => true);
  let verifySeed = false;
  check(ctx);
  writing = true;
  latestProgress = undefined;
  try {
    invalidatePanelRead();
    const state = await read(ctx);
    if (!state?.actions[action].enabled || (patrolPermit && chooseNext(state) !== action)
        || preview.state !== JSON.stringify(state)
        || Date.now() - preview.at > 120000 || Date.now() < preview.at) throw new Error('活动状态已变化，请刷新');
    const journal = readJournal(ctx);
    const claim = action === 'claimSeed';
    const autoFruit = action === 'start' && patrolPermit ? autoAllowance(state) : null;
    let params, cmd;
    if (claim) {
      cmd = QINGMEI_CLAIM_SEED_OPERATE_TYPE;
      params = { qingmei_claim_params: { grant_id: QINGMEI_DAILY_GRANT_ID } };
    } else if (action === 'start') {
      const selected = autoFruit === null ? input.ingredients : autoIngredients(state, autoFruit);
      const items = picks(selected).map(({ uid, count }) => {
        const stock = state.ingredients.find(item => item.uid === uid);
        if (!stock || BigInt(count) > BigInt(stock.count)) throw new Error('黑布林库存不足或批次已变化');
        return { id: uid, count };
      });
      cmd = QINGMEI_START_BREW_OPERATE_TYPE;
      params = { qingmei_wine_start: { items } };
    } else if (action === 'continue') {
      cmd = QINGMEI_CONTINUE_BREW_OPERATE_TYPE;
      params = { qingmei_wine_brew: {} };
    } else {
      if (input.share !== true) throw new Error('请单独确认分享出售');
      cmd = QINGMEI_SETTLE_BREW_OPERATE_TYPE;
      params = { qingmei_wine_sell: { multiple: QINGMEI_SETTLEMENT_MODE } };
    }
    check(ctx);
    if (!permit()) throw new Error('托管已暂停');
    generation++;
    previews.clear();
    const token = randomUUID();
    if (claim) {
      journal.claimDay = ctx.day;
      journal.claimAttempt = { day: ctx.day, auto: !!patrolPermit, before: state.seedBalance };
    } else journal.brew = { action, round: state.currentRound, token, ...(autoFruit === null ? {} : { autoFruit }) };
    writeJsonFileAtomic(ctx.file, journal);
    verifySeed = claim;
    let reply, already = false;
    try {
      if (action === 'settle' && !journal.shared) {
        const request = types.BlackPlumShareRequest.encode({ field_1: QINGMEI_SHARE_SOURCE, field_4: QINGMEI_SHARE_SCENE }).finish();
        const share = await network.sendMsgAsync('gamepb.sharepb.ShareService', 'ReportShare', request);
        check(ctx);
        types.ReportShareReply.decode(share.body);
        const latest = readJournal(ctx);
        if (latest.brew?.token !== token) throw new Error('活动状态已变化，请刷新');
        latest.shared = true;
        writeJsonFileAtomic(ctx.file, latest);
      }
      if (!permit()) throw Object.assign(new Error('托管已暂停'), { isLocalRequestRejection: true });
      reply = await operate(ctx, claim ? QINGMEI_DAILY_ACTIVITY_ID : QINGMEI_BREW_ACTIVITY_ID, cmd, params);
    } catch (err) {
      const blockedLocally = err?.isSessionAuthorityRejection === true || err?.code === 'LOCAL_BUSINESS_PAUSED';
      const evidence = blockedLocally && err.outcome === undefined
        ? { ...err, isLocalRequestRejection: true, outcome: 'not_sent' } : err;
      const { unsent, rejected } = classifyWriteFailure(evidence);
      if (claim && rejected === QINGMEI_DAILY_ALREADY_CLAIMED_CODE) {
        already = true;
      } else {
        if (unsent || rejected) {
          const latest = readJournal(ctx);
          if (claim && latest.claimDay === ctx.day) {
            delete latest.claimDay;
            delete latest.claimAttempt;
            writeJsonFileAtomic(ctx.file, latest);
            verifySeed = false;
          } else if (!claim && latest.brew?.token === token) {
            delete latest.brew;
            writeJsonFileAtomic(ctx.file, latest);
          }
        }
        throw err;
      }
    }
    let message;
    let received = claim && !already && reply.rewards.some(i =>
      Number(i.id) === QINGMEI_SEED_ITEM_ID && Number(i.count) === QINGMEI_DAILY_SEED_COUNT);
    // Other rewards can be present without the seed item. In either case
    // only the exact grant can confirm a response that omitted the seeds.
    if (claim && !already && !received) {
      const currentGrant = await readDailyGrant(ctx);
      check(ctx);
      received = currentGrant?.claimed === true && expectedGrant(currentGrant);
    }
    if (claim && (already || received)) {
      if (already) {
        const latest = readJournal(ctx);
        latest.claimedDay = ctx.day;
        delete latest.claimAttempt;
        writeJsonFileAtomic(ctx.file, latest);
      }
      message = already ? '今日黑布林种子已经领取' : '已领取 24 个黑布林种子';
    }
    if (action === 'start' && positive(reply.qingmei_brew_started?.base_gold)) message = '已开始酿造紫琼酿';
    const quote = reply?.qingmei_quote;
    if (action === 'continue' && Number(quote?.round) === state.currentRound + 1 && positive(quote.total_gold))
      message = '第 ' + quote.round + ' 轮报价为 ' + quote.total_gold + ' 金豆豆';
    const sale = reply?.qingmei_settlement;
    if (action === 'settle' && Number(sale?.settlement_mode) === QINGMEI_SETTLEMENT_MODE && positive(sale.total_gold)
        && Number(sale.reward?.id) === QINGMEI_REWARD_ITEM_ID && String(sale.reward.count) === String(sale.total_gold))
      message = '分享出售成功，获得 ' + sale.total_gold + ' 金豆豆';
    if (!message) throw new Error('缺少匹配的活动回执，已禁止重复提交，请刷新核对');
    check(ctx);
    // The presentation cache can still contain the pre-claim bag for a minute.
    require('../../src/services/warehouse').invalidatePanelBagCache();
    if (!already) {
      const at = Date.now();
      const latest = readJournal(ctx);
      if (claim) {
        latest.claimedDay = ctx.day;
        delete latest.claimAttempt;
      }
      latest.lastResult = { action, message, at };
      receipts.record(latest, action, at, !!patrolPermit, params, reply);
      writeJsonFileAtomic(ctx.file, latest);
      const event = { claimSeed: 'plum_seed', start: 'plum_start', continue: 'plum_quote', settle: 'plum_sale' }[action];
      try { require('../../src/services/automation-observability').logActivityAction(event, 1, { id: randomUUID(), at }); }
      catch { /* The confirmed result is already in the local journal. */ }
    }
    verifySeed = false;
    const snapshot = await getQingmeiActivity().catch(() => null);
    check(ctx);
    if (!already && snapshot && snapshot.lastResult?.action === action && !snapshot.pending) {
      latestProgress = { snapshot, generation };
    }
    return { message, snapshot };
  } finally {
    invalidatePanelRead();
    writing = false;
    // A manual claim can run when the patrol is asleep. The persisted
    // claim day blocks another send, even if this worker restarts.
    if (verifySeed) nextCheck = Date.now() + 5000;
  }
}

async function patrol(current) {
  if (Date.now() < nextCheck) return;
  nextCheck = Date.now() + 15000;
  if (writing || !current()) return;
  waitingForFruit = null;
  if (!active()) { nextCheck = Infinity; return; }
  const ctx = session();
  const journal = readJournal(ctx);
  const policy = policyOf(journal);
  const verifyGrant = journal.claimDay === ctx.day && journal.claimedDay !== ctx.day;
  if (!policy.brew && !policy.share && ((!policy.claim && !verifyGrant) || clock.getServerTimeSec() >= QINGMEI_SEED_END_SEC)) {
    nextCheck = Infinity;
    return;
  }
  const nextDay = (ctx.day + 1) * 86400 - 28800;
  const later = seconds => Date.now() + Math.max(2000, Math.min(seconds, nextDay - clock.getServerTimeSec() + 2) * 1000);
  nextCheck = later(180);
  try {
    const state = await getQingmeiActivity();
    if (!state || !current() || state.policy.revision !== policy.revision) return;
    check(ctx);
    const action = chooseNext(state);
    if (!action) {
      const onlySeed = !policy.brew && !policy.share && state.dailySeed.claimed;
      let delay = onlySeed ? 86400 : 300;
      if (policy.brew && !state.pending && state.baseGold === '0' && state.balance != null
          && quantity(policy.fruitLimit) && quantity(policy.fruitReserve) && quantity(state.fruitUsage.used)
          && state.fruitUsage.used < policy.fruitLimit && policy.rounds != null) {
        waitingForFruit = ctx;
        const next = state.guide?.field?.nextAt;
        const remaining = next - clock.getServerTimeSec();
        if (state.guide?.autoHarvest && quantity(next) && remaining > 0) delay = Math.min(delay, remaining + 3);
      }
      nextCheck = onlySeed && !policy.claim ? Infinity : later(delay);
      if (verifyGrant && state.dailySeed.claimed && state.lastResult?.recovered) {
        latestProgress = { snapshot: state, generation };
        return { message: state.lastResult.message, snapshot: state };
      }
      return;
    }
    const result = await execute(action, {
      stamp: state.stamp, confirm: true, share: policy.share,
    }, current);
    nextCheck = later(result.snapshot && chooseNext(result.snapshot) ? 8 : 180);
    return result;
  } catch {
    if (!verifyGrant && nextCheck <= Date.now() + 5000) return;
    if (current()) clock.log('活动', '琼酿托管已暂停本次操作，将按下一次读取结果重新判断', {
      module: 'activity', event: 'plum_check', result: 'paused', logKind: 'status',
    });
  }
}

const claimQingmeiDailySeed = input => execute('claimSeed', input);
const startQingmeiBrew = input => execute('start', input);
const continueQingmeiBrew = input => execute('continue', input);
const settleQingmeiBrew = input => execute('settle', input);

module.exports = {
  QINGMEI_SEED_END_SEC,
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
  getQingmeiProgress,
  setQingmeiPolicy,
  plantingDecision,
  onBagDelta,
  onHarvested,
  getHarvestAt,
  chooseNext,
  patrol,
  nextAt: () => clock.getServerTimeSec() > QINGMEI_ACTIVITY_END_SEC ? Infinity : nextCheck,
  claimQingmeiDailySeed,
  startQingmeiBrew,
  continueQingmeiBrew,
  settleQingmeiBrew,
};

// Historical request boundary for in-flight settlement regression coverage.
module.exports.registerHistoricalQingmeiRoutes = function registerHistoricalQingmeiRoutes(context) {
  const { getAuthorizedAccountId, requireConnectedAccount, capturePanelAccess } =
    require('../../src/controllers/admin-activity-route-helpers');
  const { app, provider, sendProviderError } = context;
  const entries = [
    ['get', '', 'getQingmeiActivity'],
    ['get', '/progress', 'getQingmeiProgress'],
    ['post', '/policy', 'setQingmeiPolicy'],
    ['post', '/daily-seed/claim', 'claimQingmeiDailySeed'],
    ['post', '/brew/start', 'startQingmeiBrew'],
    ['post', '/brew/continue', 'continueQingmeiBrew'],
    ['post', '/brew/settle', 'settleQingmeiBrew'],
  ];
  for (const [verb, suffix, method] of entries) {
    const ended = () => clock.getServerTimeSec() > QINGMEI_ACTIVITY_END_SEC;
    const retire = res => res.status(410).json({ ok: false, error: '琼酿活动已结束，未结算奖励请查看游戏邮箱' });
    app[verb]('/api/activity/qingmei' + suffix, async (req, res) => {
      const id = getAuthorizedAccountId(req, res, context);
      if (!id) return;
      if (ended()) return retire(res);
      if (!requireConnectedAccount(res, provider, id, '账号未连接，请先登录')) return;
      const access = capturePanelAccess(context, req, id);
      if (access.rejectChanged(res)) return;
      try {
        const data = await provider[method](id, ...(verb === 'post' ? [req.body] : []));
        if (access.rejectChanged(res)) return;
        if (verb === 'get' && ended()) return retire(res);
        return res.json({ ok: true, data });
      } catch (error) {
        if (access.rejectChanged(res)) return;
        if (verb === 'get' && ended()) return retire(res);
        return sendProviderError(res, error);
      }
    });
  }
};
