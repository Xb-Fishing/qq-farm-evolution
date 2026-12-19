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
    const cached = summaryDueActionCache.get(gid);
    const previous = cached?.withdrawn || cached;
    if (count > 0) {
      const fruit = toNum(plant.ripe_fruit_id ?? plant.ripeFruitId);
      const changed = previous?.stealableSince && (count > previous.count
        || (fruit > 0 && previous.fruit > 0 && fruit !== previous.fruit));
      const stealableSince = changed ? now : previous?.stealableSince
        || (previous?.dueAt > 0 && previous.dueAt <= now ? previous.dueAt : now);
      // 留下原观察用于识别换果。相同的过期数量不能从普通名单再次触发进门。
      summaryDueActionCache.set(gid, { ...details, dueAt: 0, stealableSince, count,
        fruit: fruit > 0 ? fruit : previous?.stealableSince ? previous.fruit : 0 });
      if (cachedDueWithinGrace(stealableSince, now, STEAL_OVERDUE_GRACE_MS))
        friendSummaryDueByGid.set(gid, stealableSince);
      else friendSummaryDueByGid.delete(gid);
    } else if (dueAt > 0) {
      summaryDueActionCache.set(gid, { ...details, dueAt, stealableSince: 0 });
      friendSummaryDueByGid.set(gid, dueAt);
    } else if (raw <= 0 && cachedDueWithinGrace(previous?.dueAt, now, STEAL_OVERDUE_GRACE_MS)) {
      // 稀疏摘要只撤销即时可偷数，保留未结算时刻及原有绝对宽限。
      friendSummaryDueByGid.set(gid, previous.dueAt);
    } else if (!plant && previous?.stealableSince) {
      // 缺少植物字段时停止派发，但不能把下一次相同计数当成新收成。
      summaryDueActionCache.set(gid, { withdrawn: previous });
      friendSummaryDueByGid.delete(gid);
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
    const raw = result.ripeAtMs;
    const time = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : raw;
    const ripeAt = Number.isSafeInteger(time) ? time : 0;
    if (result.stealSettled) {
      settledStealSummaries.set(id, { checkedAt: visitedAt, until: visitedAt + rediscoveryDelay,
        nextAt: ripeAt > visitedAt ? ripeAt : 0, count: entry?.count, fruit: entry?.fruit });
    }
    if (ripeAt > visitedAt) {
      friendSummaryDueByGid.set(id, ripeAt);
      // 初次进门可能来自地块观察，之前没有带成熟时间的好友摘要。
      summaryDueActionCache.set(id, { ...(entry?.withdrawn || entry || { name: '', level: 0, watch: false }),
        dueAt: ripeAt, stealableSince: 0, count: 0 });
    } else {
      if (friendSummaryDueByGid.delete(id)) friendStealTimesPartial = true;
      summaryDueActionCache.delete(id);
    }
  }

  function deferHarvest(id, until) {
    const dueAt = friendSummaryDueByGid.get(id);
    if (dueAt > 0 && dueAt < until) friendSummaryDueByGid.set(id, until);
  }

  // 重点名单可以随时变更。只按当前成员取最早时间，不拷贝整张表。
  function nearest(now, priority) {
    let minimum = 0;
    for (const [gid, dueAt] of friendSummaryDueByGid) {
      const entry = summaryDueActionCache.get(gid);
      const observed = entry?.dueAt || entry?.stealableSince;
      const expired = observed > 0 && !cachedDueWithinGrace(observed, now, STEAL_OVERDUE_GRACE_MS);
      if (expired || !cachedDueWithinGrace(dueAt, now, STEAL_OVERDUE_GRACE_MS)) {
        if (expired && !entry.stealableSince) summaryDueActionCache.delete(gid);
        friendSummaryDueByGid.delete(gid);
        // 仍在名单中但已没有可派发时间。其他人的远期时刻不能推迟原有低频发现。
        friendStealTimesPartial = true;
        continue;
      }
      if ((!priority || priority.has(gid)) && (!minimum || dueAt < minimum)) minimum = dueAt;
    }
    return minimum;
  }

  function* activeEntries() {
    for (const [gid, entry] of summaryDueActionCache) {
      if (!entry.withdrawn && friendSummaryDueByGid.has(gid)) yield [gid, entry];
    }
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
    for (const [gid, entry] of activeEntries()) {
      if (seen.has(gid) || gid === myGid || blacklist.has(gid)) continue;
      if (friendSummaryDueByGid.get(gid) > now) continue;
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

  return { update, visit, reset, forget, nearest, collectTargets, capture, restore, deferHarvest,
    partial: () => friendStealTimesPartial,
    available: gid => friendSummaryDueByGid.has(gid) ? summaryDueActionCache.get(gid)?.count || 0 : 0,
    entries: () => [...activeEntries()].map(([gid, entry]) => ({ gid, ...entry })) };
}

module.exports = { createFriendSummarySchedule, STEAL_OVERDUE_GRACE_MS };
