'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const originalDataDir = process.env.FARM_DATA_DIR;
const fixtureRoot = fs.realpathSync(os.tmpdir());
const repoRoot = fs.realpathSync(path.resolve(__dirname, '..', '..'));
assert.ok(fixtureRoot !== repoRoot && !fixtureRoot.startsWith(repoRoot + path.sep));
const fixturePrefix = path.resolve(fixtureRoot, 'bag-seed-skip-');
assert.equal(path.dirname(fixturePrefix), fixtureRoot);
const fixtureDataDir = fs.mkdtempSync(fixturePrefix);
process.env.FARM_DATA_DIR = fixtureDataDir;
test.after(() => {
  if (originalDataDir === undefined) delete process.env.FARM_DATA_DIR;
  else process.env.FARM_DATA_DIR = originalDataDir;
  fs.rmSync(fixtureDataDir, { recursive: true, force: true });
});

function mockModule(filename, exports) {
  return { id: filename, filename, loaded: true, exports };
}

test('skipped bag seeds are not planted and never trigger a shop fallback', async () => {
  const servicePath = require.resolve('../src/services/planting-service');
  const warehousePath = require.resolve('../src/services/warehouse');
  const storePath = require.resolve('../src/models/store');
  const behaviorPath = require.resolve('../src/utils/behavior');
  const utilsPath = require.resolve('../src/utils/utils');
  const networkPath = require.resolve('../src/utils/network');
  const farmApiPath = require.resolve('../src/services/farm-api');
  const landAnalyzerPath = require.resolve('../src/services/farm-land-analyzer');
  const farmFertilizerPath = require.resolve('../src/services/farm-fertilizer');
  const analyticsPath = require.resolve('../src/services/analytics');
  const protoPath = require.resolve('../src/utils/proto');
  const paths = [warehousePath, storePath, behaviorPath, utilsPath, networkPath,
    farmApiPath, landAnalyzerPath, farmFertilizerPath, analyticsPath, protoPath];
  const previous = new Map(paths.map(file => [file, require.cache[file]]));
  const plantCalls = [];
  const logs = [];
  let skipIds = [20001];
  let plantSize = 1;

  require.cache[warehousePath] = mockModule(warehousePath, {
    getBagSeeds: async () => [
      { seedId: 20001, name: '草莓种子', count: 2, requiredLevel: 1, plantSize, image: '' },
      { seedId: 20002, name: '白萝卜种子', count: 1, requiredLevel: 1, plantSize, image: '' },
    ],
  });
  require.cache[storePath] = mockModule(storePath, {
    getBagSeedSkip: () => [...skipIds],
    getShopWhenBagSeedsSkipped: () => false,
    getBagSeedPriority: () => [],
    getPlantOrderRandom: () => false,
    getPlantDelaySeconds: () => 0,
    getPrioritize2x2Crops: () => false,
  });
  require.cache[behaviorPath] = mockModule(behaviorPath, {
    shuffleInPlace: () => {},
    pauseSeconds: async () => {},
  });
  require.cache[utilsPath] = mockModule(utilsPath, {
    toNum: value => Number(value) || 0,
    toLong: value => value,
    toTimeSec: () => 0,
    getServerTimeSec: () => 0,
    log: (tag, message, meta) => logs.push({ message, meta }),
    logWarn: () => {},
  });
  require.cache[networkPath] = mockModule(networkPath, {
    sendMsgAsync: async (_service, _method, item) => {
      plantCalls.push(Date.now());
      const plant = require('../src/config/gameConfig').getPlantBySeedId(Number(item.seed_id));
      return { body: { land: [{ id: item.land_ids[0], plant: { id: plant.id } }] } };
    },
    getUserState: () => ({ level: 100 }),
    getWsErrorState: () => ({}),
  });
  require.cache[farmApiPath] = mockModule(farmApiPath, {
    getShopInfo: async () => { throw new Error('shop must not be read'); },
    buyGoods: async () => { throw new Error('shop must not be bought'); },
    getSeedShopId: async () => 1,
    removePlant: async () => ({}),
  });
  require.cache[landAnalyzerPath] = mockModule(landAnalyzerPath, {
    buildLandMap: () => new Map(),
    getDisplayLandContext: land => ({ masterLandId: land.id, occupiedLandIds: [land.id] }),
  });
  require.cache[farmFertilizerPath] = mockModule(farmFertilizerPath, {
    runFertilizerByConfig: async () => ({}),
  });
  require.cache[analyticsPath] = mockModule(analyticsPath, {
    getPlantRankings: () => [],
  });
  require.cache[protoPath] = mockModule(protoPath, {
    types: {
      PlantRequest: {
        create: value => value,
        encode: request => ({ finish: () => request.items[0] }),
      },
      PlantReply: { decode: body => body },
    },
  });

  delete require.cache[servicePath];
  try {
    const service = require('../src/services/planting-service');

    const partial = await service.plantFromBagSeeds([1, 2], 'account-skip');
    assert.equal(plantCalls.length, 1, 'only the seed outside the skip list is planted');
    assert.equal(partial.totalPlanted, 1);
    const skipLog = logs.find(entry => entry.meta && entry.meta.result === 'skip_configured');
    assert.ok(skipLog, 'skipped seeds are reported in the planting log');
    assert.deepEqual(skipLog.meta.seedIds, [20001]);

    skipIds = [20001, 20002];
    plantCalls.length = 0;
    const allSkipped = await service.plantFromBagSeeds([3, 4], 'account-skip');
    assert.equal(plantCalls.length, 0, 'no skipped seed is planted');
    assert.equal(allSkipped.totalPlanted, 0);
    assert.equal(allSkipped.fallbackAllowed, false, 'skipping never redirects to the seed shop');
    assert.ok(logs.some(entry => entry.meta && entry.meta.result === 'skip_all'));
    plantSize = 2;
    const skippedFourPlot = await service.plantFromBagSeeds([3, 4], 'account-skip');
    assert.equal(skippedFourPlot.fallbackAllowed, false);
    assert.equal(plantCalls.length, 0);
  } finally {
    delete require.cache[servicePath];
    for (const [file, entry] of previous) {
      if (entry === undefined) delete require.cache[file];
      else require.cache[file] = entry;
    }
  }
});

test('legacy accounts default to shop fallback and a saved opt-out and fallback strategy survive snapshots', () => {
  const id = 'fixture-seed-fallback-policy';
  const legacy = { plantingStrategy: 'bag_priority', bagSeedSkip: [20533], bagSeedPriority: [20002], bagSeedFallbackStrategy: 'preferred' };
  fs.writeFileSync(path.join(fixtureDataDir, 'store.json'), JSON.stringify({ accountConfigs: { [id]: legacy } }));
  const modulePath = require.resolve('../src/models/store');
  delete require.cache[modulePath];
  const store = require(modulePath);
  assert.equal(store.getDefaultAccountConfig().shopWhenBagSeedsSkipped, true);
  assert.equal(store.getShopWhenBagSeedsSkipped(id), true);
  assert.deepEqual(store.getBagSeedLandRule(id), { enabled: false, landTypes: ['blue'], fillEmpty: false });
  store.applyConfigSnapshot({ shopWhenBagSeedsSkipped: false, bagSeedLandRule: {
    enabled: true, landTypes: ['purple', 'gold', 'red', 'black', 'normal', 'purple', 'bad'], fillEmpty: false,
  } }, { accountId: id });
  store.applyConfigSnapshot({ bagSeedLandRule: { fillEmpty: true } }, { accountId: id });
  store.getBagSeedLandRule(id).landTypes.push('blue');
  assert.deepEqual(store.getBagSeedLandRule('separate-account'), { enabled: false, landTypes: ['blue'], fillEmpty: false });
  store.applyConfigSnapshot({ preferredSeedId: 20002 }, { accountId: id });
  delete require.cache[modulePath];
  const snap = require(modulePath).getConfigSnapshot(id);
  assert.deepEqual(snap.bagSeedLandRule, { enabled: true, landTypes: ['purple', 'gold', 'red', 'black', 'normal'], fillEmpty: true });
  assert.equal(snap.shopWhenBagSeedsSkipped, false);
  assert.deepEqual(snap.bagSeedSkip, [20533]);
  assert.deepEqual(snap.bagSeedPriority, [20002]);
  assert.equal(snap.bagSeedFallbackStrategy, 'preferred');
});
