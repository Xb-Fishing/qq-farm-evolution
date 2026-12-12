const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { strictServerBusinessError } = require('./operation-error-meta');
const I64_MAX = 0x7FFFFFFFFFFFFFFFn;
const MAX_COUNT_PER_ORDER = 99;
const MAX_JOURNAL_TARGETS = 128;
const AUTO_SALE_LOCK_CODE = 1003005;
const AUTO_SALE_LOCK_COOLDOWN_MS = 60_000;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quoteFingerprint = digest;
const fail = (message, code = 'COMMERCE_STATE') => Object.assign(new Error(message), { code });
function decimalOf(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return '';
  if (value == null || typeof value === 'boolean') return '';
  const text = String(value);
  return /^(?:0|[1-9]\d*)$/.test(text) && BigInt(text) <= I64_MAX ? text : '';
}
function assertPositiveInt(value, label, max = I64_MAX) {
  const text = decimalOf(value);
  if (!text || BigInt(text) <= 0n || BigInt(text) > BigInt(max)) throw fail(`${label}必须为范围内的正整数`, 'COMMERCE_ARGS');
  return text;
}
function assertConfirmation(request, sale = false) {
  if (typeof request?.operationId !== 'string' || !/^[\w-]{16,76}$/.test(request.operationId)) throw fail('操作标识无效', 'COMMERCE_ARGS');
  if (!sale && (typeof request.quoteFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(request.quoteFingerprint))) throw fail('确认报价无效', 'COMMERCE_ARGS');
}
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
function getSaleQualification(itemId) {
  const config = require('../config/gameConfig');
  const info = config.getItemById(Number(itemId));
  if (info?.catalogOnly) return { sellable: false, priceId: 0, price: '' };
  const direct = /^(\d+):(\d+)$/.exec(String(info?.sells || ''));
  const conditional = Boolean(info?.sell_cond && !info?.sells);
  const sellable = !conditional && Boolean(direct || config.getPlantByFruitId(Number(itemId)));
  return { sellable, priceId: direct ? Number(direct[1]) : Number(info?.price_id || 0),
    price: decimalOf(direct ? direct[2] : info?.price) };
}
function bagItemQuote(id, stacks, reviewStamp) {
  const qualification = getSaleQualification(id);
  return { id: String(id), ...qualification, ...(reviewStamp && { reviewStamp }), stacks: stacks.filter(row => String(row.id) === String(id)).map(row => ({
    uid: decimalOf(row.uidDec ?? row.uid) || '0', count: decimalOf(row.countDec ?? row.count),
    locked: row.locked === true || row.is_locked === true,
    mutants: (row.mutantTypes || row.mutant_types || []).map(decimalOf).sort(),
  })).sort((a, b) => a.uid.localeCompare(b.uid)) };
}
function bagSalePanelState() {
  // Inventory can also be described offline, before it has a player identity.
  if (!require('../utils/network').getUserState?.()?.gid) return { targets: {}, unavailable: true };
  try { return readJournal(commerceAccountKey()); }
  catch (error) {
    if (error.code !== 'COMMERCE_JOURNAL') throw error;
    return { targets: {}, unavailable: true };
  }
}
function saleHolds(id, journal) {
  const prefix = `bag:${id}:`;
  return Object.entries(journal.targets).filter(([key]) => key.startsWith(prefix)).map(([key, entry]) => ({
    uid: key.slice(prefix.length), status: entry.status, at: entry.at,
    token: digest([journal.owner, key, entry.digest, entry.basis, entry.status, entry.at]),
  }));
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
function bagSaleQuote(items, prices) { return { items, prices }; }
function bagTarget({ id, uid }) { return `bag:${id}:${uid}`; }
function confirmsBagSale(result, group) {
  return Array.isArray(result?.sell_items) && result.sell_items.length === group.length
    && group.every(row => result.sell_items.some(sold => {
      const uid = decimalOf(sold?.uid);
      return decimalOf(sold?.id) === row.id && decimalOf(sold?.count) === row.count
        && (sold?.uid == null || uid === '0' || uid === row.uid);
    }));
}
// Some successful replies contain the proceeds but omit the sold rows. Require
// both the quoted currency amounts and an exact drop of each selected stack.
async function verifyBagSale(result, group, before, owner) {
  if (confirmsBagSale(result, group)) return true;
  if (!owner.valid()) return false;
  if (!Array.isArray(result?.sell_items) || result.sell_items.length || !result.get_items?.length) return false;
  const proceeds = new Map();
  for (const row of group) {
    const { priceId, price } = getSaleQualification(row.id);
    if (!priceId || !price || price === '0') return false;
    proceeds.set(String(priceId), (proceeds.get(String(priceId)) || 0n) + BigInt(price) * BigInt(row.count));
  }
  for (const credit of result.get_items) {
    const id = decimalOf(credit.id), count = decimalOf(credit.count);
    if (!proceeds.has(id) || !count || count === '0') return false;
    proceeds.set(id, proceeds.get(id) - BigInt(count));
  }
  if ([...proceeds.values()].some(value => value !== 0n)) return false;
  try {
    const bag = await require('./warehouse').getBag();
    if (!owner.valid() || !Array.isArray(bag?.item_bag?.items)) return false;
    return group.every(row => {
      const matches = bag.item_bag.items.filter(item => decimalOf(item.id) === row.id && decimalOf(item.uid ?? 0) === row.uid);
      const left = matches.length ? decimalOf(matches[0].count) : '0';
      const count = before.get(bagTarget(row));
      return matches.length <= 1 && !!left && !!count && BigInt(count) - BigInt(left) === BigInt(row.count);
    });
  } catch { return false; }
}
function walletBalance(currencyId, state = require('../utils/network').getUserState()) {
  const key = { 1001: 'gold', 1002: 'coupon', 1004: 'diamond', 1005: 'goldBean' }[currencyId];
  const amount = key ? decimalOf(state?.[key]) : '';
  return { known: amount !== '', amount };
}
function requireAffordable(currency, unit, count) {
  if (unit === '0') return;
  const balance = walletBalance(currency);
  if (!balance.known) throw fail('余额未知，请刷新后确认', 'COMMERCE_BALANCE_UNKNOWN');
  if (BigInt(balance.amount) < BigInt(unit) * BigInt(count)) throw fail('余额不足，已取消交易', 'COMMERCE_INSUFFICIENT');
}
function commerceAccountKey() {
  const network = require('../utils/network');
  return digest([String(process.env.FARM_ACCOUNT_ID || ''), String(network.getUserState()?.gid || '')]).slice(0, 24);
}
function ownership() {
  const network = require('../utils/network');
  const account = commerceAccountKey();
  const ws = network.getWs();
  const epochs = () => {
    const game = globalThis.__farmSessionBridge?.readFacts()?.game;
    return game ? `${game.connectionEpoch}:${game.loginEpoch}` : '';
  };
  const epoch = epochs();
  const valid = () => account === commerceAccountKey() && network.isConnected() && ws === network.getWs() && epochs() === epoch;
  if (!valid()) throw fail('账号连接尚未就绪', 'COMMERCE_OWNER');
  return { account, key: `${account}:${epoch}`, connection: ws, valid };
}
let active = false;
async function exclusive(task) {
  if (active) throw fail('交易处理中，请勿重复提交', 'COMMERCE_BUSY');
  active = true;
  try { return await task(); } finally { active = false; }
}
function safeTarget(root, target) {
  const base = path.resolve(root); const file = path.resolve(target);
  if (!file.startsWith(base + path.sep)) throw fail('交易记录路径越界');
  for (let dir = file;; dir = path.dirname(dir)) {
    try { if (fs.lstatSync(dir).isSymbolicLink()) throw fail('交易记录路径含符号链接'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (dir === path.dirname(dir)) break;
  }
  return file;
}
function journalFile(owner) {
  const root = require('../config/runtime-paths').getDataDir();
  return safeTarget(root, path.join(root, 'manual-commerce', `${owner}.json`));
}
function readJournal(owner) {
  const file = journalFile(owner);
  let value;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) throw fail('交易记录不可读');
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, owner, targets: {}, receipts: [] };
    throw fail('交易记录损坏或不可读，已暂停提交', 'COMMERCE_JOURNAL');
  }
  if (value?.version !== 1 || value.owner !== owner || !value.targets || Array.isArray(value.targets)
    || (value.dogSupplyDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(value.dogSupplyDay))
    || typeof value.targets !== 'object' || !Array.isArray(value.receipts) || value.receipts.length > 64
    || Object.keys(value.targets).length > MAX_JOURNAL_TARGETS || Object.entries(value.targets).some(([key, entry]) =>
      !/^(?:mall|shop|bag):[\w:-]{1,150}$/.test(key) || !entry || !/^[a-f0-9]{64}$/.test(entry.digest)
      || !/^[a-f0-9]{64}$/.test(entry.basis) || !['declared', 'rejected'].includes(entry.status) || !Number.isSafeInteger(entry.at)
      || entry.autoSaleLock !== undefined && (!key.startsWith('bag:') || entry.status !== 'rejected'
        || !['mixed', 'single', 'explicit_open'].includes(entry.autoSaleLock)))) {
    throw fail('交易记录格式异常，已暂停提交', 'COMMERCE_JOURNAL');
  }
  if (value.saleReviews !== undefined && (!value.saleReviews || typeof value.saleReviews !== 'object' || Array.isArray(value.saleReviews)
    || Object.entries(value.saleReviews).some(([id, stamp]) => !/^[1-9]\d{0,9}$/.test(id) || typeof stamp !== 'string' || !/^[a-f0-9-]{36}$/.test(stamp))))
    throw fail('交易核对记录格式异常', 'COMMERCE_JOURNAL');
  if (value.receipts.some(row => !row || !/^[\w-]{16,82}$/.test(String(row.id)) || !/^[a-f0-9]{64}$/.test(String(row.digest)))) throw fail('交易回执格式异常', 'COMMERCE_JOURNAL');
  return value;
}
function writeJournal(owner, value) {
  writeCommerceRecord(journalFile(owner), value);
}
function writeCommerceRecord(file, value) {
  const dir = path.dirname(file);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > 256 * 1024) throw fail('交易记录超过上限');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = safeTarget(require('../config/runtime-paths').getDataDir(), path.join(dir, `.${crypto.randomUUID()}.tmp`));
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    // Win32 FlushFileBuffers requires a writable file handle. On POSIX sync
    // the containing directory so the replacement name is durable as well.
    const committed = process.platform === 'win32' ? fs.openSync(file, 'r+') : fs.openSync(dir, 'r');
    try { fs.fsyncSync(committed); } finally { fs.closeSync(committed); }
  } finally { fs.rmSync(temp, { force: true }); }
}
function definitelyUnsent(error) {
  return error?.isGovernedRejection === true && ['budget_total', 'budget_method', 'budget_friend'].includes(error.governedReason)
    && error.business !== true && error.isServerBusinessError !== true && error.serverErrorCode == null
    && error.unknown !== true && error.code == null;
}
function autoSalePaused(error) {
  return error?.code === 'LOCAL_BUSINESS_PAUSED' && Number.isFinite(error.pauseRemainMs) && error.pauseRemainMs > 0
    && error.business !== true && error.isServerBusinessError !== true && error.serverErrorCode == null && error.unknown !== true;
}
function bagSaleNotSent(error) {
  return autoSalePaused(error) || ((error?.isLocalRequestRejection === true || error?.isSessionAuthorityRejection === true) && error.business !== true
    && error.isServerBusinessError !== true && error.serverErrorCode == null && error.unknown !== true);
}
async function guardedWrite(owner, keys, payload, operationId, send, confirmed, invalidate, options = {}) {
  if (!/^[\w-]{16,80}$/.test(String(operationId))) throw fail('缺少有效操作标识', 'COMMERCE_ARGS');
  const requestDigest = digest(payload); const basis = digest(payload.quote || payload.quotes || payload); const journal = readJournal(owner.account);
  const receipt = journal.receipts.find(row => row.id === operationId);
  if (receipt) {
    if (receipt.digest !== requestDigest) throw fail('操作标识与内容不匹配', 'COMMERCE_ARGS');
    return { commerceConfirmed: true, replayed: true };
  }
  const priorLockClaims = new Map();
  for (const key of keys) {
    const previous = journal.targets[key];
    if (!previous) continue;
    if (previous.status === 'rejected' && (options.automaticSale ? previous.autoSaleLock : previous.basis !== basis)) {
      if (options.automaticSale) priorLockClaims.set(key, previous);
      delete journal.targets[key];
    } else throw fail('该目标有暂停或未确认交易，请刷新或在游戏内核对；不会重复发送', 'COMMERCE_PENDING');
  }
  if (Object.keys(journal.targets).length + keys.length > MAX_JOURNAL_TARGETS) throw fail('未确认交易已达上限');
  const previousSupplyDay = journal.dogSupplyDay;
  if (options.dogSupplyDay) journal.dogSupplyDay = options.dogSupplyDay;
  for (const key of keys) journal.targets[key] = { digest: requestDigest, basis, status: 'declared', at: Date.now(),
    ...(options.dogSupplyDay && { dogSupplyDay: options.dogSupplyDay, coupon: options.coupon }),
    ...(options.dogFeed && { dog: { ...options.dogFeed, operationId } }) };
  try { writeJournal(owner.account, journal); } catch { throw fail('交易声明保存失败，已取消提交', 'COMMERCE_PERSIST'); }
  let reply;
  try {
    if (!owner.valid()) throw Object.assign(fail('账号连接已变化', 'COMMERCE_OWNER'), { isLocalRequestRejection: true });
    reply = await send();
  } catch (error) {
    const serverCode = options.automaticSale ? strictServerBusinessError(error)?.code
      : (error?.isServerBusinessError === true && Number.isSafeInteger(error.serverErrorCode) && error.serverErrorCode !== 0 ? error.serverErrorCode : null);
    if (serverCode && (!options.automaticSale || owner.valid())) {
      for (const key of keys) {
        if (options.dogSupplyDay) delete journal.targets[key];
        else if (!options.automaticSale) journal.targets[key].status = 'rejected';
        else if (serverCode === AUTO_SALE_LOCK_CODE) {
          Object.assign(journal.targets[key], { status: 'rejected', at: Date.now(),
            autoSaleLock: keys.length > 1 ? 'mixed' : options.explicitlyOpen ? 'explicit_open' : 'single' });
        } else delete journal.targets[key];
      }
      try { writeJournal(owner.account, journal); } catch { /* retain the original conservative declaration */ }
      if (!options.automaticSale || owner.valid()) invalidate?.();
      if (options.automaticSale) throw Object.assign(fail('服务端拒绝了自动出售', 'COMMERCE_REJECTED'), { serverErrorCode: serverCode });
      if (options.manualBagSale && serverCode === AUTO_SALE_LOCK_CODE) throw fail('游戏提示所选物品已锁定，请解锁后刷新背包', 'COMMERCE_REJECTED');
      throw fail('服务端拒绝了交易；已暂停该目标，待新鲜价格或额度变化后重新确认', 'COMMERCE_REJECTED');
    }
    const unsent = definitelyUnsent(error) || ((options.automaticSale || options.manualBagSale || options.dogFeed || options.dogSupplyDay) && bagSaleNotSent(error));
    if (unsent) {
      if (options.dogSupplyDay) journal.dogSupplyDay = previousSupplyDay;
      for (const key of keys) {
        if (priorLockClaims.has(key)) journal.targets[key] = priorLockClaims.get(key);
        else delete journal.targets[key];
      }
      try { writeJournal(owner.account, journal); } catch { /* original declaration remains authoritative */ }
    }
    if (!options.automaticSale || owner.valid()) invalidate?.();
    if (options.automaticSale && unsent) throw error;
    if ((options.dogFeed || options.dogSupplyDay) && unsent) throw fail('本次操作尚未发出，请稍后重试', 'COMMERCE_PAUSED');
    if (options.manualBagSale && unsent) throw fail('本次出售尚未发送，请稍后刷新背包再试', 'COMMERCE_PAUSED');
    throw fail('交易结果未确认，已停止；请刷新或在游戏内核对，不会自动重试', 'COMMERCE_UNKNOWN');
  }
  if ((options.automaticSale && !owner.valid()) || !await confirmed(reply)) {
    if (!options.automaticSale || owner.valid()) invalidate?.();
    throw fail('回复未确认交易结果，已保留声明阻止重复发送', 'COMMERCE_UNKNOWN');
  }
  for (const key of keys) delete journal.targets[key];
  journal.receipts = [{ id: operationId, digest: requestDigest }, ...journal.receipts].slice(0, 64);
  try { writeJournal(owner.account, journal); } catch { /* confirmed effect remains confirmed; persistent declaration prevents repeats */ }
  if (owner.valid()) invalidate?.();
  return reply;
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
    const list = await mall.getMallGoodsList(1);
    failurePhase = 'preflight';
    if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
    const live = list.find(row => decimalOf(row.goods_id) === goodsId);
    const entry = live && mall.buildMallGoodsPanelEntry(live, 0);
    if (!entry || !entry.catalogMapped || !entry.enabled || entry.expired || entry.invalidReason) throw fail('商品已变化、资格未知或不可购买，请刷新', 'COMMERCE_STALE');
    if (entry.quoteFingerprint !== request.quoteFingerprint) throw fail('价格、奖励或限购已变化，请重新确认', 'COMMERCE_QUOTE_CHANGED');
    const unlimited = !entry.limit.present && live.is_limited !== true && entry.catalogRestricted === null;
    if (!unlimited && (!entry.limit.present || !entry.limit.limitCountDec || BigInt(entry.limit.limitCountDec) <= 0n)) throw fail('限购余量未知', 'COMMERCE_LIMIT');
    if (!unlimited && BigInt(entry.limit.limitCountDec) - BigInt(entry.limit.boughtNumDec) < BigInt(count)) throw fail('剩余限购数量不足', 'COMMERCE_LIMIT');
    if (!entry.isFree) requireAffordable(entry.price.currencyId, entry.price.amountDec, count);
    failurePhase = 'write_pending';
    return await guardedWrite(owner, [`mall:${goodsId}`], { goodsId, count, quote: entry.quoteFingerprint }, request.operationId,
      () => mall.purchaseMallGoods(goodsId, count), reply => decimalOf(reply?.goods_id) === goodsId && decimalOf(reply?.count) === count,
      () => { mall.invalidateMallPanelCatalog(); require('./warehouse').invalidatePanelBagCache(); });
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
    if (kind === 'decoration') {
      if (![2130, 2131].includes(Number(goodsId))) throw fail('商品未下发', 'COMMERCE_STALE');
      const item = require('../config/gameConfig').getItemById(Number(goodsId));
      goods = { id: goodsId, item_id: goodsId, item_count: 1, price: item?.price, limit_count: 0, bought_num: 0, unlocked: true, conds: [] };
    } else {
      const reply = await farm.getShopInfo(kind === 'seed' ? 2 : 3);
      if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
      goods = reply?.goods_list?.find(row => decimalOf(row.id) === goodsId);
    }
    if (!goods || goods.unlocked !== true) throw fail('商品未解锁或已下架', 'COMMERCE_STALE');
    const info = require('../config/gameConfig').getItemById(Number(goods.item_id));
    if (kind === 'seed' && Number(info?.type) !== 5 || kind === 'pet' && ![90011, 90002, 90003].includes(Number(goods.item_id))) throw fail('商品类型与当前商店不匹配', 'COMMERCE_STALE');
    let level = 0;
    for (const cond of goods.conds || []) {
      if (Number(cond.type) !== 1 || !decimalOf(cond.param)) throw fail('购买条件尚未核实', 'COMMERCE_COND');
      level = Math.max(level, Number(cond.param));
    }
    const fields = shopPanelFields(goods, kind, level);
    if (!fields.quoteKnown || fields.quoteFingerprint !== request.quoteFingerprint) throw fail('商品价格、数量或条件已变化，请刷新', 'COMMERCE_QUOTE_CHANGED');
    if (level > Number(require('../utils/network').getUserState()?.level || 0)) throw fail('等级不足', 'COMMERCE_COND');
    if (BigInt(fields.limitCountDec) > 0n && BigInt(fields.limitCountDec) - BigInt(fields.boughtNumDec) < BigInt(count)) throw fail('剩余限购数量不足', 'COMMERCE_LIMIT');
    requireAffordable(fields.currencyId, fields.priceDec, count);
    const expected = BigInt(fields.itemCountDec) * BigInt(count);
    return guardedWrite(owner, [`shop:${kind}:${goodsId}`], { kind, goodsId, count, quote: fields.quoteFingerprint }, request.operationId,
      () => farm.buyGoods(goodsId, count, fields.priceDec), reply => Array.isArray(reply?.get_items)
        && reply.get_items.some(row => decimalOf(row.id) === decimalOf(goods.item_id) && decimalOf(row.count) !== '' && BigInt(decimalOf(row.count)) === expected),
      () => require('./warehouse').invalidatePanelBagCache());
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
      before.set(bagTarget(item), matches[0].count);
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
          return send();
        }),
        result => verifyBagSale(result, group, before, owner), invalidate, { manualBagSale: true });
      if (owner.valid() && reply?.replayed !== true) {
        const total = group.reduce((sum, item) => sum + BigInt(item.count), 0n);
        if (total <= BigInt(Number.MAX_SAFE_INTEGER)) require('./stats').recordOperation('sell', Number(total));
      }
      replies.push(reply);
    }
    return replies.length === 1 ? replies[0] : replies;
  });
}
async function withAutomaticBagSale(task) {
  const owner = ownership();
  return exclusive(() => task({
    valid: owner.valid,
    plan(stacks, lockedTargets, observedTargets, batchSize) {
      if (!owner.valid()) return [];
      const journal = readJournal(owner.account);
      const { targets } = journal;
      let updated = false;
      let lastLockAt = 0;
      for (const [key, claim] of Object.entries(targets)) {
        if (!claim.autoSaleLock) continue;
        lastLockAt = Math.max(lastLockAt, claim.at);
        if (observedTargets && !observedTargets.has(key)) {
          delete targets[key];
          updated = true;
        }
      }
      for (const key of lockedTargets) {
        if (targets[key]?.autoSaleLock !== 'explicit_open') continue;
        targets[key].autoSaleLock = 'single';
        updated = true;
      }
      if (updated) writeJournal(owner.account, journal);
      const available = Math.min(batchSize, MAX_JOURNAL_TARGETS - Object.keys(targets).length);
      const batches = [];
      const batchIds = new Set();
      let batch = [];
      let deferredStack;
      for (const stack of stacks) {
        const claim = targets[bagTarget(stack)];
        if (claim) {
          // A mixed rejection identifies no individual lock. Sell at most one
          // of its fresh stacks on a later trigger, after the latest lock reply.
          if (claim.autoSaleLock === 'mixed') {
            if (!deferredStack && Date.now() >= lastLockAt + AUTO_SALE_LOCK_COOLDOWN_MS) deferredStack = stack;
            continue;
          }
          if (!deferredStack && claim.autoSaleLock === 'single' && stack.explicitlyOpen) deferredStack = stack;
          continue;
        }
        if (available === 0) continue;
        // A Sell reply may omit the UID. A single stack per ID keeps its
        // acknowledgement unambiguous.
        if (batch.length === available || batchIds.has(stack.id)) {
          batches.push(batch);
          batch = [];
          batchIds.clear();
        }
        batch.push(stack);
        batchIds.add(stack.id);
      }
      if (batch.length) batches.push(batch);
      if (deferredStack) batches.push([deferredStack]);
      return batches;
    },
    sell(stacks, send, invalidate) {
      if (!owner.valid()) throw fail('账号连接已变化，已停止后续出售', 'COMMERCE_OWNER');
      const group = stacks.map(({ id, uid, count }) => ({ id, uid, count }));
      const before = new Map(group.map(row => [bagTarget(row), row.count]));
      return guardedWrite(owner, group.map(bagTarget), { items: group }, crypto.randomUUID(),
        send, result => verifyBagSale(result, group, before, owner), invalidate,
        { automaticSale: true, explicitlyOpen: stacks[0].explicitlyOpen });
    },
  }));
}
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
  return Math.max(nextDogAutoAt, now + (active ? 3000 : 0));
}
async function runDogAutoFeeding() {
  if (Date.now() < nextDogAutoAt || active || !dogAutoFeedingAllowed()) return;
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
  guardedMallPurchase = wrapBusinessFunction('commerce:mall', guardedMallPurchase); // eslint-disable-line no-func-assign
  guardedShopPurchase = wrapBusinessFunction('commerce:shop', guardedShopPurchase); // eslint-disable-line no-func-assign
  reviewBagSale = wrapBusinessFunction('commerce:review-sale', reviewBagSale); // eslint-disable-line no-func-assign
  guardedBagSale = wrapBusinessFunction('commerce:sale', guardedBagSale); // eslint-disable-line no-func-assign
}
module.exports = { exclusive, safeTarget, writeCommerceRecord, bagSalePanelState, saleHolds, reviewBagSale, runDogAutoFeeding, getDogAutoFeedingAt, guardedDogFeeding, guardedMallPurchase, guardedShopPurchase, guardedBagSale, withAutomaticBagSale, decimalOf, assertPositiveInt,
  quoteFingerprint, shopGoodsQuote, shopPanelFields, getSaleQualification, bagItemQuote, bagSaleQuote,
  walletBalance, commerceAccountKey, ownership, MAX_COUNT_PER_ORDER };
