'use strict';

const { createFeatureJournal, isInt } = require('./feature-journal');
const { getItemById, getItemImageById, getPlantBySeedId } = require('../config/gameConfig');
const { walletBalance } = require('./manual-commerce');

const currencies = { 1001: '金币', 1014: '穗华', 1004: '钻石' };
const budget = () => ({ 1001: 0, 1004: 0, 1014: 0 });
const dayOf = at => new Date(at + 28800000).toISOString().slice(0, 10);
const isSeed = id => isInt(id, 1) && (getItemById(id)?.type === 5 || getPlantBySeedId(id)?.seed_id === id);
const isPolicy = policy => (policy?.smart == null || typeof policy.smart === 'boolean') && typeof policy?.enabled === 'boolean' && isInt(policy.perSlot, 1, 99)
  && Array.isArray(policy.seedIds) && policy.seedIds.length <= 500 && policy.seedIds.every(id => isInt(id, 1))
  && Object.keys(currencies).every(id => isInt(policy.budget?.[id], 0, 1_000_000_000))
  && (!policy.smart || (policy.budget[1004] === 0 && policy.budget[1014] === 0))
  && (!policy.enabled || Object.keys(currencies).some(id => policy.budget[id] > 0));
const isOrder = row => isInt(row?.slot, 1, 999) && isInt(row.ends, 1) && isInt(row.seed, 1)
  && isInt(row.quantity, 1, 99) && isInt(row.remaining, row.quantity)
  && Object.hasOwn(currencies, row.currency) && isInt(row.unit, 1)
  && ['reserved', 'confirmed', 'observed', 'rejected', 'retired'].includes(row.status);
const schema = {
  initial: () => ({ policy: { enabled: false, smart: false, perSlot: 1, seedIds: [], budget: budget() },
    day: '', spent: budget(), orders: [] }),
  validate: r => isPolicy(r.policy) && typeof r.day === 'string' && Array.isArray(r.orders) && r.orders.length <= 100
    && r.orders.every(isOrder) && Object.keys(currencies).every(id => isInt(r.spent?.[id])),
  active: r => r.policy.enabled || r.orders.some(o => o.status === 'reserved'),
};

function policyFrom(request) {
  const input = request?.policy;
  if (!isPolicy(input) || (input.enabled && !input.seedIds.every(isSeed))) throw new Error('请检查每日预算、种子和每格数量');
  if (input.enabled && input.budget[1004] > 0 && request.allowDiamonds !== true)
    throw new Error('需要单独确认钻石预算');
  return { enabled: input.enabled, smart: input.smart === true, perSlot: input.perSlot, seedIds: [...new Set(input.seedIds)],
    budget: Object.fromEntries(Object.keys(currencies).map(id => [id, input.budget[id]])) };
}

function decodeShop(value) {
  const ends = Number(value?.rotation?.ends);
  const raw = value?.slots;
  if (!Array.isArray(raw) || raw.length > 100 || !isInt(ends, 1, 9999999999)) throw new Error('稀有商店未返回轮换时间或有效货架');
  const slots = raw.map(s => {
    const seed = Number(s.seed);
    const slot = Number(s.slot ?? 0);
    const currency = Number(s.currency);
    const unit = Number(s.unit);
    const remaining = Number(s.remaining ?? 0);
    const limit = Number(s.limit);
    const valid = isSeed(seed) && isInt(remaining, 0, 10000) && isInt(limit, Math.max(remaining, 1), 10000)
      && Object.hasOwn(currencies, currency) && isInt(unit, 1, 1_000_000_000);
    const discount = /^(?:[1-9](?:\.\d)?|10)$/.test(s.discount) ? Number(s.discount) : 10;
    return { slot, seed, remaining, limit, unit, currency, valid, discount, name: getItemById(seed)?.name || getPlantBySeedId(seed)?.name || '未知种子',
      image: getItemImageById(seed) || '', currencyName: currencies[currency] || '未知货币' };
  });
  if (slots.some(s => !isInt(s.slot, 1, 999)) || new Set(slots.map(s => s.slot)).size !== slots.length)
    throw new Error('稀有商店货架编号异常');
  return { ends, slots };
}

async function getBalance(currency, at) {
  if (currency !== 1014) {
    const value = walletBalance(currency);
    return value.known ? BigInt(value.amount) : null;
  }
  const warehouse = require('./warehouse');
  const bag = await warehouse.getBag();
  if (!Array.isArray(bag?.item_bag?.items) && !Array.isArray(bag?.items)) return null;
  let total = 0n;
  for (const item of warehouse.getBagItems(bag)) {
    if (Number(item.id) !== currency || item.is_locked || item.locked) continue;
    if (Number(item.expire_time) > 0 && Number(item.expire_time) <= at / 1000 + 60) continue;
    if (!/^\d+$/.test(String(item.count))) return null;
    total += BigInt(item.count);
  }
  return total;
}

function rollDay(record, now) {
  const day = dayOf(now);
  if (record.day && day < record.day) throw new Error('服务器时间正在校准，请稍后重试');
  if (record.day !== day) {
    record.day = day;
    record.spent = budget();
  }
  // Keep each rotation's reservations through midnight, even if the budget resets.
  record.orders = record.orders.filter(order => order.ends * 1000 > now);
}

function ownerOrder(record, shop, slot) {
  return record.orders.find(row => row.ends === shop.ends && row.slot === slot.slot);
}

function inspect(record, shop, now) {
  let changed = false;
  for (const slot of shop.slots) {
    const order = ownerOrder(record, shop, slot);
    if (slot.valid && order?.status === 'reserved' && order.seed === slot.seed && order.unit === slot.unit
      && order.currency === slot.currency && slot.remaining === order.remaining - order.quantity) {
      order.status = 'observed';
      changed = true;
    } else if (order?.status === 'reserved' && now - order.at >= 120000) {
      // Retire the write without claiming a credit. The reservation still
      // protects this slot until its rotation and counts against the daily cap.
      order.status = 'retired';
      changed = true;
    }
    slot.outcome = order?.status ?? '';
  }
  return changed;
}

function sameOffer(a, b) {
  return b?.valid && a.seed === b.seed && a.currency === b.currency && a.unit === b.unit
    && a.remaining === b.remaining && a.limit === b.limit;
}

async function readStock(now) {
  const warehouse = require('./warehouse');
  const bag = await warehouse.getBag(10000);
  if (!Array.isArray(bag?.item_bag?.items) && !Array.isArray(bag?.items)) throw new Error('未取得背包');
  const totals = new Map();
  for (const stack of warehouse.getBagItems(bag)) {
    const seed = Number(stack.id);
    if (!isSeed(seed) || stack.is_locked || stack.locked) continue;
    if (Number(stack.expire_time) > 0 && Number(stack.expire_time) <= now / 1000 + 60) continue;
    const next = (totals.get(seed) || 0) + Number(stack.count);
    if (!isInt(next)) throw new Error('背包库存异常');
    totals.set(seed, next);
  }
  return totals;
}

// Aim for a small usable stock, prioritizing missing varieties and then the
// best discount. The published unit price already includes the discount.
function rankStock(record, shop, totals, balance) {
  const cap = BigInt(record.policy.budget[1001]);
  const spent = BigInt(record.spent[1001]);
  const tenth = (balance + spent) / 10n;
  const remaining = Number((cap < tenth ? cap : tenth) - spent);
  const target = record.policy.perSlot;
  for (const slot of shop.slots) {
    slot.owned = totals.get(slot.seed) || 0;
    const reserved = record.orders.some(row => row.seed === slot.seed && row.status !== 'rejected');
    slot.wanted = slot.currency !== 1001 || reserved || !slot.valid ? 0
      : Math.max(0, Math.min(quantity(record, slot), target - slot.owned, Math.floor(remaining / slot.unit)));
  }
  const ranked = shop.slots.filter(s => s.wanted).sort((a, b) => a.owned - b.owned || a.discount - b.discount || a.unit - b.unit || a.slot - b.slot);
  shop.recommendation = ranked.length ? `优先补充${ranked[0].name} × ${ranked[0].wanted}，背包现有 ${ranked[0].owned} 颗`
    : '当前没有需要补充且符合预算的品种，换货后自动再看';
  return ranked;
}

function quantity(record, slot) {
  const { policy } = record;
  if (!policy.enabled || !slot.valid || !slot.remaining || slot.outcome
    || (policy.seedIds.length && !policy.seedIds.includes(slot.seed))) return 0;
  const left = policy.budget[slot.currency] - record.spent[slot.currency];
  return Math.max(0, Math.min(slot.remaining, policy.perSlot, Math.floor(left / slot.unit)));
}

function matches(reply, order) {
  return Number(reply?.received?.id) === order.seed && Number(reply.received.count) === order.quantity
    && Number(reply?.paid?.id) === order.currency && Number(reply.paid.count) === order.quantity * order.unit
    && (!reply.slot || (Number(reply.slot.slot ?? 0) === order.slot && Number(reply.slot.seed) === order.seed
      && Number(reply.slot.remaining ?? 0) === order.remaining - order.quantity))
    && (!reply.rotation?.ends || Number(reply.rotation.ends) === order.ends);
}

function createRareShop(deps = {}) {
  const run = createFeatureJournal('rare', deps);
  const balance = deps.balance || getBalance;
  const inventory = deps.inventory || readStock;
  async function operate(ctx, command, request) {
    const { record, save, now, read, write } = ctx;
    const settings = () => ({ policy: record.policy, revision: ctx.revision(), spent: record.spent, day: record.day,
      selected: record.policy.seedIds.map(id => ({ id, name: getItemById(id)?.name || getPlantBySeedId(id)?.name || `种子 ${id}` })) });
    const before = record.orders.length;
    rollDay(record, now());
    if (record.orders.length !== before) save();
    if (command === 'configure') {
      ctx.update(request, policyFrom(request));
      return settings();
    }
    const query = async () => decodeShop(await read('RefreshShopInfo', { shop: 8 }));
    let shop;
    try {
      shop = await query();
    } catch {
      return { ...settings(), notice: '暂时读不到稀有货架，请稍后刷新。仍可关闭自动购买。' };
    }
    if (inspect(record, shop, now())) save();
    const panel = () => ({ ...settings(), shop, now: now() });
    const rotating = () => shop.ends * 1000 - now() < 60_000 || dayOf(now() + 30_000) !== record.day;
    if (!record.policy.enabled || rotating()) return panel();
    let offers = shop.slots;
    if (record.policy.smart && offers.some(slot => quantity(record, slot))) {
      try {
        const available = await balance(1001, now());
        if (available == null) throw new Error('金币余额不可读');
        offers = rankStock(record, shop, await inventory(now()), available);
        ctx.assertCurrent();
      } catch {
        ctx.assertCurrent();
        return { ...panel(), notice: '背包或金币余额暂不可读，跳过本轮，稍后自动再查' };
      }
    }
    if (command === 'panel') return panel();
    if (record.orders.length >= 100) return { ...panel(), notice: '本轮操作记录已满，暂停购买' };
    for (const slot of offers) {
      const wanted = record.policy.smart ? slot.wanted : quantity(record, slot);
      if (!wanted) continue;
      const available = await balance(slot.currency, now());
      ctx.assertCurrent();
      if (available == null || available < BigInt(slot.unit)) continue;
      const count = Number(BigInt(wanted) < available / BigInt(slot.unit) ? BigInt(wanted) : available / BigInt(slot.unit));
      // The purchase request only accepts the slot. Check identity and all terms again immediately before dispatch.
      const fresh = await query();
      const offer = fresh.slots.find(other => other.slot === slot.slot);
      if (shop.ends !== fresh.ends || !sameOffer(slot, offer) || rotating()) return { ...panel(), changed: true };
      const { seed, unit, currency, remaining } = slot;
      if (record.policy.smart) {
        const current = await balance(1001, now());
        const spent = BigInt(record.spent[1001]);
        if (current == null || (spent + BigInt(unit * count)) * 10n > current + spent || rotating()) return panel();
      }
      const order = { at: now(), ends: shop.ends, slot: slot.slot, seed, unit, currency, remaining, quantity: count, status: 'reserved' };
      const cost = unit * count;
      record.orders.push(order);
      record.spent[currency] += cost;
      const { reply, unsent, rejected } = await write('RefreshShopBuy', { shop: 8, source: 1, slot: slot.slot, quantity: count });
      if (unsent || rejected) {
        record.spent[currency] -= cost;
        if (unsent) record.orders.pop();
        else order.status = 'rejected';
      } else if (matches(reply, order)) {
        order.status = 'confirmed';
        require('./warehouse').invalidatePanelBagCache?.();
      }
      slot.outcome = order.status;
      save();
      const message = unsent ? '' : order.status === 'confirmed'
        ? `稀有商店购入 ${slot.name} × ${count}，消耗 ${cost} ${slot.currencyName}`
        : rejected ? `稀有商店拒绝购买 ${slot.name}，本轮跳过该格`
          : `${slot.name} 本次回执不完整，已预留预算并停止购买该格`;
      return { ...panel(), message, attempted: true };
    }
    return panel();
  }
  return {
    panel: () => run(schema, ctx => operate(ctx, 'panel')),
    configure: request => run(schema, ctx => operate(ctx, 'configure', request)),
    tick: current => run(schema, ctx => operate(ctx, 'tick'), current),
  };
}

module.exports = { createRareShop, decodeShop };
