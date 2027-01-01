'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writer } = require('protobufjs');
const { encode, decode } = require('../src/services/restaurant-codec');
const { read, perform } = require('../src/services/restaurant-menu');
const dishes = require('../src/gameConfig/RestaurantDishes.json');

const START = Date.parse('2026-12-30T23:50:00+08:00');
const wire = (type, body) => decode(type, encode(type, body));
const cost = count => [{ id: 1034, count }];
const recipe = (id, state = 2, attrs = {}) => ({ id, value: { dish_id: id, recipe_state: state, ...attrs } });
const slot = (fields = {}) => ({
  slot_id: 2, slot_type: 1, unlocked: true, capacity: 10, remaining: 2, dish_id: 1901002, ...fields,
});
const changed = { code: 'RESTAURANT_QUOTE_CHANGED', outcome: 'not_sent' };
function setup() {
  const f = {
    now: START,
    menu: { recipes: [recipe(1901002)] },
    slots: { main_slot: [slot()] },
    sent: [],
    reads: [],
    reply: {},
    ctx: {
      profile: { level: 9 }, now: () => f.now, coins: 150,
      policy: { dailyCoins: 100, remainingCoins: 45, reserveCoins: 75 },
      get slots() { return wire('DishSlots', f.slots); },
      trials: {}, assertCurrent() {},
      async rpc(service, method, request, reply, input) {
        assert.equal(request, 'Empty');
        assert.deepEqual(input, {});
        f.reads.push(method);
        if (method === 'GetRestaurant') {
          assert.equal(service, 'gamepb.restaurantpb.RestaurantService');
          return wire(reply, { restaurant: { profile: { level: f.ctx.profile.level }, dish_slots: f.slots } });
        }
        assert.equal(service, 'gamepb.restaurantpb.RestaurantRecipeService');
        assert.equal(method, 'GetAllRecipeProgress');
        return wire(reply, f.menu);
      },
      async send(service, method, request, reply, input) {
        assert.equal(service, 'gamepb.restaurantpb.RestaurantRecipeService');
        f.sent.push({ method, body: wire(request, input) });
        return wire(reply, f.reply);
      },
    },
  };
  return f;
}

test('餐厅菜谱读取保留重复键，补餐只编码单槽和数量', () => {
  const recipeBody = Writer.create().uint32(16).int32(2).uint32(40).int64(5).finish();
  const entry = Writer.create().uint32(8).int64(1901002).uint32(18).bytes(recipeBody).finish();
  const packet = Writer.create().uint32(26).bytes(entry).uint32(26).bytes(entry).finish();
  const expected = { id: '1901002', value: { recipe_state: 2, proficiency: '5' } };
  assert.deepEqual(decode('MenuOverview', packet).recipes, [expected, expected]);
  const portion = Writer.create().uint32(8).int64(2).uint32(16).int64(1901002).uint32(24).int64(4).finish();
  assert.deepEqual(encode('MenuRestockRequest', { slot: { slot_id: 2, dish_id: 1901002, count: 4 } }),
    Writer.create().uint32(10).bytes(portion).finish());
});

test('餐厅菜品按类别与等级限定，计价单位为美食金币', () => {
  assert.equal(Object.keys(dishes).length, 450);
  for (const [id, dish] of Object.entries(dishes)) {
    assert.match(id, /^[1-9]\d+$/);
    assert.ok(dish.name && dish.price > dish.cost && dish.cost >= 0 && dish.level > 0);
    assert.ok([1, 2].includes(dish.type));
    if (dish.type === 1) {
      assert.ok(dish.research > 0 && dish.slots >= 2 && dish.slots <= 4);
      assert.equal(new Set(dish.ingredients).size, 10);
    }
  }
});

test('单槽补菜受今日额度和余额保底共同限制，确认库存增量和扣费后才能成功', async () => {
  const f = setup();
  const base = await read(f.ctx);
  assert.equal(base.rows[0].progress, 2);
  assert.equal(base.actions.length, 1);
  assert.equal(f.sent.length, 0);
  const [action] = base.actions;
  assert.equal(action.count, 4);
  assert.equal(action.cost, 44);
  f.reply = { slots: [slot({ remaining: 6 })], costs: cost(44) };
  assert.equal((await perform(f.ctx, action)).confirmed, true);
  assert.deepEqual(f.sent, [{ method: 'RestockDish', body: { slot: { slot_id: '2', dish_id: '1901002', count: '4' } } }]);
  assert.deepEqual(f.reads, ['GetAllRecipeProgress', 'GetAllRecipeProgress', 'GetRestaurant']);
  f.ctx.coins = 101;
  const [smaller] = (await read(f.ctx)).actions;
  assert.equal(smaller.count, 2);
  assert.equal(smaller.cost, 22);
  await assert.rejects(perform(f.ctx, action), changed);
  assert.equal(f.sent.length, 1);
});

test('未扣费的低级菜允许补满，未知槽、余额、等级或超量时不产生付费请求', async () => {
  const f = setup();
  for (const invalid of [{ unlocked: false }, { slot_id: 0 }, { dish_id: 99999 }, { capacity: 0 },
    { remaining: -1 }, { remaining: 11 }, { remaining: 10 }, { slot_type: 2 }, { dish_id: 1900001 },
    { dish_id: 1901050 }, { slot_id: '9007199254740993' }]) {
    f.slots.main_slot = [slot(invalid)];
    assert.deepEqual((await read(f.ctx)).actions, []);
  }
  f.slots.main_slot = [slot(), slot()];
  assert.deepEqual((await read(f.ctx)).actions, []);
  f.slots.main_slot = [slot()];
  for (const balance of [null, 74, 85, -1, Number.MAX_SAFE_INTEGER + 1]) {
    f.ctx.coins = balance;
    assert.deepEqual((await read(f.ctx)).actions, []);
  }
  f.ctx.policy.dailyCoins = 0;
  f.ctx.coins = null;
  f.slots.main_slot = [slot({ dish_id: 1901001, remaining: undefined })];
  f.reply = { slots: [slot({ dish_id: 1901001, remaining: 10 })] };
  const free = (await read(f.ctx)).actions.find(a => a.kind === 'restock');
  assert.equal(free.cost, 0);
  assert.equal(free.count, 10);
  assert.equal((await perform(f.ctx, free)).confirmed, true);
});

test('补餐回包缺失、错槽、错菜、库存超过预期、重复回执、币种或扣款不符均待核对', async () => {
  const f = setup();
  const [action] = (await read(f.ctx)).actions;
  const good = slot({ remaining: 6 });
  for (const reply of [{}, { slots: [good] }, { costs: cost(44) }, { slots: [good, good], costs: cost(44) },
    { slots: [slot({ remaining: 7 })], costs: cost(44) }, { slots: [slot({ remaining: -1 })], costs: cost(44) },
    { slots: [{ ...good, slot_id: 1 }], costs: cost(44) },
    { slots: [{ ...good, dish_id: 1901001 }], costs: cost(44) },
    { slots: [{ ...good, capacity: 11 }], costs: cost(44) },
    { slots: [{ ...good, unlocked: false }], costs: cost(44) },
    { slots: [good], costs: [{ id: 1004, count: 44 }] }, { slots: [good], costs: cost(45) },
    { slots: [slot({ remaining: 5, slot_id: 1 })], costs: cost(44) }, { slots: [slot({ remaining: 5 })], costs: cost(45) }]) {
    f.reply = reply;
    const before = f.sent.length;
    const result = await perform(f.ctx, action);
    assert.equal(result.confirmed, false, JSON.stringify(reply));
    assert.ok(result.diag, JSON.stringify(reply));
    assert.equal(f.sent.length, before + 1);
  }
});

test('补餐请求期间顾客继续用餐时，同槽且扣费与报价一致的较低库存仍确认补餐成功', async () => {
  const f = setup();
  const [action] = (await read(f.ctx)).actions;
  // 报价库存 2 + 补餐 4 = 6，请求在途卖出 3 份，回包库存为 3。
  f.reply = { slots: [slot({ remaining: 3 })], costs: cost(44) };
  const result = await perform(f.ctx, action);
  assert.equal(result.confirmed, true);
  assert.match(result.message, /已补 4 份，花费 44 美食金币/);
  f.reply = { slots: [slot({ remaining: 0 })], costs: cost(44) };
  assert.equal((await perform(f.ctx, action)).confirmed, true);
  // 免费补餐仍要求报价扣费为 0，且库存不能超过预期。
  f.ctx.policy.dailyCoins = 0;
  f.ctx.coins = null;
  f.slots.main_slot = [slot({ dish_id: 1901001, remaining: undefined, capacity: 2 })];
  f.reply = { slots: [slot({ dish_id: 1901001, remaining: 1, capacity: 2 })], costs: [] };
  const free = (await read(f.ctx)).actions.find(a => a.kind === 'restock');
  assert.equal(free.cost, 0);
  assert.equal((await perform(f.ctx, free)).confirmed, true);
  f.reply = { slots: [slot({ dish_id: 1901001, remaining: 3, capacity: 2 })], costs: [] };
  assert.equal((await perform(f.ctx, free)).confirmed, false);
});

test('换菜按同类最低售价的槽位择优，保留旧菜库存，排除更高未学会、等级不足和占用菜品', async () => {
  const f = setup();
  f.ctx.policy.replace = true;
  f.ctx.automatic = true;
  f.slots.main_slot.push(slot({ slot_id: 3, dish_id: 1901005, remaining: 0 }));
  f.menu.recipes.push(recipe(1901003), recipe(1901004), recipe(1901005), recipe(1901006),
    recipe(1900404), recipe(1902005, 3));
  const { actions } = await read(f.ctx);
  assert.deepEqual(actions.map(a => a.kind), ['restock']);
  assert.equal(actions[0].slotId, 3);
  f.slots.main_slot[0].remaining = 0;
  const result = await read(f.ctx);
  const action = result.actions.find(a => a.kind === 'replace');
  assert.equal(action.dishId, 1901004);
  assert.equal(action.previous, 1901002);
  assert.equal(action.cost, 0);
  assert.equal(result.actions.some(a => a.kind === 'restock' && a.slotId === 2), false);
  f.reply = { slot: slot({ dish_id: 1901004, remaining: 0 }) };
  assert.equal((await perform(f.ctx, action)).confirmed, true);
  assert.deepEqual(f.sent, [{ method: 'ReplaceDish', body: { slot_id: '2', dish_id: '1901004' } }]);
  f.slots.main_slot[0].remaining = 1;
  await assert.rejects(perform(f.ctx, action), changed);
  f.slots.main_slot[0].remaining = 0;
  f.slots.main_slot[1].dish_id = 1901004;
  await assert.rejects(perform(f.ctx, action), changed);
  assert.equal(f.sent.length, 1);
});

test('菜谱重复或图鉴与槽位不一致时禁止替换，自动补货阈值不限制手动补货', async () => {
  const f = setup();
  f.ctx.automatic = true;
  f.ctx.policy.replace = true;
  f.slots.main_slot[0].remaining = 0;
  f.menu.recipes.push(recipe(1901003), recipe(1901003));
  assert.deepEqual((await read(f.ctx)).actions, []);
  f.menu.recipes.pop();
  f.menu.recipes[1].value.dish_id = 1901001;
  assert.deepEqual((await read(f.ctx)).actions, []);
  f.menu.recipes[1] = recipe(1901003);
  f.slots.main_slot.push(slot({ slot_id: 4, dish_id: 200 }));
  assert.equal((await read(f.ctx)).actions.some(a => a.kind === 'replace'), false);
  f.slots.main_slot = [slot({ remaining: 3 })];
  f.ctx.policy.replace = false;
  assert.deepEqual((await read(f.ctx)).actions, []);
  f.ctx.automatic = false;
  assert.equal((await read(f.ctx)).actions[0].kind, 'restock');
});

function learning() {
  const f = setup();
  f.ctx.automatic = true;
  f.ctx.coins = 5000;
  f.ctx.policy.remainingCoins = f.ctx.policy.dailyCoins = 3000;
  f.menu.recipes = [recipe(1901002, 1), recipe(1901003, 3), recipe(1900402, 1)];
  f.slots = {};
  return f;
}

test('试配与付费研发分开，重启后核实同日配方、实时余额及研发结果', async () => {
  const f = learning();
  const [attempt] = (await read(f.ctx)).actions;
  assert.equal(attempt.phase, 'trial');
  assert.equal(attempt.cost, 0);
  assert.equal(attempt.dishId, 1901002);
  f.reply = { matched: true, research_cost: cost(500) };
  const { confirmed, trial } = await perform(f.ctx, attempt);
  assert.equal(confirmed, true);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].body, { dish_id: '1901002', ingredient_ids: attempt.ids.map(String) });
  const after = learning();
  after.ctx.trials[trial.dishId] = JSON.parse(JSON.stringify(trial));
  const [start] = (await read(after.ctx)).actions;
  assert.equal(start.phase, 'research');
  assert.equal(start.cost, 500);
  after.ctx.coins = 574;
  await assert.rejects(perform(after.ctx, start), changed);
  after.ctx.coins = 575;
  after.reply = { recipe: { dish_id: 1901002, recipe_state: 4 }, costs: cost(500) };
  assert.equal((await perform(after.ctx, start)).confirmed, true);
  assert.deepEqual(after.sent, [{ method: 'ResearchRecipe', body: { dish_id: '1901002' } }]);
  after.menu.recipes.push(recipe(1902001, 4));
  assert.deepEqual((await read(after.ctx)).actions, []);
  await assert.rejects(perform(after.ctx, start), changed);
  after.menu.recipes.pop();
  after.now += 11 * 60 * 1000;
  await assert.rejects(perform(after.ctx, start), changed);
  assert.equal(after.sent.length, 1);
});

test('试配失败只保留命中的食材，下一轮使用新候选，限制每个业务日的试配总数', async () => {
  const f = learning();
  const [action] = (await read(f.ctx)).actions;
  const [hit, miss] = action.ids;
  f.reply = { slots: [{ ingredient_id: hit, match: true }, { ingredient_id: miss }], trial_progress: { fail_count: 1 } };
  const { confirmed, trial } = await perform(f.ctx, action);
  assert.equal(confirmed, true);
  assert.equal(trial.matched, false);
  f.ctx.trials[trial.dishId] = trial;
  f.menu.recipes[0].value.trial_progress = { fail_count: 1 };
  const [next] = (await read(f.ctx)).actions;
  assert.equal(next.phase, 'trial');
  assert.ok(next.ids.includes(hit) && !next.ids.includes(miss));
  assert.notEqual(next.key, action.key);
  f.ctx.trials[1903002] = { attempts: 9, day: trial.day };
  assert.deepEqual((await read(f.ctx)).actions, []);
  f.now += 11 * 60 * 1000;
  assert.equal((await read(f.ctx)).actions[0].attempt, 1);
});

test('配方、币种或费用有冲突时不能进入研发，不买提示或加速', async () => {
  const f = learning();
  const [attempt] = (await read(f.ctx)).actions;
  for (const reply of [{}, { matched: true }, { matched: true, research_cost: cost(501) },
    { matched: true, research_cost: [{ id: 1001, count: 500 }] },
    { matched: true, research_cost: [...cost(500), ...cost(500)] },
    { matched: true, slots: [{ ingredient_id: 1, match: true }], research_cost: cost(500) }]) {
    f.reply = reply;
    const result = await perform(f.ctx, attempt);
    assert.equal(result.confirmed, false);
    assert.equal(result.trial, undefined);
  }
  assert.ok(f.sent.every(request => request.method === 'TrialRecipe'));
  f.ctx.policy.dailyCoins = 0;
  assert.deepEqual((await read(f.ctx)).actions, []);
});

test('主餐与配餐分别换菜，未解锁、库存仍在和无钱补一份时保留原菜', async () => {
  const f = setup();
  f.ctx.automatic = true;
  f.ctx.policy.replace = true;
  f.ctx.policy.remainingCoins = 12;
  f.menu.recipes.push(recipe(1901003), recipe(1900403));
  f.slots.main_slot = [slot({ remaining: 0 })];
  f.slots.side_slot = [slot({ slot_id: 5, slot_type: 2, dish_id: 1900001, remaining: 0 })];
  const { actions } = await read(f.ctx);
  assert.deepEqual(actions.map(a => [a.kind, a.slotId, a.dishId]), [['restock', 2, 1901002], ['replace', 5, 1900403]]);
  f.reply = { slot: { slot_id: 5, dish_id: 1900402 } };
  assert.equal((await perform(f.ctx, actions[1])).confirmed, false);
  f.slots.side_slot[0].unlocked = false;
  await assert.rejects(perform(f.ctx, actions[1]), changed);
  assert.equal(f.sent.length, 1);
});

test('研习报价在 30 分钟或菜谱变化后失效，扣费、目标与研发状态要同时吻合', async () => {
  const f = learning();
  f.now -= 3600000;
  const [attempt] = (await read(f.ctx)).actions;
  f.reply = { matched: true, research_cost: cost(500) };
  const { trial } = await perform(f.ctx, attempt);
  f.ctx.trials[trial.dishId] = trial;
  const [paid] = (await read(f.ctx)).actions;
  for (const reply of [{}, { recipe: recipe(1901002, 4).value },
    { recipe: recipe(1901002, 1).value, costs: cost(500) },
    { recipe: recipe(1901001, 4).value, costs: cost(500) },
    { recipe: recipe(1901002, 4).value, costs: cost(499) }]) {
    f.reply = reply;
    assert.equal((await perform(f.ctx, paid)).confirmed, false);
  }
  const writes = f.sent.length;
  f.menu.recipes[0].value.trial_progress = { ingredient_ids: dishes[1901002].ingredients.slice(3, 5) };
  await assert.rejects(perform(f.ctx, paid), changed);
  delete f.menu.recipes[0].value.trial_progress;
  f.now += 30 * 60000;
  await assert.rejects(perform(f.ctx, paid), changed);
  assert.equal(f.sent.length, writes);
});

test('菜单不能执行已变更的确认单，换号、跨日试配与异步旧库存不会写入', async () => {
  const f = setup();
  const [action] = (await read(f.ctx)).actions;
  await assert.rejects(perform(f.ctx, { ...action, count: action.count + 1 }), changed);
  f.slots.main_slot[0].remaining = 3;
  await assert.rejects(perform(f.ctx, action), changed);
  f.slots.main_slot[0].remaining = 2;
  f.ctx.assertCurrent = () => { throw new Error('会话变化'); };
  await assert.rejects(perform(f.ctx, action), /会话变化/);
  assert.deepEqual(f.sent, []);
  const g = learning();
  const [trial] = (await read(g.ctx)).actions;
  g.now += 10 * 60000;
  await assert.rejects(perform(g.ctx, trial), changed);
  assert.deepEqual(g.sent, []);
});
