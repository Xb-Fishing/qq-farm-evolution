'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createGameSceneCoordinator } = require('./game-scene-coordinator');

// 牧场让位判定。免打扰/待机保护期间偷菜调度不会运行，过期的 steal due
// 只反映"本来该偷了但被暂停"，不能让牧场整夜无法进入。
function ranchPriorityReasons({ behavior, ownQuietActive, paused, stealEnabled = true, urgent, withinMs }) {
  const harvestDue = behavior.ownHarvestIsDue();
  const stealDue = stealEnabled && !paused && behavior.stealIsDue();
  return [
    ownQuietActive && 'own_harvest_active',
    harvestDue && 'harvest_due',
    !harvestDue && behavior.ownHarvestIsImminent(withinMs) && 'harvest_imminent',
    stealDue && 'steal_due',
    stealEnabled && !paused && !stealDue && behavior.stealIsImminent(withinMs) && 'steal_imminent',
    urgent && 'urgent',
  ].filter(Boolean);
}

let farmStealRunning;
function setFarmStealRunningProbe(probe) { farmStealRunning = probe; }

function bindRanchScene(options) {
  let scheduler;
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
      try { return JSON.parse(fs.readFileSync(file(), 'utf8')); }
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
    priority: ms => {
      if (farmStealRunning?.()) return true;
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
      return ranchPriorityReasons({
        behavior, ownQuietActive: require('../services/own-quiet-priority').isActive(),
        paused, stealEnabled, urgent: options.urgent?.() === true, withinMs: ms,
      }).length > 0;
    },
    scheduleRecovery: (callback, delay) => {
      scheduler ||= require('../services/scheduler').createScheduler('ranch_scene');
      scheduler.setTimeoutTask('recover_farm_scene', delay, callback);
    },
    cancelRecovery: () => scheduler?.clear('recover_farm_scene'),
  });
  return coordinator;
}
module.exports = { bindRanchScene, ranchPriorityReasons, setFarmStealRunningProbe };
