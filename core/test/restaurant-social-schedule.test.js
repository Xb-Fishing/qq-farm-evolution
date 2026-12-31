'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGameSceneCoordinator, SCENE_METHOD } = require('../src/runtime/game-scene-coordinator');
const { createRestaurantService } = require('../src/services/restaurant-service');
const { encode, decode } = require('../src/services/restaurant-codec');
const { encode: pack, decode: unpack } = require('../src/runtime/session-codec');

const free = { id: 1034, count: 0 };
const preview = { plan_study_sec: 300, expected_proficiency: 2, max_tuition: free };
const completed = { state: 2, host_gid: 302, dish_id: 1902001, dispatch_id: 7, tuition: free, pending_proficiency: 2 };

function setup(t, policy) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'meal-patrol-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const f = { ms: Date.parse('2026-12-30T14:00:00+08:00'), socket: {}, ids: ['301', '302', '303'],
    records: [], meals: [], visits: [], calls: [], writes: [], profile: { totalLimit: 80, perMethodLimit: 30, windowCount: 0 } };
  const respond = (type, value) => ({ body: encode(type, value) });
  const scene = createGameSceneCoordinator({
    identity: () => ({ key: 'fixture', connected: true, revision: 1, unlockedSceneIds: [1, 3] }),
    profile: () => { f.checkProfile?.(); return f.profile; },
    encodeScene: id => Buffer.from([8, id]),
    decodeScene: body => ({ global_scene_id: body[1], restaurant_scene_ext_data: body, farm_scene_ext_data: body }),
    async send(_name, method, body) {
      f.calls.push(method === SCENE_METHOD ? body[1] : method);
      if (method === SCENE_METHOD) {
        if (body[1] === 1 && f.restoreFailure) { f.restoreFailure = false; throw new Error('restore'); }
        return { body };
      }
      if (method === 'GetRestaurant') return respond('GetRestaurantReply', { restaurant: { profile: { level: 6 } } });
      if (method === 'GetStudyDispatches') {
        if (f.studyError) throw f.studyError;
        return respond('VisitRecords', { records: f.records });
      }
      if (method === 'GetAllRecipeProgress') return respond('MenuOverview', {
        recipes: [{ id: 1901002, value: { dish_id: 1901002, recipe_state: 2 } }],
      });
      if (method === 'EnterScene') {
        f.visits.push(decode('VisitEnter', body).host_gid);
        return respond('VisitEntered', { global_scene_id: 3 });
      }
      if (method === 'LeaveScene') return respond('Empty', {});
      if (method === 'GetRestaurantVisitorView') {
        const can = f.meals.includes(decode('VisitHost', body).host_gid);
        return respond('VisitView', { restaurant: { social: { mooch_status: { enabled: true, can_mooch: can } } } });
      }
      if (method === 'GetStudyCandidates') {
        const can = f.meals.includes(decode('VisitHost', body).host_gid);
        return respond('VisitChoices', { candidates: can ? [{ dish_id: 1902001, proficiency_cap: 8, preview }] : [] });
      }
      if (method === 'MoochDish') {
        if (f.mealError) throw f.mealError;
        f.writes.push(decode('VisitHost', body));
        return respond('VisitMeal', { exp: 2 });
      }
      if (method === 'DispatchStudy') {
        if (f.dispatchError) throw f.dispatchError;
        f.writes.push(decode('VisitStart', body));
        return respond('VisitStarted', { dispatch_id: 7, preview });
      }
      assert.equal(method, 'RecallStudy');
      f.writes.push(decode('VisitRecall', body));
      return respond('VisitRecalled', { gain_result: { gained_proficiency: 2, total_proficiency: 4 } });
    },
  });
  f.ledger = () => path.join(folder, fs.readdirSync(folder)[0]);
  f.restart = () => {
    f.bot = createRestaurantService({ account: 'sample', now: () => f.ms, wall: () => f.ms,
      file: owner => path.join(folder, owner), admission: ({ friend }) => !friend || !f.quiet,
      roster: () => f.ids.map(gid => ({ gid, name: '好友' })),
      network: { getWs: () => f.socket, isConnected: () => true, getUserState: () => ({ gid: '101' }),
        withRestaurantScene: (fn, config) => scene.runRestaurant(fn, config), sendMsgAsync: scene.send } });
  };
  f.restart();
  const status = f.bot.automation();
  f.bot.automation({ revision: status.revision, policy: { ...status.policy, ...policy, enabled: true },
    ...(policy.mooch && { acceptMoochRisk: true }) });
  f.turn = () => { f.ms += 61000; return f.bot.tick(); };
  return f;
}

test('好友互动与仅收回按实际调用上限预约，保留两次回农场和原有安全余量', async t => {
  for (const mode of ['mooch', 'recall', 'study', 'both']) {
    const f = setup(t, mode === 'both' ? { study: true, recall: true } : { [mode]: true });
    f.meals = ['301'];
    if (mode === 'recall' || mode === 'both') f.records = [completed];
    const max = mode === 'mooch' ? 8 : mode === 'study' ? 10 : 6;
    f.restoreFailure = true;
    f.profile.totalLimit = max + 7;
    await assert.rejects(f.turn(), { code: 'RANCH_BUDGET_BUSY' });
    assert.deepEqual(f.calls, []);
    f.profile.totalLimit++;
    assert.equal((await f.turn()).confirmed, true);
    assert.equal(f.calls.length, max);
    assert.deepEqual(f.calls.slice(-2), [1, 1]);
    assert.equal(f.writes.length, 1);
    if (max === 6) {
      assert.deepEqual(f.writes[0], { dispatch_id: '7' });
      assert.deepEqual(f.visits, []);
    }
  }
});

test('只够核对和收回时不进店、不派遣，已入场的错误不重试', async t => {
  const f = setup(t, { study: true, recall: true });
  f.profile = { ...f.profile, friendLimit: 20, friendCount: 12 };
  f.meals = ['301'];
  await f.turn();
  assert.deepEqual(f.calls, [3, 'GetRestaurant', 'GetStudyDispatches', 1]);
  f.profile.friendCount = 8;
  f.studyError = Object.assign(new Error('refused'), { code: 'RANCH_BUDGET_BUSY', outcome: 'not_sent', isLocalRequestRejection: true });
  await assert.rejects(f.turn(), { code: 'RANCH_BUDGET_BUSY' });
  assert.equal(f.calls.filter(c => c === 'GetStudyDispatches').length, 2);
  delete f.studyError;
  await f.turn();
  assert.deepEqual(f.writes, [{ host_gid: '301', dish_id: '1902001' }]);
});

test('自动偷吃只有本地明确未发时保留当日机会，拒绝、异常和未确认不得重发', async t => {
  for (const [error, unsent] of [
    [{ isGovernedRejection: true, governedReason: 'budget_friend' }, true],
    [{ isLocalRequestRejection: true, outcome: 'not_sent' }, true],
    [{ isServerBusinessError: true, serverErrorCode: 11 }, false],
    [{ isLocalRequestRejection: true, unknown: true }, false],
    [{ isLocalRequestRejection: true, statusCode: 502 }, false],
    [{ isGovernedRejection: true, governedReason: 'budget_method', outcome: 'unknown' }, false],
    [{ isGovernedRejection: true, governedReason: 'budget_method', isServerBusinessError: true, serverErrorCode: 12 }, false],
    [{}, false],
  ]) {
    for (const transfer of [false, true]) {
      const f = setup(t, { mooch: true });
      f.meals = [...f.ids];
      const reason = Object.assign(new Error('unavailable'), error);
      f.mealError = transfer ? unpack(pack(reason)) : reason;
      assert.equal((await f.turn()).confirmed, false);
      f.restart();
      delete f.mealError;
      for (let i = 0; i < 8; i++) await f.turn();
      assert.equal(f.calls.filter(m => m === 'MoochDish').length, unsent ? 2 : 1);
      assert.deepEqual(f.writes, unsent ? [{ host_gid: '302' }] : []);
      if (!unsent && !error.serverErrorCode) assert.equal(f.bot.automation().policy.mooch, false);
    }
  }
});

test('手动偷吃的未发送不能退还同日已经使用的托管次数', async t => {
  const f = setup(t, { mooch: true });
  f.meals = [...f.ids];
  await f.turn();
  const action = (await f.bot.state('friends', '302')).actions.find(a => a.kind === 'mooch');
  f.mealError = { isLocalRequestRejection: true, outcome: 'not_sent' };
  assert.equal((await f.bot.operate(action.quoteId)).confirmed, false);
  delete f.mealError;
  f.restart();
  await f.turn();
  assert.deepEqual(f.writes, [{ host_gid: '301' }]);
  f.ms += 86400000;
  await f.turn();
  assert.equal(f.writes.length, 2);
});

test('静默不跳过店主，名单增减后按下一个目标继续，重启不丢进度', async t => {
  for (const kind of ['mooch', 'study']) {
    const f = setup(t, { [kind]: true });
    f.meals = ['302'];
    f.quiet = true;
    await f.turn();
    assert.deepEqual(f.calls, []);
    f.quiet = false;
    await f.turn();
    assert.deepEqual(f.visits, ['301']);
    f.restart();
    f.ids = ['302', '303'];
    await f.turn();
    assert.deepEqual(f.visits, ['301', '302']);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].host_gid, '302');
  }
});

test('偷师跳过上家后按实际访问的店主续转，无候选时下一轮不重访同一人', async t => {
  const f = setup(t, { study: true });
  f.meals = ['303'];
  f.records = [{ ...completed, state: 3, host_gid: 301, start_at: f.ms - 500000 }];
  await f.turn();
  f.restart();
  await f.turn();
  assert.deepEqual(f.visits, ['302', '303']);
  assert.deepEqual(f.writes, [{ host_gid: '303', dish_id: '1902001' }]);
});

test('仅收回的预算回退重新检查静默、访问授权、登录、托管开关和日期', async t => {
  for (const revoke of [
    f => { f.quiet = true; },
    f => { f.ids = []; },
    f => { f.socket = {}; },
    f => { f.ms += 86400000; },
    f => {
      const { revision, policy } = f.bot.automation();
      f.bot.automation({ revision, policy: { ...policy, enabled: false } });
    },
  ]) {
    const f = setup(t, { study: true, recall: true });
    f.profile.totalLimit = 14;
    f.records = [completed];
    f.checkProfile = () => { delete f.checkProfile; revoke(f); };
    await assert.rejects(f.turn());
    assert.deepEqual(f.calls, []);
  }
});

test('预算错误存在歧义或场景恢复未确认时，不发起第二次预约', async t => {
  for (const extra of [{ outcome: 'unknown' }, { statusCode: 408 }, { sceneRecoveryRequired: true }, { isLocalRequestRejection: false }]) {
    const f = setup(t, { study: true, recall: true });
    f.records = [completed];
    f.checkProfile = () => {
      delete f.checkProfile;
      throw Object.assign(new Error('budget'), { code: 'RANCH_BUDGET_BUSY', outcome: 'not_sent', isLocalRequestRejection: true }, extra);
    };
    await assert.rejects(f.turn(), { code: 'RANCH_BUDGET_BUSY' });
    assert.deepEqual(f.calls, []);
  }
});

test('派遣回执不明只在原店主仍可访问时核对，不访问其他人或重新派遣', async t => {
  const f = setup(t, { study: true, recall: true });
  f.meals = [...f.ids];
  f.dispatchError = { unknown: true };
  await f.turn();
  assert.equal(f.bot.automation().pending, 1);
  f.calls = [];
  f.restart();
  f.ids = ['302', '303'];
  await f.turn();
  assert.deepEqual(f.calls, []);
  f.ids.push('301');
  f.profile.totalLimit = 14;
  delete f.dispatchError;
  await f.turn();
  assert.deepEqual(f.calls, [3, 'GetRestaurant', 'GetStudyDispatches', 1]);
  assert.equal(f.bot.automation().pending, 1);
  assert.deepEqual(f.writes, []);
});

test('旧名单数字游标兼容，已移除的下个目标不能再访问', async t => {
  const f = setup(t, { mooch: true });
  const old = JSON.parse(fs.readFileSync(f.ledger(), 'utf8'));
  old.friends.friends = 1;
  fs.writeFileSync(f.ledger(), JSON.stringify(old));
  await f.turn();
  assert.deepEqual(f.visits, ['302']);
  f.ids = ['301', '302'];
  f.restart();
  await f.turn();
  assert.deepEqual(f.visits, ['302', '301']);
});
