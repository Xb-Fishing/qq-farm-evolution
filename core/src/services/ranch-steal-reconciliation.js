'use strict';

const CHECK_INTERVAL = 30_000;
const unsettled = outcome => ['pending', 'partial', 'unknown'].includes(outcome);
const keyOf = offer => `${offer.ranchId}:${offer.slot}`;
const ownerOf = quote => String(quote?.origin || '').split(':')[0];
const groupKey = (owner, host) => `${owner}:${host}`;

function record(data, quote, operation, at) {
  const host = quote.plan.payload.host_gid;
  const owner = ownerOf(quote);
  if (operation.friendGid !== host || !owner || !quote.plan.friendOffers?.length) return false;
  const groups = data.friendStealChecks ||= {};
  const key = groupKey(owner, host);
  const group = groups[key] ||= { owner, host, guards: {} };
  const offers = quote.plan.friendOffers;
  if (operation.outcome === 'confirmed') {
    for (const offer of offers) group.guards[keyOf(offer)] = offer;
  }
  if (unsettled(operation.outcome)) {
    group.review = { id: quote.id, offers, operation, checks: 0, nextAt: at + CHECK_INTERVAL };
  } else if (group.review?.id === quote.id) {
    delete group.review;
  }
  if (!group.review && !Object.keys(group.guards).length) delete groups[key];
  return true;
}

// v2.3.72 persisted the aggregate partial receipt but not which shelves paid.
// Retain that credit and bind it to its original player and friend before other work can replace lastOperation.
function migrate(data) {
  const op = data.lastOperation;
  if (op?.action !== 'stealFriend' || !unsettled(op.outcome)) return false;
  const quote = data.quotes.find(row => row.id === op.id);
  if (quote?.action !== 'stealFriend' || !unsettled(quote.status)) return false;
  const group = data.friendStealChecks?.[groupKey(ownerOf(quote), op.friendGid)];
  if (group?.review) return false;
  return record(data, quote, op, 0);
}

function nextReview(data, owner, allowed, inFlight) {
  let earliest;
  for (const group of Object.values(data.friendStealChecks || {})) {
    if (group.owner !== owner || !group.review || inFlight.has(group.review.id) || !allowed(group.host)) continue;
    if (!earliest || group.review.nextAt < earliest.review.nextAt) earliest = group;
  }
  return earliest;
}

function postpone(review, at) {
  review.checks = Math.min(6, review.checks + 1);
  review.nextAt = at + Math.min(600_000, CHECK_INTERVAL * 2 ** (review.checks - 1));
}

function lateReceipt(data, quote, operation) {
  const checked = quote?.result;
  if (checked?.outcome !== 'reconciled') return;
  if (!operation.stealReceipt?.keys.length || checked.stealReceipt?.keys.length) return { ...checked, replayed: true };
  const result = { ...checked, completed: operation.completed, rewards: operation.rewards, costs: operation.costs,
    stealReceipt: operation.stealReceipt,
    message: `已自动核验 ${checked.shelfReview.total} 个货架，迟到的回执确认 ${operation.completed} 项。` };
  quote.result = result;
  if (data.lastOperation?.id === quote.id) data.lastOperation = result;
  return result;
}

function sameBatch(offer, current) {
  if (!current) return false;
  if (!offer.batch) return offer.items.some(id => current.items.includes(id));
  if (offer.batch === current.batch) return BigInt(current.remaining) <= BigInt(offer.remaining)
    && !(offer.stolen != null && current.stolen != null && BigInt(current.stolen) < BigInt(offer.stolen));
  // A shelf may contain several lots. Losing just one lot does not renew the remaining ones.
  const previous = new Set(offer.batch.split(','));
  return current.batch.split(',').some(lot => previous.has(lot));
}

function observe(data, owner, friend, inFlight, finishingId) {
  const key = groupKey(owner, friend.host);
  const group = data.friendStealChecks?.[key];
  if (!group) return {};
  const current = new Map(friend.stealable.map(offer => [keyOf(offer), offer]));
  let changed = false;
  let result;
  for (const [id, guard] of Object.entries(group.guards)) {
    if (!friend.ranchIds.has(guard.ranchId) && !friend.removedRoom(guard.ranchId)) continue;
    const live = current.get(id);
    if (!sameBatch(guard, live)) { delete group.guards[id]; changed = true; }
    else if (guard.batch !== live.batch || guard.remaining !== live.remaining || guard.stolen !== live.stolen) { group.guards[id] = live; changed = true; }
  }
  const review = group.review;
  if (review && (!inFlight.has(review.id) || finishingId === review.id)
    && review.offers.every(offer => friend.ranchIds.has(offer.ranchId) || friend.removedRoom(offer.ranchId))) {
    const op = review.operation;
    const receipt = op.stealReceipt;
    const paid = new Set(receipt?.keys || []);
    let eligible = 0;
    let guarded = 0;
    let unavailable = 0;
    let replaced = 0;
    for (const offer of review.offers) {
      const id = keyOf(offer);
      const live = current.get(id);
      if (!live) { unavailable++; continue; }
      if (!sameBatch(offer, live)) { replaced++; continue; }
      if (receipt?.valid && !paid.has(id)) { eligible++; continue; }
      // A current count cannot identify the recipient of a lost or legacy receipt.
      // Keep the batch fenced until it disappears, changes identity, or is replenished.
      group.guards[id] = live;
      guarded++;
    }
    const shelfReview = { total: review.offers.length, eligible, guarded, unavailable, replaced };
    result = { ...op, outcome: 'reconciled', shelfReview,
      message: `已自动核验 ${shelfReview.total} 个货架，回执确认 ${op.completed || 0} 项。原批次仍可采 ${eligible} 项，已不可采 ${unavailable} 项，已换批 ${replaced} 项，原批次防重 ${guarded} 项。` };
    delete result.stealReview;
    const quote = data.quotes.find(row => row.id === review.id);
    if (quote) { quote.status = result.outcome; quote.result = result; }
    else {
      // Other hosts can finish while this one is unavailable and rotate its old quote out of the recent history.
      data.quotes = data.quotes.slice(-19);
      data.quotes.push({ id: review.id, action: 'stealFriend', origin: owner, status: result.outcome, result });
    }
    if (data.lastOperation?.id === review.id) data.lastOperation = result;
    delete group.review;
    changed = true;
  }
  // One open receipt per host. A partial scene must not admit a second write that replaces its evidence.
  friend.stealable = group.review ? [] : friend.stealable.filter(offer => !Object.hasOwn(group.guards, keyOf(offer)));
  if (!group.review && !Object.keys(group.guards).length) delete data.friendStealChecks[key];
  return { result, changed };
}

module.exports = { unsettled, ownerOf, record, migrate, nextReview, postpone, observe, lateReceipt };
