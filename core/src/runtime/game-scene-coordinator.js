'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { getGameRequestDeferral } = require('../utils/game-request-deferral');

function sceneError(code, message) {
  return Object.assign(new Error(message), { code, isLocalRequestRejection: true, outcome: 'not_sent' });
}
const SCENE_SERVICE = 'gamepb.globalscenepb.GlobalSceneService';
const SCENE_METHOD = 'PlayerSceneLogin';
const RANCH = { id: 2, label: '牧场', field: 'big_farm_scene_ext_data' };
const RESTAURANT = { id: 3, label: '餐厅', field: 'restaurant_scene_ext_data' };
function requireRestaurant(state) {
  if (!Array.isArray(state.unlockedSceneIds) || !state.unlockedSceneIds.includes(RESTAURANT.id))
    throw sceneError('RESTAURANT_SCENE_UNCONFIRMED', '本次登录尚未确认餐厅入口，请先在小游戏中查看餐厅');
}
const INITIAL_RECOVERY_DELAY = 1000;
const nextRecoveryDelay = delay => Math.min(30000, delay * 2);
const maintenance = (service, method) => (service === 'gamepb.userpb.UserService' && method === 'Heartbeat')
  || (service === 'gamepb.acepb.AceService' && method === 'AntiData');
const priorityMethod = (service, method) => service === 'gamepb.plantpb.PlantService' && ['Harvest', 'Steal'].includes(method);

/** One physical connection can only have one confirmed active gameplay scene. */
function createGameSceneCoordinator(options) {
  const context = new AsyncLocalStorage();
  const ordinary = new Set();
  const now = options.now || Date.now;
  const totalMs = options.totalMs || 12000;
  const rpcMs = options.rpcMs || 2500;
  let lease = null;
  let waitingFarm = 0;
  let scene = 1;
  let recovery = null;
  let recoveryDelay = INITIAL_RECOVERY_DELAY;
  let connection = '';
  let taskDirty = false;
  let storageWarning = false;
  const identity = () => options.identity();
  function syncIdentity() {
    const current = identity();
    if (connection && connection !== current.key) {
      scene = 1; taskDirty = false; recoveryDelay = INITIAL_RECOVERY_DELAY;
      options.cancelRecovery?.();
    }
    connection = current.key;
    return current;
  }
  const localError = () => sceneError('RANCH_SCENE_RECOVERING', '正在恢复农场场景，请稍后刷新；已发送操作不会自动重放');
  function save(value) { options.save?.({ version: 1, identity: connection, scene: value, updatedAt: now() }); }
  function profileAllows(calls, sceneCalls, backgroundFriend) {
    const profile = options.profile?.();
    if (profile?.policySupported === true && profile.enabled === false) return true;
    if (!profile || !Number.isFinite(profile.totalLimit) || !Number.isFinite(profile.windowCount)) return false;
    if (backgroundFriend && Number.isFinite(profile.friendLimit) && Number.isFinite(profile.friendCount)) {
      // The total cap scales with roster size. The shared friend cap does not.
      // Reserve a short visit for other work, including in-flight roster pages.
      const pending = Object.values(profile.rosterReads || {}).reduce((n, lane) => n + (lane.pending || 0), 0);
      const reserve = Math.min(8, Math.floor(profile.friendLimit / 4));
      const needed = Math.min(profile.friendLimit, calls - sceneCalls + reserve);
      if (profile.friendCount + pending + needed > profile.friendLimit) return false;
    }
    const top = profile.top || [];
    const found = top.find(item => item.method === `${SCENE_SERVICE}.${SCENE_METHOD}`);
    const used = found ? found.count : top.length < 12 ? 0 : Math.floor(profile.windowCount / 13);
    return profile.windowCount + calls + 8 <= profile.totalLimit && used + sceneCalls <= profile.perMethodLimit;
  }
  function scheduleRecovery() {
    if (scene === 1 || lease || recovery || !identity().connected) return;
    if (options.scheduleRecovery?.(recoveryDelay) === true) recoveryDelay = nextRecoveryDelay(recoveryDelay);
  }
  async function restore(expected) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = syncIdentity();
      if (current.key !== expected) return true; // A new physical login starts in the farm scene.
      if (!current.connected) { lastError = localError(); break; }
      try {
        const response = await options.send(SCENE_SERVICE, SCENE_METHOD, options.encodeScene(1), rpcMs, {}, true);
        if (syncIdentity().key !== expected) return true;
        const decoded = options.decodeScene(response.body);
        if (Number(decoded.global_scene_id) !== 1 || !decoded.farm_scene_ext_data?.length) throw localError();
        scene = 1;
        try { save(1); storageWarning = false; } catch { storageWarning = true; }
        recoveryDelay = INITIAL_RECOVERY_DELAY; options.cancelRecovery?.();
        if (taskDirty) { taskDirty = false; try { options.onFarmRestored?.(); } catch { /* Observation cannot undo confirmed restoration. */ } }
        return true;
      } catch (error) { lastError = error; }
    }
    if (syncIdentity().key !== expected) return true;
    scene = 0;
    throw lastError || localError();
  }
  async function recover(scheduledDelay) {
    if (lease) return false;
    if (recovery) return recovery;
    const current = syncIdentity();
    if (scene === 1) return true;
    if (!current.connected) throw localError();
    // A checkpoint can restore a later retry than this coordinator registered on startup.
    if (scheduledDelay !== undefined) recoveryDelay = nextRecoveryDelay(scheduledDelay);
    const pending = restore(current.key);
    recovery = pending;
    try { return await pending; }
    finally { if (recovery === pending) recovery = null; scheduleRecovery(); }
  }
  function checkOwner(current, forSend = false) {
    if (!current.live || lease !== current || context.getStore() !== current)
      throw sceneError('RANCH_SESSION_CHANGED', `本次${current.target.label}操作已结束，请刷新后重试`);
    // In a resident session the priority query also refreshes the host facts.
    const priority = current.yieldRequested || options.priority?.();
    const state = syncIdentity();
    if (state.key !== current.identity.key || !state.connected)
      throw sceneError('RANCH_SESSION_CHANGED', `账号连接已变化，未继续发送${current.target.label}操作`);
    if (current.target === RESTAURANT) requireRestaurant(state);
    if (state.revision !== current.identity.revision) throw sceneError('RANCH_SETTINGS_CHANGED', '账号设置已变化，请刷新后重试');
    if (now() >= current.deadline) throw sceneError('RANCH_BUSY', `本次${current.target.label}场景处理超时，请稍后重试`);
    if (priority)
      throw sceneError('RANCH_FARM_PRIORITY', '农场收获或好友抢收优先，请稍后重试');
    if (forSend && current.calls >= current.maxCalls - 2) throw sceneError('RANCH_REQUEST_BOUND', `本次${current.target.label}请求已达上限，请分次操作`);
  }
  function sendInScene(current, service, method, body, timeout, extra) {
    checkOwner(current, true); current.calls++;
    return options.send(service, method, body, Math.min(timeout > 0 ? timeout : rpcMs, rpcMs, Math.max(1, current.deadline - now())), extra, false);
  }
  async function send(service, method, body, timeout, extra) {
    if (maintenance(service, method)) return options.send(service, method, body, timeout, extra, false);
    const current = context.getStore();
    if (service === SCENE_SERVICE && method === SCENE_METHOD)
      throw sceneError('SCENE_CHANGE_UNAVAILABLE', '请通过场景入口进入游戏场景');
    if (service.startsWith('gamepb.restaurantpb.') && current?.target !== RESTAURANT)
      throw sceneError('RESTAURANT_SCENE_UNAVAILABLE', '请先进入餐厅场景');
    // A timer inherited from a previous visit must never submit a shared task
    // request as ordinary farm traffic after that visit has ended.
    if (current) {
      const result = await sendInScene(current, service, method, body, timeout, extra);
      if (current.target === RESTAURANT) {
        const state = syncIdentity();
        // The server might already have processed this request. Do not mark
        // a late response as a local rejection or let it update a new login.
        if (!current.live || state.key !== current.identity.key || !state.connected)
          throw Object.assign(new Error('餐厅请求期间连接已变化，请重新核对结果'), { code: 'RANCH_SESSION_CHANGED', outcome: 'unknown' });
      }
      return result;
    }
    const started = now();
    if (lease) {
      const active = lease;
      // Normal AllLands reads queue like other farm traffic. A real
      // harvest may still interrupt before the next ranch request.
      if (priorityMethod(service, method) || (method === 'AllLands' && options.priority?.())) {
        active.yieldRequested = true;
        active.wakeDrain?.();
      }
      waitingFarm++;
      let timer;
      try {
        await Promise.race([active.released, new Promise((_, reject) => {
          timer = setTimeout(() => reject(sceneError('LOCAL_REQUEST_TIMEOUT', '请求等待农场场景恢复已超时，未发送')), timeout > 0 ? timeout : 20000);
        })]);
      } finally { clearTimeout(timer); waitingFarm--; }
      const resumed = syncIdentity();
      if (!resumed.connected || resumed.key !== active.identity.key)
        throw sceneError('RANCH_SESSION_CHANGED', '账号连接已变化，未发送排队的农场请求');
    } else syncIdentity();
    if (scene !== 1) { scheduleRecovery(); throw localError(); }
    const remaining = timeout > 0 ? timeout - (now() - started) : timeout;
    if (timeout > 0 && remaining <= 0) throw sceneError('LOCAL_REQUEST_TIMEOUT', '请求已过期，未发送');
    const pending = Promise.resolve(options.send(service, method, body, remaining, extra, false));
    ordinary.add(pending);
    try { return await pending; } finally { ordinary.delete(pending); }
  }
  async function runInScene(target, callback, config = {}) {
    if (waitingFarm) throw sceneError('RANCH_FARM_BUSY', '农场请求正在等待恢复，请稍后重试');
    if (lease) throw sceneError('RANCH_BUSY', `${lease.target.label}正在处理另一项操作，请稍候`);
    const current = syncIdentity();
    if (!current.connected) throw sceneError('RANCH_OFFLINE', '账号尚未连接');
    if (target === RESTAURANT) requireRestaurant(current);
    else if (Number(current.level) < 25) throw sceneError('RANCH_LEVEL_REQUIRED', '农场达到25级后可开启牧场');
    if (scene !== 1) { scheduleRecovery(); throw localError(); }
    const maxCalls = Math.min(10, Math.max(4, Math.floor(Number(config.maxCalls) || 7)));
    if (options.priority?.()) throw sceneError('RANCH_FARM_PRIORITY', '农场收获或好友抢收优先，请稍后重试');
    if (!profileAllows(maxCalls, 3, config.backgroundFriend)) throw sceneError('RANCH_BUDGET_BUSY', '本轮请求预算不足，已为农场与场景恢复保留额度');
    let release;
    const active = { target, identity: Object.freeze({ ...current }), live: true, calls: 0, maxCalls, deadline: now() + totalMs,
      yieldRequested: false, wakeDrain: null, released: new Promise(resolve => { release = resolve; }) };
    lease = active;
    let value; let failure; let changed = false; let restored = true;
    try {
      // New normal requests now wait; drain requests admitted before this lease.
      if (ordinary.size) {
        let timer;
        const interrupted = new Promise(resolve => { active.wakeDrain = resolve; });
        try {
          await Promise.race([Promise.allSettled([...ordinary]), interrupted, new Promise((_, reject) => {
            timer = setTimeout(() => reject(sceneError('RANCH_FARM_BUSY', '农场请求尚未完成，请稍后重试')), Math.min(1500, totalMs));
          })]);
        } finally {
          clearTimeout(timer);
          active.wakeDrain = null;
        }
        if (!active.yieldRequested && !profileAllows(maxCalls, 3, config.backgroundFriend))
          throw sceneError('RANCH_BUDGET_BUSY', '本轮请求预算不足，请稍后重试');
      }
      await context.run(active, async () => {
        checkOwner(active);
        save(0); changed = true; scene = 0;
        let response;
        try { response = await sendInScene(active, SCENE_SERVICE, SCENE_METHOD, options.encodeScene(target.id), rpcMs); }
        catch (failure) {
          if (failure.code === 'LOCAL_BUSINESS_PAUSED' && Number.isFinite(failure.pauseRemainMs)
              && failure.pauseRemainMs > 0 && getGameRequestDeferral(failure) && syncIdentity().key === active.identity.key) {
            // The host stopped scene entry before sending. The confirmed farm scene is still current.
            changed = false;
            scene = 1;
            try { save(1); storageWarning = false; } catch { storageWarning = true; }
          }
          if (target === RANCH && failure.isServerBusinessError === true && failure.serverErrorCode === 1045002) {
            throw Object.assign(new Error('当前游戏连接暂未开放牧场，农场连接已保留；待下次正常登录后再检查'), {
              code: 'RANCH_SESSION_UPDATE_REQUIRED', isServerBusinessError: true, serverErrorCode: 1045002,
            });
          }
          throw failure;
        }
        checkOwner(active);
        const reply = options.decodeScene(response.body);
        if (Number(reply.global_scene_id) !== target.id || !reply[target.field]?.length)
          throw sceneError(target === RANCH ? 'RANCH_SCENE_UNAVAILABLE' : 'RESTAURANT_SCENE_UNAVAILABLE',
            `${target.label}场景暂不可用或尚未开启`);
        scene = target.id;
        value = await callback({ initial: reply[target.field], assertCurrent: () => checkOwner(active) });
      });
    } catch (error) { failure = error; }
    finally {
      active.live = false;
      if (changed) {
        try { await restore(active.identity.key); }
        catch { restored = false; }
      }
      lease = null; release();
      if (!restored) scheduleRecovery();
    }
    if (failure) { if (!restored) failure.sceneRecoveryRequired = true; throw failure; }
    return value && typeof value === 'object' ? { ...value, sceneRecoveryRequired: !restored } : value;
  }
  function acceptsEvent(name) {
    syncIdentity();
    if (scene === 1 && !lease) return true;
    if (name === 'taskInfoNotify') { taskDirty = true; return false; }
    return true;
  }
  try {
    const saved = options.load?.(); const current = syncIdentity();
    if (saved && saved.identity === current.key && saved.scene !== 1) scene = 0;
  } catch { syncIdentity(); scene = 0; }
  scheduleRecovery();
  function adoptRecoverySchedule() {
    const current = syncIdentity();
    scene = 0;
    return current.key;
  }
  return { send, recover, acceptsEvent, adoptRecoverySchedule,
    run: (callback, config) => runInScene(RANCH, callback, config),
    runRestaurant: (callback, config) => runInScene(RESTAURANT, callback, config),
    snapshot: () => ({ scene, busy: !!lease, recoveryRequired: scene !== 1 && !lease, storageWarning }) };
}
module.exports = { createGameSceneCoordinator, sceneError, SCENE_SERVICE, SCENE_METHOD };
