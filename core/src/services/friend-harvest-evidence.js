'use strict';

// Receipts apply to one actor, plot and crop season. A new planting, including
// the same seed on the same plot, has a different first phase start.
const plots = new Map();

function cropStamp(plant) {
  const began = plant?.phases?.[0]?.begin_time;
  if (![plant?.id, began].every(value => Number.isSafeInteger(Number(value)) && Number(value) > 0)) return '';
  return [String(plant.id), String(plant.season || 0), String(began)].join('/');
}

function alreadyHarvested(plant, actor, host, plot) {
  if (plant?.stealers?.some(id => String(id) === String(actor))) return true;
  const stamp = cropStamp(plant);
  return !!stamp && plots.get(`${actor}/${host}/${plot}`) === stamp;
}

function rememberHarvest(reply, requestedIds, lands, actor, host, quantity) {
  const requested = new Set(requestedIds.map(String));
  const returned = new Map((reply?.land || []).map(land => [String(land.id), land]));
  let confirmed = 0;
  for (const land of lands) {
    const plot = String(land.id);
    if (!requested.has(plot)) continue;
    const after = returned.get(plot);
    const taken = after && (!after.plant || after.plant.stealable === false
      || after.plant.stealers?.some(id => String(id) === String(actor)));
    if (!taken && !(requested.size === 1 && quantity > 0)) continue;
    const stamp = cropStamp(land.plant);
    if (stamp && actor && host) plots.set(`${actor}/${host}/${plot}`, stamp);
    confirmed++;
  }
  return confirmed;
}

module.exports = { cropStamp, alreadyHarvested, rememberHarvest, plots };
