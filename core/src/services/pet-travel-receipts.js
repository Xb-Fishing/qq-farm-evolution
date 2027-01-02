'use strict';

const { isInt } = require('./feature-journal');
const { items } = require('./pet-travel-model');
const progress = require('./pet-travel-progress');
const { saveResult, logPartyStatus } = require('./pet-travel-events');
const history = require('./pet-travel-history');
const { day } = require('./pet-travel-access');

const labels = { initial: '初始行囊', letter: '旅途来信', settle: '归家结算', start: '出发', buy: '购买食物',
  album: '图册奖励', pass: '纪行奖励' };

function stock(state, id) {
  return state.foods.find(row => row.id === id)?.count || 0;
}

function matchesPurchase(purchase, hold) {
  return purchase && purchase.food === hold.food && purchase.before === hold.before && purchase.at === hold.at;
}

function migratePurchase(record) {
  const purchase = record.replenishment;
  const hold = record.holds.buy;
  // Older builds could clear the reservation before retiring the short-lived hold.
  if (!purchase && hold) {
    const { food, before, count, at } = hold;
    record.replenishment = { food, before, count, at };
    return true;
  }
  if (!purchase || typeof purchase !== 'object' || Array.isArray(purchase) || purchase.conflict) return false;
  // A conflict must survive the hold's expiry, without blocking other operations.
  if (hold && (!matchesPurchase(purchase, hold) || !isInt(hold.count, 1, 9)
    || (purchase.count !== undefined && purchase.count !== hold.count))) {
    purchase.conflict = true;
    return true;
  }
  if (purchase.count !== undefined || (!hold && purchase.automatic !== true)) return false;
  purchase.count = hold ? hold.count : 1;
  return true;
}

function purchaseArrived(state, purchase) {
  if (!purchase || purchase.conflict || !isInt(purchase.count, 1, 9) || !isInt(purchase.before)
    || !isInt(purchase.at, 1) || purchase.at > state.now || !isInt(purchase.food, 1))
    return false;
  const current = stock(state, purchase.food);
  if (current - purchase.before >= purchase.count) return true;
  // A later, confirmed trip carrying the whole threshold also proves that a
  // receipted order's food became available. Unknown orders require net stock.
  return purchase.confirmed === true && state.start > purchase.at
    && state.start <= state.now && state.end > state.start && state.stage === 'traveling' && state.travelingId > 0
    && state.luggage.some(row => row.id === purchase.food && isInt(Number(row.count), 1, 9)
      && Number(row.count) - purchase.before >= purchase.count);
}

function initialStock(state) {
  return [...state.foods, ...state.toys].reduce((sum, row) => sum + row.count, 0);
}

function rememberLetter(record, key) {
  record.seenLetters = [...new Set([...record.seenLetters, key])].slice(-100);
}

function stopUnverified(record, key, hold) {
  if (key === 'letter') rememberLetter(record, hold.key);
  if (key === 'initial') record.stoppedInitial = { at: hold.at, total: hold.total };
  if (key === 'settle') record.stoppedTrip = { key: hold.key, at: hold.at };
  if (key === 'start') {
    // A stock change cannot prove whether a guest departure took place.
    record.stoppedStart = { key: hold.target, at: hold.at, ...(hold.partner && { guest: true }) };
    if (hold.partner && record.policy.autoJoin && !record.policy.smart) {
      record.policy.autoJoin = false;
      record.revision++;
    }
    if (!record.policy.smart && record.policy.autoDepart) {
      record.policy.autoDepart = false;
      record.revision++;
    }
  }
}

// Display rows omit malformed items. A receipt must account for every row.
function receiptItems(rows) {
  if (!Array.isArray(rows)) return [];
  const parsed = items(rows);
  return parsed.length === rows.length ? parsed : [];
}

// An omitted list is inconclusive. A supplied line that disagrees with
// the order cannot be resolved by seeing the expected inventory later.
function receiptLine(rows, id, count) {
  if (rows == null || (Array.isArray(rows) && !rows.length)) return null;
  const parsed = receiptItems(rows);
  return parsed.length === 1 && parsed[0].id === id && Number(parsed[0].count) === count ? parsed : false;
}

function settlementItems(groups) {
  if (!Array.isArray(groups)) return [];
  const result = [];
  for (const group of groups) {
    if (!Array.isArray(group?.items)) return [];
    for (const row of group.items) result.push(row?.item);
  }
  return receiptItems(result);
}

function checkedReceipt(record, state, key, hold, reply) {
  if (key === 'letter') {
    const rewards = receiptItems(reply?.items);
    if (rewards.length || !state.letters.some(row => row.ready && row.key === hold.key)) {
      rememberLetter(record, hold.key);
      record.progress.checked.pass = 0;
      return { message: rewards.length ? '已领取来信奖励' : '原来信已不在可领列表，未重复领取', rewards,
        action: rewards.length ? 'travel_letter' : null };
    }
  }
  if (key === 'settle') {
    const rewards = settlementItems(reply?.claimed?.rewards);
    if (rewards.length || (state.settlementKey !== hold.key && state.stage !== 'returning')) {
      record.settled = hold.key;
      record.progress.checked = {};
      return { message: '归家结算已更新，可以查看游历日记', rewards,
        action: rewards.length ? 'travel_settle' : null };
    }
  }
  if (key === 'initial') {
    // A successful reply may be followed by two different snapshots. Keep
    // the original stock baseline until both the flag and inventory agree.
    const increased = initialStock(state) > hold.total;
    if (state.starter && !increased) return null;
    if (hold.acknowledgedAt && (state.starter || !increased)) return null;
    record.initialChecked = true;
    record.progress.checked = {};
    return { message: increased ? '初始行囊已到账' : '初始行囊已不在可领列表',
      action: !state.starter && increased ? 'travel_initial' : null };
  }
  if (key === 'start') {
    // A joined trip may retain the host's earlier start time. Require a new
    // live trip matching that invitation, the selected dog and the companion.
    const hostClock = hold.partner && isInt(hold.hostStart, 1) && state.end > state.now
      && Math.abs(state.start - hold.hostStart) <= 30 && state.tripProof.key !== hold.previousTrip
      && state.tripProof.partners.includes(hold.partner);
    const inTrip = state.stage === 'preparing' ||
      (state.stage === 'traveling' && state.end > state.start && (state.start >= hold.at - 30 || hostClock));
    if (inTrip && (state.travelingId === hold.dog || (hold.food && !state.travelingId && state.luggage.some(row => row.id === hold.food)))) {
      record.lastDog = hold.dog;
      if (hold.partner) {
        if (state.tripProof.partners.includes(hold.partner)) return { message: '已接受邀请，宠物正与好友同游',
          action: 'travel_join' };
        if (state.stage === 'preparing' || (!state.tripProof.partners.length && state.now - hold.at < 60)) return null;
        return { message: '已核实行程，同行人没有匹配原邀请，未重复出发' };
      }
      return { message: state.stage === 'preparing' ? '行囊已装好，宠物正在准备出发' : '宠物已出发，行程时间已更新',
        action: 'travel_start' };
    }
    if (state.stage === 'settle' || (state.start > hold.at && state.travelingId && state.travelingId !== hold.dog))
      return { message: '行程已经变化，未重复派出' };
  }
  if (key === 'buy') {
    const received = receiptLine(reply?.received, hold.food, hold.count);
    const paid = receiptLine(reply?.paid, 1001, hold.cost);
    if (hold.source === 'auto' && (received === false || paid === false)) return { conflict: true };
    if (received && paid)
      return { rewards: received, message: `已购入游历食物，消耗 ${hold.cost} 金币`, action: 'travel_buy' };
    const purchase = record.replenishment;
    if (matchesPurchase(purchase, hold) && purchase.count === hold.count && purchaseArrived(state, purchase))
      return { message: '行囊食物已增加，未再次购买' };
  }
  return null;
}

// Silence is never a receipt. If the previous goal is still relevant after
// a whole cycle, require two more independent snapshots at least a minute
// apart, then let the *next* tick replan from scratch with today's limits.
function reconsider(record, state, name, delay, eligible) {
  const fence = record[name];
  const resumedJoin = name === 'stoppedStart' && fence?.guest && record.policy.autoJoin;
  if (!fence || !(record.policy.smart || resumedJoin) || state.now - fence.at < delay) return '';
  if (!eligible) {
    if (!fence.checked) return '';
    delete fence.checked;
    return 'changed';
  }
  if (!fence.checked || fence.checked > state.now) {
    fence.checked = state.now;
    return 'changed';
  }
  if (state.now - fence.checked < 60) return '';
  delete record[name];
  record.seq++;
  record.recent = { message: '已重新核实行程与行囊，下一轮按当前需要重新安排', rewards: [], at: state.now };
  return 'resolved';
}

// Each action is reconciled independently. Missing replies never grant credit.
// Retire ambiguous attempts after independent reads, preserving the target fence.
function reconcile(ctx, state, direct) {
  const { record } = ctx;
  let changed = migratePurchase(record);
  let resolved = false;
  const purchase = record.replenishment;
  for (const [key, hold] of Object.entries(record.holds)) {
    // Free rewards are reconciled against the exact claim or a fresh source.
    if (progress.isReward(key) || (direct?.purchaseOnly && key !== 'buy')) continue;
    const age = state.now - hold.at;
    const reply = direct?.key === key ? direct.reply : null;
    let result = checkedReceipt(record, state, key, hold, reply);
    if (key === 'buy' && result?.conflict) {
      // The reply can arrive after midnight. Keep this day's spending
      // paused independently of the original order's inventory check.
      record.goldConflictDay = day(Math.max(state.now * 1000, ctx.now?.() ?? 0));
      changed = true;
      result = null;
    }
    if (!result && age >= 30 && state.now - (hold.checked || 0) >= 30) {
      hold.checks++;
      hold.checked = state.now;
      changed = true;
      if (age >= 120 && hold.checks >= 2) {
        stopUnverified(record, key, hold);
        result = { message: `${labels[key]}未取得完成凭据，已停止重复提交并保留其他任务` };
      }
    }
    if (!result) continue;
    delete record.holds[key];
    record.seq++;
    record.recent = { rewards: result.rewards || [], message: result.message, at: state.now, source: hold.source };
    if (key === 'start' && hold.partner) {
      record.joinResult = { message: result.message, source: hold.source };
      logPartyStatus(hold.source, result.message);
    }
    if (result.action) {
      if (key === 'start' && record.stoppedStart?.guest) delete record.stoppedStart;
      if (result.action === 'travel_buy' && matchesPurchase(purchase, hold) && purchase.count === hold.count)
        purchase.confirmed = true;
      history.remember(record, key, hold, state.now, result.rewards);
      if (key === 'buy' && hold.source === 'auto' && day(hold.at * 1000) === record.day)
        record.confirmedGold = (record.confirmedGold ?? 0) + hold.cost;
      const source = key === 'initial' || key === 'start' ? hold : undefined;
      saveResult(ctx, result.action, { source });
      changed = false;
    } else changed = true;
    resolved = true;
  }
  if (purchaseArrived(state, purchase)) {
    delete record.replenishment;
    changed = true;
  }
  if (!direct && !Object.keys(record.holds).some(key => !progress.isReward(key))) {
    const home = state.guardKnown && state.stage === 'home' && !state.starter
      && state.dogs.some(d => d.state === 'idle');
    const hasFood = state.foods.some(row => row.unlocked && row.count > 0);
    const checks = [
      reconsider(record, state, 'stoppedInitial', 1800, state.starter && state.stage === 'home'
        && initialStock(state) === record.stoppedInitial?.total),
      reconsider(record, state, 'stoppedStart', 6 * 3600, home && (hasFood || record.stoppedStart?.guest)),
      reconsider(record, state, 'stoppedTrip', 1800, state.hasSettlement && state.settlementKey === record.stoppedTrip?.key),
    ];
    if (checks.some(Boolean)) changed = true;
    if (checks.includes('resolved')) resolved = true;
  }
  if (changed) ctx.save();
  return resolved;
}

module.exports = { labels, reconcile, initialStock, stock };
