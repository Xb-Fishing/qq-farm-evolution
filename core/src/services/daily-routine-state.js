const fs = require('node:fs');
const path = require('node:path');
const { getDataFile } = require('../config/runtime-paths');

const { giftDay } = require('./mall-orders');

const stateByAccount = new Map();

// Earlier versions also wrote true after an unsuccessful mall request. Recheck
// that legacy marker once and persist the observed quota day from now on.
const completedValue = (key, now) => key === 'mall_free_gifts' ? giftDay(now) : true;

function getDateKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeAccountId(accountId) {
  return String(accountId || 'default').replace(/[^\w.-]/g, '_').slice(0, 80) || 'default';
}

function statePath(accountId) {
  return getDataFile(`daily-routine-${normalizeAccountId(accountId)}.json`);
}

function loadState(accountId, now) {
  const localDate = now instanceof Date ? now : new Date(now);
  const dateKey = getDateKey(localDate);
  const accountKey = normalizeAccountId(accountId);
  let previous = stateByAccount.get(accountKey);
  if (previous?.date === dateKey) return previous;

  if (!previous) {
    try {
      previous = JSON.parse(fs.readFileSync(statePath(accountKey), 'utf8'));
    } catch { /* 无文件或损坏时安全地重新核对当天任务 */ }
  }

  const state = { date: dateKey, done: {} };
  const done = previous?.done;
  if (done && typeof done === 'object' && !Array.isArray(done)) {
    if (previous.date === dateKey) {
      state.done = { ...done };
    } else {
      // The mall quota can still be current when the host's calendar rolls over.
      const priorDate = new Date(`${dateKey}T00:00:00Z`);
      priorDate.setUTCDate(priorDate.getUTCDate() - 1);
      if (Number.isFinite(+priorDate) && previous.date === priorDate.toISOString().slice(0, 10)) {
        const quotaDay = giftDay(localDate);
        if (done.mall_free_gifts === quotaDay) {
          state.done.mall_free_gifts = quotaDay;
          if (done.mallAdDay === quotaDay) state.done.mallAdDay = quotaDay;
        }
      }
    }
  }
  stateByAccount.set(accountKey, state);
  return state;
}

function persistState(accountId, state) {
  try {
    const file = statePath(accountId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
    return true;
  } catch {
    // 落盘失败只退化为本进程去重，不能阻断后续每日任务。
    return false;
  }
}

function isDailyRoutineDone(accountId, routineKey, now = new Date()) {
  const key = String(routineKey || '').trim();
  if (!key) return false;
  const state = loadState(accountId, now);
  return state.done[key] === completedValue(key, now);
}

function hasManualAdGift(accountId, now = new Date()) {
  const { done } = loadState(accountId, now);
  return done.mall_free_gifts === giftDay(now) && done.mallAdDay === done.mall_free_gifts;
}

function markDailyRoutineDone(accountId, routineKey, now = new Date(), details = {}) {
  const key = String(routineKey || '').trim();
  if (!key) return false;
  const state = loadState(accountId, now);
  const done = completedValue(key, now);
  const isMall = key === 'mall_free_gifts';
  const adDay = isMall && details.adRequired ? done : undefined;
  if (state.done[key] === done && (!isMall || state.done.mallAdDay === adDay)) return false;
  if (isMall) {
    if (adDay) state.done.mallAdDay = adDay;
    else delete state.done.mallAdDay;
  }
  state.done[key] = done;
  persistState(accountId, state);
  return true;
}

function resetMemoryForTest() {
  stateByAccount.clear();
}

module.exports = {
  getDateKey,
  isDailyRoutineDone,
  hasManualAdGift,
  markDailyRoutineDone,
  resetMemoryForTest,
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState, restoreContainer } = require('./business-state');
  registerDataState('services/daily-routine-state.js', () => ({ stateByAccount }), value => {
      restoreContainer(stateByAccount, value.stateByAccount);
  }, { });
}
