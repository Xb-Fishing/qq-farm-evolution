'use strict';

const { isInt, fingerprint } = require('./feature-journal');
const { personalSupplies } = require('./pet-travel-model');

function inspect(state, info) {
  const current = Number(info?.current ?? 0);
  const capacity = Number(info?.capacity);
  const seconds = Number(info?.protection ?? 0);
  const roster = info?.dogs || [];
  const known = state.guardKnown && isInt(current) && (!current || (current !== state.travelingId
    && state.dogs.some(d => d.id === current && d.state === 'guard')))
    && isInt(seconds) && isInt(capacity, 1) && seconds <= capacity;
  const available = state.dogs.filter(dog => {
    const rows = roster.filter(row => Number(row.id) === dog.id);
    return known && (dog.state === 'idle' || dog.state === 'rest') && dog.id !== state.travelingId
      && rows.length === 1 && Number(rows[0].owned) === 1;
  }).map(dog => dog.id);
  state.guard = { current, known, seconds: known ? seconds : null, available };
  return state;
}

function valid(r) {
  const p = r.guardChange;
  const trip = r.guardTrip;
  const key = row => isInt(row.from, 1) && isInt(row.to) && row.from !== row.to
    && typeof row.order === 'string' && /^[0-9a-f]{64}$/.test(row.order) && isInt(row.at, 1);
  return (!p || (isInt(p.from) && isInt(p.at, 1) && isInt(p.seconds)
    && (p.order === undefined ? isInt(p.to, 1) : key(p))))
    && (trip === undefined || (trip && key(trip) && typeof trip.restore === 'boolean'))
    && (!r.guardUntil || isInt(r.guardUntil, 1)) && (!r.guardReleased || isInt(r.guardReleased, 1));
}

function reconcile(ctx, state) {
  const { record } = ctx;
  const pending = record.guardChange;
  const trip = record.guardTrip;
  if (trip && !pending && !record.holds.start && state.guard?.known) {
    const preferred = firstGuard(record.policy.guardPriority || [], state.guard);
    if (state.stage !== 'home' || state.guard.current !== trip.to || !record.policy.travelFirst
      || (trip.restore && (!preferred || preferred === state.guard.current))) {
      if (trip.restore && state.stage === 'home' && !(record.blocked.start?.until > state.now))
        record.blocked.start = { until: state.now + 60 };
      delete record.guardTrip;
      ctx.save();
    } else if (!trip.restore && (state.now < trip.at || state.now - trip.at > 45)) {
      trip.restore = true;
      ctx.save();
    }
  }
  if (record.guardReleased && (state.stage !== 'home' || state.guard?.current === record.guardReleased)) {
    delete record.guardReleased;
    ctx.save();
  }
  if (!pending || !state.guard?.known) return false;
  const { current, seconds } = state.guard;
  if (current === pending.from) return false;
  delete record.guardChange;
  const elapsed = Math.max(0, state.now - pending.at);
  if (current === pending.to && seconds >= pending.seconds - elapsed - 5) {
    if (pending.order && state.stage === 'home' && record.policy.travelFirst) {
      const { from, to, at, order } = pending;
      record.guardTrip = { from, to, at, order, restore: elapsed > 45 || state.now < at };
    }
    if (pending.release && state.stage === 'home' && !record.policy.guardPriority?.length)
      record.guardReleased = pending.from;
    record.guardMessage = current ? '已核对新守卫和剩余保护时间' : '已收回守卫，出发前再次核对行囊';
    delete record.guardUntil;
  } else if (pending.order && !current && record.policy.travelFirst) {
    // No confirmed protection balance: put a sentry back before any trip.
    const { from, at, order } = pending;
    record.guardTrip = { from, to: 0, at, order, restore: true };
    record.blocked.start = { until: state.now + 1800 };
    record.guardMessage = '未读到原保护时长，本轮不出游，先恢复看家';
  } else {
    record.guardMessage = '守卫或保护时长与计划不符，已暂停自动换岗';
    record.policy.rotateGuard = false;
    record.policy.quietGuard = false;
    delete record.policy.travelFirst;
    delete record.guardTrip;
    record.revision++;
  }
  record.seq++;
  ctx.save();
  return true;
}

// A named sentry has priority over the travel rotation. The incumbent
// participates even though the server omits it from the replacement list.
function firstGuard(priority, guard) {
  return priority.find(id => id === guard.current || guard.available.includes(id));
}

// Quiet hours and a rejected deployment must not let an automatic trip
// take the next eligible sentry. A manual departure still uses the full roster.
function reserve(policy, guard) {
  if (!policy.rotateGuard || !policy.guardPriority?.length || !guard?.known) return 0;
  const preferred = firstGuard(policy.guardPriority, guard);
  return preferred && preferred !== guard.current ? preferred : 0;
}

// The planning roster is never returned as the actual roster. Include a
// guard only for an explicitly selected trip, and only before a real departure.
function forTravel(record, panel) {
  const p = record.policy;
  if (!p.travelFirst || !p.rotateGuard || !p.guardPriority?.length || !panel.guard?.known
    || panel.dailyQuiet || !panel.canStart || panel.awaitingSupply || record.guardUntil > panel.now
    || record.blocked.start?.until > panel.now || panel.returnToGuard) return panel;
  const id = panel.guard.current;
  const requested = !p.smart && p.dogId ? id === p.dogId : p.dogPriority?.includes(id);
  const dogs = !id || !requested ? panel.dogs : panel.dogs.map(d =>
    d.id === id && d.state === 'guard' && d.canLeave ? { ...d, state: 'idle' } : d);
  return { ...panel, dogs, reservedGuard: 0 };
}

// The UI offer ref contains the journal sequence, which must change on a
// handover. Bind the exact invitation and supplies, never store their token.
const orderKey = (input, partner) => fingerprint([input.dogId, input.foodId, input.toyId || 0,
  input.count, partner?.key || '', partner?.token || '', partner?.count || 0]);

// Send exactly one assignment after the normal, fresh departure checks.
// A ranked replacement avoids an empty guard slot. Only the explicit
// travel-first mode may accept an empty slot for the duration of the trip.
async function releaseForTrip(ctx, state, input, partner, read) {
  const { record } = ctx;
  const p = record.policy, guard = state.guard;
  if (!p.travelFirst || !p.rotateGuard || !p.guardPriority?.length || !guard?.known || !guard.current
    || guard.current !== input.dogId || !state.dogs.find(d => d.id === input.dogId)?.canLeave
    || record.guardChange || record.guardTrip || record.guardUntil > state.now || state.stage !== 'home'
    || record.holds.start || record.holds.settle || record.holds.buy || record.replenishment
    || ctx.quietTrip || ctx.permission().quiet) return { state, changed: true };
  const to = p.guardPriority.find(id => guard.available.includes(id)) || 0;
  return assign(ctx, state, to, read, { order: orderKey(input, partner) });
}

// Ordinary rotations always switch directly, with no food or card purchase.
function next(record, panel) {
  const p = record.policy;
  const guard = panel.guard;
  if (!p.rotateGuard || !guard?.known || !guard.available.length || record.guardChange
    || record.guardUntil > panel.now || record.holds.start || record.holds.settle || (panel.starter && !p.guardPriority?.length)) return null;
  const current = guard.current;
  if (p.travelFirst && panel.departFirst && !panel.returnToGuard) {
    const target = firstGuard(p.guardPriority, guard);
    if (panel.departFirst === current || panel.departFirst === target) return null;
  }
  if (p.guardPriority?.length) {
    const target = firstGuard(p.guardPriority, guard);
    if (!target || target === current) return null;
    const name = panel.dogs.find(dog => dog.id === target)?.name || '首选宠物';
    return { action: 'guard', dogId: target, reason: '按看家顺序安排' + name + '接班' };
  }
  const idle = guard.available.filter(id => panel.dogs.some(d => d.id === id && d.state === 'idle'));
  const resting = guard.available.filter(id => panel.dogs.some(d => d.id === id && d.state === 'rest'));
  const priority = p.dogPriority || [];
  const preferred = !p.smart && p.dogId ? p.dogId : priority.find(id => id === current || idle.includes(id));
  const spare = idle.filter(id => id !== preferred);
  if (!current) {
    const standby = panel.stage !== 'home' || idle.length >= 2;
    const target = resting[0] || (standby && (spare.find(id => id === record.lastDog) || spare.at(-1)));
    if (!target) return null;
    return { action: 'guard', dogId: target, reason: '安排可用宠物看家' };
  }
  if (!panel.canStart || !p.autoDepart || record.guardReleased || (preferred && preferred !== current)) return null;
  const guardDog = panel.dogs.find(d => d.id === current);
  if (!guardDog?.canLeave || (!preferred && !guard.available.includes(record.lastDog))) return null;
  const { options, missingToy } = personalSupplies(p, panel);
  if (!options.length || missingToy) return null;
  return { action: 'guard', dogId: guard.available.includes(record.lastDog) ? record.lastDog : idle[0] || resting[0],
    reason: '安排宠物接班，原守卫准备出游' };
}

async function deploy(ctx, current, dogId, automatic, read, stillAllowed) {
  const { record } = ctx;
  if (!isInt(dogId, 1) || !current.guard?.available.includes(dogId)
    || record.guardChange || record.holds.start || record.holds.settle)
    throw new Error('没有可接班的宠物或上次操作尚未核实');
  const fresh = await read();
  const ranked = automatic && record.policy.guardPriority?.length;
  const release = !!(automatic && !ranked && current.guard.current);
  if (!fresh.guard?.known || fresh.guard.current !== current.guard.current || !fresh.guard.available.includes(dogId)
    || fresh.stage !== current.stage || fresh.travelingId !== current.travelingId
    || (ranked && firstGuard(record.policy.guardPriority, fresh.guard) !== dogId)
    || (release && !fresh.dogs.find(d => d.id === current.guard.current)?.canLeave)
    || (automatic && !stillAllowed(fresh)))
    return { state: fresh, changed: true, message: '宠物状态已变化，本次未换岗' };
  return assign(ctx, fresh, dogId, read, { release });
}

async function assign(ctx, fresh, dogId, read, decision) {
  const { record } = ctx;
  record.guardChange = { to: dogId, from: fresh.guard.current, at: fresh.now, seconds: fresh.guard.seconds,
    ...decision };
  record.seq++;
  const result = dogId ? await ctx.write('DeployDog', { dog: dogId }) : await ctx.write('WithdrawDog', {});
  if (result.unsent || result.rejected) {
    delete record.guardChange;
    record.guardUntil = fresh.now + 300;
    record.seq++;
    ctx.save();
    return { state: fresh, attempted: true, failed: true, message: '换岗未生效，保留当前守卫' };
  }
  let after;
  try { after = await read(); } catch { ctx.assertCurrent(); }
  if (after) reconcile(ctx, after);
  const pending = !!record.guardChange;
  return { state: after || fresh, attempted: true, failed: pending || after?.guard?.current !== dogId,
    message: pending ? '已停止重复换岗，下次读取将核对当前守卫' : record.guardMessage };
}

module.exports = { inspect, valid, next, deploy, reconcile, reserve, forTravel, releaseForTrip, orderKey };
