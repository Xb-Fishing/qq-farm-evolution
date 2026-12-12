'use strict';

const crypto = require('node:crypto');
const {
  fail, assertConfirmation, decimalOf, assertPositiveInt, walletBalance, ownership, isCommerceBusy,
  exclusive, readJournal, writeJournal, guardedWrite,
} = require('./commerce-ledger');

// A lost AddFood reply must not permanently disable feeding. A subsequent
// independent observation may prove a debit or simply retire an obsolete goal.
// Never treat the latter as a reward, and never dispatch on a review turn.
function reviewDogFeed(owner, state) {
  const journal = readJournal(owner.account);
  const prior = journal.targets['bag:dog-feed'];
  if (!prior || !state.feedingEnabled || !owner.valid()) return null;
  const age = Date.now() - prior.at;
  if (age < 30000) return null;
  const proof = prior.dog;
  const food = proof && state.foods.find(row => row.id === proof.itemId);
  const elapsed = Math.ceil(age / 1000);
  const expected = food && proof.seconds + food.durationSeconds;
  const same = food && proof.dogId === state.currentDogId && proof.capacity === state.capacitySeconds;
  const debit = prior.status === 'declared' && same && /^[1-9]\d*$/.test(proof.stock)
    && BigInt(food.countDec) + 1n === BigInt(proof.stock)
    && state.protectionSeconds > 0 && state.protectionSeconds >= expected - elapsed - 5
    && state.protectionSeconds <= expected + 5;
  const protectedNow = state.protectionSeconds >= 6 * 3600;
  // Older records only stored a hash. Even the longest ration cannot cover
  // another cycle once its full lifetime has passed and the guard is empty.
  const expired = state.protectionSeconds === 0 && elapsed >= (expected || 5 * 86400) + 60;
  // A request lost before delivery has no receipt either. When the same dog
  // remains completely unprotected and its stock has not fallen, require two
  // fresh reads on separate turns before planning a new feeding.
  const stillEmpty = same && state.protectionSeconds === 0 && proof.stock === food.countDec
    && prior.status === 'declared' && elapsed > proof.seconds && !expired;
  if (stillEmpty && (!prior.emptyAt || prior.emptyAt > Date.now())) {
    prior.emptyAt = Date.now();
    writeJournal(owner.account, journal);
    return { skipped: true, reason: 'feed_rechecking' };
  }
  if (!stillEmpty && prior.emptyAt) {
    delete prior.emptyAt;
    writeJournal(owner.account, journal);
  }
  const emptyAgain = stillEmpty && age >= 120000 && Date.now() - prior.emptyAt >= 60000;
  if (stillEmpty && !emptyAgain) return { skipped: true, reason: 'feed_rechecking' };
  if (!debit && !protectedNow && !expired && !emptyAgain && prior.status !== 'rejected') return null;
  if (!owner.valid()) return null;
  if (debit && /^[\w-]{16,80}$/.test(proof.operationId)) {
    journal.receipts = [{ id: proof.operationId, digest: prior.digest }, ...journal.receipts].slice(0, 64);
  }
  delete journal.targets['bag:dog-feed'];
  writeJournal(owner.account, journal);
  const reason = debit ? 'feed_reconciled' : 'feed_replanned';
  require('../utils/utils').log('守卫犬', debit ? '已核对上次投喂，狗粮减少 1 份，护卫时长已更新'
    : '已重新读取守卫犬和背包，按当前护卫时长安排补粮', {
    module: 'activity', event: 'dog_auto_feed_review', reason, result: debit ? 'confirmed' : 'replanned',
  });
  return { skipped: true, reason };
}

const dogBundle = 1006;
const dogSupplyDay = (at = Date.now()) => new Date(at + 8 * 3600000).toISOString().slice(0, 10);
const supplyEnabled = () => require('../models/store').getAutomation(process.env.FARM_ACCOUNT_ID).dog_auto_supply === true;
const foodIds = [90004, 90005, 90006];

function reviewDogSupply(owner, state) {
  if (!state.feedingEnabled || !owner.valid()) return;
  const journal = readJournal(owner.account);
  const claim = journal.targets[`mall:${dogBundle}`];
  if (claim?.status !== 'declared' || !claim.dogSupplyDay) return;
  const stocks = foodIds.map(id => state.foods.find(row => row.id === id)?.countDec);
  if (stocks.every(count => count && BigInt(count) > 0n)) {
    delete journal.targets[`mall:${dogBundle}`];
    writeJournal(owner.account, journal);
    return;
  }
  // A missed delivery must not permanently disable the next supply cycle.
  // Never infer success from a wallet change. If a debit is possible, reserve
  // the entire 1 + 3 + 5 days the missing pack could have covered.
  const age = Date.now() - claim.at;
  const balance = walletBalance(1002);
  const waitDays = balance.known && balance.amount === claim.coupon ? 1 : 9;
  if (age < waitDays * 86400000 || !balance.known || state.protectionSeconds !== 0
    || !stocks.every(count => count === '0') || !supplyEnabled()) {
    if (claim.emptyAt) {
      delete claim.emptyAt;
      writeJournal(owner.account, journal);
    }
    return;
  }
  if (!claim.emptyAt || claim.emptyAt > Date.now()) {
    claim.emptyAt = Date.now();
    writeJournal(owner.account, journal);
    return { skipped: true, reason: 'supply_rechecking' };
  }
  if (Date.now() - claim.emptyAt < 60000) return { skipped: true, reason: 'supply_rechecking' };
  delete journal.targets[`mall:${dogBundle}`];
  writeJournal(owner.account, journal);
  return { skipped: true, reason: 'supply_replanned' };
}

async function supplyDogFood(owner, state, panel) {
  const skip = reason => ({ skipped: true, reason });
  const eligible = view => view.feedingEnabled && view.protectionSeconds < 6 * 3600
    && view.capacitySeconds - view.protectionSeconds >= 86400 && view.currentDogId === state.currentDogId
    && foodIds.every(id => view.foods.some(row => row.id === id && row.countDec === '0'));
  if (!supplyEnabled() || !eligible(state)) return skip('no_food');
  const day = dogSupplyDay();
  const journal = readJournal(owner.account);
  if (journal.targets['bag:dog-feed'] || journal.targets[`mall:${dogBundle}`]) return skip('supply_held');
  if (journal.dogSupplyDay >= day || day !== dogSupplyDay(Date.now() + 30000)) return skip('supply_limit');
  const mall = require('./mall');
  const active = () => owner.valid() && dogAutoFeedingAllowed() && supplyEnabled() && day === dogSupplyDay(Date.now() + 30000);
  const offers = (await mall.getMallGoodsList(1)).filter(row => decimalOf(row.goods_id) === String(dogBundle));
  if (offers.length !== 1 || !active()) return skip('supply_unavailable');
  const pack = mall.buildMallGoodsPanelEntry(offers[0], 0);
  if (!pack?.catalogMapped || !pack.enabled || pack.invalidReason || pack.expired || pack.soldOut
    || pack.goodsId !== dogBundle || pack.catalogRestricted !== null || pack.isFree
    || (pack.endTime && pack.endTime <= Date.now() / 1000 + 60)
    || (pack.limit.present && !(Number(pack.limit.remainingDec) > 0))
    || !pack.price.valid || pack.price.currencyId !== 1002 || !/^[1-9]\d?$/.test(pack.price.amountDec)
    || Number(pack.price.amountDec) > 33 || !pack.itemsValid || pack.items.length !== foodIds.length
    || !foodIds.every(id => pack.items.some(row => row.id === id && row.countDec === '1'))) return skip('supply_unavailable');
  if (!eligible(await panel.getDogReadPanel({ record: false })) || !active()) return skip('supply_changed');
  const balance = walletBalance(1002);
  if (!balance.known || BigInt(balance.amount) < BigInt(pack.price.amountDec)) return skip('supply_balance');
  await guardedWrite(owner, [`mall:${dogBundle}`], { goodsId: String(dogBundle), count: '1', quote: pack.quoteFingerprint },
    crypto.randomUUID(), () => mall.purchaseMallGoods(dogBundle, 1),
    reply => owner.valid() && decimalOf(reply?.goods_id) === String(dogBundle) && decimalOf(reply?.count) === '1',
    () => { mall.invalidateMallPanelCatalog(); require('./warehouse').invalidatePanelBagCache(); }, { dogSupplyDay: day, coupon: balance.amount })
    .catch(error => { error.dogSupply = true; throw error; });
  require('../utils/utils').log('守卫犬', `已补购 1 份狗粮礼包，消耗 ${pack.price.amountDec} 点券，下一轮读取库存后投喂`,
    { module: 'activity', event: 'dog_auto_supply', result: 'confirmed' });
  return skip('supplied');
}

// Feeding shares the existing durable declaration, mutex and connection ownership.
async function guardedDogFeeding(request, options = {}) {
  const automatic = options.automatic === true;
  if (!automatic || request) {
    assertConfirmation(request);
    const id = Number(assertPositiveInt(request.itemId, '狗粮', 90006));
    if (![90004, 90005, 90006].includes(id)) throw fail('请选择现有狗粮', 'COMMERCE_ARGS');
    if (request.count !== 1) throw fail('本地每次投喂 1 份', 'COMMERCE_ARGS');
  }
  const owner = ownership();
  const allowed = () => !automatic || dogAutoFeedingAllowed();
  const paused = () => Object.assign(fail('自动喂狗已暂停', 'COMMERCE_PAUSED'), { isLocalRequestRejection: true });
  return exclusive(async () => {
    if (!allowed()) throw paused();
    const panel = require('./game-panel-readonly');
    const before = await panel.getDogReadPanel({ record: !automatic });
    if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
    if (!allowed()) throw paused();
    const supplyReview = reviewDogSupply(owner, before);
    if (automatic && supplyReview) return supplyReview;
    const reviewed = reviewDogFeed(owner, before);
    if (reviewed) {
      if (automatic) return reviewed;
      throw fail('上次投喂已核对，请刷新护卫时长后再操作', 'COMMERCE_STALE');
    }
    if (automatic && before.protectionKnown && before.protectionSeconds >= 6 * 3600)
      return { skipped: true, reason: 'protection_sufficient' };
    if (automatic && !before.feedingEnabled) {
      return { skipped: true, reason: !before.foodInventoryKnown ? 'inventory_unknown'
        : !before.protectionKnown ? 'protection_unknown' : 'no_dog' };
    }
    const food = request ? before.foods.find(row => row.id === Number(request.itemId))
      : before.foods.filter(row => row.canFeed).sort((a, b) => a.durationSeconds - b.durationSeconds)[0];
    if (!request && !food) {
      if (automatic && before.foods.every(row => row.countDec === '0')) return supplyDogFood(owner, before, panel);
      return { skipped: true, reason: 'no_capacity' };
    }
    if (!before.feedingEnabled || !food?.canFeed || (request && food.quoteFingerprint !== request.quoteFingerprint))
      throw fail('狗粮、容量或守卫犬状态已变化，请刷新后确认', 'COMMERCE_STALE');
    const itemId = food.id;
    const payload = { itemId, count: 1, quote: food.quoteFingerprint };
    const reply = await guardedWrite(owner, ['bag:dog-feed'], payload, request?.operationId || crypto.randomUUID(), async () => {
      if (!allowed()) throw paused();
      const { types } = require('../utils/proto');
      const { body } = await require('../utils/network').sendMsgAsync('gamepb.dogpb.DogService', 'AddFood',
        types.AddFoodRequest.encode({ item_id: itemId, count: 1 }).finish());
      if (!owner.valid()) throw fail('投喂后连接已变化，结果需核对', 'COMMERCE_OWNER');
      const raw = types.AddFoodReply.decode(body);
      const remaining = Number(raw.protect_time);
      // A local budget refusal during this read says nothing about the earlier write.
      const after = await panel.getDogReadPanel({ record: !automatic }).catch(() => {
        throw fail('投喂已发送，稍后自动核对库存和护卫时长', 'COMMERCE_UNKNOWN');
      });
      if (!owner.valid()) throw fail('对账期间连接已变化，结果需核对', 'COMMERCE_OWNER');
      const elapsed = Math.ceil(Math.max(0, after.fetchedAt - before.fetchedAt) / 1000) + 2;
      const expected = before.protectionSeconds + food.durationSeconds;
      const afterFood = after.foods.find(row => row.id === itemId);
      const confirmed = after.feedingEnabled && after.currentDogId === before.currentDogId
        && after.capacitySeconds === before.capacitySeconds && afterFood
        && BigInt(afterFood.countDec) === BigInt(food.countDec) - 1n
        && Number.isSafeInteger(remaining) && remaining <= before.capacitySeconds
        && remaining >= expected - elapsed && remaining <= expected + 2
        && after.protectionSeconds >= remaining - elapsed && after.protectionSeconds <= remaining + 2;
      return { confirmed, remainingSeconds: remaining, itemId, count: 1, state: after };
    }, result => result.confirmed === true, () => {
      require('./warehouse').invalidatePanelBagCache(); require('./dog-skill-gifts').invalidatePanelDogInfoCache();
    }, { dogFeed: { dogId: before.currentDogId, capacity: before.capacitySeconds, seconds: before.protectionSeconds,
      itemId, stock: food.countDec } });
    if (!reply.replayed && owner.valid()) require('../utils/utils').log('守卫犬', '已投喂 1 份狗粮，库存与护卫时长已核对', {
      module: 'activity', event: 'activity_confirmed', action: 'dog_feed', count: 1, result: 'ok',
    });
    return reply;
  });
}
function dogAutoFeedingAllowed() {
  const store = require('../models/store');
  const account = process.env.FARM_ACCOUNT_ID;
  return store.getAutomation(account).dog_auto_feed === true && store.getPauseRemainMs(account) <= 0
    && !require('./own-quiet-priority').isActive();
}
const DOG_AUTO_STATUS = {
  no_food: '背包没有可用狗粮',
  supply_held: '正在核对上次狗粮订单，暂不重复购买',
  supply_replanned: '已两次确认库存和护卫均耗尽，下一轮重新核价',
  supply_unknown: '未收到完整购买回执，将按实际库存安排投喂',
  supply_rejected: '商城拒绝了补购，今天不再尝试',
  supply_limit: '今日已尝试补购，等候库存或次日额度',
  supply_balance: '点券不足或余额不可读，未购买狗粮',
  supply_unavailable: '狗粮礼包价格、内容或限购不符合条件，未购买',
  inventory_unknown: '背包库存暂未确认',
  protection_unknown: '护卫时长或容量暂未确认',
  no_dog: '当前未选择可投喂的守卫犬',
  no_capacity: '护卫容量不足以投喂现有狗粮',
  COMMERCE_UNKNOWN: '上次投喂未收到完整回执，稍后自动核对',
  COMMERCE_PENDING: '正在核对护卫时长和库存，原单不会重发',
  COMMERCE_REJECTED: '游戏拒绝本次投喂',
  read_failed: '守卫犬状态读取失败',
};
let lastDogAutoStatus = '';
let lastDogAutoStatusAt = 0;
function reportDogAutoStatus(reason) {
  const detail = DOG_AUTO_STATUS[reason];
  if (!detail || (detail === lastDogAutoStatus && Date.now() - lastDogAutoStatusAt < 60 * 60_000)) return;
  lastDogAutoStatus = detail;
  lastDogAutoStatusAt = Date.now();
  require('../utils/utils').log('守卫犬', `自动喂狗暂缓 · ${detail}`, {
    module: 'activity', event: 'dog_auto_feed_status', reason, result: 'skipped',
  });
}
let nextDogAutoAt = 0;
function getDogAutoFeedingAt(now) {
  return Math.max(nextDogAutoAt, now + (isCommerceBusy() ? 3000 : 0));
}
async function runDogAutoFeeding() {
  if (Date.now() < nextDogAutoAt || isCommerceBusy() || !dogAutoFeedingAllowed()) return;
  nextDogAutoAt = Date.now() + (12 + Math.random() * 3) * 60000;
  try {
    const result = await guardedDogFeeding(null, { automatic: true });
    if (result.confirmed || result.reason === 'protection_sufficient' || result.reason === 'supplied') lastDogAutoStatus = '';
    else reportDogAutoStatus(result.reason);
    if (result.reason === 'supplied' || result.reason === 'supply_changed') nextDogAutoAt = Date.now() + 5000;
    if (['inventory_unknown', 'protection_unknown', 'feed_replanned', 'feed_rechecking', 'supply_rechecking', 'supply_replanned'].includes(result.reason)) nextDogAutoAt = Date.now() + 60_000;
    return result;
  } catch (error) {
    if (['COMMERCE_PAUSED', 'COMMERCE_BUSY', 'COMMERCE_OWNER'].includes(error.code)) nextDogAutoAt = Date.now() + 60_000;
    else if (Object.hasOwn(DOG_AUTO_STATUS, error.code)) {
      if (error.code === 'COMMERCE_UNKNOWN' || error.code === 'COMMERCE_PENDING') nextDogAutoAt = Date.now() + 60000;
      const supplyStatus = { COMMERCE_REJECTED: 'supply_rejected', COMMERCE_UNKNOWN: 'supply_unknown' };
      reportDogAutoStatus(error.dogSupply && supplyStatus[error.code] || error.code);
    }
    else {
      nextDogAutoAt = Date.now() + 60_000;
      reportDogAutoStatus('read_failed');
    }
    throw error;
  }
}

if (process.env.FARM_SESSION_BUSINESS === '1') {
  const { wrapBusinessFunction } = require('./business-state');
  runDogAutoFeeding = wrapBusinessFunction('commerce:dog-auto', runDogAutoFeeding); // eslint-disable-line no-func-assign
  guardedDogFeeding = wrapBusinessFunction('commerce:dog', guardedDogFeeding); // eslint-disable-line no-func-assign
}

module.exports = { guardedDogFeeding, getDogAutoFeedingAt, runDogAutoFeeding };
