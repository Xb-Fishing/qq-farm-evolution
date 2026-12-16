'use strict';

const { fingerprint, isInt } = require('./feature-journal');
const { quantity } = require('./pet-travel-season');
const { items } = require('./pet-travel-model');

// 日记里的奖励描述和真正的领取回执分开保存，不能把两者相加。
const limit = 32;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const tripKey = id => quantity(id) && String(id) !== '0' ? fingerprint(['trip', String(id)]) : null;

function valid(history) {
  return history === undefined || (Array.isArray(history) && history.length <= limit
    && new Set(history.map(row => row?.ref)).size === history.length
    && history.every(row => hash(row?.ref) && (row.trip === null || hash(row.trip))
      && ['letter', 'settle'].includes(row.kind) && isInt(row.at, 1)
      && Array.isArray(row.rewards) && row.rewards.length > 0 && row.rewards.length <= 128
      && row.rewards.every(item => isInt(item?.id, 1) && quantity(item.count) && String(item.count) !== '0')));
}

function remember(record, kind, hold, at, rewards) {
  if (!['letter', 'settle'].includes(kind) || !rewards?.length || rewards.length > 128) return;
  const ref = fingerprint([kind, hold.key]);
  const previous = record.history || [];
  if (previous.some(row => row.ref === ref)) return;
  const row = { ref, kind, trip: hash(hold.trip) ? hold.trip : null, at, rewards: rewards.map(({ id, count }) => ({ id, count })) };
  record.history = [row, ...previous].slice(0, limit);
  // 优先保留已有交易声明、额度和事件。日记是有界的显示记录。
  while (record.history.length && (Buffer.byteLength(JSON.stringify(record.history)) > 24576
    || Buffer.byteLength(JSON.stringify(record)) > 240 * 1024)) record.history.pop();
}

function link(record, entries, raw, firstPage) {
  const byTrip = new Map();
  for (const [index, entry] of entries.entries()) {
    const key = tripKey(raw[index]?.trip);
    if (key) byTrip.set(key, byTrip.has(key) ? null : entry);
  }
  const otherReceipts = [];
  for (const row of record.history || []) {
    const entry = byTrip.get(row.trip);
    const receipt = { ref: row.ref, kind: row.kind, at: row.at, rewards: items(row.rewards) };
    if (entry) (entry.receipts ||= []).push(receipt);
    else if (firstPage) otherReceipts.push(receipt);
  }
  return otherReceipts.length ? { otherReceipts } : {};
}

module.exports = { valid, tripKey, remember, link };
