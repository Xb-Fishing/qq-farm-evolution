'use strict';

const TASK = 'daily-ripen';
const reasonText = {
  cancelled: '计划已关闭、改时或账号已变更',
  paused: '账号处于暂停或静默时段',
  offline: '账号连接已变化',
  no_fertilizer: '有机肥不足',
  read_failed: '读取土地或背包失败',
  fertilize_rejected: '服务端拒绝施肥',
  harvest_rejected: '服务端拒绝收获',
  fertilizer_balance_unconfirmed: '肥料余额变化未确认',
  fertilize_unconfirmed: '施肥结果未确认',
  harvest_unconfirmed: '收获结果未确认',
};

function resultSummary(result) {
  const counts = `施肥 ${result.fertilized} 块（${result.fertilizerApplications} 次），收获 ${result.harvested} 块，仍在生长 ${result.stillGrowing} 块，等待大号 ${result.linkedWaiting} 块`;
  const reason = result.stopped;
  if (reason) {
    const uncertain = ['fertilize_unconfirmed', 'harvest_unconfirmed', 'fertilizer_balance_unconfirmed'].includes(reason);
    const didWork = result.fertilized > 0 || result.harvested > 0;
    const failed = ['read_failed', 'fertilize_rejected', 'harvest_rejected'].includes(reason);
    return { status: uncertain ? 'unknown' : didWork ? 'partial' : failed ? 'failed' : 'skipped',
      message: `${counts}。${reasonText[reason] || '本轮已停止'}` };
  }
  if (!result.fertilized && !result.harvested && !result.stillGrowing && !result.linkedWaiting) {
    return { status: 'skipped', message: '没有符合条件的地块' };
  }
  return { status: result.stillGrowing || result.linkedWaiting ? 'partial' : 'success', message: counts };
}

function createRipenClock({ scheduler, runDue, state, accountId, connection, paused, run, report, now = () => Date.now() }) {
  let armed = null;
  let lifecycle = 0;
  let running = false;
  let nextCheckAt = 0;

  // Rebuild from the account's persisted choice on login or warm activation.
  // An earlier business version can still restore its own timer checkpoint.
  scheduler?.bindCheckpointScope?.({ shouldCapture: () => false, identity: () => '', acceptLegacy: () => false, onRestore: () => {} });
  scheduler?.bindTimeoutTask?.(TASK, fire);

  function refresh(periodic = false) {
    const checkedAt = now();
    if (running) return;
    // Legacy business schedulers cannot exclude a namespace from their checkpoint.
    // The existing status timer still wakes an already armed occurrence every 5 seconds.
    if (!scheduler && periodic && armed && armed.runAt <= checkedAt) {
      Promise.resolve().then(() => runDue(fire)).catch(() => {});
      return;
    }
    if (periodic && checkedAt < nextCheckAt) return;
    nextCheckAt = checkedAt + 30_000;
    const id = accountId();
    const session = connection();
    try {
      const plan = id && session ? state.getPlan(id, checkedAt) : null;
      if (plan && scheduler?.has?.(TASK) !== false && armed?.id === id && armed.socket === session.socket && armed.revision === plan.revision
        && (armed.runAt === plan.runAt || (armed.runAt <= checkedAt && checkedAt - armed.runAt < 60_000))) return;
      scheduler?.clear(TASK);
      armed = null;
      if (plan) {
        armed = { ...plan, id, socket: session.socket };
        scheduler?.setTimeoutTask(TASK, Math.max(0, plan.runAt - now()), fire);
      }
    } catch {
      scheduler?.clear(TASK);
      armed = null;
      report({ status: 'failed', message: '读取定时计划失败，将在下次状态同步时重新读取' });
    }
  }

  function stop() {
    lifecycle++;
    armed = null;
    scheduler?.clear(TASK);
  }

  async function fire() {
    const plan = armed;
    const session = connection();
    armed = null;
    scheduler?.clear(TASK);
    if (running || !plan) return;
    running = true;
    const generation = lifecycle;
    let handle;
    let submitted = false;
    try {
      handle = state.claim(plan.id, plan.revision, plan.runAt, now());
      if (!handle) return;
      const isCurrent = () => generation === lifecycle && plan.id === accountId()
        && !!session && session.socket === plan.socket && connection()?.socket === session.socket && !paused()
        && state.isClaimCurrent(handle, now(), session.gid);
      let result;
      if (!session) result = { status: 'skipped', message: '账号离线，今日已跳过' };
      else if (paused()) result = { status: 'skipped', message: '账号处于暂停或静默时段，今日已跳过' };
      else if (!isCurrent()) result = { status: 'skipped', message: '计划或账号已变更，今日已跳过' };
      else {
        result = resultSummary(await run({ isCurrent, beforeWrite: () => {
          if (!isCurrent()) throw new Error('定时催熟授权已变更');
          submitted = true;
        } }));
      }
      state.finish(handle, result, now());
      report(result);
    } catch {
      if (handle) {
        const result = submitted ? { status: 'unknown', message: '本轮中断，已发操作请核对土地和背包，今日不重复执行' }
          : { status: 'failed', message: '本轮未能执行，请检查账号状态' };
        state.finish(handle, result, now());
        report(result);
      } else {
        report({ status: 'failed', message: '无法登记执行状态，已停止本轮催熟' });
      }
    } finally {
      running = false;
      refresh();
    }
  }

  return { refresh, stop };
}

module.exports = { createRipenClock };
