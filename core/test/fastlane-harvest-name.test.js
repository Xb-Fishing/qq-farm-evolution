const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 快车道偷菜 daily 记录写明实际果实（2026-10-04）：真实 fastLaneSteal 调用链
// （真实 stealHarvest → 真实 proto 编解码 → 真实 sumHarvestItemCount → 真实
// fastLaneDailyText），仅在上游传输（sendMsgAsync）与好友边界（重点/在线/
// 进门 API/daily 记录）注入可控模拟。断言：单一/混合果实与黄金· 变异按
// 权威 getPlantByFruitId 写实名；杂物 1028 不进数量与名称；回包缺 items 不
// 编造数量、不宣称偷到果实（只报处理块数，推送作物名至多作"观察作物"引用
// 并标注"到手果实未确认"）；每次只发 1 个原生 Harvest、零 Enter/CheckCanOperate。
// 好友 GID 全部为合成 ID。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fastlane-harvest-name-'));
process.env.FARM_DATA_DIR = DATA_DIR;

const state = {
  socket: {},
  actor: 123,
  harvestBodies: [],  // 每次原生 Harvest 请求解码后的 land_ids
  enters: 0,
  checks: 0,
  daily: [],          // recordEvent 捕获
  replyItems: null,   // 当前场景 HarvestReply.items
  replyLands: [],
  operations: [],
  successes: [],
  sales: 0,
  priorityGids: new Set(),
  online: true,
};

function mockModule(filename, exports) {
  return { id: filename, filename, loaded: true, exports };
}

const networkPath = require.resolve('../src/utils/network');
const dailyPath = require.resolve('../src/services/daily-events');
const warehousePath = require.resolve('../src/services/warehouse');
const watchPath = require.resolve('../src/services/fertilizer-watch');
const activityPath = require.resolve('../src/services/friend-activity');
const apiPath = require.resolve('../src/services/friend-api');

require.cache[networkPath] = mockModule(networkPath, {
  sendMsgAsync: async (serviceName, methodName, payload) => {
    assert.equal(serviceName, 'gamepb.plantpb.PlantService');
    if (methodName === 'Harvest') {
      const { types } = require('../src/utils/proto');
      state.harvestBodies.push(types.HarvestRequest.decode(payload).land_ids.map(Number));
      if (state.full) throw Object.assign(new Error('仓库已满，请及时清理'), { isServerBusinessError: true, serverErrorCode: 1003001 });
      return {
        body: types.HarvestReply.encode(types.HarvestReply.create({
          items: state.replyItems || [],
          land: state.replyLands,
        })).finish(),
      };
    }
    throw new Error(`合成场景不应出现 ${methodName} 请求`);
  },
  getWs: () => state.socket,
  isConnected: () => Boolean(state.socket),
  getUserState: () => ({ accountId: process.env.FARM_ACCOUNT_ID || 'fixture-account', gid: state.actor, level: 200, gold: 1000 }),
  getWsErrorState: () => null,
});
require.cache[dailyPath] = mockModule(dailyPath, {
  recordEvent: (accountId, level, event, message) => {
    state.daily.push({ accountId, level, event, message });
  },
});
require.cache[warehousePath] = mockModule(warehousePath, {
  sellAllFruits: async () => { state.sales++; },
});
require.cache[watchPath] = mockModule(watchPath, {
  inspectFriendLands: () => null,
  unwatchFriend: () => {},
  isPriorityGid: gid => state.priorityGids.has(Number(gid)),
});
require.cache[activityPath] = mockModule(activityPath, {
  isFriendOnlineRecently: () => state.online,
  noteEnterPresence: () => null,
  resolveFriendDisplayName: (_, name) => name,
});
require.cache[apiPath] = mockModule(apiPath, {
  enterFriendFarm: async () => { state.enters += 1; return {}; },
  leaveFriendFarm: async () => ({}),
  checkCanOperateRemote: async () => { state.checks += 1; return { can_operate: true }; },
  handleFriendEnterError: () => ({ handled: false }),
});

const utils = require('../src/utils/utils');
const stats = require('../src/services/stats');
const originalLog = utils.log;
const originalOperation = stats.recordOperation;
utils.log = (tag, msg, meta) => {
  if (meta?.mode === 'fast_lane' && meta.result === 'ok') state.successes.push({ msg, ...meta });
};
stats.recordOperation = (action, count) => state.operations.push([action, count]);
test.after(() => { utils.log = originalLog; stats.recordOperation = originalOperation; });

const DOGTAIL_FRUIT = 40516;      // 狗尾草果实
const GOLDEN_DOGTAIL_FRUIT = 1040516; // 黄金·狗尾草果实
const SCRAP = 1028;               // 萌宠元气糕（杂物）
const DOGTAIL_PLANT = 1020516;
const UNKNOWN_PLANT = 999999999;

function ripeLand(landId, plantId = DOGTAIL_PLANT) {
  const matureAt = Math.floor(Date.now() / 1000) - 10;
  return { id: landId, plant: { id: plantId, season: 1, phases: [{ phase: 5, begin_time: matureAt - 60 }, { phase: 6, begin_time: matureAt }] } };
}

async function loadServices() {
  await require('../src/utils/proto').loadProto();
  return require('../src/services/friend-visit');
}

async function runFastLane(gid, lands) {
  state.priorityGids.add(gid);
  const { fastLaneSteal } = await loadServices();
  const before = state.daily.length;
  fastLaneSteal(gid, lands);
  const deadline = Date.now() + 5_000;
  while (state.daily.length <= before && Date.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(state.daily.length > before, '快车道 daily 记录未产生');
  return state.daily[state.daily.length - 1];
}

test('单一果实：daily 写实名+数量，原生 Harvest 恰一次，零 Enter/Check', async () => {
  state.replyItems = [{ id: DOGTAIL_FRUIT, count: 24 }, { id: SCRAP, count: 2 }];
  const record = await runFastLane(987654321, [ripeLand(3), ripeLand(7)]);

  assert.equal(record.event, 'steal');
  assert.equal(record.message, '快车道偷取 狗尾草×24（2 块地，推送直达）');
  assert.deepEqual(state.harvestBodies, [[3, 7]]);
  assert.equal(state.enters, 0);
  assert.equal(state.checks, 0);
});

test('混合果实与黄金· 变异：全部按权威映射写全名', async () => {
  state.replyItems = [
    { id: DOGTAIL_FRUIT, count: 24 },
    { id: GOLDEN_DOGTAIL_FRUIT, count: 10 },
    { id: SCRAP, count: 5 },
  ];
  const record = await runFastLane(987654322, [ripeLand(1), ripeLand(2)]);

  assert.equal(record.message, '快车道偷取 狗尾草×24，黄金·狗尾草×10（2 块地，推送直达）');
});

test('只有杂物/回包缺 items：不宣称偷到果实，只如实报处理块数', async () => {
  // items 里只有杂物：数量与名称都不计；推送作物名只作"观察作物"引用，
  // 明确"到手果实未确认"，不再写"偷取 狗尾草N块地"暗示已得手。
  state.replyItems = [{ id: SCRAP, count: 3 }];
  let record = await runFastLane(987654323, [ripeLand(4)]);
  assert.equal(record.message, '快车道已处理 1 块地（推送直达，观察作物：狗尾草，到手果实未确认）');

  // 回包完全没有 items：同样回退推送名，措辞一致。
  state.replyItems = [];
  state.daily = [];
  record = await runFastLane(987654324, [ripeLand(5), ripeLand(6)]);
  assert.equal(record.message, '快车道已处理 2 块地（推送直达，观察作物：狗尾草，到手果实未确认）');

  // 推送地块作物也未知：只报块数与未确认，不提作物名。
  state.replyItems = [];
  state.daily = [];
  record = await runFastLane(987654325, [ripeLand(8, UNKNOWN_PLANT)]);
  assert.equal(record.message, '快车道已处理 1 块地（推送直达，到手果实未确认）');
});

test('未确认的推送回包只记处理经过，不计成功、不卖果、不写采摘去重', async t => {
  t.after(() => { state.replyLands = []; state.replyItems = []; });
  const { fastLaneRipeLandIdsForTests: available } = await loadServices();
  let host = 987654600;
  const confirmed = { id: 2, plant: { id: DOGTAIL_PLANT, stealers: [state.actor] } };
  const fruit = [{ id: DOGTAIL_FRUIT, count: 6 }];
  for (const [items, rows] of [
    [[], []],
    [[{ id: SCRAP, count: 1 }], []],
    [fruit, [{ ...confirmed, id: 9 }]],
    [fruit, [{ id: 2, plant: { ...confirmed.plant, season: 2 } }]],
    [fruit, [confirmed, { id: 2 }]],
    [fruit, [{ id: 2, plant: { ...confirmed.plant, phases: [{ begin_time: 7 }] } }]],
    [fruit, [{ id: 2, plant: { id: DOGTAIL_PLANT, stealable: false, stealers: [999] } }]],
  ]) {
    const lands = [ripeLand(2)];
    const before = [state.operations.length, state.sales, state.successes.length];
    state.replyLands = rows;
    state.replyItems = items;
    const event = await runFastLane(++host, lands);
    assert.match(event.message, /到手果实未确认/);
    assert.deepEqual([state.operations.length, state.sales, state.successes.length], before);
    assert.deepEqual(available(lands, host, state.actor), [2]);
  }
});

test('推送只认可已确认地块，多地只有果实时按数量记账且不标记任一地块', async t => {
  t.after(() => { state.replyLands = []; state.replyItems = []; });
  const { fastLaneRipeLandIdsForTests: available } = await loadServices();
  const lands = [ripeLand(1), ripeLand(2)];
  const start = state.sales;
  state.replyItems = [];
  // The compressed reply omits season but does provide the same first-phase timestamp.
  state.replyLands = [{ id: 2, plant: { id: DOGTAIL_PLANT, phases: lands[1].plant.phases, stealers: [state.actor] } }];
  const event = await runFastLane(987654620, lands);
  assert.match(event.message, /已处理 1 块地/);
  assert.deepEqual(state.operations.at(-1), ['steal', 1]);
  assert.deepEqual(state.successes.at(-1).actions, ['偷1']);
  assert.deepEqual(available(lands, 987654620, state.actor), [1]);
  state.replyLands = [];
  state.replyItems = [{ id: DOGTAIL_FRUIT, count: 7 }];
  await runFastLane(987654621, lands);
  assert.deepEqual(state.operations.at(-1), ['steal', 7]);
  assert.match(state.successes.at(-1).msg, /7 个/);
  assert.deepEqual(available(lands, 987654621, state.actor), [1, 2]);
  assert.equal(state.sales, start + 2);
});

test('黑布林同时遵守好友禁采、到账去重和推送筛选，普通地块仍可采摘', async t => {
  const { fastLaneRipeLandIdsForTests: ripe } = await loadServices();
  const { analyzeFriendLands } = require('../src/services/friend-land-analyzer');
  const store = require('../src/models/store');
  const accountId = 'black-plum-friend';
  const old = process.env.FARM_ACCOUNT_ID;
  process.env.FARM_ACCOUNT_ID = accountId;
  t.after(() => {
    if (old === undefined) delete process.env.FARM_ACCOUNT_ID; else process.env.FARM_ACCOUNT_ID = old;
  });
  const host = 987654326;
  const land = (id, crop) => {
    const row = ripeLand(id, crop);
    row.plant.stealable = true;
    row.plant.phases.shift();
    return row;
  };
  const plots = [land(1, 1020017), land(2, 20017), land(3, DOGTAIL_PLANT), land(4, 1020017)];
  plots[3].plant.stealers = [state.actor];
  const configure = plantBlacklist => store.applyConfigSnapshot({ plantBlacklist }, { accountId, persist: false });
  const ordinary = () => analyzeFriendLands(plots, state.actor, '', {
    plantBlacklist: store.getPlantBlacklist(accountId), automaticSteal: true, accountId, hostGid: host,
  });
  configure([20017]);
  assert.deepEqual(ordinary().stealable, [3]);
  assert.deepEqual(ripe(plots, host, state.actor), [3]);
  configure([]);
  assert.deepEqual(ordinary().stealable, [1, 2, 3]);
  assert.deepEqual(ripe(plots, host, state.actor), [1, 2, 3]);
  assert.equal(ordinary().stealableInfo[0].name, '黑布林');
  state.replyItems = [{ id: 40017, count: 5 }];
  const record = await runFastLane(host, plots);
  assert.deepEqual(state.harvestBodies.at(-1), [1, 2, 3]);
  assert.match(record.message, /黑布林×5/);
});

test('推送排除明确拒绝、重复、枯死和副地，保留独立的成熟主地', async () => {
  const { fastLaneRipeLandIdsForTests: ripe } = await loadServices();
  const rows = [1, 2, 3, 4, 4, 5, 6].map(id => ripeLand(id));
  rows[0].plant.stealable = false;
  rows[1].plant.phases.at(-1).phase = 7;
  rows[2].master_land_id = 5;
  rows[5].slave_land_ids = [3, 7, 8];
  rows[6].plant.phases.at(-1).phase = 5;
  assert.deepEqual(ripe(rows, 987654327, state.actor), [5]);
});

test('排队及实际发送前检查好友和作物黑名单、账号、连接、重点资格与开关', async t => {
  const { fastLaneSteal } = await loadServices();
  const store = require('../src/models/store');
  const accountId = 'plum-guard';
  const old = process.env.FARM_ACCOUNT_ID;
  process.env.FARM_ACCOUNT_ID = accountId;
  const configure = patch => store.applyConfigSnapshot({ plantBlacklist: [], friendBlacklist: [],
    automation: { friend: true, friend_steal: true }, ...patch }, { accountId, persist: false });
  t.after(() => {
    if (old === undefined) delete process.env.FARM_ACCOUNT_ID; else process.env.FARM_ACCOUNT_ID = old;
    state.actor = 123;
    state.online = true;
  });
  let host = 987654400;
  const start = state.harvestBodies.length;
  for (const change of [
    () => configure({ plantBlacklist: [20017] }),
    () => configure({ friendBlacklist: [host] }),
    () => configure({ automation: { friend: false, friend_steal: true } }),
    () => configure({ automation: { friend: true, friend_steal: false } }),
    () => { state.socket = {}; },
    () => { state.actor++; },
    () => { state.priorityGids.delete(host); },
    () => { state.online = false; },
  ]) {
    state.online = true;
    state.priorityGids.add(++host);
    configure({});
    fastLaneSteal(host, [ripeLand(1, 1020017)]);
    change();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.harvestBodies.length, start);
  }
  state.online = true;
  state.priorityGids.add(++host);
  configure({ friendBlacklist: [host] });
  await fastLaneSteal(host, [ripeLand(1, 1020017)]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.harvestBodies.length, start);
  configure({});
  await runFastLane(host, [ripeLand(1, 1020017)]);
  assert.equal(state.harvestBodies.length, start + 1);
});

test('新推送只撤销已清空、已换茬或失去资格的排队目标，未变化的地块只发一次', async () => {
  const { fastLaneSteal } = await loadServices();
  const host = 987654550;
  const first = [1, 2, 3, 4, 5].map(id => ripeLand(id, 1020017));
  const second = structuredClone(first.slice(0, 4));
  second[0].plant = null;
  second[1].plant.season++;
  second[2].plant.stealable = false;
  state.priorityGids.add(host);
  const start = state.harvestBodies.length;
  fastLaneSteal(host, first);
  fastLaneSteal(host, second);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state.harvestBodies.slice(start), [[4, 5]]);
});

test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

test('ordinary visits and maturity pushes skip only this actor and crop season, including a partial receipt', async () => {
  const { fastLaneRipeLandIdsForTests } = await loadServices();
  const { analyzeFriendLands } = require('../src/services/friend-land-analyzer');
  const { rememberHarvest } = require('../src/services/friend-harvest-evidence');
  const sec = require('../src/utils/utils').getServerTimeSec() - 2;
  const actor = 123, host = 81009;
  const lands = [1, 2, 3].map(id => ({ id, plant: { id: DOGTAIL_PLANT, stealable: true, season: 1,
    stealers: id === 1 ? ['123'] : ['456'], phases: [{ phase: 6, begin_time: sec }] } }));
  const check = ids => {
    assert.deepEqual(analyzeFriendLands(lands, actor, '', { hostGid: host }).stealable, ids);
    assert.deepEqual(fastLaneRipeLandIdsForTests(lands, host, actor), ids);
  };
  check([2, 3]);
  assert.equal(rememberHarvest({}, [2, 3], lands, actor, host, 4), 0);
  assert.equal(rememberHarvest({ land: [{ id: 2, plant: { stealers: [actor] } }] }, [2, 3], lands, actor, host, 4), 1);
  check([3]);
  lands[1].plant.season++;
  check([2, 3]);
});

test('20 minute setting gates ordinary and push harvests at the boundary', async t => {
  const id = 'delay-fixture';
  t.mock.method(Date, 'now', () => 1800000000000);
  const originalId = process.env.FARM_ACCOUNT_ID;
  process.env.FARM_ACCOUNT_ID = id;
  t.after(() => { if (originalId === undefined) delete process.env.FARM_ACCOUNT_ID; else process.env.FARM_ACCOUNT_ID = originalId; });
  const store = require('../src/models/store');
  store.applyConfigSnapshot({ stealDelaySeconds: 1200 }, { accountId: id });
  assert.equal(store.getStealDelaySeconds(id), 1200);
  const { fastLaneRipeLandIdsForTests } = await loadServices();
  const { analyzeFriendLands } = require('../src/services/friend-land-analyzer');
  const sec = require('../src/utils/utils').getServerTimeSec();
  const lands = [1199, 1200, 1201].map((age, i) => ({
    id: i + 1, plant: { id: DOGTAIL_PLANT, stealable: true, phases: [{ phase: 6, begin_time: sec - age }] },
  }));
  assert.deepEqual(fastLaneRipeLandIdsForTests(lands), [2, 3]);
  const analysis = analyzeFriendLands(lands, 123, '', { automaticSteal: true, accountId: id });
  assert.deepEqual(analysis.stealable, [2, 3]);
  assert.equal(analysis.nextStealAt, Date.now() + 1000);
  store.applyConfigSnapshot({ stealDelaySeconds: 0 }, { accountId: id });
  assert.deepEqual(fastLaneRipeLandIdsForTests(lands), [1, 2, 3]);
});


test('仓满暂停同一采摘者收到的其他成熟推送，换号后不会继承', async t => {
  const { fastLaneSteal } = await loadServices();
  const actor = state.actor;
  const before = state.harvestBodies.length;
  const daily = state.daily.length;
  t.after(() => { state.full = false; state.actor = actor; });
  state.full = true;
  state.replyItems = [{ id: DOGTAIL_FRUIT, count: 5 }];
  async function push(host) {
    state.priorityGids.add(host);
    await fastLaneSteal(host, [ripeLand(9)]);
    await new Promise(resolve => setImmediate(resolve));
  }
  await push(987654631);
  assert.equal(state.harvestBodies.length, before + 1);
  state.full = false;
  await push(987654632);
  assert.equal(state.harvestBodies.length, before + 1);
  assert.equal(state.daily.length, daily);
  state.actor++;
  await push(987654633);
  assert.equal(state.harvestBodies.length, before + 2);
  assert.equal(state.daily.length, daily + 1);
});
