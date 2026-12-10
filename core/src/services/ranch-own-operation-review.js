'use strict';

const model = require('./ranch-model');

// Keep enough of the original intent to prevent a second write while its effect is ambiguous.
// Snapshot evidence determines what can be planned next. Only the actual receipt credits rewards.
function targets(plan) {
  if (plan.action === 'buy') return plan.expectedRewards.map(item => item.id);
  if (plan.action === 'sell') return plan.payload.items.map(item => item.uid);
  if (plan.action === 'place') return [plan.marker.ranchId];
  if (plan.action === 'claimTasks') return plan.payload.ids;
  return plan.resultKeys || [];
}

function capture(plan, raw) {
  if (plan.action === 'buy') return Object.fromEntries(plan.expectedRewards.map(item =>
    [item.id, (BigInt(model.balance(raw.bag, item.id).total) + BigInt(item.count)).toString()]));
  if (plan.action === 'sell') return Object.fromEntries(plan.payload.items.map(item => {
    const stack = raw.bag.physical_items.find(row => String(row.uid) === item.uid && String(row.id) === item.id);
    return [item.uid, (BigInt(stack.count) - BigInt(item.count)).toString()];
  }));
  return null;
}

function create(quote, operation) {
  if (quote?.autoRevision === undefined || !['harvest', 'produce', 'clean', 'claimTasks', 'buy', 'sell', 'place'].includes(quote.action)
    || quote.feedBefore || quote.plan.taskSale && operation.taskSaleReceipt) return;
  const { plan } = quote;
  const keys = operation.verifiedKeys?.length ? operation.verifiedKeys : targets(plan);
  return { owner: String(quote.origin).split(':')[0], action: plan.action, keys, limits: quote.reviewLimits,
    ...(plan.action === 'buy' && { currencies: plan.costItems.map(item => item.id) }),
    ...(plan.action === 'place' && { occupiedGoal: plan.marker.occupied + plan.count }) };
}

function outstanding(guard, snapshot, raw) {
  const { action, keys, limits } = guard;
  if (action === 'buy') return keys.filter(id => !limits?.[id] || BigInt(model.balance(raw.bag, id).total) < BigInt(limits[id]));
  if (action === 'sell') return keys.filter(uid => raw.bag.physical_items.some(stack =>
    String(stack.uid) === uid && BigInt(stack.count) > BigInt(limits?.[uid] || 0)));
  if (action === 'claimTasks') {
    if (snapshot.tasksState !== 'known') return;
    return keys.filter(id => !snapshot.tasks.some(task => task.id === id && task.claimed));
  }
  const rooms = new Map(snapshot.facilities.map(facility => [facility.id, facility.ranch]));
  if (action === 'place') return keys.filter(id => rooms.has(id) && !(rooms.get(id)?.count >= guard.occupiedGoal));
  return keys.filter(key => {
    const [id, kind, target] = key.split(':');
    if (!rooms.has(id)) return false;
    const room = rooms.get(id);
    if (!room) return true;
    if (kind === '3') return room.hazards.some(row => row.id === target);
    if (kind === '2') return room.shelves.some(row => String(row.slot) === target && row.canCollect);
    return room.animals.some(row => String(row.id) === target && (action === 'harvest' ? row.canHarvest : row.canProduce));
  });
}

function blocks(holds, owner, plan) {
  return Object.values(holds || {}).some(guard => guard.owner === owner
    && (guard.currencies?.some(id => plan.costItems.some(item => item.id === id))
      || guard.action === plan.action && targets(plan).some(key => guard.keys.includes(key))));
}

module.exports = { capture, create, outstanding, blocks };
