const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 每个测试进程独立数据目录，首次业务模块加载前完成创建边界检查。
const originalDataDir = process.env.FARM_DATA_DIR;
const fixtureRoot = fs.realpathSync(os.tmpdir());
const repoRoot = fs.realpathSync(path.resolve(__dirname, '..', '..'));
if (fixtureRoot === repoRoot || fixtureRoot.startsWith(repoRoot + path.sep)) {
  throw new Error('fixture root must be outside the source repository');
}
const fixturePrefix = path.resolve(fixtureRoot, 'bag-seed-recognition-');
if (path.dirname(fixturePrefix) !== fixtureRoot) throw new Error('fixture creation out of bounds');
const fixtureDataDir = fs.mkdtempSync(fixturePrefix);
process.env.FARM_DATA_DIR = fixtureDataDir;
test.after(() => {
  if (originalDataDir === undefined) delete process.env.FARM_DATA_DIR;
  else process.env.FARM_DATA_DIR = originalDataDir;
  fs.rmSync(fixtureDataDir, { recursive: true, force: true });
  process.on('exit', () => fs.rmSync(fixtureDataDir, { recursive: true, force: true }));
});

const {
  getBagSeedsFromItems,
} = require('../src/services/warehouse');
const {
  getGenericFallbackItemIds,
  getItemById,
  getItemImageById,
  getPlantBySeedId,
  isSeedItem,
} = require('../src/config/gameConfig');

function mockModule(filename, exports) {
  return { id: filename, filename, loaded: true, exports };
}

test('plantFromBagSeeds plants seeds outside the priority list instead of dropping them', async () => {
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
  const previous = new Map(paths.map(path => [path, require.cache[path]]));
  const plantCalls = [];
  const logs = [];


  // 优先列表只含 20001；25995（活动种子）在列表外，也必须被种植。
  require.cache[warehousePath] = mockModule(warehousePath, {
    getBagSeeds: async () => [
      { seedId: 20001, name: '草莓种子', count: 2, requiredLevel: 1, plantSize: 1, image: '' },
      { seedId: 25995, name: '芦苇种子', count: 3, requiredLevel: 1, plantSize: 1, image: '' },
      { seedId: 20002, name: '白萝卜种子', count: 1, requiredLevel: 1, plantSize: 1, image: '' },
    ],
  });
  require.cache[storePath] = mockModule(storePath, {
    getBagSeedSkip: () => [], getBagSeedPriority: () => [20001],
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
    getShopInfo: async () => ({}),
    buyGoods: async () => ({}),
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
    const result = await service.plantFromBagSeeds([1, 2, 3, 4, 5], 'account-1');
    // 2 + 3 + 1 = 6 个种子、5 块地：全部地块都会被种，列表外种子不能缺席
    assert.equal(plantCalls.length, 5, `expected 5 lands planted, got ${plantCalls.length}`);
    assert.equal(result.totalPlanted, 5);

    const okLog = logs.find(entry => entry.meta && entry.meta.event === '种植种子' && entry.meta.result === 'ok');
    assert.ok(okLog, 'bag_priority success log recorded');
    assert.deepEqual(
      [...okLog.meta.plantedSeedIds].sort((a, b) => a - b),
      [20001, 20002, 25995],
    );
    assert.deepEqual(
      [...okLog.meta.outsidePrioritySeedIds].sort((a, b) => a - b),
      [20002, 25995],
    );
  } finally {
    delete require.cache[servicePath];
    for (const [path, entry] of previous) {
      if (entry === undefined) delete require.cache[path];
      else require.cache[path] = entry;
    }
  }
});

test('getBagSeedsFromItems reports unknown bag items instead of silently dropping them', () => {
  // 4299991 = 本地索引没有条目的假想未知物品 id
  const seeds = getBagSeedsFromItems([
    { id: 29004, count: 3 },
    { id: 4299991, count: 1 },
    { id: 1001, count: 9999 }, // 金币：已知非种子，不应报未分类
  ]);
  assert.deepEqual(seeds.map(seed => seed.seedId), [29004]);
});

test('known seed-like items still resolve without plant mapping', () => {
  assert.equal(isSeedItem(20522), true);
  assert.equal(isSeedItem(20523), true);
  assert.equal(isSeedItem(29004), true);
});

test('precise downloaded icons remove seeds from the generic fallback gap set', () => {
  assert.deepEqual(getGenericFallbackItemIds(), []);
  assert.match(getItemImageById(29004), /29004_Crop_9004_Seed/);
});

test('服务端 showName 让未知背包物品进入种子列表', () => {
  const seeds = getBagSeedsFromItems([
    { id: 4299992, count: 5, showName: '神秘花种子' },
    { id: 4299993, count: 2, showName: '普通活动券' }, // 不以"种子"结尾 → 非种子
  ]);
  assert.deepEqual(seeds.map(seed => [seed.seedId, seed.name, seed.count]), [
    [4299992, '神秘花种子', 5],
  ]);
});

test('雨落成诗留存道具 5001/5002 已按活动证据登记', () => {
  assert.equal(getItemById(5001)?.name, '天气采集瓶');
  assert.equal(getItemById(5002)?.name, '雷雨召唤瓶');
  // 不是种子，不进背包种子列表
  assert.equal(isSeedItem(5001), false);
  const seeds = getBagSeedsFromItems([{ id: 5001, count: 3 }]);
  assert.deepEqual(seeds, []);
});

test('黄金变异物品按 104 段规律登记,挑战书按双源证据登记', () => {
  // 当前仓库在收狗尾草/泡泡棉花糖，其黄金变体与已登记的黄金·芦苇(1045995)同族同证据
  assert.equal(getItemById(1040516)?.name, '黄金·狗尾草');
  assert.equal(getItemById(1049004)?.name, '黄金·泡泡棉花糖');
  assert.equal(isSeedItem(1040516), false);
  assert.equal(isSeedItem(1049004), false);
  // 挑战书：client-config-evidence ItemInfo 快照 + pet-diary 挑战书配置表双源交叉
  assert.equal(getItemById(80101)?.name, '初级挑战书');
  assert.equal(getItemById(80102)?.name, '中级挑战书');
  assert.equal(getItemById(80103)?.name, '高级挑战书');
  assert.equal(isSeedItem(80102), false);
  // 待护送宝藏（2026-09-14 Bag 出现 + ItemInfo 快照闭环）：非种子，只读展示。
  assert.equal(getItemById(1030)?.name, '待护送宝藏');
  assert.equal(isSeedItem(1030), false);
  // 烟花桶（2026-09-24 秋祈良愿开放首日 Bag 出现 + ItemInfo 快照 + 活动说明三方闭环）：
  // type 23 使用型道具，非种子；祈愿奖励的烟花互动道具。
  assert.equal(getItemById(6001)?.name, '烟花桶');
  assert.equal(isSeedItem(6001), false);
});

test('枸杞 2026-09-23 Bag 出现,按快照+Plant+Bag 三方证据登记', () => {
  // 种子进运行时种子索引（type 5），背包优先种植可识别
  assert.equal(getItemById(21625)?.name, '枸杞种子');
  assert.equal(isSeedItem(21625), true);
  // 植物映射：seed→plant→fruit 双向闭环（快照 Plant 1021625 逐字段）
  const plant = getPlantBySeedId(21625);
  assert.equal(plant?.name, '枸杞');
  assert.equal(plant?.size, 1);
  assert.equal(plant?.fruit?.id, 41625);
  assert.equal(plant?.mutant_effect_plant, '5:1121625:1');
  // 果实由 EventPlants 合成条目命名（同 40516 狗尾草惯例，不进 EventItems）
  assert.equal(getItemById(41625)?.name, '枸杞');
  // 黄金变体果实（Plant 1121625 fruit 1041625 + ItemInfo type 17 双源）
  assert.equal(getItemById(1041625)?.name, '黄金·枸杞');
  assert.equal(isSeedItem(1041625), false);
  // 变异展示植物 seed_id 为空,不污染种子索引
  assert.equal(getPlantBySeedId(0), undefined);
});

function observeUnclassifiedBag(t, { sessionBusiness = false } = {}) {
  const utilsPath = require.resolve('../src/utils/utils');
  const warehousePath = require.resolve('../src/services/warehouse');
  const inboxPath = require.resolve('../src/services/evolution-issue-inbox');
  const statePath = require.resolve('../src/services/business-state');
  const paths = [utilsPath, warehousePath, inboxPath];
  if (sessionBusiness) paths.push(statePath);
  const previous = paths.map(filename => [filename, require.cache[filename]]);
  const previousSessionBusiness = process.env.FARM_SESSION_BUSINESS;
  t.after(() => {
    for (const [filename, cached] of previous) {
      if (cached === undefined) delete require.cache[filename];
      else require.cache[filename] = cached;
    }
    if (sessionBusiness) {
      if (previousSessionBusiness === undefined) delete process.env.FARM_SESSION_BUSINESS;
      else process.env.FARM_SESSION_BUSINESS = previousSessionBusiness;
    }
  });

  const logs = [];
  const issues = [];
  require.cache[utilsPath] = mockModule(utilsPath, {
    ...require('../src/utils/utils'),
    log: (tag, message, meta) => {
      if (meta?.event === 'bag_unclassified_item') logs.push({ message, meta });
    },
    logWarn: () => {},
  });
  require.cache[inboxPath] = mockModule(inboxPath, {
    recordRuntimeIssue: (type, level) => {
      issues.push({ type, level });
      return true;
    },
  });
  let state;
  if (sessionBusiness) {
    delete require.cache[statePath];
    process.env.FARM_SESSION_BUSINESS = '1';
    state = require(statePath);
  }
  delete require.cache[warehousePath];
  return { getSeeds: require(warehousePath).getBagSeedsFromItems, logs, issues, state };
}

test('背包未知物品按集合去重，子集变化、新增和清空保留原有提醒规则', t => {
  const { getSeeds, logs, issues } = observeUnclassifiedBag(t);
  const lower = { id: 4299981, count: 1 };
  const higher = { id: 4299982, count: 1 };
  const newest = { id: 4299983, count: 1 };
  const seed = { id: 29004, count: 3 };
  const [seedDto] = getSeeds([seed]);
  assert.equal(seedDto.seedId, 29004);
  assert.equal(seedDto.count, 3);
  assert.equal(seedDto.mappingStatus, 'mapped');

  const mixed = [lower, seed, higher, { ...seed, count: 2 }];
  assert.deepEqual(getSeeds(mixed), [{ ...seedDto, count: 5 }]);
  assert.deepEqual(getSeeds([...mixed].reverse()), [{ ...seedDto, count: 5 }]);
  assert.deepEqual(getSeeds([...mixed, lower, higher]), [{ ...seedDto, count: 5 }]);
  assert.equal(logs.length, 1, '同一未知集合的反序和重复库存行只记录一次');
  assert.equal(logs[0].message, 'bag contains items missing from local item index: 4299981,4299982');
  assert.equal(logs[0].meta.count, 2);
  assert.deepEqual(logs[0].meta.unclassifiedItemIds, [lower.id, higher.id]);
  assert.deepEqual(logs[0].meta.addedItemIds, [lower.id, higher.id]);
  assert.deepEqual(issues, [{ type: 'bag_unclassified', level: 'warn' }]);

  getSeeds([newest, higher, lower]);
  assert.equal(logs.length, 2);
  assert.deepEqual(logs[1].meta.unclassifiedItemIds, [lower.id, higher.id, newest.id]);
  assert.deepEqual(logs[1].meta.addedItemIds, [newest.id]);
  assert.equal(issues.length, 2);

  getSeeds([higher]);
  getSeeds([higher, lower]);
  assert.equal(logs.length, 4);
  assert.deepEqual(logs[2].meta.unclassifiedItemIds, [higher.id]);
  assert.deepEqual(logs[3].meta.unclassifiedItemIds, [lower.id, higher.id]);
  assert.deepEqual(logs.slice(2).map(entry => entry.meta.addedItemIds), [[], []]);
  assert.equal(issues.length, 2);

  getSeeds([seed]);
  assert.equal(logs.length, 4);
  assert.equal(issues.length, 2);
  getSeeds([lower]);
  assert.equal(logs.length, 5);
  assert.deepEqual(logs[4].meta.addedItemIds, [lower.id]);
  assert.equal(issues.length, 3);
});

test('月下美人 2026-09-25/26 Bag 出现,按镜像配置快照+Plant+Bag 三方证据登记', () => {
  const {
    getSeedImageBySeedId, getItemImageById,
  } = require('../src/config/gameConfig');
  // 种子进运行时种子索引（type 5），背包优先种植可识别
  assert.equal(getItemById(26030)?.name, '月下美人种子');
  assert.equal(isSeedItem(26030), true);
  // 植物映射：seed→plant→fruit 双向闭环；官方 Plant 表 size null=无2x2证据，登记为 1x1
  const plant = getPlantBySeedId(26030);
  assert.equal(plant?.name, '月下美人');
  assert.equal(plant?.size, 1);
  assert.equal(plant?.fruit?.id, 46030);
  assert.equal(plant?.mutant_effect_plant, '5:1126030:1');
  // 果实由 EventPlants 合成条目命名（同枸杞惯例，不进 EventItems）
  assert.equal(getItemById(46030)?.name, '月下美人');
  // 黄金变体果实（Plant 1126030 fruit 1046030 + ItemInfo type 17 双源）
  assert.equal(getItemById(1046030)?.name, '黄金·月下美人');
  assert.equal(isSeedItem(1046030), false);
  // 官方专属图（非通用回退）：种子/果实/黄金三张都必须命中本地文件
  assert.match(getSeedImageBySeedId(26030), /26030_Crop_6030_Seed\.png$/);
  assert.match(getSeedImageBySeedId(46030), /46030_Crop_6030_Seed\.png$/);
  assert.match(getSeedImageBySeedId(1046030) || getItemImageById(1046030), /1046030_gold_Crop_6030_Seed\.png$/);
  // 背包识别不再 unknown，mappingStatus=mapped 且带真实图片
  const seeds = getBagSeedsFromItems([
    { id: 26030, count: 2, showName: '月下美人种子' },
    { id: 46030, count: 48, showName: '月下美人' },
    { id: 1046030, count: 1, showName: '黄金·月下美人' },
  ]);
  assert.equal(seeds.length, 1);
  assert.equal(seeds[0].mappingStatus, 'mapped');
  assert.equal(seeds[0].plantSize, 1);
  assert.match(seeds[0].image, /26030_Crop_6030_Seed\.png$/);
});

test('月下美人图片文件缺失时审计必须报 seed_icon_missing,不得静默通过', () => {
  const { auditBagSeedCoverage } = require('../src/services/seed-catalog-audit');
  const config = require('../src/config/gameConfig');
  // 正常：登记 + 图片齐备 → 无缺口
  const ok = auditBagSeedCoverage(
    [{ id: 26030, count: 2 }],
    getBagSeedsFromItems([{ id: 26030, count: 2 }]),
  );
  assert.equal(ok.issues.filter(i => i.itemId === 26030).length, 0);
  // 行为回归：图片索引拿不到该种子贴图时必须产生 seed_icon_missing 缺口
  const noIconLookup = Object.create(config);
  noIconLookup.getSeedImageBySeedId = () => '';
  const missing = auditBagSeedCoverage(
    [{ id: 26030, count: 2 }],
    getBagSeedsFromItems([{ id: 26030, count: 2 }]),
    noIconLookup,
  );
  assert.ok(missing.issues.some(i => i.itemId === 26030 && i.kind === 'seed_icon_missing'));
});

test('寒兰 2026-10-08 Bag 实际出现,按本机快照+Plant+Bag 三方证据登记', () => {
  const {
    getSeedImageBySeedId, getItemImageById, getPlantByFruitId,
    getPlantGrowTime, getPlantExp, getSeedHarvestInfo,
  } = require('../src/config/gameConfig');
  const crypto = require('node:crypto');
  // 种子进运行时种子索引（type 5），背包优先种植可识别
  assert.equal(getItemById(21072)?.name, '寒兰种子');
  assert.equal(isSeedItem(21072), true);
  // 植物映射：seed→plant→fruit 双向闭环（快照 Plant 1021072 逐字段）
  const plant = getPlantBySeedId(21072);
  assert.equal(plant?.name, '寒兰');
  // 官方 Plant size=null：按"仅非默认占地写 size"约定 + 枸杞/山丹丹同族先例登记 1x1
  assert.equal(plant?.size, 1);
  assert.equal(plant?.fruit?.id, 41072);
  assert.equal(plant?.fruit?.count, 48);
  assert.equal(plant?.mutant_effect_plant, '5:1121072:1');
  // 真实数值：5 阶段各 8640s、exp 1680、果实 48、单季
  assert.equal(getPlantGrowTime(1021072), 5 * 8640);
  assert.equal(getPlantExp(1021072), 1680);
  const harvest = getSeedHarvestInfo(21072);
  assert.equal(harvest.expPerSeason, 1680);
  assert.equal(harvest.seasons, 1);
  // 果实由 EventPlants 合成条目命名（同枸杞惯例，不进 EventItems）
  assert.equal(getItemById(41072)?.name, '寒兰');
  // 黄金变体果实（Plant 1121072 fruit 1041072×10 + ItemInfo type 17 双源）
  assert.equal(getItemById(1041072)?.name, '黄金·寒兰');
  assert.equal(isSeedItem(1041072), false);
  assert.equal(getPlantByFruitId(1041072)?.id, 1121072);
  // 变异展示植物 seed_id 为空,不污染种子索引
  assert.equal(getPlantBySeedId(0), undefined);
  // 官方专属图（非通用回退）：种子/果实/黄金三张都必须命中本地文件
  assert.match(getSeedImageBySeedId(21072), /21072_Crop_1072_Seed\.png$/);
  assert.match(getSeedImageBySeedId(41072), /41072_Crop_1072_Seed\.png$/);
  assert.match(getSeedImageBySeedId(1041072) || getItemImageById(1041072), /1041072_gold_Crop_1072_Seed\.png$/);
  // 三张 PNG 实测 100x100 8bit RGBA + 精确 sha256（reviewed_public_client_snapshot 溯源）
  const imgDir = path.join(__dirname, '..', 'src', 'gameConfig', 'seed_images_named');
  const expectedSha = {
    '21072_Crop_1072_Seed.png': '1ff88c6d5cb0822abae1356398f7483654c148ce95730bc09a90d752294eed92',
    '41072_Crop_1072_Seed.png': '1ff88c6d5cb0822abae1356398f7483654c148ce95730bc09a90d752294eed92',
    '1041072_gold_Crop_1072_Seed.png': 'cae38c8c380fc1095a37a9281952cad156e5f98826496de08ec435cd29768b96',
  };
  for (const [name, sha] of Object.entries(expectedSha)) {
    const data = fs.readFileSync(path.join(imgDir, name));
    assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} PNG magic`);
    assert.equal(data.readUInt32BE(16), 100, `${name} width`);
    assert.equal(data.readUInt32BE(20), 100, `${name} height`);
    assert.equal(data[24], 8, `${name} bit depth`);
    assert.equal(data[25], 6, `${name} RGBA color type`);
    assert.equal(crypto.createHash('sha256').update(data).digest('hex'), sha, `${name} sha256`);
  }
  // 背包识别不再 unknown，mappingStatus=mapped 且 1x1
  const seeds = getBagSeedsFromItems([
    { id: 21072, count: 2, showName: '寒兰种子' },
    { id: 41072, count: 48, showName: '寒兰' },
    { id: 1041072, count: 1, showName: '黄金·寒兰' },
  ]);
  assert.equal(seeds.length, 1);
  assert.equal(seeds[0].mappingStatus, 'mapped');
  assert.equal(seeds[0].plantSize, 1);
  assert.match(seeds[0].image, /21072_Crop_1072_Seed\.png$/);
});

test('活动物品和植物 ID 唯一,寒兰家族不污染 0 键', () => {
  const configDir = path.join(__dirname, '..', 'src', 'gameConfig');
  const items = JSON.parse(fs.readFileSync(path.join(configDir, 'EventItems.json'), 'utf8'));
  const plants = JSON.parse(fs.readFileSync(path.join(configDir, 'EventPlants.json'), 'utf8'));
  for (const rows of [items, plants]) {
    const ids = rows.map(entry => entry.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(!ids.includes(0));
  }
  for (const id of [21072, 1041072]) assert.equal(items.filter(entry => entry.id === id).length, 1);
  for (const id of [1021072, 1121072]) assert.equal(plants.filter(entry => entry.id === id).length, 1);
});

test('寒兰登记后审计零缺口且不新增通用回退', () => {
  const { auditBagSeedCoverage } = require('../src/services/seed-catalog-audit');
  const { getGenericFallbackItemIds } = require('../src/config/gameConfig');
  const bagItems = [
    { id: 21072, count: 2 },
    { id: 41072, count: 48 },
    { id: 1041072, count: 1 },
  ];
  const audit = auditBagSeedCoverage(bagItems, getBagSeedsFromItems(bagItems));
  assert.deepEqual(audit.issues.filter(i => [21072, 41072, 1041072].includes(i.itemId)), []);
  assert.deepEqual(getGenericFallbackItemIds(), []);
});

test('背包未知集合超限时按唯一数字 ID 取最小的 20 项', t => {
  const { getSeeds, logs, issues } = observeUnclassifiedBag(t);
  const unknown = [
    { id: 929999, count: 1 },
    ...Array.from({ length: 23 }, (_, i) => ({ id: 4300010 + i, count: 1 })),
    { id: 39999999, count: 1 },
  ];
  const seed = { id: 29004, count: 3 };
  const shownSeed = { id: 4300003, count: 2, showName: '神秘花种子' };
  const mixed = [
    ...[...unknown].reverse(), unknown.at(-1), unknown[0],
    { id: 4300001, count: 0 }, { id: 4300002, count: -1 }, { id: 5006, count: 7 },
    seed, shownSeed,
  ];
  const expected = unknown.slice(0, 20).map(item => item.id);

  assert.deepEqual(getSeeds(mixed).map(item => [item.seedId, item.count]), [[seed.id, 3], [shownSeed.id, 2]]);
  assert.equal(logs[0].meta.count, 20);
  assert.deepEqual(logs[0].meta.unclassifiedItemIds, expected);
  assert.deepEqual(logs[0].meta.addedItemIds, expected);
  getSeeds([...mixed].reverse());
  assert.equal(logs.length, 1);
  assert.deepEqual(issues.filter(issue => issue.type === 'bag_unclassified'), [
    { type: 'bag_unclassified', level: 'warn' },
  ]);
});

test('真实仓库胶囊恢复旧乱序重复签名并保留已报告集合', t => {
  const { getSeeds, logs, issues, state } = observeUnclassifiedBag(t, { sessionBusiness: true });
  const { encode, decode } = require('../src/runtime/session-codec');
  const domain = 'services/warehouse.js';
  const lower = { id: 4299981, count: 1 };
  const higher = { id: 4299982, count: 1 };
  const historical = { id: 4299983, count: 1 };
  const newest = { id: 4299984, count: 1 };
  const legacy = decode(encode(state.snapshotBusinessState()));
  assert.equal(legacy.version, 1);
  assert.equal(legacy.domains[domain].version, 1);
  const value = legacy.domains[domain].value;
  value.lastUnclassifiedSignature = [higher.id, lower.id, higher.id].join(',');
  value.lastUnclassifiedReportedIds = new Set([historical.id, higher.id, lower.id]);

  state.restoreBusinessState(legacy);
  const restored = state.snapshotBusinessState().domains[domain];
  assert.deepEqual(restored, {
    version: 1,
    value: { ...value, lastUnclassifiedSignature: [lower.id, higher.id].join(',') },
  });
  assert.deepEqual([...restored.value.lastUnclassifiedReportedIds], [historical.id, higher.id, lower.id]);
  getSeeds([higher, lower, higher]);
  getSeeds([lower, higher]);
  assert.equal(logs.length, 0);
  assert.equal(issues.length, 0);

  getSeeds([historical, lower, higher]);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0].meta.addedItemIds, []);
  assert.equal(issues.length, 0);
  getSeeds([newest, lower, higher, historical]);
  assert.equal(logs.length, 2);
  assert.deepEqual(logs[1].meta.unclassifiedItemIds, [lower.id, higher.id, historical.id, newest.id]);
  assert.deepEqual(logs[1].meta.addedItemIds, [newest.id]);
  assert.deepEqual(issues, [{ type: 'bag_unclassified', level: 'warn' }]);
});

test('乌云使坏瓶、厨神券、星尘和祈愿券在背包中合并分堆且仅展示', async () => {
  const utilsPath = require.resolve('../src/utils/utils');
  const networkPath = require.resolve('../src/utils/network');
  const protoPath = require.resolve('../src/utils/proto');
  const warehousePath = require.resolve('../src/services/warehouse');
  const previous = new Map([utilsPath, networkPath, protoPath, warehousePath]
    .map(path => [path, require.cache[path]]));
  const logs = [];
  const bagReply = {
    item_bag: {
      items: [
        { id: 5006, count: 2 },
        { id: 5006, count: 3 },
        { id: 1036, count: 6, uid: 19 },
        { id: 1036, count: 4, uid: 20 },
        { id: 1055, count: 12, uid: 21 },
        { id: 1055, count: 8, uid: 22 },
        { id: 1056, count: 2, uid: 23 },
        { id: 1056, count: 5, uid: 24 },
        { id: 1001, count: 9999 },
        { id: 21625, count: 4 },
      ],
    },
  };
  const utilsMod = require('../src/utils/utils');
  require.cache[utilsPath] = mockModule(utilsPath, {
    ...utilsMod,
    log: (tag, message, meta) => logs.push({ tag, message, meta }),
    logWarn: () => {},
  });
  require.cache[networkPath] = mockModule(networkPath, {
    isConnected: () => true, getWs: () => 'fixture-socket',
    sendMsgAsync: async () => ({ body: Buffer.alloc(0) }),
    networkEvents: { emit: () => {} },
    getUserState: () => ({}),
  });
  require.cache[protoPath] = mockModule(protoPath, {
    types: {
      BagRequest: {
        create: value => value,
        encode: () => ({ finish: () => Buffer.alloc(0) }),
      },
      BagReply: { decode: () => bagReply },
    },
  });
  delete require.cache[warehousePath];
  try {
    const { getBagDetail, invalidatePanelBagCache, getBagSeedsFromItems: getSeeds, useItem, batchUseItems, sellItems } =
      require('../src/services/warehouse');
    const detail = await getBagDetail();
    const entry = detail.items.find(item => item.id === 5006);
    assert.ok(entry, '5006 must appear in bag detail');
    assert.equal(entry.name, '乌云使坏瓶');
    assert.equal(entry.category, 'item');
    assert.equal(entry.itemType, 23);
    assert.equal(entry.count, 5, 'stacked entries must merge counts');
    assert.equal(entry.usable, false, 'registration adds no use capability');
    assert.equal(entry.sellable, false, 'registration adds no sell capability');
    assert.equal(entry.interactionType, '');
    assert.equal(entry.image, '/game-config/seed_images_named/5006_official.png', 'official dedicated sprite is now available');
    // 审计：5006 已登记不再产生缺口
    assert.equal(detail.seedRecognition.issues.filter(i => i.itemId === 5006).length, 0);
    // 日志：全部已登记物品，不得再报 bag_unclassified_item
    assert.equal(logs.filter(l => l.meta && l.meta.event === 'bag_unclassified_item').length, 0);

    for (const [id, name, stacks, count] of [
      [1036, '厨神券', [6, 4], 10], [1055, '星尘', [12, 8], 20], [1056, '祈愿券', [2, 5], 7],
    ]) {
      const entries = detail.items.filter(item => item.id === id);
      assert.equal(entries.length, 1);
      const [material] = entries;
      assert.equal(material.name, name);
      assert.equal(material.count, count);
      assert.equal(material.countDec, String(count));
      assert.deepEqual(detail.originalItems.filter(item => item.id === id).map(item => item.count), stacks);
      assert.equal(material.category, 'item');
      assert.equal(material.catalogOnly, true);
      assert.equal(material.usable, false);
      assert.equal(material.sellable, false);
      assert.equal(material.priceId, 0);
      assert.equal(isSeedItem(id), false);
      assert.ok(!getPlantBySeedId(id));
      assert.ok(!detail.seedRecognition.issues.some(issue => issue.itemId === id));
      await assert.rejects(useItem(id), { code: 'BAG_ITEM_CATALOG_ONLY' });
      await assert.rejects(batchUseItems([{ itemId: id }]), { code: 'BAG_ITEM_CATALOG_ONLY' });
      await assert.rejects(sellItems([{ id, count: 1 }]), { code: 'BAG_ITEM_CATALOG_ONLY' });
    }
    assert.deepEqual(getSeeds(bagReply.item_bag.items).map(seed => seed.seedId), [21625]);

    const unknownId = 4299996;
    bagReply.item_bag.items.push({ id: unknownId, count: 1 });
    invalidatePanelBagCache();
    const mixed = await getBagDetail();
    assert.ok(mixed.seedRecognition.issues.some(issue => issue.itemId === unknownId && issue.kind === 'unclassified_item'));
    assert.deepEqual(logs.filter(l => l.meta?.event === 'bag_unclassified_item')
      .map(l => l.meta.unclassifiedItemIds), [[unknownId]]);
  } finally {
    delete require.cache[warehousePath];
    for (const [path, entry] of previous) {
      if (entry === undefined) delete require.cache[path];
      else require.cache[path] = entry;
    }
  }
});

test('5006 登记后不再进未识别清单与运行时待办,混入未知物品仍上报且同签名不重复', () => {
  const utilsPath = require.resolve('../src/utils/utils');
  const warehousePath = require.resolve('../src/services/warehouse');
  const inboxPath = require.resolve('../src/services/evolution-issue-inbox');
  const previousUtils = require.cache[utilsPath];
  const previousWarehouse = require.cache[warehousePath];
  const previousInbox = require.cache[inboxPath];
  const logs = [];
  const recorded = [];
  const utilsMod = require('../src/utils/utils');
  require.cache[utilsPath] = mockModule(utilsPath, {
    ...utilsMod,
    log: (tag, message, meta) => logs.push({ tag, message, meta }),
    logWarn: () => {},
  });
  require.cache[inboxPath] = mockModule(inboxPath, {
    recordRuntimeIssue: (type, level) => {
      recorded.push({ type, level });
      return true;
    },
  });
  delete require.cache[warehousePath];
  try {
    const { getBagSeedsFromItems: getSeeds } = require('../src/services/warehouse');
    const { auditBagSeedCoverage } = require('../src/services/seed-catalog-audit');
    // 仅 5006：已登记非种子，零日志零待办
    getSeeds([{ id: 5006, count: 7 }]);
    assert.equal(logs.length, 0, 'registered 5006 must not log unclassified');
    assert.equal(recorded.length, 0, 'registered 5006 must not enter the issue inbox');
    // 同一输入混入已登记种子 + 合成未知物品
    const mixed = [
      { id: 5006, count: 7 },
      { id: 21625, count: 4 },
      { id: 4299995, count: 1 },
    ];
    const seeds = getSeeds(mixed);
    assert.deepEqual(seeds.map(seed => [seed.seedId, seed.name, seed.count]), [
      [21625, '枸杞种子', 4],
    ]);
    const unclassified = logs.filter(l => l.meta && l.meta.event === 'bag_unclassified_item');
    assert.equal(unclassified.length, 1, 'synthetic unknown must still be reported');
    assert.deepEqual(unclassified[0].meta.unclassifiedItemIds, [4299995]);
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0], { type: 'bag_unclassified', level: 'warn' });
    // 同签名不重复
    getSeeds(mixed);
    assert.equal(logs.filter(l => l.meta && l.meta.event === 'bag_unclassified_item').length, 1,
      'same signature must not log again');
    assert.equal(recorded.length, 1, 'same signature must not storm the inbox');
    // 审计消费同一输入：5006 无缺口，合成未知仍报 unclassified_item
    const audit = auditBagSeedCoverage(mixed, seeds);
    assert.ok(audit.issues.some(i => i.itemId === 4299995 && i.kind === 'unclassified_item'));
    assert.equal(audit.issues.filter(i => i.itemId === 5006).length, 0);
  } finally {
    delete require.cache[warehousePath];
    if (previousUtils === undefined) delete require.cache[utilsPath];
    else require.cache[utilsPath] = previousUtils;
    if (previousInbox === undefined) delete require.cache[inboxPath];
    else require.cache[inboxPath] = previousInbox;
    if (previousWarehouse !== undefined) require.cache[warehousePath] = previousWarehouse;
  }
});

test('5006 不影响既有种子映射与通用回退集合', () => {
  // 5006 非种子：无植物映射、不进种子索引、不进通用回退
  assert.equal(getPlantBySeedId(5006), undefined);
  assert.equal(isSeedItem(5006), false);
  assert.ok(!getGenericFallbackItemIds().includes(5006),
    'type-23 item must not enter the seed generic fallback gap set');
  assert.equal(getItemById(5006)?.name, '乌云使坏瓶');
  // 既有映射保持正确
  assert.equal(getItemById(20516)?.name, '狗尾草种子');
  assert.equal(getPlantBySeedId(20516)?.name, '狗尾草');
  assert.equal(getPlantBySeedId(25995)?.name, '芦苇');
  assert.equal(getPlantBySeedId(29004)?.size, 2, '泡泡棉花糖必须保持 2x2');
  assert.equal(getItemById(26030)?.name, '月下美人种子');
  assert.equal(getPlantBySeedId(26030)?.name, '月下美人');
});

test('7001 牧草为受保护口粮且不入种子；20040 已核验单格映射与专属图', () => {
  assert.equal(getItemById(7001)?.name, '牧草');
  assert.equal(getItemById(7001)?.type, 6);
  assert.equal(getItemById(7001)?.auto_sell, false);
  const quote = require('../src/services/manual-commerce').bagItemQuote(7001, [{ id: 7001, uid: 1, count: 5 }]);
  assert.equal(quote.sellable, true);
  assert.equal(quote.price, '5');
  assert.equal(quote.priceId, 1001);
  assert.notEqual(getItemById(7001)?.can_use, 1);
  assert.notEqual(getItemById(7001)?.interaction_type, 'use');
  assert.equal(isSeedItem(7001), false);
  assert.equal(getPlantBySeedId(7001), undefined);
  const seeds = getBagSeedsFromItems([{ id: 7001, count: 5 }, { id: 20040, count: 2 }, { id: 20001, count: 3 }]);
  assert.deepEqual(seeds.map(seed => seed.seedId).sort((a, b) => a - b), [20001, 20040]);
  const grass = seeds.find(seed => seed.seedId === 20040);
  assert.equal(grass.name, '牧草种子');
  assert.equal(grass.plantSize, 1);
  assert.equal(grass.mappingStatus, 'mapped');
  assert.equal(getPlantBySeedId(20040).id, 1020040);
  assert.match(getItemImageById(20040), /20040_Crop_40_Seed\.png$/);
  assert.equal(seeds.find(seed => seed.seedId === 20001).mappingStatus, 'mapped');
  const { auditBagSeedCoverage } = require('../src/services/seed-catalog-audit');
  const audit = auditBagSeedCoverage([{ id: 7001, count: 5 }, { id: 20040, count: 2 }], seeds);
  assert.equal(audit.issues.some(issue => issue.itemId === 7001), false);
  assert.equal(audit.issues.some(issue => issue.itemId === 20040), false);
});
