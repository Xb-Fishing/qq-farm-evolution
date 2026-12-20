// 历史制作的结果不明时，出售仍需避开已声明的整堆材料。
const Long = require('long');
const milkTeaPolicy = require('./milk-tea-auto-policy');
const { fruitItemIds } = require('../gameConfig/MilkTeaActivity.json');
const MAX_INT64 = 9223372036854775807n;
const isMaterial = row => fruitItemIds.includes(Number(row?.id));
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ACTION_JOURNAL_LIMITS = { purchases: 32, interactions: 64, crafts: 512, hires: 16, funds: 40 };
const validInteger = (value, min = 0) => Number.isSafeInteger(value) && value >= min;

function positiveInt64(value) {
  const text = milkTeaPolicy.parseExactCount(Long.isLong(value) ? value.toString() : value);
  return text !== null && text !== '0' && BigInt(text) <= MAX_INT64;
}

function normalizeActionStateJournal(raw) {
  // version1 可选新字段（crafts/hires/funds/boost/open/cursor/hireSpend）：
  // 旧 journal/胶囊无这些键合法加载（懒迁移），存在时必须逐项可规范化。
  const empty = { wages: null, upgrades: null, interactions: {}, purchases: {}, spend: {} };
  if (raw == null) return empty; // Old version-1 journals and capsules.
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  const reject = () => { throw new Error('invalid_milk_action_journal'); };
  if (!object(raw)) reject();
  const value = JSON.parse(JSON.stringify(raw));
  for (const key of ['interactions', 'purchases', 'spend']) if (!object(value[key])) reject();
  if (Object.keys(value.purchases).length > ACTION_JOURNAL_LIMITS.purchases || Object.keys(value.interactions).length > ACTION_JOURNAL_LIMITS.interactions || Object.keys(value.spend).length > 4) reject();
  const statusValid = row => row.status === 'pending' || row.status === 'confirmed';
  const slipValid = row => object(row) && /^[1-9]\d{0,18}$/.test(String(row.shiftId)) && validInteger(row.endAt);
  if (value.wages != null && (!object(value.wages) || value.wages.pending !== true || !validInteger(value.wages.at, 1) || !statusValid(value.wages)
    || (value.wages.slips !== undefined && (!Array.isArray(value.wages.slips) || value.wages.slips.length > 20 || !value.wages.slips.every(slipValid))))) reject();
  if (value.upgrades != null && (!object(value.upgrades) || !validInteger(value.upgrades.pendingLevel, 1) || !validInteger(value.upgrades.at, 1) || !statusValid(value.upgrades))) reject();
  for (const [id, row] of Object.entries(value.interactions)) {
    if (!/^[1-9]\d{0,18}$/.test(id) || !object(row) || !validInteger(row.at, 1) || !statusValid(row)) reject();
  }
  const costsValid = rows => object(rows) && Object.keys(rows).length > 0 && Object.entries(rows).every(([id, count]) => /^[1-9]\d*$/.test(id) && milkTeaPolicy.parseExactCount(count) !== null && BigInt(count) > 0n);
  for (const [id, row] of Object.entries(value.purchases)) {
    if (!object(row) || String(row.goodsId) !== id || !validInteger(row.goodsId, 1) || !validInteger(row.seedId, 1)
      || !validInteger(row.count, 1) || row.count > 999 || (row.baselinePurchased !== null && !validInteger(row.baselinePurchased))
      || !validInteger(row.at, 1) || !/^\d{4}-\d{2}-\d{2}$/.test(row.day) || !statusValid(row)
      || !costsValid(row.spent) || !costsValid(row.rewards)) reject();
  }
  for (const [day, row] of Object.entries(value.spend)) if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !costsValid(row)) reject();
  // ---- 可选新集合（懒迁移）：存在才校验，未用胶囊编码不变 ----
  if (value.crafts !== undefined) {
    if (!object(value.crafts) || Object.keys(value.crafts).length > ACTION_JOURNAL_LIMITS.crafts) reject();
    for (const [uid, row] of Object.entries(value.crafts)) {
      if (!positiveInt64(uid) || !object(row) || !validInteger(row.itemId, 1)
        || !positiveInt64(row.count) || !validInteger(row.at, 1) || !statusValid(row)) reject();
    }
  }
  if (value.hires !== undefined) {
    if (!object(value.hires) || Object.keys(value.hires).length > ACTION_JOURNAL_LIMITS.hires) reject();
    for (const [key, row] of Object.entries(value.hires)) {
      if (!object(row) || key !== `${row.slotIndex}:${row.targetGid}` || !validInteger(row.slotIndex)
        || !/^[1-9]\d{0,18}$/.test(String(row.targetGid)) || !validInteger(row.durationId, 1)
        || !costsValid(row.cost) || !validInteger(row.at, 1) || !statusValid(row)) reject();
      if ((row.endAt !== undefined || row.observedShiftId !== undefined)
        && (row.status !== 'confirmed' || !validInteger(row.endAt, 1) || !/^[1-9]\d{0,18}$/.test(String(row.observedShiftId)))) reject();
    }
  }
  if (value.funds !== undefined) {
    if (!object(value.funds) || Object.keys(value.funds).length > ACTION_JOURNAL_LIMITS.funds) reject();
    for (const [tierId, row] of Object.entries(value.funds)) {
      if (!/^[1-9]\d{0,9}$/.test(tierId) || !object(row) || !validInteger(row.at, 1) || !statusValid(row)) reject();
    }
  }
  if (value.hireSpend !== undefined) {
    if (!object(value.hireSpend) || Object.keys(value.hireSpend).length > 4) reject();
    for (const [day, row] of Object.entries(value.hireSpend)) if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !costsValid(row)) reject();
  }
  if (value.boost !== undefined && value.boost !== null
    && (!object(value.boost) || !validInteger(value.boost.count, 1) || value.boost.count > 100
      || !validInteger(value.boost.elapsedSec) || !validInteger(value.boost.at, 1) || !statusValid(value.boost))) reject();
  if (value.open !== undefined && value.open !== null
    && (!object(value.open) || !/^\d{4}-\d{2}-\d{2}$/.test(String(value.open.day)) || String(value.open.shopName || '').trim().length < 2
      || !validInteger(value.open.at, 1) || !statusValid(value.open))) reject();
  if (value.cursor !== undefined && value.cursor !== null && !validInteger(value.cursor)) reject();
  if (value.schedule !== undefined && (!object(value.schedule)
    || !validInteger(value.schedule.cursor) || value.schedule.cursor > 7
    || !validInteger(value.schedule.cycleAt) || !validInteger(value.schedule.followupsLeft)
    || value.schedule.followupsLeft > 2 || !validInteger(value.schedule.nextAt)
    || typeof value.schedule.policyIdentity !== 'string')) reject();
  return { ...empty, ...value };
}

function validClaims(claims) {
  return isRecord(claims) && Object.entries(claims).every(([key, at]) =>
    key.length > 0 && key.length <= 200 && validInteger(at, 1));
}

function validateCheckpoint(value) {
  const keys = isRecord(value) && Object.keys(value).sort().join(',');
  if (keys !== 'endedEvidence' && keys !== 'automaticState,endedEvidence') throw new Error('Invalid milk reward checkpoint');
  if (value.endedEvidence !== null && (!isRecord(value.endedEvidence) || !validInteger(value.endedEvidence.endTime, 1))) {
    throw new Error('Invalid milk end evidence');
  }
  if (!Object.hasOwn(value, 'automaticState')) return;
  const state = value.automaticState;
  if (!isRecord(state) || !Number.isFinite(state.nextCheckAt) || state.nextCheckAt < 0
    || !validClaims(state.claims) || typeof state.loaded !== 'boolean') throw new Error('Invalid milk automatic state');
  if (state.actionState != null) normalizeActionStateJournal(state.actionState);
}

function reject(code, message) {
  throw Object.assign(new Error(message), { code: 'SEASON_WISH_MILK_TEA_' + code, business: true });
}

function reservedMaterial(item, reserved) {
  const uid = String(item?.uid ?? 0);
  return Object.hasOwn(reserved, uid) || (uid === '0' && isMaterial(item)
    && Object.values(reserved).some(row => row.itemId === Number(item.id)));
}

function createMaterialSale({ acquireLease, releaseLease, readCrafts }) {
  return async function withMilkTeaMaterialSale(items, send) {
    if (!Array.isArray(items) || !items.some(isMaterial)) return send();
    const lease = acquireLease();
    if (!lease) reject('BUSY', '正在核对材料，请稍后出售');
    try {
      const reserved = readCrafts();
      const seen = new Set();
      for (const item of items) {
        const uid = String(item?.uid ?? 0);
        if (isMaterial(item) && ((!positiveInt64(item.uid) && uid !== '0') || !positiveInt64(item.count))) {
          reject('INVALID_INPUT', '材料出售条目不完整或数量无效');
        }
        if (uid !== '0' && seen.has(uid)) reject('INVALID_INPUT', '材料出售条目不唯一');
        if (uid !== '0') seen.add(uid);
        if (reservedMaterial(item, reserved)) {
          reject('LIMIT', '果实已用于奶茶制作声明，等待背包对账');
        }
      }
      return await send();
    } finally { releaseLease(lease); }
  };
}

module.exports = { ACTION_JOURNAL_LIMITS, normalizeActionStateJournal, validClaims, validateCheckpoint, createMaterialSale, reservedMaterial };
