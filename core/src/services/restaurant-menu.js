'use strict';

const { isDeepStrictEqual } = require('node:util');
const dishes = require('../gameConfig/RestaurantDishes.json');
const { decimalOf } = require('./item-amounts');
const { day: dayOf } = require('./restaurant-tasks');

const SERVICE = 'gamepb.restaurantpb.RestaurantRecipeService';
const COIN = 1034;
// A recipe map is a sequence of entries on the wire. Read the entries directly
// to retain duplicate keys and avoid treating protobufjs int64 hashes as names.
const schema = `
message MenuOverview { repeated MenuEntry recipes = 3; }
message MenuEntry { int64 id = 1; MenuRecipe value = 2; }
message MenuRecipe {
  int64 dish_id = 1;
  optional int32 recipe_state = 2;
  int64 proficiency = 5;
  MenuTimer research_progress = 6;
  MenuProgress trial_progress = 7;
}
message MenuTimer { int64 end_at_ms = 3; }
message MenuProgress { int64 fail_count = 1; repeated int64 ingredient_ids = 3; }
message MenuPortion { int64 slot_id = 1; int64 dish_id = 2; int64 count = 3; }
message MenuRestockRequest { MenuPortion slot = 1; }
message MenuRestockReply { repeated DishSlot slots = 1; repeated Item costs = 2; }
message MenuReplaceRequest { int64 slot_id = 1; int64 dish_id = 2; }
message MenuReplaceReply { DishSlot slot = 1; }
message MenuTrialRequest { int64 dish_id = 1; repeated int64 ingredient_ids = 2; }
message MenuMatch { int64 ingredient_id = 1; bool match = 2; }
message MenuTrialReply {
  bool matched = 1;
  repeated MenuMatch slots = 2;
  repeated Item research_cost = 3;
  MenuProgress trial_progress = 4;
}
message MenuResearchRequest { int64 dish_id = 1; }
message MenuResearchReply { MenuRecipe recipe = 1; repeated Item costs = 2; }
`;

const natural = n => Number.isSafeInteger(n) && n >= 0;
const integer = value => {
  const n = Number(decimalOf(value) || Number.NaN);
  return natural(n) ? n : Number.NaN;
};
const amount = n => `${n} 美食金币`;

function available({ policy, coins }) {
  const { remainingCoins, dailyCoins, reserveCoins } = policy;
  if (![remainingCoins, dailyCoins, reserveCoins, coins].every(natural)) return 0;
  return Math.max(0, Math.min(remainingCoins, dailyCoins, coins - reserveCoins));
}

function recipesOf(reply) {
  const recipes = new Map();
  if (!Array.isArray(reply?.recipes) || !reply.recipes.length) return null;
  for (const entry of reply.recipes) {
    const id = integer(entry?.id);
    const row = entry?.value;
    if (!id || !row || recipes.has(id) || (row.dish_id !== undefined && integer(row.dish_id) !== id)) return null;
    recipes.set(id, { ...row, id, dish: dishes[id] });
  }
  return [...recipes.values()];
}

function slotsOf(slots) {
  const all = [];
  const counts = new Map();
  const occupied = new Set();
  const repeated = new Set();
  for (const [field, type] of [['main_slot', 1], ['side_slot', 2]]) {
    const group = slots?.[field];
    if (!Array.isArray(group)) continue;
    for (const slot of group) {
      const id = integer(slot?.slot_id);
      counts.set(id, (counts.get(id) || 0) + 1);
      const dishId = integer(slot?.dish_id === undefined ? 0 : slot.dish_id);
      if (dishId && occupied.has(dishId)) repeated.add(dishId);
      occupied.add(dishId);
      if (slot?.unlocked !== true) continue;
      const capacity = integer(slot.capacity);
      const dish = dishes[dishId];
      // Non-optional proto3 counts default to zero only within a complete,
      // unlocked slot. A missing slot or capacity never represents empty stock.
      const stock = integer(slot.remaining === undefined ? 0 : slot.remaining);
      const valid = id > 0 && capacity > 0 && stock <= capacity
        && (slot.slot_type === undefined || slot.slot_type === type)
        && (dishId === 0 ? stock === 0 : dish?.type === type);
      all.push({ id, type, capacity, stock, dishId, dish, valid });
    }
  }
  for (const row of all) {
    if (counts.get(row.id) !== 1 || repeated.has(row.dishId)) row.valid = false;
  }
  return { slots: all, occupied };
}

function upgrades(slots, mastered) {
  const selected = new Map();
  // The lowest selling price gets the replacement. Break ties by experience
  // then slot number, including occupied slots whose stock has not sold out.
  for (const type of [1, 2]) {
    const group = slots.filter(s => s.type === type);
    if (!group.length || !group.every(s => s.valid)) continue;
    const [slot] = group.sort((a, b) => (a.dish?.price ?? 0) - (b.dish?.price ?? 0)
      || (a.dish?.exp ?? 0) - (b.dish?.exp ?? 0) || a.id - b.id);
    const next = mastered.find(recipe => recipe.dish.type === type && recipe.dish.level > (slot.dish?.level ?? 0));
    if (next) selected.set(slot.id, next);
  }
  return selected;
}

function add(rows, actions, row, action) {
  row.actionKey = action.key;
  actions.push(action);
  rows.push(row);
}

function menuRows(ctx, recipes, rows, actions) {
  const { slots, occupied } = slotsOf(ctx.slots);
  const known = (recipes || []).filter(r => r.dish && r.recipe_state === 2 && r.dish.level <= ctx.profile.level);
  const installed = [];
  const mastered = known.filter(r => !occupied.has(r.id))
    .sort((a, b) => b.dish.level - a.dish.level || a.id - b.id);
  const targets = upgrades(slots, mastered);
  const budget = available(ctx);
  for (const slot of slots) {
    const { id, type, capacity, stock, dishId, dish } = slot;
    const label = `${type === 1 ? '主餐' : '配餐'} ${id || '—'} · ${dish?.name || (dishId === 0 ? '空槽' : '未知菜品')}`;
    if (!slot.valid || (dish && dish.level > ctx.profile.level)) {
      rows.push({ label, detail: '菜品或库存信息不完整，暂不操作。' });
      continue;
    }
    if (dish && known.some(r => r.id === dishId)) installed.push({ id, type, capacity, dishId });
    const best = targets.get(id);
    // Do not strand an automatic replacement without enough money to serve it.
    const next = ctx.automatic && best && best.dish.cost > budget ? null : best;
    const waitForSale = next && ctx.automatic && ctx.policy.replace;
    if (next && stock === 0 && (!ctx.automatic || ctx.policy.replace)) {
      const detail = `将${label}换为 ${next.dish.level} 级的${next.dish.name}。上架免费，补货每份 ${amount(next.dish.cost)}。`;
      add(rows, actions, { label, detail, status: '可换菜' }, {
        kind: 'replace', key: `replace:${id}:${dishId}:${next.id}`, label: '换菜', detail, cost: 0,
        slotId: id, previous: dishId, dishId: next.id, capacity, type,
      });
      if (!dish || waitForSale) continue;
    }
    const row = { label, progress: stock, total: capacity };
    if (!dish) row.detail = '没有可上架的同类菜品。';
    else if (waitForSale) row.detail = `售罄后换为${next.dish.name}，暂停补旧菜。`;
    else if (stock === capacity) row.detail = '库存已满。';
    else if (ctx.automatic && ctx.policy.replace && !recipes) row.detail = '菜谱尚未确认，暂停补货。';
    else if (ctx.automatic && stock > Math.floor(capacity / 5)) row.detail = '库存高于两成。';
    else {
      const count = dish.cost ? Math.min(capacity - stock, Math.floor(budget / dish.cost)) : capacity - stock;
      const cost = count * dish.cost;
      if (count > 0 && natural(cost)) {
        const detail = `给${label}补 ${count} 份，每份 ${amount(dish.cost)}，合计 ${amount(cost)}。`;
        add(rows, actions, { ...row, detail }, {
          kind: 'restock', key: `restock:${id}:${dishId}:${stock}:${count}:${cost}`, label: '补货', detail, cost,
          slotId: id, dishId, stock, count, capacity, type,
        });
        continue;
      }
      row.detail = `每份 ${amount(dish.cost)}，可用余额或今日额度不足。`;
    }
    rows.push(row);
  }
  return installed;
}

// A local ceiling limits automatic trials even when a recipe never matches.
// This is a request budget, independent from the user's spending allowance.
const MAX_TRIALS_PER_DAY = 10;
const QUOTE_MS = 30 * 60 * 1000;

function ingredientsOf(recipe, last) {
  const { ingredients, slots } = recipe.dish;
  const revealed = recipe.trial_progress?.ingredient_ids?.map(integer) || [];
  const valid = ids => Array.isArray(ids) && ids.length === new Set(ids).size && ids.every(id => ingredients.includes(id));
  if (revealed.length && (!valid(revealed) || revealed.length !== slots)) return [];
  if (!last) return revealed.length ? revealed : ingredients.slice(0, slots);
  if (!valid(last.ids) || last.ids.length !== slots || !valid(last.hits) || !valid(last.tried)) return [];
  if (revealed.length && !isDeepStrictEqual(revealed, last.ids)) return revealed;
  if (last.matched) return last.ids;
  const fresh = ingredients.filter(id => !last.tried.includes(id));
  if (!fresh.length || last.hits.length >= slots) return [];
  const next = [...last.hits, ...fresh];
  return [...new Set([...next, ...last.tried])].slice(0, slots);
}

function researchRows(ctx, recipes, rows, actions) {
  const now = ctx.now();
  const day = dayOf(now);
  const active = recipes.find(r => r.recipe_state === 4 || integer(r.research_progress?.end_at_ms) > now);
  if (active) {
    rows.push({ label: active.dish?.name || '菜谱', status: '研发中', detail: '完成后才会开始下一道菜。' });
    return;
  }
  const spent = Object.values(ctx.trials || {}).filter(entry => entry?.day === day)
    .reduce((total, entry) => total + (natural(entry.attempts) ? entry.attempts : Number.NaN), 0);
  const candidates = recipes.filter(r => r.dish?.type === 1 && r.recipe_state === 1 && r.dish.level <= ctx.profile.level);
  // Finish a quoted recipe first. Give untried recipes a turn before failed ones.
  const trialRank = id => ctx.trials?.[id]?.matched ? -1 : ctx.trials?.[id]?.attempts || 0;
  candidates.sort((a, b) => trialRank(a.id) - trialRank(b.id) || b.dish.level - a.dish.level || a.id - b.id);
  for (const recipe of candidates) {
    const { id, dish } = recipe;
    const row = { label: `${dish.name} · ${dish.level} 级` };
    const last = ctx.trials?.[id];
    const ids = ingredientsOf(recipe, last);
    const fails = integer(recipe.trial_progress?.fail_count ?? 0);
    const quoted = last?.matched === true && last.cost === dish.research && last.day === day
      && natural(last.quotedAt) && now >= last.quotedAt && now - last.quotedAt < QUOTE_MS
      && last.failCount === fails && ids.length === dish.slots && isDeepStrictEqual(ids, last.ids)
      && isDeepStrictEqual(last.ids, last.hits);
    if ((last && last.dishId !== id) || !natural(fails) || !ids.length) row.detail = '请在小游戏内核对配方进度。';
    else if ((quoted || ctx.automatic) && available(ctx) < dish.research)
      row.detail = `研发需 ${amount(dish.research)}，可用余额或今日额度不足。`;
    else if (quoted) {
      const detail = `配方已匹配，开始研发${dish.name}，花费 ${amount(last.cost)}。`;
      add(rows, actions, { ...row, detail, status: '可研发' }, {
        kind: 'research', phase: 'research', key: `research:${id}:${last.cost}:${last.quotedAt}`,
        label: '开始研发', detail, dishId: id, ids, cost: last.cost,
      });
      continue;
    }
    else if (!natural(spent) || Math.max(spent, ctx.trialCount ?? 0) >= MAX_TRIALS_PER_DAY)
      row.detail = `面板每天最多试配 ${MAX_TRIALS_PER_DAY} 次，明天再试。`;
    else {
      const detail = `用 ${ids.length} 种候选食材试配一次${dish.name}，不购买提示。配方匹配后另行研发。`;
      const attempt = (last?.day === day ? last.attempts : 0) + 1;
      add(rows, actions, { ...row, detail, status: '可试配' }, {
        kind: 'research', phase: 'trial', key: `trial:${id}:${day}:${attempt}:${ids.join('-')}`,
        label: '试配', detail, dishId: id, ids, fails, day, attempt, cost: 0,
      });
      continue;
    }
    rows.push(row);
  }
}

async function read(ctx) {
  const rows = [];
  const actions = [];
  const reply = await ctx.rpc(SERVICE, 'GetAllRecipeProgress', 'Empty', 'MenuOverview', {});
  ctx.assertCurrent();
  const recipes = recipesOf(reply);
  if (!natural(ctx.profile.level) || !ctx.profile.level) return { rows, actions, note: '本次未读到餐厅等级。' };
  const installed = menuRows(ctx, recipes, rows, actions);
  if (recipes) researchRows(ctx, recipes, rows, actions);
  const note = recipes
    ? `已掌握 ${recipes.filter(r => r.recipe_state === 2).length} 道菜。托管在库存不高于两成时补货，换菜会等旧菜售罄。`
    : '本次没有读到完整菜谱，暂不换菜或研发。';
  return { rows, actions, note, installed };
}

function costMatches(costs, expected) {
  if (!Array.isArray(costs)) return false;
  if (costs.length === 0) return expected === 0;
  return costs.length === 1 && integer(costs[0]?.id) === COIN && integer(costs[0]?.count) === expected;
}

function trialResult(ctx, action, reply) {
  const { dishId, ids, attempt, day, fails } = action;
  const dish = dishes[dishId];
  const pending = { confirmed: false, message: '试配结果或研发费用未确认，请核对菜谱。' };
  const matches = reply?.slots || [];
  const returned = matches.map(slot => integer(slot?.ingredient_id));
  const matched = reply?.matched === true;
  if ((!matched || matches.length) && (returned.length !== ids.length || !ids.every(id => returned.includes(id)))) return pending;
  const hits = matches.filter(slot => slot.match === true).map(slot => integer(slot.ingredient_id));
  const rawFails = reply?.trial_progress?.fail_count;
  const failCount = rawFails === undefined ? (matched ? fails : null) : integer(rawFails);
  if (failCount !== null && !natural(failCount)) return pending;
  if (matched) {
    if ((matches.length && hits.length !== ids.length) || !costMatches(reply.research_cost, dish.research)) return pending;
  }
  else if (hits.length === ids.length || (failCount !== null && failCount !== fails + 1)) return pending;
  const previous = ctx.trials?.[dishId];
  const trial = {
    dishId, day, attempts: attempt, ids, matched, failCount,
    cost: matched ? dish.research : 0, quotedAt: matched ? ctx.now() : 0,
    tried: [...new Set([...(previous?.tried || []), ...ids])],
    hits: matched ? ids : [...new Set([...(previous?.hits || []), ...hits])],
  };
  const message = matched ? `${dish.name}配方匹配，研发需 ${amount(dish.research)}。`
    : `${dish.name}本次试配未匹配，已记录命中的食材。`;
  return { confirmed: true, message, trial };
}

function slotMatches(action, slot) {
  return integer(slot?.slot_id) === action.slotId && integer(slot?.dish_id) === action.dishId
    && (slot.slot_type === undefined || slot.slot_type === action.type)
    && (slot.capacity === undefined || integer(slot.capacity) === action.capacity) && slot.unlocked !== false;
}

function uncertainCharge(costs, cost) {
  const spent = (costs || []).filter(item => integer(item.id) === COIN)
    .reduce((n, item) => n + integer(item.count), 0);
  return { confirmed: false, costUnclear: !costMatches(costs, cost), chargedCoins: natural(spent) ? spent : 0,
    message: '菜品或消费明细未确认，请核对当前餐厅状态。' };
}

async function perform(ctx, action) {
  const { kind, slotId, dishId, count, cost } = action;
  const dish = dishes[dishId];
  const overview = await ctx.rpc(SERVICE, 'GetAllRecipeProgress', 'Empty', 'MenuOverview', {});
  const recipes = recipesOf(overview);
  const current = [];
  if (kind === 'research') {
    if (recipes) researchRows(ctx, recipes, [], current);
  }
  else {
    const state = await ctx.rpc('gamepb.restaurantpb.RestaurantService', 'GetRestaurant', 'Empty', 'GetRestaurantReply', {});
    if (integer(state?.restaurant?.profile?.level) === ctx.profile.level)
      menuRows({ ...ctx, slots: state.restaurant.dish_slots }, recipes, [], current);
  }
  if (!current.some(item => isDeepStrictEqual(item, action))) {
    throw Object.assign(new Error('菜品、库存或可用额度已变化，请刷新后重试。'), {
      code: 'RESTAURANT_QUOTE_CHANGED', isLocalRequestRejection: true, outcome: 'not_sent',
    });
  }
  ctx.assertCurrent();
  if (kind === 'restock') {
    const reply = await ctx.send(SERVICE, 'RestockDish', 'MenuRestockRequest', 'MenuRestockReply',
      { slot: { slot_id: slotId, dish_id: dishId, count } });
    const slots = reply?.slots?.filter(s => integer(s?.slot_id) === slotId) || [];
    const slot = slots.length === 1 ? slots[0] : null;
    const charged = costMatches(reply?.costs, cost);
    const remaining = slot ? integer(slot.remaining === undefined ? 0 : slot.remaining) : Number.NaN;
    // 补餐请求在途时顾客会继续用餐，返回库存可能低于报价库存加补餐数；
    // 只有同槽、同菜、容量一致、库存不超过预期且扣费与报价精确一致才确认，
    // 库存超出预期、回包缺失或扣费不符仍进入人工核对。
    if (slot && slotMatches(action, slot) && charged && natural(remaining) && remaining <= action.stock + count)
      return { confirmed: true, message: `${dish.name}已补 ${count} 份，花费 ${amount(cost)}。` };
    return {
      ...uncertainCharge(reply?.costs, cost),
      diag: { slots: Array.isArray(reply?.slots) ? reply.slots.length : null, remaining: natural(remaining) ? remaining : null,
        expectedRemaining: action.stock + count, charged: charged ? cost : null, expectedCost: cost },
    };
  }
  else if (kind === 'replace') {
    const reply = await ctx.send(SERVICE, 'ReplaceDish', 'MenuReplaceRequest', 'MenuReplaceReply',
      { slot_id: slotId, dish_id: dishId });
    // 实测服务器换菜回包会直接带上架后的库存（可能是满库存而不是 0），
    // 只要求同槽、同菜、容量一致且库存不超过容量。
    const slot = reply?.slot;
    const remaining = slot ? integer(slot.remaining === undefined ? 0 : slot.remaining) : Number.NaN;
    if (slot && slotMatches(action, slot) && natural(remaining) && remaining <= action.capacity) {
      return { confirmed: true, message: remaining > 0
        ? `第 ${slotId} 槽已上架${dish.name}，当前库存 ${remaining} 份。`
        : `第 ${slotId} 槽已上架${dish.name}。` };
    }
  }
  else if (action.phase === 'trial') {
    const reply = await ctx.send(SERVICE, 'TrialRecipe', 'MenuTrialRequest', 'MenuTrialReply',
      { dish_id: dishId, ingredient_ids: action.ids });
    return trialResult(ctx, action, reply);
  }
  else {
    const reply = await ctx.send(SERVICE, 'ResearchRecipe', 'MenuResearchRequest', 'MenuResearchReply', { dish_id: dishId });
    const state = reply?.recipe?.recipe_state;
    if (integer(reply?.recipe?.dish_id) === dishId && (state === 2 || state === 4) && costMatches(reply.costs, cost))
      return { confirmed: true, message: `${dish.name}${state === 2 ? '已掌握' : '已开始研发'}，花费 ${amount(cost)}。` };
    return uncertainCharge(reply?.costs, cost);
  }
  return { confirmed: false, message: '菜品或消费明细未确认，请核对当前餐厅状态。' };
}

module.exports = { schema, read, perform };
