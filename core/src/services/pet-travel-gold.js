'use strict';

const { isInt } = require('./feature-journal');
const { day } = require('./pet-travel-access');

function validLedgerDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function valid(r) {
  const pause = r.goldRecovery;
  return isInt(r.spent) && (validLedgerDay(r.day) || (r.day === '' && !r.spent))
    && (r.goldConflictDay === undefined || validLedgerDay(r.goldConflictDay))
    && (r.confirmedGold === undefined || isInt(r.confirmedGold, 0, r.spent))
    && (r.legacyGold === undefined || isInt(r.legacyGold, 0, r.spent - (r.confirmedGold ?? 0)))
    && (pause === undefined || (validLedgerDay(pause?.detected) && validLedgerDay(pause.through)
      && pause.through <= pause.detected));
}

// A fiscal mismatch cannot identify a successful purchase. Only the
// migration of a stored, owner-checked journal may isolate it. The journal
// backs up the original before committing this reservation or doing any RPC.
function recover(r, now) {
  if (valid(r) || !isInt(now, 1) || now > 8640000000000000 - 28800000) return;
  const today = day(now);
  if (!validLedgerDay(today)) return;
  const prior = r.goldRecovery;
  if (prior !== undefined && (!validLedgerDay(prior?.detected) || !validLedgerDay(prior?.through)
    || prior.through > prior.detected)) return;
  const known = validLedgerDay(r.day) && r.day <= today;
  const through = known ? r.day : today;
  if (!known) {
    // Keep the fragment boundary when the gold date alone is unreadable.
    r.day = r.cards?.spent > 0 && validLedgerDay(r.cards.day) ? r.cards.day : today;
  }
  const amount = n => isInt(n) ? n : 0;
  const parts = Math.min(Number.MAX_SAFE_INTEGER, amount(r.legacyGold) + amount(r.confirmedGold));
  r.spent = Math.max(amount(r.spent), parts);
  delete r.confirmedGold;
  delete r.legacyGold;
  if (r.spent) r.legacyGold = r.spent;
  r.goldRecovery = { detected: today, through: prior?.through > through ? prior.through : through };
}

function conflict(r) {
  return !!r.goldConflictDay && r.goldConflictDay >= r.day;
}

function locked(r) {
  return conflict(r) || (!!r.goldRecovery && r.goldRecovery.through >= r.day);
}

module.exports = { validLedgerDay, valid, recover, conflict, locked };
