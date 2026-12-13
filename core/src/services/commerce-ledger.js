'use strict';

// All purchases, sales and feeding share the same per-worker exclusion and
// per-account journal. Callers provide the operation and the receipt check.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { strictServerBusinessError } = require('./operation-error-meta');
const { decimalOf, I64_MAX } = require('./item-amounts');
const MAX_COUNT_PER_ORDER = 99;
const MAX_JOURNAL_TARGETS = 128;
const AUTO_SALE_LOCK_CODE = 1003005;
const AUTO_SALE_LOCK_COOLDOWN_MS = 60_000;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quoteFingerprint = digest;
const fail = (message, code = 'COMMERCE_STATE') => Object.assign(new Error(message), { code });
function assertPositiveInt(value, label, max = I64_MAX) {
  const text = decimalOf(value);
  if (!text || BigInt(text) <= 0n || BigInt(text) > BigInt(max)) throw fail(`${label}必须为范围内的正整数`, 'COMMERCE_ARGS');
  return text;
}
function assertConfirmation(request, sale = false) {
  if (typeof request?.operationId !== 'string' || !/^[\w-]{16,76}$/.test(request.operationId)) throw fail('操作标识无效', 'COMMERCE_ARGS');
  if (!sale && (typeof request.quoteFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(request.quoteFingerprint))) throw fail('确认报价无效', 'COMMERCE_ARGS');
}
function walletBalance(currencyId, state = require('../utils/network').getUserState()) {
  const key = { 1001: 'gold', 1002: 'coupon', 1004: 'diamond', 1005: 'goldBean' }[currencyId];
  const amount = key ? decimalOf(state?.[key]) : '';
  return { known: amount !== '', amount };
}
async function readGoldBean(owner) {
  const bag = require('./bag-reader');
  const reply = await bag.getBag();
  if (!owner.valid()) throw fail('账号连接已变化', 'COMMERCE_OWNER');
  const amount = bag.beanAmount(reply);
  if (!amount || amount !== bag.observedGoldBean())
    throw fail('金豆豆余额未确认，请刷新后重试', 'COMMERCE_BALANCE_UNKNOWN');
  return amount;
}
function requireAffordable(currency, unit, count, state) {
  if (unit === '0') return;
  const balance = walletBalance(currency, state);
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
const isCommerceBusy = () => active;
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
  const date = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day);
  if (value.mallGiftClaims !== undefined && (!value.mallGiftClaims || typeof value.mallGiftClaims !== 'object' || Array.isArray(value.mallGiftClaims)
    || Object.entries(value.mallGiftClaims).some(([id, day]) => !/^[1-9]\d{0,9}$/.test(id) || !date(day)))
    || Object.entries(value.targets).some(([key, row]) => row.mallGiftDay !== undefined && (!/^mall:[1-9]\d{0,9}$/.test(key) || !date(row.mallGiftDay)))) {
    throw fail('商城领取记录格式异常', 'COMMERCE_JOURNAL');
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
  const giftDay = options.mallGiftDay;
  const giftId = giftDay ? payload.goodsId : null;
  if (giftDay && journal.mallGiftClaims?.[giftId] >= giftDay) throw fail('今日礼包已领取', 'COMMERCE_LIMIT');
  const priorLockClaims = new Map();
  for (const key of keys) {
    const previous = journal.targets[key];
    if (!previous) continue;
    // Retire a prior day's one-per-day gift only on a fresh valid gift
    // offer. Price changes never clear an unresolved paid purchase.
    if (giftDay && previous.mallGiftDay && previous.mallGiftDay < giftDay) {
      delete journal.targets[key];
      continue;
    }
    if (previous.status === 'rejected' && !previous.mallGiftDay && (options.automaticSale ? previous.autoSaleLock : previous.basis !== basis)) {
      if (options.automaticSale) priorLockClaims.set(key, previous);
      delete journal.targets[key];
    } else throw Object.assign(fail('该目标有暂停或未确认交易，请刷新或在游戏内核对；不会重复发送', 'COMMERCE_PENDING'),
      { knownRejection: previous.status === 'rejected' });
  }
  if (options.staleQuote) throw fail('该商品的购买额度或报价需要刷新', 'COMMERCE_QUOTE_CHANGED');
  if (Object.keys(journal.targets).length + keys.length > MAX_JOURNAL_TARGETS) throw fail('未确认交易已达上限');
  const previousSupplyDay = journal.dogSupplyDay;
  if (options.dogSupplyDay) journal.dogSupplyDay = options.dogSupplyDay;
  for (const key of keys) journal.targets[key] = { digest: requestDigest, basis, status: 'declared', at: Date.now(),
    ...(giftDay && { mallGiftDay: giftDay }),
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
      if (giftDay) throw fail(options.adGift ? '商城未发放，请在游戏内核对广告领取条件' : '商城未发放，请在游戏内核对领取条件', 'COMMERCE_REJECTED');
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
    if ((options.mallOrder || options.dogFeed || options.dogSupplyDay) && unsent) throw fail('本次操作尚未发出，请稍后重试', 'COMMERCE_PAUSED');
    if (options.manualBagSale && unsent) throw fail('本次出售尚未发送，请稍后刷新背包再试', 'COMMERCE_PAUSED');
    throw fail('交易结果未确认，已停止；请刷新或在游戏内核对，不会自动重试', 'COMMERCE_UNKNOWN');
  }
  if ((options.automaticSale && !owner.valid()) || !await confirmed(reply)) {
    if (!options.automaticSale || owner.valid()) invalidate?.();
    throw fail('回复未确认交易结果，已保留声明阻止重复发送', 'COMMERCE_UNKNOWN');
  }
  if (!options.awaitReceiptDelivery) {
    for (const key of keys) delete journal.targets[key];
  } else {
    for (const key of keys) journal.targets[key].receiptId = operationId;
  }
  if (giftDay) {
    const days = Object.entries(journal.mallGiftClaims || {}).filter(([, day]) => day >= giftDay);
    journal.mallGiftClaims = { ...Object.fromEntries(days), [giftId]: giftDay };
  }
  journal.receipts = [{ id: operationId, digest: requestDigest }, ...journal.receipts].slice(0, 64);
  try { writeJournal(owner.account, journal); } catch { /* confirmed effect remains confirmed; persistent declaration prevents repeats */ }
  if (owner.valid()) invalidate?.();
  return reply;
}

module.exports = {
  assertConfirmation,
  MAX_COUNT_PER_ORDER, MAX_JOURNAL_TARGETS, AUTO_SALE_LOCK_COOLDOWN_MS, digest,
  quoteFingerprint, fail, decimalOf, assertPositiveInt, walletBalance, readGoldBean, requireAffordable,
  commerceAccountKey, ownership, isCommerceBusy, exclusive, safeTarget, readJournal,
  writeJournal, writeCommerceRecord, guardedWrite,
};
