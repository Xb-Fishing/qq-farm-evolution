'use strict';

// A quote reserves headroom. Only the eventual settlement is an expense.
// Keep the dispatch identity independently of the cooldown on a candidate.
const lifetime = 30 * 86400000;
const planId = n => typeof n === 'string' && /^[1-9]\d{0,18}$/.test(n);
const valid = plan => !plan || (planId(plan.dispatch) && planId(plan.dish)
  && /^[a-f0-9]{64}$/.test(plan.friend) && typeof plan.automatic === 'boolean'
  && Number.isSafeInteger(plan.seconds) && plan.seconds > 0 && Number.isSafeInteger(plan.expected) && plan.expected > 0
  && Number.isSafeInteger(plan.limit) && plan.limit >= 0 && plan.limit <= 100000000
  && Number.isSafeInteger(plan.at) && Number.isSafeInteger(plan.until) && plan.until > plan.at);

function restore(data, at) {
  const { studyPlan: plan } = data;
  if (!valid(plan)) return false;
  if (plan && !plan.limit && plan.until <= at) delete data.studyPlan;
  if (!Object.hasOwn(data, 'settledStudies')) data.settledStudies = {};
  const ids = data.settledStudies;
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)) return false;
  for (const [id, until] of Object.entries(ids)) {
    if (!planId(id) || !Number.isSafeInteger(until)) return false;
    if (until <= at) delete ids[id];
  }
  return true;
}

function matches(plan, action, friend) {
  if (plan?.dispatch !== action.dispatch || plan?.dish !== action.studyDish || plan?.friend !== friend) return false;
  const { seconds, startedAt, expected } = action;
  return (startedAt === undefined || (Number.isSafeInteger(startedAt) && startedAt >= plan.at - 1000 && startedAt <= plan.at + 12000))
    && (seconds === 0 || seconds === plan.seconds) && (expected === undefined || expected === plan.expected);
}

function allowed(data, ctx, action, friend) {
  const { policy, studyPlan: plan } = data;
  const start = action.kind === 'study';
  const amount = start ? action.tuitionMax ?? 0 : action.cost;
  if (start) {
    if (plan || !Number.isSafeInteger(action.seconds) || action.seconds <= 0
      || !Number.isSafeInteger(ctx.now() + action.seconds * 1000)) return false;
  } else {
    if (!planId(action.dispatch) || data.settledStudies[action.dispatch]) return false;
    if (plan && !matches(plan, action, friend)) return false;
  }
  if (amount === 0) return true;
  if (!Number.isSafeInteger(amount) || amount < 0 || !policy.studyTuition || !policy.studyMaxCoins
    || amount > policy.studyMaxCoins || ctx.allowTuition === false) return false;
  if (start) return !ctx.automatic || policy.recall;
  // Manual settlement of an external dispatch still needs an explicit priced
  // quote. Automatic payment is restricted to this account's own consented run.
  if (plan && amount > plan.limit) return false;
  return !ctx.automatic || (plan?.automatic === true && plan.limit >= amount);
}

function recordStart(data, ticket, dispatch, at) {
  const plan = { ...ticket.study, dispatch, automatic: ticket.automatic === true, at: ticket.at,
    seconds: ticket.seconds, expected: ticket.expected, until: at + ticket.seconds * 1000, limit: ticket.tuitionMax || 0 };
  if (planId(dispatch) && valid(plan)) data.studyPlan = plan;
}

function recordSettlement(data, ticket, at) {
  const id = ticket.study?.dispatch;
  if (!planId(id)) return;
  data.settledStudies[id] = at + lifetime;
  if (data.studyPlan?.dispatch === id) delete data.studyPlan;
}

function held(data) {
  const pending = data.receipts.study;
  if (pending?.state === 'pending') {
    if (pending.study?.dispatch) return 0; // The actual cost is already reserved in spent.
    return pending.tuitionMax || 0;
  }
  return data.studyPlan?.limit || 0;
}

module.exports = { restore, allowed, matches, recordStart, recordSettlement, held };
