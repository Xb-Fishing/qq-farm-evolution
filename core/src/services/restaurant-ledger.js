'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const history = require('./restaurant-history');
const study = require('./restaurant-study-ledger');
const { day } = require('./restaurant-tasks');
const dishes = require('../gameConfig/RestaurantDishes.json');

const MOOCH_COOLDOWN_MS = 30 * 60000;
const LANES = {
  tasks: ['tasks', 'active', 'clean'], events: ['opening', 'pass', 'reunion'],
  menu: ['restock', 'replace', 'research'], friends: ['friendClean', 'mooch'], study: ['study', 'recall'], staff: ['hire'],
};
const flags = ['enabled', ...Object.values(LANES).flat(), 'hireFriends', 'studyTuition', 'friendCleanStopNoExp', 'moochRepeat', 'moochBatch'];
const limits = ['dailyCoins', 'reserveCoins', 'hireMaxCoins', 'studyMaxCoins'];
const roles = ['hireCook', 'hireServer', 'hireGuard'];
const tuitionKeys = ['studyTuition', 'studyMaxCoins'];
const hiring = ['hire', 'hireFriends', 'hireMaxCoins', 'hireHours', ...roles];
const defaults = () => ({ ...Object.fromEntries([...flags.map(key => [key, false]), ...[...limits, ...roles].map(key => [key, 0])]),
  hireHours: 6 });
const bounded = (policy, key, max) => Object.hasOwn(policy, key)
  && Number.isSafeInteger(policy[key]) && policy[key] >= 0 && policy[key] <= max;
const policyValid = policy => policy && typeof policy === 'object' && !Array.isArray(policy)
  && flags.every(k => Object.hasOwn(policy, k) && typeof policy[k] === 'boolean')
  && limits.every(k => bounded(policy, k, 100000000)) && roles.every(k => bounded(policy, k, 20))
  && Object.hasOwn(policy, 'hireHours') && [6, 12, 24].includes(policy.hireHours)
  && (!policy.hire || roles.some(k => policy[k] > 0))
  && (!policy.studyTuition || policy.studyMaxCoins > 0)
  && (!(policy.moochRepeat || policy.moochBatch) || policy.mooch)
  && Object.keys(policy).length === flags.length + limits.length + roles.length + 1;

function needsHireConsent(before, next) {
  return next.hire && ((next.enabled && !before.enabled)
    || [...hiring, 'dailyCoins', 'reserveCoins'].some(key => before[key] !== next[key]));
}
function needsTuitionConsent(before, next) {
  return next.studyTuition && ((next.enabled && !before.enabled) || (next.recall && !before.recall)
    || (next.study && !before.study) || [...tuitionKeys, 'dailyCoins', 'reserveCoins'].some(key => before[key] !== next[key]));
}
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const validTable = value => value && typeof value === 'object' && !Array.isArray(value);
const blocked = () => Object.assign(new Error('餐厅记录不可用，已停止操作'), { code: 'RESTAURANT_LEDGER' });

// Old clients cannot authorize repeat attempts. Keep an existing help safeguard.
function upgradeSocialPolicy(policy, previous) {
  if (!validTable(policy) || Object.hasOwn(policy, 'moochBatch')) return policy;
  const next = { ...policy, moochBatch: policy.mooch === true && previous?.moochBatch === true };
  if (!Object.hasOwn(policy, 'friendCleanStopNoExp') && !Object.hasOwn(policy, 'moochRepeat'))
    return { ...next, friendCleanStopNoExp: previous?.friendCleanStopNoExp ?? false, moochRepeat: false };
  return next;
}

const dailySocial = () => ({ moochUsed: false, moochPaused: false, friendCleanNoExp: 0, friendCleanZero: false });

function legacyReplacementFee(receipt) {
  if (receipt.state !== 'pending' || receipt.cost !== 0) return false;
  const key = /^replace:([1-9]\d*):(0|[1-9]\d*):([1-9]\d*)$/.exec(receipt.key);
  if (!key || key[0] !== receipt.key || !key.slice(1).every(id => Number.isSafeInteger(Number(id)))) return false;
  const dish = dishes[key[3]];
  return dish?.level !== 1 || dish.cost !== 0;
}

function createLedger(file, now) {
  function read(owner) {
    let data;
    const target = file(owner);
    try {
      data = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw blocked();
      data = { version: 1, owner, policy: defaults(), revision: 'initial', day: day(now()),
        spent: 0, trialCount: 0, hold: false, ...dailySocial(), receipts: {}, trials: {}, cursor: 0, friends: {}, nextAt: 0 };
    }
    // Only the old schema (no staff or tuition fields) can be upgraded. Partial or
    // malformed authorizations must still fail validation.
    const added = [...hiring, ...tuitionKeys];
    if (validTable(data?.policy) && added.every(k => !Object.hasOwn(data.policy, k))) {
      const initial = defaults();
      for (const key of added) data.policy[key] = initial[key];
    }
    const policy = upgradeSocialPolicy(data?.policy);
    if (policy !== data?.policy) {
      if (!Object.hasOwn(data.policy, 'moochRepeat')) {
        // An old daily attempt could have been refused. Keep its protection until tomorrow.
        const { moochUsed } = data;
        Object.assign(data, dailySocial(), { moochUsed, moochPaused: moochUsed });
      }
      data.policy = policy;
    }
    if (!data || data.version !== 1 || data.owner !== owner || !policyValid(data.policy) || !data.revision
      || !Number.isSafeInteger(data.trialCount) || data.trialCount < 0 || typeof data.hold !== 'boolean' || typeof data.moochUsed !== 'boolean'
      || typeof data.moochPaused !== 'boolean' || ![0, 1, 2].includes(data.friendCleanNoExp)
      || typeof data.friendCleanZero !== 'boolean' || (data.friendCleanZero && !data.friendCleanNoExp)
      || !validTable(data.receipts) || !validTable(data.trials) || !validTable(data.friends)
      || !Number.isSafeInteger(data.spent) || data.spent < 0 || !Number.isSafeInteger(data.cursor)
      || !Number.isSafeInteger(data.nextAt) || !/^\d{4}-\d\d-\d\d$/.test(data.day)
      || Object.values(data.receipts).some(r => !r || !['pending', 'done', 'rejected', 'checked'].includes(r.state)
        || !Number.isSafeInteger(r.cost) || r.cost < 0 || typeof r.label !== 'string'
        || !Number.isSafeInteger(r.at) || !Number.isSafeInteger(r.until) || typeof r.key !== 'string')) throw blocked();
    const today = day(now());
    if (data.day > today) throw blocked();
    if (data.day < today) {
      Object.assign(data, { day: today, spent: 0, trialCount: 0, hold: false }, dailySocial());
      delete data.friends.preferClean;
    }
    if (!study.restore(data, now())) throw blocked();
    history.prune(data);
    for (const [id, receipt] of Object.entries(data.receipts)) {
      if (legacyReplacementFee(receipt)) {
        receipt.costUnclear = true;
        continue;
      }
      if (receipt.until && receipt.until <= now()) {
        if (receipt.state === 'pending') history.record(data, receipt, 'expired', now());
        delete data.receipts[id];
      }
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
  if (action.kind === 'hire') return `hire:${digest(`${action.source}:${action.staffTarget}`)}`;
  if (action.slotId) return `slot:${action.slotId}`;
  if (action.kind === 'research') return `recipe:${action.dishId}`;
  if (action.kind === 'study' || action.kind === 'recall') return 'study';
  if (friend) return `${action.kind}:${digest(friend)}`;
  return action.key;
}

function pendingMooch(data) {
  return Object.values(data.receipts).some(r => r.state === 'pending' && r.key.startsWith('mooch:'));
}

function moochBlock(data) {
  if (pendingMooch(data)) return 'pending';
  if (data.moochPaused) return 'moochPaused';
  if (data.moochUsed && !data.policy.moochRepeat) return 'mooch';
}

function friendCleanPaused(data) {
  return data.policy.friendCleanStopNoExp && (data.friendCleanZero || data.friendCleanNoExp >= 2);
}

function paymentBlocked(data) {
  return data.hold || paymentPending(data);
}

function paymentPending(data) {
  return Object.values(data.receipts).some(r => r.state === 'pending' && (r.cost > 0 || r.costUnclear || r.key.startsWith('hire:') || r.tuitionMax > 0));
}

const staffAssignments = roster => new Map([...roster.assignments].map(([id, assignment]) => [`hire:${digest(id)}`, assignment]));
const staffWitness = (id, receipt) => digest(JSON.stringify([id, receipt.id, receipt.job, receipt.until]));
const matchesAssignment = (receipt, assignment) => assignment?.job === receipt.job
  && Number.isFinite(assignment.end) && Math.abs(assignment.end - receipt.until) <= 1000;

function witnessStaff(data, ctx) {
  if (!ctx.staffRoster) return false;
  let changed = false;
  for (const [id, assignment] of staffAssignments(ctx.staffRoster)) {
    const receipt = data.receipts[id];
    if (receipt?.state !== 'done' || !receipt.id || !ctx.staffRoster.verifiedJobs.has(receipt.job)
      || assignment.end <= ctx.now() || !matchesAssignment(receipt, assignment)) continue;
    const witness = staffWitness(id, receipt);
    if (receipt.staffWitness === witness) continue;
    receipt.staffWitness = witness;
    changed = true;
  }
  return changed;
}

function hasVacancy(roster, id, job, active) {
  return roster.used < roster.capacity && roster.roles.some(role => role.job === job) && !active.has(id);
}

function eligible(data, ctx, action, shortlist = false) {
  const { kind, cost } = action;
  if (!Number.isSafeInteger(cost) || cost < 0 || (ctx.automatic && (!data.policy.enabled
    || data.policy[kind] !== true || action.manualOnly))) return false;
  const target = targetKey(action, ctx.friend);
  let vacantTarget = false;
  if (kind === 'hire') {
    if (paymentBlocked(data) || !ctx.staffRoster
      || (action.source === 2 && (!ctx.canHireFriend(action.staffTarget) || (ctx.automatic && !data.policy.hireFriends)))
      || (ctx.automatic && cost > data.policy.hireMaxCoins)) return false;
    // A stale roster must not refill the same vacancy with a second candidate.
    const active = staffAssignments(ctx.staffRoster);
    const first = ctx.firstStaffRoster;
    const firstActive = first && staffAssignments(first);
    for (const [id, r] of Object.entries(data.receipts)) {
      if (!id.startsWith('hire:')) continue;
      if (r.state === 'pending') return false;
      if (r.state !== 'done') continue;
      if (matchesAssignment(r, active.get(id)) && (!first || matchesAssignment(r, firstActive.get(id)))) continue;
      if (!ctx.automatic || r.job !== action.job || !r.id || r.staffWitness !== staffWitness(id, r)
        || !hasVacancy(ctx.staffRoster, id, r.job, active)
        || (first && !hasVacancy(first, id, r.job, firstActive))) return false;
      if (id === target) vacantTarget = true;
    }
  }
  if ((kind === 'study' || kind === 'recall') && !study.allowed(data, ctx, action, digest(ctx.friend))) return false;
  if (kind === 'mooch' && (ctx.automatic ? moochBlock(data) : pendingMooch(data))) return false;
  if (kind === 'friendClean' && ctx.automatic && friendCleanPaused(data)) return false;
  if (action.phase === 'trial' && data.trialCount >= 10) return false;
  const due = kind === 'study' ? action.tuitionMax || 0 : cost;
  const reserved = kind === 'recall' ? 0 : study.held(data);
  if (due && (paymentBlocked(data) || data.spent + reserved + due > data.policy.dailyCoins)) return false;
  if ((due || kind === 'hire') && !shortlist
    && (!Number.isSafeInteger(ctx.coins) || ctx.coins - due - reserved < data.policy.reserveCoins)) return false;
  const receipt = data.receipts[target];
  if (!receipt) return true;
  // A new stage does not shorten an automatic visit's per-host cooldown.
  if (kind === 'mooch') {
    if (ctx.automatic) return false;
    if (receipt.state === 'rejected') return Number.isSafeInteger(receipt.manualAfter)
      && receipt.manualAfter >= receipt.at + 5 * 60000 && receipt.manualAfter <= ctx.now();
  }
  return vacantTarget || (kind !== 'hire' && receipt.state === 'done' && receipt.key !== action.key);
}

function reserve(data, ctx, action) {
  const id = targetKey(action, ctx.friend);
  const at = ctx.now();
  const label = [action.label, ctx.friendName, action.detail].filter(Boolean).join(' · ').slice(0, 190);
  const entry = { id: crypto.randomUUID(), action: action.phase === 'trial' ? 'trial' : action.kind,
    key: action.key, state: 'pending', at, until: 0, cost: action.cost, label, automatic: ctx.automatic === true };
  if (action.kind === 'hire') {
    entry.job = action.job;
    if (ctx.automatic) {
      // Eligibility just verified any missing employee across both reads.
      // Release their expired assignment guard when reserving its replacement.
      const active = staffAssignments(ctx.staffRoster);
      for (const [id, previous] of Object.entries(data.receipts)) {
        if (id.startsWith('hire:') && previous.state === 'done' && previous.job === action.job && !active.has(id)) {
          delete data.receipts[id];
        }
      }
    }
  }
  if (action.kind === 'replace') entry.replace = { type: action.type, capacity: action.capacity };
  if (action.phase === 'trial') data.trialCount++;
  if (action.kind === 'mooch' && ctx.automatic) {
    entry.moochWasUsed = data.moochUsed;
    data.moochUsed = true;
  } else if (action.kind === 'mooch' && data.receipts[id]?.until > at) {
    // A manual attempt on a new stage replaces the same host's ticket.
    entry.priorMoochUntil = data.receipts[id].until;
  }
  if (action.kind === 'friendClean' && ctx.automatic) entry.trackFriendXp = data.policy.friendCleanStopNoExp;
  // Keep a stable target for reconciliation without storing any friend's raw GID.
  if (action.kind === 'study' || action.kind === 'recall') {
    entry.study = { friend: digest(ctx.friend), dish: action.studyDish, dispatch: action.dispatch };
    if (action.kind === 'study') {
      entry.seconds = action.seconds;
      entry.expected = action.expected;
      entry.tuitionMax = action.tuitionMax || 0;
    }
  }
  if (action.kind === 'clean' || action.kind === 'friendClean') entry.trash = action.ids;
  // Daily and weekly points have a new identity on the next server period.
  if (action.key.startsWith('task:8:') || action.kind === 'active')
    entry.until = Date.parse(`${action.key.slice(-10)}T00:00:00+08:00`) + (action.type === 2 ? 7 : 1) * 86400000;
  if (action.until) entry.until = action.until * 1000;
  data.receipts[id] = entry;
  history.record(data, entry, 'pending', at);
  data.spent += action.cost;
  data.last = { at, confirmed: false, message: `${action.label}结果待核对，暂不重复操作` };
  return entry;
}

function settle(data, action, entry, result, rejected, at) {
  if (rejected) {
    if (day(entry.at) === data.day) {
      data.spent -= entry.cost;
      if (action.phase === 'trial') data.trialCount--;
      // A refusal pauses automation even after a manual attempt. Proof of zero
      // sends may only restore this particular automatic reservation.
      if (action.kind === 'mooch') {
        if (result.unsent !== true) data.moochPaused = true;
        else if (entry.automatic === true) data.moochUsed = entry.moochWasUsed === true;
      }
    }
    entry.state = 'rejected';
    entry.until = at + 5 * 60000;
    if (action.kind === 'mooch') {
      // A daily refusal resets at midnight. The per-host cooldown does not.
      const until = result.unsent === true ? entry.priorMoochUntil : at + MOOCH_COOLDOWN_MS;
      if (until > entry.until) {
        entry.manualAfter = entry.until;
        entry.until = until;
      }
    }
  } else if (result.confirmed) {
    entry.state = 'done';
    if (entry.automatic && day(entry.at) === data.day) {
      if (action.kind === 'mooch') data.friends.preferClean = true;
      if (action.kind === 'friendClean') {
        data.friends.preferClean = false;
        if (result.cleanExp === 'positive') {
          data.friendCleanNoExp = 0;
          data.friendCleanZero = false;
        } else if (entry.trackFriendXp && data.policy.friendCleanStopNoExp && ['zero', 'missing'].includes(result.cleanExp)) {
          data.friendCleanNoExp = Math.min(2, data.friendCleanNoExp + 1);
          if (result.cleanExp === 'zero') data.friendCleanZero = true;
        }
      }
    }
    if (action.kind === 'study') study.recordStart(data, entry, result.dispatch, at);
    if (action.kind === 'recall') study.recordSettlement(data, entry, at);
    if (action.kind === 'hire') entry.until = result.hiredUntil;
    if (result.trial) data.trials[action.dishId] = result.trial;
    if (!entry.until) {
      const cooldown = { restock: 60000, clean: 60000, study: 60000, friendClean: 60000, mooch: MOOCH_COOLDOWN_MS };
      entry.until = at + (cooldown[action.kind] || 30 * 86400000);
    }
  }
  if (action.kind === 'mooch') delete entry.priorMoochUntil;
  if (!rejected && !result.confirmed && (entry.cost > 0 || result.costUnclear || action.kind === 'hire')) {
    entry.costUnclear = true;
    const extra = Math.max(0, (result.chargedCoins || 0) - entry.cost);
    if (day(entry.at) === data.day && Number.isSafeInteger(data.spent + extra)) data.spent += extra;
    entry.cost += extra;
    result.message = '扣费尚未核清，已暂停所有付费操作。请在小游戏核对。';
  }
  if (action.kind === 'mooch' && !rejected && (!result.confirmed || result.stopMooch)) {
    data.policy.mooch = false;
    data.policy.moochRepeat = false;
    data.policy.moochBatch = false;
    data.moochPaused = true;
    data.revision = crypto.randomUUID();
    data.moochStop = { at, message: `${result.message}。自动偷吃已关闭。` };
  }
  history.record(data, entry, rejected ? 'rejected' : result.confirmed ? 'confirmed' : 'pending', at, result.rewards);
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
function reviewView(ticket) {
  if (ticket.state !== 'pending' || ticket.cost || ticket.costUnclear) return;
  if (ticket.key.startsWith('replace:')) return 'menu';
  if (ticket.key === 'clean' || /^(?:task|active):/.test(ticket.key)) return 'tasks';
  if (/^(?:opening|pass|reunion):/.test(ticket.key)) return 'events';
}

function reconcile(data, ctx, result) {
  let changed = false;
  const at = ctx.now();
  function complete(ticket, message, cooldown) {
    if (!ticket || ticket.state !== 'pending' || ticket.cost || ticket.costUnclear) return;
    ticket.state = 'done';
    ticket.until ||= at + cooldown;
    history.record(data, ticket, 'reconciled', at);
    (ctx.reconciled ||= []).push({ ticket, message, at });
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
  const plan = data.studyPlan;
  if (plan?.limit && ticket?.state !== 'pending' && result.studyResolved && ctx.friend
    && result.studyResolved.some(row => study.matches(plan, { ...row, studyDish: row.dish }, digest(ctx.friend))
      && row.state === 3 && row.gain > 0 && row.fee >= 0 && row.fee <= plan.limit)) {
    // The game may have settled it elsewhere. End automatic payment for this
    // dispatch, but never claim a cost, release an uncertain RPC or pay again.
    const resolved = { study: plan, action: 'recall' };
    study.recordSettlement(data, resolved, at);
    data.hold = true;
    const message = '已从派遣记录核对偷师结束。未取得扣费回执，今天暂停付费操作。';
    data.last = { at, message, confirmed: false };
    (ctx.reconciled ||= []).push({ ticket: resolved, message, at });
    changed = true;
  }
  if (result.study && ticket?.state === 'pending' && !ticket.cost && !ticket.costUnclear && !ticket.tuitionMax && ticket.study?.friend === digest(ctx.friend)) {
    const matching = result.study.filter(row => row.dish === ticket.study.dish);
    if (ticket.study.dispatch) {
      if (matching.some(row => row.dispatch === ticket.study.dispatch && row.state === 3 && row.gain > 0)) {
        study.recordSettlement(data, ticket, at);
        complete(ticket, '已从派遣记录确认偷师结算', 60000);
      }
    } else {
      const fresh = matching.filter(row => row.start >= ticket.at - 1000 && row.start <= ticket.at + 12000);
      if (fresh.length === 1) {
        if (fresh[0].state !== 3) study.recordStart(data, ticket, fresh[0].dispatch, fresh[0].start);
        complete(ticket, '已从派遣记录确认免费偷师', 60000);
      }
    }
  }
  return changed;
}

module.exports = { LANES, defaults, policyValid, digest, createLedger, eligible, reserve, settle, paymentBlocked, paymentPending, pendingMooch, reconcile, witnessStaff,
  reviewView, needsHireConsent, needsTuitionConsent, upgradeSocialPolicy, moochBlock, friendCleanPaused };
