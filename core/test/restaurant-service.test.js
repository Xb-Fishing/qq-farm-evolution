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
  const f = { reports: [], ms: Date.parse('2026-12-30T14:00:00+08:00'), socket: {}, gid: '101', connection: 'a',
    calls: [], writes: [], allowed: true, coins: 100, login: 300, roster: [], replies: {},
    info: { daily_tasks: [task(27, 8)] }, restaurant: { profile: { name: '小饭馆', level: 6, exp: 12 } } };
  const scene = createGameSceneCoordinator({
    identity: () => ({ key: f.connection, connected: true, revision: 1, level: 6, unlockedSceneIds: [1, 3] }),
    profile: () => ({ totalLimit: f.callLimit ?? 80, perMethodLimit: 30, windowCount: 0 }),
    encodeScene: id => Buffer.from([8, id]),
    decodeScene: body => ({ global_scene_id: body[1], restaurant_scene_ext_data: body, farm_scene_ext_data: body }),
    send: async (name, method, body) => {
      f.calls.push(method === SCENE_METHOD ? body[1] : method);
      if (method === SCENE_METHOD) {
        if (body[1] === 1 && f.missRestore) { f.missRestore = false; throw new Error('retry restore'); }
        return { body };
      }
      if (method === 'GetRestaurant') {
        f.onRestaurant?.();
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
      f.onRequest?.(method, body);
      if (method === 'GetAll' || method === 'GetGameFriends') {
        assert.equal(name, 'gamepb.friendpb.FriendService');
        assert.ok(isFriendRequest(name, method, body));
        return { body: f.listReply(method, body) };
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
    f.bot = createRestaurantService({ account: 'demo', report: (...args) => f.reports.push(args), now: () => f.ms, wall: () => f.ms,
      admission: ({ friend }) => f.allowed && (!friend || !f.quiet),
      roster: () => f.roster.filter(row => row.gid !== f.deniedFriend), platform: () => f.platform,
      refreshRoster: timeout => !f.fresh && f.refresh?.(timeout), file: owner => path.join(dir, `${owner}.json`),
      network: { getWs: () => f.socket, isConnected: () => true, getUserState: () => ({ gid: f.gid, loginScene: { farmConfirmedAt: f.login } }),
        withRestaurantScene: scene.runRestaurant, sendMsgAsync: scene.send } });
  };
  f.restart();
  f.recordFile = () => path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json')));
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

test('在途售出后补餐按原报价记一次扣费，重启后另一槽仍可付费', async t => {
  const f = fixture(t);
  setupMenu(f);
  const [first] = f.restaurant.dish_slots.main_slot;
  f.restaurant.dish_slots.main_slot.push({ ...first, slot_id: 3, remaining: 9, dish_id: 1902002 });
  f.onWrite = (method, body) => {
    assert.equal(method, 'RestockDish');
    const { slot } = decode('MenuRestockRequest', body);
    const firstOrder = slot.slot_id === '2';
    assert.deepEqual(slot, firstOrder
      ? { slot_id: '2', dish_id: '1901002', count: '4' }
      : { slot_id: '3', dish_id: '1902002', count: '1' });
    return encode('MenuRestockReply', {
      slots: [{ slot_id: slot.slot_id, dish_id: slot.dish_id, remaining: firstOrder ? 1 : 10 }],
      costs: [{ id: 1034, count: firstOrder ? 44 : 11 }],
    });
  };
  assert.equal((await f.bot.operate(await f.quote('menu'))).confirmed, true);
  first.remaining = 1;
  f.coins = 96;
  f.restart();
  assert.equal(f.bot.automation().spent, 44);
  const next = (await f.bot.state('menu')).actions.find(a => a.key.startsWith('restock:3:'));
  assert.equal((await f.bot.operate(next.quoteId)).confirmed, true);
  assert.equal(f.bot.automation().spent, 55);
  assert.equal(f.bot.automation().pending, 0);
  assert.equal(f.writes.length, 2);
});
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
    throw Object.assign(new Error('denied'), { isServerBusinessError: true, serverErrorCode: 123 });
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

function socialPolicy(f, switches) {
  const { policy, revision } = f.bot.automation();
  f.bot.automation({ revision, policy: { ...policy, enabled: true, ...switches },
    ...(switches.mooch && { acceptMoochRisk: true }) });
}

async function turn(f) {
  f.ms += 61000;
  return f.bot.tick();
}

function repeated(f, changes = {}) {
  const { policy, revision } = f.bot.automation();
  const next = { ...policy, enabled: true, mooch: true, moochRepeat: true, ...changes };
  return f.bot.automation({ revision, policy: next, acceptMoochRepeatRisk: true,
    ...((!policy.mooch || !policy.enabled) && { acceptMoochRisk: true }) });
}

test('好友托管旧设置默认每天一次，扩展需要独立同意，停开、换号和旧客户端不能沿用高风险同意', t => {
  const f = fixture(t);
  visit(f);
  socialPolicy(f, { mooch: true, friendClean: true });
  const file = f.recordFile();
  const old = JSON.parse(fs.readFileSync(file));
  delete old.policy.friendCleanStopNoExp;
  delete old.policy.moochRepeat;
  delete old.policy.moochBatch;
  delete old.moochPaused;
  delete old.friendCleanNoExp;
  delete old.friendCleanZero;
  fs.writeFileSync(file, JSON.stringify(old));
  f.restart();
  const before = f.bot.automation();
  assert.equal(before.policy.mooch, true);
  assert.equal(before.policy.friendCleanStopNoExp, false);
  assert.equal(before.policy.moochRepeat, false);
  assert.throws(() => f.configure({ moochRepeat: true }), /多次/);
  assert.throws(() => f.configure({ moochRepeat: 1 }), /无效/);
  assert.throws(() => f.configure({ moochRepeat: true, mooch: false }), /无效/);
  assert.throws(() => f.bot.automation({ revision: before.revision, policy: { ...old.policy, moochRepeat: true },
    acceptMoochRepeatRisk: true }), /无效/);
  const granted = repeated(f, { friendCleanStopNoExp: true });
  assert.equal(granted.policy.moochRepeat, true);
  assert.throws(() => repeated(f), /多次/);
  const off = f.configure({ enabled: false });
  assert.throws(() => f.bot.automation({ revision: off.revision, policy: { ...off.policy, enabled: true },
    acceptMoochRisk: true }), /多次/);
  f.gid = '102';
  assert.equal(f.bot.automation().policy.moochRepeat, false);
  assert.throws(() => f.bot.automation({ revision: off.revision, policy: { ...off.policy, enabled: true },
    acceptMoochRisk: true, acceptMoochRepeatRisk: true }), /变化/);
  f.gid = '101';
  const on = repeated(f);
  const saved = f.bot.automation({ revision: on.revision, policy: old.policy });
  assert.equal(saved.policy.moochRepeat, false);
  assert.equal(saved.policy.friendCleanStopNoExp, true);
  assert.equal(f.writes.length, 0);
});

test('多次偷吃的旧表单跨日失效，撤回授权、人工核对后均需重新同意', async t => {
  const f = fixture(t);
  visit(f);
  const initial = f.bot.automation();
  const body = { revision: initial.revision, policy: { ...initial.policy, mooch: true, moochRepeat: true, enabled: true } };
  assert.throws(() => f.bot.automation({ ...body, acceptMoochRisk: true }), /多次/);
  assert.throws(() => f.bot.automation({ ...body, acceptMoochRepeatRisk: true }), /损失/);
  f.ms += 86400000;
  assert.throws(() => f.bot.automation({ ...body, acceptMoochRisk: true, acceptMoochRepeatRisk: true }), /变化/);
  repeated(f);
  f.configure({ moochRepeat: false });
  assert.throws(() => f.configure({ moochRepeat: true }), /多次/);
  repeated(f);
  f.onWrite = () => Buffer.alloc(0);
  await turn(f);
  f.ms += 61000;
  const { pendingItems, revision } = f.bot.automation();
  const check = { revision, checkedReceiptId: pendingItems[0].id };
  assert.throws(() => f.bot.automation({ ...check, acceptMoochRepeatRisk: true }), /变化/);
  const checked = f.bot.automation(check);
  assert.equal(checked.policy.moochRepeat, false);
  assert.throws(() => f.bot.automation({ ...body, revision: checked.revision, acceptMoochRisk: true }), /多次/);
  repeated(f);
  f.ms += 31 * 60000;
  await turn(f);
  assert.equal(f.writes.length, 1);
  assert.match(f.bot.automation().history.checks[0].message, /暂停自动偷吃/);
  f.ms += 86400000;
  const next = f.bot.automation();
  assert.equal(next.moochPaused, false);
  assert.equal(next.moochUsed, false);
  assert.deepEqual(next.history.checks, []);
});

test('好友托管访店过程中降级、换号、静默或切日都取消这次写入，回执迟到也保留停用', async t => {
  for (const revoke of [f => f.configure({ moochRepeat: false }), f => { f.gid = '102'; },
    f => { f.quiet = true; }, f => { f.ms += 86400000; }]) {
    const f = fixture(t);
    visit(f);
    repeated(f);
    f.onRequest = method => { if (method === 'GetRestaurantVisitorView') revoke(f); };
    await assert.rejects(turn(f));
    assert.equal(f.writes.length, 0);
  }
  const f = fixture(t);
  visit(f);
  repeated(f);
  f.onWrite = () => {
    f.configure({ enabled: false, mooch: false, moochRepeat: false });
    return encode('VisitMeal', { coin: 5 });
  };
  await turn(f);
  f.restart();
  const { policy, moochUsed, moochPaused } = f.bot.automation();
  assert.equal(policy.enabled || policy.mooch || policy.moochRepeat, false);
  assert.equal(moochUsed, true);
  assert.equal(moochPaused, false);
});

test('多次自动偷吃仍按游戏资格和同一好友冷却，静默不跳过，恢复每天一次不重置用量', async t => {
  const f = fixture(t);
  visit(f);
  const meal = f.replies.GetRestaurantVisitorView[1].restaurant.social.mooch_status;
  repeated(f);
  f.onWrite = () => encode('VisitMeal', { coin: 8 });
  f.quiet = true;
  await turn(f);
  assert.equal(f.calls.length, 0);
  f.quiet = false;
  meal.can_mooch = false;
  await turn(f);
  meal.can_mooch = true;
  assert.equal(f.writes.length, 0);
  for (let i = 0; i < 4; i++) {
    meal.stage_id++;
    await turn(f);
    f.restart();
  }
  assert.deepEqual(f.writes.map(w => decode('VisitHost', w.body).host_gid), ['203', '202']);
  f.ms += 30 * 60000;
  await turn(f);
  assert.equal(f.writes.length, 3);
  f.configure({ moochRepeat: false });
  f.ms += 30 * 60000;
  await turn(f);
  assert.equal(f.writes.length, 3);
  f.ms += 86400000;
  await turn(f);
  assert.equal(f.writes.length, 4);
});

test('多次偷吃明确拒绝后当日暂停，之前已有成功则后续未发不能退回首笔次数', async t => {
  for (const rejected of [true, false]) {
    const f = fixture(t);
    visit(f);
    repeated(f);
    f.onWrite = () => encode('VisitMeal', { coin: 1 });
    await turn(f);
    f.onWrite = () => {
      throw Object.assign(new Error('拒绝'), rejected ? { isServerBusinessError: true, serverErrorCode: 11 }
        : { isLocalRequestRejection: true, outcome: 'not_sent' });
    };
    await turn(f);
    f.restart();
    assert.equal(f.bot.automation().moochUsed, true);
    assert.equal(f.bot.automation().moochPaused, rejected);
    f.configure({ moochRepeat: false });
    if (rejected) repeated(f);
    f.ms += 31 * 60000;
    f.onWrite = () => encode('VisitMeal', { exp: 1 });
    await turn(f);
    assert.equal(f.writes.length, 2);
    f.ms += 86400000;
    await turn(f);
    assert.equal(f.writes.length, 3);
  }
});

test('手动换阶段未发可逐次确认，不能缩短同店自动偷吃冷却，跨日和重启也保留', async t => {
  for (const acrossDay of [false, true]) {
    const f = fixture(t);
    if (acrossDay) f.ms = Date.parse('2026-12-30T23:55:00+08:00');
    visit(f);
    f.roster.splice(1);
    repeated(f);
    const meal = f.replies.GetRestaurantVisitorView[1].restaurant.social.mooch_status;
    const success = () => encode('VisitMeal', { coin: 5 });
    f.onWrite = success;
    await turn(f);
    const start = f.ms;
    assert.equal(f.writes.length, 1);
    f.ms += 61000;
    for (let i = 0; i < 2; i++) {
      meal.stage_id++;
      f.onWrite = () => { throw Object.assign(new Error('未发'), { isLocalRequestRejection: true, outcome: 'not_sent' }); };
      const quote = (await f.bot.state('friends', '202')).actions.find(a => a.kind === 'mooch');
      assert.ok(quote);
      assert.equal((await f.bot.operate(quote.quoteId)).confirmed, false);
      assert.equal(f.bot.automation().moochPaused, false);
      assert.equal((await f.bot.state('friends', '202')).actions.length, 0);
      f.ms += 5 * 60000;
      f.restart();
      f.onWrite = success;
      await turn(f);
      assert.equal(f.writes.length, i + 2);
      assert.equal(f.bot.automation().moochUsed, !acrossDay);
    }
    f.ms = start + 30 * 60000 - 61001;
    await turn(f);
    assert.equal(f.writes.length, 3);
    await turn(f);
    assert.equal(f.writes.length, 4);
    assert.equal(f.bot.automation().moochUsed, true);
  }
});

test('手动明确拒绝只暂停当日自动偷吃，重复拒绝、未发或开关变化不能清除暂停', async t => {
  for (const reject of [true, false]) {
    const f = fixture(t);
    visit(f);
    repeated(f);
    const manual = async refused => {
      f.onWrite = () => {
        throw Object.assign(new Error('未执行'), refused ? { isServerBusinessError: true, serverErrorCode: 11 }
          : { isLocalRequestRejection: true, outcome: 'not_sent' });
      };
      const quote = (await f.bot.state('friends', '203')).actions.find(a => a.kind === 'mooch');
      assert.ok(quote);
      assert.equal((await f.bot.operate(quote.quoteId)).confirmed, false);
    };
    await manual(reject);
    f.restart();
    if (reject) {
      f.ms += 5 * 60000;
      await manual(true);
      f.ms += 5 * 60000;
      await manual(false);
      f.configure({ moochRepeat: false });
      repeated(f);
    }
    const status = f.bot.automation();
    assert.equal(status.moochUsed, false);
    assert.equal(status.moochPaused, reject);
    const count = f.writes.length;
    f.onWrite = () => encode('VisitMeal', { coin: 1 });
    await turn(f);
    assert.equal(f.writes.length, count + Number(!reject));
    f.ms += 86400000;
    await turn(f);
    assert.equal(f.writes.length, count + Number(!reject) + 1);
  }
});

test('手动遇到守卫、损失或回执不完整均关闭单次和多次自动偷吃', async t => {
  for (const meal of [{ guard_catch: { guard_tier_id: 1 } }, { lost_items: [{ id: 1034, count: 2 }] }, {}]) {
    const f = fixture(t);
    visit(f);
    repeated(f);
    f.onWrite = () => encode('VisitMeal', meal);
    const quote = (await f.bot.state('friends', '203')).actions.find(a => a.kind === 'mooch');
    await f.bot.operate(quote.quoteId);
    f.restart();
    const status = f.bot.automation();
    assert.equal(status.policy.mooch, false);
    assert.equal(status.policy.moochRepeat, false);
    assert.equal(status.moochUsed, false);
    assert.equal(status.moochPaused, true);
    await turn(f);
    assert.equal(f.writes.length, 1);
  }
});

test('午夜前自动或手动被拒，次日同店仍要等满半小时再自动尝试，本地未发不增加冷却', async t => {
  for (const automatic of [false, true]) {
    for (const unsent of [false, true]) {
      const f = fixture(t);
      visit(f);
      f.roster.splice(1);
      repeated(f);
      f.ms = Date.parse('2026-12-30T23:55:00+08:00');
      f.onWrite = () => {
        throw Object.assign(new Error('未执行'), unsent ? { isLocalRequestRejection: true, outcome: 'not_sent' }
          : { isServerBusinessError: true, serverErrorCode: 11 });
      };
      const quote = async () => (await f.bot.state('friends', '202')).actions.find(a => a.kind === 'mooch');
      if (automatic) await turn(f);
      else await f.bot.operate((await quote()).quoteId);
      const start = f.ms;
      assert.equal(f.writes.length, 1);
      assert.equal(f.bot.automation().moochPaused, !unsent);
      f.ms += 5 * 60000;
      f.restart();
      assert.equal(f.bot.automation().moochPaused, false);
      assert.ok((await quote()).manualOnly);
      f.onWrite = () => encode('VisitMeal', { coin: 3 });
      await turn(f);
      assert.equal(f.writes.length, unsent ? 2 : 1);
      if (!unsent) {
        f.ms = start + 30 * 60000 - 61001;
        await turn(f);
        assert.equal(f.writes.length, 1);
        await turn(f);
        assert.equal(f.writes.length, 2);
      }
    }
  }
});

test('守卫编号异常时有奖励也不能确认或再尝试，无守卫时照常', async t => {
  for (const guard of [undefined, {}, { guard_tier_id: 0 }, { guard_tier_id: -1 }]) {
    const f = fixture(t);
    visit(f);
    repeated(f);
    f.onWrite = () => encode('VisitMeal', { coin: 9, guard_catch: guard });
    await turn(f);
    f.restart();
    await turn(f);
    const invalid = guard?.guard_tier_id === -1;
    assert.equal(f.writes.length, invalid ? 1 : 2);
    const status = f.bot.automation();
    assert.equal(status.pending, Number(invalid));
    assert.equal(status.policy.moochRepeat, !invalid);
    if (invalid) assert.throws(() => repeated(f), /先核对/);
  }
});

test('多次自动偷吃遇守卫、物品损失和未确认响应都关闭两项，迟到的旧风险确认不可复用', async t => {
  for (const meal of [{ guard_catch: { guard_tier_id: 3 } }, { lost_items: [{ id: 1034, count: 2 }] }, {}]) {
    const f = fixture(t);
    visit(f);
    const start = repeated(f);
    f.onWrite = () => encode('VisitMeal', meal);
    await turn(f);
    f.restart();
    const paused = f.bot.automation();
    assert.equal(paused.policy.mooch, false);
    assert.equal(paused.policy.moochRepeat, false);
    assert.equal(paused.moochPaused, true);
    assert.throws(() => f.bot.automation({ revision: start.revision, policy: start.policy,
      acceptMoochRisk: true, acceptMoochRepeatRisk: true }), /变化/);
    if (paused.pending) {
      assert.throws(() => repeated(f), /先核对/);
      f.ms += 86400000;
      assert.throws(() => repeated(f), /先核对/);
    } else {
      repeated(f);
      await turn(f);
    }
    assert.equal(f.writes.length, 1);
  }
});

function helping(t, options) {
  const f = fixture(t);
  visit(f);
  const social = f.replies.GetRestaurantVisitorView[1].restaurant.social;
  Object.assign(social, { can_clean_trash: true, trashes: [{ trash_id: 97 }] });
  socialPolicy(f, { friendClean: true, friendCleanStopNoExp: true, ...options });
  f.help = async reply => {
    social.trashes[0].trash_id++;
    f.onWrite = () => encode('VisitCleaned', reply);
    return turn(f);
  };
  return f;
}

test('成功帮扫两次回执未列经验才暂停，正经验清零，未确认或换号不增加，手动和其他托管照常', async t => {
  const f = helping(t);
  const noXP = { cleaned_count: 1 };
  await f.help(noXP);
  assert.equal(f.bot.automation().friendCleanNoExp, 1);
  assert.equal(f.bot.automation().friendCleanPaused, false);
  await f.help({ cleaned_count: 1, rewards: [{ id: 1104, count: 7 }] });
  assert.equal(f.bot.automation().friendCleanNoExp, 0);
  await f.help({});
  assert.equal(f.bot.automation().friendCleanNoExp, 0);
  assert.equal(f.bot.automation().pending, 1);
  await f.help(noXP);
  assert.equal(f.bot.automation().friendCleanNoExp, 1);
  f.restart();
  await f.help(noXP); // The old trash is gone. Reconciliation cannot prove the reward.
  assert.equal(f.bot.automation().pending, 0);
  assert.equal(f.bot.automation().friendCleanNoExp, 1);
  await f.help(noXP);
  f.restart();
  assert.equal(f.bot.automation().friendCleanPaused, true);
  assert.equal(f.bot.automation().friendCleanNoExp, 2);
  const before = f.calls.length;
  await f.help(noXP);
  assert.equal(f.calls.length, before);
  assert.match(f.bot.automation().history.checks[0].message, /暂停.*帮扫|帮扫.*暂停/);
  f.gid = '102';
  assert.equal(f.bot.automation().friendCleanPaused, false);
  f.gid = '101';
  const available = (await f.bot.state('friends', '203')).actions.find(a => a.kind === 'friendClean');
  assert.equal((await f.bot.operate(available.quoteId)).confirmed, true);
  assert.equal(f.bot.automation().friendCleanPaused, true);
  f.configure({ tasks: true });
  f.onWrite = () => encode('ClaimTaskRewardReply', { items: reward });
  await turn(f);
  await turn(f);
  assert.ok(f.writes.some(w => w.method === 'ClaimTaskReward'));
  f.ms += 86400000;
  assert.equal(f.bot.automation().friendCleanPaused, false);
  assert.equal(f.bot.automation().friendCleanNoExp, 0);
});

test('打扫明确零经验只影响本账号自动帮扫，缺字段单次不等同于零，切日迟到回执不计入新日', async t => {
  const zero = { cleaned_count: 1, rewards: [{ id: 1104, count: 0 }] };
  const f = helping(t);
  assert.equal((await f.help(zero)).confirmed, true);
  assert.equal(f.bot.automation().friendCleanPaused, true);
  assert.equal(f.bot.automation().friendCleanNoExp, 1);
  f.configure({ friendCleanStopNoExp: false });
  assert.equal(f.bot.automation().friendCleanPaused, false);
  await f.help(zero);
  assert.equal(f.writes.length, 2);
  const late = helping(t);
  late.onWrite = () => {
    late.ms += 86400000;
    return encode('VisitCleaned', zero);
  };
  await turn(late);
  assert.equal(late.bot.automation().friendCleanNoExp, 0);
});

test('多次偷吃和帮扫同开时两个动作都能执行，帮扫暂停后仍能轮换符合资格的店主', async t => {
  const f = fixture(t);
  visit(f);
  f.roster.push({ gid: '204', name: '好友丙' });
  const social = f.replies.GetRestaurantVisitorView[1].restaurant.social;
  Object.assign(social, { can_clean_trash: true, trashes: [{ trash_id: 98 }] });
  repeated(f, { friendClean: true, friendCleanStopNoExp: true });
  f.onWrite = method => method === 'MoochDish' ? encode('VisitMeal', { exp: 5 })
    : encode('VisitCleaned', { cleaned_count: 1, rewards: [{ id: 1104, count: 0 }] });
  for (let i = 0; i < 3; i++) { await turn(f); f.restart(); }
  assert.deepEqual(f.writes.map(w => w.method), ['MoochDish', 'CleanTrash', 'MoochDish']);
  assert.equal(f.bot.automation().friendCleanPaused, true);
  assert.equal(f.bot.automation().friendCleanNoExp, 1);
});

test('餐厅帮扫一直有目标时仍按账号每天最多偷吃一次，打扫和自家任务继续轮转', async t => {
  const f = fixture(t);
  visit(f);
  const social = f.replies.GetRestaurantVisitorView[1].restaurant.social;
  Object.assign(social, { can_clean_trash: true, trashes: [{ trash_id: 97 }] });
  socialPolicy(f, { tasks: true, friendClean: true, mooch: true });
  f.onWrite = method => {
    if (method === 'ClaimTaskReward') return encode('ClaimTaskRewardReply', { items: reward });
    if (method === 'CleanTrash') return encode('VisitCleaned', { cleaned_count: 1 });
    return encode('VisitMeal', { coin: 4 });
  };
  for (let i = 0; i < 8; i++) {
    social.trashes[0].trash_id++;
    await turn(f);
    f.restart();
  }
  const count = method => f.writes.filter(w => w.method === method).length;
  assert.equal(count('MoochDish'), 1);
  assert.equal(count('CleanTrash'), 3);
  assert.equal(count('ClaimTaskReward'), 1);
  assert.equal(f.calls.filter(c => c === 'EnterScene').length, 4);
  f.ms += 86400000;
  await turn(f);
  await turn(f);
  assert.equal(count('MoochDish'), 2);
  assert.equal(f.bot.automation().spent, 0);
});

test('托管仅在没有本次登录的餐厅名单时借一次已有摘要读取，静默、账号和开关变化均不入场', async t => {
  for (const branch of ['ready', 'empty', 'no-proof', 'quiet', 'disabled', 'new-login', 'pause', 'changed']) {
    const f = fixture(t);
    visit(f);
    const targets = f.roster;
    f.roster = [];
    f.fresh = branch === 'empty';
    f.quiet = branch === 'quiet';
    socialPolicy(f, { mooch: true });
    let reads = 0;
    f.refresh = async () => {
      reads++;
      if (branch !== 'no-proof') f.roster = targets;
      if (branch === 'disabled') f.configure({ enabled: false });
      if (branch === 'new-login') f.login++;
      if (branch === 'pause') f.allowed = false;
      if (branch === 'changed') f.quiet = true;
    };
    f.onWrite = () => encode('VisitMeal', { exp: 1 });
    await turn(f);
    assert.equal(reads, ['empty', 'quiet'].includes(branch) ? 0 : 1, branch);
    assert.equal(f.writes.length, branch === 'ready' ? 1 : 0, branch);
    assert.equal(f.calls.includes('EnterScene'), branch === 'ready', branch);
    if (branch === 'ready') {
      f.roster = [];
      await turn(f);
      assert.equal(reads, 1, '自动偷吃的每日额度用完后不为此刷新名单');
    }
    if (branch === 'disabled') assert.equal(f.bot.automation().policy.enabled, false);
  }
});

test('自动收回以本次派遣店主为准，名单重排后当轮核准，只在自家结算', async t => {
  for (const branch of ['ready', 'disabled', 'excluded', 'nonfree', 'later', 'ambiguous']) {
    const f = fixture(t);
    visit(f);
    const task = { dispatch_id: 7, state: 2, host_gid: branch === 'excluded' ? 204 : 203, dish_id: 1902001,
      tuition: { id: 1034, count: branch === 'nonfree' ? 1 : 0 }, pending_proficiency: 2,
      recall_ready_at: f.ms + (branch === 'later' ? 900000 : 0) };
    const records = branch === 'ambiguous' ? [task, { ...task, dispatch_id: 8 }] : [task];
    f.replies.GetStudyDispatches = ['VisitRecords', { records }];
    socialPolicy(f, { study: true, recall: branch !== 'disabled' });
    f.onWrite = () => encode('VisitRecalled', { gain_result: { gained_proficiency: 2, total_proficiency: 4 } });
    for (let i = 0; i < 3; i++) {
      await turn(f);
      assert.equal(f.writes.length, branch === 'ready' ? 1 : 0, branch);
      f.roster.reverse();
      f.restart();
    }
    assert.equal(f.calls.includes('EnterScene'), false);
    if (branch === 'ready') {
      assert.equal(f.writes[0].method, 'RecallStudy');
      assert.deepEqual(decode('VisitRecall', f.writes[0].body), { dispatch_id: '7' });
    }
  }
});

test('自动偷师跳过最近学过的店主，只访问一次另一位当前好友，仍要求明确的免费预览', async t => {
  for (const branch of ['ready', 'unknown', 'paid', 'no-other', 'tie', 'disabled']) {
    const f = fixture(t);
    visit(f);
    const tuition = { id: 1034, count: branch === 'paid' ? 1 : 0 };
    if (branch === 'unknown') delete tuition.count;
    const preview = { plan_study_sec: 300, expected_proficiency: 2, max_tuition: tuition };
    const done = { dispatch_id: 2, state: 3, host_gid: 202, dish_id: 1902001, start_at: f.ms - 600000 };
    const hosts = [];
    f.onRequest = (method, body) => {
      if (method === 'EnterScene') hosts.push(decode('VisitEnter', body).host_gid);
      if (method === 'GetStudyCandidates') hosts.push(decode('VisitHost', body).host_gid);
      if (method === 'LeaveScene') hosts.push(decode('VisitLeave', body).host_gid);
    };
    const records = branch === 'tie' ? [done, { ...done, dispatch_id: 3, host_gid: 203 }] : [done];
    if (branch === 'no-other') f.roster.pop();
    f.replies.GetStudyDispatches = ['VisitRecords', { records }];
    f.replies.GetStudyCandidates = ['VisitChoices', { candidates: [{ dish_id: 1902001, proficiency_cap: 10, preview }] }];
    socialPolicy(f, { study: branch !== 'disabled', recall: true });
    f.onWrite = () => encode('VisitStarted', { dispatch_id: 4, preview });
    await turn(f);
    const visits = ['ready', 'unknown', 'paid'].includes(branch) ? 1 : 0;
    assert.equal(f.calls.filter(m => m === 'EnterScene').length, visits, branch);
    assert.equal(f.calls.filter(m => m === 'LeaveScene').length, visits, branch);
    assert.deepEqual(hosts, visits ? ['203', '203', '203'] : []);
    assert.equal(f.writes.length, branch === 'ready' ? 1 : 0, branch);
    if (branch === 'ready') {
      assert.equal(f.writes[0].method, 'DispatchStudy');
      assert.deepEqual(decode('VisitStart', f.writes[0].body), { host_gid: '203', dish_id: '1902001' });
      assert.equal(f.bot.automation().pending, 0);
    }
  }
});

test('自动收回超时后原单优先核对，不因上次店主被跳过而卡住或重发', async t => {
  const f = fixture(t);
  visit(f);
  const record = { dispatch_id: 12, state: 2, host_gid: 202, dish_id: 1902001, start_at: f.ms - 500000,
    tuition: { id: 1034, count: 0 }, pending_proficiency: 2 };
  f.replies.GetStudyDispatches = ['VisitRecords', { records: [record] }];
  f.replies.GetStudyCandidates = ['VisitChoices', { candidates: [] }];
  socialPolicy(f, { study: true, recall: true });
  f.onWrite = () => { throw new Error('timeout'); };
  assert.equal((await turn(f)).confirmed, false);
  f.restart();
  assert.equal(f.bot.automation().pending, 1);
  record.state = 3;
  record.gained_proficiency = 2;
  f.roster.reverse();
  await turn(f);
  assert.equal(f.bot.automation().pending, 0);
  assert.equal(f.calls.includes('EnterScene'), false);
  assert.deepEqual(f.writes.map(w => w.method), ['RecallStudy']);
});

test('偷师选择另一位好友前撤销托管，不访问或派遣', async t => {
  const f = fixture(t);
  visit(f);
  const done = { dispatch_id: 7, state: 3, host_gid: 202, dish_id: 1902001, start_at: f.ms - 500000 };
  f.replies.GetStudyDispatches = ['VisitRecords', { records: [done] }];
  f.replies.GetStudyCandidates = ['VisitChoices', { candidates: [] }];
  socialPolicy(f, { study: true });
  f.onRequest = method => {
    if (method === 'GetStudyDispatches') f.configure({ study: false });
  };
  await assert.rejects(turn(f), /状态或账号已变化/);
  assert.equal(f.calls.includes('EnterScene'), false);
  assert.equal(f.writes.length, 0);
});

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

test('手动偷师选错好友仅提示实时名单内的派遣店主，切换后仍需确认且只收回一次', async t => {
  const f = fixture(t);
  visit(f);
  const task = { dispatch_id: 7, state: 2, host_gid: 203, dish_id: 1902001,
    tuition: { id: 1034, count: 0 }, pending_proficiency: 2 };
  f.replies.GetStudyDispatches = ['VisitRecords', { records: [task] }];
  const before = f.calls.length;
  const wrong = await f.bot.state('study', '202');
  assert.deepEqual(f.calls.slice(before), [3, 'GetRestaurant', 'GetStudyDispatches', 1]);
  assert.deepEqual(wrong.actions, []);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(wrong.studyHost, { gid: '203', name: '好友乙' });
  assert.equal(Object.hasOwn(wrong, 'activeHost'), false);

  const right = await f.bot.state('study', wrong.studyHost.gid);
  assert.equal(right.studyHost, undefined);
  assert.deepEqual(right.actions.map(({ kind, label, cost }) => ({ kind, label, cost })), [
    { kind: 'recall', label: '收回', cost: 0 },
  ]);
  assert.equal(f.writes.length, 0);
  f.onWrite = () => encode('VisitRecalled', { gain_result: { gained_proficiency: 2, total_proficiency: 4 } });
  const { quoteId } = right.actions[0];
  assert.equal((await f.bot.operate(quoteId)).confirmed, true);
  assert.throws(() => f.bot.operate(quoteId));
  assert.deepEqual((await f.bot.state('study', '203')).actions, []);
  assert.deepEqual(f.writes.map(w => w.method), ['RecallStudy']);
});

test('手动偷师仅提示唯一有效普通派遣，并在异步读取结束后核对名单和账号', async t => {
  const f = fixture(t);
  visit(f);
  const task = { dispatch_id: 7, state: 1, host_gid: 203, dish_id: 1902001 };
  f.replies.GetStudyCandidates = ['VisitChoices', { candidates: [] }];
  const respond = records => { f.replies.GetStudyDispatches = ['VisitRecords', { records }]; };
  respond([task]);
  assert.deepEqual((await f.bot.state('study', '202')).studyHost, { gid: '203', name: '好友乙' });
  for (const records of [[{ ...task, host_type: 1 }], [task, { ...task, dispatch_id: 8 }],
    [{ ...task, dispatch_id: 0 }], undefined]) {
    respond(records);
    const state = await f.bot.state('study', '202');
    assert.equal(state.studyHost, undefined);
    assert.deepEqual(state.actions, []);
  }
  respond([task]);
  f.onRequest = method => {
    if (method === 'GetStudyDispatches') f.roster = f.roster.filter(f => f.gid !== '203');
  };
  const removed = await f.bot.state('study', '202');
  assert.equal(removed.studyHost, undefined);
  assert.deepEqual(removed.actions, []);
  assert.doesNotMatch(JSON.stringify(removed), /好友乙|"203"/);
  visit(f);
  f.onRequest = method => {
    if (method === 'GetStudyDispatches') f.gid = '102';
  };
  const before = f.calls.length;
  await assert.rejects(f.bot.state('study', '202'));
  assert.equal(f.calls.slice(before).includes('EnterScene'), false);
  assert.deepEqual(f.writes, []);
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

test('开店等级已确认但日期缺失或在未来时，按开业日解锁的任务不报价、不托管', async t => {
  const f = fixture(t);
  const now = f.ms / 1000;
  const task = { task_id: 71, progress: 2, target: 2, reward, status: 2, unlock_day: 2 };
  f.replies.List = ['PromoListReply', { activities: [{
    activity: { activity_id: 90, name: '开业大吉', begin_time: now - 3 * 86400, end_time: now + 86400, visible: true },
    task: { tasks: [task] },
  }] }];
  f.configure({ enabled: true, opening: true });
  f.restaurant.profile.created_at = now - 86400;
  const quote = await f.quote('events');
  assert.ok(quote);
  delete f.restaurant.profile.created_at;
  await assert.rejects(f.bot.operate(quote));
  for (const created of [undefined, 0, -1, now + 3600]) {
    task.unlock_day = created > now ? 1 : 2;
    f.restaurant.profile.created_at = created;
    const state = await f.bot.state('events');
    assert.equal(state.rows[0].status, '开放日期待核实');
    assert.equal(state.actions.length, 0);
    f.ms += 61000;
    assert.equal((await f.bot.tick()).skipped, true);
  }
  assert.equal(f.writes.length, 0);
  assert.equal(f.bot.automation().pending, 0);
  task.unlock_day = 2;
  f.restaurant.profile.created_at = now;
  assert.equal((await f.bot.state('events')).rows[0].status, '未解锁');
  f.restaurant.profile.created_at = (now - 86400) * 1000;
  assert.ok(await f.quote('events'));
  delete f.restaurant.profile.created_at;
  task.unlock_day = 0;
  assert.ok(await f.quote('events'));
});

async function pendingSwap(t) {
  const f = fixture(t);
  f.restaurant.profile.level = 30;
  f.slot = { slot_id: 3, unlocked: true, slot_type: 1, capacity: 10 };
  f.restaurant.dish_slots = { main_slot: [f.slot], side_slot: [] };
  f.recipe = { id: 1901001, value: { dish_id: 1901001, recipe_state: 2 } };
  f.replies.GetAllRecipeProgress = ['MenuOverview', { recipes: [f.recipe] }];
  f.coins = 1500;
  f.configure({ enabled: true, replace: true, restock: true, dailyCoins: 1400 });
  f.onWrite = () => Buffer.alloc(0);
  const result = await f.bot.operate(await f.quote('menu'));
  assert.equal(result.confirmed, false);
  assert.equal(f.bot.automation().pending, 1);
  assert.deepEqual(f.writes.map(w => w.method), ['ReplaceDish']);
  f.slot.dish_id = f.recipe.id;
  return f;
}

test('旧版零额换菜未核价时隐藏错误免费提示，待核跨日保留，人工标记只留当日冻结', async t => {
  const f = await pendingSwap(t);
  const record = JSON.parse(fs.readFileSync(f.recordFile()));
  const old = record.receipts['slot:3'];
  delete old.replace;
  Object.assign(old, { key: 'replace:3:0:1901006', label: '上架旋子凉粉 · 上架免费，补货每份 41 美食金币' });
  fs.writeFileSync(f.recordFile(), JSON.stringify(record));
  f.ms += 86400000;
  f.restart();
  const due = f.bot.automation();
  assert.equal(due.paymentBlocked, true);
  assert.equal(due.paymentPending, true);
  assert.equal(due.paymentHeldToday, false);
  const [ticket] = due.pendingItems;
  assert.match(ticket.label, /第 3 槽.*旋子凉粉/);
  assert.doesNotMatch(ticket.label, /免费/);
  assert.equal(ticket.costUnclear, true);
  assert.equal(ticket.view, undefined);
  assert.equal(ticket.canCheck, true);
  const checked = f.bot.automation({ revision: due.revision, checkedReceiptId: ticket.id });
  assert.equal(checked.paymentBlocked, true);
  assert.equal(checked.paymentHeldToday, true);
  assert.equal(checked.paymentPending, false);
  assert.equal(checked.policy.enabled, false);
  f.restart();
  assert.equal(f.bot.automation().paymentHeldToday, true);
  f.ms += 86400000;
  const next = f.bot.automation();
  assert.equal(next.paymentBlocked, false);
  assert.equal(next.paymentHeldToday, false);
  assert.equal(next.policy.enabled, false);
  assert.equal(f.writes.length, 1);
});

test('重启后只从同一餐厅确认免费换菜目标已上架，本轮不补货也不重发', async t => {
  const f = await pendingSwap(t);
  f.restart();
  f.ms += 60000;
  const before = f.calls.length;
  await f.bot.tick();
  assert.deepEqual(f.calls.slice(before), [3, 'GetRestaurant', 'GetBag', 'GetAllRecipeProgress', 1]);
  const status = f.bot.automation();
  assert.equal(status.pending, 0);
  assert.equal(status.spent, 0);
  assert.equal(status.policy.enabled, true);
  assert.match(status.last.message, /第 3 槽.*酸辣土豆丝.*未重发/);
  f.restart();
  assert.equal(f.bot.automation().pending, 0);
  assert.equal((await f.bot.state('menu')).actions[0].kind, 'restock');
  assert.equal(f.writes.length, 1);
});

test('旧版免费换菜允许从新库存核对，未核清的补货与额度保持原状', async t => {
  const f = await pendingSwap(t);
  const file = f.recordFile();
  const data = JSON.parse(fs.readFileSync(file));
  delete data.receipts['slot:3'].replace;
  data.spent = 122;
  data.receipts['slot:4'] = { state: 'pending', at: f.ms, until: 0, cost: 122, label: '补货',
    key: 'restock:4:1905015:0:1:122', costUnclear: true };
  fs.writeFileSync(file, JSON.stringify(data));
  f.slot.remaining = 4;
  f.restart();
  const state = await f.bot.state('menu');
  assert.equal(state.pendingChanged, true);
  assert.equal('installed' in state, false);
  assert.equal((await f.bot.state('menu')).pendingChanged, undefined);
  const status = f.bot.automation();
  assert.equal(status.paymentBlocked, true);
  assert.equal(status.spent, 122);
  assert.deepEqual(status.pendingItems.map(x => x.label), ['补货']);
  assert.equal(f.writes.length, 1);
});

test('换菜不按名称或时间猜测，换号、读到旧库存、槽位或菜谱信息不完整时继续等待', async t => {
  const f = await pendingSwap(t);
  f.gid = '102';
  await f.bot.state('menu');
  f.gid = '101';
  assert.equal(f.bot.automation().pending, 1);
  const other = { ...f.slot, slot_id: 4 };
  for (const main of [[], [other], [f.slot, other], [f.slot, { ...f.slot, unlocked: false }],
    [f.slot, { ...other, unlocked: false }], ...[{ unlocked: false }, { dish_id: 1901002 }, { dish_id: 0 },
      { capacity: 0 }, { capacity: 9 }, { remaining: 11 }, { slot_type: 2 }].map(value => [{ ...f.slot, ...value }])]) {
    f.restaurant.dish_slots.main_slot = main;
    await f.bot.state('menu');
    assert.equal(f.bot.automation().pending, 1, JSON.stringify(main));
  }
  f.restaurant.dish_slots.main_slot = [f.slot];
  for (const recipes of [[], [f.recipe, f.recipe], [{ id: f.recipe.id, value: { recipe_state: 1 } }]]) {
    f.replies.GetAllRecipeProgress[1].recipes = recipes;
    await f.bot.state('menu');
    assert.equal(f.bot.automation().pending, 1);
  }
  f.replies.GetAllRecipeProgress[1].recipes = [f.recipe];
  f.onBalance = () => { f.gid = '103'; };
  await assert.rejects(f.bot.state('menu'));
  f.gid = '101';
  assert.equal(f.bot.automation().pending, 1);
  assert.equal(f.writes.length, 1);
});

test('付费、费用不明、未来时间或目标不一致的记录都不能按免费换菜核销', async t => {
  const f = await pendingSwap(t);
  const file = f.recordFile();
  const data = JSON.parse(fs.readFileSync(file));
  const original = data.receipts['slot:3'];
  for (const value of [{ cost: 1 }, { costUnclear: true }, { at: f.ms + 1 }, { until: f.ms + 1 },
    { replace: null }, { key: 'replace:3:1901001:1901001' }, { key: 'replace:3:0:1901002' },
    { key: 'replace:4:0:1901001' }, { key: 'replace:3:99999999:1901001' }, { key: 'restock:3:0:1901001' }]) {
    data.receipts['slot:3'] = { ...original, ...value };
    fs.writeFileSync(file, JSON.stringify(data));
    await f.bot.state('menu');
    assert.equal(f.bot.automation().pending, 1, JSON.stringify(value));
  }
  assert.equal(f.writes.length, 1);
});

test('旧账本将完整换菜键上的非零单价菜保留为扣费待核，仍可人工处理', async t => {
  const f = await pendingSwap(t);
  const file = f.recordFile();
  const data = JSON.parse(fs.readFileSync(file));
  const ticket = data.receipts['slot:3'];
  delete ticket.replace;
  ticket.key = 'replace:3:0:1905015';
  fs.writeFileSync(file, JSON.stringify(data));
  f.recipe.id = f.recipe.value.dish_id = f.slot.dish_id = 1905015;
  f.slot.remaining = 4;
  f.ms += 60000;
  f.restart();
  assert.equal((await f.bot.state('menu')).pendingChanged, undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(data));
  const status = f.bot.automation();
  assert.equal(status.pending, 1);
  assert.equal(status.paymentBlocked, true);
  assert.equal(status.spent, 0);
  assert.equal(status.pendingItems[0].canCheck, true);
  const checked = f.bot.automation({ revision: status.revision, checkedReceiptId: status.pendingItems[0].id });
  assert.equal(checked.pending, 0);
  assert.equal(checked.paymentBlocked, true);
  assert.equal(f.writes.length, 1);
});

test('旧账本换菜目标从目录移除后仍保留跨天扣费待核', async t => {
  const f = await pendingSwap(t);
  const file = f.recordFile();
  const data = JSON.parse(fs.readFileSync(file));
  const ticket = data.receipts['slot:3'];
  delete ticket.replace;
  ticket.key = 'replace:3:0:1999999';
  fs.writeFileSync(file, JSON.stringify(data));
  f.ms += 86400000;
  f.restart();

  const status = f.bot.automation();
  assert.equal(status.pending, 1);
  assert.equal(status.paymentBlocked, true);
  assert.equal(status.spent, 0);
  assert.equal(status.pendingItems[0].canCheck, true);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(data));
  assert.equal(f.writes.length, 1);
});

test('补货结果与拒绝标记冲突时保留预占，跨会话、冷却期和重启也不会重复支付', async t => {
  const { encode: pack, decode: unpack } = require('../src/runtime/session-codec');
  const business = { isServerBusinessError: true, serverErrorCode: 123 };
  const local = { isLocalRequestRejection: true };
  const mixedFailures = [
    { ...local, unknown: true }, { ...business, unknown: true }, { ...local, statusCode: 504 },
    { ...business, isGovernedRejection: true, governedReason: 'budget_method' },
    { outcome: 'not_sent', unknown: true }, { ...business, ...local }, { ...business, outcome: 'not_sent' },
    { isServerBusinessError: true }, { ...local, outcome: 'unknown' }, { ...business, serverErrorCode: 0 },
  ];
  for (const flags of mixedFailures) {
    for (const transfer of [false, true]) {
      const f = fixture(t);
      setupMenu(f);
      f.configure({ enabled: true, restock: true });
      const e = Object.assign(new Error('unresolved'), flags);
      f.onWrite = () => { throw transfer ? unpack(pack(e)) : e; };
      await f.bot.operate(await f.quote('menu'));
      f.restart();
      f.ms += 301000;
      await f.bot.tick();
      const status = f.bot.automation();
      assert.equal(status.pending, 1, JSON.stringify(flags));
      assert.equal(status.paymentBlocked, true);
      assert.equal(status.spent, 44);
      assert.deepEqual(f.writes.map(r => r.method), ['RestockDish']);
    }
  }
});

test('明确本地拒绝、预算未发送和带有效错误码的业务拒绝可释放本次补货预占', async t => {
  for (const flags of [{ isLocalRequestRejection: true }, { isLocalRequestRejection: true, outcome: 'not_sent' },
    { isGovernedRejection: true, governedReason: 'budget_method', isLocalRequestRejection: true },
    { isServerBusinessError: true, serverErrorCode: 123 }]) {
    const f = fixture(t);
    setupMenu(f);
    f.onWrite = () => { throw Object.assign(new Error('refused'), flags); };
    const res = await f.bot.operate(await f.quote('menu'));
    assert.match(res.message, /未执行/);
    assert.equal(f.bot.automation().pending, 0);
    assert.equal(f.bot.automation().spent, 0);
    assert.equal(await f.quote('menu'), undefined);
    assert.equal(f.writes.length, 1);
  }
});

test('派遣超时重启后先只读核对，下一轮才按最新任务收回，不重发派遣', async t => {
  const f = fixture(t);
  visit(f);
  const free = { id: 1034, count: 0 };
  const preview = { max_tuition: free, plan_study_sec: 300, expected_proficiency: 2 };
  f.replies.GetStudyDispatches = ['VisitRecords', { records: [] }];
  f.replies.GetStudyCandidates = ['VisitChoices', { candidates: [{ dish_id: 1902001, proficiency_cap: 10, preview }] }];
  socialPolicy(f, { study: true, recall: true });
  f.onWrite = () => { throw new Error('unconfirmed'); };
  await turn(f);
  assert.equal(f.bot.automation().pending, 1);
  f.restart();
  f.roster.reverse();
  f.replies.GetStudyDispatches[1].records.push({ dispatch_id: 7, state: 2, host_gid: 202, dish_id: 1902001,
    tuition: free, start_at: f.ms, recall_ready_at: f.ms + 300000, pending_proficiency: 2 });
  f.ms += 300000;
  f.calls.length = 0;
  await turn(f);
  assert.equal(f.bot.automation().pending, 0);
  assert.deepEqual(f.writes.map(r => r.method), ['DispatchStudy']);
  f.onWrite = () => encode('VisitRecalled', { gain_result: { gained_proficiency: 2, total_proficiency: 4 } });
  await turn(f);
  assert.deepEqual(f.writes.map(r => r.method), ['DispatchStudy', 'RecallStudy']);
  assert.equal(f.calls.includes('EnterScene'), false);
});

test('餐厅分页借读时每次先查农场优先级，临近收获就停止后续页且不入场', async t => {
  const f = fixture(t);
  socialPolicy(f, { mooch: true });
  let priority = false;
  const pages = [];
  f.refresh = async timeout => {
    pages.push(timeout());
    priority = true;
    pages.push(timeout());
  };
  f.ms += 61000;
  await assert.rejects(f.bot.tick(() => !priority));
  assert.deepEqual(pages, [2500]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.writes, []);
});

test('停用换菜后仍按托管周期只读核对已有的免费换菜，不把上架现状记成扣费或成功操作', async t => {
  const f = await pendingSwap(t);
  f.configure({ replace: false, restock: false });
  f.restart();
  const pending = f.bot.automation();
  assert.equal(pending.pendingItems[0].view, 'menu');
  assert.equal(pending.history.recent[0].status, 'pending');
  f.ms += 60000;
  const i = f.calls.length;
  await f.bot.tick();
  assert.deepEqual(f.calls.slice(i), [3, 'GetRestaurant', 'GetBag', 'GetAllRecipeProgress', 1]);
  const { history } = f.bot.automation();
  assert.equal(history.recent.length, 1);
  assert.equal(history.recent[0].status, 'reconciled');
  const [row] = history.entries;
  assert.deepEqual([row.action, row.confirmed, row.reconciled, row.paid, row.automatic], ['replace', 0, 1, '0', false]);
  assert.equal(f.reports.at(-1)[3].event, '餐厅核对');
  assert.equal(f.reports.at(-1)[3].result, 'reconciled');
  assert.equal(f.writes.length, 1);
  assert.equal(f.bot.nextAt(), Infinity);
});

test('总开关关闭不后台核对，子项关闭且无证据时控制复查频率，人工检查与已确认区分', async t => {
  const f = await pendingSwap(t);
  f.configure({ enabled: false, replace: false, restock: false });
  f.ms += 60000;
  await f.bot.tick();
  assert.equal(f.bot.automation().pending, 1);
  f.slot.dish_id = 0;
  f.configure({ enabled: true });
  f.ms += 60000;
  const i = f.calls.length;
  await f.bot.tick();
  assert.ok(f.calls.length > i);
  const j = f.calls.length;
  f.ms += 60000;
  await f.bot.tick();
  assert.equal(f.calls.length, j);
  assert.equal(f.writes.length, 1);
  const pending = f.bot.automation();
  const checked = f.bot.automation({ revision: pending.revision, checkedReceiptId: pending.pendingItems[0].id });
  assert.equal(checked.history.entries[0].checked, 1);
  assert.equal(checked.history.entries[0].confirmed, 0);
  assert.equal(checked.history.recent[0].status, 'checked');
  assert.equal(f.reports.at(-1)[3].result, 'checked');
});

test('餐厅记录跟随账号、来源和服务日，重复读和重启不重复累计', async t => {
  const f = fixture(t);
  f.configure({ enabled: true, tasks: true });
  f.ms += 60000;
  await f.bot.tick();
  const snapshot = f.bot.automation();
  assert.equal(snapshot.history.day, '2026-12-30');
  const [row] = snapshot.history.entries;
  assert.deepEqual([row.day, row.action, row.automatic, row.confirmed, row.coins, row.paid, row.xp],
    ['2026-12-30', 'tasks', true, 1, '20', '0', '0']);
  const detail = f.reports[0][3];
  assert.equal(detail.event, '餐厅托管');
  assert.equal(detail.result, 'ok');
  assert.match(detail.actionReceipt.id, /^[0-9a-f-]{36}$/);
  assert.equal(detail.actionReceipt.at, f.ms);
  f.restart();
  assert.deepEqual(f.bot.automation().history, snapshot.history);
  f.gid = '202';
  assert.equal(f.bot.automation().history.entries.length, 0);
  f.gid = '101';
  f.ms += 86400000;
  assert.equal(f.bot.automation().history.entries.length, 1);
  await f.bot.operate(await f.quote());
  const next = f.bot.automation().history;
  assert.equal(next.entries.length, 2);
  assert.equal(next.recent[0].automatic, false);
  f.ms += 6 * 86400000;
  assert.equal(f.bot.automation().history.entries.length, 1);
  f.ms += 86400000;
  assert.equal(f.bot.automation().history.recent.length, 0);
});

const staffing = { enabled: true, hire: true, hireCook: 1, hireHours: 6, hireMaxCoins: 6, dailyCoins: 20, reserveCoins: 1 };
function staffFarm(t, friend = false) {
  const f = fixture(t);
  f.roster = [{ gid: '303', name: '邻居' }];
  f.employer = { staffs: [], max_staffs: 2, quotas: [{ job: 1, count: 0, max: 0 }] };
  f.price = { tier_id: 1, wage: 4, hire_sec: 21600 };
  f.candidate = { target: friend ? { source: 2, gid: 303, name: '邻居' } : { source: 1, name: '阿青' },
    state: 1, working_job: 1, cfg_id: friend ? 0 : 7, hire_costs: [f.price] };
  f.replies.GetEmployOverview = ['StaffOverview', { employer_state: f.employer }];
  f.replies.GetStaffCandidates = ['StaffCandidates', { candidates: [f.candidate] }];
  f.grant = (settings = {}) => {
    const { revision, policy } = f.bot.automation();
    return f.bot.automation({ revision, acceptHireCost: true, policy: { ...policy, ...staffing, hireFriends: friend, ...settings } });
  };
  f.onWrite = () => encode('StaffHireReply', { results: [{ source: friend ? 2 : 1, code: 0, gid: friend ? 303 : 0,
    staff: { staff_id: 9, cfg_id: friend ? 0 : 7, job: 1, end_at: Math.floor(f.ms / 1000) + 21600 } }],
    total_cost: { id: 1034, count: 4 } });
  f.step = async () => { f.ms += 60000; return f.bot.tick(); };
  return f;
}

test('旧版托管设置完整迁移，续雇默认关闭，必须有目标、明确确认，改预算及重新开启需再确认', async t => {
  const f = staffFarm(t);
  f.configure({ tasks: true, dailyCoins: 7 });
  const file = f.recordFile();
  const old = JSON.parse(fs.readFileSync(file));
  for (const k of Object.keys(old.policy)) if (k.startsWith('hire') || ['studyMaxCoins', 'studyTuition'].includes(k)) delete old.policy[k];
  fs.writeFileSync(file, JSON.stringify(old));
  f.restart();
  const initial = f.bot.automation();
  assert.equal(initial.policy.hire, false);
  assert.equal(initial.policy.tasks, true);
  assert.equal(initial.policy.dailyCoins, 7);
  assert.throws(() => f.configure(staffing), /雇佣/);
  for (const bad of [{ hireCook: 0 }, { hireCook: 21 }, { hireGuard: -1 }, { hireHours: 9 }, { hireMaxCoins: 0.1 }, { hireFriends: 1 }])
    assert.throws(() => f.grant(bad));
  f.grant();
  f.configure({ tasks: false });
  assert.throws(() => f.configure({ reserveCoins: 0 }), /雇佣/);
  assert.throws(() => f.configure({ hireFriends: true }), /雇佣/);
  assert.throws(() => f.configure({ hireCook: 2 }), /雇佣/);
  f.configure({ enabled: false });
  assert.throws(() => f.configure({ enabled: true }), /雇佣/);
  assert.equal(f.writes.length, 0);
  fs.writeFileSync(file, JSON.stringify({ ...old, policy: { ...old.policy, hire: true } }));
  assert.throws(() => f.bot.automation(), /记录不可用/);
});

test('雇佣重新核对报价、名额和余额，按回执记支出，名册延迟、重启及在岗期间不重复雇佣', async t => {
  const f = staffFarm(t);
  f.grant();
  f.restart();
  const r = await f.step();
  assert.equal(r.confirmed, true);
  assert.deepEqual(f.calls, [3, 'GetRestaurant', 'GetEmployOverview', 'GetStaffCandidates',
    'GetEmployOverview', 'GetStaffCandidates', 'GetBag', 'HireStaff', 1]);
  const [w] = f.writes;
  assert.deepEqual(decode('StaffHireRequest', w.body).targets, [{ source: 1, tier_id: '1', job: 1, cfg_id: '7' }]);
  assert.equal(isFriendRequest(w.name, w.method, w.body), false);
  const after = f.bot.automation();
  assert.equal(after.spent, 4);
  assert.equal(after.history.entries[0].paid, '4');
  assert.equal(after.history.recent[0].action, 'hire');
  f.restart();
  f.candidate.cfg_id = 8;
  await f.step();
  f.candidate.cfg_id = 7;
  f.price.wage = 5;
  await f.step();
  assert.equal(f.writes.length, 1);
  f.price.wage = 4;
  f.ms += 21600000;
  f.employer.staffs.push({ staff_id: 9, cfg_id: 7, job: 1, end_at: Math.floor(f.ms / 1000) - 10 });
  f.employer.quotas[0].count = 1;
  await f.step();
  assert.equal(f.writes.length, 1);
  f.employer.staffs = [];
  f.employer.quotas[0].count = 0;
  await f.step();
  assert.equal(f.writes.length, 2);
  assert.equal(f.bot.automation().history.entries[0].paid, '8');
});

test('员工票据有在岗见证时，重启后两次确认同岗空位才可提前补岗', async t => {
  for (const scenario of ['vacant', 'second-read-returned', 'conflicting-quota', 'renewed', 'unseen', 'budget']) {
    const f = staffFarm(t);
    f.grant({ hireCook: 2, dailyCoins: scenario === 'budget' ? 7 : 30 });
    assert.equal((await f.step()).confirmed, true);
    const employee = { staff_id: 9, cfg_id: 7, job: 1, end_at: Math.floor(f.ms / 1000) + 21600 };
    if (scenario !== 'unseen') {
      f.employer.staffs = [employee];
      f.employer.quotas[0].count = 1;
      await f.bot.state('staff');
      const data = JSON.parse(fs.readFileSync(f.recordFile()));
      const [entry] = Object.values(data.receipts);
      assert.match(entry.staffWitness, /^[a-f0-9]{64}$/);
      assert.equal(Object.keys(entry).some(k => k === 'cfg_id' || k === 'staffTarget'), false);
    }
    f.restart();
    f.employer.staffs = [];
    f.employer.quotas[0].count = Number(scenario === 'conflicting-quota');
    if (scenario === 'renewed' || scenario === 'second-read-returned') {
      // Keep the quoted headcount identical to exercise the identity check
      // independently of the candidate and available-seat checks.
      f.employer.staffs = [scenario === 'renewed' ? { ...employee, end_at: employee.end_at + 60 }
        : { ...employee, cfg_id: 10 }];
      f.employer.quotas[0].count = 1;
      f.candidate.cfg_id = 8;
      let reads = 0;
      f.onRequest = method => {
        if (method === 'GetEmployOverview' && ++reads === 2) f.employer.staffs = [employee];
      };
    }
    const before = f.calls.length;
    if (scenario === 'second-read-returned') await assert.rejects(f.step(), /状态或账号已变化/);
    else await f.step();
    assert.equal(f.writes.length, scenario === 'vacant' ? 2 : 1, scenario);
    assert.equal(f.bot.automation().spent, scenario === 'vacant' ? 8 : 4, scenario);
    if (scenario === 'vacant') assert.deepEqual(f.calls.slice(before), [3, 'GetRestaurant', 'GetEmployOverview',
      'GetStaffCandidates', 'GetEmployOverview', 'GetStaffCandidates', 'GetBag', 'HireStaff', 1]);
  }
});

test('提前使用另一位员工补岗后，原票据不再阻塞其他岗位', async t => {
  const f = staffFarm(t);
  f.employer.quotas = [{ job: 1, count: 0, max: 1 }, { job: 2, count: 0, max: 1 }];
  f.grant({ hireServer: 1 });
  f.onWrite = () => encode('StaffHireReply', {
    results: [{ source: 1, staff: { staff_id: f.candidate.cfg_id, cfg_id: f.candidate.cfg_id,
      job: f.candidate.working_job, end_at: Math.floor(f.ms / 1000) + 21600 } }],
    total_cost: { id: 1034, count: 4 },
  });
  const currentHire = () => ({ staff_id: f.candidate.cfg_id, cfg_id: f.candidate.cfg_id, job: f.candidate.working_job,
    end_at: Math.floor(f.ms / 1000) + 21600 });
  assert.equal((await f.step()).confirmed, true);
  f.employer.staffs = [currentHire()];
  f.employer.quotas[0].count = 1;
  await f.bot.state('staff');

  f.employer.staffs = [];
  f.employer.quotas[0].count = 0;
  f.candidate.cfg_id = 8;
  assert.equal((await f.step()).confirmed, true);
  f.employer.staffs = [currentHire()];
  f.employer.quotas[0].count = 1;
  f.candidate.cfg_id = 9;
  f.candidate.working_job = 2;
  f.restart();

  assert.equal((await f.step()).confirmed, true);
  assert.equal(f.writes.length, 3);
  const status = f.bot.automation();
  assert.equal(status.pending, 0);
  assert.equal(status.spent, 12);
  assert.equal(status.history.entries[0].paid, '12');
});

test('确认前后工资、目标授权或余额变化均不发送，自动续雇受单笔、每日预算及保留额共同限制', async t => {
  for (const patch of [{ dailyCoins: 3 }, { reserveCoins: 97 }, { hireMaxCoins: 3 }]) {
    const f = staffFarm(t);
    f.grant(patch);
    await f.step();
    assert.equal(f.writes.length, 0);
  }
  for (const change of ['wage', 'wallet', 'quiet', 'removed', 'stop', 'account']) {
    const f = staffFarm(t, true);
    f.grant();
    let reads = 0;
    f.onRequest = method => {
      if (change === 'wage' && method === 'GetStaffCandidates' && ++reads === 2) f.price.wage = 5;
    };
    f.onBalance = () => {
      if (change === 'quiet') f.quiet = true;
      if (change === 'removed') f.roster = [];
      if (change === 'stop') f.configure({ enabled: false });
      if (change === 'account') f.gid = '202';
      if (change === 'wallet') return 4;
      return 100;
    };
    if (change === 'wallet') assert.equal((await f.step()).skipped, true);
    else await assert.rejects(f.step());
    assert.equal(f.writes.length, 0, change);
  }
});

test('好友雇佣需单独开启，手动使用一次性报价，无法识别的雇佣信息按好友请求限流', async t => {
  const f = staffFarm(t, true);
  f.grant({ hireFriends: false });
  await f.step();
  assert.equal(f.writes.length, 0);
  const quote = await f.quote('staff');
  assert.equal((await f.bot.operate(quote)).confirmed, true);
  await assert.rejects(async () => f.bot.operate(quote));
  const [w] = f.writes;
  assert.equal(w.name, 'gamepb.restaurantpb.RestaurantStaffService');
  assert.equal(isFriendRequest(w.name, w.method, w.body), true);
  assert.equal(isFriendRequest(w.name, w.method, Buffer.from([255])), true);
  const system = { source: 1, cfg_id: 7, job: 1, tier_id: 1 };
  for (const targets of [[], [system, system], [{ ...system, target_id: 303 }], [{ ...system, ark_token: 'x' }]])
    assert.equal(isFriendRequest(w.name, w.method, encode('StaffHireRequest', { targets })), true);
  assert.equal(f.bot.automation().history.entries[0].automatic, false);
});

test('雇佣超时或回执工资不符不会再次扣款，确认未扣的实名好友拒绝归还预算', async t => {
  for (const mode of ['timeout', 'extra', 'refusal']) {
    const f = staffFarm(t, true);
    f.grant();
    f.onWrite = () => {
      if (mode === 'timeout') throw new Error('timeout');
      return encode('StaffHireReply', mode === 'extra' ? { total_cost: { id: 1034, count: 8 } }
        : { results: [{ source: 2, code: 4, gid: 303 }] });
    };
    await f.step();
    f.restart();
    const current = f.bot.automation();
    assert.equal(current.spent, mode === 'timeout' ? 4 : mode === 'extra' ? 8 : 0);
    assert.equal(current.paymentBlocked, mode !== 'refusal');
    assert.equal(current.history.recent[0].status, mode === 'refusal' ? 'rejected' : 'pending');
    assert.equal(current.history.recent[0].paid, '0');
    if (mode !== 'refusal') {
      f.ms += 86400000;
      f.candidate = { ...f.candidate, cfg_id: 8, target: { source: 1 } };
      f.replies.GetStaffCandidates[1].candidates = [f.candidate];
    }
    await f.step();
    assert.equal(f.writes.length, 1);
  }
});


function tuitionFarm(t) {
  const f = staffFarm(t);
  visit(f);
  f.preview = { max_tuition: { id: 1034, count: 9 }, plan_study_sec: 300, expected_proficiency: 2 };
  f.records = [];
  f.replies.GetStudyDispatches = ['VisitRecords', { records: f.records }];
  f.replies.GetStudyCandidates = ['VisitChoices', { candidates: [{ dish_id: 1902001, proficiency_cap: 10, preview: f.preview }] }];
  f.onWrite = method => {
    if (method === 'DispatchStudy') return encode('VisitStarted', { dispatch_id: 7, preview: f.preview });
    if (method === 'PayStudyTuition') return encode('VisitPaid', { cost: { id: 1034, count: 6 },
      gain_result: { gained_proficiency: 2, total_proficiency: 4 } });
    throw new Error('unexpected write');
  };
  f.rules = { study: true, recall: true, enabled: true, dailyCoins: 10, reserveCoins: 2, studyTuition: true, studyMaxCoins: 9 };
  f.accept = (settings = {}) => {
    const { policy, revision } = f.bot.automation();
    return f.bot.automation({ revision, policy: { ...policy, ...f.rules, ...settings }, acceptStudyCost: true });
  };
  f.ready = (patch = {}) => {
    f.records.push({ dispatch_id: 7, state: 2, host_gid: 202, dish_id: 1902001,
      tuition: { id: 1034, count: 6 }, pending_proficiency: 2, ...patch });
    f.ms += 300000;
  };
  f.dispatch = async () => {
    f.accept();
    assert.equal((await turn(f)).skipped, true);
    assert.equal(f.writes.length, 0);
    assert.equal((await turn(f)).confirmed, true);
    assert.deepEqual(f.writes.map(w => w.method), ['DispatchStudy']);
  };
  return f;
}

test('付费偷师独立授权，同一候选先读余额再派遣，名额预算与在岗补人共享，仅按结算回执记支出', async t => {
  const f = tuitionFarm(t);
  assert.throws(() => f.configure(f.rules), /学费/);
  assert.throws(() => f.accept({ studyMaxCoins: 0 }));
  await f.dispatch();
  assert.throws(() => f.configure({ studyMaxCoins: 10 }), /学费/);
  assert.equal(f.bot.automation().spent, 0);
  assert.equal(f.bot.automation().tuitionHeld, 9);
  assert.equal(f.bot.automation().history.entries[0].paid, '0');
  assert.equal(await f.quote('staff'), undefined);
  f.restart();
  f.roster.reverse();
  f.ready();
  const before = f.calls.length;
  assert.equal((await turn(f)).confirmed, true);
  assert.deepEqual(f.calls.slice(before), [3, 'GetRestaurant', 'GetStudyDispatches', 'GetStudyDispatches', 'GetBag', 'PayStudyTuition', 1]);
  assert.equal(decode('VisitPay', f.writes[1].body).dispatch_id, '7');
  const done = f.bot.automation();
  assert.equal(done.tuitionHeld, 0);
  assert.equal(done.spent, 6);
  assert.equal(done.history.entries.find(e => e.action === 'recall').paid, '6');
  assert.ok(await f.quote('staff'));
  f.records[0].pending_proficiency = 3;
  f.restart();
  await turn(f);
  assert.equal(f.writes.length, 2);
});

test('换人换菜、超报价、币种变更、外部派遣及余额不足不得托管缴费，失去授权后不再自动补扣', async t => {
  for (const patch of [{ dispatch_id: 8 }, { host_gid: 203 }, { dish_id: 1901002 },
    { tuition: { id: 1034, count: 10 } }, { tuition: { id: 1004, count: 1 } }]) {
    const f = tuitionFarm(t);
    await f.dispatch();
    f.ready(patch);
    await turn(f);
    assert.equal(f.writes.length, 1);
    assert.equal(f.bot.automation().tuitionHeld, 9);
  }
  const external = tuitionFarm(t);
  external.accept();
  external.ready();
  await turn(external);
  assert.equal(external.writes.length, 0);
  const quote = (await external.bot.state('study', '202')).actions[0];
  assert.equal(quote.cost, 6);
  assert.equal((await external.bot.operate(quote.quoteId)).confirmed, true);
  assert.equal(external.writes.length, 1);
  for (const mode of ['wallet', 'disabled', 'revoked', 'late']) {
    const f = tuitionFarm(t);
    await f.dispatch();
    f.ready();
    if (mode === 'wallet') f.coins = 7;
    if (mode === 'disabled') f.configure({ studyTuition: false });
    if (mode === 'revoked') f.roster = [];
    if (mode === 'late') {
      f.onBalance = () => { f.configure({ studyTuition: false }); return 100; };
      await assert.rejects(turn(f));
    } else await turn(f);
    assert.equal(f.writes.length, 1);
  }
});

test('工资与学费共用保留额，余额不足、预览过期、变价或未开启收回时没有付费派遣', async t => {
  for (const mode of ['wallet', 'cap', 'budget', 'recall', 'restart', 'reprice']) {
    const f = tuitionFarm(t);
    if (mode === 'wallet') f.coins = 10;
    f.accept({ studyMaxCoins: mode === 'cap' ? 8 : 9, dailyCoins: mode === 'budget' ? 8 : 10, recall: mode !== 'recall' });
    await turn(f);
    if (mode === 'restart') f.restart();
    if (mode === 'reprice') f.preview.max_tuition.count = 8;
    await turn(f);
    assert.equal(f.writes.length, 0, mode);
  }
});

test('收回扣费回执丢失或金额异常跨日不重发，人工核对关闭授权并清掉当笔预留，不记成功', async t => {
  for (const mode of ['timeout', 'mismatch', 'manual']) {
    const f = tuitionFarm(t);
    await f.dispatch();
    f.ready();
    if (mode === 'manual') {
      const { tuitionItem, revision } = f.bot.automation();
      f.bot.automation({ revision, checkedReceiptId: tuitionItem.id });
    } else {
      f.onWrite = () => {
        if (mode === 'timeout') throw new Error('timeout');
        return encode('VisitPaid', { cost: { id: 1034, count: 12 }, gain_result: { gained_proficiency: 2, total_proficiency: 5 } });
      };
      await turn(f);
      const state = f.bot.automation();
      assert.equal(state.spent, mode === 'timeout' ? 6 : 12);
      assert.equal(state.tuitionHeld, 0);
      f.restart();
      f.ms += 86400000;
      await turn(f);
      assert.equal(f.writes.length, 2);
      const { revision, pendingItems } = f.bot.automation();
      assert.equal(pendingItems.length, 1);
      f.bot.automation({ revision, checkedReceiptId: pendingItems[0].id });
    }
    const status = f.bot.automation();
    assert.equal(status.paymentBlocked, true);
    assert.equal(status.policy.studyTuition, false);
    assert.equal(status.policy.enabled, false);
    assert.equal(status.tuitionHeld, 0);
    assert.ok(status.history.entries.every(e => e.paid === '0'));
  }
});


test('小游戏内已自行结算时只清匹配的学费预留，不据完成状态认定扣费，也不解除丢失回包的锁', async t => {
  for (const lost of [false, true]) {
    const f = tuitionFarm(t);
    await f.dispatch();
    f.ready();
    if (lost) {
      f.onWrite = () => Buffer.alloc(0);
      await turn(f);
    }
    const [record] = f.records;
    Object.assign(record, { state: 3, gained_proficiency: 2, pending_proficiency: 0, start_at: f.ms - 300000 });
    record.dispatch_id = 8;
    await turn(f);
    assert.equal(f.bot.automation().tuitionHeld, lost ? 0 : 9);
    record.dispatch_id = 7;
    await turn(f);
    const after = f.bot.automation();
    assert.equal(after.tuitionHeld, 0);
    assert.equal(after.paymentBlocked, true);
    assert.equal(after.pending, lost ? 1 : 0);
    assert.equal(f.writes.length, lost ? 2 : 1);
    assert.equal(after.history.entries.some(row => row.paid !== '0'), false);
  }
});

test('同一条派遣在名单延迟、重启和待收数量变化期间只发起和收回一次', async t => {
  const f = tuitionFarm(t);
  f.preview.max_tuition.count = 0;
  f.configure({ study: true, recall: true, enabled: true });
  await turn(f);
  f.restart();
  await turn(f);
  assert.deepEqual(f.writes.map(w => w.method), ['DispatchStudy']);
  f.ready({ tuition: { id: 1034, count: 0 } });
  f.onWrite = () => encode('VisitRecalled', { gain_result: { gained_proficiency: 2, total_proficiency: 5 } });
  await turn(f);
  f.records[0].pending_proficiency = 3;
  await turn(f);
  assert.deepEqual(f.writes.map(w => w.method), ['DispatchStudy', 'RecallStudy']);
});

test('零价雇佣提交后无回执照样暂停付款，换号后不将前账号的结果记入新日志', async t => {
  const f = staffFarm(t);
  f.price.wage = 0;
  f.grant();
  f.onWrite = () => { f.gid = '202'; throw new Error('timeout'); };
  await f.step();
  assert.equal(f.reports.length, 0);
  assert.equal(f.bot.automation().pending, 0);
  f.gid = '101';
  assert.equal(f.bot.automation().paymentBlocked, true);
});

test('跨日成功的雇佣跟随原始请求日期，与经营记录和今日事件日期一致', async t => {
  const f = staffFarm(t);
  f.ms = Date.parse('2026-12-31T23:58:59.500+08:00');
  const send = f.onWrite;
  f.onWrite = (...args) => { f.ms += 900; return send(...args); };
  f.grant();
  await f.step();
  const after = f.bot.automation();
  assert.equal(after.history.day, '2027-01-01');
  assert.equal(after.history.recent[0].day, '2026-12-31');
  assert.equal(f.reports[0][3].actionReceipt.at, after.history.recent[0].at);
  assert.equal(after.spent, 0);
});

test('托管未执行时按项目保留最近一次检查，显示偷师门槛与静默限制，不当作已完成的操作', async t => {
  const f = tuitionFarm(t);
  f.configure({ enabled: true, study: true, recall: true });
  await turn(f);
  const { history } = f.bot.automation();
  assert.deepEqual(history.entries, []);
  assert.deepEqual(history.recent, []);
  assert.match(history.checks[0].message, /学费/);
  f.restart();
  f.quiet = true;
  await turn(f);
  const updated = f.bot.automation().history;
  assert.equal(updated.checks.length, 1);
  assert.match(updated.checks[0].message, /静默/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.reports.length, 0);
  f.gid = '404';
  assert.deepEqual(f.bot.automation().history.checks, []);
});

test('自动偷师选择可负担的最低学费，新的钱包读数和工资支出会使失效报价停止派遣', async t => {
  const f = tuitionFarm(t);
  f.coins = 8;
  f.accept();
  const cheaper = { ...f.preview, max_tuition: { id: 1034, count: 4 } };
  f.replies.GetStudyCandidates[1].candidates.push({ dish_id: 1902002, proficiency_cap: 10, preview: cheaper });
  f.onWrite = () => encode('VisitStarted', { dispatch_id: 12, preview: cheaper });
  await turn(f);
  await turn(f);
  assert.equal(f.bot.automation().tuitionHeld, 4);
  assert.equal(decode('VisitStart', f.writes[0].body).dish_id, '1902002');
  for (const auto of [true, false]) {
    const g = tuitionFarm(t);
    g.accept();
    const quote = auto ? await turn(g) : (await g.bot.state('study', '202')).actions[0];
    g.coins = 5;
    assert.equal((await g.bot.state('staff')).coins, 5);
    if (auto) await turn(g);
    else await assert.rejects(async () => g.bot.operate(quote.quoteId));
    assert.equal(g.writes.length, 0);
  }
});

test('原派遣的开始时间与时长冲突时不付款，已结算编号不能作为一笔新的成功派遣', async t => {
  for (const fields of [{ plan_study_sec: 1800 }, { start_at: Date.parse('2026-12-30T13:00:00+08:00') }]) {
    const f = tuitionFarm(t);
    await f.dispatch();
    f.ready(fields);
    await turn(f);
    assert.equal(f.writes.length, 1);
  }
  const f = tuitionFarm(t);
  await f.dispatch();
  f.ready({ start_at: Math.floor(f.ms / 1000), plan_study_sec: 300 });
  await turn(f);
  f.records.splice(0);
  f.ms += 86400000;
  f.restart();
  await turn(f);
  assert.equal((await turn(f)).confirmed, false);
  assert.equal(f.bot.automation().pending, 1);
});

test('手动雇佣入口和多项授权经管理接口校验，只向获准账号转发有效请求', async t => {
  const f = staffFarm(t);
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post'].map(method => [method, (path, fn) => routes.set(method + path, fn)]));
  const calls = [];
  registerAdminRestaurantRoutes({
    app, getAccountIdFromRequest: () => 'a', canAccessAccount: () => true,
    provider: {
      getStatus: () => ({ connection: { connected: true } }), getGamePanelReadScope: () => 'active',
      getRestaurantState: async (id, view, friend) => { calls.push([id, view, friend]); return { ok: true, data: await f.bot.state(view) }; },
      setRestaurantAutomation: async (id, change) => { calls.push([id, change.revision]); return { ok: true, data: f.bot.automation(change) }; },
    },
  });
  async function send(endpoint, payload) {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await routes.get(endpoint)(payload, res);
    return res;
  }
  const { policy, revision } = f.bot.automation();
  const settings = { revision, policy: { ...policy, ...staffing, mooch: true, moochRepeat: true, studyTuition: true, studyMaxCoins: 12 },
    acceptHireCost: true, acceptStudyCost: true, acceptMoochRisk: true, acceptMoochRepeatRisk: true };
  const post = 'post/api/restaurant/automation';
  const get = 'get/api/restaurant/state';
  for (const extra of [{ acceptHireCost: false }, { acceptStudyCost: 1 }, { acceptMoochRepeatRisk: 1 }, { method: 'HireStaff' }, { checkedReceiptId: 'a'.repeat(64) }])
    assert.equal((await send(post, { body: { ...settings, ...extra } })).code, 400);
  assert.equal((await send(get, { query: { view: 'staff', friend: '303' } })).code, 400);
  assert.equal(calls.length, 0);
  assert.equal((await send(post, { body: settings })).body.ok, true);
  assert.equal((await send(get, { query: { view: 'staff' } })).body.data.actions[0].kind, 'hire');
  assert.deepEqual(calls, [['a', revision], ['a', 'staff', undefined]]);
  assert.deepEqual(f.writes, []);
});

test('经营汇总不依赖最近记录的条数，超大回执使用整数串，多次处理同一编号只计一次', () => {
  const history = require('../src/services/restaurant-history');
  const state = { day: '2026-12-30' };
  history.prune(state);
  for (let i = 0; i < 85; i++) {
    const at = Date.parse('2026-12-30T14:00:00+08:00') + i;
    const ticket = { at, id: `fixture-${i}`, action: 'tasks', automatic: false, cost: 0, label: '不应出现在记录中的店名' };
    history.record(state, ticket, 'pending', at);
    for (let step = 0; step < 2; step++)
      history.record(state, ticket, 'confirmed', at, [{ id: '1034', count: '9007199254740999' }, { id: '1104', count: '5' }]);
  }
  history.prune(state);
  const snapshot = history.snapshot(state);
  assert.equal(snapshot.recent.length, 60);
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.entries[0].confirmed, 85);
  assert.equal(snapshot.entries[0].coins, String(9007199254740999n * 85n));
  assert.equal(snapshot.entries[0].xp, '425');
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture-|店名/);
});

function interactiveRoster(t, platform = 'wx', policy = {}) {
  const f = fixture(t);
  visit(f);
  f.platform = platform;
  f.visited = [];
  f.queries = [];
  f.onRequest = (method, body) => {
    if (method === 'EnterScene') f.visited.push(decode('VisitEnter', body).host_gid);
  };
  f.listReply = (method, body) => {
    f.queries.push({ method, body });
    return f.onList?.(method, body) || encode('MealFriends', { game_friends: f.rows });
  };
  f.onWrite = () => encode('VisitMeal', { coin: 8 });
  if (policy.once) socialPolicy(f, { mooch: true, moochBatch: true });
  else repeated(f, { moochBatch: true, ...policy });
  return f;
}

const interaction = (gid, can, clean = false) => ({
  gid, restaurant: { social: { can_mooch: can, can_clean_trash: clean } },
});

test('餐厅批量筛选：微信一次读表，只访问可用且在当前范围的好友，保留离场和两次回农场', async t => {
  const f = interactiveRoster(t, 'wx', { once: true });
  f.rows = [interaction('101', true), interaction('999', true), interaction('202', false), interaction('203', true)];
  f.missRestore = true;
  await turn(f);
  assert.equal(f.queries.length, 1);
  assert.equal(f.queries[0].method, 'GetAll');
  assert.deepEqual([...f.queries[0].body], [8, 3]);
  assert.deepEqual(f.calls, [3, 'GetRestaurant', 'GetAll', 'EnterScene', 'GetRestaurantVisitorView', 'MoochDish', 'LeaveScene', 1, 1]);
  assert.deepEqual(f.visited, ['203']);
  assert.deepEqual(f.writes.map(v => decode('VisitHost', v.body).host_gid), ['203']);
  await turn(f);
  assert.equal(f.queries.length, 1, '默认每日一次，已用不再读表');
});

test('餐厅批量筛选：QQ 一轮一批，剔除未授权和重复对象，空批持久轮转，保留原顺序', async t => {
  const f = interactiveRoster(t, 'qq');
  const ids = Array.from({ length: 38 }, (_, i) => String(i + 300));
  f.roster = ['101', '201', '300', ...ids].map(gid => ({ gid }));
  f.deniedFriend = '201';
  f.rows = [interaction('337', true), interaction('201', true), interaction('101', true), interaction('300', false)];
  await turn(f);
  assert.deepEqual(f.calls, [3, 'GetRestaurant', 'GetGameFriends', 1]);
  assert.deepEqual(f.visited, []);
  const query = n => decode('MealFriendBatch', f.queries[n].body);
  assert.deepEqual(query(0), { gids: ids.slice(0, 35), global_scene_id: 3 });
  f.restart();
  f.rows = [interaction('337', true), interaction('336', true)];
  await turn(f);
  assert.equal(f.queries.length, 2);
  assert.deepEqual(query(1).gids, ['335', '336', '337']);
  assert.equal(new Set(query(1).gids).size, query(1).gids.length);
  assert.deepEqual(f.visited, ['336']);
  assert.deepEqual(f.writes.map(w => decode('VisitHost', w.body).host_gid), ['336']);
});

test('餐厅批量筛选：摘要不能授权，进店复核拒绝、缺许可、冷却和阻断均不写，不连查下一人', async t => {
  for (const meal of [{ enabled: false }, { can_mooch: false }, { can_mooch: undefined },
    { next_mooch_at_ms: '1900000000000' }, { block_reason: 2 }]) {
    const f = interactiveRoster(t);
    f.rows = [interaction(202, true), interaction(203, true)];
    Object.assign(f.replies.GetRestaurantVisitorView[1].restaurant.social.mooch_status, meal);
    await turn(f);
    assert.deepEqual(f.visited, ['202']);
    assert.equal(f.queries.length, 1);
    assert.equal(f.writes.length, 0);
    assert.equal(f.bot.automation().moochUsed, false);
    assert.equal(f.calls.at(-1), 1);
  }
});

test('餐厅批量筛选：全否、空名单、未列操作、返回其他好友和同一人矛盾的行都不进店', async t => {
  const f = interactiveRoster(t);
  for (const rows of [[], [interaction(202, false), interaction(203, false)], [interaction(202, undefined)],
    [interaction(202, false, true)], [interaction(900, true)], [interaction(202, true), interaction(202, false)]]) {
    f.rows = rows;
    await turn(f);
    assert.deepEqual(f.visited, []);
    assert.equal(f.writes.length, 0);
  }
  assert.equal(f.queries.length, 6);
  assert.equal(f.bot.automation().moochUsed, false);
});

test('餐厅批量筛选：本地冷却先扣除，全冷却不查名单也不刷新；到期后复查资格', async t => {
  const f = interactiveRoster(t, 'qq');
  f.rows = [interaction(202, true), interaction(203, true)];
  let refreshed = 0;
  f.refresh = () => { refreshed++; };
  await turn(f);
  f.restart();
  await turn(f);
  assert.deepEqual(f.visited, ['202', '203']);
  assert.deepEqual(decode('MealFriendBatch', f.queries[1].body).gids, ['203']);
  const count = f.calls.length;
  await turn(f);
  assert.equal(f.calls.length, count);
  assert.equal(refreshed, 0);
  f.ms += 30 * 60000;
  await turn(f);
  assert.deepEqual(f.visited, ['202', '203', '202']);
});

test('餐厅批量筛选：静默、额度不足和空名单不进入场景，手动指定对象不受摘要拦截', async t => {
  const f = interactiveRoster(t);
  f.quiet = true;
  await turn(f);
  f.quiet = false;
  f.callLimit = 16;
  await assert.rejects(turn(f), { code: 'RANCH_BUDGET_BUSY' });
  f.callLimit = 80;
  const roster = f.roster;
  f.roster = [];
  await turn(f);
  assert.deepEqual(f.calls, []);
  f.roster = roster;
  assert.ok((await f.bot.state('friends', '203')).actions.find(a => a.kind === 'mooch'));
  assert.deepEqual(f.visited, ['203']);
  assert.equal(f.queries.length, 0);
});

test('餐厅批量筛选：名单在途期间断线换号、移出好友范围、关闭托管或进入静默均停止', async t => {
  for (const update of [
    f => { f.socket = {}; }, f => { f.login++; }, f => { f.gid = '111'; },
    f => { f.quiet = true; }, f => { f.roster.pop(); }, f => { f.deniedFriend = '203'; },
    f => { f.configure({ enabled: false }); }, f => { f.platform = 'qq'; },
  ]) {
    const f = interactiveRoster(t);
    f.rows = [interaction(203, true)];
    f.onList = () => { update(f); };
    await turn(f).catch(() => {});
    assert.equal(f.queries.length, 1);
    assert.deepEqual(f.visited, []);
    assert.equal(f.writes.length, 0);
    assert.equal(f.calls.at(-1), 1);
  }
});

test('餐厅批量筛选：名单查询失败或回包损坏只恢复农场，不补发、不盲入店、不消耗每日机会', async t => {
  const f = interactiveRoster(t, 'qq', { once: true });
  for (const problem of [() => { throw new Error('timed out'); }, () => Buffer.from([10, 127, 255])]) {
    f.onList = problem;
    await assert.rejects(turn(f));
    assert.deepEqual(f.calls.slice(-4), [3, 'GetRestaurant', 'GetGameFriends', 1]);
    assert.equal(f.bot.automation().moochUsed, false);
  }
  assert.equal(f.queries.length, 2);
  assert.equal(f.writes.length, 0);
});

test('餐厅批量筛选：只收到帮扫提示也不能拿到自动偷吃许可，使用同次进店详情', async t => {
  const f = interactiveRoster(t, 'wx', { friendClean: true });
  f.rows = [interaction(203, false, true)];
  const area = f.replies.GetRestaurantVisitorView[1].restaurant.social;
  Object.assign(area, { can_clean_trash: true, trashes: [{ trash_id: 7 }] });
  f.onWrite = () => encode('VisitCleaned', { cleaned_count: 1, rewards: [{ id: 1104, count: 1 }] });
  await turn(f);
  assert.deepEqual(f.visited, ['203']);
  assert.deepEqual(f.writes.map(w => w.method), ['CleanTrash']);
  assert.equal(f.bot.automation().moochUsed, false);
  assert.equal(f.calls.filter(m => m === 'GetRestaurantVisitorView').length, 1);
});

test('餐厅批量筛选：餐厅摘要独立字节样例，不把可帮扫、缺失字段和普通好友数据当成可偷吃', async t => {
  const f = interactiveRoster(t, 'qq');
  f.roster = [{ gid: '7' }];
  for (const frame of [
    [10, 2, 8, 7],
    [10, 5, 8, 7, 170, 6, 0],
    [10, 9, 8, 7, 170, 6, 4, 26, 2, 16, 1],
    [10, 9, 8, 7, 170, 6, 4, 26, 2, 8, 1],
  ]) {
    assert.equal(f.visited.length, 0);
    f.onList = () => Buffer.from(frame);
    await turn(f);
    assert.deepEqual([...f.queries.at(-1).body], [10, 1, 7, 16, 3]);
  }
  assert.deepEqual(f.visited, ['7']);
  assert.deepEqual(f.writes.map(w => w.method), ['MoochDish']);
});

test('餐厅批量筛选：偷吃冷却中仍允许帮扫，丢失的打扫回执只核实原垃圾，不补发写入', async t => {
  const f = interactiveRoster(t, 'qq', { friendClean: true });
  f.roster.length = 1;
  f.rows = [interaction(202, true)];
  const area = f.replies.GetRestaurantVisitorView[1].restaurant.social;
  Object.assign(area, { can_clean_trash: true, trashes: [{ trash_id: 7 }] });
  await turn(f);
  f.rows = [interaction(202, true, true)];
  f.onWrite = () => { throw new Error('reply lost'); };
  await turn(f);
  assert.equal(f.bot.automation().pending, 1);
  f.restart();
  f.configure({ friendClean: false });
  area.trashes = [];
  for (const rows of [[], [interaction(900, false)], [interaction(202, true), interaction(202, false)]]) {
    f.rows = rows;
    await turn(f);
    assert.equal(f.bot.automation().pending, 1);
    assert.equal(f.visited.length, 2);
  }
  f.rows = [interaction(202, false)];
  await turn(f);
  assert.equal(f.bot.automation().pending, 0);
  assert.match(f.bot.automation().last.message, /原有垃圾清除/);
  assert.deepEqual(f.writes.map(w => w.method), ['MoochDish', 'CleanTrash']);
  assert.deepEqual(f.visited, ['202', '202', '202']);
  await turn(f);
  assert.equal(f.queries.length, 6);
});

test('餐厅批量筛选：跨日保留每位好友的冷却，换日到达的名单失效', async t => {
  const f = interactiveRoster(t, 'wx', { once: true });
  f.ms = Date.parse('2026-12-30T23:57:00+08:00');
  f.rows = [interaction(202, true), interaction(203, true)];
  await turn(f);
  f.ms += 180000;
  await turn(f);
  assert.deepEqual(f.visited, ['202', '203']);
  f.ms += 86400000;
  f.onList = () => { f.ms += 86400000; };
  await assert.rejects(turn(f));
  assert.equal(f.writes.length, 2);
  assert.equal(f.calls.at(-1), 1);
  assert.equal(f.bot.automation().moochUsed, false);
});

test('餐厅批量筛选：场景切换时收回第二位候选的权限，名单请求也不能发出', async t => {
  const f = interactiveRoster(t, 'qq');
  f.rows = [interaction(203, true)];
  f.onRestaurant = () => { f.deniedFriend = '203'; };
  await assert.rejects(turn(f));
  assert.deepEqual(f.calls, [3, 'GetRestaurant', 1]);
});

test('餐厅批量筛选：旧账本迁移不改今日额度、暂停和帮扫保护；旧表单也不能撤掉已选筛选', async t => {
  const f = interactiveRoster(t, 'qq', { friendCleanStopNoExp: true });
  const file = f.recordFile();
  const old = JSON.parse(fs.readFileSync(file));
  delete old.policy.moochBatch;
  Object.assign(old, { moochUsed: true, moochPaused: true, friendCleanNoExp: 2 });
  fs.writeFileSync(file, JSON.stringify(old));
  f.restart();
  const after = f.bot.automation();
  assert.equal(after.policy.moochBatch, false);
  assert.equal(after.moochUsed, true);
  assert.equal(after.moochPaused, true);
  assert.equal(after.friendCleanPaused, true);
  assert.throws(() => f.configure({ moochBatch: 1 }), /无效/);
  assert.throws(() => f.configure({ moochBatch: true, mooch: false, moochRepeat: false }), /无效/);
  const next = f.configure({ moochBatch: true });
  f.restart();
  assert.throws(() => f.bot.automation({ revision: next.revision, policy: old.policy }), /已变化/);
  const legacy = f.bot.automation({ revision: f.bot.automation().revision, policy: old.policy });
  assert.equal(legacy.policy.moochBatch, true);
  assert.equal(legacy.moochPaused, true);
  await turn(f);
  assert.deepEqual(f.calls, []);
  f.gid = '102';
  assert.equal(f.bot.automation().policy.moochBatch, false);
});

test('餐厅批量筛选：未返回资格与明确全否分开提示，关闭筛选后恢复逐店确认，不重置次数', async t => {
  const f = interactiveRoster(t, 'wechat', { once: true });
  f.rows = [{ gid: '202' }, { gid: '203' }];
  await turn(f);
  assert.match(f.bot.automation().history.checks[0].message, /未明确返回偷吃资格/);
  f.rows = [interaction(202, false), interaction(203, false)];
  await turn(f);
  assert.match(f.bot.automation().history.checks[0].message, /本轮没有符合条件/);
  assert.equal(f.visited.length, 0);
  f.configure({ moochBatch: false });
  await turn(f);
  assert.deepEqual(f.visited, ['202']);
  assert.equal(f.queries.length, 2);
  f.configure({ moochBatch: true });
  await turn(f);
  assert.equal(f.queries.length, 2);
  assert.equal(f.writes.length, 1);
});

test('餐厅批量筛选：未知平台不猜接口，危险回执停用及人工核对同步复位开关', async t => {
  const f = interactiveRoster(t, 'unknown');
  f.rows = [interaction('202', true)];
  await turn(f);
  assert.equal(f.calls.length, 0);
  f.platform = 'wx';
  f.onWrite = () => Buffer.alloc(0);
  await turn(f);
  assert.equal(f.bot.automation().policy.moochBatch, false);
  f.ms += 61000;
  const { revision, pendingItems } = f.bot.automation();
  const current = f.bot.automation({ revision, checkedReceiptId: pendingItems[0].id });
  assert.equal(current.policy.moochBatch, false);
  assert.equal(current.policy.moochRepeat, false);
  assert.equal(current.policy.mooch, false);
});

test('餐厅批量筛选：QQ 首批被服务拒绝不连查，下次轮到尾批，不回绕重复读取前批', async t => {
  const f = interactiveRoster(t, 'qq');
  f.roster = Array.from({ length: 38 }, (_, i) => ({ gid: String(300 + i) }));
  f.onList = () => { throw Object.assign(new Error('unavailable'), { isServerBusinessError: true }); };
  await assert.rejects(turn(f));
  assert.equal(f.queries.length, 1);
  assert.deepEqual(f.visited, []);
  f.restart();
  f.onList = null;
  f.rows = [interaction(337, true)];
  await turn(f);
  assert.deepEqual(decode('MealFriendBatch', f.queries[1].body).gids, ['335', '336', '337']);
  assert.deepEqual(f.visited, ['337']);
});
