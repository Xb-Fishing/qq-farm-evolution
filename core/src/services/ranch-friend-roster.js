'use strict';

const { positiveId } = require('./ranch-model');
const { ranchSummary, SUMMARY_MAX_AGE_MS } = require('./ranch-patrol');
const FRIEND_SERVICE = 'gamepb.friendpb.FriendService';
const BATCH_SIZE = require('./friend-api').QQ_FRIEND_LIST_BATCH_SIZE;
const METHODS = {
  GetAll: ['GetAllFriendsRequest', 'GetAllFriendsReply'],
  SyncAll: ['SyncAllRequest', 'SyncAllReply'],
  GetGameFriends: ['GetGameFriendsRequest', 'GetAllFriendsReply'],
};

function gidOf(value) {
  try { return positiveId(typeof value === 'object' && value !== null ? String(value) : value, '好友'); } catch { return ''; }
}

// Large rosters can exceed a single scene lease. Keep the cursor only
// after a checked reply, and publish the roster after the last lease restores.
function createRanchFriendRoster({ network, types, platform, knownFriends, origin, now = Date.now }) {
  let saved, progress, pending;
  async function request(method, params) {
    const [req, rep] = METHODS[method].map(name => types[name]);
    const payload = req.fromObject({ ...params, global_scene_id: 2 });
    const { body } = await network.sendMsgAsync(FRIEND_SERVICE, method, req.encode(payload).finish(), 2500);
    return rep.decode(body).game_friends;
  }
  async function load(scope) {
    const self = gidOf(network.getUserState().gid);
    function check() {
      if (origin() !== scope) throw Object.assign(new Error('同步好友名单时连接已变化，请重新刷新'), { code: 'RANCH_SESSION_CHANGED' });
    }
    if (!progress || progress.scope !== scope || now() - progress.at > SUMMARY_MAX_AGE_MS) {
      progress = { scope, at: now(), rows: new Map(), listed: false, knownOnly: false, ids: [], offset: 0 };
    }
    const work = progress;
    const qq = platform() === 'qq';
    function merge(rows, allowed) {
      for (const row of rows) {
        const gid = gidOf(row.gid);
        if (!gid || gid === self || (allowed && !allowed.has(gid))) continue;
        if (Number(row.level) === 1 && [row.name, row.remark].includes('小小农夫')) { work.rows.delete(gid); continue; }
        const hint = ranchSummary(row.big_farm_status);
        const prev = work.rows.get(gid);
        work.rows.set(gid, { gid, name: row.remark || row.name || prev?.name || gid,
          ranchSummary: hint ? { ...hint, observedAt: now() } : prev?.ranchSummary });
      }
    }
    do {
      check();
      const result = await network.withRanchScene(async ({ assertCurrent }) => {
        let calls = 0;
        if (!work.listed) {
          const seeds = qq ? knownFriends() : [];
          let rows;
          try { rows = await request('GetAll', {}); }
          catch (failure) {
            // Some QQ gateways only implement the newer per-GID request.
            if (!qq || failure.isServerBusinessError !== true || (!seeds.length
              && !/(?:method.*(?:not found|not support)|unimplemented|未实现|不支持.*接口)/i.test(failure.message))) throw failure;
            rows = [];
          }
          calls++;
          if (qq && !rows.length && !seeds.length) { rows = await request('SyncAll', { open_ids: [] }); calls++; }
          assertCurrent(); check();
          const listedIds = new Set(rows.map(friend => gidOf(friend.gid)));
          work.knownOnly = qq && (!listedIds.size || seeds.some(row => !listedIds.has(gidOf(row.gid))));
          merge(seeds);
          merge(rows);
          if (qq) work.ids = [...work.rows.keys()];
          work.listed = true;
        }
        while (work.offset < work.ids.length && calls < 4) {
          const gids = work.ids.slice(work.offset, work.offset + BATCH_SIZE);
          const rows = await request('GetGameFriends', { gids });
          assertCurrent(); check();
          merge(rows, new Set(gids));
          work.offset += gids.length;
          work.at = now();
          calls++;
        }
        return {};
      }, { maxCalls: qq ? 6 : 4 });
      check();
      if (result.sceneRecoveryRequired) throw Object.assign(new Error('正在恢复农场场景，请稍后刷新好友列表'), { code: 'RANCH_SCENE_RECOVERING' });
    } while (work.offset < work.ids.length);
    saved = { scope, roster: { friends: [...work.rows.values()], knownOnly: work.knownOnly }, at: now() };
    progress = undefined;
    return saved.roster;
  }
  return async function getFriends(useKnown = false, force = false) {
    const scope = origin();
    if (pending?.scope === scope) return pending.promise;
    if (!force && saved?.scope === scope && (useKnown || now() - saved.at < SUMMARY_MAX_AGE_MS)) return saved.roster;
    const task = { scope, promise: load(scope) };
    pending = task;
    try { return await task.promise; } finally { if (pending === task) pending = undefined; }
  };
}
module.exports = { createRanchFriendRoster };
