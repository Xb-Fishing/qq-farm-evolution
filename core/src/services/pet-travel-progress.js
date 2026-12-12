'use strict';

const { randomUUID } = require('node:crypto');
const { milestones, skills, experience, keepsakes } = require('./pet-travel-guide');
const { cities } = require('./pet-travel-model');
const { routes, albumOf, mapOf, passOf, travelPass, rewardsAt } = require('./pet-travel-planner');
const { rewardRows, idsFrom, uint } = require('./pet-travel-season');
const { fingerprint } = require('./feature-journal');
const { items } = require('./pet-travel-model');
const { getItemImageById } = require('../config/gameConfig');

const reads = {
  visits: ['GetMap', {}, mapOf],
  album: ['GetCardBook', { category: 1, book: 0 }, albumOf],
  pass: ['List', { scene: 1 }, passOf],
};
const isReward = key => key === 'album' || key === 'pass';
const seconds = ctx => Math.floor(ctx.now() / 1000);
const label = key => key === 'pass' ? '川蜀纪行奖励' : '明信片图册奖励';

// A pass claim always covers the whole batch. When the server offers a
// confirmed tier again, wait for a consistent list before claiming new tiers.
const freeState = tier => tier.freeStatus || tier.status;
function expectedItems(tier) {
  return [...(freeState(tier) === 'ready' ? tier.free : []),
    ...(tier.bonusStatus === 'ready' ? tier.bonus : [])];
}
function overlapsReceipt(record) {
  return record.progress.pass?.tiers?.some(t => (freeState(t) === 'ready' && record.finished.pass.includes(t.id))
    || (t.bonusStatus === 'ready' && record.finished.bonus?.includes(t.id)));
}

// Both the reader and its timer use the same absolute deadline. A failed
// read or a pending receipt gets an earlier observation, never a write retry.
function nextReadAt(record, kind, now, panel = false) {
  const ts = record.progress.checked?.[kind];
  const entry = record.progress[kind];
  if (!Number.isSafeInteger(ts) || ts <= 0 || ts > now || (kind === 'pass' && entry && !entry.status)) return now;
  const quiet = 1800;
  if (!isReward(kind)) return ts + quiet;
  let delay = panel ? 60 : quiet;
  const hold = record.holds[kind];
  if (hold) delay = Math.min(delay, Math.max(60, ts - hold.at));
  else if (record.progress.failed?.[kind] || (kind === 'pass' && overlapsReceipt(record)))
    delay = Math.min(delay, 180);
  const next = ts + delay;
  if (kind !== 'pass' || !entry) return next;
  if (entry.status === 'upcoming' && entry.starts > ts) return Math.min(next, entry.starts);
  if (entry.status === 'available' && entry.ends - 60 > ts) return Math.min(next, entry.ends - 60);
  return next;
}

function eligible(record, kind, now) {
  const entry = record.progress[kind];
  if (!entry || record.progress.failed?.[kind] || record.holds[kind] || record.blocked[kind]?.until > now) return [];
  const done = record.finished[kind];
  if (kind === 'album') return entry.known ? entry.pending.map(r => r.id).filter(id => !done.includes(id)) : [];
  if (entry.status !== 'available' || entry.starts > now || entry.ends <= now + 30) return [];
  return overlapsReceipt(record) ? [] : entry.pending;
}

function summary(record, now, starter, rank = 0) {
  const { visits, album, pass, failed } = record.progress;
  const status = (kind, fallback) => record.holds[kind] ? 'review'
    : failed?.[kind] ? 'error' : record.blocked[kind]?.until > now ? 'cooldown' : fallback;
  const cards = album?.known || album?.cards?.length ? album.cards.length : null;
  const bookReady = starter ? 0 : eligible(record, 'album', now).length;
  const passReady = eligible(record, 'pass', now).length;
  const stage = (key, id, state) => {
    if (record.holds[key]?.ids.includes(id)) return 'review';
    if (record.finished[key].includes(id)) return 'claimed';
    return state;
  };
  const albumState = starter ? 'starter' : status('album', album?.known ? 'available' : 'unavailable');
  const book = { status: albumState, tiers: [] };
  if (!starter && album?.known) book.tiers = rewardsAt.map((target, i) => {
    const id = i + 1;
    const state = album.claimed.includes(id) ? 'claimed' : cards >= target ? 'ready' : 'locked';
    const [, item, count] = milestones[i];
    const preview = record.albumReceipts?.[id] || [{ id: item, count }];
    return { id, target, status: stage('album', id, state), rewards: items(preview) };
  });
  const expired = pass && pass.ends <= now;
  const available = pass?.status === 'available' && !expired && pass.starts <= now;
  const tiers = available ? pass.tiers.map(row => {
    const freeStatus = stage('pass', row.id, freeState(row));
    const bonusStatus = record.finished.bonus?.includes(row.id) ? 'claimed' : row.bonusStatus;
    const state = [freeStatus, bonusStatus];
    const status = state.includes('review') ? 'review' : state.includes('ready') ? 'ready'
      : state.includes('claimed') ? 'claimed' : row.status;
    return { id: row.id, status, freeStatus, bonusStatus, conditions: row.conditions || [],
      rewards: items(row.free).map(item => ({ ...item, image: getItemImageById(item.id) })),
      bonus: items(row.bonus).map(item => ({ ...item, image: getItemImageById(item.id) })) };
  }) : [];
  const waiting = overlapsReceipt(record) && tiers.some(tier => tier.status === 'ready');
  const passState = expired ? 'ended' : status('pass', available && pass.ends <= now + 30 ? 'ending'
    : waiting ? 'syncing' : pass?.status || 'unlisted');
  const nextRewardAt = Math.min(nextReadAt(record, 'pass', now),
    starter ? Infinity : nextReadAt(record, 'album', now));
  const level = available ? pass.level : null;
  return {
    cities: visits ? Object.values(visits).filter(n => n > 0).length : null,
    atlas: Object.entries(cities).map(([key, name]) => {
      const id = Number(key);
      const route = routes.find(r => r.city === id);
      const ids = route?.cards || [];
      return { id, name, visits: visits ? visits[id] || 0 : null, total: ids.length, food: route?.id || 0,
        collected: album?.known ? ids.filter(card => album.cards.includes(card)).length : null };
    }),
    skills, nextExp: experience[rank - 1] || null, keepsakes: keepsakes.map(([id, name]) => ({ id, name })),
    cards, bookReady, passReady, nextRewardAt, level, album: book,
    pass: { status: passState, unlocked: available && pass.unlocked === true,
      bonusReady: passReady ? tiers.filter(t => t.bonusStatus === 'ready').length : 0, starts: pass?.starts, ends: pass?.ends, level, score: available ? pass.score : null, tiers },
  };
}

// An independent fresh read can retire only the exact pending IDs it proves
// claimed. It isn't a new reward event and does not attribute items to the bot.
function settle(ctx, kind, confirmed, rewards) {
  const { record } = ctx;
  const hold = record.holds[kind];
  if (!hold) return false;
  const found = hold.ids.filter(id => confirmed.includes(id));
  if (!found.length) return false;
  const remaining = hold.ids.filter(id => !found.includes(id));
  if (remaining.length) hold.ids = remaining;
  else delete record.holds[kind];
  const remember = (track, ids) => {
    if (ids.length) record.finished[track] = [...new Set([...(record.finished[track] || []), ...ids])].slice(-200);
  };
  remember(kind, found.filter(id => !hold.freeIds || hold.freeIds.includes(id)));
  remember('bonus', found.filter(id => hold.bonusIds?.includes(id)));
  const entry = record.progress[kind];
  if (rewards && entry) {
    entry.claimed = [...new Set([...entry.claimed, ...found])];
    if (kind === 'album' && found.length === 1) {
      record.albumReceipts ||= {};
      record.albumReceipts[found[0]] = rewards.map(({ id, count }) => ({ id, count }));
    }
    entry.pending = entry.pending.filter(row => !found.includes(kind === 'pass' ? row : row.id));
    for (const tier of entry.tiers || []) {
      if (!found.includes(tier.id)) continue;
      if (freeState(tier) === 'ready') tier.freeStatus = 'claimed';
      if (tier.bonusStatus === 'ready') tier.bonusStatus = 'claimed';
      tier.status = 'claimed';
    }
    record.progress.checked[kind] = 0;
  }
  const message = rewards ? `已领取${label(kind)}${remaining.length ? '，其余档位仍在核对' : ''}`
    : `已核对${label(kind)}的领取状态${remaining.length ? '，仍有档位待确认' : ''}`;
  record.recent = { at: seconds(ctx), message, rewards: rewards || [] };
  record.seq++;
  // Commit the local event with the exact positive receipt. A later read of
  // claimed tiers is never evidence of a new reward.
  const receipt = rewards && { id: randomUUID(), at: Date.now(), action: `travel_${kind}` };
  if (receipt) {
    const pending = Array.isArray(record.pendingEvents) ? record.pendingEvents : [];
    record.pendingEvents = [...pending, receipt].slice(-200);
  }
  ctx.save();
  if (receipt) {
    require('./warehouse').invalidatePanelBagCache?.();
    require('./automation-observability').logActivityAction(receipt.action, found.length, receipt);
  }
  return true;
}

async function refresh(ctx, kind) {
  const [method, request, normalize] = reads[kind];
  const progress = ctx.record.progress;
  progress.failed ||= {};
  let value;
  try {
    const reply = await ctx.read(method, request);
    value = normalize(reply, seconds(ctx));
    delete progress.failed[kind];
  } catch {
    ctx.assertCurrent();
    // A previous map can still guide a route. Never reuse old eligibility.
    progress.failed[kind] = true;
    value = kind === 'visits' ? progress.visits : null;
  }
  progress[kind] = value;
  progress.checked[kind] = seconds(ctx);
  if (isReward(kind) && value?.claimed) {
    const hold = ctx.record.holds[kind];
    if (kind === 'pass' && hold) {
      // An entitlement can appear after a free-only request. Compare just
      // the tracks that were actually offered at submission time.
      const confirmed = value.tiers.filter(t => (!(hold.freeIds || hold.ids).includes(t.id) || freeState(t) === 'claimed')
        && (!hold.bonusIds?.includes(t.id) || t.bonusStatus === 'claimed')).map(t => t.id);
      settle(ctx, kind, confirmed);
    } else settle(ctx, kind, value.claimed);
  }
  return value;
}

async function sync(ctx, now, mode, starter) {
  const { record } = ctx;
  let updated = false;
  for (const kind of Object.keys(reads)) {
    if (starter && kind !== 'pass') continue;
    if (mode === 'rewards' && kind === 'visits') continue;
    if (now >= nextReadAt(record, kind, now, mode === 'panel')) {
      await refresh(ctx, kind);
      updated = true;
    }
  }
  if (updated) ctx.save();
}

function propose(record, now) {
  for (const kind of ['album', 'pass']) {
    if (eligible(record, kind, now).length)
      return { action: kind, reason: kind === 'album' ? '明信片收集已达标，领取图册奖励' : '收取川蜀纪行已解锁奖励' };
  }
  return null;
}

function target(record, kind, now) {
  const ids = eligible(record, kind, now);
  if (!ids.length) return null;
  if (kind === 'album') return { ids: ids.slice(0, 1) };
  const { starts, ends, tiers } = record.progress.pass;
  const ready = tiers.filter(t => ids.includes(t.id));
  return { ids, starts, ends, rewards: ready.map(expectedItems),
    freeIds: ready.filter(t => freeState(t) === 'ready').map(t => t.id),
    bonusIds: ready.filter(t => t.bonusStatus === 'ready').map(t => t.id) };
}

async function prepare(ctx, kind) {
  const before = target(ctx.record, kind, seconds(ctx));
  if (!before) return null;
  await refresh(ctx, kind);
  ctx.save();
  const now = seconds(ctx);
  const fresh = target(ctx.record, kind, now);
  if (!fresh || fingerprint(before) !== fingerprint(fresh)) return null;
  const hold = { at: now, checks: 0, ids: fresh.ids };
  if (kind === 'pass') Object.assign(hold, { freeIds: fresh.freeIds, bonusIds: fresh.bonusIds });
  return kind === 'album'
    ? { hold, method: 'ClaimBookProgressReward', payload: { reward: hold.ids[0], book: 1 } }
    : { hold, method: 'Operate', payload: { id: travelPass, command: 76 } };
}

function totals(rows) {
  const counts = new Map();
  for (const { id, count } of rows) counts.set(id, (counts.get(id) || 0n) + BigInt(count));
  return counts;
}

function receipt(ctx, kind, reply) {
  const hold = ctx.record.holds[kind];
  if (!reply || !hold) return false;
  let ids, rewards;
  try {
    if (kind === 'album') {
      if (uint(reply.album?.book) !== 1) return false;
      const claimed = idsFrom(reply.album.claimed, rewardsAt.length);
      const target = hold.ids[0];
      const previous = new Set([...ctx.record.progress.album.claimed, ...ctx.record.finished.album]);
      if (hold.ids.length !== 1 || !claimed.includes(target)
        || claimed.some(id => id !== target && !previous.has(id))) return false;
      ids = hold.ids;
      rewards = rewardRows(reply.items);
    } else {
      if (uint(reply.id) !== travelPass || uint(reply.command) !== 76) return false;
      ids = idsFrom(reply.rewards?.ids);
      if (!ids.length || ids.some(id => !hold.ids.includes(id))) return false;
      rewards = rewardRows(reply.rewards.items);
      const received = totals(rewards);
      const expected = totals(ctx.record.progress.pass.tiers.filter(t => ids.includes(t.id)).flatMap(expectedItems));
      if (received.size !== expected.size || [...expected].some(([id, count]) => received.get(id) !== count)) return false;
    }
  } catch { return false; }
  return rewards.length > 0 && settle(ctx, kind, ids, items(rewards));
}

module.exports = { sync, summary, propose, prepare, receipt, refresh, isReward };
