const fs = require('node:fs');
const path = require('node:path');
const { filterInvalidPlants, isInvalidPlant, isInvalidSeedId } = require('./invalidPlants');
const { getResourcePath } = require('./runtime-paths');

// 等级经验配置
let roleLevelConfig = null;
let levelExpTable = null;

// 植物配置
let plantConfig = null;
const plantMap = new Map();          // plantId → plant
const seedToPlant = new Map();       // seedId → plant
const fruitToPlant = new Map();      // fruitId → plant

// 物品配置
let itemInfoConfig = null;
const itemInfoMap = new Map();       // itemId → itemInfo
const seedItemMap = new Map();       // seedItemId → itemInfo
const seedImageMap = new Map();      // seedId/itemId → imageUrl
const seedBadgeMap = new Map();      // Project illustrations when the seed artwork is absent
const seedAssetImageMap = new Map(); // assetName → imageUrl
const seedNameImageMap = new Map();  // normalized display name → imageUrl
const plantPhaseImageMap = new Map();// assetName → { phase: imageUrl }
let plantPhaseManifestPath = '';
let plantPhaseManifestMtimeMs = -1;
const skinDetailImageMap = new Map();// itemId → skinDetailImageUrl
const staticItemImageMap = new Map([
    [1023, '/activity/star-festival/star-token.png'],
    [1029, '/activity/star-festival/star-token.png'],
    [1024, '/activity/qixi/qixi-feather.png'],
    [301103, '/activity/qixi/qixi-dew.png'],
    // 活动新作物尚未随当前仓库导出专属 Crop 贴图；以下使用官方通用种子图作为
    // 明确标记的回退（见 getGenericFallbackItemIds），不伪造不存在的专属资源。
    // 2026-09-11 删除了 S3 装饰商品的跨物品类别顶替图：那是别的道具的图，
    // 不是官方专属图标；缺图商品改为前端仅显示名称，等抓取管道补真实图。
    [29004, '/game-config/plant_images/common/seed.png'],
    [20522, '/game-config/plant_images/common/seed.png'],
    [20523, '/game-config/plant_images/common/seed.png'],
]);

// 上面这几项的图标是官方"通用种子图"，不是道具的官方专属图。
// 专属 PNG 核验并随版本发布后删除对应回退行；非空集合表示仍有图标缺口。
const genericFallbackItemIds = new Set([29004, 20522, 20523]);

// 变异效果配置
let mutantEffectConfig = null;
const mutantEffectMap = new Map();       // mutantId → mutantEffect
const mutantEffectByIconMap = new Map(); // icon → mutantEffect

/** 加载所有游戏配置文件 */
function loadConfigs() {
    const basePath = getResourcePath('gameConfig');

    // 1. 加载等级经验表
    try {
        const roleLevelPath = path.join(basePath, 'RoleLevel.json');
        if (fs.existsSync(roleLevelPath)) {
            roleLevelConfig = JSON.parse(fs.readFileSync(roleLevelPath, 'utf8'));
            levelExpTable = [];
            for (const entry of roleLevelConfig) {
                levelExpTable[entry.level] = entry.exp;
            }
            console.warn(`[配置] 已加载等级经验表 (${  roleLevelConfig.length  } 级)`);
        }
    } catch (err) {
        console.warn('[配置] 加载 RoleLevel.json 失败:', err.message);
    }

    // 2. 加载植物配置
    try {
        const plantPath = path.join(basePath, 'Plant.json');
        if (fs.existsSync(plantPath)) {
            plantConfig = filterInvalidPlants(JSON.parse(fs.readFileSync(plantPath, 'utf8')));
            plantMap.clear();
            seedToPlant.clear();
            fruitToPlant.clear();
            for (const plant of plantConfig) {
                plantMap.set(plant.id, plant);
                if (plant.seed_id) seedToPlant.set(plant.seed_id, plant);
                if (plant.fruit && plant.fruit.id) fruitToPlant.set(plant.fruit.id, plant);
            }
            console.warn(`[配置] 已加载植物配置 (${  plantConfig.length  } 种)`);
        }

        // 活动植物通常早于全量静态配置发布，使用轻量增量表补齐植物、
        // 种子和果实三者的关系，避免土地与图鉴显示裸 ID。
        const eventPlantPath = path.join(basePath, 'EventPlants.json');
        if (fs.existsSync(eventPlantPath)) {
            const eventPlants = JSON.parse(fs.readFileSync(eventPlantPath, 'utf8'));
            for (const entry of eventPlants) {
                if (isInvalidPlant(entry)) continue;
                // Keep old land labels even when no reviewed footprint can authorize planting.
                // A display row must never replace the current seed or fruit index.
                if (entry.display_only === true) {
                    if (!plantMap.has(entry.id)) {
                        plantMap.set(entry.id, { id: entry.id, name: entry.name, asset_name: entry.asset_name, size: 0 });
                    }
                    continue;
                }
                const existing = plantMap.get(Number(entry.id));
                const plant = {
                    ...(existing || {}),
                    id: Number(entry.id),
                    name: entry.name,
                    asset_name: entry.asset_name,
                    seed_id: Number(entry.seed_id),
                    fruit: {
                        ...(existing && existing.fruit || {}),
                        id: Number(entry.fruit_id),
                        count: Number(entry.fruit_count) || Number(existing && existing.fruit && existing.fruit.count) || 0,
                    },
                    size: Math.max(1, Number(entry.size) || Number(existing && existing.size) || 1),
                    land_level_need: Number(entry.land_level_need ?? existing?.land_level_need) || 0,
                    special_fruit: entry.special_fruit || existing?.special_fruit || '',
                    all_state_spine: entry.all_state_spine || existing?.all_state_spine || '',
                    seasons: Number(entry.seasons) || Number(existing && existing.seasons) || 1,
                    grow_phases: entry.grow_phases || existing && existing.grow_phases || '',
                    exp: Number(entry.exp) || Number(existing && existing.exp) || 0,
                    mutant_effect_plant: entry.mutant_effect_plant || existing?.mutant_effect_plant || '',
                };
                plantMap.set(plant.id, plant);
                // 与 Plant.json loader 对齐：变异展示植物（seed_id 为空）不进种子/果实索引
                if (plant.seed_id) seedToPlant.set(plant.seed_id, plant);
                if (plant.fruit && plant.fruit.id) fruitToPlant.set(plant.fruit.id, plant);
            }
            plantConfig = [...plantMap.values()];
            console.warn(`[配置] 已合并活动植物配置 (${  eventPlants.length  } 种)`);
        }
    } catch (err) {
        console.warn('[配置] 加载 Plant.json 失败:', err.message);
    }

    // 3. 加载物品配置
    try {
        const itemInfoPath = path.join(basePath, 'ItemInfo.json');
        if (fs.existsSync(itemInfoPath)) {
            itemInfoConfig = JSON.parse(fs.readFileSync(itemInfoPath, 'utf8'));
            const catalogAuditPath = path.join(basePath, 'client-item-catalog-audit.json');
            const catalogOnlyIds = new Set(fs.existsSync(catalogAuditPath)
                ? JSON.parse(fs.readFileSync(catalogAuditPath, 'utf8')).addedItemIds
                : []);
            itemInfoMap.clear();
            seedItemMap.clear();
            for (const item of itemInfoConfig) {
                const itemId = Number(item && item.id) || 0;
                if (itemId <= 0 || isInvalidSeedId(itemId)) continue;
                // The client catalog adds names and images. Bag actions need separate gameplay evidence.
                const catalogOnly = catalogOnlyIds.has(itemId);
                itemInfoMap.set(itemId, catalogOnly ? { ...item, catalogOnly: true } : item);
                // type === 5 表示种子物品
                if (Number(item.type) === 5 && !catalogOnly) {
                    seedItemMap.set(itemId, item);
                }
            }
            console.warn(`[配置] 已加载物品配置 (${  itemInfoConfig.length  } 项)`);
        }

        const eventPlantPath = path.join(basePath, 'EventPlants.json');
        if (fs.existsSync(eventPlantPath)) {
            const eventPlants = JSON.parse(fs.readFileSync(eventPlantPath, 'utf8'));
            for (const entry of eventPlants) {
                if (isInvalidPlant(entry)) continue;
                // 变异展示植物（seed_id 为空）只进植物索引，不合成种子/果实物品，
                // 否则会用 Number(null)=0 生成 id=0 的假种子并污染 itemInfoMap。
                if (!Number(entry.seed_id)) continue;
                const seedId = Number(entry.seed_id);
                const fruitId = Number(entry.fruit_id);
                const baseItem = {
                    asset_name: entry.asset_name,
                    level: Number(entry.level) || 1,
                    rarity: Number(entry.rarity) || 3,
                    rarity_color: entry.rarity_color || 'EEC55A',
                };
                if (!itemInfoMap.has(seedId)) {
                    const seedItem = {
                        ...baseItem,
                        id: seedId,
                        type: 5,
                        name: `${entry.name}种子`,
                        interaction_type: 'plant',
                        max_count: 9999,
                        max_own: 9999,
                        desc: `种植后，可以收获一定数量的${entry.name}。`,
                        effectDesc: entry.name,
                    };
                    itemInfoMap.set(seedId, seedItem);
                    seedItemMap.set(seedId, seedItem);
                }
                if (!itemInfoMap.has(fruitId)) {
                    itemInfoMap.set(fruitId, {
                        ...baseItem,
                        id: fruitId,
                        type: 4,
                        name: entry.name,
                        max_count: 99999,
                        max_own: 999990,
                        layer: Number(entry.layer) || 0,
                    });
                }
            }
            itemInfoConfig = Array.from(itemInfoMap.values());
        }
    } catch (err) {
        console.warn('[配置] 加载 ItemInfo.json 失败:', err.message);
    }

    // 牧场新增的幼崽与产物仅补全名称和分类，交易仍核实实时货架和背包条件。
    try {
        const ranchPath = path.join(basePath, 'RanchManual.json');
        if (fs.existsSync(ranchPath)) {
            for (const item of JSON.parse(fs.readFileSync(ranchPath, 'utf8')).items) {
                if ([105, 106, 107].includes(item.type) && !itemInfoMap.has(item.id))
                    itemInfoMap.set(item.id, { ...item, catalogOnly: true });
            }
        }
    } catch (err) {
        console.warn('[配置] 加载牧场物品名称失败:', err.message);
    }

    // 活动只读证据补名称。名称明确带“种子”时，它本身就是背包种子证据，
    // 不能因为静态 ItemInfo 尚未更新而把它降级成普通未知道具。
    try {
        const eventItemsPath = path.join(basePath, 'EventItems.json');
        if (fs.existsSync(eventItemsPath)) {
            for (const entry of JSON.parse(fs.readFileSync(eventItemsPath, 'utf8'))) {
                const id = Number(entry.id);
                if (id > 0 && typeof entry.name === 'string') {
                    registerRuntimeItem(id, entry);
                }
            }
            itemInfoConfig = [...itemInfoMap.values()];
        }
    } catch (err) {
        console.warn('[配置] 加载 EventItems.json 失败:', err.message);
    }

    // 游历图册、伴手礼和装扮共用本地名称。保留已有配置中的类型与图片，
    // 收集规则只在游历模块使用，避免把卡册属性当成背包交互能力。
    for (const { id, name } of require('../gameConfig/TravelItems.json')) {
        const known = itemInfoMap.get(id);
        registerRuntimeItem(id, { name: known?.name || name, auto_sell: false });
    }
    itemInfoConfig = [...itemInfoMap.values()];

    // 4. 加载种子图片映射
    try {
        const seedImagesPath = path.join(basePath, 'seed_images_named');
        seedImageMap.clear();
        seedAssetImageMap.clear();
        seedNameImageMap.clear();
        if (fs.existsSync(seedImagesPath)) {
            const files = fs.readdirSync(seedImagesPath);
            for (const filename of files) {
                const name = String(filename || '');
                const imageUrl = `/game-config/seed_images_named/${  encodeURIComponent(filename)}`;

                // 匹配 {id}_xxx.png 格式
                const namedMatch = name.match(/^(\d+)_.*\.(?:png|jpg|jpeg|webp|gif)$/i);
                if (namedMatch) {
                    const seedId = Number(namedMatch[1]) || 0;
                    if (seedId > 0 && !seedImageMap.has(seedId)) {
                        seedImageMap.set(seedId, imageUrl);
                    }
                    const displayPart = name
                        .replace(/^\d+_/, '')
                        .replace(/\.(?:png|jpg|jpeg|webp|gif)$/i, '')
                        .split('_')[0];
                    const normalizedName = normalizeDisplayName(displayPart);
                    if (normalizedName && !seedNameImageMap.has(normalizedName)) {
                        seedNameImageMap.set(normalizedName, imageUrl);
                    }
                }

                // 匹配纯 {id}.png 格式
                const numericMatch = name.match(/^(\d+)\.(?:png|jpg|jpeg|webp|gif)$/i);
                if (numericMatch) {
                    const itemId2 = Number(numericMatch[1]) || 0;
                    if (itemId2 > 0 && !seedImageMap.has(itemId2)) {
                        seedImageMap.set(itemId2, imageUrl);
                    }
                }

                // 匹配 Crop_X_Seed.png 格式（资产名映射）
                const assetMatch = name.match(/(Crop_\d+)_Seed\.(?:png|jpg|jpeg|webp|gif)$/i);
                if (assetMatch) {
                    const assetName = assetMatch[1];
                    if (assetName && !seedAssetImageMap.has(assetName)) {
                        seedAssetImageMap.set(assetName, imageUrl);
                    }
                }
            }
            console.warn(`[配置] 已加载种子图片映射 (${  seedImageMap.size  } 项)`);
        }
    } catch (err) {
        console.warn('[配置] 加载 seed_images_named 失败:', err.message);
    }

    // The original packet illustrations are bound to both the item and
    // asset. Imported artwork always takes precedence, including on reload.
    seedBadgeMap.clear();
    const packets = path.join(basePath, 'seed_badges');
    if (fs.existsSync(packets)) {
        for (const name of fs.readdirSync(packets)) {
            const match = /^(\d+)_(Crop_\d+)\.svg$/.exec(name);
            if (!match) continue;
            const id = Number(match[1]);
            const item = itemInfoMap.get(id);
            const plant = seedToPlant.get(id);
            if (!plant || item?.type !== 5 || item.asset_name !== match[2] || item.name !== `${plant.name}种子`) continue;
            if (seedImageMap.has(id) || seedAssetImageMap.has(item.asset_name)) continue;
            const url = `/seed-badges/${name}`;
            seedBadgeMap.set(id, url);
            const label = normalizeDisplayName(item.name);
            if (!seedNameImageMap.has(label)) seedNameImageMap.set(label, url);
        }
    }

    // 5. 加载从官方 plant Bundle 导出的阶段图片
    plantPhaseManifestPath = path.join(basePath, 'plant_images', 'manifest.json');
    plantPhaseManifestMtimeMs = -1;
    loadPlantPhaseManifest(true);

    // 6. 加载装扮道具图片映射
    try {
        const skinDetailPath = path.join(basePath, 'seed_images_named', 'skinDetail');
        skinDetailImageMap.clear();
        if (fs.existsSync(skinDetailPath)) {
            const skinFiles = fs.readdirSync(skinDetailPath);
            for (const skinFile of skinFiles) {
                const skinName = String(skinFile || '');
                const skinUrl = `/game-config/seed_images_named/skinDetail/${  encodeURIComponent(skinFile)}`;
                const skinMatch = skinName.match(/^(\d+)_img_(?:skin|nangua)_.*\.(?:png|jpg|jpeg|webp|gif)$/i);
                if (skinMatch) {
                    const skinId = Number(skinMatch[1]) || 0;
                    if (skinId > 0 && !skinDetailImageMap.has(skinId)) {
                        skinDetailImageMap.set(skinId, skinUrl);
                    }
                }
            }
            console.warn(`[配置] 已加载装扮道具图片映射 (${  skinDetailImageMap.size  } 项)`);
        }
    } catch (err) {
        console.warn('[配置] 加载 skinDetail 失败:', err.message);
    }

    // 6. 加载变异效果配置
    try {
        const mutantPath = path.join(basePath, 'MutantEffect.json');
        if (fs.existsSync(mutantPath)) {
            mutantEffectConfig = JSON.parse(fs.readFileSync(mutantPath, 'utf8'));
            mutantEffectMap.clear();
            mutantEffectByIconMap.clear();
            for (const mutant of mutantEffectConfig) {
                const mutantId = Number(mutant && mutant.id) || 0;
                if (mutantId <= 0) continue;
                mutantEffectMap.set(mutantId, mutant);
                if (mutant.icon) mutantEffectByIconMap.set(mutant.icon, mutant);
            }
            console.warn(`[配置] 已加载变异效果配置 (${  mutantEffectConfig.length  } 种)`);
        }
    } catch (err) {
        console.warn('[配置] 加载 MutantEffect.json 失败:', err.message);
    }
}

/** 获取等级经验表 */
function getLevelExpTable() {
    return levelExpTable;
}

/**
 * 获取升级所需经验进度
 * @returns {{current: number, needed: number}} 当前进度和升到下一级所需的经验值
 */
function getLevelExpProgress(level, exp) {
    const result = { current: 0, needed: 0 };
    if (!levelExpTable || level <= 0) return result;

    const currentLevelExp = levelExpTable[level] || 0;
    const nextLevelExp = levelExpTable[level + 1] || currentLevelExp + 1;
    const progress = Math.max(0, exp - currentLevelExp);
    const totalNeeded = nextLevelExp - currentLevelExp;

    return { current: progress, needed: totalNeeded };
}

/** 根据植物ID获取植物 */
function getPlantById(plantId) {
    return plantMap.get(plantId);
}

/** 根据服务端可能返回的植物 ID 或种子 ID 找到植物配置。 */
function getPlantByIdOrSeedId(id) {
    const numericId = Number(id) || 0;
    return plantMap.get(numericId) || seedToPlant.get(numericId);
}

/** 根据种子ID获取植物 */
function getPlantBySeedId(seedId) {
    return seedToPlant.get(seedId);
}

/** 根据植物ID获取植物名 */
function getPlantName(plantId) {
    const plant = plantMap.get(plantId);
    return plant ? plant.name : `植物${  plantId}`;
}

/** 只返回配置中确认过的名称；未知时返回空串，供服务端名称优先的展示链路使用。 */
function getKnownPlantName(plantId) {
    return getPlantByIdOrSeedId(plantId)?.name || '';
}

/** 根据种子ID获取植物名 */
function getPlantNameBySeedId(seedId) {
    const plant = seedToPlant.get(seedId);
    if (plant) return plant.name;
    const itemName = seedItemMap.get(Number(seedId) || 0)?.name;
    if (itemName) {
        const value = String(itemName);
        return value.endsWith('种子') ? value.slice(0, -2) : value;
    }
    return `种子${  seedId}`;
}

function normalizeDisplayName(value) {
    return String(value || '')
        .replace(/\s+/g, '')
        .replace(/种子$/, '')
        .toLowerCase();
}

/**
 * 获取植物生长总时间（秒）
 * @param {number} plantId - 植物ID
 * @returns {number} 总生长秒数
 */
function getPlantGrowTime(plantId) {
    const plant = plantMap.get(plantId);
    if (!plant || !plant.grow_phases) return 0;

    const phases = plant.grow_phases.split(';').filter(Boolean);
    let totalSeconds = 0;
    for (const phase of phases) {
        const match = phase.match(/:(\d+)/);
        if (match) {
            totalSeconds += Number.parseInt(match[1]);
        }
    }
    return totalSeconds;
}

/**
 * 解析官方 Plant.grow_phases。官方客户端把每项转换成内部 phase_id；
 * 服务端响应的 phase 与该内部 ID 匹配，常规阶段按一基顺序排列。
 */
function getPlantGrowPhases(plantId) {
    const plant = plantMap.get(Number(plantId) || 0);
    if (!plant || !plant.grow_phases) return [];

    return String(plant.grow_phases)
        .split(';')
        .filter(Boolean)
        .map((value, index) => {
            const separator = value.lastIndexOf(':');
            const name = separator >= 0 ? value.slice(0, separator) : value;
            const duration = separator >= 0 ? Number(value.slice(separator + 1)) || 0 : 0;
            return { index, name, duration };
        });
}

/**
 * 格式化生长时间
 * @param {number} seconds - 秒数
 * @returns {string} 格式化后的时间字符串
 */
function formatGrowTime(seconds) {
    if (seconds < 60) return `${seconds  }秒`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)  }分钟`;

    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return minutes > 0 ? `${hours  }小时${  minutes  }分` : `${hours  }小时`;
}

/** 获取植物种植经验 */
function getPlantExp(plantId) {
    const plant = plantMap.get(plantId);
    return plant ? plant.exp : 0;
}

/**
 * 获取种子收获信息
 * @param {number} seedId - 种子ID
 * @returns {{expPerSeason: number, seasons: number, incomePerSeason: number}} 单季经验、收获季数和单季收益
 */
function getSeedHarvestInfo(seedId) {
    const plant = seedToPlant.get(seedId);
    if (!plant) {
        return { expPerSeason: 0, seasons: 1, incomePerSeason: 0 };
    }

    const expPerSeason = plant.exp || 0;
    const seasons = plant.seasons || 1;
    const fruitCount = (plant.fruit && plant.fruit.count) || 0;

    // 通过种子ID的末位匹配果实价格
    const seedIdStr = String(seedId);
    const suffix = seedIdStr.slice(-4);
    let fruitUnitPrice = 0;

    for (const [itemId, itemInfo] of itemInfoMap) {
        // type === 4 表示果实类型物品
        if (Number(itemInfo.type) === 4) {
            const itemIdStr = String(itemId);
            if (itemIdStr.endsWith(suffix)) {
                fruitUnitPrice = Number(itemInfo.price) || 0;
                break;
            }
        }
    }

    const incomePerSeason = fruitUnitPrice * fruitCount;
    return { expPerSeason, seasons, incomePerSeason };
}

/** 根据果实ID获取果实名 */
function getFruitName(fruitId) {
    const plant = fruitToPlant.get(fruitId);
    return plant ? plant.name : `果实${  fruitId}`;
}

/** 根据果实ID获取植物 */
function getPlantByFruitId(fruitId) {
    return fruitToPlant.get(fruitId);
}

/** 获取所有种子列表 */
function getAllSeeds() {
    return Array.from(seedToPlant.values()).map(plant => ({
        seedId: plant.seed_id,
        name: plant.name,
        requiredLevel: Number(plant.land_level_need) || 0,
        price: getSeedPrice(plant.seed_id),
        image: getSeedImageBySeedId(plant.seed_id)
    }));
}

/** 内部函数：根据ID映射种子图片 */
function getMappedSeedImage(id) {
    const numericId = Number(id) || 0;
    if (numericId <= 0 || isInvalidSeedId(numericId)) return '';

    // 先查种子图片映射
    const directImage = seedImageMap.get(numericId);
    if (directImage) return directImage;

    // 再通过物品的 asset_name 查找
    const itemInfo = itemInfoMap.get(numericId);
    const assetName = itemInfo && itemInfo.asset_name ? String(itemInfo.asset_name).trim() : '';
    if (!assetName) return '';

    return seedAssetImageMap.get(assetName) || seedBadgeMap.get(numericId) || '';
}

/** 根据种子ID获取图片 */
function getSeedImageBySeedId(seedId) {
    return getMappedSeedImage(seedId);
}

/** 按活动/服务端返回的名称寻找已随游戏资源导出的种子贴图。 */
function getSeedImageByName(name) {
    return seedNameImageMap.get(normalizeDisplayName(name)) || '';
}

/** 未知活动作物也至少使用游戏通用种子阶段贴图，不再显示空白占位。 */
function getFallbackPlantImageByPhase(phase = 1) {
    loadPlantPhaseManifest();
    const common = plantPhaseImageMap.get('__common');
    if (Number(phase) === 1) return common?.seed || '';
    return common?.seed || '';
}

/**
 * 重新加载官方植物阶段图片清单。导出工具更新 manifest 后无需重启服务。
 */
function loadPlantPhaseManifest(force = false) {
    if (!plantPhaseManifestPath) return;
    try {
        const stat = fs.statSync(plantPhaseManifestPath);
        if (!force && stat.mtimeMs === plantPhaseManifestMtimeMs) return;
        const manifest = JSON.parse(fs.readFileSync(plantPhaseManifestPath, 'utf8'));
        const nextMap = new Map();
        for (const [assetName, phases] of Object.entries(manifest)) {
            nextMap.set(assetName, phases || {});
        }
        plantPhaseImageMap.clear();
        for (const [assetName, phases] of nextMap) plantPhaseImageMap.set(assetName, phases);
        plantPhaseManifestMtimeMs = stat.mtimeMs;
        console.warn(`[配置] 已加载植物阶段图片映射 (${  plantPhaseImageMap.size  } 种)`);
    } catch (err) {
        if (force || err.code !== 'ENOENT') {
            console.warn('[配置] 加载 plant_images 失败:', err.message);
        }
    }
}

/**
 * 根据植物ID和当前阶段获取官方植物图片
 * @returns {string} 可公开访问的阶段图片URL，未导出时为空字符串
 */
function getPlantImageByPhase(plantId, phase) {
    loadPlantPhaseManifest();
    // 客户端的种子阶段共用 plant Bundle 中 model/v4/zhongzi，不使用各作物的发芽图。
    if (Number(phase) === 1) {
        const commonImages = plantPhaseImageMap.get('__common');
        return commonImages && commonImages.seed || '';
    }
    const plant = getPlantByIdOrSeedId(plantId);
    if (!plant) return getFallbackPlantImageByPhase(phase);
    const seedId = Number(plant.seed_id) || 0;
    const itemInfo = itemInfoMap.get(seedId);
    const assetName = String(
        plant.asset_name
        || (itemInfo && itemInfo.asset_name)
        || (seedId > 20000 ? `Crop_${seedId - 20000}` : `Plant_${plant.id}`)
    ).trim();
    if (!assetName) return getFallbackPlantImageByPhase(phase);
    const phases = plantPhaseImageMap.get(assetName);
    if (!phases) return getFallbackPlantImageByPhase(phase);
    const numericPhase = Number(phase) || 1;
    return phases[String(numericPhase)] || getFallbackPlantImageByPhase(phase);
}

/**
 * 根据当前变异组合解析客户端应展示的植物 ID。
 * mutant_effect_plant 格式示例：5:1120112:1;5_6:1129001:1。
 * 多效果组合优先于单效果，避免黄金+活动变异退化成普通黄金作物。
 */
function getMutantDisplayPlantId(plantId, mutantIds) {
    const numericPlantId = Number(plantId) || 0;
    if (!Array.isArray(mutantIds) || mutantIds.length === 0) return numericPlantId;
    const activeIds = new Set(mutantIds.map(id => Number(id) || 0).filter(id => id > 0));
    let currentPlantId = numericPlantId;
    const visited = new Set([currentPlantId]);

    // 部分组合通过两段映射完成，例如普通作物 -> 黄金作物 -> 黄金活动变异作物。
    for (let depth = 0; depth < 4; depth += 1) {
        const plant = plantMap.get(currentPlantId);
        const mapping = String(plant && plant.mutant_effect_plant || '').trim();
        if (!mapping) break;
        let bestMatch = null;
        for (const entry of mapping.split(';')) {
            const [effectKey, targetIdText] = entry.split(':');
            const effectIds = String(effectKey || '')
                .split('_')
                .map(id => Number(id) || 0)
                .filter(id => id > 0);
            const targetId = Number(targetIdText) || 0;
            if (!targetId || effectIds.length === 0 || !effectIds.every(id => activeIds.has(id))) continue;
            if (!bestMatch || effectIds.length > bestMatch.effectCount) {
                bestMatch = { effectCount: effectIds.length, targetId };
            }
        }
        if (!bestMatch || visited.has(bestMatch.targetId)) break;
        currentPlantId = bestMatch.targetId;
        visited.add(currentPlantId);
    }
    return currentPlantId;
}

/** 获取变异作物阶段图，缺少专属导出图时回退到原作物。 */
function getMutantPlantImageByPhase(plantId, mutantIds, phase) {
    const displayPlantId = getMutantDisplayPlantId(plantId, mutantIds);
    return getPlantImageByPhase(displayPlantId, phase) || getPlantImageByPhase(plantId, phase);
}

/** 根据物品ID获取图片 */
function getItemImageById(itemId) {
    const numericId = Number(itemId) || 0;
    if (numericId <= 0 || isInvalidSeedId(numericId)) return '';

    const staticImage = staticItemImageMap.get(numericId);
    if (staticImage && !genericFallbackItemIds.has(numericId)) return staticImage;

    const tryGetImage = (targetId) => {
        const img = seedImageMap.get(targetId);
        if (img) return img;
        const info = itemInfoMap.get(targetId);
        const explicitImage = String(info && info.image || '').trim();
        if (explicitImage.startsWith('/game-config/') || explicitImage.startsWith('/activity/')) {
            return explicitImage;
        }
        const assetName = info && info.asset_name ? String(info.asset_name) : '';
        if (assetName) {
            const assetImg = seedAssetImageMap.get(assetName);
            if (assetImg) return assetImg;
        }
        return seedBadgeMap.get(targetId) || '';
    };

    // 1. 先直接查找
    let image = tryGetImage(numericId);
    if (image) return image;

    // 2. 尝试通过果实ID找到植物，再用种子ID查找
    const plant = getPlantByFruitId(numericId);
    if (plant && plant.seed_id) {
        image = tryGetImage(plant.seed_id);
        if (image) return image;
    }

    // 3. 查找装扮道具图片映射
    const skinImg = skinDetailImageMap.get(numericId);
    if (skinImg) return skinImg;

    // 活动道具可能只有在线说明里的名称，没有及时进入静态 ItemInfo；
    // 资源文件名仍可能包含同名贴图，按名称补一次映射。
    const namedImage = getSeedImageByName(itemInfoMap.get(numericId)?.name);
    if (namedImage) return namedImage;

    return staticImage || '';
}

/** 根据物品ID获取物品信息 */
function getItemById(itemId) {
    return itemInfoMap.get(Number(itemId) || 0);
}

/**
 * 将当前官方活动回包中的已确认道具名称合并到运行时索引。
 * 这不会写入仓库或猜测植物关系；它只让当天背包/种植策略立即认识
 * ActivityService.List/GetGroup 明确下发的道具，下一次进程启动再由活动扫描重建。
 */
function registerRuntimeItem(itemId, metadata = {}) {
    const id = Number(itemId) || 0;
    const name = String(metadata.name || '').trim();
    if (id <= 0 || !name) return null;
    const current = itemInfoMap.get(id) || {};
    const { image: rawImage, ...safeMetadata } = metadata || {};
    const itemType = Number(metadata.type ?? current.type) || 0;
    const isSeed = itemType > 0 ? itemType === 5
        : String(metadata.interaction_type || current.interaction_type || '').toLowerCase() === 'plant'
            || name.endsWith('种子');
    const safeImage = String(rawImage || '').trim();
    const next = {
        ...current,
        ...safeMetadata,
        id,
        name,
        ...(safeImage.startsWith('/game-config/') || safeImage.startsWith('/activity/')
            ? { image: safeImage }
            : {}),
        ...(isSeed ? { type: 5, interaction_type: 'plant' } : {}),
    };
    itemInfoMap.set(id, next);
    if (isSeed) seedItemMap.set(id, next);
    else seedItemMap.delete(id);
    return next;
}

/** 判断是否是种子物品 */
function isSeedItem(itemId) {
    return seedItemMap.has(Number(itemId) || 0);
}

/** 图标仍是官方通用回退（非专属官方图）的物品 ID 列表；非空=有图标缺口。 */
function getGenericFallbackItemIds() {
    return Array.from(genericFallbackItemIds).filter(id => !getMappedSeedImage(id));
}

/** 获取种子价格 */
function getSeedPrice(seedId) {
    const item = seedItemMap.get(Number(seedId) || 0);
    return item ? Number(item.price) || 0 : 0;
}

/** 获取种子所需等级 */
function getSeedLevel(seedId) {
    const item = seedItemMap.get(Number(seedId) || 0);
    return item ? Number(item.level) || 0 : 0;
}

/** 获取果实单价 */
function getFruitPrice(fruitId) {
    const item = itemInfoMap.get(Number(fruitId) || 0);
    if (!item || item.catalogOnly || item.sell_cond || item.cond_sells || typeof item.sells !== 'string') return 0;
    const directGold = /^1001:(\d+)$/.exec(item.sells);
    const price = Number(directGold?.[1]);
    return Number.isSafeInteger(price) ? price : 0;
}

/** 根据种子ID获取果实层级 */
function getFruitLayerBySeedId(seedId) {
    const numericSeedId = Number(seedId) || 0;
    const plant = seedToPlant.get(numericSeedId);
    if (!plant) {
        console.warn(`[getFruitLayerBySeedId] 未找到种子ID ${  numericSeedId  } 对应的植物`);
        return 0;
    }
    if (!plant.fruit || !plant.fruit.id) {
        console.warn(`[getFruitLayerBySeedId] 种子ID ${  numericSeedId  } 的植物没有果实信息`);
        return 0;
    }

    const fruitId = Number(plant.fruit.id) || 0;
    const fruitItem = itemInfoMap.get(fruitId);
    if (!fruitItem) {
        console.warn(`[getFruitLayerBySeedId] 未找到果实ID ${  fruitId  } 的物品信息`);
        return 0;
    }

    return Number(fruitItem.layer) || 0;
}

/** 根据果实ID获取果实层级 */
function getFruitLayerByFruitId(fruitId) {
    const numericFruitId = Number(fruitId) || 0;
    const fruitItem = itemInfoMap.get(numericFruitId);
    if (!fruitItem) return 0;
    return Number(fruitItem.layer) || 0;
}

/** 获取所有植物列表 */
function getAllPlants() {
    return Array.from(plantMap.values());
}

/** 根据变异效果ID获取变异效果 */
function getMutantEffectById(mutantId) {
    return mutantEffectMap.get(Number(mutantId) || 0);
}

/** 根据图标获取变异效果 */
function getMutantEffectByIcon(icon) {
    return mutantEffectByIconMap.get(String(icon || ''));
}

/** 获取所有变异效果 */
function getAllMutantEffects() {
    return mutantEffectConfig || [];
}

/** 根据多个变异效果ID批量获取 */
function getMutantEffectsByIds(ids) {
    if (!Array.isArray(ids)) return [];
    return ids
        .map(id => mutantEffectMap.get(Number(id) || 0))
        .filter(effect => effect !== undefined);
}

// 启动时加载配置
loadConfigs();

module.exports = {
    loadConfigs,
    getAllPlants,
    getAllSeeds,
    getLevelExpTable,
    getLevelExpProgress,
    getPlantById,
    getPlantByIdOrSeedId,
    getPlantBySeedId,
    getPlantName,
    getKnownPlantName,
    getPlantNameBySeedId,
    getPlantGrowTime,
    getPlantGrowPhases,
    getPlantExp,
    formatGrowTime,
    getSeedHarvestInfo,
    getFruitName,
    getPlantByFruitId,
    getItemById,
    registerRuntimeItem,
    getItemImageById,
    getGenericFallbackItemIds,
    isSeedItem,
    getSeedPrice,
    getFruitPrice,
    getFruitLayerBySeedId,
    getFruitLayerByFruitId,
    getSeedImageBySeedId,
    getSeedImageByName,
    getPlantImageByPhase,
    getMutantDisplayPlantId,
    getMutantPlantImageByPhase,
    getSeedLevel,
    getMutantEffectById,
    getMutantEffectByIcon,
    getAllMutantEffects,
    getMutantEffectsByIds
};
