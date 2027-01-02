'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'farm-harvest-query-'));
process.env.FARM_DATA_DIR = data;
const accountId = 'test-harvest-query';
process.env.FARM_ACCOUNT_ID = accountId;
test.after(() => fs.rmSync(data, { recursive: true, force: true }));

const unexpected = [];
function rejectNetwork() { unexpected.push('network'); throw new Error('unexpected network'); }
test.mock.method(require('node:net').Socket.prototype, 'connect', rejectNetwork);
test.mock.method(require('node:dgram'), 'createSocket', rejectNetwork);
test.mock.method(globalThis, 'fetch', rejectNetwork);
const { loadProto, types } = require('../src/utils/proto');
const { PlantPhase } = require('../src/config/config');
const network = require('../src/utils/network');
test.mock.method(require('../src/utils/utils'), 'randomDelay', async () => {});
test.mock.method(require('../src/utils/utils'), 'sleep', async ms => state?.onWait?.(ms));
const actor = 87001;
let state;
test.mock.method(require('../src/utils/utils'), 'log', (...args) => {
  if (args[2]?.event !== 'friend_help_precheck') return;
  state.notices.push(args);
  if (state.failNotice) throw new Error('synthetic diagnostic failure');
});

function reply(type, fields) {
  return { body: types[type].encode(types[type].fromObject(fields)).finish() };
}

test.mock.method(network, 'isConnected', () => true);
test.mock.method(network, 'getWs', () => state?.socket);
test.mock.method(network, 'getUserState', () => ({ gid: state?.actor ?? actor, accountId: state?.account ?? accountId, exp: state?.exp ?? 0 }));
test.mock.method(network, 'sendMsgAsync', async (_service, method, payload) => {
  const requestType = ['Enter', 'Leave'].includes(method) ? `Visit${method}` : method;
  const request = types[`${requestType}Request`].decode(payload);
  const host = Number(request.host_gid);
  if (host !== state.host) unexpected.push('wrong host');
  state.calls.push(method);
  state.onCall?.(method);
  if (method === 'Enter') {
    const basic = state.omitHost ? undefined : { gid: state.returnedHost ?? host };
    return reply('VisitEnterReply', { basic, lands: state.lands });
  }
  if (method === 'Leave') return {};
  if (method === 'CheckCanOperate') {
    const id = Number(request.operation_id);
    state.queries.push(id);
    if (state.err) throw state.err;
    if (state.prechecks?.[id]) return reply('CheckCanOperateReply', state.prechecks[id]);
    if (state.empty) return reply('CheckCanOperateReply', {});
    return reply('CheckCanOperateReply', { can_operate: state.allowed.has(id), can_steal_num: state.max });
  }
  if (method === 'Harvest') {
    const ids = request.land_ids.map(Number);
    if (request.is_all) unexpected.push('all plots');
    state.harvests.push(ids);
    if (state.refuseBatch && ids.length > 1) throw refusal();
    if (state.emptyReceipt) return reply('HarvestReply', {});
    return reply('HarvestReply', { land: ids.map(id => ({ id, plant: { stealable: false } })) });
  }
  if (['WeedOut', 'Insecticide', 'WaterLand'].includes(method)) {
    const ids = request.land_ids.map(Number);
    state.help.push([method, ids]);
    if (state.refuseBatch && ids.length > 1) throw refusal();
    if (state.helpReply) return reply(`${method}Reply`, state.helpReply);
    if (state.emptyReceipt) return reply(`${method}Reply`, {});
    return reply(`${method}Reply`, { land: ids.map(id => ({ id, plant: { id: 1, dry_num: 0 } })) });
  }
  unexpected.push(method);
  throw new Error('unexpected operation');
});

test.mock.method(require('../src/services/warehouse'), 'sellAllFruits', async () => { state.sales++; });
test.mock.method(require('../src/services/stats'), 'recordOperation', (...args) => state.stats.push(args));
test.mock.method(require('../src/services/daily-events'), 'recordEvent', () => {});
const store = require('../src/models/store');
const limits = require('../src/services/friend-operation-limits');
const refusal = () => Object.assign(new Error('refusal'), { isServerBusinessError: true, serverErrorCode: 12345 });
const visit = require('../src/services/friend-visit');
const { plots } = require('../src/services/friend-harvest-evidence');

function setup(host, allowed = [], max = 0) {
  plots.clear();
  const lands = Array.from({ length: 24 }, (_, index) => ({
    id: index + 1, unlocked: true, plant: { id: 1, stealable: true,
      phases: [{ phase: PlantPhase.MATURE, begin_time: Math.floor(Date.now() / 1000) - 60 }] },
  }));
  state = { host, lands, allowed: new Set(allowed), max, notices: [], calls: [], queries: [], harvests: [], help: [], stats: [], sales: 0 };
}
test.before(async () => {
  await loadProto();
  enable(true, false);
});
function enable(stealEnabled, helpEnabled, expLimit = false) {
  store.applyConfigSnapshot({ automation: { friend: true, friend_steal: stealEnabled, friend_help: helpEnabled,
    friend_help_exp_limit: expLimit, friend_bad: false } },
    { accountId, persist: false });
}
test.afterEach(() => { assert.deepEqual(unexpected, []); });

function steal(route) {
  const tally = { steal: 0, weed: 0, bug: 0, water: 0, putBug: 0, putWeed: 0 };
  if (route === 'manual') return visit.doFriendOperation(state.host, 'steal');
  return visit[route]({ gid: state.host, name: 'test' }, tally, actor, accountId);
}

test('the friend harvest item is distinct from self harvest and putting insects', () => {
  const catalog = require('../src/gameConfig/ItemInfo.json').filter(item => item.type === 4);
  const item = id => catalog.find(row => row.id === id);
  assert.equal(item(10008).interaction_type, 'harvest');
  assert.match(item(10008).icon_res, /\/icon_steal\//);
  assert.equal(item(10004).interaction_type, 'bug');
  assert.deepEqual([10005, 10006, 10007].map(id => item(id).interaction_type), ['erasegrass', 'killbug', 'water']);
});

for (const route of ['manual', 'visitFriend', 'visitFriendForSteal']) {
  test(`${route}: harvesting uses its own interaction and respects the server plot cap`, async () => {
    for (const [host, allowance] of [[82003, 24], [87543, 2], [87543, 0]]) {
      setup(host, [10008], allowance);
      await steal(route);
      assert.deepEqual(state.queries, [10008]);
      assert.deepEqual(state.harvests, [Array.from({ length: allowance || 24 }, (_, i) => i + 1)]);
      assert.deepEqual(state.calls, ['Enter', 'CheckCanOperate', 'Harvest', 'Leave']);
      assert.deepEqual(state.stats, [['steal', allowance || 24]]);
    }
  });
  test(`${route}: insect permission cannot authorize a denied harvest`, async () => {
    for (const host of [82003, 87543]) {
      setup(host, [10004], 24);
      const result = await steal(route);
      assert.deepEqual(state.queries, [10008]);
      assert.deepEqual(state.harvests, []);
      assert.deepEqual(state.calls, ['Enter', 'CheckCanOperate', 'Leave']);
      assert.deepEqual(state.stats, []);
      assert.equal(state.sales, 0);
      if (route === 'manual') assert.equal(result.ok, false);
    }
  });
  test(`${route}: an inconclusive query still requires a real harvest receipt`, async () => {
    setup(82003);
    state.err = Object.assign(new Error('inconclusive'), { isServerBusinessError: true, serverErrorCode: 1000020 });
    await steal(route);
    assert.deepEqual(state.queries, [10008]);
    assert.deepEqual(state.calls, ['Enter', 'CheckCanOperate', 'Harvest', 'Leave']);
    assert.deepEqual(state.stats, [['steal', 24]]);
  });
  test(`${route}: no harvest credit for an empty receipt after 1000020`, async () => {
    setup(82003);
    state.err = Object.assign(new Error('inconclusive'), { isServerBusinessError: true, serverErrorCode: 1000020 });
    state.emptyReceipt = true;
    const result = await steal(route);
    assert.deepEqual(state.calls, ['Enter', 'CheckCanOperate', 'Harvest', 'Leave']);
    assert.equal(route === 'manual' ? result.ok : result.acted, false);
    assert.equal(state.sales, 0);
    assert.deepEqual(state.stats, []);
    assert.equal(plots.size, 0);
  });
  test(`${route}: explicit refusal, no eligible lands and a failed read never write`, async () => {
    for (const mode of ['refused', 'transport', 'ineligible', 'business', 'empty', 'invalid', 'unsafe']) {
      setup(82003, mode === 'refused' ? [] : [10008]);
      if (mode === 'invalid') state.max = -1;
      if (mode === 'unsafe') state.max = '9007199254740993';
      if (mode === 'empty') state.empty = true;
      if (mode === 'business') {
        state.err = Object.assign(new Error('query failure'), {
          isServerBusinessError: true, serverErrorCode: 12345,
        });
      }
      if (mode === 'transport') state.err = new Error('transport');
      if (mode === 'ineligible') state.lands.forEach(land => { land.plant.stealable = false; });
      await steal(route);
      assert.deepEqual(state.calls, mode === 'ineligible' ? ['Enter', 'Leave'] : ['Enter', 'CheckCanOperate', 'Leave'], mode);
      assert.equal(state.sales, 0);
      assert.deepEqual(state.stats, []);
    }
  });
}

test('help and mischief still use their own queries and respect refusals', async () => {
  for (const [action, ids] of [['weed', [10005]], ['bug', [10006]], ['water', [10007]], ['bad', [10004, 10003]]]) {
    setup(82003, [10008]);
    state.lands = [{ id: 1, unlocked: true, plant: { id: 1, dry_num: 1, weed_owners: [5], insect_owners: [6],
      phases: [{ phase: PlantPhase.SEED, begin_time: Math.floor(Date.now() / 1000) - 30 }] } }];
    const result = await visit.doFriendOperation(state.host, action);
    assert.deepEqual(state.queries, ids);
    assert.equal(result.count, 0);
    assert.equal(state.sales, 0);
    assert.deepEqual(state.stats, []);
    if (action !== 'bad') assert.equal(result.ok, false);
  }
});

function growing(id, condition) {
  return { id, unlocked: true, plant: { id: 1, ...condition,
    phases: [{ phase: PlantPhase.SEED, begin_time: Math.floor(Date.now() / 1000) - 30 }] } };
}

const assistance = [
  ['weed', 10005, '除草', { weed_owners: [8] }],
  ['bug', 10006, '除虫', { insect_owners: [8] }],
  ['water', 10007, '浇水', { dry_num: 1 }],
];

test('帮助资格未发出写入时，分清许可缺席、明确拒绝和传输暂缓', async () => {
  enable(false, true);
  for (const [action, id, label, need] of assistance) {
    for (const [body, expected] of [
      [{}, '未返回许可标志'],
      [{ can_steal_num: 0 }, '未返回许可标志'],
      [{ can_operate: false, can_steal_num: 2 }, '资格查询未通过'],
      [null, '资格查询暂缓'],
    ]) {
      setup(82003);
      state.lands = [growing(4, need)];
      if (body) state.prechecks = { [id]: body };
      else state.err = new Error('synthetic disconnect');
      const result = await visit.doFriendOperation(state.host, action);
      assert.deepEqual([result.ok, result.count], [false, 0]);
      assert.ok(result.message.includes(label) && result.message.includes(expected), result.message);
      assert.deepEqual(state.calls, ['Enter', 'CheckCanOperate', 'Leave']);
      assert.deepEqual(state.queries, [id]);
      assert.deepEqual(state.stats, []);
    }
  }
});

test('两种巡查按帮助动作和结果限频，未取得许可不计数、不误停其他允许项', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  enable(false, true);
  for (const route of ['visitFriend', 'visitFriendForHelp']) {
    now += 600_001;
    for (const [action, id, label, need] of assistance) {
      for (const [body, reason] of [[{}, 'missing'], [{ can_operate: false }, 'denied'], [null, 'deferred']]) {
        for (const host of [82003, 82004]) {
          setup(host);
          state.lands = [growing(4, need)];
          if (body) state.prechecks = { [id]: body };
          else state.err = new Error('synthetic disconnect');
          const result = await steal(route);
          assert.equal(result.acted, false);
          assert.equal(!!result.retryNeeded, body === null);
          assert.deepEqual(state.calls, ['Enter', 'CheckCanOperate', 'Leave']);
          assert.deepEqual(state.queries, [id]);
          assert.deepEqual(state.stats, []);
          assert.equal(state.notices.length, host === 82003 ? 1 : 0, action);
          if (host === 82003) {
            const [, message, meta] = state.notices[0];
            assert.ok(message.includes(label));
            assert.deepEqual([meta.operationId, meta.reason], [id, reason]);
            assert.doesNotMatch(JSON.stringify(state.notices), /82003|87001|synthetic|gid|accountId/i);
          }
        }
      }
    }
    setup(82003, [10007], 0);
    state.prechecks = { 10005: {} };
    state.lands = assistance.map(([, , , need], index) => growing(index + 1, need));
    const result = await steal(route);
    assert.equal(result.acted, true);
    assert.deepEqual(state.queries, [10005, 10006, 10007]);
    assert.deepEqual(state.help, [['WaterLand', [3]]]);
    assert.deepEqual(state.stats, [['helpWater', 1]]);
  }
});

test('帮助资格结果晚于换号时丢弃，诊断输出异常不会阻止离场', async t => {
  let now = Date.now() + 3_000_000;
  t.mock.method(Date, 'now', () => now);
  enable(false, true);
  for (const route of ['visitFriend', 'visitFriendForHelp']) {
    for (const stale of [true, false]) {
      now += 600_001;
      setup(82003);
      state.lands = [growing(2, { dry_num: 1 })];
      state.failNotice = !stale;
      if (stale) state.onCall = method => { if (method === 'CheckCanOperate') state.actor = actor + 1; };
      assert.equal((await steal(route)).acted, false);
      assert.equal(state.notices.length, stale ? 0 : 1);
      if (!stale) assert.equal(state.calls.at(-1), 'Leave');
      assert.deepEqual(state.help, []);
      assert.deepEqual(state.stats, []);
    }
  }
});

for (const route of ['manual', 'visitFriend', 'visitFriendForHelp']) {
  test(`${route}: empty help receipts and unknown business errors never count`, async () => {
    enable(false, true);
    for (const code of [1000020, 12345]) {
      setup(82003);
      state.lands = [growing(4, { dry_num: 1 })];
      state.err = Object.assign(new Error('query failure'), { isServerBusinessError: true, serverErrorCode: code });
      state.emptyReceipt = true;
      const result = route === 'manual' ? await visit.doFriendOperation(state.host, 'water') : await steal(route);
      assert.equal(route === 'manual' ? result.ok : result.acted, false);
      assert.deepEqual(state.queries, [10007]);
      assert.deepEqual(state.help, code === 1000020 ? [['WaterLand', [4]]] : []);
      assert.deepEqual(state.stats, []);
    }
  });
  test(`${route}: help uses current growing plots and stays independent of a denied harvest`, async () => {
    enable(route === 'visitFriend', true);
    setup(82003, [10005, 10007]);
    state.lands = [state.lands[0], growing(2, { weed_owners: [3] }), growing(3, { insect_owners: [4] }),
      growing(4, { dry_num: 1 }), growing(5, {})];
    if (route === 'manual') {
      for (const action of ['weed', 'bug', 'water']) {
        const result = await visit.doFriendOperation(state.host, action);
        assert.equal(result.count, action === 'bug' ? 0 : 1);
      }
    } else {
      await steal(route);
    }
    assert.deepEqual(state.queries, route === 'visitFriend' ? [10008, 10005, 10006, 10007] : [10005, 10006, 10007]);
    assert.deepEqual(state.harvests, []);
    assert.deepEqual(state.help, [['WeedOut', [2]], ['WaterLand', [4]]]);
    assert.deepEqual(state.stats, [['helpWeed', 1], ['helpWater', 1]]);
    assert.equal(state.sales, 0);
  });
}

test('a conflicting farm owner stops the visit before prechecks or writes', async () => {
  for (const route of ['manual', 'visitFriend', 'visitFriendForSteal', 'visitFriendForHelp']) {
    enable(route !== 'visitFriendForHelp', true);
    setup(82003, [10008, 10007], 1);
    state.returnedHost = 87543;
    state.lands.push(growing(25, { dry_num: 1 }));
    const result = await steal(route);
    assert.equal(route === 'manual' ? result.ok : result.acted, false);
    assert.deepEqual(state.calls, ['Enter', 'Leave']);
    assert.deepEqual(state.stats, []);
    assert.equal(state.sales, 0);
  }
});

test('a legacy visit without owner details still requires the requested host precheck', async () => {
  enable(true, false);
  for (const allowed of [[], [10008]]) {
    setup(82003, allowed, 1);
    state.omitHost = true;
    const result = await steal('manual');
    assert.equal(result.ok, allowed.length > 0);
    assert.deepEqual(state.queries, [10008]);
    assert.deepEqual(state.harvests, allowed.length ? [[1]] : []);
  }
});

for (const [route, help] of [['visitFriend', false], ['visitFriendForSteal', false], ['visitFriend', true], ['visitFriendForHelp', true]]) {
  const action = help ? 'WaterLand' : 'Harvest';
  test(`${route}: ${action} checks the owner, live switches and target before sending`, async () => {
    for (const change of ['socket', 'gid', 'account', 'disable', 'all', 'blacklist', 'pause']) {
      enable(!help, help);
      setup(82003, [10008, 10007], 1);
      if (help) state.lands = [growing(3, { dry_num: 1 })];
      state.onCall = method => {
        if (method !== 'CheckCanOperate') return;
        if (change === 'socket') state.socket = {};
        if (change === 'gid') state.actor = actor + 1;
        if (change === 'account') state.account = 'other';
        if (change === 'disable') enable(false, false);
        const patch = change === 'blacklist' ? { friendBlacklist: [state.host] }
          : change === 'pause' ? { friendQuietHours: { pauseUntil: new Date(Date.now() + 60000).toISOString() } }
            : change === 'all' ? { automation: { friend: false } } : {};
        store.applyConfigSnapshot(patch, { accountId, persist: false });
      };
      const result = await steal(route);
      assert.equal(result.acted, false, change);
      assert.deepEqual(state.queries, [help ? 10007 : 10008], change);
      assert.deepEqual(state.calls, ['socket', 'gid', 'account'].includes(change)
        ? ['Enter', 'CheckCanOperate'] : ['Enter', 'CheckCanOperate', 'Leave'], change);
      assert.deepEqual(state.stats, []);
      store.applyConfigSnapshot({ friendQuietHours: { enabled: false, pauseUntil: '' }, friendBlacklist: [] }, { accountId, persist: false });
    }
  });

  test(`${route}: ${action} accounts for same-owner receipts even after a stop, never for another session`, async () => {
    for (const removed of [true, false]) {
      enable(!help, help);
      setup(82003, [10008, 10007], 1);
      if (help) state.lands = [growing(3, { dry_num: 1 })];
      state.onCall = method => {
        if (method !== action) return;
        if (removed) state.socket = {};
        else enable(false, false);
      };
      const result = await steal(route);
      assert.equal(result.acted, !removed);
      assert.equal(state.calls.includes('Leave'), !removed);
      assert.deepEqual(state.stats, removed ? [] : [[help ? 'helpWater' : 'steal', 1]]);
      assert.equal(plots.size, !removed && !help ? 1 : 0);
    }
  });
}

for (const route of ['visitFriend', 'visitFriendForHelp']) {
  test(`${route}: only current, confirmed assistance without an XP gain can pause ordinary help`, async () => {
    for (const mode of ['empty', 'other', 'wrongCrop', 'stillDry', 'disconnect', 'gain', 'confirmed']) {
      limits.setCanGetHelpExp(true);
      enable(false, true, true);
      setup(82003, [10007]);
      state.lands = [growing(3, { dry_num: 1 })];
      if (mode === 'empty') state.helpReply = {};
      if (mode === 'other') state.helpReply = { land: [growing(4, { dry_num: 0 })] };
      if (mode === 'wrongCrop') state.helpReply = { land: [growing(3, { id: 7, dry_num: 0 })] };
      if (mode === 'stillDry') state.helpReply = { land: [growing(3, { dry_num: 1 })] };
      state.onWait = ms => {
        if (ms !== 200) return;
        if (mode === 'disconnect') state.socket = {};
        if (mode === 'gain') state.exp = 3;
      };
      await steal(route);
      assert.equal(state.help.length, 1, mode);
      assert.equal(limits.getCanGetHelpExp(), mode !== 'confirmed', mode);
      assert.equal(state.stats.length, ['confirmed', 'gain'].includes(mode) ? 1 : 0, mode);
    }
  });

  test(`${route}: a capped help action does not borrow experience from another operation`, async () => {
    for (const [id, plant] of [[10005, { weed_owners: [3] }], [10006, { insect_owners: [3] }], [10007, { dry_num: 1 }]]) {
      for (const cap of [true, false]) {
        limits.setCanGetHelpExp(true);
        limits.updateOperationLimits([{ id, day_exp_times: cap ? 10 : 9, day_ex_times_lt: 10 }]);
        enable(false, true, true);
        setup(82003, [id]);
        state.lands = [growing(3, plant)];
        await steal(route);
        assert.deepEqual(state.queries, cap ? [] : [id]);
        assert.equal(state.help.length, cap ? 0 : 1);
      }
    }
  });
}

for (const [route, help] of [['visitFriend', false], ['visitFriendForSteal', false], ['visitFriend', true], ['visitFriendForHelp', true]]) {
  const action = help ? 'WaterLand' : 'Harvest';
  test(`${route}: ${action} checks each fallback plot and retains a complete first receipt`, async t => {
    const watch = require('../src/services/fertilizer-watch');
    watch.setPriorityGids([82003]);
    t.after(() => watch.setPriorityGids([]));
    for (const stopAt of [1, 2]) {
      enable(!help, help);
      setup(82003, [10007, 10008], 2);
      if (help) state.lands = [growing(1, { dry_num: 1 }), growing(2, { dry_num: 1 })];
      state.refuseBatch = true;
      let sends = 0;
      state.onCall = method => {
        if (method === action && ++sends === stopAt) enable(false, false);
      };
      const result = await steal(route);
      assert.equal(sends, stopAt);
      assert.equal(result.acted, stopAt === 2);
      assert.deepEqual(state.stats, stopAt === 1 ? [] : [[help ? 'helpWater' : 'steal', 1]]);
    }
  });
}

test('an unconfirmed reply still updates the server action limit, never a different session', async () => {
  for (const stale of [true, false]) {
    enable(false, true, true);
    setup(82003, [10007]);
    state.lands = [growing(3, { dry_num: 1 })];
    limits.setCanGetHelpExp(true);
    limits.updateOperationLimits([{ id: 10007, day_exp_times: 9, day_ex_times_lt: 10 }]);
    state.helpReply = { operation_limits: [{ id: 10007, day_exp_times: 10, day_ex_times_lt: 10 }] };
    state.onCall = method => {
      if (stale && method === 'WaterLand') state.socket = {};
    };
    await steal('visitFriendForHelp');
    assert.equal(state.help.length, 1);
    assert.equal(limits.canGetExp(10007), stale);
    assert.equal(limits.getCanGetHelpExp(), true);
    assert.deepEqual(state.stats, []);
  }
});

test('a scheduled visit cannot enter for a previous actor or a different account', async () => {
  enable(true, true);
  for (const route of ['visitFriend', 'visitFriendForHelp', 'visitFriendForSteal']) {
    for (const [gid, id] of [[actor + 1, accountId], [actor, 'previous']]) {
      setup(82003, [10007, 10008], 1);
      const result = await visit[route]({ gid: state.host, name: 'test' }, {}, gid, id);
      assert.equal(result.entered, false);
      assert.deepEqual(state.calls, []);
    }
  }
});

test('an XP observation crossing the server day cannot stop the next day’s help', async t => {
  let ms = Date.parse('2026-09-21T23:59:59+08:00');
  t.mock.method(Date, 'now', () => ms);
  enable(false, true, true);
  for (const during of ['reply', 'wait']) {
    setup(82003, [10007]);
    state.lands = [growing(3, { dry_num: 1 })];
    limits.checkDailyReset();
    limits.setCanGetHelpExp(true);
    state.onCall = method => { if (during === 'reply' && method === 'WaterLand') ms += 86400000; };
    state.onWait = delay => { if (during === 'wait' && delay === 200) ms += 86400000; };
    await steal('visitFriendForHelp');
    assert.equal(state.help.length, 1);
    assert.equal(limits.getCanGetHelpExp(), true);
    assert.deepEqual(state.stats, [['helpWater', 1]]);
  }
});
