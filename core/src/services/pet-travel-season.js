'use strict';

// The root selects a group for discovery. Only the nested, personal pass can
// establish eligibility. Never derive a claim from the root's visibility.
const travelRoot = 2026122500;
const travelPass = 2026122501;
const rewardsAt = [5, 10, 20, 30, 40];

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
  const known = albums.length === 1;
  const claimed = known ? idsFrom(albums[0].claimed, rewardsAt.length) : [];
  const pending = known ? rewardsAt.map((target, i) => ({ target, id: i + 1 }))
    .filter(row => row.target <= cards.size && !claimed.includes(row.id)) : [];
  return { cards: [...cards], pending, claimed, known };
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
  const ids = idsFrom(pass.tiers.map(t => t?.id));
  let itemCount = 0;
  const tiers = pass.tiers.map((tier, index) => {
    const state = uint(tier.state);
    valid(tier.claimed === undefined || typeof tier.claimed === 'boolean');
    const free = rewardRows(tier.free === undefined ? [] : tier.free);
    // Operate has no per-tier selector. Do not submit the other tiers
    // when a free reward's availability cannot be classified.
    valid(!free.length || tier.claimed === true || [1, 2, 3].includes(state));
    itemCount += free.length;
    valid(itemCount <= 400);
    const status = tier.claimed || state === 3 ? 'claimed' : state === 1 ? 'locked'
      : state === 2 && free.length ? 'ready' : 'unavailable';
    return { id: ids[index], status, free };
  }).sort((a, b) => a.id - b.id);
  return { ...base, status: 'available', level: uint(pass.level), score: quantity(pass.score), tiers,
    pending: tiers.filter(t => t.status === 'ready').map(t => t.id),
    claimed: tiers.filter(t => t.status === 'claimed').map(t => t.id) };
}

module.exports = { travelRoot, travelPass, rewardsAt, uint, quantity, rewardRows, idsFrom, albumOf, passOf };
