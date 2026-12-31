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
      f.onRequest?.(method, body);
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
      admission: ({ friend }) => f.allowed && (!friend || !f.quiet), roster: () => f.roster,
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
  f.recipe = { id: 1905015, value: { dish_id: 1905015, recipe_state: 2 } };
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
  assert.match(status.last.message, /第 3 槽.*南煎肝.*未重发/);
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
    { replace: null }, { key: 'replace:3:1905015:1905015' }, { key: 'replace:3:0:1901002' },
    { key: 'replace:4:0:1905015' }, { key: 'replace:3:99999999:1905015' }, { key: 'restock:3:0:1905015' }]) {
    data.receipts['slot:3'] = { ...original, ...value };
    fs.writeFileSync(file, JSON.stringify(data));
    await f.bot.state('menu');
    assert.equal(f.bot.automation().pending, 1, JSON.stringify(value));
  }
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
