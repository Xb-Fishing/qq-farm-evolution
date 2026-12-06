'use strict';

const LINKED_HARVEST_GUARD_VERSION = 1;
const MAX_NOTICE_AGE_MS = 30_000;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const accountId = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const matchesUuid = value => typeof value === 'string' && UUID.test(value);
const gid = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const sameGid = (left, right) => gid(left) && String(left) === String(right);
const platformOf = value => String(value || 'qq').trim().toLowerCase();

function supportsLinkedHarvestGuard() {
  if (process.env.FARM_SESSION_BUSINESS !== '1') return true;
  try {
    return globalThis.__farmSessionBridge?.readFacts()?.game?.linkedHarvestGuardVersion === LINKED_HARVEST_GUARD_VERSION;
  } catch { return false; }
}

function permitsLinkedHarvest({ guard, service, method, body, account, gameGid, platform, types, store }) {
  if (service !== 'gamepb.plantpb.PlantService' || method !== 'Harvest'
      || !guard || !accountId(account) || !accountId(guard.smallId) || !sameGid(gameGid, guard.gameGid)) return false;

  const { role, smallId, mainId, linkId } = guard;
  const owner = role === 'owner';
  const visitor = role === 'visitor';
  const linked = accountId(mainId) && mainId !== smallId && matchesUuid(linkId);
  if ((!owner && !visitor) || (owner && account !== smallId) || (visitor && (account !== mainId || !linked))
      || (!linked && (mainId !== null || linkId !== null))) return false;

  const request = types.HarvestRequest.decode(body);
  const targetGid = visitor ? guard.smallGid : gameGid;
  if (!sameGid(targetGid, request.host_gid) || (visitor && sameGid(gameGid, targetGid))) return false;
  if (linked && (request.is_all !== false || !request.land_ids.length
      || !request.land_ids.every(gid) || new Set(request.land_ids.map(String)).size !== request.land_ids.length)) return false;

  const accounts = store.getAccounts().accounts;
  const small = accounts.find(row => String(row.id) === smallId);
  const main = linked ? accounts.find(row => String(row.id) === mainId) : null;
  const actor = owner ? small : main;
  if (!actor || actor.autoLogin === false || platformOf(actor.platform) !== platformOf(platform)) return false;
  if (linked && (!small || !main || typeof small.username !== 'string' || !small.username.trim()
      || small.username !== main.username || platformOf(small.platform) !== platformOf(main.platform))) return false;
  if (linked && owner && !sameGid(small.gid, gameGid)) return false;

  if (visitor) {
    if (small.autoLogin === false || !sameGid(small.gid, targetGid) || !sameGid(main.gid, gameGid)
        || !matchesUuid(guard.mainGeneration) || !matchesUuid(guard.smallGeneration)
        || main.sessionGeneration !== guard.mainGeneration || small.sessionGeneration !== guard.smallGeneration) return false;
    const config = store.getPersistedHarvestAutomation(mainId);
    if (config.automation.friend !== true || config.automation.friend_steal !== true
        || config.pauseRemainMs !== 0 || config.friendBlacklist.includes(Number(targetGid))) return false;
    const now = Date.now();
    if (!Number.isFinite(guard.at) || guard.at > now || now - guard.at > MAX_NOTICE_AGE_MS) return false;
  }

  // Read the binding after policy and identity checks, immediately before sending.
  const current = store.getHarvestLink(smallId);
  return current.mainAccountId === mainId && current.linkId === linkId;
}

function linkedHarvestSendError(input) {
  try { if (permitsLinkedHarvest(input)) return null; }
  catch { /* A failed authority read cannot authorize a Harvest write. */ }
  return Object.assign(new Error('联动收获的账号、设置或地块范围已变化'), {
    code: 'LOCAL_LINKED_HARVEST_REVOKED', isLocalRequestRejection: true,
  });
}

module.exports = { LINKED_HARVEST_GUARD_VERSION, supportsLinkedHarvestGuard, linkedHarvestSendError };
