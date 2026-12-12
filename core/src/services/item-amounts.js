'use strict';

const Long = require('long');
const I64_MAX = 0x7FFFFFFFFFFFFFFFn;

// Keep amounts exact across HTTP strings, JavaScript and the protobuf Long
// representation. Never let Array#toString or object coercion produce an order.
function decimalOf(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return '';
  if (typeof value === 'object' && value instanceof Long) value = value.toString();
  if (!['number', 'bigint', 'string'].includes(typeof value)) return '';
  const text = String(value);
  return /^(?:0|[1-9]\d{0,18})$/.test(text) && BigInt(text) <= I64_MAX ? text : '';
}

function isGoldItem(id) {
  return id === 1001 || id === 500001;
}

function isExperienceItem(id) {
  return id === 1101 || id === 500002;
}

// The legacy coupon identifier differs between reward services. It is only
// a label for those receipts and never a permission to spend that currency.
function summarizeRewards(items, getItemById, legacyCouponId) {
  const parts = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id = Number(decimalOf(item?.id));
    const count = decimalOf(item?.count);
    if (!Number.isSafeInteger(id) || id <= 0 || !count || count === '0') continue;
    const name = getItemById(id)?.name;
    if (isGoldItem(id)) parts.push(`金币${count}`);
    else if (id === 1002 || id === legacyCouponId) parts.push(`点券${count}`);
    else if (isExperienceItem(id)) parts.push(`${name || (id === 1101 ? '种植经验' : '经验')}${count}`);
    else parts.push(`${name || `物品#${id}`}x${count}`);
  }
  return parts.join('/');
}

module.exports = { I64_MAX, decimalOf, isGoldItem, isExperienceItem, summarizeRewards };
