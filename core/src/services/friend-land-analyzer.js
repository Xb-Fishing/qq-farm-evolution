
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getFriendDogInfo = require('./business-state').wrapBusinessFunction('services/friend-land-analyzer.js:getFriendDogInfo', getFriendDogInfo);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  batchGetFriendDogInfo = require('./business-state').wrapBusinessFunction('services/friend-land-analyzer.js:batchGetFriendDogInfo', batchGetFriendDogInfo);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getFriendsList = require('./business-state').wrapBusinessFunction('services/friend-land-analyzer.js:getFriendsList', getFriendsList);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  fetchFriendsListOnce = require('./business-state').wrapBusinessFunction('services/friend-land-analyzer.js:fetchFriendsListOnce', fetchFriendsListOnce);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  fetchFriendsDogInfo = require('./business-state').wrapBusinessFunction('services/friend-land-analyzer.js:fetchFriendsDogInfo', fetchFriendsDogInfo);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getFriendLandsDetail = require('./business-state').wrapBusinessFunction('services/friend-land-analyzer.js:getFriendLandsDetail', getFriendLandsDetail);
}
const { CONFIG, PlantPhase, PHASE_NAMES } = require('../config/config');
const {
  getPlantName,
  getKnownPlantName,
  getItemById,
  getPlantByIdOrSeedId,
  getPlantGrowTime,
  getSeedImageBySeedId,
  isSeedItem,
  getMutantDisplayPlantId,
  getMutantPlantImageByPhase,
  getMutantEffectsByIds,
} = require('../config/gameConfig');
const {
  toNum,
  toTimeSec,
  getServerTimeSec,
  log,
  logWarn,
  randomDelay,
  sleep,
} = require('../utils/utils');
const { getUserState, getWs, networkEvents } = require('../utils/network');
const {
  getPlantBlacklist,
  getStealDelaySeconds,
  getFriendBlacklist,
  readFriendDogInfoCache,
  writeFriendDogInfoCache,
} = require('../models/store');
const {
  enterFriendFarm,
  leaveFriendFarm,
  onFriendRemoved,
  syncKnownFriendGidsFromFriends,
  getDogName,
  handleFriendEnterError,
} = require('./friend-api');
const {
  getCurrentPhase,
  buildLandMap,
  getDisplayLandContext,
  isOccupiedSlaveLand,
  getQixiDewStatus,
} = require('./farm-land-analyzer');
const { inspectFriendLands, getFriendRipeSnapshot } = require('./fertilizer-watch');
const { alreadyHarvested } = require('./friend-harvest-evidence');

const GOLDEN_BUG_ITEM_ID = 301101;
const GOLDEN_BUG_SOCIAL_TYPE = 2;

// ===== Analyze friend lands =====

/**
 * Analyze a friend's lands and classify them into actionable categories.
 * Returns actionable ordinary-farm and golden-bug land groups.
 */
function analyzeFriendLands(lands, myGid, friendName = '', options = {}) {
  const { plantBlacklist = null } = options;
  const delay = options.automaticSteal ? getStealDelaySeconds(options.accountId) : 0;
  const serverNow = delay ? getServerTimeSec() : 0;
  const result = {
    stealable: [],
    stealableInfo: [],
    needWater: [],
    needWeed: [],
    needBug: [],
    canPutWeed: [],
    canPutBug: [],
    canPutGoldenBug: [],
  };

  const landMap = buildLandMap(lands);

  for (const land of lands) {
    const landId = toNum(land.id);

    // Skip slave lands in merged planting
    if (isOccupiedSlaveLand(land, landMap)) continue;

    const plant = land.plant;
    if (!plant || !plant.phases || plant.phases.length === 0) continue;

    const rawPlantId = toNum(plant.id);
    const plantConfig = getPlantByIdOrSeedId(rawPlantId);
    const canonicalPlantId = toNum(plantConfig?.id) || rawPlantId;
    const currentPhase = getCurrentPhase(
      plant.phases,
      false,
      `[${friendName}]土地#${landId}`,
      canonicalPlantId
    );
    if (!currentPhase) continue;

    const phase = currentPhase.phase;
    const socialItems = Array.isArray(plant.social_items) ? plant.social_items : [];
    const alreadyHasGoldenBug = socialItems.some(item => (
      toNum(item && item.item_id) === GOLDEN_BUG_ITEM_ID &&
      toNum(item && item.type) === GOLDEN_BUG_SOCIAL_TYPE
    ));

    if (phase !== PlantPhase.MATURE && phase !== PlantPhase.DEAD && !alreadyHasGoldenBug) {
      result.canPutGoldenBug.push(landId);
    }

    // Mature & stealable
    if (phase === PlantPhase.MATURE) {
      if (plant.stealable && !alreadyHarvested(plant, myGid, options.hostGid, landId)) {
        const plantId = canonicalPlantId;
        const plantName = getKnownPlantName(plantId)
          || String(plant.name || '').trim()
          || String(getItemById(rawPlantId)?.name || '').replace(/种子$/, '').trim()
          || getPlantName(plantId);
        const plantInfo = plantConfig;
        const seedId = toNum(plantInfo?.seed_id)
          || toNum(plant.seed_id)
          || (isSeedItem(rawPlantId) ? rawPlantId : 0);

        // Respect plant blacklist
        if (plantBlacklist && seedId > 0 && plantBlacklist.includes(seedId)) continue;

        if (delay > 0) {
          const matureAt = toTimeSec(currentPhase.begin_time);
          if (!(matureAt > 0)) continue;
          const remaining = matureAt + delay - serverNow;
          if (remaining > 0) {
            const due = Date.now() + remaining * 1000;
            result.nextStealAt = Math.min(result.nextStealAt ?? due, due);
            continue;
          }
        }
        result.stealable.push(landId);
        result.stealableInfo.push({ landId, plantId, name: plantName });
      }
      continue;
    }

    // Dead — skip
    if (phase === PlantPhase.DEAD) continue;

    // Dry / weeds / insects
    if (toNum(plant.dry_num) > 0) result.needWater.push(landId);
    if (plant.weed_owners && plant.weed_owners.length > 0) result.needWeed.push(landId);
    if (plant.insect_owners && plant.insect_owners.length > 0) result.needBug.push(landId);

    // Can put weed / bug (limit: max 2 owners, and we haven't put one yet)
    if (phase !== PlantPhase.MATURE) {
      const weedOwners = plant.weed_owners || [];
      const bugOwners = plant.insect_owners || [];
      const alreadyPutWeed = weedOwners.some(owner => toNum(owner) === myGid);
      const alreadyPutBug = bugOwners.some(owner => toNum(owner) === myGid);

      if (weedOwners.length < 2 && !alreadyPutWeed) result.canPutWeed.push(landId);
      if (bugOwners.length < 2 && !alreadyPutBug) result.canPutBug.push(landId);
    }
  }

  return result;
}

// ===== Dog info =====

/**
 * Get a single friend's dog information by entering and leaving their farm.
 */
async function getFriendDogInfo(gid, friendName = '') {
  const numericGid = toNum(gid);
  const generation = friendsListGeneration;
  const defaultResult = { dogId: 0, dogName: '无狗' };
  if (!numericGid) return defaultResult;

  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const blacklist = new Set(getFriendBlacklist(accountId));
  if (blacklist.has(numericGid)) {
    return { dogId: 0, dogName: '无狗', blacklisted: true };
  }

  try {
    const enterReply = await enterFriendFarm(numericGid);
    try {
      if (generation === friendsListGeneration && Array.isArray(enterReply.lands)) {
        inspectFriendLands(numericGid, friendName, enterReply.lands);
      }
    } finally {
      await leaveFriendFarm(numericGid);
    }

    const dogInfo = enterReply.__briefDogInfo;
    if (dogInfo && dogInfo.dogId > 0) {
      const dogId = toNum(dogInfo.dogId);
      const dogName = getDogName(dogId);
      return { dogId, dogName: dogName || '无狗' };
    }

    return { dogId: 0, dogName: '无狗' };
  } catch (err) {
    if (generation !== friendsListGeneration) return defaultResult;
    const handled = handleFriendEnterError(numericGid, friendName, err);
    if (handled.handled && handled.kind === 'blacklist') {
      return { dogId: 0, dogName: '无狗', blacklisted: true };
    }
    logWarn('好友', `获取好友 ${numericGid} 狗信息失败: ${err.message}`, {
      module: 'friend',
      event: '获取好友狗信息',
      result: 'error',
      friendGid: numericGid,
      error: err.message,
    });
    return { dogId: 0, dogName: '无狗' };
  }
}

/**
 * Batch get dog info for multiple friends.
 * Returns: { map: Map<gid, dogInfo>, failCount, blacklistCount }
 */
async function batchGetFriendDogInfo(friends, isCurrent = () => true) {
  const dogMap = new Map();
  const friendList = Array.isArray(friends) ? friends : [];
  let noDogCount = 0;
  let blacklistCount = 0;
  const BATCH_LOG_INTERVAL = 30;
  const BATCH_SLEEP_MS = 1000;
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const blacklist = new Set(getFriendBlacklist(accountId));

  // Normalize entries
  const entries = friendList
    .map(entry => {
      if (typeof entry === 'object' && entry !== null) {
        return { gid: toNum(entry.gid), name: entry.name || `GID:${toNum(entry.gid)}` };
      }
      return { gid: toNum(entry), name: `GID:${toNum(entry)}` };
    })
    .filter(e => e.gid > 0);

  log('好友', `batchGetFriendDogInfo 开始: 共 ${entries.length} 个好友`, {
    module: 'friend',
    event: 'batchGetFriendDogInfo',
    step: 'start',
    count: entries.length,
  });

  for (let i = 0; i < entries.length; i++) {
    if (!isCurrent()) break;
    const entry = entries[i];
    const gid = entry.gid;

    if (blacklist.has(gid)) {
      blacklistCount++;
      dogMap.set(gid, { dogId: 0, dogName: '无狗', blacklisted: true });
      continue;
    }

    const dogInfo = await getFriendDogInfo(gid, entry.name);
    if (!isCurrent()) break;
    if (dogInfo.dogId === 0) noDogCount++;
    if (dogInfo.blacklisted) {
      blacklistCount++;
      blacklist.add(gid);
    }
    dogMap.set(gid, dogInfo);

    if (i < entries.length - 1) {
      await randomDelay(500, 1500);
    }

    // Periodic sleep to avoid rate limiting
    if ((i + 1) % BATCH_LOG_INTERVAL === 0 && i < entries.length - 1) {
      await sleep(BATCH_SLEEP_MS);
    }
  }

  log('好友',
    `batchGetFriendDogInfo 完成: 成功获取 ${dogMap.size} 个好友的狗信息，无狗 ${noDogCount} 个，黑名单 ${blacklistCount} 个`,
    {
      module: 'friend',
      event: 'batchGetFriendDogInfo',
      step: 'done',
      resultCount: dogMap.size,
      failCount: noDogCount,
      blacklistCount,
    }
  );

  return { map: dogMap, failCount: noDogCount, blacklistCount };
}

// ===== Friends list =====
let friendsListCache = null;
// 面板好友列表的在途合并：并发读取共享同一次上游读取（2026-09-18 收口，
// 登录后同一短窗口 3 次并发读取各自成功 → 只保留一次真实请求）。
// 代次（generation）用于隔离外部清缓存：setFriendsListCache 清除/替换缓存后，
// 旧代在途结果不再回填缓存，也不会释放在途引用挡住新请求。
let friendsListInFlight = null;
let friendsListGeneration = 0;
let friendsListScope = null;
const addedFriends = new Map();

function currentRosterScope() {
  const self = getUserState().gid;
  const socket = getWs?.();
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  const platform = CONFIG.platform;
  const current = friendsListScope;
  if (current && (current.accountId !== accountId || current.platform !== platform
    || current.self !== self || current.socket !== socket)) {
    setFriendsListCache(null);
    friendsListScope = null;
  }
  return friendsListScope ||= { accountId, platform, self, socket };
}

function fakeFriend(friend) {
  return (friend.name === '小小农夫' || friend.remark === '小小农夫') && toNum(friend.level) === 1;
}

function compareFriends(a, b) {
  return (a.name || '').localeCompare(b.name || '', 'zh-CN') || a.gid - b.gid;
}

function addNotifiedFriends(event) {
  const scope = currentRosterScope();
  if (scope.platform !== 'qq' || !scope.accountId || scope.socket?.readyState !== 1
    || !Number.isSafeInteger(scope.self) || scope.self <= 0
    || event?.accountId !== scope.accountId || event.selfGid !== scope.self || !Array.isArray(event.friends)) return;

  const blacklist = new Set((getFriendBlacklist(scope.accountId) || []).map(toNum));
  const known = new Map(friendsListCache?.map(row => [row.gid, row]));
  const added = new Map();
  for (const friend of event.friends) {
    if (!friend || !/^[1-9]\d*$/.test(String(friend.gid))) continue;
    const gid = toNum(friend.gid);
    if (!Number.isSafeInteger(gid) || gid <= 0 || gid === scope.self || blacklist.has(gid)
      || fakeFriend(friend) || addedFriends.has(gid) || added.has(gid)) continue;
    added.set(gid, friend);
  }
  if (!added.size) return;

  syncKnownFriendGidsFromFriends([...added.values()]);
  const dogInfoCache = readFriendDogInfoCache(scope.accountId);
  const now = Date.now();
  for (const [gid, friend] of added) {
    const row = known.get(gid) || gameFriendRow(friend, dogInfoCache, now);
    addedFriends.set(gid, row);
    known.set(gid, row);
  }
  if (friendsListCache) friendsListCache = [...known.values()].sort(compareFriends);
}

function mergeRipeSnapshotIntoFriend(friend) {
  const gid = toNum(friend?.gid);
  const ripe = gid ? getFriendRipeSnapshot(gid) : null;
  if (!ripe) return friend;
  return {
    ...friend,
    plant: {
      ...(friend.plant || {}),
      ripeAt: Number(ripe.dueAt) || 0,
      matureInSec: Math.max(0, Math.ceil((Number(ripe.dueAt) - Date.now()) / 1000)),
      timeSource: ripe.source || 'summary',
    },
  };
}

function mergeRipeSnapshotsIntoFriends(friends) {
  const activity = require('./friend-activity');
  const now = Date.now();
  return (Array.isArray(friends) ? friends : []).map(friend => {
    const merged = mergeRipeSnapshotIntoFriend(friend);
    const times = activity.getFriendTimes(merged.gid);
    merged.lastLoginAt = Math.max(merged.lastLoginAt || 0, times.lastLoginAt || 0) || null;
    merged.lastSeenAt = Math.max(merged.lastSeenAt || 0, times.lastSeenAt || 0) || null;
    // 好友在场/活跃证据（at_home 实时信号 + 六路活跃表）顺手带给面板
    try {
      const evidence = activity.getFriendActivity(merged.gid, now);
      if (evidence) {
        merged.activeAt = evidence.at;
        merged.activeSource = evidence.source;
        merged.online = evidence.online;
        merged.onlineAt = evidence.onlineAt;
      }
      else {
        merged.online = false;
      }
    } catch { merged.online = false; }
    return merged;
  });
}

/**
 * Get a processed friends list with dog info from cache if available.
 * Filters out fake NPCs (name "小小农夫" with level 1).
 *
 * 并发（含强制刷新）共享同代在途读取；读取失败释放在途引用并返回空数组，
 * 不缓存失败结果、不自动重试。throwOnError 用于必须区分名单为空和查询失败的调用方。
 */
async function getFriendsList(forceRefresh = false, { throwOnError = false, syncQQ = false } = {}) {
  try {
    const scope = currentRosterScope();
    if (syncQQ && scope.platform !== 'qq') throw new Error('请使用 QQ 账号同步好友');
    if (!forceRefresh && friendsListCache) {
      friendsListCache = mergeRipeSnapshotsIntoFriends(friendsListCache);
      return friendsListCache;
    }

    const inflight = friendsListInFlight;
    if (inflight && inflight.generation === friendsListGeneration) {
      if (!syncQQ || inflight.syncQQ) return await inflight.promise;
      // A narrower pending read cannot satisfy a manual discovery request.
      await inflight.promise;
      if (currentRosterScope() !== scope) throw new Error('好友连接已变更');
      return getFriendsList(true, { throwOnError, syncQQ });
    }

    log('好友', '开始获取好友列表', {
      module: 'friend',
      event: '获取好友列表',
    });

    const generation = friendsListGeneration;
    const promise = fetchFriendsListOnce(forceRefresh, scope, generation, syncQQ);
    friendsListInFlight = { generation, promise, syncQQ };
    try {
      return await promise;
    } finally {
      // 只有仍是当前在途代时才释放：旧代完成不得清除新请求的在途引用
      if (friendsListInFlight && friendsListInFlight.promise === promise) {
        friendsListInFlight = null;
      }
    }
  } catch (err) {
    if (throwOnError && syncQQ) {
      // The Worker transports only the message for list reads. Classify
      // structured errors here, before the transport drops those fields.
      const { strictBudgetRejection, strictServerBusinessError } = require('./operation-error-meta');
      if (strictBudgetRejection(err)) throw new Error('QQ_SYNC_LIMIT');
      if (strictServerBusinessError(err)) throw new Error('QQ_SYNC_REFUSED');
      if (err.code === 'LOCAL_CONNECTION_CHANGED') throw new Error('好友连接已变更');
      if (err.code === 'LOCAL_REQUEST_TIMEOUT') throw new Error('QQ_SYNC_TIMEOUT');
    }
    if (throwOnError) throw err;
    log('好友', `获取好友列表失败: ${err.message}`, {
      module: 'friend',
      event: '获取好友列表',
      result: 'error',
      error: err.message,
    });
    return [];
  }
}

function gameFriendRow(friend, dogInfoCache, now, current = true) {
  const gid = toNum(friend.gid);
  const cachedDog = dogInfoCache && dogInfoCache[gid] ? dogInfoCache[gid] : null;
  const ranch = friend.big_farm_status;
  const lastLoginAt = current ? require('./friend-activity').noteRosterLogin(gid, friend.last_login, now) : null;
  return {
    gid,
    name: friend.remark || friend.name || `GID:${gid}`,
    avatarUrl: String(friend.avatar_url || '').trim(),
    level: toNum(friend.level),
    gold: toNum(friend.gold),
    lastLoginAt,
    ...(ranch && {
      ranchSummary: require('./ranch-patrol').ranchSummary(ranch),
    }),
    dogId: cachedDog ? cachedDog.dogId : 0,
    dogName: cachedDog ? cachedDog.dogName : '',
    plant: (() => {
      const ripe = getFriendRipeSnapshot(gid);
      if (!friend.plant && !ripe) return null;
      return {
        stealNum: toNum(friend.plant?.steal_plant_num),
        dryNum: toNum(friend.plant?.dry_num),
        weedNum: toNum(friend.plant?.weed_num),
        insectNum: toNum(friend.plant?.insect_num),
        ripeAt: Number(ripe?.dueAt) || 0,
        matureInSec: ripe?.dueAt ? Math.max(0, Math.ceil((ripe.dueAt - now) / 1000)) : 0,
        timeSource: ripe?.source || (ripe?.dueAt ? 'summary' : 'unknown'),
      };
    })(),
  };
}

/** Only the current roster generation can merge notifications and write the cache. */
async function fetchFriendsListOnce(forceRefresh, scope, generation, syncQQ) {
  const { getAllFriends } = require('./friend-api');
  let partial = false;
  const isCurrent = () => generation === friendsListGeneration && currentRosterScope() === scope
    && (!scope.socket || scope.socket.readyState === 1);
  const allFriendsReply = await getAllFriends(forceRefresh, observation => { partial = observation.partial; },
    undefined, { syncQQ, isCurrent });
  if (syncQQ && !isCurrent()) throw new Error('好友名单已变化，请重新同步');
  if (currentRosterScope() !== scope || (scope.socket && scope.socket.readyState !== 1))
    throw Object.assign(new Error('好友连接已变更，请重新读取名单'), { code: 'LOCAL_CONNECTION_CHANGED' });
  if (partial || !Array.isArray(allFriendsReply?.game_friends))
    throw new Error('未收到完整好友名单');

  const now = Date.now();
  const current = generation === friendsListGeneration;
  const rawFriends = allFriendsReply.game_friends;
  const dogInfoCache = scope.accountId ? readFriendDogInfoCache(scope.accountId) : null;
  const friends = rawFriends.filter(friend => toNum(friend.gid) !== scope.self && !fakeFriend(friend))
    .map(friend => gameFriendRow(friend, dogInfoCache, now, current));
  if (current && addedFriends.size) {
    const gids = new Set(friends.map(row => row.gid));
    const blacklist = new Set((getFriendBlacklist(scope.accountId) || []).map(toNum));
    for (const [gid, row] of addedFriends) {
      if (!gids.has(gid) && !blacklist.has(gid)) friends.push(row);
    }
  }
  friends.sort(compareFriends);

  const merged = mergeRipeSnapshotsIntoFriends(friends);
  if (current) setFriendsListCache(merged);

  const cachedDogCount = dogInfoCache ? Object.keys(dogInfoCache).length : 0;
  log('好友',
    `获取好友列表成功，共 ${friends.length} 位好友${
      cachedDogCount > 0 ? `，已从缓存加载 ${cachedDogCount} 个狗信息` : ''}`,
    {
      module: 'friend',
      event: '获取好友列表',
      result: 'ok',
      count: friends.length,
      cachedDogInfoCount: cachedDogCount,
    }
  );

  return merged;
}

function rosterChanged() {
  return { ok: false, error: '好友名单已更新，本次查询已停止' };
}

/**
 * Fetch dog info for all friends in the list.
 * Caches guard dog (护主犬, id=90021) info locally.
 */
async function fetchFriendsDogInfo() {
  const accountId = process.env.FARM_ACCOUNT_ID || '';
  let friends = getFriendsListCache();

  if (!friends || friends.length === 0) {
    friends = await getFriendsList(true);
    if (friends.length && friends !== friendsListCache) return rosterChanged();
  }

  if (!friends || friends.length === 0) {
    return { ok: false, error: '好友列表为空，请先获取好友列表' };
  }

  const scope = currentRosterScope();
  const generation = friendsListGeneration;
  const isCurrent = () => currentRosterScope() === scope && generation === friendsListGeneration;
  const dogTargets = friends.map(f => ({
    gid: toNum(f.gid),
    name: f.name || `GID:${toNum(f.gid)}`,
  }));

  const { map: dogMap, failCount, blacklistCount } = await batchGetFriendDogInfo(dogTargets, isCurrent);
  if (!isCurrent()) return rosterChanged();

  const guardDogFriends = {};
  friends = friendsListCache.map(friend => {
    const info = dogMap.get(toNum(friend.gid));
    if (!info) return friend;
    const { dogId, dogName, blacklisted = false } = info;
    if (dogId === 90021) guardDogFriends[friend.gid] = { dogId, dogName };
    return { ...friend, dogId, dogName, blacklisted };
  });
  setFriendsListCache(friends);
  if (accountId && Object.keys(guardDogFriends).length > 0) {
    writeFriendDogInfoCache(accountId, guardDogFriends);
    log('好友', `已保存 ${Object.keys(guardDogFriends).length} 个护主犬好友信息到本地缓存`, {
      module: 'friend', event: '保存护主犬好友缓存', count: Object.keys(guardDogFriends).length,
    });
  }

  const guardDogCount = friends.filter(f => f.dogId === 90021).length;

  log('好友',
    `获取好友狗信息完成: 共 ${friends.length} 个好友，护主犬 ${guardDogCount} 个，无狗 ${failCount} 个，黑名单 ${blacklistCount} 个`,
    {
      module: 'friend',
      event: '获取好友狗信息',
      result: 'ok',
      count: friends.length,
      guardDogCount,
      failCount,
      blacklistCount,
    }
  );

  return {
    ok: true,
    friends: mergeRipeSnapshotsIntoFriends(friends),
    failCount,
    blacklistCount,
    guardDogCount,
  };
}

// ===== Friend lands detail =====

/**
 * Get a friend's lands in detail (for frontend display).
 */
async function getFriendLandsDetail(gid) {
  try {
    const enterReply = await enterFriendFarm(gid);
    const lands = enterReply.lands || [];
    inspectFriendLands(gid, '', lands);
    const userState = getUserState();
    const plantBlacklist = getPlantBlacklist(userState.accountId);
    const analysis = analyzeFriendLands(lands, userState.gid, '', { plantBlacklist, hostGid: gid });
    await leaveFriendFarm(gid);

    const detailLands = [];
    const serverTimeSec = getServerTimeSec();
    const landMap = buildLandMap(lands);

    for (const land of lands) {
      const landId = toNum(land.id);
      const landLevel = toNum(land.level);
      const isUnlocked = !!land.unlocked;
      const { sourceLand, occupiedByMaster, masterLandId, occupiedLandIds } =
        getDisplayLandContext(land, landMap);

      // Locked land
      if (!isUnlocked) {
        detailLands.push({
          id: landId,
          unlocked: false,
          status: 'locked',
          plantName: '',
          phaseName: '未解锁',
          level: landLevel,
          needWater: false,
          needWeed: false,
          needBug: false,
          occupiedByMaster: false,
          masterLandId: 0,
          occupiedLandIds: [],
          plantSize: 1,
        });
        continue;
      }

      const targetPlant = (sourceLand && sourceLand.plant) || land.plant;

      // Empty land
      if (!targetPlant || !targetPlant.phases || targetPlant.phases.length === 0) {
        detailLands.push({
          id: landId,
          unlocked: true,
          status: 'empty',
          plantName: '',
          phaseName: '空地',
          level: landLevel,
          occupiedByMaster,
          masterLandId,
          occupiedLandIds,
          plantSize: 1,
        });
        continue;
      }

      const rawPlantId = toNum(targetPlant.id);
      const targetConfig = getPlantByIdOrSeedId(rawPlantId);
      const canonicalPlantId = toNum(targetConfig?.id) || rawPlantId;
      const currentPhase = getCurrentPhase(targetPlant.phases, false, '', canonicalPlantId);
      if (!currentPhase) {
        detailLands.push({
          id: landId,
          unlocked: true,
          status: 'empty',
          plantName: '',
          phaseName: '',
          level: landLevel,
          occupiedByMaster,
          masterLandId,
          occupiedLandIds,
          plantSize: 1,
        });
        continue;
      }

      const phase = currentPhase.phase;
      const plantId = canonicalPlantId;
      const mutantConfigIds = targetPlant.mutant_config_ids || [];
      const displayPlantId = getMutantDisplayPlantId(plantId, mutantConfigIds);
      const plantName = getKnownPlantName(displayPlantId)
        || getKnownPlantName(plantId)
        || String(targetPlant.name || '').trim()
        || String(getItemById(rawPlantId)?.name || '').replace(/种子$/, '').trim()
        || getPlantName(plantId);
      const plantInfo = targetConfig;
      const seedId = toNum(plantInfo?.seed_id)
        || toNum(targetPlant.seed_id)
        || (isSeedItem(rawPlantId) ? rawPlantId : 0);
      const seedImage = seedId > 0 ? getSeedImageBySeedId(seedId) : '';
      const plantImage = getMutantPlantImageByPhase(plantId, mutantConfigIds, toNum(currentPhase.image_phase));
      const plantSize = Math.max(1, toNum(plantInfo && plantInfo.size) || 1);
      const totalSeasons = Math.max(1, toNum(plantInfo && plantInfo.seasons) || 1);
      const currentSeasonRaw = toNum(targetPlant.season);
      const currentSeason =
        currentSeasonRaw > 0 ? Math.min(currentSeasonRaw, totalSeasons) : 1;
      const phaseName = currentPhase.phaseName || PHASE_NAMES[phase] || '';

      // Compute maturity time
      const maturePhase = Array.isArray(targetPlant.phases)
        ? targetPlant.phases
          .filter(p => p && toTimeSec(p.begin_time) > 0)
          .sort((left, right) => toTimeSec(right.begin_time) - toTimeSec(left.begin_time))[0]
        : null;
      const matureTimeSec = maturePhase ? toTimeSec(maturePhase.begin_time) : 0;
      const matureInSec = matureTimeSec > serverTimeSec ? matureTimeSec - serverTimeSec : 0;
      const phaseStartTime = toTimeSec(currentPhase.begin_time);
      const nextPhaseData = Array.isArray(targetPlant.phases)
        ? targetPlant.phases
          .filter(item => item && toTimeSec(item.begin_time) > phaseStartTime)
          .sort((left, right) => toTimeSec(left.begin_time) - toTimeSec(right.begin_time))[0]
        : null;
      const phaseEndTime = nextPhaseData ? toTimeSec(nextPhaseData.begin_time) : 0;
      const totalGrowTime = getPlantGrowTime(plantId);

      // Determine status
      let status = 'growing';
      if (phase === PlantPhase.MATURE) {
        status = targetPlant.stealable && !alreadyHarvested(targetPlant, userState.gid, gid, masterLandId || landId) ? 'stealable' : 'harvested';
      } else if (phase === PlantPhase.DEAD) {
        status = 'dead';
      }

      // Mutant effects
      const mutantEffects = getMutantEffectsByIds(mutantConfigIds);
      const qixiDew = getQixiDewStatus(targetPlant);

      detailLands.push({
        id: landId,
        unlocked: true,
        status,
        plantName,
        plantId,
        displayPlantId,
        seedId,
        seedImage,
        plantImage,
        phase,
        imagePhase: toNum(currentPhase.image_phase),
        phaseName,
        currentSeason,
        totalSeason: totalSeasons,
        level: landLevel,
        matureInSec,
        phaseStartTime,
        phaseEndTime,
        totalGrowTime,
        needWater: toNum(targetPlant.dry_num) > 0,
        needWeed: targetPlant.weed_owners && targetPlant.weed_owners.length > 0,
        needBug: targetPlant.insect_owners && targetPlant.insect_owners.length > 0,
        occupiedByMaster,
        masterLandId,
        occupiedLandIds,
        plantSize,
        mutantEffects,
        qixiDew,
      });
    }

    const ripe = getFriendRipeSnapshot(gid);
    return {
      lands: detailLands,
      summary: {
        ...analysis,
        ripeAt: Number(ripe?.dueAt) || 0,
        matureInSec: ripe?.dueAt ? Math.max(0, Math.ceil((ripe.dueAt - Date.now()) / 1000)) : 0,
        timeSource: ripe?.source || 'lands',
      },
    };
  } catch {
    return { lands: [], summary: {} };
  }
}

// ===== Cache accessors =====

function getFriendsListCache() {
  currentRosterScope();
  return friendsListCache;
}

function setFriendsListCache(cache) {
  friendsListCache = cache;
  addedFriends.clear();
  // 外部清除/替换缓存时隔离旧代在途读取：旧结果不回填缓存、不释放在途引用
  friendsListGeneration += 1;
}

function removeFriendFromListCache(gid) {
  const cache = getFriendsListCache();
  friendsListCache = cache?.filter(friend => Number(friend.gid) !== gid) ?? null;
  addedFriends.delete(gid);
  friendsListGeneration += 1;
}

onFriendRemoved?.(removeFriendFromListCache);
networkEvents?.on('friendAdded', addNotifiedFriends);

// ===== Exports =====
module.exports = {
  analyzeFriendLands,
  getFriendDogInfo,
  batchGetFriendDogInfo,
  getFriendsList,
  fetchFriendsDogInfo,
  getFriendLandsDetail,
  getFriendsListCache,
  removeFriendFromListCache,
  setFriendsListCache,
};

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState } = require('./business-state');
  registerDataState('services/friend-land-analyzer.js', () => ({ friendsListCache, friendsListGeneration }), value => {
      // Older business sessions did not include login timestamps in their cached roster.
      const cache = value.friendsListCache;
      friendsListCache = Array.isArray(cache) && cache.every(friend => friend && Object.hasOwn(friend, 'lastLoginAt'))
        ? cache : null;
      friendsListGeneration = value.friendsListGeneration;
  }, { idle: () => !friendsListInFlight, });
}
