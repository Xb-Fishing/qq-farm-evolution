'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const context = new AsyncLocalStorage();
let activeCount = 0;

async function run(scope, callback) {
  const value = { ...scope, active: true, phase: 'harvest', purchase: null };
  activeCount++;
  try { return await context.run(value, () => callback(value)); }
  finally { value.active = false; activeCount--; }
}
// A named new producer must not inherit a previous harvest transaction.
// This does not revoke the owner or make its late continuations eligible.
function withoutScope(callback) { return context.exit(() => callback()); }

function setPurchase(plan) {
  const scope = context.getStore();
  if (scope?.active) scope.purchase = { goodsId: Number(plan.goodsId), seedId: Number(plan.seedId), count: Number(plan.count), price: Number(plan.price) };
}

module.exports = {
  run, withoutScope, setPurchase,
  current: () => context.getStore(),
  isActive: () => activeCount > 0,
  inScope: () => !!context.getStore()?.active,
};
