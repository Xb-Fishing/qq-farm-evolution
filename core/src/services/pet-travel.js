'use strict';

const { createFeatureJournal, fingerprint, isInt } = require('./feature-journal');
const { walletBalance } = require('./manual-commerce');
const { strictServerBusinessError } = require('./operation-error-meta');
const { smartPlan } = require('./pet-travel-planner');
const { labels, reconcile, initialStock, stock } = require('./pet-travel-receipts');
const progress = require('./pet-travel-progress');
const { rememberReply, restoreEvents, logPartyStatus } = require('./pet-travel-events');
const model = require('./pet-travel-model');

const cards = require('./pet-travel-cards');
const cardLedger = require('./pet-travel-card-receipts');
const social = require('./pet-travel-social');
const access = require('./pet-travel-access');
const { quantity } = require('./pet-travel-season');

const defaultPolicy = { ...access.defaults, smart: false, dailyGold: 60000, autoClaim: false, autoRewards: false, autoDepart: false, dogId: 0, foodId: 0, toyId: 0, count: 1 };
const dayOf = access.day;
const validPolicy = p => typeof p?.smart === 'boolean' && isInt(p.dailyGold, 0, 1000000) && access.valid(p)
  && (p.autoRewards === undefined || typeof p.autoRewards === 'boolean')
  && typeof p.autoDepart === 'boolean' && typeof p.autoClaim === 'boolean' && isInt(p.dogId)
  && (p.foodId === 0 || model.foods.some(([id]) => id === p.foodId))
  && (p.toyId === 0 || model.toys.some(([id]) => id === p.toyId)) && isInt(p.count, 1, 9);
const hasAutomation = p => access.active(p) || p.smart || p.autoClaim || p.autoDepart || p.autoRewards === true;
const needsTravel = r => hasAutomation(r.policy) || r.sentInvite?.pending || cardLedger.hasPending(r)
  || Object.keys(r.holds).some(key => !progress.isReward(key));

const schema = {
  bindConnection: true,
  initial: () => ({ policy: { ...defaultPolicy }, seq: 0, lastDog: 0, initialChecked: false, holds: {}, blocked: {},
    day: '', spent: 0, progress: { checked: {} }, seenLetters: [], finished: { album: [], pass: [] } }),
  validate: r => validPolicy(r.policy) && isInt(r.seq) && r.holds && !Array.isArray(r.holds)
    && social.validJoinRejections(r.joinRejections)
    && typeof r.day === 'string' && isInt(r.spent) && r.progress?.checked && Array.isArray(r.seenLetters)
    && Array.isArray(r.finished?.album) && Array.isArray(r.finished?.pass) && r.blocked && typeof r.blocked === 'object'
    && (!r.finished.bonus || (Array.isArray(r.finished.bonus) && r.finished.bonus.every(id => isInt(id, 1, 200))))
    && ['freeIds', 'bonusIds'].every(field => r.holds.pass?.[field] === undefined
      || (Array.isArray(r.holds.pass[field]) && r.holds.pass[field].every(id => isInt(id, 1, 200))))
    && (r.cards === undefined || (r.cards?.holds && typeof r.cards.holds === 'object'
      && Array.isArray(r.cards.history) && isInt(r.cards.spent)
      && Object.values(r.cards.holds).every(h => cards.isCard(h?.key) && isInt(h.at, 1) && isInt(h.checkAt, 1))))
    && typeof r.holds === 'object' && Object.entries(r.holds).every(([key, hold]) =>
      Object.hasOwn(labels, key) && isInt(hold?.at, 1) && isInt(hold.checks)
      && (!progress.isReward(key) || (Array.isArray(hold.ids) && hold.ids.length > 0
        && hold.ids.every(id => isInt(id, 1)) && new Set(hold.ids).size === hold.ids.length))),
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
    record.progress.pass, record.progress.album, state.tripProof.key, state.tripProof.partners,
    state.dogs, state.foods, state.toys, state.starter, letterKey, settlementKey]);
  const canStart = !state.starter && !held.start && !held.buy && !held.settle && !held.initial && state.stage === 'home' && state.guardKnown;
  const result = { ...safe, letters, stamp, canStart,
    canBuy: !state.starter && !held.buy && !held.start && !held.initial && !record.replenishment,
    canSettle: !held.settle && state.stage === 'settle' && settlementKey !== record.stoppedTrip?.key && settlementKey !== record.settled,
    canClaim: !held.letter && letters.some(row => row.ready),
    canInitial: state.starter && !record.initialChecked && !record.stoppedInitial && !held.initial && !held.start && !held.buy && state.stage === 'home',
    reviews: Object.keys(held).map(key => labels[key]), recent: record.recent || null,
    pendingTrip: Object.keys(held).some(key => !progress.isReward(key)),
    social: social.status(ctx, state),
    progress: progress.summary(record, state.now, state.starter, state.level) };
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
  const next = smartPlan(record, { ...result, canInitial: result.canInitial && ready('initial'),
    canClaim: result.canClaim && ready('letter'), canSettle: result.canSettle && ready('settle') }, gold);
  const immediate = ['initial', 'letter', 'settle'].includes(next.action);
  result.plan = immediate || state.starter ? next : progress.propose(record, state.now) || next;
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

function chooseAuto(record, panel) {
  const p = record.policy;
  if (p.smart) return panel.plan?.action ? panel.plan : null;
  const ready = key => !(record.blocked[key]?.until > panel.now);
  if (panel.starter) {
    if ((p.autoClaim || p.autoDepart) && panel.canInitial && ready('initial')) return { action: 'initial' };
    return p.autoRewards && panel.progress?.passReady ? { action: 'pass' } : null;
  }
  if (p.autoClaim && panel.canClaim && ready('letter')) return { action: 'letter' };
  if (p.autoClaim && panel.canSettle && ready('settle')) return { action: 'settle' };
  if (p.autoRewards) {
    const free = progress.propose(record, panel.now);
    if (free) return free;
  }
  if (!p.autoDepart || !panel.canStart) return null;
  const idle = panel.dogs.filter(d => d.state === 'idle' && (!p.dogId || d.id === p.dogId));
  const dog = idle.find(d => d.id !== record.lastDog) || idle[0];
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
    return { method: 'ClaimLetter', payload: { letter: state.letters.find(row => row.key === key).ref }, hold: { ...hold, key } };
  }
  if (input.action === 'settle' && panel.canSettle)
    return { method: 'ClaimSettle', hold: { ...hold, key: state.settlementKey } };
  if (input.action === 'buy' && panel.canBuy) {
    const food = state.foods.find(row => row.id === input.foodId);
    if (!food?.unlocked || !food.order || !isInt(input.count, 1, Math.min(food.order.remaining, 9)) || input.cost !== input.count * food.order.price)
      throw new Error('食物数量、价格或解锁条件已变化，请重新核对');
    const balance = gold();
    if (!balance.known || BigInt(balance.amount) < BigInt(input.cost)) throw new Error('金币不足或无法读取余额');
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
  for (const key of access.lists) {
    if (input[key] !== undefined || record.policy[key] !== undefined)
      policy[key] = input[key] === undefined ? record.policy[key] : input[key];
  }
  policy.autoRewards = input.autoRewards === true;
  if (policy.smart) Object.assign(policy, { autoClaim: true, autoDepart: true });
  delete record.inviteAfter;
  delete record.inviteRetry;
  delete record.joinAfter;
  record.cards.nextAt = 0;
  ctx.update(request, policy);
}

function createPetTravel(deps = {}) {
  const run = createFeatureJournal('travel', deps);
  const gold = deps.gold || (() => walletBalance(1001));
  const settings = ctx => ({ revision: ctx.revision(), policy: { ...defaultPolicy, ...ctx.record.policy }, spent: ctx.record.spent, fragmentsSpent: ctx.record.cards.spent });

  async function fetchState(ctx, checkGuard) {
    const { data } = await ctx.read('GetTravelInfo');
    let guard = null;
    if (checkGuard) {
      try { guard = model.guardId(await ctx.read('GetDogInfo')); } catch { ctx.assertCurrent(); }
    }
    const state = model.snapshot(data, Math.floor(ctx.now() / 1000), guard);
    // Some servers retain visited cities as red dots after a completed trip.
    if (state.stage === 'settle' && state.settlementKey === ctx.record.settled && !data.pending && !state.travelingId) {
      state.stage = 'home';
      state.settlementKey = '';
    }
    return state;
  }
  async function operate(ctx, command, request) {
    const { record } = ctx;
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
        return { entries, next };
      } catch (error) {
        ctx.assertCurrent();
        const code = strictServerBusinessError(error)?.code;
        if (code === 1049016) return { entries: [], needsInitial: true, notice: '领取免费初始行囊后即可查看游历日记' };
        if (code === 1000026) return { entries: [], unavailable: true, notice: '当前账号尚未开放游历日记' };
        throw error;
      }
    }
    const auto = command === 'tick';
    const guard = !auto || record.policy.autoDepart || record.policy.autoJoin;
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
        return { ...settings(ctx), unavailable: true, notice,
          ...(command === 'action' && { failed: true, message: '当前账号尚未开放游历，本次未提交' }) };
      }
      if (command === 'action') throw new Error('无法核对当前行程，本次未提交');
      const detail = code ? `（${code}）` : '';
      return { ...settings(ctx), notice: `暂时无法读取行程${detail}，稍后自动重查。` };
    }
    const beforeSync = record.seq;
    if (command === 'panel' || (auto && (record.policy.smart || record.policy.autoRewards))) {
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
    if (command === 'friends') return social.panel(ctx, state, view(ctx, state, gold), gold);
    const checkedCard = await cardLedger.reconcile(ctx);
    const checkedInvite = await social.reconcile(ctx, state);
    const resolved = reconcile(ctx, state) || checkedInvite || checkedCard || record.seq !== beforeSync;
    const payload = () => ({ ...settings(ctx), travel: view(ctx, state, gold) });
    if (command === 'panel' || (auto && resolved)) return payload();
    let panel = view(ctx, state, gold);
    let input = auto ? chooseAuto(record, panel) : request;
    if (!auto && (!input || input.stamp !== panel.stamp)) throw Object.assign(new Error('行程、行囊或账号已变化，请刷新后重新确认'), { code: 'TRAVEL_STALE' });
    if (!auto && cards.isCard(input.action)) {
      if (panel.starter) throw new Error('请先领取初始行囊');
      const outcome = await cards.manual(ctx, input);
      state.now = access.seconds(ctx);
      return { ...payload(), ...outcome };
    }
    const urgent = ['initial', 'letter', 'settle'].includes(input?.action);
    if ((!auto && input.action === 'invite') || (auto && !urgent && record.policy.autoInvite)) {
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
    const flexible = auto && (record.policy.smart || !record.policy.autoDepart);
    const joinPlan = offer => {
      const canBuy = access.canFundJoin(record.policy) && panel.canBuy && !(record.blocked.buy?.until > state.now)
        && dayOf(ctx.now() + 30000) === day;
      return smartPlan(record, { ...panel, canBuy, canClaim: false }, gold, offer.count, true);
    };
    const joinOnlySupply = !record.policy.smart && access.canFundJoin(record.policy)
      && panel.canBuy && record.spent < record.policy.dailyGold;
    const canPack = flexible ? panel.dogs.some(d => d.state === 'idle')
      && panel.foods.some(f => f.unlocked && (f.count > 0 || (joinOnlySupply && f.order)))
      : input?.action === 'start';
    if (joining || (auto && !urgent && canPack && record.policy.autoJoin && panel.canStart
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
        const needsSupply = flexible && joinPlan(partner).action === 'buy';
        if (needsSupply) {
          // Purchase only for the same invitation after an independent read.
          const ends = partner.ends;
          partner = await access.optional(ctx, () => social.selectPartner(ctx, state, selection, {
            selectedRef: partner.ref, automatic: true, eligible: () => true,
          }));
          if (partner) partner.ends = Math.min(ends, partner.ends);
        }
        state = await fetchState(ctx, true);
        panel = view(ctx, state, gold);
        rechecked = true;
        const eligible = partner && panel.canStart && social.live(ctx, partner) && social.matchesAutoJoin(ctx, partner)
          && record.stoppedStart?.key !== tripTarget(state);
        const choice = eligible ? flexible ? joinPlan(partner) : chooseAuto(record, panel) : null;
        if (choice?.action === 'buy' && needsSupply) {
          joinPurchase = true;
          input = choice;
        } else if (choice?.action === 'buy') {
          return { ...payload(), changed: true, message: '行囊库存已变化，下一轮重新核对同游补给' };
        } else if (choice?.action === 'start' && choice.count === partner.count) {
          input = choice;
        } else {
          partner = null;
          input = chooseAuto(record, panel);
        }
      }
      if (!partner && auto) {
        record.joinAfter = state.now + 120;
        ctx.save();
      }
    }
    if (auto && !input && !state.starter) {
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
      if (auto) input = chooseAuto(record, panel);
      if (input?.action !== key) return { ...payload(), changed: true };
    }
    const plan = seasonal && !(key === 'album' && state.starter)
      ? await progress.prepare(ctx, key) : seasonal ? null : planFor(input, panel, state, gold);
    if (seasonal) state.now = Math.floor(ctx.now() / 1000);
    if (!plan || (key === 'pass' && record.progress.pass.ends <= state.now + 30)) {
      return { ...payload(), changed: true, failed: true, message: '领取条件已变化或暂时无法核实，本次未提交' };
    }
    if (key === 'buy') {
      if (auto && ((!joinPurchase && (!record.policy.smart || input.count !== 1))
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
    tick: current => run(schema, ctx => operate(ctx, 'tick'), current),
  };
}

module.exports = { createPetTravel, chooseAuto };
