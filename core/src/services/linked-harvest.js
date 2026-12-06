'use strict';

// One worker owns one farm. The main account's game GID comes from its live
// session, never from a user-editable account profile or a notification sender.
const { isCurrentWorker, getWorker } = require('../runtime/linked-account-worker');
const RETRY_MS = 30_000;
const positiveId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const fresh = msg => Number.isFinite(msg?.at) && Date.now() >= msg.at && Date.now() - msg.at <= RETRY_MS;
const readLink = id => require('../models/store').getHarvestLink(id);

// Identify the current season of a crop from the server's phase start time.
// Without a cycle stamp, a delayed notice must never target a replacement crop.
function cropStamp(plant) {
  const began = plant?.phases?.[0]?.begin_time;
  if (!positiveId(plant?.id) || !positiveId(began)) return '';
  return [String(plant.id), String(plant.season || 0), String(began)].join('/');
}

function isCurrentLink(smallId, mainId, linkId) {
  if (!smallId || !mainId || !linkId) return false;
  try {
    const link = readLink(smallId);
    return link.linkId === linkId && link.mainAccountId === String(mainId);
  } catch { return false; }
}

// The manager supplies the source account from its existing worker binding.
function relayLinkedHarvest(sourceId, msg, workers) {
  if (!fresh(msg) || !positiveId(msg.smallGid)) return;
  const ready = msg.type === 'linked_harvest_ready';
  if (!ready && msg.type !== 'linked_harvest_actor') return;
  const smallId = String(ready ? sourceId : msg.smallId);
  const mainId = String(ready ? msg.mainId : sourceId);
  if (!isCurrentLink(smallId, mainId, msg.linkId)) return;
  const targetId = ready ? mainId : smallId;
  const accounts = require('../models/store').getAccounts().accounts;
  const source = getWorker(workers, sourceId);
  const target = getWorker(workers, targetId);
  const bound = id => accounts.find(row => String(row.id) === String(id));
  if (!isCurrentWorker(source, bound(sourceId)) || !isCurrentWorker(target, bound(targetId))
    || msg.at < source.startedAt || msg.sourceEpoch !== (source.sessionFacts?.business?.epoch || '')) return;
  const liveGid = source.status?.status?.gid || source.sessionFacts?.game?.userState?.gid;
  if (!positiveId(liveGid) || String(liveGid) !== String(ready ? msg.smallGid : msg.mainGid)) return;
  target.process.send({ ...msg, smallId, mainId, targetEpoch: target.sessionFacts?.business?.epoch || '',
    mainGeneration: bound(mainId).sessionGeneration || '', smallGeneration: bound(smallId).sessionGeneration || '' });
}

function currentDelivery(msg) {
  if (msg.targetEpoch !== (process.env.FARM_SESSION_EPOCH || '') || !fresh(msg)) return false;
  const rows = require('../models/store').getAccounts().accounts;
  return [[msg.mainId, msg.mainGeneration], [msg.smallId, msg.smallGeneration]].every(([id, generation]) =>
    rows.some(row => String(row.id) === id && row.autoLogin !== false && (row.sessionGeneration || '') === generation));
}

function actorFile(accountId) {
  const key = require('node:crypto').createHash('sha256').update(String(accountId)).digest('hex');
  return require('../config/runtime-paths').getDataFile(`linked-harvest/${key}.json`);
}

function createLinkedHarvest({ getLink = readLink, now = () => Date.now() } = {}) {
  let actor = null;
  let sendNotice = null;
  let lastWait = '';
  const retryAt = new Map();
  const notices = new Map();
  function noteReady(msg, enabled, log) {
    const nowMs = now();
    for (const [link, entry] of notices) if (nowMs - entry.at > 300_000) notices.delete(link);
    const signature = JSON.stringify([msg.landIds, !!enabled]);
    if (notices.get(msg.linkId)?.signature === signature) return;
    notices.set(msg.linkId, { signature, at: nowMs });
    log('账号联动', `小号 #${msg.smallId} 有 ${msg.landIds.length} 块成熟土地${enabled ? '，已通知好友巡查' : '，请开启好友巡查和自动偷菜或前往游戏偷取'}`,
      { module: 'friend', event: '小号成熟提醒', landIds: msg.landIds });
  }
  function acceptActor(accountId, ownGid, msg) {
    if (!currentDelivery(msg) || msg.smallId !== accountId || String(msg.smallGid) !== String(ownGid)
      || !positiveId(msg.mainGid) || String(msg.mainGid) === String(ownGid)) return;
    const link = getLink(accountId);
    if (link.linkId === msg.linkId && link.mainAccountId === msg.mainId) {
      const certificate = { linkId: link.linkId, ownGid: String(ownGid), mainGid: String(msg.mainGid) };
      if (actor?.linkId !== certificate.linkId || actor.ownGid !== certificate.ownGid || actor.mainGid !== certificate.mainGid) {
        require('./json-db').writeJsonFileAtomic(actorFile(accountId), certificate);
      }
      actor = certificate;
    }
  }
  async function select(accountId, ownGid, landIds, getLands, isMature, log) {
    const first = getLink(accountId);
    if (!first.mainAccountId) {
      retryAt.clear(); actor = null; lastWait = '';
      return { ids: landIds, linked: false };
    }
    const ids = [...new Set(landIds.map(Number).filter(positiveId))];
    const due = ids.filter(id => !(retryAt.get(id) > now()));
    if (!due.length) return { ids: [], linked: true };
    // Reserve before awaiting the read, including failures and concurrent callers.
    for (const id of due) retryAt.set(id, now() + RETRY_MS);
    const snapshot = await getLands();
    const current = getLink(accountId);
    if (current.linkId !== first.linkId || current.mainAccountId !== first.mainAccountId) {
      return { ids: [], linked: true };
    }
    if (!actor || actor.linkId !== current.linkId) {
      actor = require('./json-db').readJsonFile(actorFile(accountId), () => null);
    }
    const lands = new Map((snapshot?.lands || []).map(row => [Number(row.id), row]));
    const allowed = [], waiting = [], crops = {};
    for (const id of due) {
      const plant = lands.get(id)?.plant;
      if (!plant || !isMature(plant)) continue;
      const stamp = cropStamp(plant);
      if (stamp) crops[id] = stamp;
      if (stamp && actor && actor.linkId === current.linkId && actor.ownGid === String(ownGid)
        && positiveId(actor.mainGid) && plant.stealers?.some(gid => String(gid) === actor.mainGid)) {
        allowed.push(id);
      } else waiting.push(id);
    }
    if (waiting.length && positiveId(ownGid)) {
      const key = JSON.stringify([current.linkId, waiting.map(id => [id, crops[id]])]);
      if (key !== lastWait) {
        log('账号联动', `等待大号偷取 ${waiting.length} 块成熟土地`, { event: '联动收菜', result: 'waiting', landIds: waiting });
        lastWait = key;
      }
      sendNotice?.({ type: 'linked_harvest_ready', mainId: current.mainAccountId, linkId: current.linkId,
        at: now(), sourceEpoch: process.env.FARM_SESSION_EPOCH || '', smallGid: Number(ownGid), landIds: waiting, crops });
    } else lastWait = '';
    return { ids: allowed, linked: true, linkId: current.linkId, mainAccountId: current.mainAccountId, crops };
  }
  return { select, acceptActor, retryAt: id => retryAt.get(Number(id)) || 0,
    clearConfirmed: ids => ids.forEach(id => retryAt.delete(id)),
    noteReady, notify: message => sendNotice?.(message), bind: sender => { sendNotice = sender; } };
}

module.exports = { cropStamp, linkedHarvest: createLinkedHarvest(), createLinkedHarvest, relayLinkedHarvest, isCurrentLink, currentDelivery };
