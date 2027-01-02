
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  syncKnownFriendGidsFromRecentVisitorsOnce = require('./business-state').wrapBusinessFunction('services/friend-api.js:syncKnownFriendGidsFromRecentVisitorsOnce', syncKnownFriendGidsFromRecentVisitorsOnce);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  fetchQqFriendsByKnownGids = require('./business-state').wrapBusinessFunction('services/friend-api.js:fetchQqFriendsByKnownGids', fetchQqFriendsByKnownGids);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  fetchQqFriendsByLegacyMethod = require('./business-state').wrapBusinessFunction('services/friend-api.js:fetchQqFriendsByLegacyMethod', fetchQqFriendsByLegacyMethod);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getAllFriends = require('./business-state').wrapBusinessFunction('services/friend-api.js:getAllFriends', getAllFriends);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getAllFriendsObserved = require('./business-state').wrapBusinessFunction('services/friend-api.js:getAllFriendsObserved', getAllFriendsObserved);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getApplications = require('./business-state').wrapBusinessFunction('services/friend-api.js:getApplications', getApplications);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  acceptFriends = require('./business-state').wrapBusinessFunction('services/friend-api.js:acceptFriends', acceptFriends);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  delFriend = require('./business-state').wrapBusinessFunction('services/friend-api.js:delFriend', delFriend);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  batchGetBasicInfo = require('./business-state').wrapBusinessFunction('services/friend-api.js:batchGetBasicInfo', batchGetBasicInfo);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  briefGetBasicInfo = require('./business-state').wrapBusinessFunction('services/friend-api.js:briefGetBasicInfo', briefGetBasicInfo);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  enterFriendFarm = require('./business-state').wrapBusinessFunction('services/friend-api.js:enterFriendFarm', enterFriendFarm);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  leaveFriendFarm = require('./business-state').wrapBusinessFunction('services/friend-api.js:leaveFriendFarm', leaveFriendFarm);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkCanOperateRemote = require('./business-state').wrapBusinessFunction('services/friend-api.js:checkCanOperateRemote', checkCanOperateRemote);
}
const protobuf = require('protobufjs/minimal');
const { parentPort } = require('node:worker_threads');
const { CONFIG } = require('../config/config');
const {
  getKnownFriendGids,
  applyConfigSnapshot,
  getFriendBlacklist,
  removeFriendFromCache,
} = require('../models/store');
const { sendMsgAsync, getUserState, getWs, isConnected } = require('../utils/network');
const { decimalOf } = require('./item-amounts');
const { types } = require('../utils/proto');
const { toLong, toNum, log, logWarn, randomDelay } = require('../utils/utils');
const { getInteractRecords } = require('./interact');
const {
    getGovernedRejectionInfo,
    getGovernedWarnLifecycleSeq,
    noteGovernedWarn,
} = require('./governed-warn-aggregation');

// ===== Constants =====
const { QQ_FRIEND_LIST_BATCH_SIZE, AUTO_BATCHES_PER_TURN, nextRosterPageAt, extractReplyFriends, readGameFriendsBatch } = require('./friend-roster-pages');
let farmSummaryScan;
let farmScanGeneration = 0;
// Transient hints are rebuilt by a successful social read. Keep the session capsule unchanged.
let travelFriendRoster;
function resetFarmSummaryScan() {
  farmSummaryScan = undefined;
  farmScanGeneration++;
}
function getNextFarmSummaryPageAt() { return farmSummaryScan?.nextAt || 0; }
const INVALID_KNOWN_FRIEND_GID_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours

// ===== Dog names mapping =====
const DOG_NAMES = {
  '90001': '田园犬',
  '90002': '牧羊犬',
  '90003': '斑点狗',
  '90011': '柯基',
  '90021': '护主犬',
};

// ===== State =====
let hasInitializedFromVisitors = false;
const invalidKnownFriendGidCooldownUntil = new Map();

// ===== Dog Name =====
function getDogName(dogId) {
  return DOG_NAMES[toNum(dogId)] || '';
}

// ===== Protobuf helpers =====

/**
 * Check if a buffer is mostly printable UTF-8 text (>= 85% printable).
 * Used to decide whether to treat bytes as a nested protobuf or as a string.
 */
function isMostlyPrintableUtf8(buf) {
  if (!buf || buf.length === 0) return false;
  const text = Buffer.from(buf).toString('utf8');
  if (!text) return false;
  let printableCount = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    // TAB(9), LF(10), CR(13), or printable (32-126)
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 126)) {
      printableCount++;
    }
  }
  return printableCount / text.length >= 0.85;
}

/**
 * Decode raw protobuf bytes into an array of {no, wire, value/length/fields} objects.
 * Recursively decodes nested messages up to `maxDepth` (default 2).
 */
function decodeProtoFields(rawBytes, depth = 0, maxDepth = 2) {
  const reader = protobuf.Reader.create(Buffer.from(rawBytes || []));
  const fields = [];
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    const fieldNo = tag >>> 3;
    const wireType = tag & 0x7;
    const entry = { no: fieldNo, wire: wireType };

    if (wireType === 0) {
      // Varint
      const val = reader.uint64();
      entry.value = Number(val.toString());
    } else if (wireType === 1) {
      // Fixed64
      entry.value = String(reader.fixed64());
    } else if (wireType === 2) {
      // Length-delimited (bytes / string / nested message)
      const bytes = reader.bytes();
      entry.length = bytes.length;
      if (isMostlyPrintableUtf8(bytes)) {
        entry.text = Buffer.from(bytes).toString('utf8');
      } else if (depth < maxDepth) {
        try {
          const nested = decodeProtoFields(bytes, depth + 1, maxDepth);
          if (nested.length > 0) {
            entry.fields = nested;
          }
        } catch {
          // Ignore nested decode errors
        }
      }
    } else if (wireType === 5) {
      // Fixed32
      entry.value = reader.fixed32();
    } else {
      reader.skipType(wireType);
      continue;
    }
    fields.push(entry);
  }
  return fields;
}

/**
 * Recursively collect all varint (wireType === 0) integer values from decoded fields.
 */
function collectVarints(decodedFields, result = []) {
  for (const field of Array.isArray(decodedFields) ? decodedFields : []) {
    if (field && field.wire === 0 && Number.isFinite(field.value)) {
      result.push(Math.max(0, Math.floor(field.value)));
    }
    if (field && Array.isArray(field.fields)) {
      collectVarints(field.fields, result);
    }
  }
  return result;
}

/**
 * Parse the brief_dog_info protobuf bytes from VisitEnterReply.
 * Returns { dogId, numbers, rawLen, fields } or null.
 */
function parseBriefDogInfoBytes(bytes) {
  if (!bytes || bytes.length === 0) return null;
  let fields = [];
  try {
    fields = decodeProtoFields(bytes);
  } catch {
    fields = [];
  }
  const varints = collectVarints(fields).filter(v => v > 0);
  const dogId = varints.find(id => Object.hasOwn(DOG_NAMES, id)) || 0;
  return {
    dogId,
    numbers: varints.slice(-3),   // last 3 varints
    rawLen: bytes.length,
    fields,
  };
}

/**
 * Extract dog info from VisitEnter reply raw bytes.
 * Looks for field number 3, wire type 2 (length-delimited).
 */
function extractVisitEnterBriefDogInfo(rawBytes) {
  if (!rawBytes || rawBytes.length === 0) return null;
  const reader = protobuf.Reader.create(Buffer.from(rawBytes));
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    const fieldNo = tag >>> 3;
    const wireType = tag & 0x7;
    if (fieldNo === 3 && wireType === 2) {
      const bytes = reader.bytes();
      return parseBriefDogInfoBytes(bytes);
    }
    reader.skipType(wireType);
  }
  return null;
}

// ===== IPC to master process =====
function postToMaster(msg) {
  try {
    if (process.send) {
      process.send(msg);
      return true;
    }
    if (parentPort && typeof parentPort.postMessage === 'function') {
      parentPort.postMessage(msg);
      return true;
    }
  } catch {
    // Ignore IPC errors
  }
  return false;
}

// ===== Invalid known friend GID cooldown management =====

/** Remove expired cooldown entries. */
function pruneInvalidKnownFriendGidCooldown(now = Date.now()) {
  for (const [gid, until] of invalidKnownFriendGidCooldownUntil.entries()) {
    if (!gid || until <= now) {
      invalidKnownFriendGidCooldownUntil.delete(gid);
    }
  }
}

/** Clear invalid marks for specific GIDs. */
function clearInvalidKnownFriendGidMarks(gids) {
  for (const gid of normalizeFriendGids(gids)) {
    invalidKnownFriendGidCooldownUntil.delete(gid);
  }
}

/** Mark a friend GID as invalid with a cooldown period. */
function markKnownFriendGidInvalid(gid, now = Date.now()) {
  const numericGid = toNum(gid);
  if (!numericGid) return;
  invalidKnownFriendGidCooldownUntil.set(numericGid, now + INVALID_KNOWN_FRIEND_GID_COOLDOWN_MS);
  restaurantRemovalSeq = rosterReqSeq;
  restaurantOrigins.get(rosterSnapshot)?.eligible.delete(numericGid);
  if (travelFriendRoster && travelFriendRoster.accountId === process.env.FARM_ACCOUNT_ID)
    travelFriendRoster.gids = travelFriendRoster.gids.filter(id => id !== numericGid);
}

/** Get the set of currently invalid GIDs (prune first). */
function getInvalidKnownFriendGidSet(now = Date.now()) {
  pruneInvalidKnownFriendGidCooldown(now);
  return new Set(invalidKnownFriendGidCooldownUntil.keys());
}

/** Normalize an array of GIDs: convert to numbers, remove zeros and duplicates. */
function normalizeFriendGids(rawGids) {
  const result = [];
  for (const raw of Array.isArray(rawGids) ? rawGids : []) {
    const num = toNum(raw);
    if (num <= 0) continue;
    if (result.includes(num)) continue;
    result.push(num);
  }
  return result;
}

/** Deduplicate friend list by GID, keeping first occurrence. */
function dedupeFriendsByGid(friends) {
  const result = [];
  const seen = new Set();
  for (const friend of Array.isArray(friends) ? friends : []) {
    const gid = toNum(friend && friend.gid);
    if (gid <= 0 || seen.has(gid)) continue;
    seen.add(gid);
    result.push(friend);
  }
  return result;
}

/** Wrap deduplicated friends into a reply-shaped object. */
function buildFriendReply(friends) {
  const deduped = dedupeFriendsByGid(friends);
  return { game_friends: deduped, gameFriends: deduped };
}

/** Sync known friend GIDs into config and notify master process. */
function syncKnownFriendGidsFromFriends(friends) {
  const newGids = normalizeFriendGids(
    (Array.isArray(friends) ? friends : []).map(f => f && f.gid)
  );
  if (newGids.length === 0) return [];

  clearInvalidKnownFriendGidMarks(newGids);

  const currentGids = normalizeFriendGids(getKnownFriendGids());
  const mergedGids = normalizeFriendGids([...currentGids, ...newGids]);

  // No change
  if (mergedGids.length === currentGids.length &&
      mergedGids.every((gid, i) => gid === currentGids[i])) {
    return mergedGids;
  }

  // Persist (non-blocking via IPC)
  applyConfigSnapshot({ knownFriendGids: mergedGids }, { persist: false });
  const synced = postToMaster({ type: 'known_friend_gids_sync', gids: mergedGids });

  if (!synced) {
    // Fallback to immediate persistence
    applyConfigSnapshot({ knownFriendGids: mergedGids }, { persist: true });
  }
  return mergedGids;
}

/**
 * Get known QQ friend GIDs, excluding invalid and blacklisted ones.
 */
function travelRosterOrigin() {
  const game = globalThis.__farmSessionBridge?.readFacts()?.game;
  return { connection: game ? game.connectionEpoch : getWs?.(), login: game?.loginEpoch };
}

function getEffectiveKnownQqFriendGids() {
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const self = toNum(getUserState?.()?.gid);
  if (travelFriendRoster) {
    const { connection, login } = travelRosterOrigin();
    if (connection !== travelFriendRoster.connection || login !== travelFriendRoster.login
      || travelFriendRoster.accountId !== accountId || travelFriendRoster.self !== self) travelFriendRoster = undefined;
  }
  const travelGids = CONFIG.platform === 'qq' ? travelFriendRoster?.gids || [] : [];
  const invalidSet = getInvalidKnownFriendGidSet();
  const blacklist = new Set(getFriendBlacklist(accountId));
  return normalizeFriendGids([...getKnownFriendGids(accountId), ...travelGids]).filter(
    gid => gid !== self && !invalidSet.has(gid) && !blacklist.has(gid)
  );
}

function rememberTravelFriendGids(accountId, gids) {
  const self = toNum(getUserState?.()?.gid);
  if (CONFIG.platform !== 'qq' || !accountId || accountId !== process.env.FARM_ACCOUNT_ID || !self) return;
  const blacklist = new Set(getFriendBlacklist(accountId));
  const invalid = getInvalidKnownFriendGidSet();
  travelFriendRoster = { ...travelRosterOrigin(), accountId, self,
    gids: normalizeFriendGids(gids).filter(gid => Number.isSafeInteger(gid)
      && gid !== self && !blacklist.has(gid) && !invalid.has(gid)) };
}

/**
 * On first login, seed known friend GIDs from recent visitor records.
 * Only runs once per session.
 */
async function syncKnownFriendGidsFromRecentVisitorsOnce(obs = null) {
  if (hasInitializedFromVisitors) return getEffectiveKnownQqFriendGids();

  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const existingGids = normalizeFriendGids(getKnownFriendGids(accountId));

  // If we already have known GIDs, skip visitor seeding
  if (existingGids.length > 0 || getEffectiveKnownQqFriendGids().length > 0) {
    hasInitializedFromVisitors = true;
    return getEffectiveKnownQqFriendGids();
  }

  // Visitor bootstrap can consume one full RPC timeout and its 500 ms spacing.
  // A bounded roster request can still use the direct friend endpoints.
  if (obs?.requestTimeout && obs.requestTimeout(21_000) < 21_000) return getEffectiveKnownQqFriendGids();
  try {
    log('好友', '首次登录，尝试从访客记录获取好友GID...', {
      module: 'friend',
      event: '首次获取好友GID',
    });

    const interactRecords = await getInteractRecords();
    if (obs && obs.generation !== farmScanGeneration) return getEffectiveKnownQqFriendGids();
    const invalidSet = getInvalidKnownFriendGidSet(Date.now());
    const visitorGids = normalizeFriendGids(
      (Array.isArray(interactRecords) ? interactRecords : [])
        .map(r => r && r.visitorGid)
    ).filter(gid => !invalidSet.has(gid));

    hasInitializedFromVisitors = true;

    if (visitorGids.length === 0) {
      log('好友', '访客记录为空，无法获取好友GID', {
        module: 'friend',
        event: '首次获取好友GID',
        result: 'empty',
      });
      return getEffectiveKnownQqFriendGids();
    }

    const mergedGids = normalizeFriendGids([...visitorGids]);
    if (mergedGids.length > 0) {
      applyConfigSnapshot({ knownFriendGids: mergedGids }, {
        persist: false,
        accountId,
      });

      const synced = postToMaster({
        type: 'known_friend_gids_sync',
        gids: mergedGids,
      });

      if (!synced) {
        applyConfigSnapshot({ knownFriendGids: mergedGids }, {
          persist: true,
          accountId,
        });
      }

      log('好友', `首次登录从访客获取 ${mergedGids.length} 个好友GID`, {
        module: 'friend',
        event: '首次获取好友GID',
        result: 'ok',
        count: mergedGids.length,
      });
    }

    return getEffectiveKnownQqFriendGids();
  } catch (err) {
    hasInitializedFromVisitors = true;
    // 访客初始化吞错前先记录本次复合读取的结构化拒绝（不影响返回值）。
    if (obs) obs.noteError(err);
    logWarn('好友', `首次获取好友GID失败: ${err.message}`, {
      module: 'friend',
      event: '首次获取好友GID',
      result: 'error',
    });
    return getEffectiveKnownQqFriendGids();
  }
}

// ===== Friend management APIs =====

/** Remove a known friend GID and mark it as invalid. */
function removeKnownFriendGid(gid, friendName, reason = '') {
  const numericGid = toNum(gid);
  if (!numericGid) return false;

  const currentGids = normalizeFriendGids(getKnownFriendGids());
  const filteredGids = currentGids.filter(g => g !== numericGid);
  markKnownFriendGidInvalid(numericGid);

  if (filteredGids.length !== currentGids.length) {
    applyConfigSnapshot({ knownFriendGids: filteredGids }, { persist: false });
  }

  const synced = postToMaster({
    type: 'known_friend_gid_remove',
    gid: numericGid,
    friendName: friendName || `GID:${numericGid}`,
    reason: String(reason || ''),
  });

  if (!synced && filteredGids.length !== currentGids.length) {
    applyConfigSnapshot({ knownFriendGids: filteredGids }, { persist: true });
  }

  logWarn('好友', `检测到失效好友 GID，已自动移除: ${friendName || `GID:${numericGid}`}`, {
    module: 'friend',
    event: '检测失效好友GID',
    result: 'auto_removed',
    friendName: friendName || `GID:${numericGid}`,
    friendGid: numericGid,
    reason: String(reason || ''),
  });

  return true;
}

/** Check if the error indicates the user is banned from entering the farm. */
function isEnterFarmBannedError(err) {
  const msg = String((err && err.message) || err || '');
  if (!msg) return false;
  return msg.includes('1002003');
}

/** Extract the RPC error code from an error message. */
function parseRpcErrorCode(err) {
  const msg = String((err && err.message) || err || '');
  const match = msg.match(/code=(\d+)/i);
  return match ? Number.parseInt(match[1], 10) || 0 : 0;
}

/** Check if the error is a transient network error (retryable). */
function isTransientNetworkError(err) {
  const msg = String((err && err.message) || err || '');
  if (!msg) return false;
  return [
    '连接未打开',
    '请求超时',
    '请求已中断',
    '连接关闭',
    '连接已在加密途中关闭',
    'worker exited',
  ].some(keyword => msg.includes(keyword));
}

/** Check if the error is due to an invalid friend relationship. */
function isInvalidFriendAccessError(err) {
  const msg = String((err && err.message) || err || '');
  if (!msg || isEnterFarmBannedError(err) || isTransientNetworkError(err)) return false;

  const lower = msg.toLowerCase();
  const matched = ['无效', '不存在', '删除', '关系', 'not found', 'invalid', 'not friend', 'friend']
    .some(kw => lower.includes(kw.toLowerCase()));

  return matched && parseRpcErrorCode(err) > 0;
}

/** Add a friend to the blacklist via IPC to master process. */
function addFriendToBlacklist(gid, friendName, reason = '') {
  const numericGid = toNum(gid);
  if (!numericGid) return false;

  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const blacklist = getFriendBlacklist(accountId);
  const list = Array.isArray(blacklist) ? blacklist : [];
  if (list.includes(numericGid)) return false;

  const synced = postToMaster({
    type: 'friend_blacklist_add',
    gid: numericGid,
    friendName: friendName || `GID:${numericGid}`,
    reason: String(reason || ''),
  });
  if (!synced) return false;

  logWarn('好友', `检测到封禁好友，已自动加入黑名单: ${friendName || `GID:${numericGid}`}`, {
    module: 'friend',
    event: '加黑名单',
    result: 'auto_blocked',
    friendName: friendName || `GID:${numericGid}`,
    friendGid: numericGid,
    reason: String(reason || ''),
  });
  return true;
}

/** Handle errors encountered while entering a friend's farm. */
function handleFriendEnterError(gid, friendName, error) {
  const numericGid = toNum(gid);
  const name = String(friendName || '').trim() || `GID:${numericGid}`;
  const errMsg = String((error && error.message) || error || '');

  if (isEnterFarmBannedError(error)) {
    addFriendToBlacklist(numericGid, name, errMsg);
    return { handled: true, kind: 'blacklist' };
  }

  if (isInvalidFriendAccessError(error)) {
    removeKnownFriendGid(numericGid, name, errMsg);
    return { handled: true, kind: 'invalid_removed' };
  }

  return { handled: false, kind: 'error' };
}

// ===== QQ friend APIs =====

// ===== 复合读取独立观测（2026-10-13 预算自旋收口）=====
// 每次 getAllFriends 建立一次性观测闭包：只记录本次复合调用是否遇到
// 结构化预算拒绝、是否部分结果（QQ 分批有批次被吞错）、内部逻辑尝试
// 次数，并在唯一出口（成功/失败/编码前失败）恰好报告一次。分片结果
// 另带续查时刻，只有整份名册核实后才带 completeGids。观察回调异常
// 不影响业务结果。治理拒绝只认 network.js 构造的结构化标记，
// 不做文案匹配。
function createFriendReadObservation(requestTimeout, paged) {
  const rebuiltErrors = new WeakSet();
  const state = {
    attempts: 0,              // 内部逻辑读取尝试（分批/兜底/直连各计一次）
    governedRejection: false, // 本次复合调用遇到过结构化预算拒绝
    governedReasons: new Set(),
    ordinaryFailure: false,
    partial: false,           // QQ 分批有批次被吞错（结果可能遗漏目标）
    originSeq: getGovernedWarnLifecycleSeq(), // 发起时的警告聚合代次
    reported: false,
  };
  return {
    state,
    requestTimeout, paged, generation: farmScanGeneration,
    noteTry() { state.attempts += 1; },
    markGoverned(err) {
      const info = getGovernedRejectionInfo(err);
      if (info) {
        state.governedRejection = true;
        state.governedReasons.add(info.reason);
      }
      return info;
    },
    noteError(err) {
      const info = this.markGoverned(err);
      if (!info) state.ordinaryFailure = true;
      return info;
    },
    rebuiltError(err) {
      rebuiltErrors.add(err);
      return err;
    },
    noteExitError(err) {
      if (err && typeof err === 'object' && rebuiltErrors.has(err)) return;
      this.noteError(err);
    },
    markPartial() { state.partial = true; },
    finish(ok, observer) {
      if (typeof observer !== 'function' || state.reported) return;
      state.reported = true;
      try {
        observer({
          ok,
          governedRejection: state.governedRejection,
          governedReasons: [...state.governedReasons],
          ordinaryFailure: state.ordinaryFailure,
          partial: state.partial,
          attempts: state.attempts,
          ...(state.sharded && { sharded: true, nextPageAt: getNextFarmSummaryPageAt(),
            completeGids: state.membersSeq === latestSuccessfulSeq ? state.members?.map(row => toNum(row.gid)) : undefined }),
        });
      } catch { /* 观察回调异常不影响业务结果 */ }
    },
  };
}

/** QQ 分批 catch 的治理拦截警告聚合接线（固定入口之一）。 */
function wireGovernedBatchWarn(obs, err) {
  const info = obs ? obs.noteError(err) : getGovernedRejectionInfo(err);
  if (!info) return false; // 非治理错误：保留原 logWarn
  const outcome = noteGovernedWarn('qq_batch', info.reason, {
    seq: obs ? obs.state.originSeq : getGovernedWarnLifecycleSeq(),
  });
  return outcome.handled; // 聚合已处理（含旧代次静默）时不再逐条落盘
}

/** Fetch QQ friends by batch-requesting known GIDs via GetGameFriends. */
async function fetchQqFriendsByKnownGids(obs = null) {
  if (!types.GetGameFriendsRequest || !types.GetAllFriendsReply) {
    throw new Error('GetGameFriends 接口类型未加载');
  }

  let gids = getEffectiveKnownQqFriendGids();
  let scan;
  let eligible;
  if (obs?.paged && (farmSummaryScan || gids.length > QQ_FRIEND_LIST_BATCH_SIZE)) {
    if (!farmSummaryScan) {
      farmSummaryScan = { gids, offset: 0, nextAt: 0, members: [], missing: false, seq: obs.state.reqSeq };
      if (obs.restaurantOrigin) restaurantOrigins.set(farmSummaryScan, obs.restaurantOrigin);
    }
    scan = farmSummaryScan;
    // A page after a reconnect cannot vouch for membership on preceding pages.
    if (!sameRestaurantOrigin(restaurantOrigins.get(scan), obs.restaurantOrigin)) restaurantOrigins.delete(scan);
    eligible = new Set(gids);
    gids = scan.gids;
    obs.state.sharded = true;
    if (scan.nextAt > Date.now()) {
      obs.markPartial();
      return [];
    }
  }
  const start = scan?.offset || 0;
  const end = scan ? Math.min(gids.length, start + AUTO_BATCHES_PER_TURN * QQ_FRIEND_LIST_BATCH_SIZE) : gids.length;
  const allFriends = [];
  for (let i = start; i < end; i += QQ_FRIEND_LIST_BATCH_SIZE) {
    if (obs && obs.generation !== farmScanGeneration) break;
    const timeout = obs?.requestTimeout?.();
    const next = Math.min(i + QQ_FRIEND_LIST_BATCH_SIZE, gids.length);
    const page = gids.slice(i, next);
    const batch = scan ? page.filter(gid => eligible.has(gid)) : page;
    if (!batch.length) { scan.offset = next; continue; }
    if (scan && scan !== farmSummaryScan) break;
    try {
      obs?.noteTry();
      const reply = await readGameFriendsBatch(types, sendMsgAsync, batch, { timeout });
      const rows = scan || obs?.rosterOnly ? reply.filter(row => batch.includes(toNum(row.gid))) : reply;
      allFriends.push(...rows);
      // Only membership survives a turn. Relative maturity times and current
      // availability must be consumed once, at their original observation.
      if (scan) for (const { gid, name, remark, level } of rows) scan.members.push({ gid, name, remark, level });
    } catch (err) {
      if (!wireGovernedBatchWarn(obs, err)) {
        logWarn('好友', `QQ 新好友接口分批请求失败(${i + 1}-${i + batch.length}/${gids.length}): ${err.message}`, {
          module: 'friend', event: '好友列表接口', result: 'error', method: 'GetGameFriends', batchSize: batch.length,
        });
      }
      obs?.markPartial();
      if (getGovernedRejectionInfo(err)) {
        if (scan) scan.nextAt = Math.max(Number(err.governedRetryAt) || 0, nextRosterPageAt(Date.now()));
        if (!obs?.paged || !allFriends.length) throw err;
        break;
      }
      if (scan && err.isServerBusinessError && /method.*(?:not found|not support)|unimplemented|未实现|不支持.*接口/i.test(err.message)) {
        farmSummaryScan = undefined;
        obs.state.sharded = false;
        return []; // This gateway lacks the per-GID method. Use its full enumeration API.
      }
      if (scan) scan.missing = true;
    }
    if (scan) scan.offset = next;
    if (i + QQ_FRIEND_LIST_BATCH_SIZE < end) await randomDelay(500, 1500);
  }

  if (scan) {
    obs.markPartial(); // Even the final slice only carries its own fresh rows.
    if (scan !== farmSummaryScan) return [];
    if (!sameRestaurantOrigin(restaurantOrigins.get(scan))) restaurantOrigins.delete(scan);
    if (scan.offset === gids.length) {
      if (!scan.missing) {
        obs.state.members = dedupeFriendsByGid(scan.members.filter(row => eligible.has(toNum(row.gid))));
        obs.state.membersSeq = scan.seq;
        obs.restaurantOrigin = restaurantOrigins.get(scan);
      }
      farmSummaryScan = undefined;
    } else if (!obs.state.governedRejection) scan.nextAt = nextRosterPageAt(Date.now());
  }
  return dedupeFriendsByGid(allFriends);
}

/** Fetch QQ friends via legacy methods: SyncAll first, then GetAll as fallback. */
async function fetchQqFriendsByLegacyMethod(obs = null) {
  const errors = [];

  // Try SyncAll
  const syncTimeout = obs?.requestTimeout?.();
  try {
    const SyncAllReq = types.SyncAllRequest || types.SyncAllFriendsRequest;
    const SyncAllRep = types.SyncAllReply || types.SyncAllFriendsReply;
    if (!SyncAllReq || !SyncAllRep) throw new Error('SyncAll 接口类型未加载');

    const payload = SyncAllReq.encode(SyncAllReq.create({ open_ids: [] })).finish();
    if (obs) obs.noteTry();
    const { body } = await sendMsgAsync(
      'gamepb.friendpb.FriendService',
      'SyncAll',
      payload,
      syncTimeout
    );
    return extractReplyFriends(SyncAllRep.decode(body));
  } catch (err) {
    // 错误以 ' | ' 重组后会丢失结构化标记：先在本次复合读取的观测里记录。
    if (obs?.noteError(err)) throw err;
    errors.push(`SyncAll: ${err.message}`);
  }

  // Fallback: GetAll
  const getAllTimeout = obs?.requestTimeout?.();
  try {
    if (!types.GetAllFriendsRequest || !types.GetAllFriendsReply) {
      throw new Error('GetAll 接口类型未加载');
    }
    const payload = types.GetAllFriendsRequest.encode(
      types.GetAllFriendsRequest.create({})
    ).finish();
    if (obs) obs.noteTry();
    const { body } = await sendMsgAsync(
      'gamepb.friendpb.FriendService',
      'GetAll',
      payload,
      getAllTimeout
    );
    return extractReplyFriends(types.GetAllFriendsReply.decode(body));
  } catch (err) {
    if (obs) obs.noteError(err);
    errors.push(`GetAll: ${err.message}`);
  }

  const err = new Error(errors.join(' | '));
  throw obs ? obs.rebuiltError(err) : err;
}

// ===== 好友名册只读快照（2026-09-26 全好友观察层消费）=====
// 只在 getAllFriends 真实成功出口记录：{ gids, at }。失败路径不写快照，
// 调用方可据此区分"上次真实成功时的名单"与"本次拉取失败"（旧快照保留，
// at 不变）；空数组 = 权威空表（好友删净）。不改变任何 RPC 与调用语义，
// 不给其它路径加缓存。
let rosterSnapshot = null;

// Only a real read in this login may authorize a restaurant visit. Keep the
// proof off both the checkpoint and the shared farm/ranch snapshot.
let restaurantOrigins = new WeakMap();
let restaurantRemovalSeq = 0;
const RESTAURANT_ROSTER_TTL = 15 * 60 * 1000;

function restaurantOrigin() {
  try {
    const account = process.env.FARM_ACCOUNT_ID;
    const bridge = globalThis.__farmSessionBridge;
    const game = bridge?.readFacts()?.game;
    if ((bridge || process.env.FARM_SESSION_BUSINESS === '1') && (game?.connected !== true || game.terminal
      || !Number.isSafeInteger(game.connectionEpoch) || game.connectionEpoch <= 0
      || !Number.isSafeInteger(game.loginEpoch) || game.loginEpoch <= 0)) return null;
    const state = getUserState?.();
    const self = Number(decimalOf(state?.gid));
    if (game?.userState && Number(decimalOf(game.userState.gid)) !== self) return null;
    const connection = game ? game.connectionEpoch : getWs?.();
    if (!account || !Number.isSafeInteger(self) || self <= 0 || !connection || (!game && isConnected?.() !== true)) return null;
    // Normal mode creates a socket per login. Modern logins also replace loginScene.
    return { account, self, connection, login: game ? game.loginEpoch : state.loginScene,
      bridge, platform: CONFIG.platform, generation: restaurantOrigins, at: Date.now() };
  } catch { return null; } // Unavailable session facts must not interrupt ordinary roster reads.
}

function sameRestaurantOrigin(origin, current = restaurantOrigin()) {
  return origin && current && origin.generation === current.generation && origin.bridge === current.bridge
    && origin.account === current.account && origin.self === current.self && origin.platform === current.platform
    && origin.connection === current.connection && origin.login === current.login
    && current.at >= origin.at && current.at - origin.at <= RESTAURANT_ROSTER_TTL;
}

function getRestaurantRosterSnapshot() {
  const snapshot = rosterSnapshot;
  const proof = restaurantOrigins.get(snapshot);
  if (!proof) return null;
  const current = restaurantOrigin();
  if (!sameRestaurantOrigin(proof.origin, current) || snapshot.at !== proof.at || current.at < snapshot.at) {
    restaurantOrigins.delete(snapshot);
    return null;
  }
  const invalid = getInvalidKnownFriendGidSet(current.at);
  const gids = snapshot.gids.filter(id => proof.eligible.has(id) && !invalid.has(id));
  const select = rows => Object.fromEntries(gids.filter(id => Object.hasOwn(rows, id)).map(id => [id, rows[id]]));
  return { gids, at: snapshot.at, names: select(snapshot.names),
    ...(snapshot.ranchSummaries && { ranchSummaries: select(snapshot.ranchSummaries) }),
    ...(snapshot.ranchExcluded && { ranchExcluded: [] }) };
}

let ranchRosterListener;
const removalListeners = new Set();

function onFriendRemoved(listener) {
  removalListeners.add(listener);
  return () => removalListeners.delete(listener);
}

// 单调请求序号：并发 getAllFriends 共享同一快照，慢的旧请求成功回包
// 不得覆盖更新请求的成功结果（如删好友后新请求拿到空表、旧请求的全表
// 迟到会把已删好友写回）。只和"最新已成功发布序号"比较：更新的请求
// 失败不消耗序号——旧请求随后合法成功仍可发布，不被失败的新请求挡住。
let rosterReqSeq = 0;
let latestSuccessfulSeq = 0;

/** 从 getAllFriends 成功回包提取名册快照（导出仅供测试直接验证归一化）。
 * 快照附带 names（gid -> 昵称，remark 优先于 name），并惰性喂入
 * friend-activity 的运行时名册（零新增请求；惰性 require 防初始化循环）。
 * reqSeq 省略时视为最新请求（测试直调用）。小于最新成功序号的迟到回包
 * 直接丢弃。 */
function recordRosterReply(reply, reqSeq, origin) {
  const seq = reqSeq === undefined ? rosterReqSeq : reqSeq;
  if (seq < latestSuccessfulSeq) return rosterSnapshot;
  latestSuccessfulSeq = seq;
  const friends = Array.isArray(reply) ? reply : extractReplyFriends(reply);
  const names = {};
  const ranchSummaries = {};
  const ranchExcluded = [];
  try {
    const { noteFriendName, noteRosterLogin } = require('./friend-activity');
    const now = Date.now();
    for (const friend of friends) {
      const gid = toNum(friend && friend.gid);
      if (!gid) continue;
      noteRosterLogin(gid, friend.last_login, now);
      const name = String((friend && (friend.remark || friend.name)) || '').trim();
      if (!name) continue;
      names[gid] = name.slice(0, 60);
      noteFriendName(gid, name);
    }
  } catch { /* 名字缺失不影响名册快照 */ }
  for (const friend of friends) {
    const gid = toNum(friend?.gid);
    if (toNum(friend?.level) === 1 && (friend.name === '小小农夫' || friend.remark === '小小农夫')) ranchExcluded.push(gid);
    const summary = require('./ranch-patrol').ranchSummary(friend?.big_farm_status);
    if (gid && summary) ranchSummaries[gid] = summary;
  }
  rosterSnapshot = {
    gids: normalizeFriendGids(friends.map(f => f && f.gid)).sort((a, b) => a - b),
    names,
    at: Date.now(),
    ...(Object.keys(ranchSummaries).length && { ranchSummaries }),
    ...(ranchExcluded.length && { ranchExcluded }),
  };
  // A GID invalidated during a read must not be revived by a delayed QQ batch.
  if (origin && seq > restaurantRemovalSeq && sameRestaurantOrigin(origin)) {
    const excluded = new Set([origin.self, ...ranchExcluded]);
    const eligible = new Set(friends.map(row => Number(decimalOf(row?.gid)))
      .filter(id => Number.isSafeInteger(id) && id > 0 && !excluded.has(id)));
    restaurantOrigins.set(rosterSnapshot, { origin, at: rosterSnapshot.at, eligible });
  }
  try { ranchRosterListener?.(rosterSnapshot); } catch { /* Ranch scheduling cannot invalidate the farm roster. */ }
  return rosterSnapshot;
}

// A confirmed deletion is stronger evidence than a missing row in a partial scan.
// Retain the original observation time so unrelated ranch hints cannot gain a new lifetime.
function forgetRemovedFriend(gid, accountId) {
  resetFarmSummaryScan();
  latestSuccessfulSeq = ++rosterReqSeq;
  if (rosterSnapshot) {
    const next = { ...rosterSnapshot, gids: rosterSnapshot.gids.filter(id => id !== gid) };
    for (const key of ['names', 'ranchSummaries']) {
      if (!next[key]) continue;
      next[key] = { ...next[key] };
      delete next[key][gid];
    }
    if (next.ranchExcluded) next.ranchExcluded = next.ranchExcluded.filter(id => id !== gid);
    const proof = restaurantOrigins.get(rosterSnapshot);
    if (proof) {
      proof.eligible.delete(gid);
      restaurantOrigins.set(next, proof);
    }
    rosterSnapshot = next;
  }
  if (CONFIG.platform === 'qq') {
    markKnownFriendGidInvalid(gid);
    const known = normalizeFriendGids(getKnownFriendGids(accountId));
    if (known.includes(gid)) {
      applyConfigSnapshot({ knownFriendGids: known.filter(id => id !== gid) }, { accountId, persist: false });
      postToMaster({ type: 'known_friend_gid_remove', gid, reason: '删除好友' });
    }
  }
  for (const listener of removalListeners) {
    try { listener(gid); }
    catch { logWarn('好友', '好友已删除，关联缓存将在下次更新时核对', { module: 'friend', event: '删除好友缓存' }); }
  }
}

function getRosterSnapshot() {
  return rosterSnapshot;
}

/**
 * Get all friends. For QQ platform, try GetGameFriends first (with known GIDs),
 * then fall back to legacy methods. For WeChat, use GetAll directly.
 * 可选 observer 提供本次复合读取的独立观测，恰好报告一次
 * { ok, governedRejection, governedReasons, ordinaryFailure, partial, attempts }。
 * 可选 requestTimeout 在每批及备用请求前检查调用方期限。
 * 回调异常不影响业务。
 * 自动调度传入 paged 后，每次只消费一段新摘要；手动读取会要求整表。
 */
async function getAllFriends(_forceRefresh = false, observer = null, requestTimeout, { paged = false, syncQQ = false, isCurrent, rosterOnly = false } = {}) {
  const reqSeq = ++rosterReqSeq; // 本请求序号；仅成功出口可发布快照
  const obs = createFriendReadObservation(requestTimeout, paged);
  obs.state.reqSeq = reqSeq;
  obs.rosterOnly = rosterOnly;
  obs.restaurantOrigin = restaurantOrigin();
  let ok = false;
  try {
    const reply = syncQQ && !paged && CONFIG.platform === 'qq'
      ? await syncQqPanelRoster(reqSeq, obs, isCurrent)
      : await getAllFriendsObserved(reqSeq, obs);
    if ((!obs.state.partial && reqSeq === latestSuccessfulSeq) || (obs.state.members && obs.state.membersSeq === latestSuccessfulSeq)) {
      try {
        const self = toNum(getUserState?.()?.gid);
        const realFriends = (obs.state.members || extractReplyFriends(reply)).filter(friend => friend && toNum(friend.gid) !== self
          && !(toNum(friend.level) === 1 && (friend.name === '小小农夫' || friend.remark === '小小农夫')));
        const count = normalizeFriendGids(realFriends.map(friend => friend.gid)).length;
        require('./request-governor').setRosterSize?.(count);
      } catch { /* Existing resident hosts may not support roster-based budgets yet. */ }
    }
    ok = true;
    return reply;
  } catch (err) {
    // 兜底：直达出口的原始错误（微信直连/编码前守卫）在此补记结构化标记；
    // 错误对象原样抛出，文案与类型不变。
    obs.noteExitError(err);
    throw err;
  } finally {
    obs.finish(ok, observer);
  }
}

// Only an explicit panel sync may expand a nonempty QQ list. Background
// summaries, post-removal refreshes and ordinary cache reads stay GID-only.
async function syncQqPanelRoster(reqSeq, obs, isCurrent) {
  const accountId = process.env.FARM_ACCOUNT_ID;
  const self = toNum(getUserState()?.gid);
  const origin = travelRosterOrigin();
  const deadline = Date.now() + 100_000;
  const known = getEffectiveKnownQqFriendGids();
  function check() {
    if (Date.now() >= deadline) throw new Error('同步好友超时，请稍后刷新');
    const current = travelRosterOrigin();
    if (!accountId || process.env.FARM_ACCOUNT_ID !== accountId || !self || self !== toNum(getUserState()?.gid)
      || CONFIG.platform !== 'qq' || obs.generation !== farmScanGeneration || reqSeq < latestSuccessfulSeq
      || origin.connection !== current.connection || origin.login !== current.login || isCurrent?.() === false)
      throw new Error('好友名单或连接已变化，请重新同步');
  }
  const friends = await require('./friend-roster-pages').readQqPanelRoster({
    types, known, check, self, accountId, invalid: getInvalidKnownFriendGidSet,
    async send(...args) {
      check();
      obs.noteTry();
      const result = await sendMsgAsync(...args);
      check();
      return result;
    },
  });
  check();
  // The owning panel process rechecks the account and saved list before persisting.
  recordRosterReply(friends, reqSeq, obs.restaurantOrigin);
  return buildFriendReply(friends);
}

async function getAllFriendsObserved(reqSeq, obs) {
  const isQQ = CONFIG.platform === 'qq';

  if (isQQ) {
    // Restaurant refreshes may verify existing friends, never discover new ones.
    if (obs.rosterOnly) {
      if (!getEffectiveKnownQqFriendGids().length) { obs.markPartial(); return buildFriendReply([]); }
    } else await syncKnownFriendGidsFromRecentVisitorsOnce(obs);

    if (obs.generation !== farmScanGeneration) { obs.markPartial(); return buildFriendReply([]); }
    // Try new API first
    const knownFriends = await fetchQqFriendsByKnownGids(obs);
    obs.requestTimeout?.();
    if (obs.generation !== farmScanGeneration) { obs.markPartial(); return buildFriendReply([]); }
    const { members, sharded, governedRejection, partial } = obs.state;
    if (obs.rosterOnly) {
      if (members) recordRosterReply(members, obs.state.membersSeq, obs.restaurantOrigin);
      else if (!partial) recordRosterReply(knownFriends, reqSeq, obs.restaurantOrigin);
      return buildFriendReply(knownFriends);
    }
    if (members?.length) recordRosterReply(members, obs.state.membersSeq, obs.restaurantOrigin);
    if (knownFriends.length || governedRejection || (sharded && !members) || members?.length) {
      syncKnownFriendGidsFromFriends(knownFriends);
      if (!partial) recordRosterReply(knownFriends, reqSeq, obs.restaurantOrigin);
      return buildFriendReply(knownFriends);
    }

    // Fallback to legacy methods
    try {
      const fallbackFriends = dedupeFriendsByGid(await fetchQqFriendsByLegacyMethod(obs));
      if (obs.generation !== farmScanGeneration) { obs.markPartial(); return buildFriendReply([]); }
      obs.requestTimeout?.();
      if (fallbackFriends.length > 0) {
        syncKnownFriendGidsFromFriends(fallbackFriends);
      } else if (getEffectiveKnownQqFriendGids().length === 0) {
        logWarn('好友',
          'QQ 好友列表为空；若近期接口已切到 GetGameFriends，请先在好友页维护已知好友 GID 列表',
          {
            module: 'friend',
            event: '好友列表接口',
            result: 'empty',
          }
        );
      }
      obs.state.partial = false;
      obs.state.members = fallbackFriends;
      obs.state.membersSeq = reqSeq;
      recordRosterReply(fallbackFriends, reqSeq, obs.restaurantOrigin);
      return buildFriendReply(fallbackFriends);
    } catch (err) {
      obs.requestTimeout?.();
      if (getEffectiveKnownQqFriendGids().length === 0) {
        throw obs.rebuiltError(new Error(
          `QQ 好友列表获取失败，请先在好友页维护已知好友 GID 列表。${err.message}`
        ));
      }
      throw err;
    }
  }

  // WeChat platform: direct GetAll
  // 类型守卫对齐 QQ 路径：协议加载未完成时在编码前明确失败，
  // 不留 TypeError、不发上游请求（2026-09-18 启动竞态根因之一）。
  if (!types.GetAllFriendsRequest || !types.GetAllFriendsReply) {
    throw new Error('GetAll 接口类型未加载');
  }
  const payload = types.GetAllFriendsRequest.encode(
    types.GetAllFriendsRequest.create({})
  ).finish();
  obs.noteTry();
  const { body } = await sendMsgAsync(
    'gamepb.friendpb.FriendService',
    'GetAll',
    payload,
    obs.requestTimeout?.()
  );
  obs.requestTimeout?.();
  if (obs.generation !== farmScanGeneration) { obs.markPartial(); return buildFriendReply([]); }
  const reply = types.GetAllFriendsReply.decode(body);
  recordRosterReply(reply, reqSeq, obs.restaurantOrigin);
  return reply;
}

/** Get pending friend applications. */
async function getApplications() {
  const payload = types.GetApplicationsRequest.encode(
    types.GetApplicationsRequest.create({})
  ).finish();
  const { body } = await sendMsgAsync(
    'gamepb.friendpb.FriendService',
    'GetApplications',
    payload
  );
  return types.GetApplicationsReply.decode(body);
}

/** Accept friend requests by GID list. */
async function acceptFriends(gids) {
  const payload = types.AcceptFriendsRequest.encode(
    types.AcceptFriendsRequest.create({
      friend_gids: gids.map(g => toLong(g)),
    })
  ).finish();
  const { body } = await sendMsgAsync(
    'gamepb.friendpb.FriendService',
    'AcceptFriends',
    payload
  );
  return types.AcceptFriendsReply.decode(body);
}

/** Delete a friend by GID. */
async function delFriend(gid) {
  const numericGid = toNum(gid);
  if (!Number.isSafeInteger(numericGid) || numericGid <= 0) throw new Error('无效的好友 GID');

  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const payload = types.DelFriendRequest.encode(
    types.DelFriendRequest.create({ friend_gid: toLong(numericGid) })
  ).finish();
  const { body } = await sendMsgAsync(
    'gamepb.friendpb.FriendService',
    'DelFriend',
    payload
  );
  const reply = types.DelFriendReply.decode(body);

  if (accountId === (process.env.FARM_ACCOUNT_ID || '')) forgetRemovedFriend(numericGid, accountId);
  if (accountId) removeFriendFromCache(accountId, numericGid);

  log('好友', `已删除好友 GID: ${numericGid}`, {
    module: 'friend',
    event: '删除好友',
    result: 'ok',
    friendGid: numericGid,
  });
  return reply;
}

/** Enter a friend's farm. Visit reason = 2 (general visit). */
/**
 * 批量查询用户基础信息（在线感知 trigger）：不进农场、不留访客痕迹，
 * 一次覆盖全部重点好友。回包 BasicInfo.last_online 在线时不下发、
 * 离线时=离线时刻——出现/消失的边沿即上线/下线事件。
 */
async function batchGetBasicInfo(gids) {
  const idList = [...new Set((Array.isArray(gids) ? gids : []).map(toNum).filter(Boolean))];
  if (idList.length === 0) return [];
  const payload = types.BatchBasicInfoRequest.encode(
    types.BatchBasicInfoRequest.create({ gids: idList.map(id => toLong(id)) })
  ).finish();
  const { body } = await sendMsgAsync(
    'gamepb.userpb.UserService',
    'BatchGetBasicInfo',
    payload
  );
  const reply = types.BatchBasicInfoReply.decode(body);
  return Array.isArray(reply.users) ? reply.users : [];
}

/**
 * 单查询用户基础信息（在线感知 trigger 的单 gid 变体）：请求 {1: gid}，
 * 回包 field 1 = BasicInfo（含 last_online）。批量版在 wx 端回空包时用它。
 */
async function briefGetBasicInfo(gid) {
  const id = toNum(gid);
  if (!id) return null;
  const payload = types.VisitLeaveRequest.encode(
    types.VisitLeaveRequest.create({ host_gid: toLong(id) })
  ).finish();
  const { body } = await sendMsgAsync(
    'gamepb.userpb.UserService',
    'GetBriefInfo',
    payload
  );
  return types.BasicInfo.decode(body);
}

async function enterFriendFarm(gid, current) {
  const payload = types.VisitEnterRequest.encode(
    types.VisitEnterRequest.create({ host_gid: toLong(gid), reason: 2 })
  ).finish();
  const { body } = await sendMsgAsync(
    'gamepb.visitpb.VisitService',
    'Enter',
    payload
  );
  if (current && !current()) throw new Error('好友操作账号或连接已变化');
  const reply = types.VisitEnterReply.decode(body);
  // 旧回复可能没有农场主资料；明确冲突的土地不可用于观察、选地或写入。
  const owner = reply.basic?.gid;
  if (toNum(owner) && String(owner) !== String(toLong(gid))) {
    await leaveFriendFarm(gid);
    throw new Error('进入的农场与请求目标不一致');
  }
  // Manual visits and automated visits observe the same server response. Consume its edge once.
  try {
    reply.__friendPresence = require('./friend-activity').noteEnterPresence(gid, reply);
  } catch { /* An observation failure must still allow the caller to finish and leave the farm. */ }

  // Extract dog info (try both parsed field and raw bytes)
  const dogInfo = parseBriefDogInfoBytes(reply.brief_dog_info) ||
                  extractVisitEnterBriefDogInfo(body);
  if (dogInfo) {
    reply.__briefDogInfo = dogInfo;
  }

  // 自回声识别基线（2026-09-26）：Enter 回包是"已经发生的完整土地语义"，
  // 作为后续写操作差异比较的写前基线。不改请求/回包语义，纯内存登记。
  if (Array.isArray(reply.lands) && reply.lands.length > 0) {
    try {
      require('./friend-self-echo').recordLandsBaseline(toNum(gid), reply.lands);
    } catch { /* 基线登记失败不影响进场 */ }
  }

  return reply;
}

/** Leave a friend's farm. */
async function leaveFriendFarm(gid) {
  const payload = types.VisitLeaveRequest.encode(
    types.VisitLeaveRequest.create({ host_gid: toLong(gid) })
  ).finish();
  try {
    await sendMsgAsync('gamepb.visitpb.VisitService', 'Leave', payload);
  } catch {
    // Ignore leave errors
  }
}

// ===== CheckCanOperate 预检查失败诊断（2026-09-28）=====
// 巡查证据：某账号的 CheckCanOperate 曾单段巡查内连续 12 次失败并连带
// 触发降速；旧实现吞掉错误详情，业务拒绝/传输失败已不可分辨，catch 后
// 静默放行使预检查失败完全不可见。
// 诊断保持有界、不新增重试/治理豁免。已证实的服务端业务失败兼容放行，
// 传输/预算/代次失败停止本次写推进，返回deferred交还既有调度。字段仅限
// 固定事件名、错误类别（business=服务端业务
// 错误 / transport=传输类错误）、操作号、可严格解析为十进制整数的服务端
// 业务码（缺失或非严格十进制整数记 unknown）；错误原文、账号/好友身份与
// 请求回包内容一律不落。诊断记录器自身抛错也只静默吞掉——绝不把原本的
// 兜底返回变成 Promise 拒绝。
const { strictServerBusinessError } = require('./operation-error-meta');
const PRECHECK_FAILURE_EVENT = 'friend_precheck_failure';
const MAX_PRECHECK_FAILURE_SIGNATURES = 16;
const MAX_PRECHECK_FAILURE_LOGS = 32;
const precheckFailureSignatures = new Set();
let precheckFailureLogCount = 0;

/** 服务端业务错误带 isServerBusinessError 标记（见 network.js），其余归传输类。 */
function classifyPrecheckFailure(err) {
  if (err && err.isServerBusinessError === true) {
    // 只认严格十进制整数：number 或全数字字符串。toNum 的宽松转换会把
    // "0x10"/"1e2" 一类非十进制整数字符串转成数值记下，这里必须归 unknown。
    const raw = err.serverErrorCode;
    const parsed = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    return {
      category: 'business',
      code: typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0
        ? parsed
        : 'unknown',
    };
  }
  return { category: 'transport', code: 'unknown' };
}

/** 同一签名只记一次；签名表与日志总量各有固定上限，防未知错误码风暴。
 *  自身绝不抛错：诊断故障不得把 checkCanOperateRemote 的兜底返回变成拒绝。 */
function recordPrecheckFailure(operationId, err, inconclusive = false) {
  try {
    const info = classifyPrecheckFailure(err);
    const signature = `${inconclusive ? 'inconclusive' : info.category}|${info.code}|${toNum(operationId)}`;
    if (precheckFailureSignatures.has(signature)) return;
    if (precheckFailureSignatures.size >= MAX_PRECHECK_FAILURE_SIGNATURES) return;
    if (precheckFailureLogCount >= MAX_PRECHECK_FAILURE_LOGS) return;
    precheckFailureSignatures.add(signature);
    precheckFailureLogCount += 1;
    log('好友',
      inconclusive ? `好友资格查询未返回结果（1000020，操作 ${toNum(operationId)}），以实际操作回执为准`
        : `CheckCanOperate 预检查失败: category=${info.category} code=${info.code} operationId=${toNum(operationId)}`,
      {
        module: 'friend',
        event: inconclusive ? '好友资格查询' : PRECHECK_FAILURE_EVENT,
        category: info.category,
        serverCode: info.code,
        operationId: toNum(operationId),
      });
  } catch {
    // 诊断写入失败：静默吞掉，保持原有兜底语义。
  }
}

/** Check whether we can perform a remote operation on a friend's farm. */
async function checkCanOperateRemote(gid, operationId, { requireConfirmation = false } = {}) {
  // 除草、除虫、浇水和采摘仅兼容已确认的查询无结果码 1000020。
  const operation = toNum(operationId);
  const help = [10005, 10006, 10007].includes(operation);
  const needsReply = help || operation === 10008;
  if (!types.CheckCanOperateRequest || !types.CheckCanOperateReply) {
    if (requireConfirmation || needsReply) return { canOperate: false, canStealNum: 0, deferred: true };
    return { canOperate: true, canStealNum: 0 };
  }

  try {
    const payload = types.CheckCanOperateRequest.encode(
      types.CheckCanOperateRequest.create({
        host_gid: toLong(gid),
        operation_id: toLong(operationId),
      })
    ).finish();
    const { body } = await sendMsgAsync(
      'gamepb.plantpb.PlantService',
      'CheckCanOperate',
      payload
    );
    const reply = types.CheckCanOperateReply.decode(body);
    const canStealNum = toNum(reply.can_steal_num);
    // Proto3 reads an omitted bool as false. Retain its presence for diagnostics
    // only. Neither omission nor a zero steal count grants permission to help.
    if (help && (!Object.hasOwn(reply, 'can_operate') || typeof reply.can_operate !== 'boolean')) {
      return { canOperate: false, canStealNum, missingPermission: true };
    }
    if (reply.can_operate && operation === 10008 && (!Number.isSafeInteger(canStealNum) || canStealNum < 0)) {
      return { canOperate: false, canStealNum: 0, deferred: true };
    }
    return { canOperate: !!reply.can_operate, canStealNum };
  } catch (err) {
    const businessError = strictServerBusinessError(err);
    const inconclusive = businessError?.code === 1000020;
    recordPrecheckFailure(operationId, err, inconclusive);
    if (requireConfirmation) return { canOperate: false, canStealNum: 0, deferred: true };
    if (inconclusive) {
      return { canOperate: true, canStealNum: 0, inconclusiveOperationId: toNum(operationId) };
    }
    if (businessError && !needsReply) return { canOperate: true, canStealNum: 0 };
    // An unconfirmed precheck is not permission to write. Keep the visit due
    // for a fresh read through the existing scheduler, never replay here.
    return { canOperate: false, canStealNum: 0, deferred: true };
  }
}

// ===== Quiet hours =====

/** Parse a "HH:MM" time string to total minutes. Returns null if invalid. */
function parseTimeToMinutes(timeStr) {
  const match = String(timeStr || '').match(/^(\d{1,2}):(\d{1,2})$/);
  if (!match) return null;
  const h = Number.parseInt(match[1], 10);
  const m = Number.parseInt(match[2], 10);
  if (Number.isNaN(h) || Number.isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/** Daily quiet shares the same Beijing clock as automatic dispatch. */
function inFriendQuietHours(now = new Date(Date.now())) {
  const { getFriendQuietHours } = require('../models/store');
  const { getDailyQuietRemainMs } = require('../utils/pause-until');
  return getDailyQuietRemainMs(getFriendQuietHours(), now.getTime()) > 0;
}

/** Clear all cooldown marks for invalid friend GIDs. */
function clearAllInvalidKnownFriendGidCooldown() {
  invalidKnownFriendGidCooldownUntil.clear();
}

// ===== Exports =====
module.exports = {
  QQ_FRIEND_LIST_BATCH_SIZE,
  batchGetBasicInfo,
  briefGetBasicInfo,
  DOG_NAMES,
  getDogName,
  postToMaster,
  normalizeFriendGids,
  extractReplyFriends,
  dedupeFriendsByGid,
  buildFriendReply,
  syncKnownFriendGidsFromFriends,
  getEffectiveKnownQqFriendGids,
  isEnterFarmBannedError,
  parseRpcErrorCode,
  isTransientNetworkError,
  isInvalidFriendAccessError,
  addFriendToBlacklist,
  handleFriendEnterError,
  removeKnownFriendGid,
  parseTimeToMinutes,
  inFriendQuietHours,
  getAllFriends,
  getRosterSnapshot, getRestaurantRosterSnapshot, getNextFarmSummaryPageAt, resetFarmSummaryScan, onFriendRemoved,
  setRanchRosterListener: listener => { ranchRosterListener = listener; },
  recordRosterReply,
  rememberTravelFriendGids,
  getApplications,
  acceptFriends,
  delFriend,
  enterFriendFarm,
  leaveFriendFarm,
  checkCanOperateRemote,
  classifyPrecheckFailure,
  parseBriefDogInfoBytes,
  extractVisitEnterBriefDogInfo,
  clearAllInvalidKnownFriendGidCooldown,
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState, restoreContainer } = require('./business-state');
  registerDataState('services/friend-api.js', () => ({ hasInitializedFromVisitors, invalidKnownFriendGidCooldownUntil, farmSummaryScan, farmScanGeneration, rosterSnapshot, rosterReqSeq, latestSuccessfulSeq, precheckFailureSignatures, precheckFailureLogCount }), value => {
      hasInitializedFromVisitors = value.hasInitializedFromVisitors;
      restoreContainer(invalidKnownFriendGidCooldownUntil, value.invalidKnownFriendGidCooldownUntil);
      farmSummaryScan = value.farmSummaryScan;
      farmScanGeneration = value.farmScanGeneration || 0;
      rosterSnapshot = value.rosterSnapshot;
      rosterReqSeq = value.rosterReqSeq;
      latestSuccessfulSeq = value.latestSuccessfulSeq;
      restoreContainer(precheckFailureSignatures, value.precheckFailureSignatures);
      precheckFailureLogCount = value.precheckFailureLogCount;
      travelFriendRoster = undefined;
      restaurantOrigins = new WeakMap();
      restaurantRemovalSeq = 0;
  }, { });
}
