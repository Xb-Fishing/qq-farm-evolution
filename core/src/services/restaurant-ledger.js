'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { day } = require('./restaurant-tasks');
const dishes = require('../gameConfig/RestaurantDishes.json');

const LANES = {
  tasks: ['tasks', 'active', 'clean'], events: ['opening', 'pass', 'reunion'],
  menu: ['restock', 'replace', 'research'], friends: ['friendClean', 'mooch'], study: ['study', 'recall'],
};
const flags = ['enabled', ...Object.values(LANES).flat()];
const limits = ['dailyCoins', 'reserveCoins'];
const defaults = () => Object.fromEntries([...flags.map(key => [key, false]), ...limits.map(key => [key, 0])]);
const policyValid = policy => policy && typeof policy === 'object' && !Array.isArray(policy)
  && flags.every(k => Object.hasOwn(policy, k) && typeof policy[k] === 'boolean')
  && limits.every(k => Object.hasOwn(policy, k) && Number.isSafeInteger(policy[k]) && policy[k] >= 0 && policy[k] <= 100000000)
  && Object.keys(policy).length === flags.length + limits.length;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const validTable = value => value && typeof value === 'object' && !Array.isArray(value);
const blocked = () => Object.assign(new Error('餐厅记录不可用，已停止操作'), { code: 'RESTAURANT_LEDGER' });

function createLedger(file, now) {
  function read(owner) {
    let data;
    const target = file(owner);
    try {
      data = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw blocked();
      data = { version: 1, owner, policy: defaults(), revision: 'initial', day: day(now()),
        spent: 0, trialCount: 0, hold: false, moochUsed: false, receipts: {}, trials: {}, cursor: 0, friends: {}, nextAt: 0 };
    }
    if (data.version !== 1 || data.owner !== owner || !policyValid(data.policy) || !data.revision
      || !Number.isSafeInteger(data.trialCount) || data.trialCount < 0 || typeof data.hold !== 'boolean' || typeof data.moochUsed !== 'boolean'
      || !validTable(data.receipts) || !validTable(data.trials) || !validTable(data.friends)
      || !Number.isSafeInteger(data.spent) || data.spent < 0 || !Number.isSafeInteger(data.cursor)
      || !Number.isSafeInteger(data.nextAt) || !/^\d{4}-\d\d-\d\d$/.test(data.day)
      || Object.values(data.receipts).some(r => !r || !['pending', 'done', 'rejected', 'checked'].includes(r.state)
        || !Number.isSafeInteger(r.cost) || r.cost < 0 || typeof r.label !== 'string'
        || !Number.isSafeInteger(r.at) || !Number.isSafeInteger(r.until) || typeof r.key !== 'string')) throw blocked();
    const today = day(now());
    if (data.day > today) throw blocked();
    if (data.day < today) { data.day = today; data.spent = 0; data.trialCount = 0; data.hold = false; data.moochUsed = false; }
    for (const [id, receipt] of Object.entries(data.receipts)) {
      if (receipt.until && receipt.until <= now()) delete data.receipts[id];
    }
    return data;
  }

  function save(data) {
    const target = file(data.owner);
    const tmp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, target);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* Leave the original ledger untouched. */ }
      throw blocked();
    }
  }
  return { read, save };
}

// A slot cannot be sold as two different quotes while the first payment is unknown.
function targetKey(action, friend) {
  if (action.slotId) return `slot:${action.slotId}`;
  if (action.kind === 'research') return `recipe:${action.dishId}`;
  if (action.kind === 'study' || action.kind === 'recall') return 'study';
  if (friend) return `${action.kind}:${digest(friend)}`;
  return action.key;
}

function pendingMooch(data) {
  return Object.values(data.receipts).some(r => r.state === 'pending' && r.key.startsWith('mooch:'));
}

function paymentBlocked(data) {
  return data.hold || Object.values(data.receipts).some(r => r.state === 'pending' && (r.cost > 0 || r.costUnclear));
}

function eligible(data, ctx, action) {
  const { kind, cost } = action;
  if (!Number.isSafeInteger(cost) || cost < 0 || (ctx.automatic && (!data.policy.enabled
    || data.policy[kind] !== true || action.manualOnly))) return false;
  if (kind === 'mooch' && ((ctx.automatic && data.moochUsed) || pendingMooch(data))) return false;
  if (action.phase === 'trial' && data.trialCount >= 10) return false;
  if (cost && (paymentBlocked(data) || !Number.isSafeInteger(ctx.coins) || ctx.coins - cost < data.policy.reserveCoins
    || data.spent + cost > data.policy.dailyCoins)) return false;
  const receipt = data.receipts[targetKey(action, ctx.friend)];
  if (!receipt) return true;
  return receipt.state === 'done' && receipt.key !== action.key;
}

function reserve(data, ctx, action) {
  const id = targetKey(action, ctx.friend);
  const at = ctx.now();
  const label = [action.label, ctx.friendName, action.detail].filter(Boolean).join(' · ').slice(0, 190);
  const entry = { key: action.key, state: 'pending', at, until: 0, cost: action.cost, label };
  if (action.kind === 'replace') entry.replace = { type: action.type, capacity: action.capacity };
  if (action.phase === 'trial') data.trialCount++;
  if (action.kind === 'mooch' && ctx.automatic) data.moochUsed = true;
  // Keep a stable target for reconciliation without storing any friend's raw GID.
  if (action.kind === 'study' || action.kind === 'recall') {
    entry.study = { friend: digest(ctx.friend), dish: action.studyDish, dispatch: action.dispatch };
  }
  if (action.kind === 'clean' || action.kind === 'friendClean') entry.trash = action.ids;
  // Daily and weekly points have a new identity on the next server period.
  if (action.key.startsWith('task:8:') || action.kind === 'active')
    entry.until = Date.parse(`${action.key.slice(-10)}T00:00:00+08:00`) + (action.type === 2 ? 7 : 1) * 86400000;
  if (action.until) entry.until = action.until * 1000;
  data.receipts[id] = entry;
  data.spent += action.cost;
  data.last = { at, confirmed: false, message: `${action.label}结果待核对，暂不重复操作` };
  return entry;
}

function settle(data, action, entry, result, rejected, at) {
  if (rejected) {
    if (day(entry.at) === data.day) {
      data.spent -= entry.cost;
      if (action.phase === 'trial') data.trialCount--;
    }
    entry.state = 'rejected';
    entry.until = at + 5 * 60000;
  } else if (result.confirmed) {
    entry.state = 'done';
    if (result.trial) data.trials[action.dishId] = result.trial;
    if (!entry.until) {
      const cooldown = { restock: 60000, clean: 60000, study: 60000, friendClean: 60000, mooch: 1800000 };
      entry.until = at + (cooldown[action.kind] || 30 * 86400000);
    }
  }
  if (!rejected && !result.confirmed && (entry.cost > 0 || result.costUnclear)) {
    entry.costUnclear = true;
    const extra = Math.max(0, (result.chargedCoins || 0) - entry.cost);
    if (day(entry.at) === data.day && Number.isSafeInteger(data.spent + extra)) data.spent += extra;
    entry.cost += extra;
    result.message = '扣费尚未核清，已暂停所有付费操作。请在小游戏核对。';
  }
  if (action.kind === 'mooch' && !rejected && (!result.confirmed || result.stopMooch)) {
    data.policy.mooch = false;
    data.revision = crypto.randomUUID();
    data.moochStop = { at, message: `${result.message}。自动偷吃已关闭。` };
  }
  data.last = { at, confirmed: result.confirmed === true, message: result.message };
}

// Older receipts only have a key. Match the full transition and rule out
// contradictory slot metadata when available. This proves the current menu,
// not which request put the dish there.
function matchesReplacement(ticket, slot, at) {
  if (ticket?.state !== 'pending' || ticket.cost !== 0 || ticket.costUnclear
    || ticket.at <= 0 || ticket.at > at || ticket.until !== 0) return false;
  if (Object.hasOwn(ticket, 'replace') && (ticket.replace?.type !== slot.type
    || ticket.replace.capacity !== slot.capacity)) return false;
  const previous = Number(ticket.key.split(':')[2]);
  if (ticket.key !== `replace:${slot.id}:${previous}:${slot.dishId}`) return false;
  return previous === 0 || (dishes[previous]?.type === slot.type && dishes[previous].level < dishes[slot.dishId].level);
}

// A read can prove that the target is gone or already claimed. It cannot
// establish a price, so pending charges always require a separate user check.
function reconcile(data, ctx, result) {
  let changed = false;
  const at = ctx.now();
  function complete(ticket, message, cooldown) {
    if (!ticket || ticket.state !== 'pending' || ticket.cost || ticket.costUnclear) return;
    ticket.state = 'done';
    ticket.until ||= at + cooldown;
    data.last = { at, message, confirmed: true };
    changed = true;
  }
  for (const key of result.claimed || [])
    complete(data.receipts[key], '已从餐厅进度确认奖励已领取', 30 * 86400000);
  if (ctx.view === 'menu' && !ctx.friend) {
    for (const slot of result.installed || []) {
      const pending = data.receipts[`slot:${slot.id}`];
      if (matchesReplacement(pending, slot, at))
        complete(pending, `已核对第 ${slot.id} 槽当前已上架${dishes[slot.dishId].name}，未重发换菜。`, 30 * 86400000);
    }
  }
  if (ctx.view === 'tasks' || ctx.view === 'friends') {
    const ticket = data.receipts[ctx.friend ? `friendClean:${digest(ctx.friend)}` : 'clean'];
    const available = ctx.friend ? result.trash : ctx.social?.trashes?.map(row => row.trash_id);
    if (ticket?.trash?.length && available?.every(id => /^[1-9]\d*$/.test(id) && !ticket.trash.includes(id)))
      complete(ticket, '已确认原有垃圾清除，收益请在小游戏核对', 60000);
  }
  const ticket = data.receipts.study;
  if (result.study && ticket?.state === 'pending' && ticket.study?.friend === digest(ctx.friend)) {
    const matching = result.study.filter(row => row.dish === ticket.study.dish);
    if (ticket.study.dispatch) {
      if (matching.some(row => row.dispatch === ticket.study.dispatch && row.state === 3 && row.gain > 0))
        complete(ticket, '已从派遣记录确认偷师结算', 60000);
    } else if (matching.filter(row => row.start >= ticket.at - 1000 && row.start <= ticket.at + 12000).length === 1) {
      complete(ticket, '已从派遣记录确认免费偷师', 60000);
    }
  }
  return changed;
}

module.exports = { LANES, defaults, policyValid, digest, createLedger, eligible, reserve, settle, paymentBlocked, pendingMooch, reconcile };
