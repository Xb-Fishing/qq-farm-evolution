'use strict';

const { getDailyQuietRemainMs, parsePauseUntilMs } = require('../utils/pause-until');

// A daily exception for the owner's own trip never overrides an explicit
// suspension or idle protection. Keep the original quiet deadline intact.
function quietDue(hours, now, idleUntil, next) {
  const remaining = getDailyQuietRemainMs(hours, now);
  if (!remaining || !Number.isFinite(next)) return Infinity;
  const manual = parsePauseUntilMs(hours.pauseUntil);
  const due = Math.max(now, next, Number.isFinite(manual) ? manual : 0,
    hours.idleProtectionEnabled ? idleUntil : 0);
  return due < now + remaining ? due : Infinity;
}

function quietEnabled(policy) {
  return policy.quietTravel === true && (policy.smart || policy.autoClaim || policy.autoDepart);
}

function quietDelay(result) {
  if (!result) return Infinity;
  if (result.unavailable) return 1800000;
  if (result.notice) return 180000;
  if (result.attempted || result.changed) return result.failed || result.changed ? 30000 : 5000;
  const t = result.travel;
  if (!t) return 60000;
  if (t.pendingTrip) return 30000;
  if (t.stage === 'returning') return 60000;
  const next = [t.preparedAt, t.end, t.invitationWait?.until, ...t.dogs.map(d => d.rest)]
    .filter(at => Number.isSafeInteger(at) && at > t.now);
  return Math.max(5000, Math.min(300000, (Math.min(...next) - t.now + 2) * 1000));
}

function waitMinutes(p) {
  return p.autoJoin && (p.smart || p.autoDepart) && p.joinList?.length !== 0 ? p.joinWaitMinutes || 0 : 0;
}

function clearWindow(record) {
  delete record.joinUntil;
  delete record.joinAfter;
}

// Never extend the deadline on refresh, inventory changes, or a restart.
// Keep an expired deadline until the pet actually leaves. Otherwise a solo
// supply purchase would re-arm the wait on the very next tick.
function noInvitation(ctx, now) {
  const r = ctx.record;
  const minutes = waitMinutes(r.policy);
  if (minutes && !r.joinUntil) r.joinUntil = now + minutes * 60;
  r.joinAfter = r.joinUntil > now ? Math.min(now + 60, r.joinUntil) : now + 120;
  ctx.save();
}

function waiting(record, panel) {
  if (!waitMinutes(record.policy) || !panel.canStart || !(record.joinUntil > panel.now)) return null;
  return { until: record.joinUntil, next: Math.min(record.joinAfter || panel.now, record.joinUntil) };
}

module.exports = { quietDue, quietEnabled, quietDelay, clearWindow, noInvitation, waiting };
