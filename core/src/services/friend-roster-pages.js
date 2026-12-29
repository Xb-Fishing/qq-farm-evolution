'use strict';

const { toLong, randomDelay } = require('../utils/utils');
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
  function unsupported(error) {
    return !error.isGovernedRejection && error.isServerBusinessError === true
      && /method.*(?:not found|not support)|unimplemented|未实现|不支持.*接口/i.test(error.message);
  }
  for (const method of ['GetAll', 'SyncAll']) {
    const request = types[method + 'FriendsRequest'];
    const reply = types[method + 'FriendsReply'];
    const payload = request.encode(request.create(method === 'GetAll' ? {} : { open_ids: [] })).finish();
    try {
      const { body } = await send('gamepb.friendpb.FriendService', method, payload, 5000);
      merge(extractReplyFriends(reply.decode(body)));
    } catch (error) {
      if (!unsupported(error)) throw error;
    }
  }

  // A nonempty page can still omit older contacts. Neither travel nor
  // visitor records are authoritative. Require a matching friend reply.
  const quiet = () => getDailyQuietRemainMs(getFriendQuietHours(accountId)) > 0;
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
      check();
      // A locked travel feature is not a refusal from the friend service.
      const locked = error.isServerBusinessError && /尚未开放|未开启|未解锁|活动已结束|not unlocked/i.test(error.message);
      if (error.isGovernedRejection || (!locked && !unsupported(error))) throw error;
    }
    if (!quiet()) {
      check();
      try {
        const visitors = await require('./interact').getInteractRecords();
        check();
        if (!quiet()) for (const { visitorGid } of visitors) if (allowed(visitorGid)) wanted.add(visitorGid);
      } catch (error) {
        check();
        // Never continue sending after a failed visitor read. A complete
        // friend reply can still be displayed during visitor cooldown.
        if (!roster.size || known.some(gid => allowed(gid) && !roster.has(gid))
          || error.isGovernedRejection || require('../utils/game-request-deferral').getGameRequestDeferral(error))
          throw error;
        for (const gid of wanted) if (!roster.has(gid)) wanted.delete(gid);
      }
    }
  }
  const missing = [...wanted].filter(gid => !roster.has(gid));
  for (let i = 0; i < missing.length; i += QQ_FRIEND_LIST_BATCH_SIZE) {
    if (i) await randomDelay(500, 1500);
    const exclude = new Set([...getFriendBlacklist(accountId), ...invalid()]);
    const paused = quiet();
    const batch = missing.slice(i, i + QQ_FRIEND_LIST_BATCH_SIZE)
      .filter(gid => !exclude.has(gid) && (!paused || known.includes(gid)));
    if (!batch.length) continue;
    try {
      merge(await readGameFriendsBatch(types, send, batch, { timeout: 5000 }), new Set(batch));
    } catch (error) {
      if (!unsupported(error) || !roster.size) throw error;
      break;
    }
  }
  check();
  const exclude = new Set([...getFriendBlacklist(accountId), ...invalid()]);
  const result = [...roster.values()].filter(row => !exclude.has(Number(row.gid)));
  if (!result.length && known.some(gid => allowed(gid) && !exclude.has(gid)))
    throw new Error('游戏暂未返回好友，已保留原名单，请稍后刷新');
  return result;
}

module.exports = { readQqPanelRoster, QQ_FRIEND_LIST_BATCH_SIZE, AUTO_BATCHES_PER_TURN, nextRosterPageAt, extractReplyFriends, readGameFriendsBatch };
