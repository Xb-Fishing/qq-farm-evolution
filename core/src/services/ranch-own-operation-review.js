'use strict';

const model = require('./ranch-model');

// Keep enough of the original intent to prevent a second write while its effect is ambiguous.
// Snapshot evidence determines what can be planned next. Only the actual receipt credits rewards.
function targets(plan) {
  if (plan.action === 'addGrass') return [plan.payload.instance_id];
  if (plan.action === 'buy') return plan.expectedRewards.map(item => item.id);
  if (plan.action === 'sell') return plan.payload.items.map(item => item.uid);
  if (plan.action === 'place') return [plan.marker.ranchId];
  if (plan.action === 'claimAlbum') return plan.albumLevels.map(String);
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
  if (!quote || (quote.action !== 'claimTasks' && quote.autoRevision === undefined && !quote.autoCheckedAt)
    || !['harvest', 'produce', 'clean', 'claimTasks', 'claimAlbum', 'claimShineGift', 'buy', 'sell', 'place'].includes(quote.action)
    || quote.feedBefore || quote.plan.taskSale && operation.taskSaleReceipt) return;
  const { plan } = quote;
  const keys = operation.verifiedKeys?.length ? operation.verifiedKeys : targets(plan);
  return { owner: String(quote.origin).split(':')[0], action: plan.action, keys, limits: quote.reviewLimits,
    ...(plan.action === 'claimTasks' && Number.isFinite(operation.at) && Array.isArray(plan.marker) && {
      day: model.ranchDay(operation.at),
      dailyKeys: plan.marker.filter(task => task.category === 'daily').map(task => task.id),
    }),
    ...(plan.action === 'buy' && { currencies: plan.costItems.map(item => item.id), at: operation.at || quote.at || 0 }),
    ...(plan.action === 'place' && { occupiedGoal: plan.marker.occupied + plan.count }) };
}

// A delayed egg-task counter does not cast doubt on the already verified sale.
// Keep the old gap locked while freeing harvest and unrelated work.
function stalled(quote, operation, now) {
  if (!quote?.plan || now - quote.at < 120000) return;
  const owner = String(quote.origin).split(':')[0];
  const { plan } = quote;
  if (plan.taskSale && operation.taskSaleReceipt && quote.taskSaleChecks >= 2) {
    return { owner, action: 'taskSale', keys: [plan.taskSale.id], goal: plan.taskSale.expected, day: model.ranchDay(operation.at) };
  }
  if (!(quote.feedChecks >= 2)) return;
  if (plan.action === 'addGrass')
    return { owner, action: 'addGrass', keys: targets(plan), count: plan.marker.occupied, capacity: plan.marker.capacity,
      goal: plan.marker.occupied + plan.count, stock: quote.feedBefore?.grass };
  if (plan.action === 'buy' && quote.feedBefore)
    return { owner, action: 'buy', keys: targets(plan), limits: { 7001: (BigInt(quote.feedBefore.grass) + BigInt(plan.count)).toString() },
      currencies: plan.costItems.map(item => item.id), at: operation.at || quote.at || 0 };
}

function outstanding(guard, snapshot, raw) {
  const { action, keys, limits } = guard;
  if (action === 'taskSale') {
    if (snapshot.tasksState !== 'known') return;
    const task = snapshot.tasks.find(row => row.id === keys[0]);
    if (task?.claimed || (task && BigInt(task.progress) >= BigInt(guard.goal))) return [];
    return model.ranchDay(snapshot.serverTime) > guard.day ? [] : keys;
  }
  if (action === 'addGrass') {
    const machine = snapshot.facilities.find(row => row.id === keys[0]);
    if (!machine) return [];
    const fill = machine.feed?.count;
    if (!Number.isSafeInteger(fill) || fill < 0) return keys;
    if (machine.capacity !== guard.capacity || fill >= guard.goal) return [];
    const grass = BigInt(model.balance(raw.bag, '7001').total);
    // A full debit plus a later empty feeder marks a new feeding cycle.
    if (guard.stock && fill === 0 && grass + BigInt(guard.goal - guard.count) <= BigInt(guard.stock)) return [];
    return keys;
  }
  if (action === 'buy') return keys.filter(id => !limits?.[id] || BigInt(model.balance(raw.bag, id).total) < BigInt(limits[id]));
  if (action === 'sell') return keys.filter(uid => raw.bag.physical_items.some(stack =>
    String(stack.uid) === uid && BigInt(stack.count) > BigInt(limits?.[uid] || 0)));
  if (action === 'claimShineGift') {
    if (!raw.exhibit) return;
    const { currentGiftRows, giftHoldOutstanding } = require('./ranch-shine');
    const rows = currentGiftRows(raw, snapshot.serverTime);
    return keys.filter(key => giftHoldOutstanding(key, rows, snapshot.serverTime));
  }
  if (action === 'claimAlbum') {
    if (!snapshot.album?.unlocked) return;
    if (!snapshot.album.canClaim) return keys.filter(id => snapshot.album.level < Number(id));
    return keys.filter(id => !raw.albumLevels?.level_list?.some(row =>
      String(row.level) === id && row.claimed && !row.can_claim));
  }
  if (action === 'claimTasks') {
    if (snapshot.tasksState !== 'known') return;
    const dayRolled = guard.day && guard.day < model.ranchDay(snapshot.serverTime);
    return keys.filter(id => !(dayRolled && guard.dailyKeys?.includes(id))
      && !snapshot.tasks.some(task => task.id === id && task.claimed));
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
    && ((guard.action === 'taskSale' && guard.keys.includes(plan.taskSale?.id))
      || !(guard.action === 'buy' && guard.currencyReleased === true && plan.action === 'buy')
         && guard.currencies?.some(id => plan.costItems.some(item => item.id === id))
      || guard.action === plan.action && targets(plan).some(key => guard.keys.includes(key)
        || plan.action === 'claimShineGift' && guard.keys.some(held => held.split(':')[0] === key.split(':')[0]))));
}

function heldSaleUids(holds, owner) {
  return new Set(Object.values(holds || {})
    .filter(guard => guard.owner === owner && guard.action === 'sell').flatMap(guard => guard.keys));
}

module.exports = { capture, create, stalled, outstanding, blocks, heldSaleUids };
