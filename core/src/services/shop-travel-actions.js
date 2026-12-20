'use strict';

const { createRareShop } = require('./rare-seed-shop');
const { createPetTravel } = require('./pet-travel');
const { createActivityReadCache } = require('../controllers/activity-read-cache');
const { active } = require('./pet-travel-access');
const timing = require('./pet-travel-timing');
const { cardById } = require('./pet-travel-guide');
const { quantity, uint } = require('./pet-travel-season');
const { ownership } = require('./manual-commerce');
const { isFeatureJournalReadError } = require('./operation-error-meta');

function delayFor(kind, result) {
  if (!result) return Infinity;
  if (result.retryEvents) return 60_000;
  if (result.travel?.guardDispatch && !result.travel.guardChanging) return 5000;
  if (result.attempted && !result.failed && !result.travel?.reviews?.length) return 5000;
  if (result.attempted || result.changed || result.travel?.pendingTrip
    || result.shop?.slots?.some(slot => slot.outcome === 'reserved')) return 30_000;
  if (result.unavailable) return 1800000;
  if (result.notice) return 180_000;
  if (kind === 'rare') {
    const next = result.shop.ends * 1000 - result.now + 5000;
    return Math.min(600_000, Math.max(5000, next));
  }
  const { travel } = result;
  const due = travel.progress?.nextRewardAt;
  const rewardDelay = (result.policy.autoRewards || result.policy.smart) && Number.isSafeInteger(due)
    ? Math.max(5000, (due - travel.now) * 1000) : Infinity;
  if (result.policy.autoRewards && !active(result.policy) && !result.policy.smart
    && !result.policy.autoClaim && !result.policy.autoDepart && !result.policy.rotateGuard)
    return travel.progress?.bookReady || travel.progress?.passReady ? 5000 : Math.min(1800000, rewardDelay);
  if (travel.invitationWait && !['initial', 'letter', 'settle', 'pass', 'album', 'guard'].includes(travel.plan?.action)) {
    const check = Math.min(travel.invitationWait.next, travel.invitationWait.until, travel.checkAt || Infinity);
    return Math.min(60000, rewardDelay, Math.max(5000, (check - travel.now) * 1000));
  }
  if (result.policy.smart && travel.plan?.action) return 5000;
  if (travel.stage === 'returning' || (result.policy.autoClaim && (travel.canSettle || travel.canClaim)))
    return Math.min(60_000, rewardDelay);
  const next = Math.min(travel.preparedAt > travel.now ? travel.preparedAt : Infinity, travel.end > travel.now ? travel.end : Infinity,
    ...travel.dogs.filter(d => d.rest > travel.now).map(d => d.rest));
  const socialDelay = travel.checkAt ? Math.max(5000, (travel.checkAt - travel.now) * 1000) : Infinity;
  return Math.min(300_000, rewardDelay, socialDelay, Math.max(5000, (next - travel.now + 2) * 1000));
}

function createShopTravelActions(rare, travel, log, now = Date.now, getOwner = ownership) {
  const features = { rare, travel };
  // The first local check discovers whether the account has a saved policy.
  // Inactive features then have no deadline and produce no network traffic.
  const next = { rare: now() + 2000, travel: now() + 2000 };
  const nextAt = () => Math.min(next.rare, next.travel);
  let quietAt = next.travel;
  const nextQuietAt = () => quietAt;
  const warned = {};
  let reads;
  async function readTravel(method, loader, historical = false) {
    const owner = getOwner();
    if (!reads || reads.owner.key !== owner.key || reads.owner.account !== owner.account
      || reads.owner.connection !== owner.connection || !reads.owner.valid()) {
      // Local mutex and journal failures occur before the upstream read.
      reads = { owner, cache: createActivityReadCache({
        ttlMs: 15000, now, cacheFailure: error => error?.code !== 'COMMERCE_BUSY' && !isFeatureJournalReadError(error),
      }) };
    }
    const slot = reads;
    if (historical && slot.page?.key !== method) {
      if (slot.page) slot.cache.clear(slot.page.key);
      slot.page = { key: method };
    }
    const page = slot.page;
    function check() {
      if (reads !== slot || !owner.valid() || (historical && slot.page !== page))
        throw Object.assign(new Error('行程或连接已变化，请刷新'), { code: 'TRAVEL_STALE' });
    }
    let snapshot;
    try {
      snapshot = await slot.cache.read(method, async () => {
        check();
        const result = await loader();
        check();
        return { result, at: now() };
      });
    } catch (error) {
      check();
      throw error;
    }
    check();
    const { result, at } = snapshot.value;
    if (!snapshot.upstreamCached || !result.travel) return result;
    const elapsed = Math.max(0, Math.floor((now() - at) / 1000));
    const clock = result.travel.now + elapsed;
    const trip = { ...result.travel, now: clock };
    // A cached panel advances the reference time. Age an active sentry's
    // remaining protection by the same amount, without mutating the snapshot.
    if (trip.guard?.known && trip.guard.current > 0 && Number.isSafeInteger(trip.guard.seconds))
      trip.guard = { ...trip.guard, seconds: Math.max(0, trip.guard.seconds - elapsed) };
    const season = trip.progress?.pass;
    if (season?.ends && clock >= season.ends - 30) {
      trip.progress = { ...trip.progress, passReady: 0, pass: { ...season, status: clock >= season.ends ? 'ended' : 'ending' } };
    }
    return { ...result, travel: trip };
  }
  async function invoke(method, request) {
    switch (method) {
      case 'getRareSeedShop': return rare.panel();
      case 'getPetTravel': return readTravel(method, travel.panel);
      case 'getPetDiaries': {
        const cursor = quantity(request?.cursor ?? 0);
        if (cursor === null) throw Object.assign(new Error('日记页码无效'), { code: 'TRAVEL_CURSOR' });
        // Keep at most one historical page per connection.
        const historical = cursor !== '0';
        return readTravel(historical ? method + ':' + cursor : method, () => travel.diaries({ cursor }), historical);
      }
      case 'getTravelFriends': return readTravel(method, travel.friends);
      case 'getTravelCards': {
        const card = uint(request?.card ?? 0);
        if (card !== 0 && !cardById.has(card)) throw new Error('请选择本期图册中的明信片');
        return readTravel(`${method}:${card}`, () => travel.cards({ card }));
      }
      case 'setRareSeedPolicy': {
        const value = await rare.configure(request);
        next.rare = now() + 1000;
        return value;
      }
      case 'setPetTravelPolicy':
      case 'runPetTravelAction': {
        const configure = method === 'setPetTravelPolicy';
        reads = null;
        try {
          const value = await (configure ? travel.configure(request) : travel.action(request));
          next.travel = now() + (configure ? 1000 : 30_000);
          quietAt = next.travel;
          return value;
        } finally { reads = null; }
      }
      default: throw new Error('未知的游戏操作');
    }
  }

  async function tickQuiet(current) {
    if (now() < quietAt) return;
    if (!current()) {
      quietAt = now() + 5000;
      return;
    }
    quietAt = now() + 30000;
    try {
      const result = await travel.tick(current, { quietTrip: true });
      if (result) reads = null;
      if (!current()) return;
      quietAt = now() + timing.quietDelay(result);
      if (result?.message) log('宠物游历', result.message,
        { module: 'activity', event: 'pet_travel', result: result.failed ? 'paused' : 'updated' });
    } catch (error) {
      if (!current() || ['COMMERCE_BUSY', 'COMMERCE_OWNER'].includes(error.code)) return;
      quietAt = now() + 180000;
      if (!warned.travel || now() - warned.travel >= 1800000) {
        warned.travel = now();
        log('宠物游历', '宠物游历检查暂缓，请检查连接和操作记录',
          { module: 'activity', event: 'pet_travel', result: 'paused' });
      }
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
        if (kind === 'travel' && result) reads = null;
        if (!current()) return;
        next[kind] = now() + delayFor(kind, result);
      } catch (error) {
        if (kind === 'travel' && error.code !== 'COMMERCE_BUSY') reads = null;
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
  return { invoke, tick, nextAt, tickQuiet, nextQuietAt };
}

const actions = createShopTravelActions(createRareShop(), createPetTravel(), (...args) => require('../utils/utils').log(...args));
const { wrapBusinessFunction } = require('./business-state');
module.exports = {
  nextAt: actions.nextAt,
  nextQuietAt: actions.nextQuietAt,
  tickQuiet: wrapBusinessFunction('shop-travel:quiet', actions.tickQuiet),
  invoke: wrapBusinessFunction('shop-travel:panel', actions.invoke),
  tick: wrapBusinessFunction('shop-travel:automation', actions.tick),
  createShopTravelActions,
};
