'use strict';

const { createRareShop } = require('./rare-seed-shop');
const { createPetTravel } = require('./pet-travel');

function delayFor(kind, result) {
  if (!result) return Infinity;
  if (result.attempted && !result.failed && !result.travel?.reviews?.length) return 5000;
  if (result.attempted || result.changed || result.travel?.reviews?.length
    || result.shop?.slots?.some(slot => slot.outcome === 'reserved')) return 30_000;
  if (result.unavailable) return 1800000;
  if (result.notice) return 180_000;
  if (kind === 'rare') {
    const next = result.shop.ends * 1000 - result.now + 5000;
    return Math.min(600_000, Math.max(5000, next));
  }
  const { travel } = result;
  if (result.policy.smart && travel.plan?.action) return 5000;
  if (travel.stage === 'returning' || (result.policy.autoClaim && (travel.canSettle || travel.canClaim))) return 60_000;
  const next = Math.min(travel.preparedAt > travel.now ? travel.preparedAt : Infinity, travel.end > travel.now ? travel.end : Infinity,
    ...travel.dogs.filter(d => d.rest > travel.now).map(d => d.rest));
  return Math.min(300_000, Math.max(5000, (next - travel.now + 2) * 1000));
}

function createShopTravelActions(rare, travel, log, now = Date.now) {
  const features = { rare, travel };
  // The first local check discovers whether the account has a saved policy.
  // Inactive features then have no deadline and produce no network traffic.
  const next = { rare: now() + 2000, travel: now() + 2000 };
  const nextAt = () => Math.min(next.rare, next.travel);
  const warned = {};
  async function invoke(method, request) {
    switch (method) {
      case 'getRareSeedShop': return rare.panel();
      case 'getPetTravel': return travel.panel();
      case 'getPetDiaries': return travel.diaries();
      case 'setRareSeedPolicy': {
        const value = await rare.configure(request);
        next.rare = now() + 1000;
        return value;
      }
      case 'setPetTravelPolicy': {
        const value = await travel.configure(request);
        next.travel = now() + 1000;
        return value;
      }
      case 'runPetTravelAction': {
        const value = await travel.action(request);
        next.travel = now() + 30_000;
        return value;
      }
      default: throw new Error('未知的游戏操作');
    }
  }

  async function tick(current) {
    for (const [kind, feature] of Object.entries(features)) {
      if (!current()) {
        if (next[kind] <= now()) next[kind] = now() + 5000;
        continue;
      }
      if (now() < next[kind]) continue;
      const label = kind === 'rare' ? '稀有商店' : '宠物游历';
      const meta = { module: kind === 'rare' ? 'shop' : 'activity', event: kind === 'rare' ? 'rare_seed_order' : 'pet_travel' };
      next[kind] = now() + 30_000;
      let result;
      try {
        result = await feature.tick(current);
        if (!current()) return;
        next[kind] = now() + delayFor(kind, result);
      } catch (error) {
        if (!current() || ['COMMERCE_BUSY', 'COMMERCE_OWNER'].includes(error.code)) continue;
        result = { notice: `${label}检查暂缓，请检查连接和操作记录` };
      }
      if (result?.message) log(label, result.message, { ...meta, result: result.failed ? 'paused' : 'updated' });
      if (result?.notice && (!warned[kind] || now() - warned[kind] >= 1800000)) {
        warned[kind] = now();
        log(label, result.notice, { ...meta, result: 'paused' });
      }
      if (result?.attempted) {
        for (const name of Object.keys(next)) {
          if (next[name] <= now()) next[name] = now() + 2000;
        }
        return;
      }
    }
  }
  return { invoke, tick, nextAt };
}

const actions = createShopTravelActions(createRareShop(), createPetTravel(), (...args) => require('../utils/utils').log(...args));
const { wrapBusinessFunction } = require('./business-state');
module.exports = {
  nextAt: actions.nextAt,
  invoke: wrapBusinessFunction('shop-travel:panel', actions.invoke),
  tick: wrapBusinessFunction('shop-travel:automation', actions.tick),
  createShopTravelActions,
};
