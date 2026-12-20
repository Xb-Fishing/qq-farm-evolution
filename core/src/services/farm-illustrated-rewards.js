'use strict';

const { I64_MAX, decimalOf } = require('./item-amounts');

function rewards(items) {
  if (!Array.isArray(items) || !items.length) return;
  const sums = new Map();
  for (const item of items) {
    const id = decimalOf(item?.id);
    const count = decimalOf(item?.count);
    if (!id || id === '0' || !count || count === '0') return;
    const total = (sums.get(id) || 0n) + BigInt(count);
    if (total > I64_MAX) return;
    sums.set(id, total);
  }
  return JSON.stringify([...sums].map(([id, n]) => [id, String(n)]).sort(([a], [b]) => a.localeCompare(b)));
}

function verifiedLevels(reply) {
  if (!Number.isSafeInteger(reply?.current_level) || reply.current_level < 0
    || !Number.isSafeInteger(reply.total_progress) || reply.total_progress < 0
    || !Array.isArray(reply.level_list) || !reply.level_list.length) return;
  const rows = new Map();
  for (const row of reply.level_list) {
    if (!Number.isSafeInteger(row?.level) || row.level < 1 || rows.has(row.level)
      || (row.can_claim && row.claimed) || (row.can_claim && (!rewards(row.rewards)
        || row.level > reply.current_level || !Number.isSafeInteger(row.point_condition)
        || row.point_condition < 0 || row.point_condition > reply.total_progress))) return;
    rows.set(row.level, row);
  }
  return rows;
}

// The caller supplies an account-local state. A lost response is checked by
// reading the affected levels. The next-level preview is never an award.
async function checkBook(state, { read, claim, active }) {
  if (!active()) return;
  const rows = verifiedLevels(await read());
  if (!rows || !active()) return;
  if (state.pending?.length) {
    if (!state.pending.every(id => rows.get(id)?.claimed === true)) return;
    delete state.pending;
    return { reconciled: true };
  }
  const ready = [...rows.values()].filter(x => x.can_claim);
  if (!ready.length) return;
  const expected = rewards(ready.flatMap(x => x.rewards));
  if (!expected) return;
  const ids = ready.map(x => x.level);
  state.pending = ids;
  let receipt;
  try { receipt = await claim(); }
  catch (error) {
    if (error?.isLocalRequestRejection === true || error?.isGovernedRejection === true) delete state.pending;
    throw error;
  }
  const confirmed = receipt?.claimed_level_ids;
  if (!active() || !Array.isArray(confirmed) || confirmed.length !== ids.length
    || !ids.every(id => confirmed.includes(id)) || rewards(receipt.items) !== expected) return;
  const after = verifiedLevels(await read());
  if (!active() || !after || !ids.every(id => after.get(id)?.claimed === true)) return;
  delete state.pending;
  return { items: receipt.items, count: ids.length };
}

module.exports = { checkBook, verifiedLevels };
