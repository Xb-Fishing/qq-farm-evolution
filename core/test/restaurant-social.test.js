'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encode, decode } = require('../src/services/restaurant-codec');
const social = require('../src/services/restaurant-social');

const host = '9007199254740995';
const owner = '9007199254740993';
const t0 = Date.UTC(2026, 11, 30, 5);
const xp = { id: '1104', count: '8' };
const free = { id: '1034', count: '0' };
const preview = { plan_study_sec: 300, expected_proficiency: 2, max_tuition: free };
const choice = { dish_id: 1902001, proficiency_cap: 4, preview };
const task = { dispatch_id: '9007199254740999', host_gid: host, dish_id: 1902001, state: 2, tuition: free,
  learned_sec: 300, plan_study_sec: 300, pending_proficiency: 2 };
const yard = { can_clean_trash: true, trashes: [{ trash_id: 11 }, { trash_id: 12 }],
  mooch_status: { enabled: true, can_mooch: true, stage_id: 3 } };
const view = social => ({ restaurant: { social } });
const entry = (id, state) => ({ id, value: { dish_id: id, recipe_state: state } });

function fixture(page = 'friends', overrides = {}) {
  const replies = {
    EnterScene: { global_scene_id: 3 }, LeaveScene: {},
    GetRestaurantVisitorView: view(yard),
    CleanTrash: { cleaned_count: 2, rewards: [xp], clean_results: [11, 12].map(id => ({ id, value: { rewards: [{ ...xp, count: 4 }] } })) },
    MoochDish: { dishes: [{ dish_id: 1901001, count: 1 }], exp: 6, coin: 15 },
    GetStudyDispatches: { records: [] }, GetAllRecipeProgress: { recipes: [entry(1901001, 2)] },
    GetStudyCandidates: { candidates: [choice] }, DispatchStudy: { dispatch_id: task.dispatch_id, preview },
    RecallStudy: { gain_result: { gained_proficiency: 2, total_proficiency: 5 } }, ...overrides,
  };
  const calls = [];
  const request = writing => async (service, method, req, res, payload = {}) => {
    const wire = encode(req, payload);
    calls.push({ service, method, writing, input: decode(req, wire) });
    assert.ok(calls.length <= 6, '预留回农场预算');
    const reply = replies[method];
    if (reply instanceof Error) throw reply;
    assert.ok(reply, `未登记的方法 ${method}`);
    return decode(res, encode(res, reply));
  };
  const ctx = { view: page, gid: owner, friend: host, profile: { level: 8 }, automatic: false,
    rpc: request(false), send: request(true), assertCurrent: () => {}, now: () => t0,
    items: list => list.map(i => ({ ...i, name: i.id === '1104' ? '餐厅经验' : '美食金币' })),
    dishName: id => `菜品 ${id}` };
  const run = fn => social.withFriend(ctx, async () => {
    const state = await social.read(ctx);
    if (typeof fn === 'string') {
      const action = state.actions.find(a => a.kind === fn);
      assert.ok(action, `本轮不能执行 ${fn}`);
      return social.perform(ctx, action);
    }
    return fn ? fn(state) : state;
  });
  return { ctx, run, calls, methods: () => calls.map(c => c.method), writes: () => calls.filter(c => c.writing) };
}

test('访问只接受当前好友和场景 3，拒绝或未确认入场时不发离场', async () => {
  for (const id of ['', owner, '0', [], '9223372036854775808', 9007199254740992]) {
    const f = fixture();
    f.ctx.friend = id;
    await assert.rejects(f.run(), /请选择|选择一位好友/);
    assert.equal(f.calls.length, 0);
  }
  for (const reply of [new Error('拒绝入场'), new Error('超时'), {}, { global_scene_id: 2 }]) {
    const f = fixture('friends', { EnterScene: reply });
    await assert.rejects(f.run());
    assert.deepEqual(f.methods(), ['EnterScene']);
  }
  const stopped = fixture('friends', { GetRestaurantVisitorView: new Error('访问失败') });
  await assert.rejects(stopped.run(), /访问失败/);
  assert.deepEqual(stopped.methods(), ['EnterScene', 'GetRestaurantVisitorView', 'LeaveScene']);
});

test('好友打扫仅发送已核对的垃圾编号，精确保留 64 位目标，汇总与分项经验只算一次', async () => {
  const f = fixture();
  const result = await f.run('friendClean');
  assert.deepEqual(f.methods(), ['EnterScene', 'GetRestaurantVisitorView', 'CleanTrash', 'LeaveScene']);
  assert.deepEqual(f.calls[0].input, { host_gid: host, global_scene_id: 3, reason: 2 });
  assert.equal(f.calls[0].service, 'gamepb.visitpb.VisitService');
  assert.equal(f.calls[2].service, 'gamepb.restaurantpb.RestaurantSocialService');
  assert.deepEqual(f.writes().map(r => r.input), [{ host_gid: host, trash_ids: ['11', '12'] }]);
  assert.deepEqual(f.calls[3].input, { host_gid: host, global_scene_id: 3 });
  assert.equal(result.confirmed, true);
  assert.deepEqual(result.rewards, [{ ...xp, name: '餐厅经验' }]);
  assert.match(result.message, /餐厅经验 \+8/);
  const details = fixture('friends', { CleanTrash: { cleaned_count: 1, clean_results: [{ id: 12, value: { rewards: [xp] } }] } });
  assert.deepEqual((await details.run('friendClean')).rewards, result.rewards);
  const none = await fixture('friends', { CleanTrash: { cleaned_count: 1 } }).run('friendClean');
  assert.match(none.message, /未列出餐厅经验/);
  assert.deepEqual(none.rewards, []);
});

test('帮扫只有成功且回执明确写出经验为零才算直接零经验', async () => {
  const zero = { ...xp, count: 0 };
  const details = { clean_results: [{ id: 12, value: { rewards: [zero] } }] };
  const clean = receipt => fixture('friends', { CleanTrash: { cleaned_count: 1, ...receipt } }).run('friendClean');
  for (const receipt of [{ rewards: [zero] }, details, { ...details, rewards: [zero] }]) {
    const result = await clean(receipt);
    assert.equal(result.confirmed, true);
    assert.equal(result.cleanExp, 'zero');
    assert.match(result.message, /餐厅经验为 0/);
    assert.deepEqual(result.rewards, []);
  }
  assert.equal((await clean({})).cleanExp, 'missing');
  assert.equal((await clean({ rewards: [xp] })).cleanExp, 'positive');
  for (const receipt of [{ rewards: [{ id: '1104' }] }, { rewards: [free] },
    { ...details, rewards: [xp] }, { rewards: [zero], cleaned_count: 0 }]) {
    const result = await clean(receipt);
    assert.equal(result.confirmed, false);
    assert.equal(result.cleanExp, undefined);
  }
});

test('打扫资格和奖励缺失、冲突、越界时不报完成', async () => {
  for (const social of [{ ...yard, can_clean_trash: false }, { can_clean_trash: true },
    { ...yard, trashes: [{ trash_id: 11 }, { trash_id: 11 }] }, { ...yard, trashes: [{}] }]) {
    const f = fixture('friends', { GetRestaurantVisitorView: view(social) });
    assert.ok(!(await f.run()).actions.some(a => a.kind === 'friendClean'));
    assert.equal(f.writes().length, 0);
  }
  for (const receipt of [{}, { cleaned_count: 0 }, { cleaned_count: 3 },
    { cleaned_count: 1, clean_results: [{ id: 13, value: {} }] },
    { cleaned_count: 2, trashes: [{ trash_id: 11 }] },
    { cleaned_count: 1, rewards: [xp], clean_results: [{ id: 12, value: { rewards: [{ ...xp, count: 4 }] } }] }]) {
    const f = fixture('friends', { CleanTrash: receipt });
    assert.equal((await f.run('friendClean')).confirmed, false);
    assert.equal(f.writes().length, 1);
  }
});

test('偷吃未经独立授权只支持单次手动确认，经验、餐厅币、损失分开显示', async () => {
  const f = fixture();
  const state = await f.run();
  const action = state.actions.find(a => a.kind === 'mooch');
  assert.equal(action.manualOnly, true);
  assert.match(action.detail, /损失物品/);
  assert.doesNotMatch(JSON.stringify(state), new RegExp(`${host}|${owner}`));
  f.ctx.automatic = true;
  assert.ok(!(await f.run()).actions.some(a => a.kind === 'mooch'));
  assert.equal(f.writes().length, 0);
  const result = await fixture().run('mooch');
  assert.deepEqual(result.rewards.map(i => [i.id, i.count]), [['1104', '6'], ['1034', '15']]);
  const caught = await fixture('friends', { MoochDish: { guard_catch: { guard_tier_id: 1 }, lost_items: [{ id: 1034, count: 2 }] } }).run('mooch');
  assert.deepEqual(caught.rewards, []);
  assert.match(caught.message, /守卫.*损失 美食金币 ×2/);
  for (const status of [{ enabled: false }, { can_mooch: false }, { block_reason: 2 }, { next_mooch_at_ms: t0 + 1 }]) {
    const f = fixture('friends', { GetRestaurantVisitorView: view({ mooch_status: { ...yard.mooch_status, ...status } }) });
    assert.deepEqual((await f.run()).actions, []);
  }
  assert.equal((await fixture('friends', { MoochDish: {} }).run('mooch')).confirmed, false);
});

test('切换目标、授权失效、离场异常和网络中断不重发或吞掉已确认的结果', async () => {
  const changed = fixture();
  await assert.rejects(changed.run(({ actions }) => {
    changed.ctx.friend = '72';
    return social.perform(changed.ctx, actions[0]);
  }), /已变化/);
  assert.equal(changed.writes().length, 0);
  assert.equal(changed.calls.at(-1).input.host_gid, host);
  const stale = fixture();
  await assert.rejects(stale.run(({ actions }) => {
    stale.ctx.assertCurrent = () => { throw new Error('切号'); };
    return social.perform(stale.ctx, actions[0]);
  }), /切号/);
  assert.deepEqual(stale.methods(), ['EnterScene', 'GetRestaurantVisitorView']);
  const failed = fixture('friends', { CleanTrash: new Error('传输中断'), LeaveScene: new Error('离场失败') });
  await assert.rejects(failed.run('friendClean'), /传输中断/);
  assert.equal(failed.writes().length, 1);
  const leave = fixture('friends', { LeaveScene: new Error('离场失败') });
  const receipt = await leave.run('friendClean');
  assert.equal(receipt.confirmed, true);
  assert.equal(receipt.leaveUnconfirmed, true);
  assert.match(receipt.message, /餐厅经验 \+8.*离场未确认/);
  assert.equal(leave.writes().length, 1);
});

test('不同好友、失效的确认和重复请求不得借用本轮资格', async () => {
  const first = fixture();
  const { actions } = await first.run();
  await assert.rejects(social.perform(first.ctx, actions[0]));
  const next = fixture();
  next.ctx.friend = '98';
  await next.run(async state => {
    await assert.rejects(social.perform(next.ctx, actions[0]));
    await assert.rejects(social.perform(next.ctx, { ...state.actions[0], cost: 12 }));
    const done = await social.perform(next.ctx, state.actions[0]);
    await assert.rejects(social.perform(next.ctx, state.actions[0]));
    return done;
  });
  assert.equal(next.writes().length, 1);
});

test('偷师优先查本人的派遣和菜谱，明确免费且未掌握才进入并派遣', async () => {
  const f = fixture('study');
  const result = await f.run('study');
  assert.equal(result.confirmed, true);
  assert.deepEqual(f.methods(), ['GetStudyDispatches', 'GetAllRecipeProgress', 'EnterScene', 'GetStudyCandidates', 'DispatchStudy', 'LeaveScene']);
  assert.deepEqual(f.calls[4].input, { host_gid: host, dish_id: String(choice.dish_id) });
  assert.equal(f.writes().length, 1);
  const own = await fixture('study', { GetAllRecipeProgress: { recipes: [entry(choice.dish_id, 1)] } }).run('study');
  assert.equal(own.confirmed, true);
  for (const state of [2, 3, 4]) {
    const known = fixture('study', { GetAllRecipeProgress: { recipes: [entry(choice.dish_id, state)] } });
    assert.deepEqual((await known.run()).actions, []);
  }
  const duplicate = fixture('study', { GetAllRecipeProgress: { recipes: [entry(choice.dish_id, 1), entry(choice.dish_id, 2)] } });
  await assert.rejects(duplicate.run());
  assert.deepEqual(duplicate.methods(), ['GetStudyDispatches', 'GetAllRecipeProgress']);
});

test('收费、报价缺失、满熟练度、超等级、受限菜系和派遣回执不符', async () => {
  for (const changes of [{ total_proficiency: 4 }, { dish_id: 1903014 }, { dish_id: 9 }, { is_my_cuisine: true },
    ...[{}, { id: 1034 }, { id: 1034, count: 1 }, { id: 1001, count: 0 }].map(max => ({ preview: { ...preview, max_tuition: max } }))]) {
    const f = fixture('study', { GetStudyCandidates: { candidates: [{ ...choice, ...changes }] } });
    assert.deepEqual((await f.run()).actions, []);
    assert.equal(f.writes().length, 0);
  }
  for (const receipt of [{}, { dispatch_id: 1 }, { dispatch_id: 1, preview: { ...preview, max_tuition: { id: 1034, count: 1 } } }]) {
    assert.equal((await fixture('study', { DispatchStudy: receipt }).run('study')).confirmed, false);
  }
});

test('进行中、同一店主和待缴学费不派遣，免费且已完成的任务在自家收回', async () => {
  for (const changes of [{ state: 1 }, { state: 3, start_at: t0 - 100 }, { host_gid: '72' }, { host_type: 1 },
    { state: 4 }, { tuition: {} }, { tuition: { id: 1034, count: 20 } }, { recall_ready_at: t0 + 1 }, { pending_proficiency: 0 }]) {
    const f = fixture('study', { GetStudyDispatches: { records: [{ ...task, ...changes }] } });
    assert.deepEqual((await f.run()).actions, []);
    assert.deepEqual(f.methods(), ['GetStudyDispatches']);
  }
  const f = fixture('study', { GetStudyDispatches: { records: [task] } });
  const result = await f.run('recall');
  assert.equal(result.confirmed, true);
  assert.match(result.message, /熟练度 \+2/);
  assert.deepEqual(f.methods(), ['GetStudyDispatches', 'RecallStudy']);
  assert.deepEqual(f.calls[1].input, { dispatch_id: task.dispatch_id });
  const failed = fixture('study', { GetStudyDispatches: { records: [task] }, RecallStudy: {} });
  assert.equal((await failed.run('recall')).confirmed, false);
});

test('传输中的零学费与缺失字段分开，好友操作仅携带本次目标', () => {
  assert.deepEqual(decode('VisitTuition', Buffer.from('088a081000', 'hex')), free);
  assert.deepEqual(decode('VisitTuition', Buffer.from('088a08', 'hex')), { id: '1034' });
  assert.equal(Buffer.from(encode('VisitEnter', { host_gid: '7', global_scene_id: 3, reason: 2 })).toString('hex'), '080710031802');
  assert.equal(Buffer.from(encode('VisitClean', { host_gid: '7', trash_ids: ['11', '12'] })).toString('hex'), '080712020b0c');
  assert.equal(Buffer.from(encode('VisitStart', { host_gid: '7', dish_id: '13' })).toString('hex'), '0807100d');
});

test('只开启托管收回时不入场，无其他授权时不自行派遣或消费', async () => {
  const idle = fixture('study');
  Object.assign(idle.ctx, { automatic: true, policy: { recall: true, study: false } });
  assert.deepEqual((await idle.run()).actions, []);
  assert.deepEqual(idle.methods(), ['GetStudyDispatches']);
  const other = fixture('study', { GetStudyDispatches: { records: [{ ...task, host_gid: '72' }] } });
  assert.equal((await other.run()).activeHost, undefined);
  Object.assign(other.ctx, { automatic: true, policy: { recall: true } });
  const hint = await other.run();
  assert.equal(hint.activeHost, '72');
  assert.deepEqual(hint.actions, []);
  assert.equal(other.writes().length, 0);
  const ready = fixture('study', { GetStudyDispatches: { records: [task] } });
  Object.assign(ready.ctx, { automatic: true, policy: { recall: true } });
  assert.equal((await ready.run('recall')).confirmed, true);
  assert.deepEqual(ready.methods(), ['GetStudyDispatches', 'RecallStudy']);
});
