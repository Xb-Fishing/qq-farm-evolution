'use strict';

// The root selects a group for discovery. Only the nested, personal pass can
// establish eligibility. Never derive a claim from the root's visibility.
const travelRoot = 2026122500;
const travelPass = 2026122501;
const { milestones } = require('./pet-travel-guide');
const rewardsAt = milestones.map(([target]) => target);

function uint(value) {
  const n = typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function quantity(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (!['number', 'string'].includes(typeof value) || !/^(?:0|[1-9]\d{0,18})$/.test(String(value))) return null;
  return BigInt(value) <= 9223372036854775807n ? String(value) : null;
}

function valid(condition) {
  if (!condition) throw new Error('奖励列表不完整，请稍后刷新');
}

function rewardRows(rows) {
  valid(Array.isArray(rows) && rows.length <= 64);
  return rows.map(row => {
    const id = uint(row?.id);
    const count = quantity(row?.count);
    valid(id && count && count !== '0');
    return { id, count };
  });
}

function idsFrom(ids, max = 200) {
  valid(Array.isArray(ids) && ids.length <= max);
  const values = ids.map(uint);
  valid(values.every(id => id && id <= max) && new Set(values).size === values.length);
  return values;
}

function albumOf(data, bookIds) {
  valid(Array.isArray(data?.albums) && Array.isArray(data.cards));
  const albums = data.albums.filter(row => uint(row?.book) === 1);
  valid(albums.length <= 1);
  const cards = new Set();
  for (const row of data.cards) {
    const id = uint(row?.id);
    if (!bookIds.has(id)) continue;
    const count = quantity(row.count ?? 0);
    const acquired = uint(row.acquired ?? 0);
    valid(count !== null && acquired !== null);
    if (count !== '0' || acquired > 0) cards.add(id);
  }
  // Before the first claim a populated book may omit its empty claim
  // history. A completely empty payload or a different book proves nothing.
  const known = albums.length === 1 || (!data.albums.length && cards.size > 0);
  const claimed = albums.length ? idsFrom(albums[0].claimed, rewardsAt.length) : [];
  const pending = known ? rewardsAt.map((target, i) => ({ target, id: i + 1 }))
    .filter(row => row.target <= cards.size && !claimed.includes(row.id)) : [];
  return { cards: [...cards], pending, claimed, known };
}

// Conditions are descriptive. Eligibility still comes from the current
// account's tier state and its two independent claim flags.
function conditionsOf(rows) {
  if (!Array.isArray(rows) || rows.length > 16) return [];
  return rows.flatMap(row => {
    const current = quantity(row?.current ?? 0);
    const target = quantity(row?.target);
    return current && target && target !== '0' ? [{ current, target, reached: row.reached === true }] : [];
  });
}

function passOf(data, now) {
  valid(Array.isArray(data?.groups));
  const groups = data.groups.filter(row => uint(row?.info?.id) === travelRoot);
  if (!groups.length) return null;
  valid(groups.length === 1 && Array.isArray(groups[0].children));
  const nodes = groups[0].children.filter(row => uint(row?.info?.id) === travelPass);
  if (!nodes.length) return null;
  valid(nodes.length === 1);
  const { info, pass } = nodes[0];
  const starts = uint(info.starts);
  const ends = uint(info.ends);
  valid(uint(info.group) === travelRoot && starts && ends > starts && ends <= 9999999999);
  const base = { id: travelPass, starts, ends };
  if (now < starts || now >= ends || ![1, 3].includes(uint(info.status)))
    return { ...base, status: now < starts ? 'upcoming' : now >= ends ? 'ended' : 'unavailable' };
  valid(uint(pass?.kind) === 2 && Array.isArray(pass.tiers) && pass.tiers.length > 0);
  valid(pass.unlocked === undefined || typeof pass.unlocked === 'boolean');
  const unlocked = pass.unlocked === true;
  const ids = idsFrom(pass.tiers.map(t => t?.id));
  let itemCount = 0;
  const tiers = pass.tiers.map((tier, index) => {
    const state = uint(tier.state);
    valid(tier.claimed === undefined || typeof tier.claimed === 'boolean');
    const free = rewardRows(tier.free === undefined ? [] : tier.free);
    const bonus = rewardRows(tier.bonus === undefined ? [] : tier.bonus);
    valid(tier.bonusClaimed === undefined || typeof tier.bonusClaimed === 'boolean');
    // Operate has no per-tier selector. Do not submit the other tiers
    // when a free reward's availability cannot be classified.
    valid(!free.length || tier.claimed === true || [1, 2, 3].includes(state));
    valid(!bonus.length || !unlocked || tier.bonusClaimed === true || [1, 2, 3].includes(state));
    itemCount += free.length + bonus.length;
    valid(itemCount <= 400);
    const track = (rewards, claimed) => !rewards.length ? 'unavailable' : claimed || state === 3 ? 'claimed'
      : state === 1 ? 'locked' : 'ready';
    const freeStatus = track(free, tier.claimed);
    const bonusStatus = !unlocked && bonus.length ? 'restricted' : track(bonus, tier.bonusClaimed);
    const statuses = [freeStatus, bonusStatus];
    const status = ['ready', 'locked', 'claimed'].find(value => statuses.includes(value)) || 'unavailable';
    return { id: ids[index], status, free, bonus, freeStatus, bonusStatus, conditions: conditionsOf(tier.conditions) };
  }).sort((a, b) => a.id - b.id);
  return { ...base, unlocked, status: 'available', level: uint(pass.level), score: quantity(pass.score), tiers,
    pending: tiers.filter(t => t.status === 'ready').map(t => t.id),
    claimed: tiers.filter(t => t.status === 'claimed').map(t => t.id) };
}

module.exports = { travelRoot, travelPass, rewardsAt, uint, quantity, rewardRows, idsFrom, albumOf, passOf };
