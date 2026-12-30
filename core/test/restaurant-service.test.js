'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGameSceneCoordinator, SCENE_METHOD } = require('../src/runtime/game-scene-coordinator');
const { createRestaurantService, balance } = require('../src/services/restaurant-service');
const { encode, decode } = require('../src/services/restaurant-codec');
const { isFriendRequest } = require('../src/services/request-governor');
const { registerAdminRestaurantRoutes } = require('../src/controllers/admin-restaurant-routes');

const reward = [{ id: 1034, count: 20 }];
function task(id, type, fields) {
  return { id, task_type: type, progress: 5, total_progress: 5, is_unlocked: true,
    desc: '完成五次订单', rewards: reward, share_multiple: 2, ...fields };
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-control-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = { ms: Date.parse('2026-12-30T14:00:00+08:00'), socket: {}, gid: '101', connection: 'a',
    calls: [], writes: [], allowed: true, coins: 100, login: 300, roster: [], replies: {},
    info: { daily_tasks: [task(27, 8)] }, restaurant: { profile: { name: '小饭馆', level: 6, exp: 12 } } };
  const scene = createGameSceneCoordinator({
    identity: () => ({ key: f.connection, connected: true, revision: 1, level: 6, unlockedSceneIds: [1, 3] }),
    profile: () => ({ totalLimit: 80, perMethodLimit: 30, windowCount: 0 }),
    encodeScene: id => Buffer.from([8, id]),
    decodeScene: body => ({ global_scene_id: body[1], restaurant_scene_ext_data: body, farm_scene_ext_data: body }),
    send: async (name, method, body) => {
      f.calls.push(method === SCENE_METHOD ? body[1] : method);
      if (method === SCENE_METHOD) return { body };
      if (method === 'GetRestaurant') {
        if (f.shopError) throw f.shopError;
        return { body: encode('GetRestaurantReply', { restaurant: f.restaurant }) };
      }
      if (method === 'TaskInfo') {
        assert.deepEqual([...body], [8, 3]);
        assert.equal(name, 'gamepb.taskpb.TaskService');
        f.onRead?.();
        return { body: encode('TaskInfoReply', { task_info: f.info }) };
      }
      if (method === 'GetBag') {
        assert.deepEqual([...body], [8, 3]);
        const coins = f.onBalance?.() ?? f.coins;
        return { body: encode('GetBagReply', { global_scene_id: 3, virtual_items: [{ id: 1034, count: coins }] }) };
      }
      if (f.replies[method]) {
        const [type, value] = f.replies[method];
        return { body: encode(type, value) };
      }
      if (method === 'GetAllRecipeProgress') return { body: encode('MenuOverview', { recipes: [
        { id: 1901002, value: { dish_id: 1901002, recipe_state: 2 } },
      ] }) };
      f.writes.push({ name, method, body });
      if (f.onWrite) return { body: await f.onWrite(method, body) };
      return { body: encode('ClaimTaskRewardReply', { items: reward }) };
    },
  });
  f.restart = () => {
    f.bot = createRestaurantService({ account: 'demo', now: () => f.ms, wall: () => f.ms,
      admission: () => f.allowed, roster: () => f.roster, file: owner => path.join(dir, `${owner}.json`),
      network: { getWs: () => f.socket, isConnected: () => true, getUserState: () => ({ gid: f.gid, loginScene: { farmConfirmedAt: f.login } }),
        withRestaurantScene: scene.runRestaurant, sendMsgAsync: scene.send } });
  };
  f.restart();
  f.configure = settings => {
    const current = f.bot.automation();
    return f.bot.automation({ revision: current.revision, policy: { ...current.policy, ...settings } });
  };
  f.quote = async (view = 'tasks') => (await f.bot.state(view)).actions[0]?.quoteId;
  return f;
}

test('在场景 3 读取每日、成长和支线，排除同号冲突及未达标项，只领一项普通奖励', async t => {
  const f = fixture(t);
  f.info.growth_tasks = [task(28, 7), task(29, 7, { is_unlocked: false })];
  f.info.tasks = [task(31, 9), task(32, 9, { total_progress: 0 }), task(33, 9, { is_claimed: true }),
    task(34, 2), task(35, 9), task(35, 8)];
  assert.equal(f.bot.automation().policy.enabled, false);
  await f.bot.tick();
  assert.deepEqual(f.calls, []);
  const state = await f.bot.state('tasks');
  assert.deepEqual(f.calls, [3, 'GetRestaurant', 'TaskInfo', 1]);
  assert.deepEqual(state.actions.map(a => a.key), ['task:8:27:2026-12-30', 'task:7:28', 'task:9:31']);
  assert.equal(state.rows[0].rewards[0].name, '美食金币');
  const id = state.actions[0].quoteId;
  const first = f.bot.operate(id);
  assert.throws(() => f.bot.operate(id));
  assert.equal((await first).confirmed, true);
  assert.equal(f.writes.length, 1);
  assert.deepEqual([...f.writes[0].body], [8, 27]);
  assert.deepEqual(f.calls.slice(-5), [3, 'GetRestaurant', 'TaskInfo', 'ClaimTaskReward', 1]);
  f.restart();
  assert.equal((await f.bot.state('tasks')).actions.some(a => a.key.includes(':27:')), false);
});

test('餐厅每日活跃只发指定档位，混合农场快照和条件不符时不操作', async t => {
  const f = fixture(t);
  f.info.daily_tasks[0].progress = 2;
  f.info.actives = [{ type: 1, progress: 12, rewards: [
    { point_id: 5, status: 2, need_progress: 10, rewards: reward },
    { point_id: 6, status: 2, need_progress: 15 }, { point_id: 7, status: 1, need_progress: 10 },
  ] }];
  const state = await f.bot.state('tasks');
  assert.deepEqual(state.actions.map(a => a.kind), ['active']);
  assert.equal((await f.bot.operate(state.actions[0].quoteId)).confirmed, true);
  assert.equal(f.writes[0].method, 'ClaimDailyReward');
  assert.deepEqual([...f.writes[0].body], [8, 1, 18, 1, 5]);
  f.ms += 86400000;
  f.info.tasks = [task(99, 1)];
  assert.equal(await f.quote(), undefined);
});

test('过期、报价变化、换号和新连接都淘汰旧确认，未发送实质操作', async t => {
  const f = fixture(t);
  for (const change of [
    () => { f.ms += 90001; }, () => { f.gid = '102'; }, () => { f.socket = {}; }, () => { f.login++; },
    () => { f.info.daily_tasks[0].total_progress = 4; }, () => { f.allowed = false; },
  ]) {
    const quote = await f.quote();
    change();
    await assert.rejects(f.bot.operate(quote));
  }
  assert.equal(f.writes.length, 0);
  const old = f.bot.automation();
  f.configure({ tasks: true });
  assert.throws(() => f.bot.automation(old));
});

test('托管只在到点且仍授权时写入，重启保留开关，每轮只处理一个任务', async t => {
  const f = fixture(t);
  f.info.tasks = [task(31, 9)];
  f.configure({ enabled: true, tasks: true });
  f.restart();
  await f.bot.tick();
  assert.deepEqual(f.calls, []);
  f.ms += 60000;
  f.onRead = () => f.configure({ enabled: false });
  await assert.rejects(f.bot.tick());
  assert.equal(f.writes.length, 0);
  delete f.onRead;
  f.configure({ enabled: true });
  f.ms += 60000;
  await f.bot.tick();
  assert.equal(f.writes.length, 1);
  f.ms += 60000;
  await f.bot.tick();
  assert.deepEqual(f.writes.map(w => decode('ClaimTaskRewardRequest', w.body).id), ['27', '31']);
});

test('空回包、超时、奖励不符或晚到换号时持久阻止重领，读到已领取才核销', async t => {
  for (const fail of ['empty', 'timeout', 'other', 'change']) {
    const f = fixture(t);
    f.onWrite = () => {
      if (fail === 'timeout') throw new Error('timeout');
      if (fail === 'change') { f.gid = '121'; f.connection = 'b'; }
      return fail === 'empty' ? Buffer.alloc(0) : encode('ClaimTaskRewardReply', { items: [{ id: 1104, count: 15 }] });
    };
    const result = await f.bot.operate(await f.quote());
    assert.equal(result.confirmed, false);
    if (fail === 'change') {
      assert.equal(f.bot.automation().pending, 0);
      f.gid = '101'; f.connection = 'c';
    }
    f.restart();
    assert.equal(await f.quote(), undefined);
    assert.equal(f.bot.automation().pending, 1);
    f.info.daily_tasks[0].is_claimed = true;
    assert.equal(await f.quote(), undefined);
    assert.equal(f.bot.automation().pending, 0);
    assert.equal(f.writes.length, 1);
  }
});

test('同一编号任务跨北京时间零点时拒绝旧确认，新日重新判断', async t => {
  const f = fixture(t);
  f.ms = Date.parse('2026-12-30T23:59:59+08:00');
  const id = await f.quote();
  f.ms += 1200;
  await assert.rejects(f.bot.operate(id));
  assert.equal(f.writes.length, 0);
  assert.ok(await f.quote());
});

test('自家打扫使用空 packed 字段，核对数量和经验。好友打扫计入共享访问额度', async t => {
  const f = fixture(t);
  f.restaurant.social = { trashes: [{ trash_id: 42 }], can_clean_trash: true };
  f.configure({ enabled: true, clean: true });
  f.ms += 60000;
  f.onWrite = () => encode('CleanTrashReply', { cleaned_count: 1, rewards: [{ id: 1104, count: 5 }] });
  const result = await f.bot.tick();
  assert.equal(result.confirmed, true);
  assert.equal(result.rewards[0].name, '餐厅经验');
  const [{ name, method, body }] = f.writes;
  assert.equal(method, 'CleanTrash');
  assert.deepEqual([...body], [18, 0]);
  assert.equal(isFriendRequest(name, method, body, 101), false);
  assert.equal(isFriendRequest(name, method, Buffer.from([8, 42, 18, 0]), 101), true);
  assert.equal(isFriendRequest(name, 'MoochDish', Buffer.from([8, 42]), 101), true);
});

function setupMenu(f) {
  f.restaurant.dish_slots = { main_slot: [{ slot_id: 2, unlocked: true, slot_type: 1, dish_id: 1901002, remaining: 2, capacity: 10 }] };
  f.configure({ dailyCoins: 55, reserveCoins: 50 });
}
test('美食金币以餐厅背包为准，复核余额保底、当日累计和重启后不重复支付', async t => {
  const f = fixture(t);
  setupMenu(f);
  const state = await f.bot.state('menu');
  assert.equal(state.actions[0].cost, 44);
  let n = 0;
  f.onBalance = () => ++n === 2 ? 80 : 100;
  await assert.rejects(f.bot.operate(state.actions[0].quoteId));
  assert.equal(f.writes.length, 0);
  f.onWrite = () => { throw new Error('lost'); };
  const result = await f.bot.operate(await f.quote('menu'));
  assert.equal(result.confirmed, false);
  f.restart();
  assert.equal(f.bot.automation().spent, 44);
  f.restaurant.dish_slots.main_slot[0].remaining = 1;
  assert.equal(await f.quote('menu'), undefined);
  assert.equal(f.writes.length, 1);
  assert.equal(balance({ global_scene_id: 1 }, f.ms), null);
  assert.equal(balance({ global_scene_id: 3, physical_items: [{ id: '1034', count: '90', is_locked: true }], virtual_items: [] }, f.ms), 0);
});

test('拒绝付费请求不扣额度，回包跨天不会把新日已用额度变成负数', async t => {
  const f = fixture(t);
  setupMenu(f);
  f.onWrite = () => {
    f.ms += 86400000;
    throw Object.assign(new Error('denied'), { isServerBusinessError: true });
  };
  const result = await f.bot.operate(await f.quote('menu'));
  assert.equal(result.confirmed, false);
  assert.equal(f.bot.automation().spent, 0);
  assert.equal(f.bot.automation().pending, 0);
});

test('餐厅管理接口分账号鉴权，回包前再验业务代次，无效请求不转发', async () => {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post'].map(method => [method, (path, fn) => routes.set(method + path, fn)]));
  let scope = 'initial'; let access = false; let calls = 0;
  registerAdminRestaurantRoutes({
    app, getAccountIdFromRequest: () => 'a', canAccessAccount: () => access,
    provider: { getStatus: () => ({ connection: { connected: true } }), getGamePanelReadScope: () => scope,
      getRestaurantState: async () => { calls++; scope = 'next'; return { ok: true, data: { rows: ['old'] } }; } },
  });
  const send = async (endpoint, req) => {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await routes.get(endpoint)(req, res);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.data, undefined);
    return res.code;
  };
  assert.equal(await send('get/api/restaurant/state', { query: {} }), 403);
  access = true;
  assert.equal(await send('get/api/restaurant/state', { query: { friend: '-1' } }), 400);
  assert.equal(await send('post/api/restaurant/operate', { body: { method: 'Buy' } }), 400);
  assert.equal(await send('get/api/restaurant/state', { query: { view: 'tasks' } }), 409);
  assert.equal(calls, 1);
});

test('同一任务仍未领取、出现冲突或预期奖励为空，不能仅凭收到物品判定成功', async t => {
  for (const mode of ['unclaimed', 'duplicate', 'unknown']) {
    const f = fixture(t);
    if (mode === 'unknown') f.info.daily_tasks[0].rewards = [];
    const row = task(27, 8, { progress: 4 });
    if (mode === 'duplicate') f.info.tasks = [];
    const daily = mode === 'duplicate' ? [row, task(27, 8, { is_claimed: true })] : [row];
    f.onWrite = () => encode('ClaimTaskRewardReply', {
      items: reward, task_info: mode === 'unknown' ? undefined : { daily_tasks: daily },
    });
    assert.equal((await f.bot.operate(await f.quote())).confirmed, false);
    assert.equal(f.bot.automation().pending, 1);
    assert.equal(f.writes.length, 1);
  }
});

test('服务端扣费高于补餐报价时冻结全店付费，保留免费项目，人工核对不重发或退额度', async t => {
  const f = fixture(t);
  setupMenu(f);
  f.coins = 500;
  f.configure({ dailyCoins: 180, reserveCoins: 0, enabled: true, restock: true });
  const slot = f.restaurant.dish_slots.main_slot[0];
  slot.remaining = 8;
  const first = (await f.bot.state('menu')).actions[0];
  assert.equal(first.cost, 22);
  f.onWrite = () => encode('MenuRestockReply', { slots: [{ ...slot, remaining: 10 }], costs: [{ id: 1034, count: 69 }] });
  assert.equal((await f.bot.operate(first.quoteId)).confirmed, false);
  f.restart();
  const frozen = f.bot.automation();
  assert.equal(frozen.spent, 69);
  assert.equal(frozen.paymentBlocked, true);
  assert.equal(frozen.pendingItems[0].canCheck, false);
  const check = { revision: frozen.revision, checkedReceiptId: frozen.pendingItems[0].id };
  assert.throws(() => f.bot.automation(check));
  f.restaurant.dish_slots.main_slot.push({ ...slot, slot_id: 3, dish_id: 1901003 }, { ...slot, slot_id: 4, dish_id: 1901001 });
  const costs = async () => (await f.bot.state('menu')).actions.map(a => a.cost);
  assert.deepEqual(await costs(), [0]);
  assert.ok(await f.quote('tasks'));
  f.ms += 61000;
  assert.throws(() => f.bot.automation({ ...check, checkedReceiptId: '0'.repeat(64) }));
  const checked = f.bot.automation(check);
  assert.equal(checked.pending, 0);
  assert.equal(checked.policy.enabled, false);
  assert.equal(checked.paymentBlocked, true);
  assert.equal(checked.spent, 69);
  assert.throws(() => f.bot.automation(check));
  f.restart();
  assert.deepEqual(await costs(), [0]);
  assert.equal(f.writes.length, 1);
  f.ms += 86400000;
  assert.equal(f.bot.automation().spent, 0);
  assert.deepEqual(await costs(), [22, 36, 0]);
});

test('试配超时也占每日次数，重启和跨菜谱不突破十次，次日重算', async t => {
  const f = fixture(t);
  f.restaurant.profile.level = 40;
  const dishes = require('../src/gameConfig/RestaurantDishes.json');
  const ids = Object.keys(dishes).filter(id => dishes[id].type === 1 && dishes[id].level <= 40).slice(0, 15);
  f.replies.GetAllRecipeProgress = ['MenuOverview', { recipes: ids.map(id => ({ id, value: { dish_id: id, recipe_state: 1 } })) }];
  f.onWrite = () => { throw new Error('lost'); };
  for (let i = 0; i < 10; i++) {
    if (i === 5) f.restart();
    assert.equal((await f.bot.operate(await f.quote('menu'))).confirmed, false);
  }
  assert.equal(await f.quote('menu'), undefined);
  assert.equal(f.bot.automation().pending, 10);
  assert.equal(f.writes.length, 10);
  assert.equal(f.writes.every(w => w.method === 'TrialRecipe'), true);
  f.ms += 86400000;
  assert.ok(await f.quote('menu'));
});

function visit(f) {
  f.roster = [{ gid: '202', name: '好友甲' }, { gid: '203', name: '好友乙' }];
  f.replies.EnterScene = ['VisitEntered', { global_scene_id: 3 }];
  f.replies.LeaveScene = ['Empty', {}];
  f.replies.GetRestaurantVisitorView = ['VisitView', {
    restaurant: { social: { mooch_status: { enabled: true, can_mooch: true, stage_id: 5 } } },
  }];
}

test('自动偷吃必须独立确认，按账号而非好友每日限一次，遇到守卫即关闭', async t => {
  const f = fixture(t);
  visit(f);
  assert.throws(() => f.configure({ mooch: true, enabled: true }), /损失/);
  const settings = f.bot.automation();
  f.bot.automation({ revision: settings.revision, policy: { ...settings.policy, mooch: true, enabled: true }, acceptMoochRisk: true });
  f.onWrite = () => encode('VisitMeal', { exp: 12, coin: 23 });
  f.ms += 60000;
  assert.equal((await f.bot.tick()).confirmed, true);
  f.restart();
  f.ms += 61000;
  await f.bot.tick();
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].method, 'MoochDish');
  assert.equal(f.bot.automation().policy.mooch, true);
  f.ms += 86400000;
  f.onWrite = () => encode('VisitMeal', { lost_items: [{ id: 1034, count: 5 }], guard_catch: { guard_tier_id: 4 } });
  await f.bot.tick();
  f.restart();
  assert.equal(f.writes.length, 2);
  assert.equal(f.bot.automation().policy.mooch, false);
  assert.match(f.bot.automation().moochStop.message, /损失.*5/);
  assert.equal(f.bot.nextAt(), Infinity);
});

test('偷吃回执不明时拒绝重开，跨登录回执不可用于解锁', async t => {
  const f = fixture(t);
  visit(f);
  f.onWrite = () => Buffer.alloc(0);
  const state = await f.bot.state('friends', '202');
  const ack = await f.bot.operate(state.actions[0].quoteId);
  assert.equal(ack.confirmed, false);
  f.ms += 125000;
  const stale = f.bot.automation();
  f.login++;
  const current = f.bot.automation();
  assert.throws(() => f.bot.automation({ revision: current.revision, checkedReceiptId: stale.pendingItems[0].id }));
  assert.throws(() => f.bot.automation({ revision: current.revision, acceptMoochRisk: true,
    policy: { ...current.policy, mooch: true, enabled: true } }), /先核对/);
  assert.equal((await f.bot.state('friends', '203')).actions.length, 0);
  assert.equal(f.writes.length, 1);
});

test('免费偷师回执超时，读到同好友同菜且时间吻合的派遣后才能继续收回', async t => {
  const f = fixture(t);
  visit(f);
  const free = { id: '1034', count: '0' };
  const preview = { plan_study_sec: 300, expected_proficiency: 2, max_tuition: free };
  f.replies.GetStudyDispatches = ['VisitRecords', { records: [] }];
  f.replies.GetStudyCandidates = ['VisitChoices', { candidates: [{ dish_id: 1902001, proficiency_cap: 10, preview }] }];
  const state = await f.bot.state('study', '202');
  assert.equal(state.actions[0].kind, 'study');
  f.onWrite = () => { throw new Error('timeout'); };
  assert.equal((await f.bot.operate(state.actions[0].quoteId)).confirmed, false);
  f.restart();
  const record = { dispatch_id: 2, state: 2, host_gid: 202, dish_id: 1902001,
    start_at: f.ms - 120000, tuition: free, pending_proficiency: 2 };
  f.replies.GetStudyDispatches[1].records.push(record);
  assert.deepEqual((await f.bot.state('study', '202')).actions, []);
  record.start_at = f.ms;
  f.ms += 302000;
  assert.equal((await f.bot.state('study', '203')).actions.length, 0);
  assert.equal(f.bot.automation().pending, 1);
  const collect = (await f.bot.state('study', '202')).actions[0];
  assert.equal(collect.kind, 'recall');
  assert.equal(f.bot.automation().pending, 0);
  f.onWrite = () => encode('VisitRecalled', { gain_result: { gained_proficiency: 2, total_proficiency: 4 } });
  assert.equal((await f.bot.operate(collect.quoteId)).confirmed, true);
  assert.deepEqual(f.writes.map(w => w.method), ['DispatchStudy', 'RecallStudy']);
});

test('自动操作让位给农场优先任务，最后一次读回后仍需通过守卫', async t => {
  const f = fixture(t);
  assert.equal(f.bot.nextAt(), Infinity);
  f.configure({ enabled: true, tasks: true });
  assert.equal(f.bot.nextAt(), f.ms + 60000);
  let ready = true;
  f.ms += 60000;
  f.onRead = () => { ready = false; };
  await assert.rejects(f.bot.tick(() => ready));
  assert.equal(f.writes.length, 0);
  assert.equal(f.calls.at(-1), 1);
  f.gid = Number.MAX_SAFE_INTEGER + 1;
  assert.throws(() => f.bot.automation());
});

test('登录已解锁但店铺资料缺少正等级时仍查任务，不签发报价或拼出店内打扫', async t => {
  const f = fixture(t);
  for (const shop of [undefined, {}, { profile: {} }, { profile: { name: '小店' } },
    { profile: { level: 0 }, social: { trashes: [{ trash_id: 5 }], can_clean_trash: true } },
    { profile: { level: -1 } }, { profile: { level: '9007199254740992' } }]) {
    f.restaurant = shop;
    const state = await f.bot.state('tasks');
    assert.deepEqual(f.calls.splice(0), [3, 'GetRestaurant', 'TaskInfo', 1]);
    assert.equal(state.profile, null);
    assert.equal(state.shopUnconfirmed, true);
    assert.equal(state.sceneRecoveryRequired, false);
    assert.equal(state.rows.length, 1);
    assert.equal(state.rows[0].progress, 5);
    assert.equal(state.rows[0].status, '已达标');
    assert.equal(Object.hasOwn(state.rows[0], 'actionKey'), false);
    assert.deepEqual(state.actions, []);
  }
  f.info = {};
  assert.deepEqual((await f.bot.state('tasks')).rows, []);
  f.info = undefined;
  const missing = await f.bot.state('tasks');
  assert.match(missing.note, /没有返回任务进度/);
  assert.deepEqual(missing.actions, []);
  assert.equal(f.writes.length, 0);
});

test('未确认开店可看活动本期进度，旧报价、托管、菜品与好友访问均不得发出操作', async t => {
  const f = fixture(t);
  f.configure({ enabled: true, tasks: true, clean: true, opening: true });
  const quote = await f.quote();
  const shop = f.restaurant;
  f.restaurant = undefined;
  const now = Math.floor(f.ms / 1000);
  f.replies.List = ['PromoListReply', { activities: [{
    activity: { activity_id: 90, name: '开业大吉', begin_time: now - 2 * 86400, end_time: now + 500, visible: true },
    task: { tasks: [{ task_id: 71, progress: 2, target: 2, reward, status: 2, unlock_day: 2 }] },
  }] }];
  const events = await f.bot.state('events');
  assert.deepEqual(f.calls.slice(-4), [3, 'GetRestaurant', 'List', 1]);
  assert.equal(events.shopUnconfirmed, true);
  assert.equal(events.rows[0].progress, 2);
  assert.equal(events.rows[0].status, '开放日期待核实');
  assert.equal(Object.hasOwn(events.rows[0], 'actionKey'), false);
  assert.deepEqual(events.actions, []);
  assert.throws(() => f.bot.operate(quote));
  assert.equal((await f.bot.state('menu')).shopUnconfirmed, true);
  f.roster = [{ gid: '202', name: '小店' }];
  await assert.rejects(f.bot.state('friends', '202'));
  await assert.rejects(f.bot.state('study', '202'));
  f.ms += 61000;
  const skipped = await f.bot.tick();
  assert.equal(skipped.skipped, true);
  assert.deepEqual(f.calls.slice(-12), Array.from({ length: 4 }, () => [3, 'GetRestaurant', 1]).flat());
  assert.equal(f.bot.automation().pending, 0);
  assert.equal(f.writes.length, 0);
  f.restaurant = shop;
  const next = await f.quote();
  assert.ok(next && next !== quote);
  f.restaurant = {};
  await assert.rejects(f.bot.operate(next));
  assert.deepEqual(f.calls.slice(-3), [3, 'GetRestaurant', 1]);
  assert.equal(f.writes.length, 0);
});

test('仅明确的未创建业务错误允许继续查任务，传输故障和查询中断保留错误', async t => {
  const f = fixture(t);
  const code = { isServerBusinessError: true, serverErrorCode: 1054003 };
  f.shopError = Object.assign(new Error('fixture'), code);
  assert.equal((await f.bot.state('tasks')).shopUnconfirmed, true);
  assert.deepEqual(f.calls.splice(0), [3, 'GetRestaurant', 'TaskInfo', 1]);
  for (const error of [new Error('timeout'), { serverErrorCode: 1054003 }, { ...code, serverErrorCode: 1 }]) {
    f.shopError = error;
    await assert.rejects(f.bot.state('tasks'));
    assert.deepEqual(f.calls.splice(0), [3, 'GetRestaurant', 1]);
  }
  f.shopError = null;
  f.restaurant = null;
  f.onRead = () => { f.gid = '102'; };
  await assert.rejects(f.bot.state('tasks'));
  assert.equal(f.calls.at(-1), 1);
  assert.equal(f.writes.length, 0);
});
