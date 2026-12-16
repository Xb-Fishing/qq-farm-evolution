'use strict';

const { positiveId } = require('./ranch-model');
const { ranchSummary, SUMMARY_MAX_AGE_MS } = require('./ranch-patrol');
const FRIEND_SERVICE = 'gamepb.friendpb.FriendService';
const { QQ_FRIEND_LIST_BATCH_SIZE: BATCH_SIZE, AUTO_BATCHES_PER_TURN, nextRosterPageAt, extractReplyFriends, readGameFriendsBatch } = require('./friend-roster-pages');
const METHODS = {
  GetAll: ['GetAllFriendsRequest', 'GetAllFriendsReply'],
  SyncAll: ['SyncAllFriendsRequest', 'SyncAllFriendsReply'],
};

function gidOf(value) {
  try { return positiveId(typeof value === 'object' && value !== null ? String(value) : value, '好友'); } catch { return ''; }
}

function summaryFromReply(row) {
  const status = row.big_farm_status;
  return status && typeof status === 'object' && !Array.isArray(status) ? ranchSummary(status) : undefined;
}

// Advance only on a checked reply. Automation yields after one lease; manual
// refresh joins that scan and waits for the remaining pages before returning.
function createRanchFriendRoster({ network, types, platform, knownFriends, origin, now = Date.now, onRead, checkManualResume }) {
  let saved, progress, pending;
  async function request(method, params) {
    const [req, rep] = METHODS[method].map(name => types[name]);
    const payload = req.fromObject({ ...params, global_scene_id: 2 });
    const { body } = await network.sendMsgAsync(FRIEND_SERVICE, method, req.encode(payload).finish(), 2500);
    return extractReplyFriends(rep.decode(body));
  }
  // The transport remains authoritative. Check its remaining roster allowance
  // before changing scene, so a long scan can sleep through the full window.
  function pageAllowance() {
    const profile = network.getRequestProfile?.();
    const lane = profile?.rosterReads?.ranch;
    if (!Number.isFinite(lane?.limit) || profile.enabled === false) return { remaining: Infinity, retryAt: 0 };
    return { remaining: Math.max(0, lane.limit - (lane.count || 0) - (lane.pending || 0)), retryAt: lane.retryAt || 0 };
  }
  function result(work, partial) {
    const stamp = now();
    // A long scan can outlive its first action hints. Keep those observations
    // in the displayed scan results without offering stale targets to patrol.
    const friends = Array.from(work.rows.values(), row => row.ranchSummary && stamp - row.ranchSummary.observedAt > SUMMARY_MAX_AGE_MS
      ? { gid: row.gid, name: row.name, scannedRanchSummary: row.ranchSummary } : row);
    return { friends, knownOnly: work.knownOnly || partial, ...(partial && { partial: true }) };
  }
  function report(roster) {
    try {
      const total = roster.friends.length;
      const summaries = roster.friends.map(row => row.ranchSummary || row.scannedRanchSummary).filter(Boolean);
      const complete = !roster.partial && summaries.length === total;
      onRead?.({ checked: summaries.length, total,
        canSteal: summaries.filter(row => row.canSteal).length,
        canHelp: summaries.filter(row => row.canHelp).length,
        complete, ...(!roster.partial && !complete && { pagesComplete: true }) });
    } catch { /* Logging does not change scan progress. */ }
    return roster;
  }
  async function load(scope, incremental, beforeRequest) {
    const self = gidOf(network.getUserState().gid);
    function check() {
      if (origin() !== scope || work !== progress) throw Object.assign(new Error('同步好友名单时连接已变化，请重新刷新'), { code: 'RANCH_SESSION_CHANGED' });
    }
    if (progress?.scope !== scope) {
      progress = { scope, nextAt: 0, rows: new Map(), removed: new Set(), listed: false, knownOnly: false, ids: [], offset: 0 };
    }
    const work = progress;
    work.refusal = undefined;
    const qq = platform() === 'qq';
    function merge(rows, allowed, fromReply = true) {
      for (const row of rows) {
        const gid = gidOf(row.gid);
        if (!gid || gid === self || work.removed.has(gid) || (allowed && !allowed.has(gid))) continue;
        if (Number(row.level) === 1 && [row.name, row.remark].includes('小小农夫')) { work.rows.delete(gid); continue; }
        const hint = fromReply ? summaryFromReply(row) : undefined;
        const prev = work.rows.get(gid);
        work.rows.set(gid, { gid, name: row.remark || row.name || prev?.name || gid,
          ranchSummary: hint ? { ...hint, observedAt: now() } : prev?.ranchSummary });
      }
    }
    do {
      check();
      const available = pageAllowance();
      if (!available.remaining) {
        const retryAt = Math.max(nextRosterPageAt(now()), available.retryAt);
        if (incremental && work.listed) {
          work.nextAt = retryAt;
          return result(work, true);
        }
        throw Object.assign(new Error('牧场名单额度已用完，等待下次核对'), {
          isGovernedRejection: true, governedReason: 'budget_method', governedRetryAt: retryAt,
        });
      }
      const pagesLeft = Math.ceil((work.ids.length - work.offset) / BATCH_SIZE);
      const wanted = work.listed ? Math.min(AUTO_BATCHES_PER_TURN, pagesLeft) : AUTO_BATCHES_PER_TURN + 1;
      const allowance = Math.min(qq ? wanted : 1, available.remaining);
      // Budget one scene entry and two possible restoration attempts separately.
      const lease = await network.withRanchScene(async ({ assertCurrent }) => {
        let calls = 0;
        if (!work.listed) {
          const seeds = qq ? knownFriends() : [];
          let rows;
          if (!work.syncPending) beforeRequest?.();
          try { rows = work.syncPending ? [] : await request('GetAll', {}); }
          catch (failure) {
            // Some QQ gateways only implement the newer per-GID request.
            if (!qq || failure.isServerBusinessError !== true || (!seeds.length
              && !/method.*(?:not found|not support)|unimplemented|未实现|不支持.*接口/i.test(failure.message))) throw failure;
            rows = [];
          }
          if (!work.syncPending) calls++;
          assertCurrent(); check();
          if (qq && !rows.length && !seeds.length) {
            work.syncPending = true;
            if (calls === allowance) return {};
            beforeRequest?.();
            rows = await request('SyncAll', { open_ids: [] });
            calls++;
            assertCurrent(); check();
          }
          work.syncPending = false;
          const listedIds = new Set(rows.map(friend => gidOf(friend.gid)));
          work.knownOnly = qq && (!listedIds.size || seeds.some(row => !listedIds.has(gidOf(row.gid))));
          merge(seeds, undefined, false);
          merge(rows);
          // A present BigFarmStatus (even an empty proto3 message) already
          // answers both questions. Only page the gaps in this scene's reply.
          if (qq) {
            const covered = new Set(rows.filter(row => row.big_farm_status).map(row => gidOf(row.gid)));
            work.ids = [...work.rows.keys()].filter(gid => !covered.has(gid));
          }
          work.listed = true;
        }
        let pages = 0;
        while (work.offset < work.ids.length && calls < allowance && pages < AUTO_BATCHES_PER_TURN) {
          const page = work.ids.slice(work.offset, work.offset + BATCH_SIZE);
          const gids = page.filter(gid => !work.removed.has(gid));
          if (!gids.length) { work.offset += page.length; continue; }
          // A pause can start while the preceding page is in flight. Keep its
          // checked rows and resume at this unsent page on the next allowed turn.
          beforeRequest?.();
          const rows = await readGameFriendsBatch(types, network.sendMsgAsync, gids, { timeout: 2500, sceneId: 2 });
          assertCurrent(); check();
          merge(rows, new Set(gids));
          work.offset += page.length;
          pages++;
          calls++;
        }
        return {};
      }, { maxCalls: allowance + 3, backgroundFriend: incremental });
      check();
      if (lease.sceneRecoveryRequired) throw Object.assign(new Error('正在恢复农场场景，请稍后刷新好友列表'), { code: 'RANCH_SCENE_RECOVERING' });
      if (incremental && work.offset < work.ids.length) {
        work.nextAt = Math.max(nextRosterPageAt(now()), pageAllowance().retryAt);
        return report(result(work, true));
      }
    } while (work.syncPending || work.offset < work.ids.length);
    saved = { scope, roster: result(work, false), at: now() };
    progress = undefined;
    return report(saved.roster);
  }
  async function getFriends(useKnown = false, force = false, incremental = false, beforeRequest) {
    const scope = origin();
    if (pending?.scope === scope) {
      const shared = pending;
      try {
        const roster = await shared.promise;
        if (incremental || !roster.partial) return roster;
      } catch (failure) {
        // Only an explicit panel refresh can take over an automatic scan
        // cancelled before its next send. Never retry a transport failure.
        if (!force || incremental || !shared.incremental || !checkManualResume
          || failure.code !== 'RANCH_AUTOMATION_PAUSED' || failure.sceneRecoveryRequired
          || failure.isGovernedRejection) throw failure;
      }
      if (origin() !== scope) throw Object.assign(new Error('同步好友名单时连接已变化，请重新刷新'), { code: 'RANCH_SESSION_CHANGED' });
      checkManualResume?.();
      return getFriends(false, true, false, checkManualResume);
    }
    if (progress?.scope === scope) {
      if (progress.refusal && now() < progress.nextAt && (!incremental || !progress.listed)) throw progress.refusal;
      if (incremental && progress.listed && (useKnown || now() < progress.nextAt)) return result(progress, true);
    } else if (!force && saved?.scope === scope && (useKnown || now() - saved.at < SUMMARY_MAX_AGE_MS)) {
      return saved.roster;
    }
    const task = { scope, incremental, promise: load(scope, incremental, beforeRequest) };
    pending = task;
    try {
      return await task.promise;
    } catch (error) {
      if (progress?.scope === scope) {
        progress.refusal = error.isGovernedRejection ? error : undefined;
        progress.nextAt = Math.max(Number(error.governedRetryAt) || 0, nextRosterPageAt(now()));
      }
      throw error;
    } finally {
      if (pending === task) pending = undefined;
    }
  }
  getFriends.remove = value => {
    const gid = gidOf(value);
    if (!gid) return;
    if (progress) {
      progress.removed.add(gid);
      progress.rows.delete(gid);
    }
    if (saved) saved.roster = { ...saved.roster, friends: saved.roster.friends.filter(row => row.gid !== gid) };
  };
  getFriends.nextPageAt = () => {
    if (!progress) return 0;
    try { return origin() === progress.scope ? progress.nextAt : 0; }
    catch (error) {
      if (error.code === 'RANCH_OFFLINE') return 0;
      throw error;
    }
  };
  return getFriends;
}
module.exports = { createRanchFriendRoster };
