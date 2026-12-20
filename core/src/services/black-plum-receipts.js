'use strict';

// Display server-confirmed actions separately from the journal's write guards.
// Keep the last cycle and its predecessor, never batch ids or account data.
const LIMIT = 12;
const amount = n => typeof n === 'string' && /^[1-9]\d{0,18}$/.test(n);
function recent(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(-LIMIT).flatMap(row => {
    if (!Number.isSafeInteger(row?.at) || row.at <= 0 || !amount(row.amount)) return [];
    const recovered = row.action === 'claimSeed' && row.recovered === true;
    if (typeof row.auto !== 'boolean' && !(recovered && row.auto === null)) return [];
    const { action, at, auto, amount: value } = row;
    const item = { action, at, auto, amount: value };
    if (action === 'claimSeed' && value === '24') return [{ ...item, ...(recovered && { recovered: true }) }];
    if (action === 'start' && amount(row.base)) return [{ ...item, base: row.base }];
    if (action === 'continue' && [1, 2, 3].includes(row.round)) return [{ ...item, round: row.round, doubled: row.doubled === true }];
    return action === 'settle' ? [item] : [];
  });
}

function record(journal, action, at, auto, params, reply) {
  let row = { action, at, auto, amount: '24' };
  if (action === 'start') {
    row.amount = params.qingmei_wine_start.items.reduce((n, x) => n + BigInt(x.count), 0n).toString();
    row.base = String(reply.qingmei_brew_started.base_gold);
  } else if (action === 'continue') {
    const q = reply.qingmei_quote;
    row = { ...row, amount: String(q.total_gold), round: Number(q.round), doubled: q.doubled === true };
  } else if (action === 'settle') row.amount = String(reply.qingmei_settlement.total_gold);
  journal.receipts = [...recent(journal.receipts), ...recent([row])].slice(-LIMIT);
}

// The grant, not a bag delta, proves collection. Old journals know only
// the day. Attribute a late result to an attempt only on an exact stock match.
function recoverGrant(journal, day, balance, at) {
  const intent = journal.claimAttempt;
  const count = value => typeof value === 'string' && /^\d{1,19}$/.test(value);
  const matches = intent?.day === day && typeof intent.auto === 'boolean'
    && count(intent.before) && count(balance) && BigInt(balance) - BigInt(intent.before) === 24n;
  const row = { action: 'claimSeed', at, amount: '24', auto: matches ? intent.auto : null, recovered: true };
  journal.claimedDay = day;
  delete journal.claimAttempt;
  journal.lastResult = { action: row.action, at, message: '已核实今日 24 粒黑布林种子已领', recovered: true };
  journal.receipts = [...recent(journal.receipts), row].slice(-LIMIT);
}

module.exports = { recent, record, recoverGrant };
