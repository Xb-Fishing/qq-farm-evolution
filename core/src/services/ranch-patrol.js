'use strict';

const SUMMARY_MAX_AGE_MS = 90_000;

function ranchSummary(status) {
  if (!status) return undefined;
  // BigFarmStatus is a proto3 message. Within a present message, false flags
  // and zero counts may both be omitted from the wire.
  const flag = (key, count) => status[key] === true || Number(status[count]) > 0;
  return { canSteal: flag('can_steal', 'steal_lot_count'), canHelp: flag('can_help', 'help_count'),
    ...(Number(status.steal_lot_count) > 0 && { stealLots: Number(status.steal_lot_count) }) };
}

function firstFuture(values, now) {
  let earliest = Infinity;
  for (const value of values) {
    const at = Number(value);
    if (Number.isSafeInteger(at) && at > now && at < earliest) earliest = at;
  }
  return earliest;
}

function nextHarvestAt(snapshot, now) {
  if (snapshot.facilities.some(room => room.ranch?.shelves?.some(row => row.canCollect))) return now;
  let next = Infinity;
  for (const animal of snapshot.animals) {
    if (animal.canHarvest) return now;
    if (animal.grassBlocked) continue;
    const at = firstFuture([animal.matureReadyAtMs, animal.deliveringUntilMs], now);
    if (at > now) next = Math.min(next, at);
  }
  return Number.isFinite(next) ? next : null;
}

function ownDeadline(snapshot, policy, now) {
  let next = { at: Infinity };
  function consider(key, value) {
    const at = Number(value);
    if (Number.isSafeInteger(at) && at > now && at < next.at) next = { key, at };
  }
  for (const animal of snapshot.animals) {
    if (animal.grassBlocked) continue;
    if (policy.produce) consider('produce', animal.produceReadyAtMs);
    if (policy.harvest) consider('harvest', animal.matureReadyAtMs);
    if (policy.harvest || policy.produce) {
      const key = policy.harvest ? 'harvest' : 'produce';
      consider(key, animal.deliveringUntilMs);
      if (!(policy.produce && Number(animal.produceReadyAtMs) > now)
        && !(policy.harvest && Number(animal.matureReadyAtMs) > now))
        consider(key, firstFuture([animal.infantReadyAtMs, animal.growReadyAtMs], now));
    }
  }
  if (policy.upgradeEnabled) {
    for (const { facilityId, targetLevel } of require('./ranch-policy').upgradeTargets(policy)) {
      const row = snapshot.facilities.find(item => item.id === facilityId);
      if (row?.upgrade?.status === 'in_progress' && row.level < targetLevel)
        consider('upgradeEnabled', row.upgrade.endTimeMs);
    }
  }
  if (policy.growGrass || policy.smartFeed || policy.grassEnabled) {
    const key = policy.growGrass || policy.smartFeed ? 'smartFeed' : 'grassEnabled';
    for (const room of snapshot.facilities) {
      consider(key, room.ranch?.grass?.emptyAtMs);
      const seconds = Number(room.feed?.remainingSec);
      if (seconds > 0) {
        const count = room.feed.count;
        const threshold = policy.smartFeed && !policy.growGrass && room.active
          ? Math.min(policy.smartFeedThreshold || 0, room.capacity - 1) : 0;
        // This estimate only wakes a fresh read. The current quantity and capacity
        // are checked again before buying or adding any grass.
        const untilCheck = threshold > 0 && count > threshold
          ? Math.min(seconds, Math.max(15, Math.ceil(seconds * (count - threshold) / count))) : seconds;
        consider(key, now + untilCheck * 1000);
      }
    }
  }
  return next;
}

// All deadlines are server milliseconds. Roster evidence is stamped by the local
// clock, so only compare its age and observation order on that clock.
function createFriendPatrol({ now, wallNow, stealDelay, rediscoveryDelay }) {
  const visits = new Map();
  const hints = new Map();
  let targetedTurns = 0;

  function noteHints(rows) {
    for (const { gid, ranchSummary: hint } of rows) {
      const last = hints.get(gid);
      if (!hint || !Number.isFinite(hint.observedAt) || hint.observedAt <= (last?.observedAt ?? -Infinity)) continue;
      const changed = hint.canSteal && (last?.canSteal === false || (last?.stealLots && hint.stealLots > last.stealLots)
        || (!last && !visits.get(gid)?.consumed?.size));
      hints.set(gid, { ...hint, changedAt: changed ? hint.observedAt : last?.changedAt });
    }
  }

  function stealSignaled(gid, at, local) {
    const hint = hints.get(gid);
    const visit = visits.get(gid);
    return hint?.canSteal && local >= hint.observedAt && local - hint.observedAt <= SUMMARY_MAX_AGE_MS
      && (!visit || (!visit.shelves.size && hint.observedAt > visit.wallAt
        && (hint.changedAt > visit.wallAt || at >= visit.revisitAt)));
  }

  function hasStealHint(except) {
    const at = now(); const local = wallNow();
    for (const gid of hints.keys()) if (gid !== except && stealSignaled(gid, at, local)) return true;
    return false;
  }

  function observe(friend) {
    const at = now();
    const prior = visits.get(friend.host);
    const animals = friend.detail.ranches.flatMap(room => room.animals).filter(animal => !animal.grass_blocked);
    const maturesAt = firstFuture(animals.map(animal => {
      const product = firstFuture([animal.delivering_until_ms, animal.produce_ready_at_ms, animal.mature_ready_at_ms], at);
      return Number.isFinite(product) ? product : firstFuture([animal.infant_ready_at_ms, animal.grow_ready_at_ms], at);
    }), at);
    const shelves = new Map();
    const consumed = new Map();
    const newOffer = friend.stealable.some(offer => {
      const spent = prior?.consumed?.get(shelfKey(offer));
      return !spent || spent.batch !== offer.batch || BigInt(offer.remaining) > spent.remaining;
    });
    const renewed = !newOffer && (prior?.maturesAt <= at || hints.get(friend.host)?.changedAt > prior?.wallAt);
    for (const offer of friend.stealable) {
      const key = shelfKey(offer);
      const previous = prior?.shelves.get(key);
      // No creation timestamp is supplied for a shelf. A new batch starts
      // its delay at first sight, including a batch added to an existing shelf.
      const remaining = BigInt(offer.remaining);
      const spent = prior?.consumed?.get(key);
      if (spent && spent.batch === offer.batch && remaining <= spent.remaining && at < spent.until && !renewed) {
        consumed.set(key, spent);
        continue;
      }
      const sameBatch = previous?.batch === offer.batch && remaining <= previous.remaining;
      shelves.set(key, { batch: offer.batch, remaining, since: sameBatch ? previous.since : at });
    }
    visits.set(friend.host, { observed: true, name: friend.name, checkedAt: at, wallAt: wallNow(), maturesAt, shelves, consumed,
      revisitAt: at + rediscoveryDelay(),
      canHelp: friend.hazards.length > 0 });
    return friend.stealable.filter(offer => shelves.has(shelfKey(offer)));
  }

  function shelfKey(offer) { return `${offer.ranchId}:${offer.slot}`; }

  function detailSummary(gid, since = -Infinity) {
    const visit = visits.get(gid);
    const age = wallNow() - visit?.wallAt;
    if (visit?.observed && visit.wallAt >= since && age >= 0 && age <= SUMMARY_MAX_AGE_MS)
      return { canSteal: visit.shelves.size > 0, canHelp: visit.canHelp, observedAt: visit.wallAt };
  }

  function eligibleShelf(gid, offer) {
    const shelf = visits.get(gid)?.shelves.get(shelfKey(offer));
    return shelf && shelf.batch === offer.batch && shelf.since + stealDelay() <= now();
  }

  function consume(gid, action, offers) {
    const visit = visits.get(gid);
    if (!visit) return;
    if (action === 'stealFriend') for (const offer of offers) {
      const key = shelfKey(offer);
      const shelf = visit.shelves.get(key);
      if (shelf) visit.consumed.set(key, { ...shelf, until: visit.revisitAt });
      visit.shelves.delete(key);
    }
    if (action === 'cleanFriend') visit.canHelp = false;
  }

  function unavailable(gid) {
    visits.set(gid, { checkedAt: now(), wallAt: wallNow(), revisitAt: now() + rediscoveryDelay(), maturesAt: Infinity, shelves: new Map(), canHelp: false });
  }

  function remove(gid) {
    visits.delete(gid);
    hints.delete(gid);
  }

  function retain(candidates) {
    const gids = new Set(candidates);
    for (const gid of visits.keys()) if (!gids.has(gid)) visits.delete(gid);
    for (const gid of hints.keys()) if (!gids.has(gid)) hints.delete(gid);
  }

  function stealAt(visit, delay) {
    if (!visit) return Infinity;
    let earliest = visit.maturesAt;
    for (const shelf of visit.shelves.values()) earliest = Math.min(earliest, shelf.since + delay);
    return earliest;
  }

  function nextStealAt() {
    let due = Infinity;
    if (!visits.size) return due;
    const delay = stealDelay();
    for (const visit of visits.values()) due = Math.min(due, stealAt(visit, delay));
    return due;
  }

  function firstDueTarget(allowed) {
    const at = now();
    const delay = stealDelay();
    let earliest = Infinity;
    let target;
    for (const [gid, visit] of visits) {
      const due = stealAt(visit, delay);
      if (due > at || due >= earliest) continue;
      if (!allowed(gid)) {
        visits.delete(gid);
        continue;
      }
      earliest = due;
      target = { gid, name: visit.name || gid };
    }
    return target;
  }

  function select(candidates, cursor, { steal, help, discover, discoveryDue, allowed, needsReview }) {
    noteHints(candidates);
    const at = now();
    const local = wallNow();
    const delay = steal ? stealDelay() : 0;
    let bestRank = Infinity;
    let selected;
    for (let offset = 0; offset < candidates.length; offset++) {
      const index = (cursor + offset) % candidates.length;
      const row = candidates[index];
      const visit = visits.get(row.gid);
      const hint = hints.get(row.gid);
      const age = local - hint?.observedAt;
      const fresh = age >= 0 && age <= SUMMARY_MAX_AGE_MS && (!visit || hint.observedAt > visit.wallAt);
      const due = stealAt(visit, delay);
      const evidence = fresh ? hint : detailSummary(row.gid, hint?.observedAt);
      const signaled = (help && evidence?.canHelp) || (steal && stealSignaled(row.gid, at, local));
      // A negative summary is useful too. Never spend a blind visit on it.
      // Actual shelf deadlines still outrank the hint, even during pagination.
      const empty = (help && evidence?.canHelp === false) || (steal && evidence?.canSteal === false);
      const revisit = visit && at > visit.checkedAt && (!steal
        || (!Number.isFinite(due) && (discoveryDue || at >= visit.revisitAt)));
      const scout = discover && (!empty || needsReview?.(row.gid)) && (!visit || revisit);
      let rank;
      if (steal && due <= at) rank = 0;
      else if (signaled) rank = targetedTurns < 3 ? 1 : 2;
      else if (scout) rank = targetedTurns < 3 ? 2 : 1;
      else continue;
      if (rank < bestRank && (!allowed || allowed(row.gid))) {
        bestRank = rank;
        selected = { target: row, nextCursor: (index + 1) % candidates.length, scouting: scout && !signaled && rank !== 0 };
        if (rank === 0) break;
      }
    }
    return selected || { target: null, nextCursor: cursor };
  }

  function hasUnknownTimes(gids) {
    return gids.some(gid => {
      const visit = visits.get(gid);
      return !visit || (!Number.isFinite(visit.maturesAt) && !visit.shelves.size);
    });
  }

  function upcoming() {
    const delay = stealDelay();
    return [...visits].flatMap(([gid, visit]) => {
      const due = stealAt(visit, delay);
      return Number.isFinite(due) ? [{ gid, name: visit.name || gid, at: wallNow() + due - now() }] : [];
    }).sort((a, b) => a.at - b.at);
  }

  function finishTurn(scouting) { targetedTurns = scouting ? 0 : Math.min(3, targetedTurns + 1); }

  // Persist only predicted animal transitions. A confirmed shelf is read again
  // on the new connection before it can authorize any operation.
  function transitions() {
    return [...visits].filter(([, visit]) => Number.isFinite(visit.maturesAt))
      .map(([gid, visit]) => ({ gid, at: visit.maturesAt, name: visit.name }));
  }
  function reset(saved) {
    visits.clear();
    hints.clear();
    targetedTurns = 0;
    for (const row of Array.isArray(saved) ? saved : []) {
      if (!/^[1-9]\d{0,18}$/.test(row?.gid) || !Number.isSafeInteger(row.at) || row.at < now() - SUMMARY_MAX_AGE_MS) continue;
      visits.set(row.gid, { maturesAt: row.at, name: String(row.name || row.gid).slice(0, 60), checkedAt: 0,
        wallAt: 0, shelves: new Map(), canHelp: false });
    }
  }
  function knownTarget(gids, cursor, allowed, steal) {
    // The cursor belongs to this ranch roster. A single detail read cannot
    // redefine the rotation, and a hint never authorizes a write on its own.
    const rows = (gids || []).map(gid => ({ gid }));
    return select(rows, cursor, { steal, help: !steal, discover: false, allowed });
  }
  return { observe, consume, unavailable, remove, retain, select, detailSummary, knownTarget, noteHints, hasStealHint, finishTurn, nextStealAt, firstDueTarget, hasUnknownTimes, upcoming, eligibleShelf, transitions, reset };
}

module.exports = { SUMMARY_MAX_AGE_MS, ranchSummary, ownDeadline, nextHarvestAt, createFriendPatrol };
