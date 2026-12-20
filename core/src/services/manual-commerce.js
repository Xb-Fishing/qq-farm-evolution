'use strict';

const crypto = require('node:crypto');
const {
  MAX_COUNT_PER_ORDER, MAX_JOURNAL_TARGETS, assertConfirmation, digest, quoteFingerprint, fail, decimalOf,
  assertPositiveInt, walletBalance, requireAffordable, commerceAccountKey, ownership,
  exclusive, safeTarget, readJournal, writeJournal, writeCommerceRecord, guardedWrite,
} = require('./commerce-ledger');
const {
  getSaleQualification, bagItemQuote, bagSalePanelState, saleHolds, bagSaleQuote, bagTarget,
  verifyBagSale,
} = require('./bag-sale');
const { guardedDogFeeding, getDogAutoFeedingAt, runDogAutoFeeding } = require('./dog-feeding');

function shopGoodsQuote({ goodsId, price, currencyId, itemId, itemCount, limitCount, boughtNum, requiredLevel, unlocked, conds = [] }) {
  return { goodsId: decimalOf(goodsId), price: decimalOf(price), currencyId: decimalOf(currencyId),
    itemId: decimalOf(itemId), itemCount: decimalOf(itemCount), limitCount: decimalOf(limitCount),
    boughtNum: decimalOf(boughtNum), requiredLevel: decimalOf(requiredLevel), unlocked: unlocked === true,
    conds: conds.map(row => [decimalOf(row.type), decimalOf(row.param)]) };
}
function shopPanelFields(goods, kind, requiredLevel = 0) {
  const currencyId = kind === 'decoration' || kind === 'pet' && Number(goods.item_id) === 90011 ? 1005 : 1001;
  const quote = shopGoodsQuote({ goodsId: goods.id, price: goods.price, currencyId, itemId: goods.item_id,
    itemCount: goods.item_count, limitCount: goods.limit_count, boughtNum: goods.bought_num,
    requiredLevel, unlocked: goods.unlocked, conds: goods.conds || [] });
  const valid = Object.entries(quote).filter(([key]) => !['conds', 'unlocked'].includes(key)).every(([, value]) => value !== '')
    && BigInt(quote.itemCount || 0) > 0n && quote.conds.every(([type, param]) => type === '1' && param !== '');
  return { goodsIdDec: quote.goodsId, priceDec: quote.price, itemCountDec: quote.itemCount,
    limitCountDec: quote.limitCount, boughtNumDec: quote.boughtNum, currencyId,
    quoteKnown: valid, quoteFingerprint: valid ? digest(quote) : '', shopKind: kind };
}
function shopRequiredLevel(goods) {
  let level = 0;
  for (const cond of goods.conds || []) {
    if (Number(cond.type) !== 1 || !decimalOf(cond.param)) throw fail('购买条件尚未核实', 'COMMERCE_COND');
    level = Math.max(level, Number(cond.param));
  }
  return level;
}

// A batch reuses the worker's own read snapshots, even after a purchase clears the panel cache.
const illustratedSnapshots = new Map();
let seedPurchaseRevision = 0;
async function readIllustratedPurchaseSnapshot(kind, read) {
  const owner = ownership();
  const revision = seedPurchaseRevision;
  const value = await read();
  if (!value || !owner.valid() || kind === 'seed' && revision !== seedPurchaseRevision) return value;
  for (const [id, snapshot] of illustratedSnapshots) {
    if (!snapshot.owner.valid() || snapshot.expiresAt <= Date.now()) illustratedSnapshots.delete(id);
  }
  while (illustratedSnapshots.size >= 32) illustratedSnapshots.delete(illustratedSnapshots.keys().next().value);
  const id = crypto.randomUUID();
  illustratedSnapshots.set(id, { kind, value, owner, expiresAt: Date.now() + 120_000, used: new Set() });
  return { ...value, purchaseSnapshotId: id };
}

function getIllustratedPurchaseRead(id, kind) {
  const snapshot = illustratedSnapshots.get(id);
  if (!snapshot || snapshot.kind !== kind || !snapshot.owner.valid()) {
    throw fail('购买读取的连接已失效，请刷新后核对', 'COMMERCE_OWNER');
  }
  if (snapshot.expiresAt <= Date.now()) throw fail('购买报价已过期，请重新读取', 'COMMERCE_SNAPSHOT_EXPIRED');
  return snapshot;
}

function getIllustratedPurchaseGoods(request, goodsId, count) {
  const { shopSnapshotId, illustratedSnapshotId, fruitId, seedId, seedLevel, expectedPrice } = request.illustrated;
  if (request.shopKind !== 'seed' || count !== '1' || !decimalOf(expectedPrice)) throw fail('图鉴购买参数无效', 'COMMERCE_ARGS');
  const shop = getIllustratedPurchaseRead(shopSnapshotId, 'seed');
  const illustrated = getIllustratedPurchaseRead(illustratedSnapshotId, 'illustrated');
  const entry = illustrated.value.items?.find(row => decimalOf(row.seed_id) === decimalOf(fruitId));
  const config = require('../config/gameConfig');
  const plant = config.getPlantByFruitId(Number(fruitId));
  const seed = plant?.seed_id || seedId; // The admin route supplies the existing nongme fallback for unmapped fruits.
  const requiredLevel = Number(config.getItemById(Number(seed))?.level) || Number(seedLevel);
  if (entry?.unlocked !== false || !Number.isSafeInteger(Number(seed)) || Number(seed) <= 0
    || decimalOf(seed) !== decimalOf(seedId) || !Number.isSafeInteger(requiredLevel) || requiredLevel <= 0) {
    throw fail('该图鉴条目已解锁或种子不匹配', 'COMMERCE_STALE');
  }
  const goods = shop.value.goods_list?.find(row => decimalOf(row.id) === goodsId);
  if (!goods || decimalOf(goods.item_id) !== decimalOf(seed)) throw fail('该商品与图鉴种子不匹配', 'COMMERCE_STALE');
  if (decimalOf(goods.price) !== decimalOf(expectedPrice)) throw fail('商品价格已变化，请刷新', 'COMMERCE_QUOTE_CHANGED');
  return { goods, requiredLevel, used: shop.used.has(goodsId) };
}

function invalidateSeedPurchaseQuotes(goodsId) {
  seedPurchaseRevision++;
  for (const snapshot of illustratedSnapshots.values()) {
    if (snapshot.kind === 'seed') snapshot.used.add(goodsId);
  }
}

// Acknowledgement retires exactly the reviewed claims. It sends no Sell RPC,
// and rotates this item's quote so an old browser request cannot be replayed.
async function reviewBagSale(request) {
  const id = assertPositiveInt(request?.id, '物品ID', 0x7FFFFFFF);
  if (request?.confirmed !== true || !Array.isArray(request.holds) || !request.holds.length || request.holds.length > MAX_JOURNAL_TARGETS)
    throw fail('请先核对游戏内库存，再确认这笔记录', 'COMMERCE_ARGS');
  const owner = ownership();
  return exclusive(async () => {
    const warehouse = require('./warehouse');
    const bag = await warehouse.getBag();
    if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
    if (!Array.isArray(bag?.item_bag?.items)) throw fail('无法核实当前库存，请刷新背包', 'COMMERCE_STALE');
    const journal = readJournal(owner.account);
    const quote = bagItemQuote(id, warehouse.getBagItems(bag), journal.saleReviews?.[id]);
    const holds = saleHolds(id, journal);
    if (digest(quote) !== request.quote || !holds.length || holds.length !== request.holds.length
      || !holds.every(hold => request.holds.includes(hold.token))) {
      warehouse.invalidatePanelBagCache();
      throw fail('库存或待核对的记录已变化，请重新打开背包', 'COMMERCE_STALE');
    }
    for (const hold of holds) delete journal.targets[bagTarget({ id, uid: hold.uid })];
    (journal.saleReviews ??= {})[id] = crypto.randomUUID();
    try { writeJournal(owner.account, journal); } catch { throw fail('核对记录保存失败，请刷新后核实', 'COMMERCE_PERSIST'); }
    warehouse.invalidatePanelBagCache();
    return { reviewed: holds.length };
  });
}

function recordMallFailure(failurePhase) {
  try { require('./daily-feedback').getDailyFeedback().record({ kind: 'runtime', domain: 'farm', category: 'runtime_error',
    operation: 'mall_purchase', failurePhase }); } catch { /* Diagnostic failure cannot alter trade ownership or retry semantics. */ }
}
async function guardedMallPurchase(request) {
  assertConfirmation(request);
  const goodsId = assertPositiveInt(request?.goodsId, '商品ID', 0x7FFFFFFF); const count = assertPositiveInt(request?.count, '份数', 99);
  const owner = ownership();
  return exclusive(async () => {
    let failurePhase = 'fresh_read';
    try {
    const mall = require('./mall');
    const list = await mall.getMallGoodsList(mall.mallSlotForGoods(goodsId));
    failurePhase = 'preflight';
    if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
    const offers = list.filter(row => decimalOf(row.goods_id) === goodsId);
    const entry = offers.length === 1 && mall.buildMallGoodsPanelEntry(offers[0], 0);
    if (!entry || !entry.catalogMapped || !entry.enabled || entry.expired || entry.invalidReason) throw fail('商品已变化、资格未知或不可购买，请刷新', 'COMMERCE_STALE');
    if (entry.quoteFingerprint !== request.quoteFingerprint) throw fail('价格、奖励或限购已变化，请重新确认', 'COMMERCE_QUOTE_CHANGED');
    failurePhase = 'write_pending';
    return await mall.placeMallOrder(owner, entry, count, request.operationId);
    } catch (error) {
      recordMallFailure(error?.code === 'COMMERCE_UNKNOWN' ? 'write_reply_unknown' : error?.code === 'COMMERCE_REJECTED' ? 'server_rejected' : failurePhase);
      throw error;
    }
  });
}
async function guardedShopPurchase(request) {
  assertConfirmation(request);
  const kind = request?.shopKind;
  if (!['seed', 'pet', 'decoration'].includes(kind)) throw fail('商店类型无效', 'COMMERCE_ARGS');
  const goodsId = assertPositiveInt(request.goodsId, '商品ID'); const count = assertPositiveInt(request.count, '份数', 99); const owner = ownership();
  return exclusive(async () => {
    const farm = require('./farm-api');
    let goods;
    let illustrated;
    const forage = require('./ranch-forage');
    if (kind === 'seed' && goodsId === forage.SEED_GOODS) {
      if (request.illustrated) throw fail('请从种子商店购买牧草种子', 'COMMERCE_STALE');
      const reply = await farm.getShopInfo(forage.SEED_SHOP);
      if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
      goods = forage.seedOffer(reply?.goods_list);
    } else if (request.illustrated) {
      illustrated = getIllustratedPurchaseGoods(request, goodsId, count);
      goods = illustrated.goods;
    } else if (kind === 'decoration') {
      if (![2130, 2131].includes(Number(goodsId))) throw fail('商品未下发', 'COMMERCE_STALE');
      const item = require('../config/gameConfig').getItemById(Number(goodsId));
      goods = { id: goodsId, item_id: goodsId, item_count: 1, price: item?.price, limit_count: 0, bought_num: 0, unlocked: true, conds: [] };
    } else {
      const reply = await farm.getShopInfo(kind === 'seed' ? 2 : 3);
      if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
      goods = reply?.goods_list?.find(row => decimalOf(row.id) === goodsId);
    }
    if (!goods || goods.unlocked !== true) throw fail('商品未解锁或已下架', 'COMMERCE_STALE');
    if (Number(goods.item_id) === forage.SEED && (kind !== 'seed' || goodsId !== forage.SEED_GOODS))
      throw fail('牧草种子商品已变化，请刷新', 'COMMERCE_STALE');
    const info = require('../config/gameConfig').getItemById(Number(goods.item_id));
    if (kind === 'seed' && Number(info?.type) !== 5 || kind === 'pet' && ![90011, 90002, 90003].includes(Number(goods.item_id))) throw fail('商品类型与当前商店不匹配', 'COMMERCE_STALE');
    const level = shopRequiredLevel(goods);
    const fields = shopPanelFields(goods, kind, level);
    if (!fields.quoteKnown || fields.quoteFingerprint !== request.quoteFingerprint) throw fail('商品价格、数量或条件已变化，请刷新', 'COMMERCE_QUOTE_CHANGED');
    if (Math.max(level, illustrated?.requiredLevel || 0) > Number(require('../utils/network').getUserState()?.level || 0)) throw fail('等级不足', 'COMMERCE_COND');
    if (BigInt(fields.limitCountDec) > 0n && BigInt(fields.limitCountDec) - BigInt(fields.boughtNumDec) < BigInt(count)) throw fail('剩余限购数量不足', 'COMMERCE_LIMIT');
    const beanWallet = fields.currencyId === 1005
      ? { goldBean: await require('./commerce-ledger').readGoldBean(owner) } : undefined;
    requireAffordable(fields.currencyId, fields.priceDec, count, beanWallet);
    const expected = BigInt(fields.itemCountDec) * BigInt(count);
    const payload = { kind, goodsId, count, quote: fields.quoteFingerprint,
      ...(illustrated ? { deliveryId: request.operationId } : {}) };
    return guardedWrite(owner, [`shop:${kind}:${goodsId}`], payload, request.operationId,
      () => farm.buyGoods(goodsId, count, fields.priceDec), reply => {
        if (!Array.isArray(reply?.get_items) || illustrated && !owner.valid()) return false;
        if (kind === 'seed' && goodsId === forage.SEED_GOODS) return owner.valid() && forage.seedReceipt(reply, count);
        const matches = reply.get_items.filter(row => decimalOf(row.id) === decimalOf(goods.item_id));
        return (!illustrated || reply.get_items.length === 1) && matches.some(row => decimalOf(row.count) === String(expected));
      }, () => {
        if (kind === 'seed') {
          invalidateSeedPurchaseQuotes(goodsId);
          require('./mall').invalidateRegularShopPanels();
        }
        require('./warehouse').invalidatePanelBagCache();
      }, { staleQuote: illustrated?.used, awaitReceiptDelivery: Boolean(illustrated) });
  });
}

async function acknowledgeIllustratedPurchase(request) {
  const goodsId = assertPositiveInt(request.goodsId, '商品ID');
  assertConfirmation(request);
  const owner = ownership();
  return exclusive(() => {
    const journal = readJournal(owner.account);
    const key = `shop:seed:${goodsId}`;
    const receipt = journal.receipts.find(row => row.id === request.operationId);
    const claim = journal.targets[key];
    const expected = digest({ kind: 'seed', goodsId, count: '1', quote: request.quoteFingerprint, deliveryId: request.operationId });
    const recordedReceipt = receipt?.digest === expected || claim?.receiptId === request.operationId;
    if (!owner.valid() || !recordedReceipt || claim && (claim.status !== 'declared' || claim.digest !== expected)) {
      throw fail('无法确认购买回执已交付，请刷新后核对', 'COMMERCE_PENDING');
    }
    if (claim) {
      delete journal.targets[key];
      writeJournal(owner.account, journal);
    }
    return { delivered: true };
  });
}
async function guardedBagSale(request) {
  assertConfirmation(request, true);
  if (!Array.isArray(request?.items) || !request.items.length || request.items.length > 100) throw fail('出售列表无效', 'COMMERCE_ARGS');
  const items = request.items.map(row => ({ id: assertPositiveInt(row?.id, '物品ID', 0x7FFFFFFF),
    uid: row?.uid == null || row.uid === 0 || row.uid === '0' ? '0' : assertPositiveInt(row.uid, '堆栈ID'), count: assertPositiveInt(row?.count, '数量') }));
  if (new Set(items.map(row => `${row.id}:${row.uid}`)).size !== items.length) throw fail('不能重复提交同一堆栈', 'COMMERCE_ARGS');
  if (items.some(row => typeof request.quotes?.[row.id] !== 'string' || !/^[a-f0-9]{64}$/.test(request.quotes[row.id]))) throw fail('缺少库存与售价确认', 'COMMERCE_ARGS');
  const owner = ownership();
  return exclusive(async () => {
    const warehouse = require('./warehouse');
    const bag = await warehouse.getBag();
    if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
    const journal = readJournal(owner.account);
    const stacks = warehouse.getBagItems(bag);
    const before = new Map();
    for (const item of items) {
      const quote = bagItemQuote(item.id, stacks, journal.saleReviews?.[item.id]);
      if (!quote.sellable || !quote.price || !quote.priceId || BigInt(quote.price) <= 0n) throw fail('该物品不具备已确认的出售资格', 'COMMERCE_NOT_SELLABLE');
      if (request.quotes?.[item.id] !== digest(quote)) {
        warehouse.invalidatePanelBagCache();
        throw fail('背包库存或售价已变化，请重新确认', 'COMMERCE_QUOTE_CHANGED');
      }
      const matches = quote.stacks.filter(row => row.uid === item.uid);
      if (matches.length !== 1 || matches[0].locked || !matches[0].count || BigInt(matches[0].count) < BigInt(item.count)) {
        warehouse.invalidatePanelBagCache();
        throw fail('所选果实已锁定、数量不足或堆栈已变化，请刷新背包', 'COMMERCE_STALE');
      }
      before.set(bagTarget(item), matches[0]);
    }
    const groups = [];
    for (const item of items) {
      let group = groups.find(rows => !rows.some(row => row.id === item.id));
      if (!group) groups.push(group = []);
      group.push(item);
    }
    if (groups.length > 1 && request.explicitBatch !== true) throw fail('跨堆栈出售须明确确认', 'COMMERCE_ARGS');
    for (const group of groups) {
      const quotes = Object.fromEntries(group.map(row => [row.id, request.quotes[row.id]]));
      const basis = digest(quotes);
      if (group.some(row => {
        const old = journal.targets[bagTarget(row)];
        return old && (old.status !== 'rejected' || old.basis === basis);
      })) throw fail('所选果实有一笔交易待核对，请刷新背包，点击该果实的「核对出售记录」', 'COMMERCE_PENDING');
    }
    const replies = [];
    const invalidate = () => {
      if (owner.valid()) warehouse.invalidatePanelBagCache();
    };
    for (let index = 0; index < groups.length; index++) {
      const group = groups[index];
      if (!owner.valid()) throw fail('账号连接已变化，已停止后续出售', 'COMMERCE_OWNER');
      const quotes = Object.fromEntries(group.map(row => [row.id, request.quotes[row.id]]));
      const reply = await guardedWrite(owner, group.map(bagTarget), { items: group, quotes }, `${request.operationId}_${index}`,
        () => warehouse.sellItems(group, send => {
          if (!owner.valid()) throw Object.assign(fail('账号连接已变化，已停止后续出售', 'COMMERCE_OWNER'), { isLocalRequestRejection: true });
          for (const row of group) {
            if (!before.get(bagTarget(row))?.goldPrice) continue;
            if (!getSaleQualification(row.id).extraGold)
              throw Object.assign(fail('活动果实售价已变化，请刷新', 'COMMERCE_QUOTE_CHANGED'), { isLocalRequestRejection: true });
          }
          return send();
        }),
        result => verifyBagSale(result, group, before, owner, warehouse.getBag), invalidate, { manualBagSale: true });
      if (owner.valid() && reply?.replayed !== true) {
        const total = group.reduce((sum, item) => sum + BigInt(item.count), 0n);
        if (total <= BigInt(Number.MAX_SAFE_INTEGER)) require('./stats').recordOperation('sell', Number(total));
      }
      replies.push(reply);
    }
    return replies.length === 1 ? replies[0] : replies;
  });
}

// Keep the public entry point for older callers while sharing one transaction ledger.
function withAutomaticBagSale(task) {
  return require('./bag-sale').withAutomaticBagSale(task, () => require('./warehouse').getBag());
}

if (process.env.FARM_SESSION_BUSINESS === '1') {
  const { wrapBusinessFunction } = require('./business-state');
  guardedMallPurchase = wrapBusinessFunction('commerce:mall', guardedMallPurchase); // eslint-disable-line no-func-assign
  guardedShopPurchase = wrapBusinessFunction('commerce:shop', guardedShopPurchase); // eslint-disable-line no-func-assign
  acknowledgeIllustratedPurchase = wrapBusinessFunction('commerce:illustrated-delivery', acknowledgeIllustratedPurchase); // eslint-disable-line no-func-assign
  reviewBagSale = wrapBusinessFunction('commerce:review-sale', reviewBagSale); // eslint-disable-line no-func-assign
  guardedBagSale = wrapBusinessFunction('commerce:sale', guardedBagSale); // eslint-disable-line no-func-assign
}
module.exports = { exclusive, safeTarget, writeCommerceRecord, bagSalePanelState, saleHolds, reviewBagSale, runDogAutoFeeding, getDogAutoFeedingAt, guardedDogFeeding, guardedMallPurchase, guardedShopPurchase, guardedBagSale, withAutomaticBagSale, decimalOf, assertPositiveInt,
  quoteFingerprint, shopGoodsQuote, shopPanelFields, shopRequiredLevel, readIllustratedPurchaseSnapshot, acknowledgeIllustratedPurchase,
  getSaleQualification, bagItemQuote, bagSaleQuote, walletBalance, commerceAccountKey, ownership, MAX_COUNT_PER_ORDER };
