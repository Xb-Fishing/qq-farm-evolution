
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  sendPlantRequest = require('./business-state').wrapBusinessFunction('services/farm-api.js:sendPlantRequest', sendPlantRequest);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getAllLands = require('./business-state').wrapBusinessFunction('services/farm-api.js:getAllLands', getAllLands);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  harvest = require('./business-state').wrapBusinessFunction('services/farm-api.js:harvest', harvest);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  waterLand = require('./business-state').wrapBusinessFunction('services/farm-api.js:waterLand', waterLand);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  farming = require('./business-state').wrapBusinessFunction('services/farm-api.js:farming', farming);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  weedOut = require('./business-state').wrapBusinessFunction('services/farm-api.js:weedOut', weedOut);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  insecticide = require('./business-state').wrapBusinessFunction('services/farm-api.js:insecticide', insecticide);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  fertilize = require('./business-state').wrapBusinessFunction('services/farm-api.js:fertilize', fertilize);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  removePlant = require('./business-state').wrapBusinessFunction('services/farm-api.js:removePlant', removePlant);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  upgradeLand = require('./business-state').wrapBusinessFunction('services/farm-api.js:upgradeLand', upgradeLand);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  unlockLand = require('./business-state').wrapBusinessFunction('services/farm-api.js:unlockLand', unlockLand);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getShopProfiles = require('./business-state').wrapBusinessFunction('services/farm-api.js:getShopProfiles', getShopProfiles);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getSeedShopId = require('./business-state').wrapBusinessFunction('services/farm-api.js:getSeedShopId', getSeedShopId);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getShopInfo = require('./business-state').wrapBusinessFunction('services/farm-api.js:getShopInfo', getShopInfo);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  buyGoods = require('./business-state').wrapBusinessFunction('services/farm-api.js:buyGoods', buyGoods);
}
const { sendMsgAsync: nativeSendMsgAsync, getUserState, networkEvents, getWs } = require('../utils/network');
const ownQuietPriority = require('./own-quiet-priority');
const sendMsgAsync = ownQuietPriority.wrapSend(nativeSendMsgAsync);
const { types, waitForProtoReady } = require('../utils/proto');
const { toLong } = require('../utils/utils');
const Long = require('long');

/**
 * 精确 64 位编码：面板手动购买可能携带十进制字符串价格/数量，
 * Long.fromString 全精度保留；小整数沿用 toLong 语义。畸形值就地失败。
 */
function exactLong(value) {
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Long.fromString(value);
  if (typeof value === 'number' && Number.isInteger(value)) return Long.fromNumber(value);
  if (Long.isLong(value)) return value;
  return toLong(value); // 旧自动化路径兜底（沿用既有 fromNumber 语义）
}

/** 普通化肥 ID */
const NORMAL_FERTILIZER_ID = 1011;
/** 有机化肥 ID */
const ORGANIC_FERTILIZER_ID = 1012;

// ─── 操作次数限制回调 ───

let onOperationLimitsUpdate = null;
function setOperationLimitsCallback(callback) {
  onOperationLimitsUpdate = callback;
}

// ─── 内部辅助 ───

/** 发送种植相关请求（通用） */
async function sendPlantRequest(ReqType, ReplyType, method, landIds, hostGid) {
  const payload = ReqType.encode(ReqType.create({
    land_ids: landIds,
    host_gid: toLong(hostGid)
  })).finish();
  const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', method, payload);
  return ReplyType.decode(body);
}

// ─── 农场 API ───

/** 获取所有地块数据 */
async function getAllLands() {
  const payload = types.AllLandsRequest.encode(types.AllLandsRequest.create({})).finish();
  const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'AllLands', payload);
  const reply = types.AllLandsReply.decode(body);
  if (reply.operation_limits && onOperationLimitsUpdate) {
    onOperationLimitsUpdate(reply.operation_limits);
  }
  return reply;
}

function sameHarvestBinding(accountId, gid, selection) {
  const current = require('../models/store').getHarvestLink(accountId);
  return String(getUserState().gid) === gid
    && (current.linkId || null) === (selection.linkId || null)
    && (current.mainAccountId || null) === (selection.mainAccountId || null);
}

function noLinkedHarvest() {
  return { land: [], items: [], linkedHarvestLandIds: [] };
}

async function verifyHarvestedLands(reply, selection) {
  const { cropStamp } = require('./linked-harvest');
  const { PlantPhase } = require('../config/config');
  const { getCurrentPhase } = require('./plant-phase');
  const wanted = new Set(selection.ids);
  const confirmed = new Map();

  function readLands(lands, fullSnapshot) {
    for (const land of lands || []) {
      const id = Number(land.id);
      if (!wanted.has(id) || confirmed.has(id) || !selection.crops?.[id]) continue;
      const plant = land.plant;
      if (!plant) {
        // An incremental reply can omit the plant even when the land is still occupied.
        if (fullSnapshot && land.unlocked && !Number(land.master_land_id)) confirmed.set(id, land);
        continue;
      }
      const phase = getCurrentPhase(plant.phases, false, '', plant.id)?.phase;
      if (phase === PlantPhase.DEAD) {
        confirmed.set(id, land);
        continue;
      }
      if (!cropStamp(plant) || !(phase >= PlantPhase.SEED && phase <= PlantPhase.MATURE)) continue;
      const [previousPlant, previousSeason, previousStart] = selection.crops[id].split('/');
      const changedCrop = String(plant.id) !== previousPlant;
      const changedSeason = Number(plant.season) > 0 && Number(previousSeason) > 0 && String(plant.season) !== previousSeason;
      // A timestamp update alone is inconclusive if the same crop and season are still mature.
      const startedGrowing = phase < PlantPhase.MATURE && String(plant.phases[0].begin_time) !== previousStart;
      if (changedCrop || changedSeason || startedGrowing) confirmed.set(id, land);
    }
  }

  readLands(reply.land, false);
  if (confirmed.size < wanted.size) {
    // Keep the proof already returned by Harvest if the follow-up read is unavailable.
    const snapshot = await getAllLands().catch(() => null);
    readLands(snapshot?.lands, true);
  }
  const confirmedIds = selection.ids.filter(id => confirmed.has(id));
  reply.land = confirmedIds.map(id => confirmed.get(id));
  return confirmedIds;
}

/** 一键收获 */
async function harvest(landIds, { all = true, exactCrop, checkCurrent, beforeDispatch } = {}) {
  const userState = getUserState();
  const gid = String(userState.gid);
  const accountId = process.env.FARM_ACCOUNT_ID;
  const { linkedHarvest } = require('./linked-harvest');
  let selection = { ids: landIds, linked: false };
  let sendOptions;
  if (accountId) {
    const { PlantPhase } = require('../config/config');
    const { getCurrentPhase } = require('./plant-phase');
    const supportsGuard = require('../runtime/linked-account-wire').supportsLinkedHarvestGuard();
    if (!supportsGuard && require('../models/store').getHarvestLink(accountId).mainAccountId) return noLinkedHarvest();
    const readForSelection = checkCurrent ? async () => {
      const snapshot = await getAllLands();
      checkCurrent();
      return snapshot;
    } : getAllLands;
    selection = await linkedHarvest.select(accountId, userState.gid, landIds, readForSelection,
      plant => getCurrentPhase(plant.phases, false, '', plant.id)?.phase === PlantPhase.MATURE,
      require('../utils/utils').log);
    if (exactCrop && selection.linked && selection.ids.length && selection.crops?.[landIds[0]] !== exactCrop) {
      return { land: [], items: [], exactHarvestLandIds: [], cropChanged: true };
    }
    // A selection based on an earlier binding cannot dispatch a write.
    if (!sameHarvestBinding(accountId, gid, selection) || (selection.linked && (!supportsGuard || !selection.ids.length))) {
      return noLinkedHarvest();
    }
    if (supportsGuard) {
      sendOptions = { linkedHarvestGuard: { role: 'owner', smallId: accountId,
        linkId: selection.linkId || null, mainId: selection.mainAccountId || null, gameGid: gid } };
    }
  }
  const payload = types.HarvestRequest.encode(types.HarvestRequest.create({
    land_ids: selection.ids,
    host_gid: toLong(userState.gid),
    is_all: selection.linked || exactCrop ? false : all
  })).finish();
  if (beforeDispatch) {
    await beforeDispatch();
    if (accountId && !sameHarvestBinding(accountId, gid, selection)) return noLinkedHarvest();
  }
  let reply;
  try {
    const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'Harvest', payload, undefined, sendOptions);
    reply = types.HarvestReply.decode(body);
  } catch (err) {
    if (selection.linked) err.linkedHarvestAttemptedLandIds = selection.ids;
    throw err;
  }
  if (!selection.linked && !exactCrop) return reply;
  if (accountId && !sameHarvestBinding(accountId, gid, selection)) return noLinkedHarvest();
  const confirmedIds = await verifyHarvestedLands(reply, selection.linked ? selection
    : { ids: selection.ids, crops: { [landIds[0]]: exactCrop } });
  if (accountId && !sameHarvestBinding(accountId, gid, selection)) return noLinkedHarvest();
  if (selection.linked) {
    reply.linkedHarvestLandIds = confirmedIds;
    if (exactCrop) reply.linkedHarvestAttemptedLandIds = selection.ids;
    linkedHarvest.clearConfirmed(confirmedIds);
  } else reply.exactHarvestLandIds = confirmedIds;
  return reply;
}

/** 浇水 */
async function waterLand(landIds) {
  const userState = getUserState();
  return sendPlantRequest(types.WaterLandRequest, types.WaterLandReply, 'WaterLand', landIds, userState.gid);
}

/** 一键务农（浇水/除草/除虫） */
async function farming(landIds) {
  const userState = getUserState();
  return sendPlantRequest(types.FarmingRequest, types.FarmingReply, 'Farming', landIds, userState.gid);
}

/** 除草 */
async function weedOut(landIds) {
  const userState = getUserState();
  return sendPlantRequest(types.WeedOutRequest, types.WeedOutReply, 'WeedOut', landIds, userState.gid);
}

/** 除虫 */
async function insecticide(landIds) {
  const userState = getUserState();
  return sendPlantRequest(types.InsecticideRequest, types.InsecticideReply, 'Insecticide', landIds, userState.gid);
}

/**
 * 施肥
 * @param {number[]} landIds - 地块 ID 列表
 * @param {number} fertilizerId - 化肥类型（默认普通化肥）
 * @param {object} options - { reportPreviousStageRejection } 仅向自动普通肥路径透传该业务拒绝
 * @returns {number} 成功施肥次数
 */
async function fertilize(landIds, fertilizerId = NORMAL_FERTILIZER_ID, options = {}) {
  if (!landIds.length) return 0;
  if (landIds.length > 1) return (await fertilizeBatch(landIds, fertilizerId)).count;
  try {
    const ws = getWs?.();
    const reply = await sendFertilizerRequest(landIds, fertilizerId);
    if (reply?.body?.length) {
      try {
        const { updates } = require('./farm-batch').fertilizerReceipt(reply.body, landIds, fertilizerId);
        publishFertilizerUpdate(ws, updates);
      } catch { /* Older single-plot acknowledgements can omit land details. */ }
    }
    return 1;
  } catch (error) {
    if (options?.reportPreviousStageRejection === true && fertilizerId === NORMAL_FERTILIZER_ID
      && isPreviousStageFertilizerRejection(error)) throw error;
    return 0;
  }
}

function isPreviousStageFertilizerRejection(error) {
  return error?.isServerBusinessError === true && error.serverErrorCode === 1001025;
}

// Do not infer success from the number of submitted ids or count a slave
// plot twice. A partial receipt is final for this dispatch.
async function fertilizeBatch(landIds, fertilizerId) {
  const ids = [...new Set(landIds)];
  if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)
    || ![NORMAL_FERTILIZER_ID, ORGANIC_FERTILIZER_ID].includes(fertilizerId))
    throw new Error('施肥目标或肥料类型无效');
  const ws = getWs?.();
  const { body } = await sendFertilizerRequest(ids, fertilizerId);
  const receipt = require('./farm-batch').fertilizerReceipt(body, ids, fertilizerId);
  publishFertilizerUpdate(ws, receipt.updates);
  return receipt;
}

function publishFertilizerUpdate(ws, updates) {
  if (!ws || ws !== getWs?.() || !updates.length) return;
  try { networkEvents?.emit('ownFertilized', updates); }
  catch { /* Never retry a confirmed expense because a local observer failed. */ }
}

function sendFertilizerRequest(landIds, fertilizerId) {
  const payload = types.FertilizeRequest.encode(types.FertilizeRequest.create({
    land_ids: landIds.map(id => toLong(id)),
    fertilizer_id: toLong(fertilizerId)
  })).finish();
  return sendMsgAsync('gamepb.plantpb.PlantService', 'Fertilize', payload);
}

async function fertilizeOrganicOnce(landId) {
  const ws = getWs?.();
  const { body } = await sendFertilizerRequest([landId], ORGANIC_FERTILIZER_ID);
  const reply = require('./farm-batch').decodeFertilizer(body);
  const updates = (reply.land || []).filter(land => Number(land.id) === Number(landId));
  if (updates.length === 1) publishFertilizerUpdate(ws, updates);
  return reply;
}

async function removePlant(landIds) {
  const payload = types.RemovePlantRequest.encode(types.RemovePlantRequest.create({
    land_ids: landIds.map(id => toLong(id))
  })).finish();
  const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'RemovePlant', payload);
  return types.RemovePlantReply.decode(body);
}

/** 升级土地 */
async function upgradeLand(landId) {
  const payload = types.UpgradeLandRequest.encode(types.UpgradeLandRequest.create({
    land_id: toLong(landId)
  })).finish();
  const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'UpgradeLand', payload);
  return types.UpgradeLandReply.decode(body);
}

/**
 * 解锁土地
 * @param {number} landId - 土地 ID
 * @param {boolean} doShared - 是否使用共享解锁
 */
async function unlockLand(landId, doShared = false) {
  const payload = types.UnlockLandRequest.encode(types.UnlockLandRequest.create({
    land_id: toLong(landId),
    do_shared: !!doShared
  })).finish();
  const { body } = await sendMsgAsync('gamepb.plantpb.PlantService', 'UnlockLand', payload);
  return types.UnlockLandReply.decode(body);
}

/** 获取商店列表 */
async function getShopProfiles() {
  await waitForProtoReady();
  const payload = types.ShopProfilesRequest.encode(types.ShopProfilesRequest.create({})).finish();
  const { body } = await sendMsgAsync('gamepb.shoppb.ShopService', 'ShopProfiles', payload);
  return types.ShopProfilesReply.decode(body);
}

/** 种子商店 ID：协议与管理面板都已固定为 2 */
const cachedSeedShopId = 2;
async function getSeedShopId() {
  return cachedSeedShopId;
}

/** 获取商店商品信息 */
async function getShopInfo(shopId) {
  await waitForProtoReady();
  const payload = types.ShopInfoRequest.encode(types.ShopInfoRequest.create({
    shop_id: toLong(shopId)
  })).finish();
  const { body } = await sendMsgAsync('gamepb.shoppb.ShopService', 'ShopInfo', payload);
  // 道具商店还需要核验限时、折扣、展示条件和持有状态。沿用已支持这些字段的商店解码器。
  if (Number(shopId) === require('./ranch-forage').SEED_SHOP) return require('./ranch-codec').decode('ShopInfoReply', body);
  return types.ShopInfoReply.decode(body);
}

/**
 * 购买商品
 * @param {number|string} goodsId - 商品 ID（十进制字符串可保留 64 位精度）
 * @param {number|string} num - 购买数量（同上）
 * @param {number|string} price - 单价（同上）
 */
async function buyGoods(goodsId, num, price, beforeDispatch) {
  await waitForProtoReady();
  const payload = types.BuyGoodsRequest.encode(types.BuyGoodsRequest.create({
    goods_id: exactLong(goodsId),
    num: exactLong(num),
    price: exactLong(price)
  })).finish();
  beforeDispatch?.();
  const { body } = await sendMsgAsync('gamepb.shoppb.ShopService', 'BuyGoods', payload);
  require('./commerce-panels').shops.clear();
  return types.BuyGoodsReply.decode(body);
}

module.exports = {
  NORMAL_FERTILIZER_ID,
  ORGANIC_FERTILIZER_ID,
  fertilizeOrganicOnce,
  fertilizeBatch,
  setOperationLimitsCallback,
  getAllLands,
  harvest,
  waterLand,
  farming,
  weedOut,
  insecticide,
  fertilize,
  isPreviousStageFertilizerRejection,
  removePlant,
  upgradeLand,
  unlockLand,
  getShopInfo,
  buyGoods,
  getShopProfiles,
  getSeedShopId
};
