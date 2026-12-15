'use strict';

// 农场的道具商店出售牧草种子。普通种子商店、牧场成品草和商城礼包各有独立目录。
// ShopInfo 不随报价下发支付币种，只接受已核对的金币商品、单位数量与单价。
const SEED_SHOP = 4;
const SEED_GOODS = '2129';
const SEED_PRICE = 20;
const SEED = 20040;
const PLANT = 1020040;
const GRASS = 7001;
const GOLD_KEY = 'forage:1001';
const isInt = n => Number.isSafeInteger(n) && n >= 0;
const quantity = raw => (typeof raw === 'number' || typeof raw === 'string' && /^\d+$/.test(raw))
  && isInt(Number(raw)) ? Number(raw) : Number.NaN;
const emptyPlan = Object.freeze({ managed: true, missing: 0 });

// 机器内的草也是储备。只按已确认的实物切换起停，在田产量只用于限制下一批的数量。
function observe(data, state, owner, feedDemand) {
  const policy = data.automation?.policy;
  if (!policy?.enabled || !policy.growGrass || data.forageOwner !== owner) return;
  const { reason } = feedDemand(state, true);
  if (reason && reason !== 'grass_sufficient' || !isInt(quantity(state.grass))) {
    if (data.forage) data.forage.ready = false;
    return;
  }
  const stored = state.facilities.filter(row => row.active && row.moduleType === 8)
    .reduce((sum, row) => sum + row.feed.count, Number(state.grass));
  if (!isInt(stored)) return;
  const active = stored < policy.grassLow || (data.forage?.active === true && stored < policy.grassTarget);
  data.forage = { active, stored, at: state.serverTime, ready: true };
}

// 采购额度和未确认订单与牧场设置同文件落盘。下单前再次校验账号、连接、日期及设置版本。
function createForageController({ read, save, now, network, canAutomate, autoState, load, unresolved, dayKey }) {
  let lastSnapshot;
  function invalidate() { lastSnapshot = undefined; }
  function observed(data) {
    if (data.forage?.ready) lastSnapshot = { socket: network.getWs(), at: data.forage.at };
    else invalidate();
  }
  async function plan({ allowRead = true, farmReady = () => true } = {}) {
    const owner = String(network.getUserState().gid);
    const socket = network.getWs();
    const initial = read();
    if (!initial.automation?.policy.enabled || !initial.automation.policy.growGrass) return null;
    const { revision, day } = autoState(initial);
    const valid = data => canAutomate() && farmReady() && network.isConnected() && socket === network.getWs()
      && String(network.getUserState().gid) === owner && data.forageOwner === owner && dayKey(now()) === day
      && data.automation?.revision === revision && !unresolved(data);
    if (!valid(initial)) return emptyPlan;
    const fresh = lastSnapshot && lastSnapshot.socket === socket && initial.forage?.ready && initial.forage.at === lastSnapshot.at
      && now() >= lastSnapshot.at && now() - lastSnapshot.at < 60000;
    if (!allowRead) {
      // Do not change scene or buy during the harvest guard. Let the next ordinary
      // patrol check unknown stock or top up an active batch after the guard exits.
      return !fresh || initial.forage.active ? { ...emptyPlan, deferToPatrol: true } : emptyPlan;
    }
    if (!fresh) {
      const state = await load();
      if (!state || state.sceneRecoveryRequired) return emptyPlan;
    }
    const data = read();
    const { policy, usage } = autoState(data);
    const active = record => valid(record) && record.forage?.active && record.forage.ready && lastSnapshot?.socket === socket
      && record.forage.at === lastSnapshot.at && now() - lastSnapshot.at < 60000 && now() >= lastSnapshot.at;
    if (!active(data)) return emptyPlan;
    const remaining = (row, used) => row.forageOrder?.day === day ? 0 : Math.max(0, policy.grassSeedDailyGold - Number(used[GOLD_KEY] || 0));
    const missing = policy.grassTarget - data.forage.stored;
    const current = record => active(record) && record.forage.stored === data.forage.stored;
    let token;
    return { managed: true, missing, maxPlots: policy.grassMaxPlots, budget: remaining(data, usage),
      check() { return current(read()); },
      reserve(cost) {
        const record = read();
        const state = autoState(record);
        if (token || !isInt(cost) || !cost || !current(record) || remaining(record, state.usage) < cost)
          throw new Error('牧草预算、库存或账号状态已变化');
        token = require('node:crypto').randomUUID();
        record.forageOrder = { token, day, owner, cost };
        state.usage[GOLD_KEY] = String(Number(state.usage[GOLD_KEY] || 0) + cost);
        record.automation = state;
        save(record);
      },
      settled(sent) {
        if (!token) return;
        const record = read();
        if (record.forageOrder?.token !== token) return;
        const order = record.forageOrder;
        if (!sent && record.automation?.day === order.day) {
          const used = record.automation.usage;
          used[GOLD_KEY] = String(Math.max(0, Number(used[GOLD_KEY]) - order.cost));
        }
        delete record.forageOrder;
        save(record);
      },
    };
  }
  return { plan, observed, invalidate };
}

function plotsNeeded(plan, lands, clearing, plant) {
  if (!plan?.missing || plant?.id !== PLANT || plant.fruit?.id !== GRASS || plant.size !== 1
    || !isInt(plant.fruit.count) || !plant.fruit.count) return 0;
  const open = new Set(clearing.map(Number));
  const planted = new Set(lands.filter(row => !open.has(Number(row.id)) && (Number(row.plant?.id) === PLANT
    || Number(row.plant?.fruit_id) === GRASS)).map(row => Number(row.id)));
  return Math.max(0, Math.min(plan.maxPlots, Math.ceil(plan.missing / plant.fruit.count)) - planted.size);
}

function stock(bagSeeds) {
  if (!Array.isArray(bagSeeds)) throw new Error('牧草种子库存未确认');
  let total = 0;
  for (const item of bagSeeds) {
    if (Number(item.seedId) !== SEED) continue;
    const count = quantity(item.count);
    const locked = item.lockedCount === undefined ? 0 : quantity(item.lockedCount);
    if (!isInt(count) || !isInt(locked) || locked > count || quantity(item.plantSize) !== 1)
      throw new Error('牧草种子数量未确认');
    total += count - locked;
  }
  if (!isInt(total)) throw new Error('牧草种子总量未确认');
  return total;
}

function seedOffer(list) {
  if (!Array.isArray(list)) return null;
  const matches = list.filter(row => String(row?.id) === SEED_GOODS || Number(row?.item_id) === SEED);
  const [item] = matches;
  if (matches.length !== 1 || String(item.id) !== SEED_GOODS || Number(item.item_id) !== SEED
    || Number(item.item_count) !== 1 || Number(item.price) !== SEED_PRICE || item.owned || item.is_display_countdown
    || ![item.end_time, item.discount_price, item.discount_start_time, item.discount_end_time].every(n => Number(n ?? 0) <= 0)
    || item.show_conds?.length || !Array.isArray(item.conds)
    || !item.conds.every(cond => Number(cond.type) === 1 && isInt(Number(cond.param)))) return null;
  return item;
}

function seedOrder(list, user, gap, budget) {
  const item = seedOffer(list);
  if (item?.unlocked !== true || !item.conds.every(cond => Number(cond.param) <= Number(user.level))) return null;
  const price = Number(item.price);
  const limit = Number(item.limit_count);
  const bought = Number(item.bought_num);
  if (item.limit_count == null || item.bought_num == null || !price || ![price, limit, bought, budget, gap].every(isInt)) return null;
  const gold = Number(user.gold);
  if (!Number.isFinite(gold) || gold < price) return null;
  const count = Math.min(99, gap, Math.floor(Math.min(gold, budget) / price), limit ? limit - bought : gap);
  return count > 0 ? { goodsId: String(item.id), count, price, cost: price * count } : null;
}

function seedReceipt(reply, count) {
  const expected = Number(count) * SEED_PRICE;
  const amounts = require('./wallet-reconciliation').seedGoldAmounts(reply.cost_items, expected);
  return (!reply.goods || String(reply.goods.id) === SEED_GOODS) && reply.get_items?.length === 1
    && Number(reply.get_items[0].id) === SEED && Number(reply.get_items[0].count) === Number(count)
    && amounts.length === reply.cost_items?.length && amounts.reduce((sum, n) => sum + n, 0) === expected;
}

function harvested(reply, crops, ids) {
  return reply?.items?.some(item => Number(item.id) === GRASS && Number(item.count) > 0)
    || crops.some(([id, , crop]) => ids.includes(id) && Number(crop.plantId) === PLANT);
}

module.exports = { SEED_SHOP, SEED_GOODS, seedOffer, seedReceipt, SEED, PLANT, GRASS, observe, createForageController, plotsNeeded, stock, seedOrder, harvested };
