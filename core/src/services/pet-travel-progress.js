'use strict';

const { albumOf, mapOf, passOf, travelPass } = require('./pet-travel-planner');
const { items } = require('./pet-travel-model');

const reads = {
  visits: ['GetMap', {}, mapOf],
  album: ['GetCardBook', { category: 1, book: 0 }, albumOf],
  pass: ['List', { scene: 1 }, passOf],
};

async function refresh(ctx, kind, now) {
  const [method, request, normalize] = reads[kind];
  const progress = ctx.record.progress;
  try {
    const value = normalize(await ctx.read(method, request), now);
    progress[kind] = value;
    progress.checked[kind] = now;
    return value;
  } catch {
    ctx.assertCurrent();
    // Keep the last map for route selection, but never act on an old reward
    // list when we cannot verify it. Revisit only the unavailable source later.
    progress.checked[kind] = now;
    if (kind !== 'visits') ctx.record.blocked[kind] = { until: now + 1800 };
    return null;
  }
}

async function sync(ctx, now, includeAll, starter = false) {
  const { record } = ctx;
  let updated = false;
  for (const kind of Object.keys(reads)) {
    // Before the initial pack, the map is gated and the album is incomplete.
    if (starter && kind !== 'pass' && !record.holds[kind]) continue;
    const ts = record.progress.checked[kind] || 0;
    if (record.holds[kind] || (includeAll && (now < ts || now - ts >= 1800))) {
      await refresh(ctx, kind, now);
      updated = true;
    }
  }
  if (updated) ctx.save();
}

function summary(record, now) {
  const { visits, album, pass } = record.progress;
  const open = pass && pass.ends > now;
  return {
    cities: visits ? Object.values(visits).filter(n => n > 0).length : null,
    cards: album?.known || album?.cards?.length ? album.cards.length : null,
    bookReady: album?.pending?.filter(r => !record.finished.album.includes(r.id)).length || 0,
    level: open ? pass.level : null,
    passReady: open ? pass.pending.filter(id => !record.finished.pass.includes(id)).length : 0,
  };
}

// Only the free, unlocked tiers of this season are eligible. The RPC adapter
// also restricts the activity selector, so this never unlocks or buys a tier.
function eligible(record, kind, now) {
  const entry = record.progress[kind];
  if (!entry || record.holds[kind]) return [];
  const ids = kind === 'album' ? entry.pending.map(r => r.id) : entry.ends > now + 30 ? entry.pending : [];
  return ids.filter(id => !record.finished[kind].includes(id));
}

function propose(record, now) {
  for (const kind of ['album', 'pass']) {
    const ids = eligible(record, kind, now);
    if (ids.length && !(record.blocked[kind]?.until > now)) {
      return { action: kind, reason: kind === 'album' ? '明信片收集已达标，领取图册奖励' : '川蜀纪行已升级，收取免费奖励' };
    }
  }
  return null;
}

async function prepare(ctx, kind, now) {
  const fresh = await refresh(ctx, kind, now);
  ctx.save();
  if (!fresh) return null;
  const ids = eligible(ctx.record, kind, now);
  if (!ids.length) return null;
  const hold = { at: now, checks: 0, ids: kind === 'album' ? ids.slice(0, 1) : ids };
  return kind === 'album'
    ? { hold, method: 'ClaimBookProgressReward', payload: { reward: ids[0], book: 1 } }
    : { hold, method: 'Operate', payload: { id: travelPass, command: 76 } };
}

function receipt(record, key, hold, reply) {
  const entry = record.progress[key];
  const claimed = new Set(entry?.claimed || []);
  let rewards = [];
  if (key === 'album' && Number(reply?.album?.book) === 1 && reply.album.claimed?.map(Number).includes(hold.ids[0])) {
    claimed.add(hold.ids[0]);
    rewards = items(reply.items);
  } else if (key === 'pass' && Number(reply?.id) === travelPass && Number(reply?.command) === 76
    && reply.rewards?.ids?.some(id => hold.ids.includes(Number(id)))) {
    for (const id of reply.rewards.ids) claimed.add(Number(id));
    rewards = items(reply.rewards.items);
  }
  const found = hold.ids.filter(id => claimed.has(id));
  if (!found.length) return null;
  record.finished[key] = [...new Set(record.finished[key].concat(found))].slice(-200);
  record.progress.checked[key] = 0;
  return { message: key === 'album' ? '已领取明信片图册奖励' : '已领取川蜀纪行奖励', rewards };
}

module.exports = { sync, summary, propose, prepare, receipt };
