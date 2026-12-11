'use strict';

const LANES = ['steal', 'farm', 'help'];
const TRANSIENT = new Set(['RANCH_FARM_PRIORITY', 'RANCH_BUDGET_BUSY', 'RANCH_BUSY',
  'RANCH_FARM_BUSY', 'RANCH_AUTOMATION_PAUSED', 'RANCH_SCENE_RECOVERING', 'RANCH_LOCAL_REQUEST_TIMEOUT']);
const empty = () => ({ farm: 0, help: 0, steal: 0 });

// The farm publishes its ordinary patrol and help opportunities. Ranch maturity,
// retry and in-flight state belong to this clock, including while the farm is busy.
function createRanchScheduler(options) {
  const now = options.now || Date.now;
  let pending = empty();
  let retryAt = empty();
  let active = false;
  let generation = 0;
  let running = false;
  let armedAt = 0;
  let lastLane = -1;
  let waitForFarmUntil = 0;
  let lastKnownAt;
  let lastKnownDue = false;

  function getRanchSchedule() {
    const hints = options.read() || {};
    function at(lane) {
      if (!hints[lane]) return Infinity;
      const deadline = hints[lane + 'At'];
      return Math.max(waitForFarmUntil, retryAt[lane], Math.min(
        pending[lane] || Infinity, Number.isFinite(deadline) ? deadline : Infinity));
    }
    return { ...hints, farmAt: at('farm'), helpAt: at('help'), stealAt: at('steal') };
  }

  function report(reason, lane, knownAt) {
    try { options.onStatus?.(reason, lane, knownAt); } catch { /* Logging cannot interrupt a due turn. */ }
  }

  function cancel() {
    options.cancel();
    armedAt = 0;
  }

  function dueTurns(schedule = getRanchSchedule()) {
    // Rotate equal deadlines so repeated ready-to-collect hints cannot starve cleaning.
    return LANES.map((_, index) => LANES[(lastLane + 1 + index) % LANES.length])
      .filter(lane => schedule[lane] && Number.isFinite(schedule[lane + 'At']))
      .map(lane => ({ lane, at: schedule[lane + 'At'] }))
      .sort((a, b) => a.at - b.at);
  }

  function refresh() {
    if (!active || running) return;
    const time = now();
    const schedule = getRanchSchedule();
    if (options.ready() && schedule.steal) {
      const known = Number.isFinite(schedule.knownStealAt) ? schedule.knownStealAt : 0;
      const due = known > 0 && known <= time;
      if (lastKnownAt === undefined || Boolean(known) !== Boolean(lastKnownAt) || due !== lastKnownDue
        || (!due && Math.abs(known - lastKnownAt) >= 1000)) {
        lastKnownAt = known;
        lastKnownDue = due;
        report(known ? 'maturity' : 'discover', 'steal', known);
      }
    } else lastKnownAt = undefined;
    const turn = dueTurns(schedule)[0];
    if (!turn || !options.ready()) { if (armedAt) cancel(); return; }
    const next = Math.max(time + 1, turn.at, time + options.pauseMs(), waitForFarmUntil);
    if (armedAt === next) return;
    if (armedAt) cancel();
    armedAt = next;
    options.arm(Math.min(next - time, 2147483647));
  }

  function offer(lane) {
    if (!active || !options.read()?.[lane]) return;
    pending[lane] ||= now();
    refresh();
  }

  async function tick() {
    armedAt = 0;
    if (!active || running || !options.ready()) return;
    if (options.pauseMs() > 0) { refresh(); return; }
    const time = now();
    const turn = dueTurns()[0];
    if (!turn || turn.at > time) { refresh(); return; }
    if (options.farmStrikeDue()) {
      if (!waitForFarmUntil) report('farm_priority', turn.lane);
      waitForFarmUntil = time + options.retryMs();
      refresh();
      return;
    }
    waitForFarmUntil = 0;
    const { lane } = turn;
    const owner = generation;
    running = true;
    lastLane = LANES.indexOf(lane);
    const opportunity = pending[lane];
    pending[lane] = 0;
    try {
      const result = await options.run(lane);
      if (generation !== owner) return;
      if (result?.deferred || result?.data?.deferred || TRANSIENT.has(result?.code)) {
        pending[lane] ||= opportunity || time;
        retryAt[lane] = now() + options.retryMs();
      } else if (!(result?.anotherFriendDue || result?.data?.anotherFriendDue) && getRanchSchedule()[lane + 'At'] <= now()) {
        // A still-due hint after a skipped/unsuccessful turn must not spin the timer.
        retryAt[lane] = now() + options.retryMs();
      } else {
        retryAt[lane] = 0;
      }
    } catch (error) {
      if (generation === owner) {
        retryAt[lane] = now() + options.retryMs();
        options.onError(error);
      }
    } finally {
      if (generation === owner) {
        running = false;
        refresh();
      }
    }
  }

  function stop() {
    active = false;
    lastKnownAt = undefined;
    running = false;
    waitForFarmUntil = 0;
    generation++;
    pending = empty();
    retryAt = empty();
    lastLane = -1;
    cancel();
  }

  return { start() { active = true; refresh(); }, stop, offer, refresh, tick, getRanchSchedule,
    farmTurnEnded() {
      if (waitForFarmUntil && !options.farmStrikeDue()) { waitForFarmUntil = 0; refresh(); }
    },
    isRunning: () => running,
    snapshot: () => ({ pending: { ...pending }, retryAt: { ...retryAt }, lastLane }),
    restore(value) {
      pending = { ...empty(), ...value?.pending };
      retryAt = { ...empty(), ...value?.retryAt };
      lastLane = value?.lastLane ?? -1;
    },
  };
}

module.exports = { createRanchScheduler };
