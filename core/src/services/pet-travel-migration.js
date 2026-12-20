'use strict';

// A travel record can outlive several versions of the food catalog. Never
// reconstruct a purchase, a reward, a spending permission or a missing hold.
const { isInt } = require('./feature-journal');
const history = require('./pet-travel-history');
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value);
function decimal(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) return value;
  const n = Number(value);
  return isInt(n) ? n : value;
}
function header(r) {
  return { version: decimal(r?.version), owner: r?.owner, revision: decimal(r?.revision) };
}
function numbers(row, keys) {
  if (plain(row)) for (const key of keys) if (Object.hasOwn(row, key)) row[key] = decimal(row[key]);
}
function normalizePolicy(p, catalog) {
  numbers(p, ['dailyGold', 'dailyFragments', 'dogId', 'foodId', 'toyId', 'count']);
  for (const key of ['smart', 'autoDepart', 'autoClaim']) if (p[key] == null) p[key] = false;
  if (p.dailyGold == null) p.dailyGold = 0;
  for (const key of ['autoRewards', 'rotateGuard']) if (p[key] === null) p[key] = false;
  if (p.dogPriority === null) p.dogPriority = [];
  if (Array.isArray(p.dogPriority)) p.dogPriority = [...new Set(p.dogPriority.map(decimal))];
  for (const key of ['foodPriority', 'buyFoodIds']) {
    if (!Object.hasOwn(p, key)) continue;
    // Preserve an explicit empty purchase list. Malformed options must never
    // turn into the legacy unrestricted gold list, even for a joint trip.
    const ids = Array.isArray(p[key]) ? p[key].map(decimal) : [];
    p[key] = [...new Set(ids.filter(id => catalog.some(row => row.id === id
      && (key === 'foodPriority' || row.goldSupply))))];
  }
}

function upgrade(r, catalog, validPolicy, defaults, now) {
  if (!plain(r.holds) || !plain(r.blocked) || !plain(r.finished)) return null;
  if (plain(r.policy)) normalizePolicy(r.policy, catalog);
  if (!plain(r.policy) || !validPolicy(r.policy)) {
    // A missing selected dog, toy, or recipient must not become a wildcard.
    // Keep every receipt and reservation, but require a new explicit opt-in.
    r.policy = { ...defaults, dailyGold: 0, dailyFragments: 0, buyFoodIds: [], joinList: [], inviteList: [] };
    r.policyRecovered = true;
  }
  numbers(r, ['seq', 'spent', 'legacyGold', 'confirmedGold', 'guardUntil', 'guardReleased', 'joinUntil', 'joinAfter']);
  numbers(r.guardChange, ['to', 'from', 'at', 'seconds']);
  if (plain(r.joinRejections)) numbers(r.joinRejections, Object.keys(r.joinRejections));
  for (const key of ['legacyGold', 'confirmedGold']) if (r[key] === null) delete r[key];
  if (!plain(r.progress)) r.progress = { checked: {} };
  if (!plain(r.progress.checked)) r.progress.checked = {};
  for (const hold of Object.values(r.holds)) {
    numbers(hold, ['at', 'checks']);
    if (plain(hold) && isInt(hold.at, 1) && hold.checks == null) hold.checks = 0;
    for (const key of ['ids', 'freeIds', 'bonusIds']) {
      if (Array.isArray(hold?.[key])) hold[key] = [...new Set(hold[key].map(decimal))];
    }
  }
  for (const track of ['album', 'pass', 'bonus']) {
    if (Array.isArray(r.finished[track])) r.finished[track] = [...new Set(r.finished[track].map(decimal))];
  }
  if (plain(r.cards) && plain(r.cards.holds)) {
    numbers(r.cards, ['spent']);
    for (const hold of Object.values(r.cards.holds)) {
      if (!plain(hold)) continue;
      numbers(hold, ['at', 'checkAt', 'checks']);
      if (isInt(hold.at, 1)) {
        if (hold.checkAt == null) hold.checkAt = hold.at + 30;
        if (hold.checks == null) hold.checks = 0;
      }
    }
  }
  require('./pet-travel-gold').recover(r, now);
  // Diary entries are display-only. Never promote a diary line to a receipt.
  if (!history.valid(r.history)) {
    const entries = [];
    for (const row of Array.isArray(r.history) ? r.history : []) {
      if (!plain(row)) continue;
      if (row.trip === undefined) row.trip = null;
      numbers(row, ['at']);
      if (Array.isArray(row.rewards)) for (const item of row.rewards) numbers(item, ['id']);
      if (history.valid([row]) && !entries.some(item => item.ref === row.ref)) entries.push(row);
      if (entries.length === 32) break;
    }
    r.history = entries;
  }
  return r;
}

module.exports = { header, upgrade };
