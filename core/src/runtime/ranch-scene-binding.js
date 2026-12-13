'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createGameSceneCoordinator } = require('./game-scene-coordinator');
const RECOVERY_TASK = 'recover_farm_scene';

// Cover a tie between maturity timers, never reserve the scene for a future
// patrol. Active harvest scopes continue to protect longer operations.
function ranchPriorityReasons({ behavior, ownQuietActive, paused, stealEnabled = true, urgent, now = Date.now() }) {
  const justDue = at => at > 0 && at <= now && now - at <= 1500;
  return [
    ownQuietActive && 'own_harvest_active',
    justDue(behavior.getOwnHarvestDueAt()) && 'harvest_due',
    stealEnabled && !paused && justDue(behavior.getStealDueAt()) && 'steal_due',
    urgent && 'urgent',
  ].filter(Boolean);
}

function bindRanchScene(options) {
  const scheduler = require('../services/scheduler').createScheduler('ranch_scene');
  let scheduledIdentity;
  let markerIdentity;
  let lastPriorityLogAt = 0;
  const scheduledForCurrentConnection = () => scheduledIdentity === options.identity().key;
  // Register the callback even when startup has no pending recovery, for checkpoint restore.
  scheduler.bindTimeoutTask?.(RECOVERY_TASK, runRecovery);
  scheduler.bindCheckpointScope?.({
    identity: () => options.identity().key,
    shouldCapture: scheduledForCurrentConnection,
    acceptLegacy: () => markerIdentity === options.identity().key,
    onRestore: () => { scheduledIdentity = coordinator.adoptRecoverySchedule(); },
  });
  function runRecovery() {
    const task = scheduler.getSnapshot().tasks.find(task => task.name === RECOVERY_TASK);
    const shouldRecover = task && scheduledForCurrentConnection();
    // Both schedulers retain the current record while its callback is running.
    scheduler.clear(RECOVERY_TASK);
    scheduledIdentity = undefined;
    if (shouldRecover) return coordinator.recover(task.delayMs).catch(() => {});
  }
  const account = String(process.env.FARM_ACCOUNT_ID || '');
  const file = () => {
    if (!account) throw new Error('牧场请求未绑定账号');
    return require('../config/runtime-paths').getDataFile(`ranch-scene-${crypto.createHash('sha256').update(account).digest('hex').slice(0, 24)}.json`);
  };
  const coordinator = createGameSceneCoordinator({ ...options,
    encodeScene: id => require('../services/ranch-codec').encode('PlayerSceneLoginRequest', { global_scene_id: id }),
    decodeScene: body => require('../services/ranch-codec').decode('PlayerSceneLoginReply', body),
    load: () => {
      if (!account) return null;
      try {
        const marker = JSON.parse(fs.readFileSync(file(), 'utf8'));
        if (marker?.scene === 0) markerIdentity = marker.identity;
        return marker;
      }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    save: value => {
      const target = file(); fs.mkdirSync(path.dirname(target), { recursive: true });
      const temporary = `${target}.${crypto.randomUUID()}.tmp`;
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      try { fs.renameSync(temporary, target); } finally { fs.rmSync(temporary, { force: true }); }
    },
    priority: () => {
      const behavior = require('../utils/behavior');
      let paused = false;
      let stealEnabled = true;
      try {
        // 免打扰/待机保护期间偷菜调度不会执行，过期的 steal due 不能整夜压住牧场。
        const store = require('../models/store');
        paused = store.getPauseRemainMs(account) > 0;
        const automation = store.getAutomation(account);
        stealEnabled = automation.friend && automation.friend_steal;
      } catch { /* 读不到暂停状态时保持原有让位逻辑 */ }
      const reasons = ranchPriorityReasons({
        behavior, ownQuietActive: require('../services/own-priority-scope').isActive(),
        paused, stealEnabled, urgent: options.urgent?.() === true,
      });
      if (reasons.length && Date.now() - lastPriorityLogAt >= 30_000) {
        lastPriorityLogAt = Date.now();
        try {
          require('../utils/utils').logWarn('牧场', '牧场等待到点收获或抢收结束', { module: 'ranch',
            event: 'ranch_farm_priority', reasons,
            harvestDueAt: behavior.getOwnHarvestDueAt(), stealDueAt: behavior.getStealDueAt() });
        } catch { /* Diagnostics cannot change scheduling. */ }
      }
      return reasons.length > 0;
    },
    scheduleRecovery: delay => {
      if (scheduler.has(RECOVERY_TASK) && scheduledForCurrentConnection()) return false;
      scheduledIdentity = options.identity().key;
      scheduler.setTimeoutTask(RECOVERY_TASK, delay, runRecovery);
      return true;
    },
    cancelRecovery: () => {
      scheduledIdentity = undefined;
      scheduler.clear(RECOVERY_TASK);
    },
  });
  return coordinator;
}
module.exports = { bindRanchScene, ranchPriorityReasons };
