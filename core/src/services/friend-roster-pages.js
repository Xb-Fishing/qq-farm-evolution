'use strict';

const { toLong } = require('../utils/utils');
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

module.exports = { QQ_FRIEND_LIST_BATCH_SIZE, AUTO_BATCHES_PER_TURN, nextRosterPageAt, extractReplyFriends, readGameFriendsBatch };
