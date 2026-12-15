'use strict';

// 仓鼠驿站按期、轮次换货。普通商店的 BuyGoods 不携带轮次，不能用于集市。
const SCHEMA = `
message MarketPeriod {
    int64 shop_id = 1; bool present = 2; int64 period_day = 3; int32 round_index = 4;
    int64 shop_start_time = 6; int64 shop_end_time = 7;
}
message MarketCard {
    int32 shelf_id = 1; int32 slot = 2; int64 item_id = 3; int64 item_count = 4;
    int64 cost_item_id = 5; int64 cost_count = 6; int64 discount_price = 7;
    int64 discount_start_time = 8; int64 discount_end_time = 9;
    int64 limit_count = 10; int64 limit_used = 11; repeated ShowCond buy_conds = 12; int64 goods_id = 13;
}
message MarketShelf { int32 shelf_id = 1; string shelf_name = 2; }
message MarketRequest { int64 shop_id = 1; }
message MarketReply {
    bool opened = 1; bool present = 2; int64 period_day = 3; int32 round_index = 4;
    repeated MarketShelf shelves = 5; repeated MarketCard goods = 6;
}
message ExchangeRequest { int64 goods_id = 1; int32 count = 2; int64 period_day = 3; int32 round_index = 4; }
message ExchangeReply { MarketCard card = 1; repeated Item awards = 2; }`;
const service = 'gamepb.shoppb.ShopService';
const ROUTES = {
  ranchMarket: { service, method: 'RotationShopInfo', request: 'MarketRequest', reply: 'MarketReply', writing: false },
  exchange: { service, method: 'RotationBuyGoods', request: 'ExchangeRequest', reply: 'ExchangeReply', writing: true },
};
const CURRENCIES = { '7002': 'marketDungLimit', '1007': 'marketTicketLimit', '1008': 'marketPineLimit' };
const whole = n => /^\d{1,19}$/.test(String(n)) && BigInt(n) <= 9223372036854775807n;
const validTime = n => whole(n) && Number.isSafeInteger(Number(n) * 1000);
const nowSec = at => Math.floor(at / 1000);
function open(period, at) {
  return period?.shop_id === '7' && period.present === true && whole(period.period_day) && period.period_day !== '0'
    && Number.isInteger(period.round_index) && period.round_index >= 0
    && validTime(period.shop_start_time) && validTime(period.shop_end_time)
    && Number(period.shop_start_time) > 0 && Number(period.shop_start_time) <= nowSec(at) && nowSec(at) < Number(period.shop_end_time);
}
async function load(rpc, codec, now) {
  const profiles = await rpc('shopProfiles', { global_scene_id: 2 });
  const markets = profiles.shop_profiles.filter(row => row.shop_id === '7' && row.global_scene_ids.includes(2));
  if (markets.length !== 1 || !markets[0].is_rotation_shop || !markets[0].rotation_state?.length) return {};
  const period = codec.decode('MarketPeriod', markets[0].rotation_state);
  return { period, reply: open(period, now()) ? await rpc('ranchMarket', { shop_id: '7' }) : null };
}

function quoteCard(card, level, period, at) {
  const { goods_id: id, item_id: reward, cost_item_id: currency, item_count: pack, cost_count: base,
    discount_price: sale, discount_start_time: start, discount_end_time: end, limit_count: limit, limit_used: used } = card;
  if (![id, reward, currency, pack, base].every(n => whole(n) && BigInt(n) > 0n) || ![limit, used, sale].every(whole)
    || ![start, end].every(validTime) || reward === currency || !Object.hasOwn(CURRENCIES, currency)
    || !Array.isArray(card.buy_conds) || card.slot < 0) return null;
  const promo = BigInt(sale) > 0n;
  if (promo && (BigInt(sale) > BigInt(base) || Number(start) <= 0 || Number(start) >= Number(end))
    || !promo && (Number(start) || Number(end))) return null;
  const discounted = promo && Number(start) <= nowSec(at) && nowSec(at) < Number(end);
  const permitted = card.buy_conds.every(cond => cond.type === '最低等级' && /^\d{1,5}$/.test(cond.params)
    && Number.isInteger(level) && level >= Number(cond.params));
  const remaining = limit === '0' ? null : String(BigInt(limit) > BigInt(used) ? BigInt(limit) - BigInt(used) : 0n);
  const startsAt = Math.max(Number(period.shop_start_time), discounted ? Number(start) : promo && nowSec(at) >= Number(end) ? Number(end) : 0);
  const endsAt = Math.min(Number(period.shop_end_time), discounted ? Number(end) : promo && nowSec(at) < Number(start) ? Number(start) : Infinity);
  return { id, reward, currency, pack, base, price: discounted ? sale : base, limit, used, remaining, permitted, startsAt, endsAt,
    periodDay: period.period_day, roundIndex: period.round_index, shelfId: card.shelf_id, slot: card.slot,
    conditions: card.buy_conds.map(row => [row.type, row.params]) };
}

function snapshot(raw, at, level, itemDto) {
  const { period, reply, orders = {} } = raw;
  if (!open(period, at) || !reply?.opened || !reply.present) return { status: 'closed', goods: [] };
  if (reply.period_day !== period.period_day || reply.round_index !== period.round_index) return { status: 'changed', goods: [] };
  const goods = [];
  const occurrences = new Map();
  for (const card of reply.goods) occurrences.set(card.goods_id, (occurrences.get(card.goods_id) || 0) + 1);
  for (const card of reply.goods) {
    const shelves = reply.shelves.filter(row => row.shelf_id > 0 && row.shelf_id === card.shelf_id);
    if (shelves.length !== 1 || occurrences.get(card.goods_id) !== 1) continue;
    const terms = quoteCard(card, level, period, at);
    if (!terms) continue;
    const held = orders[terms.reward];
    goods.push({ id: terms.id, shelf: shelves[0].shelf_name, terms, held,
      reward: itemDto({ id: terms.reward, count: terms.pack }), price: itemDto({ id: terms.currency, count: terms.price }),
      available: !held && terms.permitted && terms.remaining !== '0' });
  }
  return { status: 'open', goods, endsAt: Number(period.shop_end_time) * 1000 };
}

function inspect(policy, state, usage = {}) {
  if (state.market?.status !== 'open') return { reason: 'market_closed' };
  // 尊重物品列表顺序。同一物品出现多个货架时，按折后比例选择一单。
  let selected;
  for (const card of state.market.goods) {
    const t = card.terms;
    const priority = policy.marketItemIds.indexOf(t.reward);
    if (!card.available || priority < 0 || BigInt(t.price) * 100n > BigInt(t.base) * BigInt(policy.marketDiscount)) continue;
    const wallet = state.currencies.find(row => row.id === t.currency);
    if (wallet?.state !== 'known') continue;
    const budget = BigInt(policy[CURRENCIES[t.currency]]) - BigInt(usage[`exchange:${t.currency}`] || 0);
    const count = Math.min(policy.marketPerItem, Number(t.remaining ?? policy.marketPerItem),
      Number(budget / BigInt(t.price)), Number(BigInt(wallet.available) / BigInt(t.price)));
    if (count < 1) continue;
    if (!selected || priority < selected.priority || priority === selected.priority
      && BigInt(t.price) * BigInt(selected.terms.base) < BigInt(selected.terms.price) * BigInt(t.base)) {
      selected = { priority, terms: t, count };
    }
  }
  if (!selected) return { reason: 'market_no_offer' };
  return { selected: { action: 'exchange', input: { goodsId: selected.terms.id, count: selected.count, terms: selected.terms } } };
}

function planExchange(state, input, itemDto, fail) {
  const card = state.market?.goods.find(row => row.id === input.goodsId);
  const t = card?.terms;
  const count = input.count;
  if (!card?.available || JSON.stringify(input.terms) !== JSON.stringify(t) || !Number.isInteger(count) || count < 1 || count > 99
    || t.remaining !== null && BigInt(count) > BigInt(t.remaining)) fail('RANCH_STATE_CHANGED', '集市轮次、货架、价格或限购已变化');
  return { count, payload: { goods_id: t.id, count, period_day: t.periodDay, round_index: t.roundIndex }, marketTerms: t,
    costItems: [itemDto({ id: t.currency, count: BigInt(count) * BigInt(t.price) })],
    expectedRewards: [itemDto({ id: t.reward, count: BigInt(count) * BigInt(t.pack) })] };
}

function verifyCard(plan, card) {
  const t = plan.marketTerms;
  const expectedUsed = BigInt(t.used) + BigInt(plan.count);
  return card?.goods_id === t.id && card.item_id === t.reward && card.item_count === t.pack
    && card.shelf_id === t.shelfId && card.slot === t.slot && card.cost_item_id === t.currency && card.cost_count === t.base
    && (t.price === t.base || card.discount_price === t.price)
    && card.limit_count === t.limit && (card.limit_used === String(expectedUsed) || t.limit === '0' && card.limit_used === t.used);
}

function readOrders(data) {
  if (data.marketOrders === undefined) return {};
  const orders = data.marketOrders;
  if (!orders || typeof orders !== 'object' || Array.isArray(orders)
    || Object.entries(orders).some(([key, row]) => !row || !/^[a-f0-9-]{36}$/.test(row.id)
      || ![row.owner, row.periodDay, row.reward].every(value => typeof value === 'string' && whole(value) && BigInt(value) > 0n)
      || !Number.isSafeInteger(row.roundIndex) || row.roundIndex < 0 || !Number.isSafeInteger(row.at) || row.at <= 0
      || !['unknown', 'confirmed'].includes(row.outcome)
      || key !== [row.owner, row.periodDay, row.roundIndex, row.reward].join(':'))) {
    throw Object.assign(new Error('集市兑换记录无法核对，本轮暂停兑换'), { code: 'RANCH_TARGET_HELD' });
  }
  return orders;
}
function currentOrders(data, owner, period) {
  const orders = {};
  for (const row of Object.values(readOrders(data))) {
    if (row.owner === owner && row.periodDay === period.period_day && row.roundIndex === period.round_index)
      orders[row.reward] = row.outcome;
  }
  return orders;
}
function reserve(data, owner, id, terms, at) {
  const { periodDay, roundIndex, reward } = terms;
  const orders = readOrders(data);
  data.marketOrders = orders;
  const key = [owner, periodDay, roundIndex, reward].join(':');
  if (!owner || orders[key]) throw Object.assign(new Error('本轮已提交该物品的兑换'), { code: 'RANCH_TARGET_HELD' });
  for (const [name, row] of Object.entries(orders)) {
    if (row.owner === owner && (row.periodDay !== periodDay || row.roundIndex !== roundIndex)
      && at - row.at > 7 * 86400000) delete orders[name];
  }
  orders[key] = { id, owner, periodDay, roundIndex, reward, at, outcome: 'unknown' };
  return key;
}

module.exports = { SCHEMA, ROUTES, CURRENCIES, load, snapshot, inspect, planExchange, verifyCard, currentOrders, reserve };
