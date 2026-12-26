'use strict';

const { createFeatureJournal, fingerprint, isInt } = require('./feature-journal');
const { walletBalance } = require('./manual-commerce');
const { strictServerBusinessError } = require('./operation-error-meta');
const { smartPlan, preferredDog, manualSupply, affordsGold } = require('./pet-travel-planner');
const history = require('./pet-travel-history');
const { labels, reconcile, initialStock, stock } = require('./pet-travel-receipts');
const progress = require('./pet-travel-progress');
const { rememberReply, restoreEvents, logPartyStatus } = require('./pet-travel-events');
const model = require('./pet-travel-model');

const cards = require('./pet-travel-cards');
const cardLedger = require('./pet-travel-card-receipts');
const social = require('./pet-travel-social');
const timing = require('./pet-travel-timing');
const access = require('./pet-travel-access');
const guards = require('./pet-guard');
const { quantity } = require('./pet-travel-season');
const goldLedger = require('./pet-travel-gold');

const defaultPolicy = { ...access.defaults, smart: false, dailyGold: 60000, autoClaim: false, autoRewards: false, autoDepart: false,
  rotateGuard: false, quietTravel: false, joinWaitMinutes: 0, dogId: 0, dogPriority: Object.freeze([]), foodId: 0, toyId: 0, count: 1, smartCount: 1 };
const foodCatalog = model.foods.map(([id, name, , goods]) => ({ id, name, goldSupply: !!goods }));
const foodLists = ['foodPriority', 'buyFoodIds'];
const validFoodList = (list, goldOnly) => list === undefined || (Array.isArray(list)
  && list.length <= foodCatalog.length && new Set(list).size === list.length
  && [...list].every(id => foodCatalog.some(food => food.id === id && (!goldOnly || food.goldSupply))));
const dayOf = access.day;
const validPriority = ids => ids === undefined || (Array.isArray(ids) && ids.length <= 32
  && ids.every(id => isInt(id, 1)) && new Set(ids).size === ids.length);
const validPolicy = p => typeof p?.smart === 'boolean' && isInt(p.dailyGold, 0, 1000000) && access.valid(p)
  && (p.smartCount === undefined || isInt(p.smartCount, 1, 9))
  && (p.quietTravel === undefined || typeof p.quietTravel === 'boolean')
  && (p.joinWaitMinutes === undefined || isInt(p.joinWaitMinutes, 0, 30))
  && validPriority(p.dogPriority) && validPriority(p.guardPriority) && (p.rotateGuard === undefined || typeof p.rotateGuard === 'boolean')
  && (p.travelFirst === undefined || typeof p.travelFirst === 'boolean')
  && (!p.travelFirst || (p.rotateGuard && p.guardPriority?.length > 0))
  && (p.autoRewards === undefined || typeof p.autoRewards === 'boolean')
  && typeof p.autoDepart === 'boolean' && typeof p.autoClaim === 'boolean' && isInt(p.dogId)
  && validFoodList(p.foodPriority, false) && validFoodList(p.buyFoodIds, true)
  && (p.foodId === 0 || model.foods.some(([id]) => id === p.foodId))
  && (p.toyId === 0 || model.toys.some(([id]) => id === p.toyId)) && isInt(p.count, 1, 9);
const hasAutomation = p => p.rotateGuard || access.active(p) || p.smart || p.autoClaim || p.autoDepart || p.autoRewards === true;
const needsTravel = r => hasAutomation(r.policy) || r.guardChange || r.sentInvite?.pending || cardLedger.hasPending(r)
  || Object.keys(r.holds).some(key => !progress.isReward(key));

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);

// Only these fixed labels can reach the panel. A key in a local file may
// contain private data and must never become a diagnostic string.
function journalProblem(r) {
  if (!validPolicy(r.policy)) return 'POLICY';
  if (!isInt(r.seq) || !object(r.holds) || !object(r.blocked)
    || !Object.entries(r.holds).every(([key, hold]) =>
      Object.hasOwn(labels, key) && isInt(hold?.at, 1) && isInt(hold.checks)
      && (!progress.isReward(key) || (Array.isArray(hold.ids) && hold.ids.length > 0
        && hold.ids.every(id => isInt(id, 1)) && new Set(hold.ids).size === hold.ids.length)))) return 'ORDERS';
  if (!goldLedger.valid(r)) return 'GOLD';
  if (!guards.valid(r)) return 'GUARD';
  if (!social.validJoinRejections(r.joinRejections)
    || (r.joinUntil !== undefined && !isInt(r.joinUntil, 1))
    || (r.joinAfter !== undefined && !isInt(r.joinAfter))) return 'CONTACTS';
  if (r.cards !== undefined && (!object(r.cards?.holds) || !Array.isArray(r.cards.history) || !isInt(r.cards.spent)
    || (r.cards.spent > 0 && (!goldLedger.validLedgerDay(r.cards.day) || r.cards.day !== r.day))
    || !Object.values(r.cards.holds).every(h => cards.isCard(h?.key) && isInt(h.at, 1) && isInt(h.checkAt, 1))))
    return 'POSTCARDS';
  const tiers = ids => Array.isArray(ids) && ids.every(id => isInt(id, 1, 200));
  if (!object(r.progress?.checked) || !Array.isArray(r.seenLetters)
    || !Array.isArray(r.finished?.album) || !Array.isArray(r.finished?.pass)
    || (r.finished.bonus && !tiers(r.finished.bonus))
    || !['freeIds', 'bonusIds'].every(field => r.holds.pass?.[field] === undefined || tiers(r.holds.pass[field])))
    return 'REWARDS';
  if (!history.valid(r.history)) return 'HISTORY';
  return null;
}

const schema = {
  bindConnection: true,
  initial: () => ({ policy: { ...defaultPolicy }, seq: 0, lastDog: 0, initialChecked: false, holds: {}, blocked: {},
    day: '', spent: 0, progress: { checked: {} }, seenLetters: [], finished: { album: [], pass: [] } }),
  normalizeHeader: r => require('./pet-travel-migration').header(r),
  migrate: (r, now) => require('./pet-travel-migration').upgrade(r, foodCatalog, validPolicy, defaultPolicy, now),
  diagnose: journalProblem,
  validate: r => !journalProblem(r),
  active: r => needsTravel(r) || r.pendingEvents?.length,
};

function view(ctx, state, gold) {
  const { record } = ctx;
  const { letterKey, settlementKey, ...safe } = state;
  const letters = state.letters.map(({ ref, ...letter }) => ({
    ...letter, ready: letter.ready && !record.seenLetters.includes(letter.key),
  }));
  const held = record.holds;
  const stamp = fingerprint([ctx.owner, record.seq, ctx.revision(), state.stage, state.start, state.end,
    record.progress.pass, record.progress.album, state.tripProof.key, [...state.tripProof.partners].sort(),
    [...state.dogs].sort((a, b) => a.id - b.id), state.foods, state.toys, state.starter, letterKey, settlementKey]);
  // Buying supplies is independent of rotating guards, letters and city lists.
  // Bind the confirmation to this account, session, day, inventory and quote.
  const supplyStamp = fingerprint(['supply', ctx.owner, ctx.revision(), record.seq, dayOf(ctx.now()),
    state.foods, state.starter, held.buy, held.start, held.initial, !!record.replenishment]);
  const awaitingSupply = !!held.buy || Object.hasOwn(record, 'replenishment');
  const returning = record.guardTrip?.restore && !ctx.guardOrder;
  const canStart = !returning && !state.starter && !record.guardChange && !held.start && !held.settle && !held.initial && state.stage === 'home' && state.guardKnown;
  const result = { ...safe, letters, stamp, supplyStamp, canStart,
    goldLocked: goldLedger.locked(record), reservedGuard: guards.reserve(record.policy, state.guard),
    canBuy: !goldLedger.locked(record) && !state.starter && !awaitingSupply && !held.start && !held.initial,
    awaitingSupply,
    canSettle: !held.settle && state.stage === 'settle' && settlementKey !== record.stoppedTrip?.key && settlementKey !== record.settled,
    canClaim: !held.letter && letters.some(row => row.ready),
    canInitial: state.starter && !record.initialChecked && !record.stoppedInitial && !held.initial && !held.start && !held.buy && state.stage === 'home',
    reviews: Object.keys(held).map(key => labels[key]), recent: record.recent || null,
    pendingTrip: Object.keys(held).some(key => !progress.isReward(key)),
    social: social.status(ctx, state),
    progress: progress.summary(record, state.now, state.starter, state.level) };
  if (record.guardTrip) {
    result.returnToGuard = !!returning;
    result.guardDispatch = !!state.guard?.known && !record.holds.start && !(record.guardUntil > state.now);
  }
  if (record.guardChange) {
    result.guardChanging = true;
    result.reviews.push('守卫换岗');
    result.pendingTrip = true;
  }
  if (record.guardMessage) result.guardMessage = record.guardMessage;
  if (record.sentInvite?.pending) {
    result.reviews.push('同游邀请');
    result.checkAt = record.sentInvite.checkAt;
  }
  if (result.social.retryAt && result.social.retryAt < result.social.until)
    result.checkAt = Math.min(result.checkAt || Infinity, result.social.retryAt);
  // The first post-write check can be earlier than the shared departure delay.
  // Keep its absolute deadline instead of falling back to the idle interval.
  const departure = record.blocked.start;
  if (canStart && departure?.joinRejected && departure.until > state.now
    && (record.policy.autoJoin || record.policy.autoDepart || record.policy.smart))
    result.checkAt = Math.min(result.checkAt || Infinity, departure.until);
  result.reviews.push(...Object.values(record.cards.holds).map(h => cardLedger.label(h.key)));
  const nextCard = cardLedger.due(ctx);
  if (nextCard && (!result.checkAt || result.checkAt > nextCard)) result.checkAt = nextCard;
  const ready = key => !(record.blocked[key]?.until > state.now);
  const preferred = record.guardReleased && record.policy.rotateGuard
    ? { ...record, policy: { ...record.policy, dogPriority: [record.guardReleased, ...(record.policy.dogPriority || [])] } } : record;
  result.dailyQuiet = ctx.quietTrip || ctx.permission().quiet === true;
  const roster = guards.forTravel(record, result);
  const next = smartPlan(preferred, { ...roster, canInitial: result.canInitial && ready('initial'),
    canClaim: result.canClaim && ready('letter'), canSettle: result.canSettle && ready('settle') }, gold,
    record.policy.smart ? record.policy.smartCount ?? defaultPolicy.smartCount : defaultPolicy.smartCount);
  const immediate = ['initial', 'letter', 'settle'].includes(next.action);
  result.plan = immediate || state.starter || ctx.quietTrip ? next : progress.propose(record, state.now) || next;
  const waiting = timing.waiting(record, result);
  if (waiting) result.invitationWait = waiting;
  if (roster !== result) {
    const start = record.policy.smart ? next : fixedStart(record, roster);
    if (record.policy.autoDepart && start?.action === 'start'
      && !waiting && record.stoppedStart?.key !== tripTarget(state)) result.departFirst = start.dogId;
  }
  if (!ctx.quietTrip && !immediate && !['pass', 'album'].includes(result.plan.action))
    result.plan = guards.next(record, result) || result.plan;
  if (record.policy.smart && record.policy.autoJoin && record.replenishment && result.plan.action === 'start')
    result.plan = { reason: '正在核对补给到账数量，确认后重新匹配同游邀请' };
  if (result.plan.action && !ready(result.plan.action)) result.plan = { reason: '操作条件暂未满足，稍后自动重查' };
  if (result.plan.action === 'start' && record.stoppedStart?.key === tripTarget(state))
    result.plan = { reason: '上次出发未收到新行程，稍后核实宠物和行囊再安排' };
  return result;
}

function tripTarget(state) {
  return fingerprint([state.start, state.end, state.foods.map(food => food.count), state.toys.map(toy => toy.count)]);
}

function sameSupply(a, b) {
  return a?.action === 'buy' && b?.action === 'buy' && a.foodId === b.foodId && a.count === b.count
    && a.cost === b.cost && (a.remaining === undefined || a.remaining === b.remaining);
}

function chooseAuto(record, panel) {
  const p = record.policy;
  if (panel.returnToGuard) return guards.next(record, panel);
  if (p.smart) return panel.plan?.action ? panel.plan : null;
  const ready = key => !(record.blocked[key]?.until > panel.now);
  if (panel.starter) {
    if ((p.autoClaim || p.autoDepart) && panel.canInitial && ready('initial')) return { action: 'initial' };
    return p.autoRewards && panel.progress?.passReady ? { action: 'pass' } : guards.next(record, panel);
  }
  if (p.autoClaim && panel.canClaim && ready('letter')) return { action: 'letter' };
  if (p.autoClaim && panel.canSettle && ready('settle')) return { action: 'settle' };
  if (p.autoRewards) {
    const free = progress.propose(record, panel.now);
    if (free) return free;
  }
  const rotation = guards.next(record, panel);
  if (rotation) return rotation;
  return fixedStart(record, guards.forTravel(record, panel));
}

function fixedStart(record, panel) {
  const p = record.policy;
  if (!p.autoDepart || !panel.canStart) return null;
  const idle = panel.dogs.filter(d => d.state === 'idle' && d.id !== panel.reservedGuard && (!p.dogId || d.id === p.dogId));
  const dog = (p.rotateGuard && idle.find(d => d.id === record.guardReleased)) || preferredDog(idle, p.dogPriority) || idle.find(d => d.id !== record.lastDog) || idle[0];
  const food = panel.foods.find(f => f.unlocked && f.count >= p.count && (!p.foodId || p.foodId === f.id));
  if (!dog || !food || (p.toyId && !panel.toys.some(toy => toy.id === p.toyId && toy.count))) return null;
  return { action: 'start', dogId: dog.id, foodId: food.id, toyId: p.toyId, count: p.count };
}

function planFor(input, panel, state, gold) {
  const hold = { at: state.now, checks: 0 };
  if (input.action === 'start' && panel.canStart) {
    const payload = model.loadout(input, state);
    return { method: 'PlaceItem', payload, hold: { ...hold, target: tripTarget(state), dog: payload.dog,
      food: payload.food.id, before: stock(state, payload.food.id) } };
  }
  if (input.action === 'initial' && panel.canInitial)
    return { method: 'ClaimInitialItem', hold: { ...hold, total: initialStock(state) } };
  if (input.action === 'letter' && panel.canClaim) {
    const key = panel.letters.find(row => row.ready).key;
    const trip = state.tripProof.currentLetters.includes(key) ? history.tripKey(state.tripProof.serial) : null;
    return { method: 'ClaimLetter', payload: { letter: state.letters.find(row => row.key === key).ref }, hold: { ...hold, key, trip } };
  }
  if (input.action === 'settle' && panel.canSettle)
    return { method: 'ClaimSettle', hold: { ...hold, key: state.settlementKey, trip: history.tripKey(state.tripProof.serial) } };
  if (input.action === 'buy' && panel.canBuy) {
    const food = state.foods.find(row => row.id === input.foodId);
    if (!food?.unlocked || !food.order || !isInt(input.count, 1, Math.min(food.order.remaining, 9)) || input.cost !== input.count * food.order.price)
      throw new Error('食物数量、价格或解锁条件已变化，请重新核对');
    if (!affordsGold(gold(), input.cost)) throw new Error('金币不足或无法读取余额');
    return { method: 'BuyGoods', payload: { goods: food.order.goods, quantity: input.count },
      hold: { ...hold, food: food.id, before: food.count, cost: input.cost, count: input.count } };
  }
  throw new Error('当前无法执行该操作，请刷新行程');
}

function configure(ctx, request) {
  const { record } = ctx;
  const input = request?.policy;
  if (!validPolicy(input)) throw new Error('请检查自动游历的出发、行囊和补给上限');
  const newBudget = input.dailyGold > record.policy.dailyGold;
  const enableSmart = input.smart && input.dailyGold && (!record.policy.smart || newBudget);
  const enableJoin = !input.smart && access.canFundJoin(input)
    && (record.policy.smart || !access.canFundJoin(record.policy) || newBudget);
  if ((enableSmart || enableJoin) && request.acceptGold !== true) throw new Error('开启托管前请确认每日金币补给上限');
  access.authorize(record.policy, input, request);
  const policy = Object.fromEntries(Object.keys(defaultPolicy).map(key => [key, input[key] ?? defaultPolicy[key]]));
  policy.smartCount = input.smartCount ?? record.policy.smartCount ?? defaultPolicy.smartCount;
  policy.dogPriority = [...(input.dogPriority ?? record.policy.dogPriority ?? [])];
  const guardPriority = input.guardPriority ?? record.policy.guardPriority;
  if (guardPriority?.length) policy.guardPriority = [...guardPriority];
  if (input.travelFirst) {
    if ((!record.policy.travelFirst || fingerprint(guardPriority) !== fingerprint(record.policy.guardPriority))
      && request.acceptGuardGap !== true) throw new Error('出游优先时可能整趟无人看家，请单独确认');
    policy.travelFirst = true;
  }
  delete record.guardTrip;
  for (const key of [...access.lists, ...foodLists]) {
    const list = input[key] === undefined ? record.policy[key] : input[key];
    if (list !== undefined) policy[key] = Array.isArray(list) ? [...list] : list;
  }
  const previous = record.policy;
  const expanded = previous.buyFoodIds && policy.buyFoodIds?.some(id => !previous.buyFoodIds.includes(id));
  if ((expanded || newBudget) && request.acceptGold !== true) throw new Error('请确认金币补购名单和每日上限');
  policy.autoRewards = input.autoRewards === true;
  policy.rotateGuard = input.rotateGuard ?? record.policy.rotateGuard ?? false;
  if (!policy.rotateGuard || policy.guardPriority?.length) delete record.guardReleased;
  if (policy.smart) Object.assign(policy, { autoClaim: true, autoDepart: true });
  delete record.inviteAfter;
  delete record.inviteRetry;
  timing.clearWindow(record);
  record.cards.nextAt = 0;
  delete record.policyRecovered;
  ctx.update(request, policy);
}

function createPetTravel(deps = {}) {
  const run = createFeatureJournal('travel', deps);
  const gold = deps.gold || (() => walletBalance(1001));
  const settings = ctx => ({ revision: ctx.revision(), policy: { ...defaultPolicy, ...ctx.record.policy }, spent: ctx.record.spent,
    confirmedGold: ctx.record.confirmedGold ?? null, legacyGold: ctx.record.legacyGold ?? 0,
    policyRecovered: ctx.record.policyRecovered === true,
    goldLocked: goldLedger.locked(ctx.record), goldRecovered: ctx.record.goldRecovery?.detected === ctx.record.day,
    goldDay: ctx.record.day, fragmentsSpent: ctx.record.cards.spent });

  async function fetchState(ctx, checkGuard) {
    const { data } = await ctx.read('GetTravelInfo');
    let info;
    if (checkGuard) {
      try { info = await ctx.read('GetDogInfo'); } catch { ctx.assertCurrent(); }
    }
    return guards.inspect(currentState(ctx, data, model.guardId(info)), info);
  }
  function currentState(ctx, data, guard) {
    const state = model.snapshot(data, Math.floor(ctx.now() / 1000), guard);
    // Some servers retain visited cities as red dots after a completed trip.
    if (state.stage === 'settle' && state.settlementKey === ctx.record.settled && !data.pending && !state.travelingId) {
      state.stage = 'home';
      state.settlementKey = '';
    }
    return state;
  }
  // A short-lived read failure can affect every second inbox request in
  // one pass. Keep only a fingerprint for a later independent observation.
  // It cannot authorize a write without a fresh roster, inbox and quote.
  let previousSupply;
  async function recheckSupply(ctx, state, selectedRef, original) {
    // 先读好友和守卫，再在同一轮并发取自己的报价和原邀请。保留原读取次数，
    // 不在确认邀请后再串行等待行程和守卫。两个独立读取都结束才能释放交易锁。
    const currentRoster = await access.contacts(ctx);
    if (!currentRoster.friends.length) return null;
    const dog = await ctx.read('GetDogInfo');
    const guard = model.guardId(dog);
    if (guard === null || !access.allowed(ctx)) return null;
    const [info, offer] = await Promise.allSettled([
      ctx.read('GetTravelInfo'),
      social.selectPartner(ctx, state, {}, {
        selectedRef, automatic: Boolean(original), currentRoster,
        // A renewed invitation credential is not a different trip. Only
        // automatic quotes may rebind, and only to this host, trip and size.
        eligible: offer => !original || (offer.key === original.key && offer.count === original.count),
      }),
    ]);
    ctx.assertCurrent();
    if (info.status === 'rejected') throw info.reason;
    if (offer.status === 'rejected') throw offer.reason;
    if (!offer.value || access.seconds(ctx) < state.now || !social.live(ctx, offer.value)) return null;
    return { state: guards.inspect(currentState(ctx, info.value.data, guard), dog), partner: offer.value };
  }
  async function operate(ctx, command, request) {
    const { record } = ctx;
    const quietTrip = command === 'tick' && ctx.quietTrip;
    if (quietTrip && !timing.quietEnabled(record.policy)) return null;
    restoreEvents(ctx);
    if (command === 'tick' && !needsTravel(record)) return record.pendingEvents?.length ? { retryEvents: true } : null;
    ctx.permission = deps.permission || access.permission;
    ctx.bag = deps.bag;
    const day = dayOf(ctx.now());
    if (record.day > day) throw new Error('服务器时间正在校准，请稍后重试');
    if (command === 'tick') social.pruneJoinRejections(ctx);
    if (record.day !== day) {
      record.day = day;
      record.spent = 0;
    }
    if (!record.spent) {
      record.confirmedGold = 0;
      delete record.legacyGold;
    } else if (record.confirmedGold === undefined && record.legacyGold === undefined) {
      // 升级前的占用无法拆成已付和未决，仍计入上限，但不掩盖今天后续的新回执。
      record.legacyGold = record.spent;
    }
    cardLedger.prepare(ctx);
    if (command === 'cards') return cards.panel(ctx, request);
    if (command === 'configure') {
      configure(ctx, request);
      return settings(ctx);
    }
    if (command === 'diaries') {
      const cursor = quantity(request?.cursor ?? 0);
      if (cursor === null) throw new Error('日记页码无效');
      try {
        const data = await ctx.read('GetDiaries', { cursor });
        const entries = model.diaries(data);
        const last = quantity(data.entries?.[entries.length - 1]?.trip);
        const next = data.more && last && last !== '0' && (cursor === '0' || BigInt(last) < BigInt(cursor)) ? last : null;
        return { entries, next, ...history.link(record, entries, data.entries, cursor === '0') };
      } catch (error) {
        ctx.assertCurrent();
        const code = strictServerBusinessError(error)?.code;
        if (code === 1049016) return { entries: [], needsInitial: true, notice: '领取免费初始行囊后即可查看游历日记' };
        if (code === 1000026) return { entries: [], unavailable: true, notice: '当前账号尚未开放游历日记' };
        throw error;
      }
    }
    const auto = command === 'tick';
    const guard = !auto || record.policy.autoDepart || record.policy.autoJoin || record.policy.rotateGuard || !!record.guardChange;
    let state;
    try {
      state = await fetchState(ctx, guard);
    } catch (error) {
      ctx.assertCurrent();
      const code = strictServerBusinessError(error)?.code;
      if (code === 1000026) {
        const notice = hasAutomation(record.policy)
          ? '该账号暂未开放游历，将每 30 分钟自动检查，开放后按已保存设置执行。'
          : '该账号暂未开放游历。可以预先设置托管，开放前不会消耗道具或金币。';
        return { ...settings(ctx), foodCatalog, unavailable: true, notice,
          ...(command === 'action' && { failed: true, message: '当前账号尚未开放游历，本次未提交' }) };
      }
      if (command === 'action') throw new Error('无法核对当前行程，本次未提交');
      const detail = code ? `（${code}）` : '';
      return { ...settings(ctx), notice: `暂时无法读取行程${detail}，稍后自动重查。` };
    }
    if (state.stage !== 'home' && (record.joinUntil || record.joinAfter)) {
      timing.clearWindow(record);
      ctx.save();
    }
    const beforeSync = record.seq;
    if (command === 'panel' || (auto && !quietTrip && (record.policy.smart || record.policy.autoRewards))) {
      const mode = !auto ? 'panel' : record.policy.smart ? 'smart' : 'rewards';
      // Only the account ledger survives a new login. A previous socket's
      // claimability and errors must not satisfy this connection's first read.
      if (record.progress.readScope !== ctx.readScope) {
        record.progress.readScope = ctx.readScope;
        record.progress.checked = {};
        record.progress.failed = {};
        delete record.progress.album;
        delete record.progress.pass;
      }
      await progress.sync(ctx, state.now, mode, state.starter);
      state.now = Math.floor(ctx.now() / 1000);
    }
    if (command === 'friends') {
      if (record.holds.buy || record.replenishment) reconcile(ctx, state, { purchaseOnly: true });
      return social.panel(ctx, state, view(ctx, state, gold), gold);
    }
    const checkedCard = !quietTrip && await cardLedger.reconcile(ctx);
    const checkedInvite = !quietTrip && await social.reconcile(ctx, state);
    const guardResolved = guards.reconcile(ctx, state);
    const resolved = reconcile(ctx, state) || guardResolved || checkedInvite || checkedCard || record.seq !== beforeSync;
    const payload = () => ({ ...settings(ctx), travel: view(ctx, state, gold) });
    if (command === 'panel' || (auto && resolved)) return payload();
    // A released sentry has exactly one automatic pass to start the same
    // trip. Persist restoration first so a changed plan or exit cannot
    // leave an unguarded farm waiting for another departure.
    if (auto && !quietTrip && record.guardTrip && !record.guardTrip.restore) {
      ctx.guardOrder = record.guardTrip.order;
      record.guardTrip.restore = true;
      ctx.save();
    }
    let panel = view(ctx, state, gold);
    const automatic = current => {
      if (!quietTrip) return chooseAuto(record, current);
      const policy = { ...record.policy, autoRewards: false, rotateGuard: false };
      const next = chooseAuto({ ...record, policy }, current);
      if (next?.action === 'start' && (current.awaitingSupply || current.invitationWait)) return null;
      return ['initial', 'letter', 'settle', 'start'].includes(next?.action) ? next : null;
    };
    let input = auto ? automatic(panel) : request;
    if (input?.action === 'buy' && goldLedger.locked(record))
      throw new Error('旧金币记录已备份，今日仅用库存，明日按原设置恢复补购');
    const confirmedSupply = input?.action === 'buy' && input.partner === undefined && input.stamp === panel.supplyStamp;
    if (!auto && !confirmedSupply && (!input || input.stamp !== panel.stamp)) throw Object.assign(new Error('行程、行囊或账号已变化，请刷新后重新确认'), { code: 'TRAVEL_STALE' });
    if (auto && ctx.guardOrder && input?.action !== 'start' && !record.policy.autoJoin)
      return { ...payload(), changed: true };
    if (input?.action === 'guard' && !ctx.guardOrder) {
      const { state: after, ...result } = await guards.deploy(ctx, state, input.dogId, auto, () => fetchState(ctx, true));
      state = after;
      return { ...payload(), ...result };
    }
    if (auto && panel.returnToGuard) return payload();
    if (!auto && cards.isCard(input.action)) {
      if (panel.starter) throw new Error('请先领取初始行囊');
      const outcome = await cards.manual(ctx, input);
      state.now = access.seconds(ctx);
      return { ...payload(), ...outcome };
    }
    const urgent = ['initial', 'letter', 'settle'].includes(input?.action);
    if ((!auto && input.action === 'invite') || (auto && !quietTrip && !ctx.guardOrder && !urgent && record.policy.autoInvite)) {
      const send = () => social.send(ctx, state, auto ? null : input, async () => {
        state = await fetchState(ctx, guard);
        return state;
      });
      const outcome = await send();
      if (outcome) {
        if (!auto && !outcome.attempted) logPartyStatus('manual', outcome.message);
        return { ...payload(), ...outcome };
      }
    }
    let partner;
    let joinPurchase = false;
    let rechecked = false;
    const joining = !auto && input.action === 'start' && input.partner !== undefined;
    const manualTopUp = !auto && input.action === 'buy' && input.partner !== undefined;
    if (manualTopUp) {
      if (input.confirm !== true || typeof input.partner !== 'string' || !input.partner)
        throw new Error('请确认本次同游补给的数量与金币费用');
      const checked = await recheckSupply(ctx, state, input.partner);
      if (!checked) throw new Error('邀请、食物缺量或费用已变化，请重新核对');
      state = checked.state;
      partner = checked.partner;
      panel = view(ctx, state, gold);
      if (input.stamp !== panel.stamp || !sameSupply(input, manualSupply(record, panel, gold, partner.count)))
        throw new Error('邀请、食物缺量或费用已变化，本次未购买');
      rechecked = true;
      joinPurchase = true;
    }
    const flexible = auto && (record.policy.smart || !record.policy.autoDepart);
    const joinPlan = offer => {
      const canBuy = access.canFundJoin(record.policy) && panel.canBuy && !(record.blocked.buy?.until > state.now)
        && dayOf(ctx.now() + 30000) === day;
      return smartPlan(record, { ...guards.forTravel(record, panel), canBuy, canClaim: false }, gold, offer.count, true);
    };
    // With no wait configured, preserve the original one-portion solo
    // fallback. A waiting pet can quote the full invitation before buying.
    const joinSupply = (!record.policy.smart || record.policy.joinWaitMinutes > 0) && access.canFundJoin(record.policy)
      && panel.canBuy && record.spent < record.policy.dailyGold;
    const travelers = guards.forTravel(record, panel);
    const canPack = flexible ? travelers.dogs.some(d => d.state === 'idle' && d.id !== travelers.reservedGuard)
      && panel.foods.some(f => f.unlocked && (f.count > 0 || (joinSupply && f.order)))
      : input?.action === 'start';
    const priorSupply = previousSupply;
    if (auto) previousSupply = undefined;
    if (joining || (auto && !quietTrip && !urgent && canPack && record.policy.autoJoin && panel.canStart
      && (!record.joinUntil || record.joinUntil > state.now) && access.allowed(ctx)
      && !record.replenishment && !(record.blocked.start?.until > state.now)
      && record.policy.joinList?.length !== 0 && social.canAttemptAutoJoin(ctx)
      && record.stoppedStart?.key !== tripTarget(state) && !(record.joinAfter > state.now))) {
      const selection = flexible ? {} : auto ? record.policy : input;
      if (joining && (typeof input.partner !== 'string' || !input.partner)) throw new Error('请选择当前的同游邀请');
      partner = auto
        ? await access.optional(ctx, () => social.selectPartner(ctx, state, selection, {
          automatic: true, eligible: flexible ? offer => ['start', 'buy'].includes(joinPlan(offer).action) : undefined,
        }))
        : await social.selectPartner(ctx, state, selection, { selectedRef: input.partner });
      if (!partner && joining) throw new Error('邀请过期、好友状态或所需食物已变化，请重新选择');
      if (partner && auto) {
        const original = flexible ? joinPlan(partner) : null;
        const needsSupply = original?.action === 'buy';
        if (needsSupply) {
          const key = fingerprint([panel.supplyStamp, partner.key, partner.count, original]);
          const at = access.seconds(ctx);
          // After a failed read the next tick has already fetched a new
          // roster and inbox. Check the current guard, inventory, price
          // and budget again instead of asking for the same inbox twice.
          const resume = priorSupply?.key === key && at >= priorSupply.at + 5 && at <= priorSupply.at + 90;
          const checked = await access.optional(ctx, async () => {
            if (!resume) return recheckSupply(ctx, state, undefined, partner);
            const current = await fetchState(ctx, true);
            return current.guardKnown && access.seconds(ctx) >= at ? { state: current, partner } : null;
          }, false);
          if (checked === false) {
            if (!resume && access.allowed(ctx, partner.gid)) previousSupply = { key, at, ends: partner.ends };
            return { ...payload(), changed: true, message: '同游补给复查读取失败，30 秒后重读邀请和报价，本轮未购买' };
          }
          if (!checked) return { ...payload(), changed: true, message: '同游邀请、有效期或好友资格已变化，本轮未购买' };
          checked.partner.ends = Math.min(partner.ends, checked.partner.ends, resume ? priorSupply.ends : Infinity);
          partner = checked.partner;
          state = checked.state;
        } else state = await fetchState(ctx, true);
        panel = view(ctx, state, gold);
        rechecked = true;
        const eligible = partner && panel.canStart && social.live(ctx, partner) && social.matchesAutoJoin(ctx, partner)
          && record.stoppedStart?.key !== tripTarget(state);
        const choice = eligible ? flexible ? joinPlan(partner) : chooseAuto(record, panel) : null;
        if (needsSupply && sameSupply(original, choice)) {
          joinPurchase = true;
          input = choice;
        } else if (needsSupply || choice?.action === 'buy') {
          return { ...payload(), changed: true, message: '行囊库存或报价已变化，下一轮重新核对同游补给' };
        } else if (choice?.action === 'start' && choice.count === partner.count) {
          input = choice;
        } else {
          return { ...payload(), changed: true, message: '同游条件已变化，下一轮重新安排行程' };
        }
      }
      if (!partner && auto && access.allowed(ctx)) timing.noInvitation(ctx, state.now);
    }
    // Keep free claims and a confirmed joint order ahead of any solo trip.
    if (auto && !partner && ['start', 'buy'].includes(input?.action) && timing.waiting(record, panel)) return payload();
    if (ctx.guardOrder && input?.action !== 'start') return { ...payload(), changed: true };
    if (auto && !quietTrip && !input && !state.starter) {
      const outcome = await cards.tick(ctx);
      state.now = access.seconds(ctx);
      if (outcome) return { ...payload(), ...outcome };
    }
    if (auto && !input) return payload();
    const key = input.action;
    if (auto && record.blocked[key]?.until > state.now) return payload();
    const seasonal = progress.isReward(key);
    if (seasonal && !auto && Object.keys(input).some(k => !['stamp', 'action'].includes(k)))
      throw new Error('请使用当前页面的免费领奖入口');
    if (!rechecked && (partner || (auto && (key === 'buy' || key === 'start')))) {
      // The map, album and season may have taken time to load. Recheck the actual
      // bag, offer and guard immediately before spending or dispatching a pet.
      state = await fetchState(ctx, true);
      panel = view(ctx, state, gold);
      if (!auto && input.stamp !== panel.stamp) throw Object.assign(new Error('行程或行囊已变化，请刷新邀请'), { code: 'TRAVEL_STALE' });
      if (auto) {
        const fresh = automatic(panel);
        if (key === 'buy' && !sameSupply(input, fresh)) return { ...payload(), changed: true };
        input = fresh;
      }
      if (input?.action !== key) return { ...payload(), changed: true };
    }
    if (ctx.guardOrder && (key !== 'start' || ctx.guardOrder !== guards.orderKey(input, partner)
      || state.guard?.current !== record.guardTrip.to || state.now - record.guardTrip.at > 45))
      return { ...payload(), changed: true, message: '出发条件已变化，本轮先恢复看家' };
    if (auto && !quietTrip && key === 'start' && input.dogId === state.guard?.current) {
      if (ctx.guardOrder || panel.dailyQuiet || !panel.canStart || record.stoppedStart?.key === tripTarget(state))
        return { ...payload(), changed: true };
      model.loadout(input, guards.forTravel(record, panel));
      const { state: after, ...result } = await guards.releaseForTrip(ctx, state, input, partner, () => fetchState(ctx, true));
      state = after;
      return { ...payload(), ...result };
    }
    const plan = seasonal && !(key === 'album' && state.starter)
      ? await progress.prepare(ctx, key) : seasonal ? null : planFor(input, panel, state, gold);
    if (seasonal) state.now = Math.floor(ctx.now() / 1000);
    if (!plan || (key === 'pass' && record.progress.pass.ends <= state.now + 30)) {
      return { ...payload(), changed: true, failed: true, message: '领取条件已变化或暂时无法核实，本次未提交' };
    }
    if (key === 'buy') {
      if (goldLedger.locked(record)) return payload();
      if (manualTopUp && (!social.live(ctx, partner) || plan.hold.before + input.count !== partner.count))
        throw new Error('同游邀请已失效或缺量已变化，本次未购买');
      if (auto && ((record.policy.buyFoodIds && !record.policy.buyFoodIds.includes(input.foodId))
        || (!joinPurchase && (!record.policy.smart
          || plan.hold.before + input.count !== (record.policy.smartCount ?? defaultPolicy.smartCount)))
        || (joinPurchase && !access.canFundJoin(record.policy))
        || (joinPurchase && (!social.live(ctx, partner) || !social.matchesAutoJoin(ctx, partner)
          || plan.hold.before + input.count !== partner.count))
        || input.cost > record.policy.dailyGold - record.spent
        || dayOf(ctx.now() + 30000) !== day)) return payload();
      if (auto) record.spent += input.cost;
      record.replenishment = { automatic: auto, food: input.foodId, before: plan.hold.before, count: input.count, at: state.now };
    }
    if (partner && !joinPurchase) social.attach(ctx, plan, partner);
    if (key === 'start' || key === 'buy') plan.hold.source = auto ? 'auto' : 'manual';
    record.holds[key] = plan.hold;
    record.seq++;
    const { reply, rejected, unsent } = await ctx.write(plan.method, plan.payload);
    if (unsent || rejected) {
      delete record.holds[key];
      if (key === 'buy') {
        if (auto) record.spent -= input.cost;
        delete record.replenishment;
      }
      const joinRejected = rejected && auto && key === 'start' && partner;
      if (joinRejected) {
        const now = access.seconds(ctx);
        social.rejectAutoJoin(ctx, partner, now);
        record.blocked.start = { until: now + 60, joinRejected: true };
      } else if (rejected) record.blocked[key] = { until: state.now + 1800 };
      const noSettlement = key === 'settle' && rejected === 1049013;
      if (noSettlement) record.settled = state.settlementKey;
      const message = noSettlement ? '当前行程已无可领结算'
        : joinRejected ? `自动同游被拒绝（${rejected}），暂停该邀请，稍后按原设置重新安排行程`
        : unsent ? '农场正在忙，本次未提交' : `暂时无法${labels[key]}（${rejected}），稍后重查`;
      record.recent = { at: state.now, message, rewards: [], source: plan.hold.source };
      if (plan.hold.partner) {
        record.joinResult = { message, source: plan.hold.source };
        logPartyStatus(plan.hold.source, message);
      }
      ctx.save();
      return { ...payload(), message, attempted: true, failed: !noSettlement };
    }
    if (seasonal) {
      progress.receipt(ctx, key, reply);
      if (record.holds[key]) {
        await progress.refresh(ctx, key);
        ctx.save();
      }
      state.now = Math.floor(ctx.now() / 1000);
      const pending = !!record.holds[key];
      const message = pending ? `正在核对${labels[key]}，不会重复提交` : record.recent.message;
      return { ...payload(), attempted: true, pending, message };
    }
    if (key === 'start' || key === 'initial') rememberReply(ctx, plan.hold, reply);
    if (key === 'buy') require('./warehouse').invalidatePanelBagCache?.();
    // Keep explicit credit even if the independent read fails.
    if (reply) reconcile(ctx, state, { key, reply });
    try {
      state = await fetchState(ctx, guard && key !== 'start');
      if (key === 'start' && state.stage === 'home') state = await fetchState(ctx, true);
      reconcile(ctx, state, { key, reply });
    } catch {
      ctx.assertCurrent();
      if (!record.holds[key]) return { ...settings(ctx), attempted: true, message: record.recent.message };
      return { ...settings(ctx), attempted: true, message: `${labels[key]}已提交，正在重新读取行程` };
    }
    const message = record.holds[key] ? `正在核对${labels[key]}，不会重复提交` : record.recent.message;
    return { ...payload(), attempted: true, message };
  }
  return {
    panel: () => run(schema, ctx => operate(ctx, 'panel')),
    diaries: request => run(schema, ctx => operate(ctx, 'diaries', request)),
    friends: () => run(schema, ctx => operate(ctx, 'friends')),
    cards: request => run(schema, ctx => operate(ctx, 'cards', request)),
    configure: request => run(schema, ctx => operate(ctx, 'configure', request)),
    action: request => run(schema, ctx => operate(ctx, 'action', request)),
    tick: (current, options) => run(schema, ctx => {
      ctx.quietTrip = options?.quietTrip === true;
      return operate(ctx, 'tick');
    }, current),
  };
}

module.exports = { createPetTravel, chooseAuto };
