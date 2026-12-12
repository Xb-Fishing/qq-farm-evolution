'use strict';

const { toNum, getServerTimeSec } = require('../utils/utils');
const { effectiveStealSummary, ripeDueAtMs, cachedDueWithinGrace } = require('./steal-schedule');
const STEAL_OVERDUE_GRACE_MS = 90_000;

// 每个好友会话独占一套摘要。这里只管理观察结果，不访问好友或决定何时发送请求。
function createFriendSummarySchedule() {
  const friendSummaryDueByGid = new Map();
  const summaryDueActionCache = new Map();
  const settledStealSummaries = new Map();
  let friendStealTimesPartial = false;

  function forget(id) {
    friendSummaryDueByGid.delete(id);
    summaryDueActionCache.delete(id);
    settledStealSummaries.delete(id);
  }

  function reset() {
    friendSummaryDueByGid.clear();
    summaryDueActionCache.clear();
    settledStealSummaries.clear();
    friendStealTimesPartial = false;
  }

  // 一次解析同时维护调度时间和可直接派发的证据。过期的服务器时间不能
  // 夹成“现在”延长重试。重复出现的可偷数量沿用同一观察的起点。
  function observe(friend, gid, now) {
    const plant = friend.plant;
    const count = toNum(plant?.steal_plant_num ?? plant?.stealPlantNum);
    const raw = toNum(plant?.ripe_time_sec ?? plant?.ripeTimeSec);
    const dueAt = raw > 1e9 && raw <= 1e12 ? now + (raw - getServerTimeSec()) * 1000 : ripeDueAtMs(raw, now);
    const details = { name: friend.remark || friend.name || `GID:${gid}`, level: toNum(friend.level), watch: false };
    if (count > 0) {
      const previous = summaryDueActionCache.get(gid);
      const stealableSince = previous?.stealableSince
        || (previous?.dueAt > 0 && previous.dueAt <= now ? previous.dueAt : now);
      summaryDueActionCache.set(gid, { ...details, dueAt: 0, stealableSince, count,
        fruit: toNum(plant.ripe_fruit_id ?? plant.ripeFruitId) });
      friendSummaryDueByGid.set(gid, now);
    } else if (dueAt > 0) {
      summaryDueActionCache.set(gid, { ...details, dueAt, stealableSince: 0 });
      friendSummaryDueByGid.set(gid, dueAt);
    } else {
      summaryDueActionCache.delete(gid);
      friendSummaryDueByGid.delete(gid);
    }
  }

  // 分页只覆盖已读目标。完整名单、自己和黑名单可立即撤销上轮的证据。
  function update(rows, { myGid, blacklist, partial, completeGids, now, rediscoveryMinutes }) {
    const list = Array.isArray(rows) ? rows : [];
    const members = completeGids ? new Set(completeGids.map(toNum)) : partial ? null : new Set(list.map(row => toNum(row?.gid)));
    forget(myGid);
    for (const gid of blacklist) forget(gid);
    if (members) {
      members.delete(myGid);
      members.delete(0);
      for (const id of blacklist) members.delete(id);
      for (const cache of [friendSummaryDueByGid, summaryDueActionCache, settledStealSummaries]) {
        for (const gid of cache.keys()) if (!members.has(gid)) cache.delete(gid);
      }
    }
    const effective = [];
    for (const row of list) {
      const gid = toNum(row?.gid);
      if (!gid || gid === myGid || blacklist.has(gid) || (members && !members.has(gid))) continue;
      const friend = effectiveStealSummary(row, settledStealSummaries, now, rediscoveryMinutes);
      observe(friend, gid, now);
      effective.push(friend);
    }
    friendStealTimesPartial = !members || [...members].some(gid => !friendSummaryDueByGid.has(gid));
    return effective;
  }

  // 进门失败不调用此方法。进门后收获失败保留原证据，不能刷新宽限期。
  function visit(id, result, visitedAt, rediscoveryDelay) {
    if (result.retryNeeded === true) {
      friendSummaryDueByGid.set(id, visitedAt);
      return;
    }
    const entry = summaryDueActionCache.get(id);
    const ripeAt = Number(result.ripeAtMs) || 0;
    if (result.stealSettled) {
      settledStealSummaries.set(id, { checkedAt: visitedAt, until: visitedAt + rediscoveryDelay,
        nextAt: ripeAt > visitedAt ? ripeAt : 0, count: entry?.count, fruit: entry?.fruit });
    }
    if (ripeAt > visitedAt) {
      friendSummaryDueByGid.set(id, ripeAt);
      if (entry) summaryDueActionCache.set(id, { ...entry, dueAt: ripeAt, stealableSince: 0, count: 0 });
    } else {
      friendSummaryDueByGid.delete(id);
      summaryDueActionCache.delete(id);
    }
  }

  // 重点名单可以随时变更。只按当前成员取最早时间，不拷贝整张表。
  function nearest(now, priority) {
    let minimum = 0;
    for (const [gid, dueAt] of friendSummaryDueByGid) {
      if (!cachedDueWithinGrace(dueAt, now, STEAL_OVERDUE_GRACE_MS)) {
        friendSummaryDueByGid.delete(gid);
        continue;
      }
      if ((!priority || priority.has(gid)) && (!minimum || dueAt < minimum)) minimum = dueAt;
    }
    return minimum;
  }

  function collectTargets({ myGid, blacklist, now, watchlistSet, snapshots }) {
    const targets = [];
    const seen = new Set();
    for (const snap of snapshots) {
      if (snap?.source !== 'lands') continue; // 摘要证据由独立缓存保存绝对宽限
      const gid = toNum(snap && snap.gid);
      const ripeAt = Number(snap && snap.dueAt) || 0;
      if (!gid || gid === myGid || blacklist.has(gid) || seen.has(gid)) continue;
      if (ripeAt > 0 && ripeAt <= now && now - ripeAt <= STEAL_OVERDUE_GRACE_MS) {
        const entry = summaryDueActionCache.get(gid);
        targets.push({ gid, name: entry?.name || snap.name || `GID:${gid}`, level: toNum(entry?.level), watch: false });
        seen.add(gid);
      }
    }
    for (const [gid, entry] of summaryDueActionCache.entries()) {
      if (seen.has(gid) || gid === myGid || blacklist.has(gid)) continue;
      const dueAt = Number(entry.dueAt) || 0;
      const stealableSince = Number(entry.stealableSince) || 0;
      const dueNow = dueAt > 0 && dueAt <= now && now - dueAt <= STEAL_OVERDUE_GRACE_MS;
      const stealableNow = stealableSince > 0 && now - stealableSince <= STEAL_OVERDUE_GRACE_MS;
      if (dueNow || stealableNow) {
        targets.push({ gid, name: entry.name || `GID:${gid}`, level: toNum(entry.level), watch: false });
        seen.add(gid);
      }
    }
    targets.sort((a, b) => {
      const aPriority = watchlistSet.has(a.gid);
      const bPriority = watchlistSet.has(b.gid);
      if (aPriority !== bPriority) return aPriority ? -1 : 1;
      return b.level - a.level;
    });
    return targets;
  }

  // 兼容旧会话胶囊。新旧实现每次查询都会重算最小值，保存时不调用账号配置，
  // 也不修改还在使用的时钟。旧实现要求这两个可重算的字段仍为数字。
  function capture() {
    return { friendSummaryDueByGid, summaryDueActionCache, settledStealSummaries, friendStealTimesPartial,
      nextFriendStealDueAtMs: 0, nextWatchlistStealDueAtMs: 0 };
  }

  function restore(value, restoreContainer) {
    restoreContainer(friendSummaryDueByGid, value.friendSummaryDueByGid);
    restoreContainer(summaryDueActionCache, value.summaryDueActionCache);
    restoreContainer(settledStealSummaries, value.settledStealSummaries ?? new Map());
    friendStealTimesPartial = !!value.friendStealTimesPartial;
  }

  return { update, visit, reset, forget, nearest, collectTargets, capture, restore,
    partial: () => friendStealTimesPartial,
    available: gid => summaryDueActionCache.get(gid)?.count || 0,
    entries: () => [...summaryDueActionCache].map(([gid, entry]) => ({ gid, ...entry })) };
}

module.exports = { createFriendSummarySchedule, STEAL_OVERDUE_GRACE_MS };
