'use strict';

const { SLOTS, dayKey, inspectAction, slotEnabled } = require('./ranch-policy');

const slots = SLOTS.flatMap((slot, index) => slot.feed || slot.type ? [index] : []);
const FOLLOW_UP_MS = 15_000;

// An observation is a reason to re-read the ranch, never an order. Keep
// ordinary rotation available when a shop is closed or a quote is refused.
function createHusbandryQueue() {
  const jobs = new Map();
  let initialAt;
  let availableAt = 0;

  function reset() {
    initialAt = undefined;
    availableAt = 0;
    jobs.clear();
  }

  function observe(snapshot, state, now) {
    initialAt = Infinity;
    const { policy } = state;
    const day = dayKey(now);
    const usage = state.day === day && state.usage ? state.usage : {};
    // Derive the same signal across animal, task and shop views. Only the
    // execution turn can resolve prices, stock limits and the actual spend.
    const base = { ...snapshot, shop: null };
    for (const index of slots) {
      const slot = SLOTS[index];
      const plan = inspectAction(policy, base, index, usage);
      if (!plan.selected && !plan.needsShop) {
        jobs.delete(index);
        continue;
      }
      const counts = snapshot.facilities.filter(room => slot.feed ? room.feed : room.ranch?.husbandryType === slot.type)
        .map(room => slot.feed ? [room.id, room.feed.count] : [room.id, room.ranch.capacity, room.ranch.count]).sort();
      const signal = JSON.stringify([day, counts, plan.selected || plan.needsShop, slot.feed && snapshot.grass]);
      if (jobs.get(index)?.signal === signal) continue;
      jobs.set(index, { signal, at: now + FOLLOW_UP_MS, priority: slot.feed ? 0 : plan.selected || plan.needsShop === 'place' ? 1 : 2 });
    }
  }

  function next(policy, notBefore, now) {
    let result = { at: Infinity };
    for (const index of slots) {
      if (!slotEnabled(policy, SLOTS[index])) continue;
      initialAt ??= now + 30_000;
      const job = jobs.get(index);
      const due = job?.at ?? initialAt;
      if (!Number.isFinite(due)) continue;
      const at = Math.max(due, availableAt, notBefore(index));
      if (!Number.isFinite(at)) continue;
      if (at < result.at || (at === result.at && job?.priority < result.priority))
        result = { index: job && index, at, priority: job?.priority };
    }
    return result;
  }

  function attempted(index, now) {
    initialAt = Infinity;
    const job = jobs.get(index);
    if (!job) return;
    // Do not keep reopening an unavailable shop or replaying an unchanged
    // request on each background read. Changed inventory can re-arm the job.
    job.at = Infinity;
    availableAt = now + FOLLOW_UP_MS;
  }

  function grassHarvested(now) {
    const index = slots.find(i => SLOTS[i].feed);
    // Only wake a normal scene read. The harvest reply cannot authorize AddFeed.
    jobs.set(index, { signal: 'harvest', priority: 0, at: now + 3000 });
  }
  return { reset, observe, next, attempted, grassHarvested };
}

module.exports = { createHusbandryQueue };
