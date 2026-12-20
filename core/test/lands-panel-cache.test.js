const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const priorDataDir = process.env.FARM_DATA_DIR;
const temporaryRoot = fs.realpathSync(os.tmpdir());
const sourceRoot = fs.realpathSync(path.resolve(__dirname, '../..'));
assert.ok(temporaryRoot !== sourceRoot && !temporaryRoot.startsWith(sourceRoot + path.sep));
const prefix = path.resolve(temporaryRoot, 'farm-lands-panel-cache-');
assert.equal(path.dirname(prefix), temporaryRoot);
const fixtureDataDir = fs.mkdtempSync(prefix);
process.env.FARM_DATA_DIR = fixtureDataDir;
const protectedFiles = [__filename, require.resolve('../src/services/farm-land-analyzer')];
const fingerprints = () => protectedFiles.map(file => [fs.statSync(file).mode,
  crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
const initialFingerprints = fingerprints();
test.after(() => {
  try { assert.deepEqual(fingerprints(), initialFingerprints); }
  finally {
    if (priorDataDir === undefined) delete process.env.FARM_DATA_DIR;
    else process.env.FARM_DATA_DIR = priorDataDir;
    assert.equal(path.dirname(fixtureDataDir), temporaryRoot);
    fs.rmSync(fixtureDataDir, { recursive: true, force: true });
  }
});

// 面板土地读取缓存（2026-09-13 安全巡检）：FarmPanel 60s 固定轮询
// /api/lands 此前每次直发 AllLands。现在面板 RPC 'getLands' 走 60s 缓存 +
// 在途合并；面板触发的农场操作（doFarmOp/removePlant/removeAllPlants）后失效。
// 农场 tick 与 removeAllPlants 决策仍用无缓存新鲜读取。

function mockModule(filename, exports) {
  return { id: filename, filename, loaded: true, exports, paths: [] };
}

function loadLandsFixture(getAllLands) {
  const servicePath = require.resolve('../src/services/farm-land-analyzer');
  const configPath = require.resolve('../src/config/config');
  const gameConfigPath = require.resolve('../src/config/gameConfig');
  const utilsPath = require.resolve('../src/utils/utils');
  const farmApiPath = require.resolve('../src/services/farm-api');
  const paths = [servicePath, configPath, gameConfigPath, utilsPath, farmApiPath];
  const previous = new Map(paths.map(file => [file, require.cache[file]]));

  require.cache[configPath] = mockModule(configPath, {
    PlantPhase: { UNKNOWN: 0, SEED: 1, MATURE: 6, DEAD: 7 },
    PHASE_NAMES: [],
  });
  require.cache[gameConfigPath] = mockModule(gameConfigPath, {
    getPlantName: () => '',
    getKnownPlantName: () => '',
    getItemById: () => null,
    getPlantExp: () => 0,
    getPlantByIdOrSeedId: () => null,
    getPlantGrowTime: () => 0,
    getPlantGrowPhases: () => [],
    getSeedImageBySeedId: () => '',
    isSeedItem: () => false,
    getMutantDisplayPlantId: () => 0,
    getMutantPlantImageByPhase: () => '',
    getMutantEffectsByIds: () => [],
  });
  require.cache[utilsPath] = mockModule(utilsPath, {
    toNum: value => Number(value) || 0,
    toTimeSec: value => Number(value) || 0,
    getServerTimeSec: () => 1000,
    logWarn: () => {},
  });
  require.cache[farmApiPath] = mockModule(farmApiPath, { getAllLands });
  delete require.cache[servicePath];

  return {
    service: require(servicePath),
    restore() {
      for (const file of paths) {
        if (previous.get(file)) require.cache[file] = previous.get(file);
        else delete require.cache[file];
      }
    },
  };
}

function landReply(lands) {
  return { lands };
}

test('面板土地读取合并并发并复用 60 秒本地缓存', async () => {
  let upstreamCalls = 0;
  let finishRequest;
  const fixture = loadLandsFixture(() => {
    upstreamCalls += 1;
    return new Promise(resolve => { finishRequest = resolve; });
  });

  try {
    const first = fixture.service.getLandsDetailForPanel();
    const concurrent = fixture.service.getLandsDetailForPanel();
    assert.equal(upstreamCalls, 1);
    finishRequest(landReply([{ id: 1, unlocked: false, level: 1 }]));

    const [left, right] = await Promise.all([first, concurrent]);
    assert.equal(left.lands.length, 1);
    assert.equal(left.lands[0].status, 'locked');
    assert.deepEqual(right, left);

    // 缓存命中：后续面板读取不再穿透上游
    assert.deepEqual(await fixture.service.getLandsDetailForPanel(), left);
    assert.equal(upstreamCalls, 1);
  } finally {
    fixture.restore();
  }
});

test('场景恢复中暂缓读取土地，恢复后立即返回真实土地', async () => {
  let paused = true;
  const fixture = loadLandsFixture(async () => {
    if (paused) throw Object.assign(new Error('deferred'), { code: 'RANCH_SCENE_RECOVERING' });
    return landReply([{ id: 1, unlocked: false, level: 1 }]);
  });
  try {
    await assert.rejects(fixture.service.getLandsDetailForPanel(), { code: 'RANCH_SCENE_RECOVERING' });
    paused = false;
    assert.equal((await fixture.service.getLandsDetailForPanel()).lands[0].id, 1);
  } finally {
    fixture.restore();
  }
});

test('面板操作失效后重新读取，内部 getLandsDetail 仍新鲜', async () => {
  let upstreamCalls = 0;
  const replies = [
    landReply([{ id: 1, unlocked: false, level: 1 }]),
    landReply([{ id: 2, unlocked: true, level: 1 }]),
  ];
  const fixture = loadLandsFixture(async () => {
    upstreamCalls += 1;
    return replies.shift();
  });

  try {
    const before = await fixture.service.getLandsDetailForPanel();
    assert.equal(before.lands[0].id, 1);

    fixture.service.invalidatePanelLandsCache();

    const after = await fixture.service.getLandsDetailForPanel();
    assert.equal(after.lands[0].id, 2);
    assert.equal(after.lands[0].status, 'empty');
    assert.equal(upstreamCalls, 2);

    // removeAllPlants 等内部决策路径不走缓存
    const fresh = await fixture.service.getLandsDetail();
    assert.deepEqual(fresh, { lands: [], summary: {} });
    assert.equal(upstreamCalls, 3);
  } finally {
    fixture.restore();
  }
});

test('真实土地DTO透传绝对成熟时刻，60秒缓存不重新锚定旧倒计时', async () => {
  let upstreamCalls = 0;
  const fixture = loadLandsFixture(async () => {
    upstreamCalls++;
    return landReply([{ id: 1, unlocked: true, level: 1, plant: { id: 1020001,
      phases: [{ phase: 1, begin_time: 900 }, { phase: 6, begin_time: 1200 }] } }]);
  });
  const originalNow = Date.now;
  try {
    const first = await fixture.service.getLandsDetailForPanel();
    assert.equal(first.lands[0].matureAtSec, 1200);
    assert.equal(first.lands[0].matureInSec, 200);
    const before = Date.now(); Date.now = () => before + 30000;
    const cached = await fixture.service.getLandsDetailForPanel();
    assert.equal(upstreamCalls, 1, '不为批次额外触发上游读取');
    assert.equal(cached.lands[0].matureAtSec, 1200, '绝对截止随缓存保持原值');
    assert.equal(cached.lands[0].matureInSec, 200, '旧相对值不会被误当新的绝对截止');
  } finally { Date.now = originalNow; fixture.restore(); }
});

test('两季作物连收后面板立即展示新一季和补种时间，不增加读地，迟到回包不覆盖', async () => {
  let reads = 0, oldRead;
  const planted = (id, due) => ({ id, unlocked: true, level: 1, plant: { id: 1020001,
    phases: [{ phase: 1, begin_time: 900 }, { phase: 6, begin_time: due }] } });
  const before = landReply([planted(1, 1200), planted(2, 1201)]);
  const fixture = loadLandsFixture(async () => {
    reads++;
    if (reads === 1) return before;
    return new Promise(resolve => { oldRead = resolve; });
  });
  try {
    const s = fixture.service;
    const read = () => s.getLandsDetailForPanel();
    assert.deepEqual((await read()).lands.map(x => x.matureAtSec), [1200, 1201]);
    s.invalidatePanelLandsCache();
    const stale = read();
    const harvest = s.capturePanelUpdate([1, 2]);
    assert.equal(harvest(landReply([planted(1, 1800), { id: 2, unlocked: true, level: 1 }])), true);
    const harvestAt = s.getPanelHarvestAt();
    assert.ok(Number.isSafeInteger(harvestAt) && harvestAt > 0);
    assert.equal((await read()).harvestUpdatedAt, harvestAt);
    assert.equal((await read()).lands[1].status, 'empty');
    s.invalidatePanelLandsCache();
    assert.equal(s.getPanelHarvestAt(), 0);
    const replant = s.capturePanelUpdate(new Set([1, 2]));
    assert.equal(replant(landReply([planted(1, 1800), planted(2, 2401)])), true);
    assert.ok(s.getPanelHarvestAt() > harvestAt);
    assert.equal((await s.getLandsDetailForPanel({ cachedOnly: true })).harvestUpdatedAt, s.getPanelHarvestAt());
    oldRead(before);
    assert.deepEqual((await stale).lands.map(x => x.matureAtSec), [1800, 2401]);
    assert.deepEqual((await read()).lands.map(x => x.matureAtSec), [1800, 2401]);
    assert.equal(reads, 2);
    assert.equal(replant(before), false);
  } finally { fixture.restore(); }
});

test('不完整、重复、非法或跨推送的种植快照不能替换全量土地', async () => {
  const one = { id: 1, unlocked: true, level: 1 };
  const two = { id: 2, unlocked: true, level: 1 };
  const fixture = loadLandsFixture(async () => landReply([one, two]));
  try {
    const s = fixture.service;
    const panel = await s.getLandsDetailForPanel();
    const commit = s.capturePanelUpdate([1]);
    for (const lands of [[one], [one, one, two], [one, two, { id: 0 }], [one, two, null], []]) {
      assert.equal(commit(landReply(lands)), false);
      assert.deepEqual(await s.getLandsDetailForPanel(), panel);
    }
    s.invalidatePanelLandsCache();
    assert.equal(commit(landReply([one, two])), false);
    const afterClear = s.capturePanelUpdate([1]);
    assert.equal(afterClear(landReply([one])), false, '清除旧缓存后也不接受单个地块的推送');
    assert.equal(afterClear(landReply([one, two])), true);
  } finally { fixture.restore(); }
});

test('成熟回读只查面板快照，缺失、正在读地、过期与失效时均不触发新请求', async () => {
  let calls = 0, done;
  const originalNow = Date.now;
  const fixture = loadLandsFixture(() => { calls++; return new Promise(resolve => { done = resolve; }); });
  try {
    const s = fixture.service;
    const peek = () => s.getLandsDetailForPanel({ cachedOnly: true });
    assert.equal(await peek(), null);
    assert.equal(calls, 0);
    const loading = s.getLandsDetailForPanel();
    assert.equal(await peek(), null);
    done(landReply([{ id: 1, unlocked: true, level: 1 }]));
    assert.deepEqual(await loading, await peek());
    assert.equal((await peek()).serverTimeSec, 1000);
    const now = Date.now(); Date.now = () => now + 60001;
    assert.equal(await peek(), null);
    s.invalidatePanelLandsCache();
    assert.equal(await peek(), null);
    assert.equal(calls, 1);
  } finally { Date.now = originalNow; fixture.restore(); }
});

test('成熟快照使用原账号权限，查不到缓存时不自动改成在线读地', async () => {
  const { registerAdminFarmResourceRoutes } = require('../src/controllers/admin-farm-resource-routes');
  const calls = [];
  let handler;
  registerAdminFarmResourceRoutes({
    app: { get(path, fn) { if (path === '/api/lands') handler = fn; }, post() {} },
    provider: { getLands: async (...args) => { calls.push(args); return null; } },
    getAccountIdFromRequest: req => req.accountId,
    canAccessAccount: (_, id) => id === 'active',
    sendProviderError: assert.fail,
  });
  const invoke = async (id, query) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; } };
    await handler({ accountId: id, query }, res);
    return [res.statusCode, res.data];
  };
  assert.equal((await invoke('other', { cachedOnly: '1' }))[0], 403);
  assert.equal((await invoke('', { cachedOnly: '1' }))[0], 400);
  assert.equal(calls.length, 0);
  assert.deepEqual(await invoke('active', { cachedOnly: '1' }), [200, { ok: true, data: null }]);
  await invoke('active');
  assert.deepEqual(calls, [['active', true], ['active']]);
});

test('24 格含一株四格作物，收获换季、拆分和再次合并均可直接刷新 21 张主地卡', async () => {
  const cell = id => ({ id, unlocked: true, level: 1 });
  const plant = at => ({ id: 1020001, phases: [{ phase: 1, begin_time: 900 }, { phase: 6, begin_time: at }] });
  const single = Array.from({ length: 24 }, (_, i) => ({ ...cell(i + 1), plant: plant(1300) }));
  const merged = single.map(x => x.id === 1 ? { ...x, slave_land_ids: [2, 7, 8] }
    : [2, 7, 8].includes(x.id) ? { ...cell(x.id), master_land_id: 1 } : x);
  let calls = 0;
  const fixture = loadLandsFixture(async () => { calls++; return landReply(merged); });
  try {
    const s = fixture.service;
    const peek = () => s.getLandsDetailForPanel({ cachedOnly: true });
    assert.equal((await s.getLandsDetailForPanel()).lands.length, 21);
    s.invalidatePanelLandsCache();
    const next = s.capturePanelUpdate([3, 4]);
    const fresh = merged.map(x => [3, 4].includes(x.id) ? { ...x, plant: plant(2300) } : x);
    assert.equal(next(landReply(fresh)), true);
    const current = await peek();
    assert.deepEqual(current.lands.find(x => x.id === 1).occupiedLandIds, [1, 2, 7, 8]);
    assert.equal(current.lands.find(x => x.id === 3).matureAtSec, 2300);
    assert.equal(current.summary.growing, 21);
    s.invalidatePanelLandsCache();
    const split = s.capturePanelUpdate([1]);
    assert.equal(split(landReply(single.filter(x => x.id !== 8))), false);
    assert.equal(split(landReply(single)), true);
    assert.equal((await peek()).lands.length, 24);
    const replant = s.capturePanelUpdate([1, 2, 7, 8]);
    assert.equal(replant(landReply(merged.filter(x => !x.master_land_id))), true);
    assert.equal((await peek()).lands.length, 21);
    assert.equal(calls, 1);
  } finally { fixture.restore(); }
});

test('占地数量相同但主从地冲突、重叠、缺格或部分附属地缺失时保持原图', async () => {
  const plant = { id: 1020001, phases: [{ phase: 1, begin_time: 900 }, { phase: 6, begin_time: 1500 }] };
  const plain = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, unlocked: true, level: 1 }));
  const fixture = loadLandsFixture(async () => landReply(plain));
  try {
    const s = fixture.service;
    const base = await s.getLandsDetailForPanel();
    const commit = s.capturePanelUpdate([5]);
    const main = { ...plain[0], plant, slave_land_ids: [2, 3, 4] };
    const sibling = { ...plain[4], plant, slave_land_ids: [2, 3, 4] };
    for (const items of [
      [main, ...plain.slice(2)],
      [main, { ...plain[1], master_land_id: 5 }, ...plain.slice(2)],
      [{ ...main, slave_land_ids: [2, 2, 3] }, ...plain.slice(1)],
      [main, ...plain.slice(1, 4), sibling],
      [{ ...main, slave_land_ids: [2, 3, 6] }, ...plain.slice(1)],
      [{ ...plain[0], master_land_id: 99 }, ...plain.slice(1)],
    ]) {
      assert.equal(commit(landReply(items)), false);
      assert.equal(s.getPanelHarvestAt(), 0);
      assert.deepEqual(await s.getLandsDetailForPanel({ cachedOnly: true }), base);
    }
    assert.equal(commit(landReply([main, ...plain.slice(1)])), true);
  } finally { fixture.restore(); }
});

test('补种时间只随已验收的全图发布，过期、普通刷新和无效缓存不再广播', async () => {
  let reads = 0;
  const row = { id: 1, unlocked: true, level: 1 };
  const fixture = loadLandsFixture(async () => { reads++; return landReply([row]); });
  const original = Date.now;
  let now = original();
  Date.now = () => now;
  try {
    const s = fixture.service;
    await s.getLandsDetailForPanel();
    assert.equal(s.getPanelHarvestAt(), 0);
    assert.equal(s.capturePanelUpdate([1])(landReply([row])), true);
    const first = s.getPanelHarvestAt();
    assert.equal(first, now);
    assert.equal(s.capturePanelUpdate([1])(landReply([row])), true);
    assert.equal(s.getPanelHarvestAt(), first + 1);
    now += 60000;
    assert.equal(s.getPanelHarvestAt(), 0);
    assert.equal(await s.getLandsDetailForPanel({ cachedOnly: true }), null);
    assert.equal(reads, 1);
    assert.equal((await s.getLandsDetailForPanel()).harvestUpdatedAt, undefined);
    assert.equal(s.getPanelHarvestAt(), 0);
    assert.equal(reads, 2);
  } finally { Date.now = original; fixture.restore(); }
});
