'use strict';

const { isInt } = require('./feature-journal');

function inspect(state, info) {
  const current = Number(info?.current ?? 0);
  const capacity = Number(info?.capacity);
  const seconds = Number(info?.protection ?? 0);
  const roster = info?.dogs || [];
  const known = state.guardKnown && isInt(current) && (!current || state.dogs.some(d => d.id === current && d.state === 'guard'))
    && isInt(seconds) && isInt(capacity, 1) && seconds <= capacity;
  const available = state.dogs.filter(dog => {
    const rows = roster.filter(row => Number(row.id) === dog.id);
    return known && dog.state === 'idle' && dog.id !== state.travelingId
      && rows.length === 1 && Number(rows[0].owned) === 1;
  }).map(dog => dog.id);
  state.guard = { current, known, seconds: known ? seconds : null, available };
  return state;
}

function valid(r) {
  const p = r.guardChange;
  return (!p || (isInt(p.to, 1) && isInt(p.from) && isInt(p.at, 1) && isInt(p.seconds)))
    && (!r.guardUntil || isInt(r.guardUntil, 1)) && (!r.guardReleased || isInt(r.guardReleased, 1));
}

function reconcile(ctx, state) {
  const { record } = ctx;
  const pending = record.guardChange;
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
    if (pending.release && state.stage === 'home') record.guardReleased = pending.from;
    record.guardMessage = '已核对新守卫和剩余保护时间';
    delete record.guardUntil;
  } else {
    record.guardMessage = '守卫或保护时长与计划不符，已暂停自动换岗';
    record.policy.rotateGuard = false;
    record.revision++;
  }
  record.seq++;
  ctx.save();
  return true;
}

// Switch directly. Never withdraw the current guard, trade a card or consume food.
function next(record, panel) {
  const p = record.policy;
  const guard = panel.guard;
  if (!p.rotateGuard || !guard?.known || !guard.available.length || record.guardChange
    || record.guardUntil > panel.now || record.holds.start || record.holds.settle || panel.starter) return null;
  const idle = guard.available;
  const current = guard.current;
  const priority = p.dogPriority || [];
  const preferred = !p.smart && p.dogId ? p.dogId : priority.find(id => id === current || idle.includes(id));
  const spare = idle.filter(id => id !== preferred);
  if (!current) {
    const target = spare.find(id => id === record.lastDog) || spare.at(-1);
    if (!target || (panel.stage === 'home' && idle.length < 2)) return null;
    return { action: 'guard', dogId: target, reason: '安排空闲宠物看家' };
  }
  if (!panel.canStart || !p.autoDepart || record.guardReleased || (preferred && preferred !== current)) return null;
  const guardDog = panel.dogs.find(d => d.id === current);
  if (!guardDog?.canLeave || (!preferred && !idle.includes(record.lastDog))) return null;
  if (!panel.foods.some(food => food.unlocked && (p.smart ? food.count > 0 : (!p.foodId || p.foodId === food.id) && food.count >= p.count))) return null;
  if (!p.smart && p.toyId && !panel.toys.some(toy => toy.id === p.toyId && toy.count)) return null;
  return { action: 'guard', dogId: idle.includes(record.lastDog) ? record.lastDog : idle[0],
    reason: '让空闲宠物接班，原守卫准备出游' };
}

async function deploy(ctx, current, dogId, automatic, read) {
  const { record } = ctx;
  if (!isInt(dogId, 1) || !current.guard?.available.includes(dogId)
    || record.guardChange || record.holds.start || record.holds.settle)
    throw new Error('没有可接班的空闲宠物或上次操作尚未核实');
  const fresh = await read();
  if (!fresh.guard?.known || fresh.guard.current !== current.guard.current || !fresh.guard.available.includes(dogId)
    || fresh.stage !== current.stage || fresh.travelingId !== current.travelingId
    || (automatic && current.guard.current && !fresh.dogs.find(d => d.id === current.guard.current)?.canLeave))
    return { state: fresh, changed: true, message: '宠物状态已变化，本次未换岗' };
  record.guardChange = { to: dogId, from: fresh.guard.current, at: fresh.now, seconds: fresh.guard.seconds,
    release: !!(automatic && fresh.guard.current) };
  record.seq++;
  const result = await ctx.write('DeployDog', { dog: dogId });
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

module.exports = { inspect, valid, next, deploy, reconcile };
