'use strict';
const model = require('./ranch-model');
const market = require('./ranch-market');
const cans = require('./ranch-task-cans');
const { BUCKETS } = require('../config/ranch-cans');

const shine = require('./ranch-shine');
const DEFAULT_POLICY = Object.freeze({ enabled: false, shineResearch: false, shineRaise: false, shineDisplay: false,
  shinePineLimit: 1000, shineTicketLimit: 6000, shineCouponLimit: 0, shinePineReserve: 0, shineTicketReserve: 0,
  shineColor: 0, shineCollectSet: false, shineAnimal: '', harvest: true, produce: true, clean: true, tasks: true,
  growGrass: false, grassLow: 100, grassTarget: 300, grassMaxPlots: 4, grassSeedDailyGold: 0,
  smartFeed: false, smartFeedThreshold: 0, grassEnabled: false, grassDailyLimit: 0, grassReserve: 0,
  placeEnabled: false, cubId: '', ranchId: '', cubDailyLimit: 0, cubReserve: 0,
  buyEnabled: false, shopId: '5', goodsId: '', purchaseCount: 1, currencyId: '1007', currencyDailyLimit: 0, currencyReserve: 0,
  stockCoop: false, stockShed: false, useGiantCubs: false, buyMissingCubs: true, stockBudgetMode: 'live', eggSale: false,
  sellProducts: false, friendSteal: false, friendClean: false, mallGift: false, albumRewards: false,
  friendMosquito: false, mosquitoTarget: '', mosquitoDailyLimit: 0,
  marketEnabled: false, marketAllGoods: false, marketItemIds: Object.freeze([]), marketPerItem: 1, marketDiscount: 80,
  marketDungLimit: 0, marketTicketLimit: 0, marketPineLimit: 0,
  marketDungReserve: 0, marketTicketReserve: 0, marketPineReserve: 0,
  canEnabled: false, canBucketId: '', canBucketIds: null, canRanchId: '', canStage: 0, canAdditional: [], canDailyMinutes: 0, canReserveMinutes: 0,
  canRefill: false, canRefillDailyLimit: 0, canRefillReserve: 0,
  canOrdinaryReserveMinutes: 0, canOrganicReserveMinutes: 0, canOrdinaryRefillReserve: 0, canOrganicRefillReserve: 0,
  upgradeEnabled: false, upgradeAdditional: Object.freeze([]), upgradeFacilityId: '', upgradeTargetLevel: 0, upgradeDailyLimit: 0, upgradeReserve: 0 });
const upgradeSlot = { action: 'upgrade', key: 'upgradeEnabled', upgrade: true };
const canSlot = { key: 'canEnabled', cans: true };
const SLOTS = [
  { action: 'harvest', key: 'harvest' }, { action: 'produce', key: 'produce' },
  { action: 'clean', key: 'clean' }, { action: 'claimTasks', key: 'tasks', view: 'tasks' },
  { action: 'addGrass', key: 'grassEnabled' }, { action: 'place', key: 'placeEnabled' },
  { action: 'buy', key: 'buyEnabled', view: 'shop' },
  { key: 'stockCoop', type: 1 }, { key: 'stockShed', type: 2 },
  { key: 'smartFeed', feed: true }, { action: 'sell', key: 'eggSale', view: 'tasks' },
  { action: 'sell', key: 'sellProducts', view: 'tasks' },
  { action: 'stealFriend', key: 'friendSteal', friend: true },
  { action: 'cleanFriend', key: 'friendClean', friend: true },
  { action: 'claimMallGift', key: 'mallGift', view: 'mallGift' },
  { action: 'placeMosquito', key: 'friendMosquito', friend: true },
  upgradeSlot,
  { action: 'exchange', key: 'marketEnabled', view: 'market' },
  canSlot,
  { action: 'place', key: 'shineRaise', shine: true },
  { action: 'research', key: 'shineResearch', shine: true, view: 'lab' },
  { action: 'displayShine', key: 'shineDisplay', shine: true, view: 'exhibit' },
  { action: 'claimAlbum', key: 'albumRewards', view: 'album' },
  { action: 'claimShineGift', key: 'shineGifts', shine: true, view: 'exhibit' },
];
const upgradeActions = new Set(['upgrade', 'completeUpgrade']);
const maxUpgradeLevel = Math.max(...model.metadata.facilities.map(row => row.level));
const STOCK_SHOP = '5';
const STOCK_CURRENCY = '1007';
const FEED_SHOP = '6';
const FEED_GOODS = '10001';
const FEED_ITEM = '7001';
const SHOP_BATCH = 999n;
const stockEnabled = (policy, type) => type === 1 ? policy.stockCoop : policy.stockShed;
const liveStock = policy => policy.stockBudgetMode === 'live';
const fixedBuysFeed = policy => policy.shopId === FEED_SHOP && policy.goodsId === FEED_GOODS;
const cubTypes = Object.freeze(Object.fromEntries(model.metadata.animals.flatMap(row =>
  [row.cub_item_id, row.giant_cub_item_id].filter(Boolean).map(id => [String(id), row.husbandry_type === '窝' ? 1 : 2]))));
const targetTypes = Object.freeze({ cubs: cubTypes, goods: Object.freeze(Object.fromEntries(model.metadata.goods
  .filter(row => cubTypes[row.item_id]).map(row => [String(row.id), cubTypes[row.item_id]]))) });
const positive = count => count > 0n ? count : 0n;
const least = (...counts) => counts.reduce((a, b) => a < b ? a : b);

function fixedTarget(policy, action) {
  return action === 'place' ? policy.cubId : policy.goodsId;
}

function fixedOwnedByStock(policy, action) {
  const type = targetTypes[action === 'place' ? 'cubs' : 'goods'][fixedTarget(policy, action)];
  return type !== undefined && stockEnabled(policy, type);
}

function fixedConfigured(policy, action) {
  return action === 'place' ? Boolean(policy.cubId && policy.ranchId && policy.cubDailyLimit)
    : Boolean(policy.goodsId && policy.currencyDailyLimit);
}

function slotEnabled(policy, slot) {
  if (slot?.key === 'shineGifts') return policy.harvest === true;
  if (!slot || (!policy[slot.key] && !(slot.feed && policy.growGrass))) return false;
  const { action } = slot;
  if (slot.shine) return true;
  if (slot.cans) return Boolean(policy.canRanchId && cans.selectedBuckets(policy).length
    && [1, 2, 3, 4].includes(policy.canStage) && policy.canDailyMinutes > 0 && (!policy.canRefill || policy.canRefillDailyLimit > 0));
  if (action === 'exchange') return (policy.marketAllGoods || policy.marketItemIds.length > 0)
    && Object.values(market.CURRENCIES).some(key => policy[key] > 0);
  if (slot.upgrade) return Boolean(policy.upgradeFacilityId && policy.upgradeDailyLimit
    && policy.upgradeTargetLevel >= 2 && policy.upgradeTargetLevel <= maxUpgradeLevel);
  if ((policy.smartFeed || policy.growGrass) && (action === 'addGrass' || (action === 'buy' && fixedBuysFeed(policy))))
    return false;
  if (action === 'addGrass') return policy.grassDailyLimit > 0;
  return !['place', 'buy'].includes(action) || (!fixedOwnedByStock(policy, action) && fixedConfigured(policy, action));
}

// Zero follows the current game's quota. A positive value is an optional
// account-wide budget, shared by all targets and retained across restarts.
function mosquitoAllowed(policy, usage) {
  const cap = policy.mosquitoDailyLimit;
  return Number.isSafeInteger(cap) && cap >= 0 && (cap === 0 || BigInt(usage.mosquito || 0) < BigInt(cap));
}

function actionSlot(action, index) {
  return index === undefined ? SLOTS.find(row => row.action === action) : SLOTS[index];
}

function isAutomaticActionEnabled(policy, action, index) {
  const slot = actionSlot(action, index);
  return policy.enabled && slotEnabled(policy, slot)
    && (slot.cans ? action === 'feedCan' || (action === 'fillCan' && policy.canRefill) : slot.upgrade ? upgradeActions.has(action)
      : slot.key === 'shineResearch' ? ['activateLab', 'research'].includes(action)
      : slot.feed ? ['addGrass', 'buy'].includes(action) : slot.type ? ['place', 'buy'].includes(action) : slot.action === action);
}

function normalizePolicy(value, { previous, fromStorage = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('牧场自动化设置无效');
  const result = { ...DEFAULT_POLICY };
  for (const key of Object.keys(result)) {
    if (value[key] === undefined) continue;
    if (key === 'upgradeAdditional') {
      if (!Array.isArray(value[key]) || value[key].length > 15) throw new Error('最多选择 16 座升级设施');
      result[key] = value[key].map(row => {
        if (!Number.isInteger(row?.targetLevel) || row.targetLevel < 2 || row.targetLevel > maxUpgradeLevel)
          throw new Error('请为每座设施选择有效目标等级');
        return { facilityId: model.positiveId(row.facilityId), targetLevel: row.targetLevel };
      });
    } else if (key === 'canAdditional') {
      if (!Array.isArray(value[key]) || value[key].length > 15) throw new Error('最多选择 16 个加速栏舍');
      result[key] = value[key].map(row => {
        if (![1, 2, 3, 4].includes(row?.stage)) throw new Error('请为每个栏舍选择加速阶段');
        return { ranchId: model.positiveId(row.ranchId), stage: row.stage };
      });
    } else if (key === 'canBucketIds') {
      if (value[key] === null) continue;
      if (!Array.isArray(value[key]) || value[key].length > BUCKETS.length || new Set(value[key]).size !== value[key].length
        || !value[key].every(id => BUCKETS.some(bucket => bucket.id === id)))
        throw new Error('请选择有效的罐头种类');
      result[key] = BUCKETS.filter(bucket => value[key].includes(bucket.id)).map(bucket => bucket.id);
    } else if (key === 'marketItemIds') {
      if (!Array.isArray(value[key]) || value[key].length > 50) throw new Error('请选择最多 50 种集市物品');
      result[key] = [...new Set(value[key].map(id => model.positiveId(id)))];
    } else if (key === 'stockBudgetMode') {
      if (!['live', 'manual'].includes(value[key])) throw new Error('补齐额度模式无效');
      result[key] = value[key];
    } else if (typeof result[key] === 'boolean') {
      if (typeof value[key] !== 'boolean') throw new Error('自动化开关无效');
      result[key] = value[key];
    } else if (typeof result[key] === 'number') {
      if (key.startsWith('can') && !Number.isSafeInteger(value[key])) throw new Error('罐头策略须填写整数');
      if (Object.values(market.RESERVES).includes(key) && !Number.isSafeInteger(value[key]))
        throw new Error('集市货币保留量须填写非负整数');
      if (key === 'smartFeedThreshold' && !Number.isSafeInteger(value[key]))
        throw new Error('智能供草的补草阈值必须为非负整数');
      if (key === 'mosquitoDailyLimit' && !Number.isSafeInteger(value[key]))
        throw new Error('放蚊子次数必须是非负整数');
      const n = Number(value[key]);
      if (!Number.isSafeInteger(n) || n < 0 || (key !== 'mosquitoDailyLimit' && n > 1000000000)) throw new Error('自动化数量或额度无效');
      result[key] = n;
    } else result[key] = value[key] === '' ? '' : model.positiveId(value[key]);
  }
  if (result.shineCollectSet && result.shineAnimal)
    throw new Error('收集四个品种与持续培育指定动物只能选择一项');
  if (result.shineColor > 5 || (result.shineAnimal && !shine.breeds.some(x => x.animalId === result.shineAnimal)))
    throw new Error('请选择可培育的动物和装扮加成');
  if (result.shineResearch && (!result.shineTicketLimit || (!result.shinePineLimit && !result.shineCouponLimit)))
    throw new Error('请设置每日金券上限，以及松果或点券上限');
  const rooms = cans.roomRules(result);
  if (result.canAdditional.length && (!result.canRanchId || ![1, 2, 3, 4].includes(result.canStage)))
    throw new Error('请先选择第一个加速栏舍和阶段');
  if (new Set(rooms.map(room => room.ranchId)).size !== rooms.length) throw new Error('同一加速栏舍只能选择一次');
  if (result.canEnabled) {
    const reserveKeys = result.canBucketIds === null ? [{ minutes: 'canReserveMinutes', items: 'canRefillReserve' }]
      : result.canBucketIds.map(id => cans.BUCKET_RESERVES[id]);
    if (!slotEnabled(result, canSlot) || reserveKeys.some(({ minutes, items }) => !Number.isInteger(value[minutes])
      || (result.canRefill && !Number.isInteger(value[items]))))
      throw new Error('请选择栏舍、阶段和罐头种类，并填写每日上限和各类保留量');
  }
  // 单桶字段只镜像仍获授权的第一项，旧面板不能沿用已取消的桶或较低的保留量。
  if (result.canBucketIds !== null) {
    result.canBucketId = result.canBucketIds[0] || '';
    const keys = cans.BUCKET_RESERVES[result.canBucketId];
    if (keys) {
      result.canReserveMinutes = result[keys.minutes];
      result.canRefillReserve = result[keys.items];
    }
  }
  if (result.friendMosquito && !result.mosquitoTarget)
    throw new Error('请指定放蚊子的牧场好友');
  const upgrades = upgradeTargets(result);
  if (new Set(upgrades.map(row => row.facilityId)).size !== upgrades.length) throw new Error('同一设施只能选择一次');
  if (result.upgradeEnabled && (!slotEnabled(result, upgradeSlot)
    || !['upgradeTargetLevel', 'upgradeDailyLimit', 'upgradeReserve'].every(key => Number.isInteger(value[key])))) {
    if (!fromStorage) throw new Error('请指定已建设施、目标等级、每日升级金券上限和金券保留量');
    result.upgradeEnabled = false;
  }
  if (result.growGrass && (result.grassLow < 1 || result.grassTarget <= result.grassLow
    || result.grassMaxPlots < 1 || result.grassMaxPlots > 99))
    throw new Error('自种牧草需要正数起种量、较高的停止量，以及 1 至 99 块的在田上限');
  if (result.marketDiscount < 1 || result.marketDiscount > 100 || result.marketPerItem < 1 || result.marketPerItem > 99)
    throw new Error('集市折扣应在 0.1 至 10 折之间，每种每轮 1 至 99 份');
  if (result.marketEnabled) {
    if (!slotEnabled(result, SLOTS.find(slot => slot.action === 'exchange')))
      throw new Error('请选择集市物品或全部商品，并设置至少一种货币的每日上限');
    if (result.marketAllGoods && [...Object.values(market.CURRENCIES), ...Object.values(market.RESERVES), 'marketPerItem', 'marketDiscount']
      .some(key => !Number.isInteger(value[key])))
      throw new Error('请填写每种货币的每日上限和保留量、最高折扣及每件商品最大份数');
  }
  if (result.purchaseCount < 1 || result.purchaseCount > 99)
    throw new Error('购买数量应为1至99');
  if (!['5', '6'].includes(result.shopId) || !['1007', '1002', '1005', '1008', '7002'].includes(result.currencyId))
    throw new Error('牧场商店或货币无效');
  const parkedGrass = previous?.grassEnabled && !previous.grassDailyLimit;
  if (result.grassEnabled && !result.smartFeed && !result.growGrass && !result.grassDailyLimit && !parkedGrass && !fromStorage)
    throw new Error('请设置每日补草上限');
  if (!fromStorage) {
    for (const [action, enabled, message] of [
      ['place', 'placeEnabled', '请设置放养目标和每日上限'],
      ['buy', 'buyEnabled', '请设置购买商品和每日费用上限'],
    ]) {
      if (!result[enabled] || fixedOwnedByStock(result, action) || fixedConfigured(result, action)
        || ((result.smartFeed || result.growGrass) && action === 'buy' && fixedBuysFeed(result))) continue;
      // A saved rule may leave stock ownership before its budget is configured.
      // Preserve the selection but let slotEnabled keep the rule inactive.
      const parked = previous?.[enabled] && !fixedConfigured(previous, action)
        && fixedTarget(previous, action) === fixedTarget(result, action);
      if (!parked) throw new Error(message);
    }
  }
  if (result.stockCoop || result.stockShed) {
    // Previously saved stock policies retain their caps and purchase authorization.
    if (value.stockBudgetMode === undefined) {
      result.stockBudgetMode = 'manual';
      if (value.buyMissingCubs === undefined) result.buyMissingCubs = false;
    }
    if (!liveStock(result)) {
      if (!result.cubDailyLimit) throw new Error('按栏舍补齐需要设置每日放养上限');
      if (result.buyMissingCubs && !result.currencyDailyLimit) throw new Error('缺口补购需要设置每日花费上限');
    }
  }
  return result;
}
const dayKey = model.ranchDay;

function remaining(policy, usage, action, id) {
  const prefix = { addGrass: 'grass', place: 'cub', buy: 'currency' }[action];
  const used = action === 'place' && (policy.stockCoop || policy.stockShed)
    ? Object.entries(usage).filter(([key]) => key.startsWith('place:')).reduce((total, [, count]) => total + BigInt(count), 0n)
    : BigInt(usage[`${action}:${id}`] || 0);
  return positive(BigInt(policy[`${prefix}DailyLimit`]) - used);
}

function vacancies(state, type) {
  const rooms = state.facilities.filter(room => room.moduleType === type + 5);
  if (new Set(rooms.map(room => room.id)).size !== rooms.length) return null;
  const open = [];
  let ready = false;
  for (const room of rooms) {
    if (room.state === 2 || room.state === 3) continue;
    const ranch = room.ranch;
    if (!room.active || !ranch || ranch.husbandryType !== type || !Number.isSafeInteger(ranch.capacity)
      || !Number.isSafeInteger(ranch.count) || ranch.capacity <= 0 || ranch.count < 0 || ranch.count > ranch.capacity
      || ranch.animals.length !== ranch.count || new Set(ranch.animals.map(animal => animal.id)).size !== ranch.count) return null;
    // Upgrade eligibility governs changing levels, not using an active room.
    // Only count the live stalls. Never project the next level's capacity.
    if (![0, 1, 2].includes(room.upgradeState)) return null;
    if (room.upgradeState !== 0 && room.capacity > 0 && room.capacity !== ranch.capacity) return null;
    ready = true;
    if (ranch.capacity > ranch.count) open.push({ id: room.id, count: BigInt(ranch.capacity - ranch.count) });
  }
  return { open, ready };
}

function availableCubs(state, type, allowGiant) {
  const amounts = new Map();
  for (const cub of state.cubs) {
    if (!allowGiant && model.giantCub(cub.id)) continue;
    if (cubTypes[cub.id] === type && !cub.locked) amounts.set(cub.id, (amounts.get(cub.id) || 0n) + BigInt(cub.count));
  }
  return amounts;
}

function cubNeed(policy, state, type, useLiveBudget = false) {
  const occupancy = vacancies(state, type);
  if (!occupancy) return { reason: 'facility_unconfirmed' };
  const { open: rooms, ready } = occupancy;
  if (!rooms.length) return { reason: ready ? 'full'
    : state.facilities.some(room => room.moduleType === type + 5) ? 'facility_inactive' : 'no_facility' };
  const amounts = availableCubs(state, type, policy.useGiantCubs === true);
  const free = rooms.reduce((total, room) => total + room.count, 0n);
  const reserve = id => !useLiveBudget && (stockEnabled(policy, type) || policy.placeEnabled && policy.cubId === id)
    ? BigInt(policy.cubReserve) : 0n;
  const usable = [...amounts].map(([id, amount]) => [id, positive(amount - reserve(id))]).filter(([, count]) => count > 0n);
  const missing = positive(free - usable.reduce((total, [, count]) => total + count, 0n));
  return { rooms, amounts, free, usable, missing, reserve };
}

function buyBudget(policy, state, usage, useLiveBudget = false) {
  const id = useLiveBudget ? STOCK_CURRENCY : policy.currencyId;
  const currency = state.currencies.find(item => item.id === id);
  const reserve = useLiveBudget ? 0n : BigInt(policy.currencyReserve);
  const available = currency ? BigInt(currency.available) - reserve : -1n;
  return { id, available, daily: useLiveBudget ? null : remaining(policy, usage, 'buy', id) };
}

function purchaseQuantity(budget, card, cap) {
  if (card?.remaining === '0') return { count: 0n, reason: 'shop_limit' };
  if (!card?.available || card.price?.id !== budget.id) return { count: 0n, reason: 'no_product' };
  if (cap <= 0n) return { count: 0n, reason: 'pack_exceeds_vacancy' };
  if (budget.available < 0n) return { count: 0n, reason: 'insufficient_balance' };
  let count = cap;
  let reason;
  const unit = BigInt(card.price.count);
  const limits = [
    [BigInt(card.maxCount), 'shop_limit'],
    [card.remaining === null ? cap : BigInt(card.remaining), 'shop_limit'],
    [unit > 0n ? budget.available / unit : cap, 'insufficient_balance'],
    [unit > 0n && budget.daily !== null ? budget.daily / unit : cap, 'buy_daily_limit'],
  ];
  for (const [limit, bound] of limits) {
    if (limit >= count) continue;
    count = limit;
    reason = bound;
  }
  return { count, reason };
}

function fixedBuy(policy, state, usage) {
  if (state.shop?.shopId !== policy.shopId) return { reason: 'no_product' };
  const cards = state.shop.goods.filter(row => row.id === policy.goodsId);
  const [card] = cards;
  if (cards.length !== 1) return { reason: cards.length ? 'shop_unconfirmed' : 'no_product' };
  if (!card.available) return { reason: card.remaining === '0' ? 'shop_limit' : 'no_product' };
  const requested = BigInt(policy.purchaseCount);
  const budget = buyBudget(policy, state, usage);
  const type = cubTypes[card.reward.id];
  let cap = requested;
  if (type) {
    const need = cubNeed(policy, state, type);
    if (need.reason) return { reason: need.reason };
    if (!need.missing) return { reason: 'inventory_covers_vacancy' };
    cap = least(requested, need.missing / BigInt(card.reward.count));
  }
  const { count, reason } = purchaseQuantity(budget, card, cap);
  if (!count || (!type && count !== requested)) return { reason };
  return { selected: { action: 'buy', input: { shopId: policy.shopId, goodsId: policy.goodsId, count: Number(count) } } };
}

function chooseStock(policy, state, type, usage, inventoryOnly = false) {
  if (policy.shineRaise && type === 1) {
    const priority = shine.inspect(policy, state, 'place');
    if (priority.selected) return { reason: 'shine_priority' };
    if (priority.reason === 'shine_shelf') return priority;
  }
  const useLiveBudget = liveStock(policy);
  const need = cubNeed(policy, state, type, useLiveBudget);
  if (need.reason) return { reason: need.reason };
  const quota = useLiveBudget ? need.free : remaining(policy, usage, 'place', '');
  if (!quota) return { reason: 'place_daily_limit' };
  if (need.usable.length) {
    const giant = need.usable.filter(([id]) => model.giantCub(id));
    const choices = giant.length ? giant : need.usable;
    if (!inventoryOnly && choices.length > 1 && state.shop?.shopId !== STOCK_SHOP) return { needsShop: 'place' };
    const levels = new Map();
    for (const card of state.shop?.goods || []) {
      const level = Number(card.requiredLevel);
      if (!card.animal || !card.price || !Number.isSafeInteger(level) || level < 1) continue;
      const known = levels.get(card.reward.id);
      levels.set(card.reward.id, known === undefined || known === level ? level : 0);
    }
    const levelFor = id => levels.get(String(model.cubAnimal(id).cub_item_id)) || 0;
    const [[itemId, count]] = choices.sort(([a, countA], [b, countB]) =>
      levelFor(b) - levelFor(a) || (countA === countB ? a.localeCompare(b) : countA > countB ? -1 : 1));
    const room = need.rooms.reduce((best, next) => next.count > best.count ? next : best);
    return { selected: { action: 'place', input: { ranchId: room.id, itemId, count: Number(least(count, room.count, quota, 50n)) } } };
  }
  if (inventoryOnly || !policy.buyMissingCubs) return { reason: 'no_inventory' };
  const missing = least(need.missing, quota);
  const budget = buyBudget(policy, state, usage, useLiveBudget);
  if (missing <= 0n) return { reason: 'inventory_covers_vacancy' };
  if (budget.daily === 0n) return { reason: 'buy_daily_limit' };
  if (budget.available <= 0n) return { reason: 'insufficient_balance' };
  if (state.shop?.shopId !== STOCK_SHOP) return { needsShop: 'buy' };
  if (new Set(state.shop.goods.map(card => card.id)).size !== state.shop.goods.length) return { reason: 'shop_unconfirmed' };
  // The live unlock level takes precedence. The cub IDs follow progression within each husbandry type.
  const matching = state.shop.goods.filter(card => cubTypes[card.reward.id] === type
    && card.price?.id === budget.id && BigInt(card.price.count) > 0n);
  const candidates = matching.filter(card => card.available)
    .sort((a, b) => Number(b.requiredLevel ?? 0) - Number(a.requiredLevel ?? 0) || Number(b.reward.id) - Number(a.reward.id));
  if (!candidates.length) return { reason: matching.some(card => card.remaining === '0') ? 'shop_limit' : 'no_product' };
  let reason;
  for (const card of candidates) {
    const perUnit = BigInt(card.reward.count);
    const quantity = purchaseQuantity(budget, card, least(99n, missing / perUnit));
    if (quantity.count > 0n) {
      if ((need.amounts.get(card.reward.id) || 0n) + quantity.count * perUnit > need.reserve(card.reward.id))
        return { selected: { action: 'buy', input: { shopId: STOCK_SHOP, goodsId: card.id, count: Number(quantity.count) } } };
      reason ||= 'inventory_reserve';
    } else reason ||= quantity.reason;
  }
  return { reason };
}

function feedDemand(state, topUp = false, threshold = 0) {
  const rooms = state.facilities.filter(row => row.moduleType === 6 || row.moduleType === 7);
  const machines = state.facilities.filter(row => row.moduleType === 8);
  if (new Set([...rooms, ...machines].map(row => row.id)).size !== rooms.length + machines.length)
    return { reason: 'facility_unconfirmed' };

  let animals = 0;
  for (const room of rooms) {
    if (room.state === 2 || room.state === 3) continue;
    const ranch = room.ranch;
    if (!room.active || !ranch || ranch.husbandryType !== room.moduleType - 5
      || !Number.isSafeInteger(ranch.capacity) || ranch.capacity < 1
      || !Number.isSafeInteger(ranch.count) || ranch.count < 0 || ranch.count > ranch.capacity
      || !Array.isArray(ranch.animals) || ranch.animals.length !== ranch.count
      || new Set(ranch.animals.map(animal => animal.id)).size !== ranch.count)
      return { reason: 'facility_unconfirmed' };
    animals += ranch.count;
  }
  if (!animals) return { reason: 'no_animals' };
  return eligibleFeedMachines(machines, topUp, threshold);
}

function eligibleFeedMachines(machines, topUp = false, threshold = 0) {
  const deficits = [];
  let ready = false;
  for (const machine of machines) {
    if (machine.state === 2 || machine.state === 3) continue;
    const feed = machine.feed;
    // A default-decoded empty submessage also has count zero. Require a real status before refilling zero.
    if (!machine.active || ![0, 1, 2].includes(machine.upgradeState) || !feed
      || !Number.isSafeInteger(machine.capacity) || machine.capacity <= 0
      || !Number.isSafeInteger(feed.count) || feed.count < 0 || feed.count > machine.capacity
      || (feed.count === 0 && (!Number.isSafeInteger(feed.status) || feed.status <= 0)))
      return { reason: 'facility_unconfirmed' };
    ready = true;
    if (feed.count < machine.capacity && (topUp || feed.count <= threshold))
      deficits.push({ machine, deficit: BigInt(machine.capacity - feed.count) });
  }
  if (!deficits.length) return { reason: ready ? 'grass_sufficient' : 'no_facility' };
  deficits.sort((a, b) => a.machine.feed.count - b.machine.feed.count || a.machine.id.localeCompare(b.machine.id, 'en', { numeric: true }));
  return { deficits };
}

function chooseSmartFeed(policy, state, inventoryOnly = false) {
  if (!policy.smartFeed && !policy.growGrass) return {};
  const { deficits, reason } = feedDemand(state, policy.growGrass, policy.smartFeedThreshold);
  if (reason) return { reason };
  if (!/^\d+$/.test(String(state.grass))) return { reason: 'facility_unconfirmed' };
  const inventory = BigInt(state.grass);
  const [{ machine, deficit }] = deficits;
  const fromBag = inventory > 0n ? { selected: { action: 'addGrass',
    input: { facilityId: machine.id, count: Number(least(inventory, deficit)) } }, urgent: true } : null;
  if (policy.growGrass || inventory >= deficit || inventoryOnly) return fromBag || { reason: 'no_grass' };

  const budget = buyBudget(policy, state, {}, true);
  if (budget.available <= 0n) return fromBag || { reason: 'insufficient_balance' };
  if (state.shop?.shopId !== FEED_SHOP) return { needsShop: true };
  const cards = state.shop.goods.filter(card => card.id === FEED_GOODS);
  const [card] = cards;
  if (cards.length > 1) return fromBag || { reason: 'shop_unconfirmed' };
  if (!card || card.reward?.id !== FEED_ITEM || card.price?.id !== STOCK_CURRENCY
    || BigInt(card.reward.count) <= 0n || BigInt(card.price.count) <= 0n)
    return fromBag || { reason: 'no_product' };
  const missing = deficits.reduce((total, row) => total + row.deficit, 0n) - inventory;
  const quantity = purchaseQuantity(budget, card, least(SHOP_BATCH, missing / BigInt(card.reward.count)));
  if (!quantity.count)
    return fromBag || { reason: quantity.reason === 'pack_exceeds_vacancy' ? 'grass_pack_exceeds_deficit' : quantity.reason };
  return { selected: { action: 'buy', input: { shopId: FEED_SHOP, goodsId: FEED_GOODS, count: Number(quantity.count) } } };
}

// Keep this list explicit. Other slots can share an action name (e.g. shineRaise)
// or a switch (e.g. harvest also enables display gifts).
const quietActions = new Map([
  ['harvest', 'harvest'], ['smartFeed', 'addGrass'], ['grassEnabled', 'addGrass'],
  ['stockCoop', 'place'], ['stockShed', 'place'], ['placeEnabled', 'place'],
]);
const quietSlots = SLOTS.flatMap((slot, index) => quietActions.has(slot.key) ? [index] : []);
function quietAction(index, action) {
  return !!action && quietActions.get(SLOTS[index]?.key) === action;
}

function allowance(policy, plan, raw, usage, slot, now, nextCanRanchId, inventoryOnly = false) {
  if (inventoryOnly && !quietAction(slot, plan.action)) return false;
  if (!isAutomaticActionEnabled(policy, plan.action, slot)) return false;
  const currentSlot = actionSlot(plan.action, slot);
  if (currentSlot.key === 'albumRewards') {
    const reward = model.normalizeState(raw, now).album?.reward;
    return plan.action === 'claimAlbum' && plan.payload?.type === 102 && !plan.costItems.length && !!reward
      && JSON.stringify(plan.albumLevels) === JSON.stringify(reward.levels)
      && JSON.stringify(plan.expectedRewards) === JSON.stringify(reward.items);
  }
  if (currentSlot.shine) return shine.allows(policy, model.normalizeState(raw, now), plan, usage);
  if (currentSlot.cans) {
    const next = cans.planStep(raw, now, policy, usage, nextCanRanchId).plan;
    // A shorter remaining phase may cost less, but the approved target and batch cannot change.
    return next?.action === plan.action && plan.count === 1 && next.bucketId === plan.bucketId
      && JSON.stringify(next.canTarget) === JSON.stringify(plan.canTarget)
      && JSON.stringify(next.payload) === JSON.stringify(plan.payload) && next.seconds === plan.seconds
      && plan.costItems.length === 1 && plan.costItems[0].id === next.costItems[0].id
      && BigInt(next.costItems[0].count) <= BigInt(plan.costItems[0].count);
  }
  if (plan.action === 'exchange') {
    const candidate = market.inspect(policy, model.normalizeState(raw, now), usage).selected;
    return candidate?.input.count === plan.count && candidate.input.goodsId === plan.payload.goods_id
      && JSON.stringify(candidate.input.terms) === JSON.stringify(plan.marketTerms);
  }
  if (currentSlot.upgrade) {
    const target = upgradeTargets(policy).find(row => row.facilityId === plan.upgradeTarget?.instanceId);
    if (!target || plan.count !== 1 || !raw.facilityDetail || plan.upgradeTarget.toLevel > target.targetLevel) return false;
    const candidate = inspectUpgrade(target, model.normalizeState(raw, now)).selected;
    if (candidate?.action !== plan.action || plan.payload.inst_id !== target.facilityId) return false;
    if (plan.action === 'completeUpgrade') return plan.costItems.length === 0;
    const [cost] = plan.costItems;
    if (raw.facilityDetail.upgrade_cost?.length !== 1 || plan.costItems.length !== 1 || cost.id !== STOCK_CURRENCY) return false;
    const count = BigInt(cost.count);
    return count + BigInt(usage['upgrade:1007'] || 0) <= BigInt(policy.upgradeDailyLimit)
      && BigInt(model.balance(raw.bag, STOCK_CURRENCY).available) - count >= BigInt(policy.upgradeReserve);
  }
  if (currentSlot.key === 'eggSale') return plan.taskSale?.id === model.EGG_SALE_TASK
    && plan.costItems.every(row => row.id === model.EGG_ITEM);
  if (currentSlot.key === 'sellProducts') return plan.productSale === true && plan.costItems.length > 0;
  if (plan.action === 'placeMosquito') return plan.payload.host_gid === policy.mosquitoTarget
    && plan.count === 1 && !plan.costItems.length && mosquitoAllowed(policy, usage);
  if (currentSlot.friend) return !!plan.payload.host_gid && plan.costItems.length === 0;
  if (currentSlot.feed || currentSlot.type || plan.action === 'buy' || plan.action === 'addGrass') {
    const state = model.normalizeState(raw, now);
    const candidate = currentSlot.feed ? chooseSmartFeed(policy, state, plan.action === 'addGrass').selected
      : plan.action === 'addGrass' ? chooseAction(policy, state, slot, usage)
      : currentSlot.type ? chooseStock(policy, state, currentSlot.type, usage, inventoryOnly).selected : fixedBuy(policy, state, usage).selected;
    if (candidate?.action !== plan.action
      || (currentSlot.feed ? plan.count > candidate.input.count : plan.count !== candidate.input.count)) return false;
    if (plan.action === 'buy' && (plan.payload.goods_id !== candidate.input.goodsId || String(raw.shopId) !== candidate.input.shopId)) return false;
    if (plan.action === 'addGrass' && plan.payload.instance_id !== candidate.input.facilityId) return false;
    if (plan.action === 'place' && (plan.costItems[0]?.id !== candidate.input.itemId
      || plan.payload.items.some(row => row.ranch_inst_id !== candidate.input.ranchId
        || (model.giantCub(candidate.input.itemId) ? row.giant_cub_item_id !== candidate.input.itemId : row.giant_cub_item_id)))) return false;
  } else {
    if (plan.action !== currentSlot.action) return false;
    if (plan.action === 'place' && (plan.costItems[0]?.id !== policy.cubId
      || plan.payload.items.some(row => row.ranch_inst_id !== policy.ranchId)
      || !raw.cells.facilities.some(row => String(row.instance_id) === policy.ranchId && row.state === 1))) return false;
  }

  const useLiveBudget = currentSlot.feed || (currentSlot.type && liveStock(policy));
  const currencyId = useLiveBudget ? STOCK_CURRENCY : policy.currencyId;
  for (const cost of plan.costItems) {
    const prefix = { addGrass: 'grass', place: 'cub', buy: 'currency' }[plan.action];
    if (!prefix || (plan.action === 'addGrass' && cost.id !== '7001') || (plan.action === 'buy' && cost.id !== currencyId)) return false;
    const { id } = cost;
    const count = BigInt(cost.count);
    const reserve = useLiveBudget ? 0n : BigInt(policy[`${prefix}Reserve`]);
    if ((!useLiveBudget && count > remaining(policy, usage, plan.action, id))
      || BigInt(model.balance(raw.bag, id).available) - count < reserve) return false;
  }
  return true;
}

function chooseAction(policy, state, slot, usage = {}) {
  if (!slotEnabled(policy, SLOTS[slot])) return null;
  const { action, type, feed } = SLOTS[slot];
  if (SLOTS[slot].shine) return shine.inspect(policy, state, action, usage).selected || null;
  if (action === 'exchange') return market.inspect(policy, state, usage).selected;
  if (feed) return chooseSmartFeed(policy, state).selected;
  if (type) return chooseStock(policy, state, type, usage).selected;
  if (action === 'harvest' && (state.animals.some(x => x.canHarvest) || state.facilities.some(x => x.ranch?.shelves.some(s => s.canCollect)))) return { action, input: { all: true } };
  if (action === 'produce' && state.animals.some(x => x.canProduce)) return { action, input: { all: true } };
  if (action === 'clean' && state.facilities.some(x => x.ranch?.hazards.length)) return { action, input: {} };
  if (action === 'claimAlbum' && state.album?.canClaim && state.album.reward) return { action, input: {} };
  if (action === 'claimMallGift' && state.mallGift?.status === 'ready') return { action, input: {} };
  if (action === 'claimTasks' && state.tasks?.some(x => x.canClaim)) return { action, input: { all: true } };
  if (SLOTS[slot].key === 'sellProducts') {
    if (model.automaticSaleItems(state, policy.eggSale).length)
      return { action, input: { autoProducts: true, deferEggs: policy.eggSale } };
  } else if (SLOTS[slot].key === 'eggSale') {
    const task = model.eggSaleTask(state.tasks);
    if (task?.unlocked && !task.claimed && !task.canClaim && state.inventory?.some(row => row.id === model.EGG_ITEM && row.canSell))
      return { action, input: { taskId: task.id } };
  }
  if (action === 'buy') return fixedBuy(policy, state, usage).selected;
  if (action === 'addGrass') {
    const facility = eligibleFeedMachines(state.facilities.filter(row => row.moduleType === 8)).deficits?.[0]?.machine;
    const count = facility ? Math.min(facility.capacity - facility.feed.count, Math.max(0, Number(state.grass) - policy.grassReserve), Number(remaining(policy, usage, 'addGrass', '7001'))) : 0;
    if (count > 0) return { action, input: { facilityId: facility.id, count } };
  }
  if (action === 'place') {
    const facility = state.facilities.find(x => x.id === policy.ranchId && x.active && x.ranch);
    const available = state.cubs.filter(x => x.id === policy.cubId && !x.locked).reduce((n, x) => n + BigInt(x.count), 0n);
    const usable = positive(available - BigInt(policy.cubReserve));
    const count = facility ? Math.min(facility.ranch.capacity - facility.ranch.count, Number(least(usable, remaining(policy, usage, 'place', policy.cubId), 50n))) : 0;
    if (count > 0) return { action, input: { ranchId: policy.ranchId, itemId: policy.cubId, count } };
  }
  return null;
}
function upgradeTargets(policy) {
  return [{ facilityId: policy.upgradeFacilityId, targetLevel: policy.upgradeTargetLevel }, ...(policy.upgradeAdditional || [])];
}

function inspectUpgrade({ facilityId, targetLevel }, state) {
  const matches = state.facilities.filter(row => row.id === facilityId);
  const [facility] = matches;
  if (matches.length !== 1 || !facility.active) return { reason: 'facility_unconfirmed' };
  if (!facility.maxLevel || targetLevel > facility.maxLevel) return { reason: 'upgrade_unavailable' };
  const step = facility.upgrade;
  if (facility.level >= targetLevel) return { reason: 'upgrade_target_reached' };
  if (!step?.nextLevel || step.nextLevel > targetLevel) return { reason: 'upgrade_unavailable' };
  const action = step.canComplete ? 'completeUpgrade' : step.canStart ? 'upgrade' : null;
  return action ? { selected: { action, input: { facilityId: facility.id } } }
    : { reason: step.status === 'in_progress' ? 'upgrade_in_progress' : 'upgrade_unavailable' };
}

function inspectAction(policy, state, slot, usage, inventoryOnly = false) {
  const config = SLOTS[slot];
  if (!slotEnabled(policy, config)) return {};
  if (config.shine) return shine.inspect(policy, state, config.action, usage);
  if (config.upgrade) {
    const targets = upgradeTargets(policy);
    const start = targets.findIndex(row => row.facilityId === state.nextUpgrade);
    const ordered = start > 0 ? [...targets.slice(start), ...targets.slice(0, start)] : targets;
    const choices = ordered.map(row => inspectUpgrade(row, state));
    const finish = choices.find(row => row.selected?.action === 'completeUpgrade');
    if (finish) return finish;
    const choice = choices.find(row => row.selected) || choices.find(row => row.reason !== 'upgrade_target_reached') || choices[0];
    if (choice.selected && BigInt(usage?.['upgrade:1007'] || 0) >= BigInt(policy.upgradeDailyLimit))
      return { reason: 'upgrade_limit' };
    return choice;
  }
  if (config.action === 'exchange') return market.inspect(policy, state, usage);
  if (config.feed) return chooseSmartFeed(policy, state, inventoryOnly);
  if (config.type) return chooseStock(policy, state, config.type, usage, inventoryOnly);
  if (config.action === 'buy') return fixedBuy(policy, state, usage);
  const selected = chooseAction(policy, state, slot, usage);
  if (selected) return { selected };
  if (config.key === 'eggSale') {
    const task = model.eggSaleTask(state.tasks);
    return task?.unlocked && !task.claimed && !task.canClaim ? { reason: 'no_sellable_eggs' } : {};
  }
  if (config.key === 'albumRewards') {
    if (!state.album?.unlocked) return { reason: 'album_locked' };
    return { reason: state.album.canClaim ? 'album_levels_unavailable' : 'album_collected' };
  }
  if (config.key === 'mallGift') return { reason: {
    claimed: 'mall_gift_claimed', unavailable: 'mall_gift_unavailable', unconfirmed: 'mall_gift_unconfirmed', unknown: 'result_unconfirmed',
  }[state.mallGift?.status] };
  if (config.key === 'sellProducts') return { reason: 'no_sellable_products' };
  if (config.action === 'place') {
    const room = state.facilities.find(row => row.id === policy.ranchId && row.active && row.ranch);
    if (!room) return { reason: 'no_facility' };
    if (room.ranch.count >= room.ranch.capacity) return { reason: 'full' };
    if (!remaining(policy, usage, 'place', policy.cubId)) return { reason: 'place_daily_limit' };
    return { reason: 'no_inventory' };
  }
  if (config.action === 'addGrass') {
    const { reason } = eligibleFeedMachines(state.facilities.filter(row => row.moduleType === 8));
    if (reason) return { reason };
    if (!remaining(policy, usage, 'addGrass', '7001')) return { reason: 'grass_daily_limit' };
    return { reason: 'no_grass' };
  }
  return {};
}

module.exports = { DEFAULT_POLICY, SLOTS, STOCK_SHOP, FEED_SHOP, FEED_GOODS, targetTypes, normalizePolicy, dayKey, mosquitoAllowed, allowance, chooseAction,
  upgradeTargets, chooseStock, chooseSmartFeed, feedDemand, quietAction, quietSlots, inspectAction, slotEnabled, isAutomaticActionEnabled, upgradeActions };
