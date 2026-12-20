
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkFertilizerBuyOnce = require('./business-state').wrapBusinessFunction('services/farm-scheduler.js:checkFertilizerBuyOnce', checkFertilizerBuyOnce);
}
/**
 * 农场调度辅助模块
 * 负责化肥自动购买检测定时器
 */
const { log, logWarn } = require('../utils/utils');
const {
  isAutomationOn,
  getFertilizerBuyOrganicCount,
  getFertilizerBuyOrganicThresholdHours,
  getFertilizerBuyNormalCount,
  getFertilizerBuyNormalThresholdHours,
  getFertilizerBuyCheckIntervalMinutes,
  getPauseRemainMs
} = require('../models/store');
const { checkAndBuyFertilizerBoth } = require('./mall');

let fertilizerBuyCheckTimer = null;
let lastPlan = null;
let checkRunning = false;
const sessionFertilizerScheduler = globalThis.process?.env?.FARM_SESSION_BUSINESS === '1'
  ? require('./scheduler').createScheduler('farm-fertilizer') : null;

function clearPurchaseInterval() {
  sessionFertilizerScheduler?.clear('fertilizer_buy_check');
  if (fertilizerBuyCheckTimer) clearInterval(fertilizerBuyCheckTimer);
  fertilizerBuyCheckTimer = null;
}

async function runPurchaseCheck(changes) {
  if (checkRunning) return;
  checkRunning = true;
  try {
    await checkFertilizerBuyOnce(changes);
  } finally {
    checkRunning = false;
  }
}

/** 初次登录只恢复原计划，在线开启时只检查新授权的肥料。 */
function startFertilizerBuyCheckTimer() {
  const previous = lastPlan;
  const organic = isAutomationOn('fertilizer_buy_organic');
  const normal = isAutomationOn('fertilizer_buy_normal');
  const intervalMinutes = getFertilizerBuyCheckIntervalMinutes();
  const intervalMs = intervalMinutes * 60 * 1000;
  const active = sessionFertilizerScheduler
    ? sessionFertilizerScheduler.has('fertilizer_buy_check')
    : fertilizerBuyCheckTimer !== null;
  lastPlan = { organic, normal, intervalMs };
  if (!organic && !normal) {
    if (active) clearPurchaseInterval();
    return;
  }

  const buyOrganic = !!previous && !previous.organic && organic;
  const buyNormal = !!previous && !previous.normal && normal;
  if (buyOrganic || buyNormal) void runPurchaseCheck({ buyOrganic, buyNormal });

  // 保留未改动的计时，频繁保存其他设置不能无限推迟下一次检查。
  if (active && previous?.intervalMs === intervalMs) return;
  if (active) clearPurchaseInterval();
  if (sessionFertilizerScheduler) sessionFertilizerScheduler.setIntervalTask('fertilizer_buy_check', intervalMs, runPurchaseCheck, { preventOverlap: true });
  else fertilizerBuyCheckTimer = setInterval(runPurchaseCheck, intervalMs);

  log('农场', `化肥自动购买检测定时器已启动，间隔 ${intervalMinutes} 分钟`, {
    module: 'farm',
    event: '购买化肥计时器',
    result: 'start',
    intervalMinutes
  });
}

/** 停止化肥自动购买检测定时器 */
function stopFertilizerBuyCheckTimer() {
  lastPlan = null;
  clearPurchaseInterval();
  log('农场', '化肥自动购买检测定时器已停止', {
    module: 'farm',
    event: '购买化肥计时器',
    result: 'stop'
  });
}

/** 执行一次化肥购买检测 */
async function checkFertilizerBuyOnce(changes) {
  if (getPauseRemainMs(process.env.FARM_ACCOUNT_ID || '') > 0) return;
  if (!isAutomationOn('fertilizer_buy_organic') && !isAutomationOn('fertilizer_buy_normal')) return;

  try {
    const config = {
      automatic: true,
      buyOrganic: changes?.buyOrganic !== false && isAutomationOn('fertilizer_buy_organic'),
      buyNormal: changes?.buyNormal !== false && isAutomationOn('fertilizer_buy_normal'),
      organicCount: getFertilizerBuyOrganicCount(),
      organicThresholdHours: getFertilizerBuyOrganicThresholdHours(),
      normalCount: getFertilizerBuyNormalCount(),
      normalThresholdHours: getFertilizerBuyNormalThresholdHours()
    };
    await checkAndBuyFertilizerBoth(config);
  } catch (err) {
    logWarn('农场', `化肥自动购买检测失败: ${err.message}`, {
      module: 'farm',
      event: 'fertilizer_auto_buy',
      result: 'error',
      error: err.message
    });
  }
}

module.exports = {
  startFertilizerBuyCheckTimer,
  stopFertilizerBuyCheckTimer
};

if (sessionFertilizerScheduler) sessionFertilizerScheduler.bindIntervalTask('fertilizer_buy_check', runPurchaseCheck);
