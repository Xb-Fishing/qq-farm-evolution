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
const RESERVES = { '7002': 'marketDungReserve', '1007': 'marketTicketReserve', '1008': 'marketPineReserve' };
const MAX_AMOUNT = 9223372036854775807n;
const whole = n => typeof n === 'string' && /^(?:0|[1-9]\d{0,18})$/.test(n) && BigInt(n) <= MAX_AMOUNT;
const validTime = n => (whole(n) || (Number.isSafeInteger(n) && n >= 0)) && Number.isSafeInteger(Number(n) * 1000);
const nowSec = at => Math.floor(at / 1000);
function open(period, at) {
  return period?.shop_id === '7' && period.present === true && whole(period.period_day) && period.period_day !== '0'
    && Number.isInteger(period.round_index) && period.round_index >= 0 && period.round_index <= 2147483647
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
    || !Array.isArray(card.buy_conds) || !Number.isSafeInteger(card.slot) || card.slot < 0
    || !Number.isSafeInteger(card.shelf_id) || card.shelf_id <= 0) return null;
  const promo = BigInt(sale) > 0n;
  if (promo && (BigInt(sale) > BigInt(base) || Number(start) <= 0 || Number(start) >= Number(end))
    || !promo && (Number(start) || Number(end))) return null;
  const discounted = promo && Number(start) <= nowSec(at) && nowSec(at) < Number(end);
  const permitted = card.buy_conds.every(cond => cond?.type === '最低等级' && typeof cond.params === 'string' && /^\d{1,5}$/.test(cond.params)
    && Number.isInteger(level) && level >= Number(cond.params));
  const remaining = limit === '0' ? null : String(BigInt(limit) > BigInt(used) ? BigInt(limit) - BigInt(used) : 0n);
  const startsAt = Math.max(Number(period.shop_start_time), discounted ? Number(start) : promo && nowSec(at) >= Number(end) ? Number(end) : 0);
  const endsAt = Math.min(Number(period.shop_end_time), discounted ? Number(end) : promo && nowSec(at) < Number(start) ? Number(start) : Infinity);
  return { id, reward, currency, pack, base, price: discounted ? sale : base, limit, used, remaining, permitted, startsAt, endsAt,
    periodDay: period.period_day, roundIndex: period.round_index, shelfId: card.shelf_id, slot: card.slot,
    conditions: card.buy_conds.map(row => [row?.type, row?.params]) };
}

function snapshot(raw, at, level, itemDto) {
  const { period, reply, orders = [] } = raw;
  if (!open(period, at) || reply?.opened !== true || reply.present !== true
    || !Array.isArray(reply.goods) || !Array.isArray(reply.shelves)) return { status: 'closed', goods: [] };
  if (reply.period_day !== period.period_day || reply.round_index !== period.round_index) return { status: 'changed', goods: [] };
  const goods = [];
  const occurrences = new Map();
  for (const card of reply.goods) {
    if (card) occurrences.set(card.goods_id, (occurrences.get(card.goods_id) || 0) + 1);
  }
  const byReward = new Set();
  const byGoods = new Map();
  const legacy = new Map();
  for (const row of orders) {
    byReward.add(row.reward);
    if (row.goodsId === undefined) legacy.set(row.reward, row.outcome);
    else byGoods.set(row.goodsId, row.outcome);
  }
  for (const card of reply.goods) {
    if (!card) continue;
    const shelves = reply.shelves.filter(row => row?.shelf_id > 0 && row.shelf_id === card.shelf_id);
    if (shelves.length !== 1 || occurrences.get(card.goods_id) !== 1) continue;
    const terms = quoteCard(card, level, period, at);
    if (!terms) continue;
    const held = byGoods.get(terms.id) || legacy.get(terms.reward);
    goods.push({ id: terms.id, shelf: shelves[0].shelf_name, terms, held, rewardHeld: byReward.has(terms.reward),
      reward: itemDto({ id: terms.reward, count: terms.pack }), price: itemDto({ id: terms.currency, count: terms.price }),
      available: !held && terms.permitted && terms.remaining !== '0' });
  }
  return { status: 'open', goods, endsAt: Number(period.shop_end_time) * 1000 };
}

function inspect(policy, state, usage = {}) {
  if (state.market?.status !== 'open') return { reason: 'market_closed' };
  // 按物品筛选时优先兑换所选奖励中折扣最好的商品。全货架模式沿货架顺序每次选一件。
  const allGoods = policy.marketAllGoods === true;
  let selected;
  for (const card of state.market.goods) {
    const t = card.terms;
    const priority = allGoods ? 0 : policy.marketItemIds.indexOf(t.reward);
    if (!card.available || (!allGoods && card.rewardHeld) || priority < 0
      || BigInt(t.price) * 100n > BigInt(t.base) * BigInt(policy.marketDiscount)) continue;
    const wallet = state.currencies.find(row => row.id === t.currency);
    if (wallet?.state !== 'known' || !whole(wallet.available)) continue;
    const budget = BigInt(policy[CURRENCIES[t.currency]]) - BigInt(usage[`exchange:${t.currency}`] || 0);
    const available = BigInt(wallet.available) - BigInt(allGoods ? policy[RESERVES[t.currency]] : 0);
    const count = Math.min(policy.marketPerItem, Number(t.remaining ?? policy.marketPerItem), Number(MAX_AMOUNT / BigInt(t.pack)),
      Number(budget / BigInt(t.price)), Number(available / BigInt(t.price)));
    if (count < 1) continue;
    if (!selected || priority < selected.priority || priority === selected.priority
      && BigInt(t.price) * BigInt(selected.terms.base) < BigInt(selected.terms.price) * BigInt(t.base)) {
      selected = { priority, terms: t, count };
    }
    if (allGoods) break;
  }
  if (!selected) return { reason: 'market_no_offer' };
  return { selected: { action: 'exchange', input: { goodsId: selected.terms.id, count: selected.count, terms: selected.terms } } };
}

function planExchange(state, input, itemDto, fail) {
  const card = state.market?.goods.find(row => row.id === input.goodsId);
  const t = card?.terms;
  const count = input.count;
  if (!card?.available || JSON.stringify(input.terms) !== JSON.stringify(t) || !Number.isInteger(count) || count < 1 || count > 99
    || BigInt(count) * BigInt(t.pack) > MAX_AMOUNT || BigInt(count) * BigInt(t.price) > MAX_AMOUNT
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

// Organic fertilizers go to the farm. Feed, cans and ranch currency must
// still be verified against the ranch bag, even on the same shelf.
function farmReward(plan) {
  if (plan?.action !== 'exchange' || plan.expectedRewards?.length !== 1) return null;
  const reward = plan.expectedRewards[0];
  if (!['80011', '80012', '80013', '80014'].includes(reward?.id) || reward.id !== plan.marketTerms?.reward
    || !whole(reward.count) || reward.count === '0') return null;
  return reward;
}

function farmStock(reply, rewardId) {
  const rows = reply?.item_bag?.items;
  if (!Array.isArray(rows)) return null;
  let total = 0n;
  for (const item of rows) {
    if (!item || !whole(String(item.id)) || String(item.id) === '0') return null;
    if (String(item.id) !== rewardId) continue;
    if ((typeof item.count === 'number' && !Number.isSafeInteger(item.count)) || !whole(String(item.count))) return null;
    total += BigInt(String(item.count));
    if (total > MAX_AMOUNT) return null;
  }
  return total;
}

function orderKey({ owner, periodDay, roundIndex, reward, goodsId }) {
  const target = goodsId === undefined ? reward : `goods:${goodsId}`;
  return [owner, periodDay, roundIndex, target].join(':');
}

function readOrders(data) {
  if (data.marketOrders === undefined) return {};
  const orders = data.marketOrders;
  if (!orders || typeof orders !== 'object' || Array.isArray(orders)
    || Object.entries(orders).some(([key, row]) => !row || !/^[a-f0-9-]{36}$/.test(row.id)
      || ![row.owner, row.periodDay, row.reward].every(value => typeof value === 'string' && whole(value) && BigInt(value) > 0n)
      || (row.goodsId !== undefined && (typeof row.goodsId !== 'string' || !whole(row.goodsId) || BigInt(row.goodsId) <= 0n))
      || !Number.isSafeInteger(row.roundIndex) || row.roundIndex < 0 || !Number.isSafeInteger(row.at) || row.at <= 0
      || !['unknown', 'confirmed'].includes(row.outcome)
      || key !== orderKey(row))) {
    throw Object.assign(new Error('集市兑换记录无法核对，本轮暂停兑换'), { code: 'RANCH_TARGET_HELD' });
  }
  return orders;
}
function roundOrders(orders, owner, periodDay, roundIndex) {
  return Object.values(orders).filter(row => row.owner === owner && row.periodDay === periodDay && row.roundIndex === roundIndex);
}

function currentOrders(data, owner, period) {
  return roundOrders(readOrders(data), owner, period.period_day, period.round_index);
}
function reserve(data, owner, id, terms, at, allGoods) {
  const { periodDay, roundIndex, reward, id: goodsId } = terms;
  const orders = readOrders(data);
  const matching = roundOrders(orders, owner, periodDay, roundIndex);
  if (!owner || matching.some(row => row.goodsId === goodsId || row.reward === reward && (!allGoods || row.goodsId === undefined)))
    throw Object.assign(new Error('本轮已提交该商品的兑换'), { code: 'RANCH_TARGET_HELD' });
  data.marketOrders = orders;
  for (const [name, row] of Object.entries(orders)) {
    if (row.outcome === 'confirmed' && row.owner === owner && (row.periodDay !== periodDay || row.roundIndex !== roundIndex)
      && at - row.at > 7 * 86400000) delete orders[name];
  }
  const row = { id, owner, periodDay, roundIndex, reward, goodsId, at, outcome: 'unknown' };
  const key = orderKey(row);
  orders[key] = row;
  return key;
}

module.exports = { SCHEMA, ROUTES, CURRENCIES, RESERVES, load, snapshot, inspect, planExchange, verifyCard, currentOrders, reserve, farmReward, farmStock };
