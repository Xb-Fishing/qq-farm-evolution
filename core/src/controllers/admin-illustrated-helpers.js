const {
  getFruitLayerByFruitId,
  getItemById,
  getItemImageById,
  getPlantByFruitId,
} = require("../config/gameConfig");
const { getNongmeSeedImageUrl } = require("../services/nongme-plant-data");
const { toNum } = require("../utils/utils");
const { decimalOf, shopPanelFields, shopRequiredLevel } = require("../services/manual-commerce");

const SEED_SHOP_TYPE = 2;

function getUserLevel(provider, accountId) {
  const status = provider.getStatus(accountId);
  return status?.status?.level || 0;
}

async function getSeedShopGoodsMap({
  provider,
  accountId,
  adminLogger,
  tolerateFailure = false,
}) {
  try {
    const shopInfo = await provider.getShopInfo(accountId, SEED_SHOP_TYPE);
    const goodsList = shopInfo?.goods_list || [];
    const seedGoodsMap = new Map();

    for (const goods of goodsList) {
      const itemId = Number(decimalOf(goods.item_id));
      let fields;
      try {
        fields = shopPanelFields(goods, "seed", shopRequiredLevel(goods));
      } catch (err) {
        if (err.code !== "COMMERCE_COND") throw err;
        continue;
      }
      if (Number.isSafeInteger(itemId) && itemId > 0 && fields.goodsIdDec !== "0" && fields.quoteKnown && goods.unlocked === true) {
        const goodsId = Number(fields.goodsIdDec);
        seedGoodsMap.set(itemId, {
          goodsId: Number.isSafeInteger(goodsId) ? goodsId : fields.goodsIdDec,
          price: Number(fields.priceDec),
          priceDec: fields.priceDec,
          quoteFingerprint: fields.quoteFingerprint,
          shopSnapshotId: shopInfo.purchaseSnapshotId,
        });
      }
    }

    adminLogger.info("种子商店映射", {
      sampleItems: goodsList.slice(0, 3).map(goods => ({
        goodsId: toNum(goods.id),
        itemId: toNum(goods.item_id),
        price: toNum(goods.price),
        unlocked: goods.unlocked,
      })),
      mapSize: seedGoodsMap.size,
    });

    return seedGoodsMap;
  } catch (err) {
    if (!tolerateFailure) throw err;

    adminLogger.warn("获取种子商店失败，跳过可购买判断", {
      error: err.message,
    });
    return new Map();
  }
}

function getPlantSeedInfo(fruitId, nongmePlant) {
  const plant = getPlantByFruitId(fruitId);
  const seedId = plant?.seed_id || nongmePlant?.seed_id || 0;
  const seedLevel =
    (seedId > 0 ? getItemById(seedId)?.level || 0 : 0) ||
    toNum(nongmePlant?.level) ||
    0;

  return {
    seedId,
    seedLevel,
  };
}

function buildIllustratedItem(
  rawItem,
  { seedGoodsMap, userLevel, adminLogger, nongmeFruitMap },
) {
  const fruitId = toNum(rawItem.seed_id) || 0;
  const fruitConfig = getItemById(fruitId);
  const nongmePlant = nongmeFruitMap?.get(fruitId);
  const { seedId, seedLevel } = getPlantSeedInfo(fruitId, nongmePlant);
  const unlocked = !!rawItem.unlocked;
  const seedGoods = seedGoodsMap.get(seedId);
  const goodsId = seedGoods?.goodsId || 0;
  const price = seedGoods?.price || 0;
  const canBuy =
    !unlocked &&
    seedId > 0 &&
    seedLevel > 0 &&
    userLevel >= seedLevel &&
    !!seedGoods;

  if (!unlocked && seedId > 0) {
    adminLogger.info("图鉴可购买检查", {
      fruitId,
      seedId,
      seedLevel,
      userLevel,
      hasGoods: !!seedGoods,
      goodsId,
      price,
    });
  }

  return {
    seedId: fruitId,
    illustratedTier: toNum(rawItem.illustrated_tier ?? rawItem.illustratedTier) || 0,
    unlocked,
    plantedCount: toNum(rawItem.planted_count) || 0,
    harvestCount: toNum(rawItem.harvest_count) || 0,
    name: fruitConfig?.name || nongmePlant?.name || `果实${  fruitId}`,
    image: getItemImageById(fruitId) || getNongmeSeedImageUrl(seedId),
    level: Number(fruitConfig?.level) || Number(nongmePlant?.level) || 0,
    layer: getFruitLayerByFruitId(fruitId),
    canBuy,
    goodsId,
    price,
    priceDec: seedGoods?.priceDec,
    seedLevel,
  };
}

function sortIllustratedItems(items) {
  return [...(items || [])].sort((left, right) => {
    const tierDiff =
      (toNum(left.illustratedTier) || Number.MAX_SAFE_INTEGER) -
      (toNum(right.illustratedTier) || Number.MAX_SAFE_INTEGER);
    if (tierDiff !== 0) return tierDiff;
    return (toNum(left.seedId) || 0) - (toNum(right.seedId) || 0);
  });
}

function summarizeIllustratedItems(items) {
  return {
    total: items.length,
    unlocked: items.filter(item => item.unlocked).length,
    locked: items.filter(item => !item.unlocked).length,
    canBuy: new Set(items.filter(item => item.canBuy).map(item => item.goodsId)).size,
  };
}

function collectBuyableIllustratedItems(
  rawItems,
  { seedGoodsMap, userLevel, nongmeFruitMap },
) {
  const buyableItems = [];
  const seenGoods = new Set();

  for (const rawItem of rawItems || []) {
    const fruitId = toNum(rawItem.seed_id) || 0;
    if (rawItem.unlocked) continue;

    const nongmePlant = nongmeFruitMap?.get(fruitId);
    const { seedId, seedLevel } = getPlantSeedInfo(fruitId, nongmePlant);
    if (seedId <= 0 || seedLevel <= 0 || userLevel < seedLevel) continue;

    const seedGoods = seedGoodsMap.get(seedId);
    if (!seedGoods || seenGoods.has(seedGoods.goodsId)) continue;
    seenGoods.add(seedGoods.goodsId);

    buyableItems.push({
      fruitId,
      seedId,
      goodsId: seedGoods.goodsId,
      price: seedGoods.price,
      seedLevel,
      name: getItemById(fruitId)?.name || nongmePlant?.name || `果实${  fruitId}`,
    });
  }

  return buyableItems;
}

module.exports = {
  collectBuyableIllustratedItems,
  getSeedShopGoodsMap,
  getUserLevel,
  buildIllustratedItem,
  sortIllustratedItems,
  summarizeIllustratedItems,
};
