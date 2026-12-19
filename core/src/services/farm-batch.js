'use strict';

const { Reader } = require('protobufjs');
const { types } = require('../utils/proto');

function decodeFertilizer(body) {
  const reader = Reader.create(body);
  let scalar = false;
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if ((tag >>> 3) === 3 && (tag & 7) === 0) scalar = true;
    reader.skipType(tag & 7);
  }
  if (scalar) return types.FertilizeReply.decode(body);
  const reply = types.FertilizeBatchReply.decode(body);
  if (reply.fertilizer) {
    reply.balanceItemId = Number(reply.fertilizer.id);
    reply.fertilizer = reply.fertilizer.count;
  }
  return reply;
}

function fertilizerReceipt(body, ids, fertilizerId) {
  const reply = decodeFertilizer(body);
  const updated = new Map();
  for (const land of reply.land) {
    const id = Number(land.id);
    if (!ids.includes(id)) continue;
    const master = Number(land.master_land_id);
    updated.set(id, updated.has(id) || (master && master !== id) ? null : land);
  }
  const confirmedIds = ids.filter(id => updated.get(id));
  const drops = reply.land_op_drops || [];
  let consumed = 0;
  const seen = new Set();
  let valid = confirmedIds.length > 0;
  for (const drop of drops) {
    const id = Number(drop.land_id);
    const costs = drop.costs.filter(cost => Number(cost.id) === fertilizerId);
    if (!confirmedIds.includes(id) || seen.has(id) || costs.length !== 1) valid = false;
    seen.add(id);
    const seconds = Number(costs[0]?.count);
    if (!Number.isSafeInteger(seconds) || seconds < 0) valid = false;
    consumed += seconds;
  }
  const remaining = Number(reply.fertilizer);
  const known = Object.hasOwn(reply, 'fertilizer') && (!reply.balanceItemId || reply.balanceItemId === fertilizerId);
  return {
    count: confirmedIds.length, confirmedIds, requested: ids.length,
    updates: confirmedIds.map(id => updated.get(id)),
    consumedSec: valid && seen.size === confirmedIds.length && Number.isSafeInteger(consumed) ? consumed : null,
    remainingSec: known && Number.isSafeInteger(remaining) && remaining >= 0 ? remaining : null,
  };
}

function validTargets(targets) {
  return Array.isArray(targets) && targets.length > 0 && targets.length <= 256
    && targets.every(target => Number.isSafeInteger(target?.id) && target.id > 0
      && typeof target.identity === 'string' && target.identity.length > 0 && target.identity.length <= 128)
    && new Set(targets.map(t => t.id)).size === targets.length;
}

let busy = false;
async function manualFertilize(targets, fertilizerId) {
  if (busy || !validTargets(targets)) throw new Error('请刷新地块，避免重复施肥');
  const network = require('../utils/network');
  const ws = network.getWs();
  const owner = String(network.getUserState()?.gid);
  busy = true;
  try {
    const { lands } = await require('./farm-land-analyzer').getLandsDetail({ reportDeferral: true });
    if (!ws || ws !== network.getWs() || !network.isConnected() || owner !== String(network.getUserState()?.gid))
      throw new Error('游戏连接已变化，请重新确认');
    if (lands.some(land => land.status === 'harvestable' || (land.status === 'growing' && land.matureInSec <= 10)))
      throw new Error('请优先收获成熟或即将成熟的作物');
    for (const target of targets) {
      const matches = lands.filter(land => land.id === target.id);
      const land = matches[0];
      if (matches.length !== 1 || !land.unlocked || land.occupiedByMaster || land.status !== 'growing'
        || !(land.matureInSec > 10) || !(land.plantId > 0)
        || target.identity !== JSON.stringify([land.plantId, land.currentSeason ?? null, land.phaseStartTime ?? null]))
        throw new Error('目标地块或作物已变化，请刷新后重新确认');
    }
    const { updates, ...receipt } = await require('./farm-api').fertilizeBatch(targets.map(t => t.id), fertilizerId);
    const { count, requested } = receipt;
    if (count) require('./stats').recordOperation('fertilize', count);
    require('../utils/utils').log('施肥', '批量施肥已确认 ' + count + '/' + requested + ' 块地', {
      module: 'farm', event: '施肥', result: count ? 'ok' : 'unknown', count, fertilizerId,
    });
    return { ...receipt, success: count === requested };
  } finally { busy = false; }
}

module.exports = { decodeFertilizer, fertilizerReceipt, validTargets, manualFertilize };
