'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encode, decode } = require('../src/services/restaurant-codec');
const social = require('../src/services/restaurant-social');

const now = Date.UTC(2026, 11, 30, 13);
const host = '9007199254740995';
const owner = '9007199254740993';
const dispatch = '9007199254740999';
const dish = '1902001';
const coins = n => ({ id: '1034', count: String(n) });
const preview = { plan_study_sec: 300, expected_proficiency: 5, max_tuition: coins(400) };
const candidate = { dish_id: dish, total_proficiency: 1, proficiency_cap: 10, preview };
const record = { dispatch_id: dispatch, state: 2, host_gid: host, dish_id: dish,
  learned_sec: 300, plan_study_sec: 300, pending_proficiency: 5, tuition: coins(300),
  start_at: now - 300000, recall_ready_at: now - 1000 };
const gain = { gained_proficiency: 5, total_proficiency: 6 };
const paid = { cost: coins(300), gain_result: gain };
const policy = { enabled: true, study: true, recall: true, studyTuition: true, studyMaxCoins: 400 };

function fixture(overrides = {}) {
  const replies = {
    EnterScene: { global_scene_id: 3 }, LeaveScene: {}, GetStudyDispatches: { records: [] },
    GetAllRecipeProgress: { recipes: [{ id: dish, value: { recipe_state: 1, proficiency: 1 } }] },
    GetStudyCandidates: { candidates: [candidate] }, DispatchStudy: { dispatch_id: dispatch, preview },
    RecallStudy: { gain_result: gain }, PayStudyTuition: paid, ...overrides,
  };
  const calls = [];
  const request = writing => async (service, method, req, res, payload = {}) => {
    const bytes = encode(req, payload);
    calls.push({ method, writing, service, input: decode(req, bytes) });
    const reply = typeof replies[method] === 'function' ? replies[method]() : replies[method];
    if (reply instanceof Error) throw reply;
    assert.ok(reply, method);
    return decode(res, encode(res, reply));
  };
  const ctx = { view: 'study', gid: owner, friend: host, automatic: true, policy: { ...policy }, profile: { level: 10 },
    rpc: request(false), send: request(true), assertCurrent() {}, dishName: () => '测试菜', now: () => now };
  const run = fn => social.withFriend(ctx, async () => {
    const state = await social.read(ctx);
    return fn ? fn(state.actions[0], state) : state;
  });
  const execute = () => run(action => social.perform(ctx, action));
  return { ctx, run, execute, methods: () => calls.map(r => r.method), writes: () => calls.filter(r => r.writing) };
}

function settlement(changes = {}, override = {}) {
  return fixture({ GetStudyDispatches: { records: [{ ...record, ...changes }] }, ...override });
}

test('餐厅菜谱显式状态零仅允许同一未掌握主菜，遗漏、配菜或进度冲突不派遣', async () => {
  assert.deepEqual(decode('MenuRecipe', Buffer.from([16, 0])), { recipe_state: 0 });
  assert.deepEqual(decode('MenuRecipe', Buffer.alloc(0)), {});
  for (const [id, state, proficiency, allowed] of [
    [dish, 0, 1, true], [dish, 1, 1, true], [dish, 0, 2, false], [dish, undefined, 1, false],
    ['1900001', 0, 1, false], [dish, 2, 1, false], [dish, 3, 1, false], [dish, 4, 1, false],
  ]) {
    const f = fixture({
      GetAllRecipeProgress: { recipes: [{ id, value: { dish_id: id, recipe_state: state, proficiency } }] },
      GetStudyCandidates: { candidates: [{ ...candidate, dish_id: id, preview: { ...preview, max_tuition: coins(0) } }] },
    });
    assert.equal((await f.run()).actions.length, allowed ? 1 : 0);
    assert.equal(f.writes().length, 0);
  }
});

test('付费派遣和收回均需明示授权、单笔限额和合法币种，不自动授予旧设置', async () => {
  for (const settings of [{ studyTuition: false }, { studyTuition: 1 }, { studyTuition: undefined },
    ...[undefined, 0, 299, -1, 300.5, '400', Number.MAX_SAFE_INTEGER + 1].map(studyMaxCoins => ({ studyMaxCoins }))]) {
    for (const f of [fixture(), settlement()]) {
      Object.assign(f.ctx.policy, settings);
      assert.equal((await f.run()).actions.length, 0);
    }
  }
  for (const fee of [{ id: 1034 }, { id: 1004, count: 1 }, { id: 1001, count: 0 }, {}, undefined,
    coins(401), coins('-1'), coins('9007199254740995')]) {
    for (const f of [fixture({ GetStudyCandidates: { candidates: [{ ...candidate, preview: { ...preview, max_tuition: fee } }] } }),
      settlement({ tuition: fee })]) {
      assert.equal((await f.run()).actions.length, 0);
      assert.equal(f.writes().length, 0);
    }
  }
  for (const f of [fixture(), settlement()]) {
    f.ctx.allowTuition = false;
    assert.equal((await f.run()).actions.length, 0);
  }
});

test('派遣仅预留上限，绑定报价、时长及进度，服务端分派号保持精确', async () => {
  const f = fixture();
  const [initial] = (await fixture().run()).actions;
  const result = await f.run(async action => {
    assert.deepEqual(action, initial);
    assert.deepEqual([action.kind, action.cost, action.tuitionMax, action.seconds, action.studyDish], ['study', 0, 400, 300, dish]);
    assert.match(action.detail, /预留.*400.*结算/);
    return social.perform(f.ctx, action);
  });
  assert.equal(result.confirmed, true);
  assert.equal(result.dispatch, dispatch);
  assert.deepEqual(f.methods(), ['GetStudyDispatches', 'GetAllRecipeProgress', 'EnterScene', 'GetStudyCandidates', 'DispatchStudy', 'LeaveScene']);
  assert.deepEqual(f.writes()[0].input, { host_gid: host, dish_id: dish });
  for (const change of [{ max_tuition: coins(399) }, { max_tuition: coins(0) }, { expected_proficiency: 4 }, { plan_study_sec: 301 }]) {
    const different = { ...preview, ...change };
    const changed = fixture({ GetStudyCandidates: { candidates: [{ ...candidate, preview: different }] } });
    assert.notEqual((await changed.run()).actions[0].key, initial.key);
    assert.equal((await fixture({ DispatchStudy: { dispatch_id: dispatch, preview: different } }).execute()).confirmed, false);
  }
  for (const id of [undefined, '0', '-1'])
    assert.equal((await fixture({ DispatchStudy: { dispatch_id: id, preview } }).execute()).confirmed, false);
});

test('付费结算只付款一次，复核同一个派遣与进度，既不回访也不走免费收回', async () => {
  for (const automatic of [true, false]) {
    const f = settlement();
    f.ctx.automatic = automatic;
    const result = await f.run(async (action, state) => {
      assert.equal(state.study.length, 0);
      assert.deepEqual([action.kind, action.cost, action.dispatch, action.studyDish], ['recall', 300, dispatch, dish]);
      assert.match(action.detail, /300.*美食金币/);
      const first = social.perform(f.ctx, action);
      await assert.rejects(social.perform(f.ctx, action));
      return first;
    });
    assert.equal(result.confirmed, true);
    assert.match(result.message, /300.*美食金币/);
    assert.deepEqual(f.methods(), ['GetStudyDispatches', 'GetStudyDispatches', 'PayStudyTuition']);
    assert.deepEqual(f.writes(), [{ method: 'PayStudyTuition', writing: true,
      service: 'gamepb.restaurantpb.RestaurantStudyService', input: { dispatch_id: dispatch } }]);
  }
});

test('进行中、非本店主、待确认、未到收回时间或多条活动记录均不报付费结算', async () => {
  for (const change of [{ state: 1 }, { state: 4 }, { host_type: 1 }, { host_gid: '7' }, { end_reason: 99 },
    { recall_ready_at: now + 1 }, { recall_ready_at: Math.floor(now / 1000) + 1 }, { start_at: now + 1 },
    { pending_proficiency: 0 }, { gained_proficiency: 3 }, { learned_sec: 301 }]) {
    const f = settlement(change);
    assert.equal((await f.run()).actions.length, 0, JSON.stringify(change));
  }
  for (const duplicate of [record, { ...record, dispatch_id: '7' }]) {
    const f = fixture({ GetStudyDispatches: { records: [record, duplicate] } });
    assert.equal((await f.run()).actions.length, 0);
  }
});

test('报价后身份、状态、费用、进度和授权发生变化不付款', async () => {
  for (const change of [{ dish_id: '1901001' }, { dispatch_id: '6' }, { host_gid: '2' }, { host_type: 1 },
    { pending_proficiency: 4 }, { tuition: coins(299) }, { tuition: coins(0) }, { tuition: { id: 1004, count: 300 } },
    { state: 3 }, { start_at: now - 300001 }, { plan_study_sec: 301 }, { learned_sec: 299 }, { recall_ready_at: now + 1 },
    { expected_proficiency: 6 }, { end_reason: 1 }]) {
    let reads = 0;
    const f = fixture({ GetStudyDispatches: () => ({ records: [++reads === 1 ? record : { ...record, ...change }] }) });
    await assert.rejects(f.execute(), undefined, JSON.stringify(change));
    assert.deepEqual(f.writes(), []);
  }
  for (const revoke of [ctx => { ctx.policy.studyTuition = false; }, ctx => { ctx.policy.studyMaxCoins = 250; },
    ctx => { ctx.allowTuition = false; }, ctx => { ctx.gid = '7'; }, ctx => { ctx.friend = '7'; }]) {
    let reads = 0;
    const f = fixture({ GetStudyDispatches: () => {
      if (++reads === 2) revoke(f.ctx);
      return { records: [record] };
    } });
    await assert.rejects(f.execute());
    assert.deepEqual(f.writes(), []);
  }
});

test('核实扣费与熟练度，不能把超扣、少扣、残缺回执或不一致的放弃数记成功', async () => {
  const valid = { cost: coins(300), gain_result: { gained_proficiency: 4, total_proficiency: 10 }, abandoned_proficiency: 1 };
  assert.equal((await settlement({}, { PayStudyTuition: valid }).execute()).confirmed, true);
  for (const reply of [{}, { cost: paid.cost }, { gain_result: gain }, { ...paid, cost: { id: 1004, count: 300 } },
    { ...paid, cost: coins(301) }, { ...paid, cost: coins(299) }, { ...valid, abandoned_proficiency: 2 },
    { ...paid, gain_result: { ...gain, total_proficiency: 2 } }]) {
    const f = settlement({}, { PayStudyTuition: reply });
    const r = await f.execute();
    assert.equal(r.confirmed, false);
    assert.equal(r.costUnclear, true);
    if (reply.cost?.id === '1034') assert.equal(r.chargedCoins, Number(reply.cost.count));
    assert.equal(f.writes().length, 1);
  }
});

test('免费派遣和收回不要求付款授权，服务器拒绝免费收回时绝不转为付费', async () => {
  const zero = { ...preview, max_tuition: coins(0) };
  const f = fixture({ GetStudyCandidates: { candidates: [{ ...candidate, preview: zero }] },
    DispatchStudy: { dispatch_id: dispatch, preview: zero } });
  f.ctx.policy = { enabled: true, study: true };
  const result = await f.run(async action => {
    assert.equal(action.tuitionMax, 0);
    return social.perform(f.ctx, action);
  });
  assert.equal(result.dispatch, dispatch);
  for (const error of [false, true]) {
    const session = settlement({ tuition: coins(0) }, error ? { RecallStudy: Object.assign(new Error('拒绝'), { code: 1054111 }) } : {});
    session.ctx.allowTuition = false;
    if (error) await assert.rejects(session.execute(), /拒绝/);
    else assert.equal((await session.execute()).confirmed, true);
    assert.deepEqual(session.methods(), ['GetStudyDispatches', 'RecallStudy']);
  }
});

test('支付协议按字段区分派遣号、扣费、熟练度和放弃点数', () => {
  assert.equal(encode('VisitPay', { dispatch_id: '98765' }).toString('hex'), '08cd8306');
  const bytes = Buffer.from('0a06088a0810ac0212040804100a1801', 'hex');
  assert.deepEqual(decode('VisitPaid', bytes), {
    cost: coins(300), gain_result: { gained_proficiency: '4', total_proficiency: '10' }, abandoned_proficiency: '1',
  });
});

test('派遣前撤权不发送，旧分派号不认成功，付费前再次核对活动记录和时间', async () => {
  for (const drop of [ctx => { ctx.policy.studyTuition = false; }, ctx => { ctx.policy.studyMaxCoins = 399; },
    ctx => { ctx.allowTuition = false; }]) {
    const f = fixture();
    await assert.rejects(f.run(action => {
      drop(f.ctx);
      return social.perform(f.ctx, action);
    }));
    assert.equal(f.writes().length, 0);
  }
  const old = fixture({ GetStudyDispatches: { records: [{ ...record, host_gid: '5', state: 3 }] } });
  assert.equal((await old.execute()).confirmed, false);
  for (const changed of [[], [record, record], [record, { ...record, dispatch_id: '7' }], [record]]) {
    let reads = 0;
    const f = fixture({ GetStudyDispatches: () => {
      if (++reads === 1) return { records: [record] };
      if (changed.length === 1) f.ctx.now = () => now - 2000;
      return { records: changed };
    } });
    await assert.rejects(f.execute());
    assert.equal(f.writes().length, 0);
  }
});

test('付费操作遭拒绝、超时均不重发或改走免费收回', async () => {
  for (const failure of [new Error('超时'), Object.assign(new Error('拒绝'), { isServerBusinessError: true })]) {
    const f = settlement({}, { PayStudyTuition: failure });
    await assert.rejects(f.execute(), error => error === failure);
    assert.deepEqual(f.methods(), ['GetStudyDispatches', 'GetStudyDispatches', 'PayStudyTuition']);
  }
});

test('已结束派遣只提供同一店主的只读核对依据，付费记录不能混入免费回执', async () => {
  const settled = { ...record, state: 3, pending_proficiency: 0, gained_proficiency: 5 };
  const rows = [settled, { ...settled, host_gid: '77', dispatch_id: '1' },
    { ...settled, tuition: coins(0), dispatch_id: '2' }];
  const read = async records => {
    const f = fixture({ GetStudyDispatches: { records } });
    f.ctx.pendingStudy = true;
    f.ctx.allowTuition = false;
    const snapshot = await f.run();
    assert.deepEqual(f.methods(), ['GetStudyDispatches']);
    assert.deepEqual(snapshot.actions, []);
    return snapshot;
  };
  const state = await read(rows);
  const resolved = { dispatch, dish, state: 3, gain: 5, fee: 300, seconds: 300, startedAt: now - 300000 };
  assert.deepEqual(state.studyResolved, [resolved, { ...resolved, dispatch: '2', fee: 0 }]);
  assert.deepEqual(state.study.map(row => row.dispatch), ['2']);
  for (const change of [{ host_gid: '77' }, { host_type: 1 }, { dispatch_id: '0' }, { dish_id: '0' },
    { gained_proficiency: 0 }, { gained_proficiency: undefined }, { gained_proficiency: '9007199254740999' },
    { tuition: { id: 1004, count: 300 } }, { tuition: {} }, { tuition: { id: 1034 } },
    { tuition: coins(-1) }, { tuition: coins('9007199254740999') }]) {
    assert.deepEqual((await read([{ ...settled, ...change }])).studyResolved, []);
  }
  assert.deepEqual((await read([settled, settled])).studyResolved, []);
  const ready = settlement();
  ready.ctx.allowTuition = false;
  assert.deepEqual((await ready.run()).studyResolved, []);
});
