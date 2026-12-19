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

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const network = require('../utils/network');
const clock = require('../utils/utils');
const bag = require('./bag-reader');
const { getDataFile } = require('../config/runtime-paths');
const { writeJsonFileAtomic } = require('./json-db');
const QINGMEI_SEED_END_SEC = QINGMEI_ACTIVITY_END_SEC + 1 - 86400;
const day = () => Math.floor((clock.getServerTimeSec() + 28800) / 86400);
const active = () => clock.getServerTimeSec() >= QINGMEI_ACTIVITY_BEGIN_SEC
  && clock.getServerTimeSec() <= QINGMEI_ACTIVITY_END_SEC;
const positive = n => Number.isSafeInteger(Number(n)) && Number(n) > 0;
const previews = new Map();
let writing = false;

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

function readJournal(ctx) {
  if (!fs.existsSync(ctx.file)) return {};
  const saved = JSON.parse(fs.readFileSync(ctx.file, 'utf8'));
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('无法读取酿造记录');
  return saved;
}

async function operate(ctx, id, cmd, extra = {}) {
  check(ctx);
  if (id === QINGMEI_DAILY_ACTIVITY_ID && clock.getServerTimeSec() >= QINGMEI_SEED_END_SEC)
    throw new Error('本期领种已截止');
  const bytes = types.BlackPlumRequest.encode({ id, cmd, ...extra }).finish();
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

async function read(ctx) {
  const { group } = await operate(ctx, QINGMEI_BREW_ACTIVITY_ID, QINGMEI_QUERY_OPERATE_TYPE);
  if (!validNode(group, QINGMEI_BREW_ACTIVITY_ID)) return null;
  const brew = group.qingmei_brew_data;
  const currentRound = Number(brew?.current_round || 0);
  const maxRounds = Number(brew?.max_rounds || 0);
  const started = positive(brew?.base_gold);
  const usable = !!brew && positive(maxRounds) && Number.isSafeInteger(currentRound)
    && currentRound >= 0 && currentRound <= maxRounds
    && (!Number(brew.reward_item_id) || Number(brew.reward_item_id) === QINGMEI_REWARD_ITEM_ID)
    && (!brew.ingredient_item_ids.length || brew.ingredient_item_ids.every(id => Number(id) === QINGMEI_ITEM_ID));
  const closed = clock.getServerTimeSec() >= QINGMEI_SEED_END_SEC;
  let daily;
  if (!closed) {
    try {
      const result = await operate(ctx, QINGMEI_DAILY_ACTIVITY_ID, QINGMEI_QUERY_OPERATE_TYPE);
      if (validNode(result.group, QINGMEI_DAILY_ACTIVITY_ID)) daily = result.group.qingmei_daily_seed;
    } catch { check(ctx); }
  }
  const grant = daily?.grant;
  const known = Number(grant?.grant_id) === QINGMEI_DAILY_GRANT_ID
    && Number(grant.item?.id) === QINGMEI_SEED_ITEM_ID && Number(grant.item.count) === QINGMEI_DAILY_SEED_COUNT;
  let ingredients = [], balance = null, rewardBalance = null;
  try {
    const items = bag.getBagItems(await bag.getBag());
    const fruit = items.filter(i => Number(i.id) === QINGMEI_ITEM_ID && Number(i.count) !== 0);
    ingredients = fruit.length ? picks(fruit).sort((a, b) => a.uid.localeCompare(b.uid)) : [];
    rewardBalance = items.filter(i => Number(i.id) === QINGMEI_REWARD_ITEM_ID)
      .reduce((sum, item) => sum + BigInt(String(item.count)), 0n).toString();
    balance = ingredients.reduce((sum, item) => sum + BigInt(item.count), 0n).toString();
  } catch { ingredients = []; }
  check(ctx);
  const journal = readJournal(ctx);
  const claimed = daily?.claimed === true || journal.claimedDay === ctx.day;
  const pending = journal.brew;
  // A missing response never authorizes another write. Only a new server state releases the hold.
  if (usable && pending && ((pending.action === 'start' && started)
      || (pending.action === 'continue' && (currentRound > pending.round || brew.finished))
      || (pending.action === 'settle' && !started && currentRound === 0))) {
    delete journal.brew;
    writeJsonFileAtomic(ctx.file, journal);
  }
  const quoteTotals = (brew?.quote_totals || []).map(String);
  const quote = group.qingmei_quote;
  const canBrew = usable && !journal.brew;
  return {
    active: true, name: group.activity.title || '琼酿换万金', activityId: String(QINGMEI_BREW_ACTIVITY_ID),
    dailyActivityId: String(QINGMEI_DAILY_ACTIVITY_ID), ingredients, balance, rewardBalance,
    currentRound, maxRounds, baseGold: String(brew?.base_gold || 0), quoteTotals,
    quote: quote ? { round: Number(quote.round), totalGold: String(quote.total_gold), doubled: quote.doubled } : null,
    dailySeed: { claimed, known, closed, reward: { itemId: QINGMEI_SEED_ITEM_ID, itemCount: QINGMEI_DAILY_SEED_COUNT } },
    pending: !!journal.brew || (!claimed && journal.claimDay === ctx.day),
    actions: {
      claimSeed: { enabled: !closed && known && !claimed && journal.claimDay !== ctx.day },
      start: { enabled: canBrew && !started && !brew.finished && currentRound === 0 && ingredients.length > 0 },
      continue: { enabled: canBrew && started && !brew.finished && currentRound < maxRounds },
      settle: { enabled: canBrew && started && currentRound > 0 && (quoteTotals.some(positive) || positive(quote?.total_gold)) },
    },
  };
}

async function getQingmeiActivity() {
  if (!active()) return null;
  const ctx = session();
  const snapshot = await read(ctx);
  if (!snapshot) return null;
  const stamp = randomUUID();
  if (previews.size >= 16) previews.delete(previews.keys().next().value);
  previews.set(stamp, { ctx, at: Date.now(), state: JSON.stringify(snapshot) });
  return { ...snapshot, stamp };
}

async function execute(action, input) {
  const preview = previews.get(input?.stamp);
  if (writing || !preview || input.confirm !== true) throw new Error('请刷新活动，并确认本次操作');
  const { ctx } = preview;
  check(ctx);
  writing = true;
  try {
    const state = await read(ctx);
    if (!state?.actions[action].enabled || preview.state !== JSON.stringify(state)
        || Date.now() - preview.at > 120000 || Date.now() < preview.at) throw new Error('活动状态已变化，请刷新');
    const journal = readJournal(ctx);
    const claim = action === 'claimSeed';
    let params, cmd;
    if (claim) {
      cmd = QINGMEI_CLAIM_SEED_OPERATE_TYPE;
      params = { qingmei_claim_params: { grant_id: QINGMEI_DAILY_GRANT_ID } };
    } else if (action === 'start') {
      const items = picks(input.ingredients).map(({ uid, count }) => {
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
    previews.clear();
    if (claim) journal.claimDay = ctx.day;
    else journal.brew = { action, round: state.currentRound };
    writeJsonFileAtomic(ctx.file, journal);
    let reply, already = false;
    try {
      if (action === 'settle') {
        const request = types.BlackPlumShareRequest.encode({ field_1: QINGMEI_SHARE_SOURCE, field_4: QINGMEI_SHARE_SCENE }).finish();
        const share = await network.sendMsgAsync('gamepb.sharepb.ShareService', 'ReportShare', request);
        check(ctx);
        types.ReportShareReply.decode(share.body);
      }
      reply = await operate(ctx, claim ? QINGMEI_DAILY_ACTIVITY_ID : QINGMEI_BREW_ACTIVITY_ID, cmd, params);
    } catch (err) {
      if (claim && err.isServerBusinessError && Number(err.serverErrorCode) === QINGMEI_DAILY_ALREADY_CLAIMED_CODE) {
        already = true;
      } else {
        if (err.isServerBusinessError || err.isLocalRequestRejection) {
          if (claim) delete journal.claimDay;
          else delete journal.brew;
          writeJsonFileAtomic(ctx.file, journal);
        }
        throw err;
      }
    }
    let message;
    if (claim && (already || reply.rewards.some(i => Number(i.id) === QINGMEI_SEED_ITEM_ID && Number(i.count) === QINGMEI_DAILY_SEED_COUNT))) {
      journal.claimedDay = ctx.day;
      writeJsonFileAtomic(ctx.file, journal);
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
    const snapshot = await getQingmeiActivity().catch(() => null);
    check(ctx);
    return { message, snapshot };
  } finally { writing = false; }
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
  claimQingmeiDailySeed,
  startQingmeiBrew,
  continueQingmeiBrew,
  settleQingmeiBrew,
};
