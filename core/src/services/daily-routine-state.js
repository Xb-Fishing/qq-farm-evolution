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

function loadState(accountId, dateKey) {
  const accountKey = normalizeAccountId(accountId);
  const cached = stateByAccount.get(accountKey);
  if (cached && cached.date === dateKey) return cached;

  let state = null;
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(accountKey), 'utf8'));
    if (raw && raw.date === dateKey && raw.done && typeof raw.done === 'object') {
      state = { date: dateKey, done: { ...raw.done } };
    }
  } catch { /* 无文件或损坏时安全地重新核对当天任务 */ }

  if (!state) state = { date: dateKey, done: {} };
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
  const state = loadState(accountId, getDateKey(now));
  return state.done[key] === completedValue(key, now);
}

function hasManualAdGift(accountId, now = new Date()) {
  const { done } = loadState(accountId, getDateKey(now));
  return done.mall_free_gifts === giftDay(now) && done.mallAdDay === done.mall_free_gifts;
}

function markDailyRoutineDone(accountId, routineKey, now = new Date(), details = {}) {
  const key = String(routineKey || '').trim();
  if (!key) return false;
  const dateKey = getDateKey(now);
  const state = loadState(accountId, dateKey);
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
