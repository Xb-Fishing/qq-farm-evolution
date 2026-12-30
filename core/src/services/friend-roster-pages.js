'use strict';

const { getGameRequestDeferral } = require('../utils/game-request-deferral');
const { toLong, randomDelay } = require('../utils/utils');
const { strictServerBusinessError } = require('./operation-error-meta');
const QQ_FRIEND_LIST_BATCH_SIZE = 35;
const AUTO_BATCHES_PER_TURN = 3;

// Only unfinished scans use this wake. A mature target has its own deadline.
function nextRosterPageAt(now) { return now + 2000 + Math.floor(Math.random() * 2001); }

function extractReplyFriends(reply) {
  if (Array.isArray(reply?.game_friends)) return reply.game_friends;
  return Array.isArray(reply?.gameFriends) ? reply.gameFriends : [];
}

async function readGameFriendsBatch(types, send, gids, { timeout, sceneId }) {
  const type = types.GetGameFriendsRequest;
  const request = type.create({ gids: gids.map(toLong), ...(sceneId !== undefined && { global_scene_id: sceneId }) });
  const { body } = await send('gamepb.friendpb.FriendService', 'GetGameFriends', type.encode(request).finish(), timeout);
  return extractReplyFriends(types.GetAllFriendsReply.decode(body));
}

// A successful GetGameFriends only describes the requested IDs. Ask for the
// game roster first and use the existing batch endpoint only for missing rows.
async function readQqPanelRoster({ types, known, check, self, accountId, invalid, send }) {
  const { getFriendBlacklist, getFriendQuietHours } = require('../models/store');
  const { getDailyQuietRemainMs } = require('../utils/pause-until');
  const blocked = new Set([...getFriendBlacklist(accountId), ...invalid(), self]);
  const allowed = gid => Number.isSafeInteger(gid) && gid > 0 && !blocked.has(gid);
  const roster = new Map();
  const wanted = new Set(known.filter(allowed));
  function merge(rows, requested) {
    for (const row of rows) {
      const gid = Number(row?.gid);
      if (!allowed(gid) || (requested && !requested.has(gid)) || roster.has(gid)) continue;
      if (Number(row.level) === 1 && (row.name === '小小农夫' || row.remark === '小小农夫')) continue;
      roster.set(gid, row);
    }
  }
  const coversKnown = () => roster.size > 0 && known.every(gid => !allowed(gid) || roster.has(gid));
  function finish() {
    check();
    const exclude = new Set([...getFriendBlacklist(accountId), ...invalid()]);
    const result = [...roster.values()].filter(row => !exclude.has(Number(row.gid)));
    if (!result.length && known.some(gid => allowed(gid) && !exclude.has(gid)))
      throw new Error('游戏暂未返回好友，已保留原名单，请稍后刷新');
    return result;
  }

  // A failed optional lookup ends discovery. Never publish a partial
  // fallback after a change of owner, local stop or request limit.
  function checkFailure(error) {
    check();
    if (error.isGovernedRejection || error.unknown || error.isLocalRequestRejection || error.isSessionAuthorityRejection
      || error.code === 'LOCAL_CONNECTION_CHANGED' || getGameRequestDeferral(error)) throw error;
  }
  function stopDiscovery(error) {
    if (!coversKnown()) throw error;
    return finish();
  }
  function unsupported(error) {
    return error.isServerBusinessError === true && Number(error.serverErrorCode) !== 1000032
      && /method.*(?:not found|not support)|unimplemented|未实现|不支持.*接口|接口(?:不存在|不支持|已下线)|方法不存在|未提供完整好友列表/i.test(error.message);
  }
  for (const method of ['GetAll', 'SyncAll']) {
    const request = types[method + 'FriendsRequest'];
    const reply = types[method + 'FriendsReply'];
    const payload = request.encode(request.create(method === 'GetAll' ? {} : { open_ids: [] })).finish();
    try {
      const { body } = await send('gamepb.friendpb.FriendService', method, payload, 5000);
      merge(extractReplyFriends(reply.decode(body)));
    } catch (error) {
      checkFailure(error);
      if (strictServerBusinessError(error)?.code === 1000020) {
        if (method === 'GetAll') continue;
        return stopDiscovery(error);
      }
      if (!unsupported(error)) return stopDiscovery(error);
    }
  }

  // A nonempty page can still omit older contacts. Neither travel nor
  // visitor records are authoritative. Require a matching friend reply.
  const quiet = () => getDailyQuietRemainMs(getFriendQuietHours(accountId)) > 0;
  const queried = new Set();
  async function confirmMissing() {
    const missing = [...wanted].filter(gid => !roster.has(gid) && !queried.has(gid));
    for (let i = 0; i < missing.length; i += QQ_FRIEND_LIST_BATCH_SIZE) {
      if (queried.size) await randomDelay(500, 1500);
      const exclude = new Set([...getFriendBlacklist(accountId), ...invalid()]);
      const paused = quiet();
      const batch = missing.slice(i, i + QQ_FRIEND_LIST_BATCH_SIZE)
        .filter(gid => !exclude.has(gid) && (!paused || known.includes(gid)));
      if (!batch.length) continue;
      for (const gid of batch) queried.add(gid);
      try {
        merge(await readGameFriendsBatch(types, send, batch, { timeout: 5000 }), new Set(batch));
      } catch (error) {
        checkFailure(error);
        if (!unsupported(error) || !coversKnown()) throw error;
        return false;
      }
    }
    return true;
  }

  if (!quiet()) {
    try {
      const { friends } = await require('./shop-travel-rpc').rpc('ListSentInvites', {}, send);
      const seen = new Set();
      const duplicates = new Set();
      for (const row of friends) {
        const gid = Number(row.friend?.gid);
        if (seen.has(gid)) duplicates.add(gid);
        if (allowed(gid)) seen.add(gid);
      }
      if (!quiet()) for (const gid of seen) if (!duplicates.has(gid)) wanted.add(gid);
    } catch (error) {
      checkFailure(error);
      // Travel may be locked or awaiting the initial luggage claim.
      const code = strictServerBusinessError(error)?.code;
      const locked = code === 1000026 || code === 1049016
        || (error.isServerBusinessError === true && code !== 1000032
          && /尚未开放|未开启|未解锁|活动已结束|not unlocked/i.test(error.message));
      if (!locked && !unsupported(error)) return stopDiscovery(error);
    }
    // On GID-only gateways secure the saved list and travel candidates
    // before a visitor outage can prevent their confirmation.
    if (!coversKnown() && !(await confirmMissing())) return finish();
    if (!quiet()) {
      check();
      try {
        const visitors = await require('./interact').getInteractRecords();
        check();
        if (!quiet()) for (const { visitorGid } of visitors) if (allowed(visitorGid)) wanted.add(visitorGid);
      } catch (error) {
        checkFailure(error);
        return stopDiscovery(error);
      }
    }
  }
  await confirmMissing();
  return finish();
}

module.exports = { readQqPanelRoster, QQ_FRIEND_LIST_BATCH_SIZE, AUTO_BATCHES_PER_TURN, nextRosterPageAt, extractReplyFriends, readGameFriendsBatch };
