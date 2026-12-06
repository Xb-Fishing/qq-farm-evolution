'use strict';

const { PlantPhase } = require('../config/config');
const { getPauseRemainMs } = require('../models/store');
const { isConnected, getUserState, getWs } = require('../utils/network');
const { toNum, toTimeSec } = require('../utils/utils');
const { strictServerBusinessError } = require('./operation-error-meta');
const { getAllLands, fertilizeOrganicOnce } = require('./farm-api');
const { buildLandMap, getCurrentPhase, isOccupiedSlaveLand, invalidatePanelLandsCache } = require('./farm-land-analyzer');
const { cropStamp } = require('./linked-harvest');
const { getBag, getBagItems, getContainerHoursFromBagItems, invalidatePanelBagCache } = require('./warehouse');
const { harvestScheduledLand } = require('./farming-orchestrator');
const { recordOperation } = require('./stats');

// AllLands gives the current phase and the remaining suffix. Shared server
// timestamps identify the same season across ordinary natural phase advances.
function cropIdentity(land) {
  const plant = land?.plant;
  const plantId = toNum(plant?.id);
  const phases = Array.isArray(plant?.phases) ? plant.phases : [];
  const anchors = phases.map(phase => toTimeSec(phase?.begin_time)).filter(time => time > 0);
  if (!plantId || !anchors.length) return null;
  const seededAt = toTimeSec(phases.find(phase => toNum(phase?.phase) === PlantPhase.SEED)?.begin_time);
  return { plantId, season: toNum(plant.season), seededAt, anchors };
}

function sameSeason(previous, current) {
  return previous && current && previous.plantId === current.plantId && previous.season === current.season
    && !(previous.seededAt && current.seededAt && previous.seededAt !== current.seededAt);
}

function sameCrop(previous, current) {
  return sameSeason(previous, current) && previous.anchors.some(anchor => current.anchors.includes(anchor));
}

function inspectLand(land, map) {
  const id = toNum(land?.id);
  const masterId = toNum(land?.master_land_id);
  if (!id || !land.unlocked || (masterId && masterId !== id) || isOccupiedSlaveLand(land, map)) return null;
  const identity = cropIdentity(land);
  if (!identity) return null;
  const plant = land.plant;
  const current = getCurrentPhase(plant.phases, false, '', plant.id);
  const phase = current?.phase;
  if (phase === PlantPhase.MATURE) {
    const stamp = cropStamp(plant);
    return stamp ? { id, identity, stamp, mature: true } : null;
  }
  if (phase >= PlantPhase.SEED && phase < PlantPhase.MATURE) {
    // Some older snapshots omit the organic-use count entirely. An explicit
    // zero has different meaning and prevents an application.
    const timesLeft = Object.hasOwn(plant, 'left_inorc_fert_times') ? Math.max(0, toNum(plant.left_inorc_fert_times)) : null;
    const maturity = plant.phases.find(row => toNum(row?.phase) === PlantPhase.MATURE || toNum(row?.phase_id) === 19);
    return { id, identity, mature: false, timesLeft, phase, phaseIndex: current.phase_index,
      matureAt: toTimeSec(maturity?.begin_time) };
  }
  return null;
}

function progressed(previous, next) {
  return next.phase > previous.phase
    || (next.phaseIndex > previous.phaseIndex && previous.phaseIndex >= 0)
    || (previous.matureAt > 0 && next.matureAt > 0 && next.matureAt < previous.matureAt);
}

class RipeningStopped extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

async function runScheduledRipening({ isCurrent, beforeWrite } = {}) {
  const result = { fertilized: 0, fertilizerApplications: 0, harvested: 0, stillGrowing: 0, linkedWaiting: 0, skipped: 0, stopped: null };
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  let socket;
  let gid;

  function assertCurrent() {
    if (!socket || !gid || !isConnected() || getWs() !== socket || toNum(getUserState()?.gid) !== gid) {
      throw new RipeningStopped('offline');
    }
    if (getPauseRemainMs(accountId) > 0) throw new RipeningStopped('paused');
    if (typeof isCurrent !== 'function' || isCurrent() !== true) throw new RipeningStopped('cancelled');
  }

  async function readLands() {
    assertCurrent();
    let reply;
    try { reply = await getAllLands(); }
    catch { throw new RipeningStopped('read_failed'); }
    assertCurrent();
    if (!Array.isArray(reply?.lands) || !reply.lands.length) throw new RipeningStopped('read_failed');
    return buildLandMap(reply.lands);
  }

  async function recordAttempt(stage, id) {
    assertCurrent();
    if (beforeWrite) {
      let accepted;
      try { accepted = await beforeWrite(stage, id); }
      catch { throw new RipeningStopped('cancelled'); }
      if (accepted === false) throw new RipeningStopped('cancelled');
    }
    assertCurrent();
  }

  async function confirmHarvest(current) {
    const { id, stamp } = current;
    let outcome;
    try {
      assertCurrent();
      outcome = await harvestScheduledLand(id, { crop: stamp, checkCurrent: assertCurrent,
        beforeDispatch: () => recordAttempt('harvest', id) });
    } catch (error) {
      if (error instanceof RipeningStopped) throw error;
      throw new RipeningStopped(strictServerBusinessError(error) ? 'harvest_rejected' : 'harvest_unconfirmed');
    }
    if (outcome === 'harvested') result.harvested++;
    else if (outcome === 'linked_waiting') result.linkedWaiting++;
    else if (outcome === 'harvest_unconfirmed' || outcome === 'harvest_rejected') throw new RipeningStopped(outcome);
    else result.skipped++;
  }

  let balanceCeiling = null;
  let balanceBeforeLastApplication = null;

  async function readOrganicSeconds() {
    assertCurrent();
    let seconds;
    try { seconds = Math.round(getContainerHoursFromBagItems(getBagItems(await getBag())).organic * 3600); }
    catch { throw new RipeningStopped('read_failed'); }
    assertCurrent();
    if (!Number.isSafeInteger(seconds) || seconds < 0) throw new RipeningStopped('read_failed');
    return seconds;
  }

  async function applyFertilizer(id, balance, firstApplication) {
    if (!(balance > 0)) throw new RipeningStopped('no_fertilizer');
    // Each request spends from the same initial container. A fresh Bag read
    // cannot enlarge the budget or authorize reuse of an unconfirmed charge.
    if ((balanceCeiling !== null && balance > balanceCeiling)
        || (balanceBeforeLastApplication !== null && balance >= balanceBeforeLastApplication)) {
      throw new RipeningStopped('fertilizer_balance_unconfirmed');
    }
    await recordAttempt('fertilize', id);
    let reply;
    try { reply = await fertilizeOrganicOnce(id); }
    catch (error) {
      throw new RipeningStopped(strictServerBusinessError(error) ? 'fertilize_rejected' : 'fertilize_unconfirmed');
    } finally {
      invalidatePanelLandsCache();
      invalidatePanelBagCache();
    }
    if (firstApplication) result.fertilized++;
    result.fertilizerApplications++;
    recordOperation('fertilize', 1);
    balanceBeforeLastApplication = balance;
    const remaining = Object.hasOwn(reply, 'fertilizer') ? toNum(reply.fertilizer) : balance;
    balanceCeiling = Math.min(balance, remaining);
    return reply;
  }

  async function ripenTarget(target) {
    let freshLands = await readLands();
    let current = inspectLand(freshLands.get(target.id), freshLands);
    if (!sameCrop(target.identity, current?.identity)) { result.skipped++; return; }
    let limit = Math.min(target.timesLeft ?? 1, current.timesLeft ?? 1);

    for (let attempts = 0; ; attempts++) {
      if (current.mature) { await confirmHarvest(current); return; }
      if (attempts >= limit || current.timesLeft === 0 || (attempts > 0 && current.timesLeft === null)) break;
      const balance = await readOrganicSeconds();
      freshLands = await readLands();
      const eligible = inspectLand(freshLands.get(target.id), freshLands);
      if (!sameCrop(current.identity, eligible?.identity)) { result.skipped++; return; }
      if (eligible.mature) { await confirmHarvest(eligible); return; }
      if (eligible.timesLeft === 0 || (attempts > 0 && eligible.timesLeft === null)) break;
      if (eligible.timesLeft !== null) limit = Math.min(limit, attempts + eligible.timesLeft);

      const reply = await applyFertilizer(target.id, balance, attempts === 0);
      // A correlated, successful reply for this land can explain the server
      // rewriting every remaining phase timestamp after applying fertilizer.
      const replyLand = (reply.land || []).find(land => toNum(land.id) === target.id);
      const replyIdentity = cropIdentity(replyLand);
      if (replyIdentity && !sameSeason(eligible.identity, replyIdentity)) { result.skipped++; return; }
      const replyCrop = inspectLand(replyLand, freshLands);
      if (replyCrop?.mature) { await confirmHarvest(replyCrop); return; }

      const confirmedLands = await readLands();
      current = inspectLand(confirmedLands.get(target.id), confirmedLands);
      if (!sameCrop(replyIdentity || eligible.identity, current?.identity)) { result.skipped++; return; }
      if (current.mature) { await confirmHarvest(current); return; }
      if (!progressed(eligible, current)) break;
    }
    result.stillGrowing++;
  }

  try {
    try { socket = getWs(); gid = toNum(getUserState()?.gid); }
    catch { throw new RipeningStopped('offline'); }
    const initial = await readLands();
    const targets = [...initial.values()].map(land => inspectLand(land, initial))
      .filter(land => land && (land.mature || land.timesLeft !== 0));
    targets.sort((a, b) => Number(b.mature) - Number(a.mature) || a.id - b.id);
    for (const target of targets) await ripenTarget(target);
  } catch (error) {
    if (!(error instanceof RipeningStopped)) throw error;
    result.stopped = error.reason;
  }
  return result;
}

module.exports = { cropIdentity, runScheduledRipening };
