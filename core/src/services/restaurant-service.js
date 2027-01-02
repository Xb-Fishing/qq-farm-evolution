'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const codec = require('./restaurant-codec');
const { classifyWriteFailure } = require('./operation-error-meta');
const { writeOutcomeUncertain } = require('../runtime/session-codec');
const { decimalOf } = require('./item-amounts');
const tasks = require('./restaurant-tasks');
const social = require('./restaurant-social');
const history = require('./restaurant-history');
const studyLedger = require('./restaurant-study-ledger');
const staff = require('./restaurant-staff');
const dishes = require('../gameConfig/RestaurantDishes.json');
const { LANES, digest, eligible, reserve, settle, createLedger, policyValid, paymentBlocked, paymentPending, pendingMooch, reconcile,
  reviewView, needsHireConsent, needsTuitionConsent, witnessStaff, upgradeSocialPolicy, moochBlock, friendCleanPaused } = require('./restaurant-ledger');

const views = { tasks, menu: require('./restaurant-menu'), events: require('./restaurant-events'), friends: social, study: social, staff };
const names = { 1034: '美食金币', 1035: '时钟', 1036: '厨神券', 1104: '餐厅经验' };
const failure = message => Object.assign(new Error(message), { restaurantMessage: message });
const stale = () => failure('餐厅状态或账号已变化，请刷新后再确认');
const decimal = n => /^[1-9]\d{0,18}$/.test(n) && BigInt(n) <= 9223372036854775807n;
const number = value => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const QUOTE_MS = 90000;
const TICK_MS = 60000;
const REVIEW_MS = 10 * TICK_MS;

function items(rows) {
  return (rows || []).filter(item => decimal(item?.id) && decimal(item?.count)).map(item => ({
    id: String(item.id), count: String(item.count),
    name: names[item.id] || require('../config/gameConfig').getItemById(Number(item.id))?.name || `物品 #${item.id}`,
  }));
}

function balance(bag, now) {
  if (bag?.global_scene_id !== 3) return null;
  let total = 0;
  for (const item of [...bag.physical_items, ...bag.virtual_items]) {
    if (item.id !== '1034' || item.is_locked) continue;
    if (item.expire_time && item.expire_time !== '0' && !(Number(item.expire_time) * 1000 > now + 12000)) continue;
    const count = number(item.count ?? 0);
    if (count === null || !Number.isSafeInteger(total + count)) return null;
    total += count;
  }
  return total;
}

function describe(restaurant) {
  const p = restaurant?.profile;
  const level = number(p?.level);
  if (!level) return null;
  const slots = restaurant.dish_slots;
  const all = slots ? [...slots.main_slot, ...slots.side_slot].filter(s => s.unlocked) : [];
  const created = number(p.created_at) || 0;
  return { name: String(p.name || '我的餐厅').slice(0, 60), level, exp: number(p.exp ?? 0),
    createdAt: created >= 1e11 ? Math.floor(created / 1000) : created,
    orders: restaurant.open_orders.length, stock: slots ? all.reduce((sum, s) => sum + (number(s.remaining) || 0), 0) : null,
    sellOutAt: number(restaurant.business_forecast?.sell_out_at_ms) || 0 };
}

function messageOf(error) {
  if (error.restaurantMessage) return error.restaurantMessage;
  if (error.code === 'RESTAURANT_LEDGER') return '无法核对餐厅操作记录，已停止操作';
  if (error.code === 'RESTAURANT_SCENE_UNCONFIRMED') return '本次登录未确认餐厅已解锁，请先在小游戏查看餐厅入口';
  if (error.code === 'RESTAURANT_SCENE_UNAVAILABLE') return '未能确认餐厅场景，已停止操作';
  if (error.code === 'RANCH_SCENE_RECOVERING' || error.sceneRecoveryRequired) return '正在恢复农场场景，请稍后刷新';
  if (error.code?.startsWith?.('RANCH_') || error.isGovernedRejection) return '农牧场正在操作或请求较多，请稍后刷新';
  if (error.code === 'RESTAURANT_QUOTE_CHANGED') return '当前报价已变，请重新确认';
  return '餐厅读取未完成，请稍后刷新';
}

// An old quote can claim a free listing even when the receipt contains no fee.
function pendingLabel(ticket) {
  if (!ticket.costUnclear || !ticket.key.startsWith('replace:')) return ticket.label;
  const match = /^replace:([1-9]\d*):(?:0|[1-9]\d*):([1-9]\d*)$/.exec(ticket.key);
  if (!match || match[0] !== ticket.key || !Number.isSafeInteger(Number(match[1]))) return '换菜';
  const dish = dishes[match[2]];
  return `第 ${match[1]} 槽${dish ? `换上${dish.name}` : '换菜'}`;
}

// One instance per account worker. Quotes never survive a socket change or worker replacement.
function createRestaurantService({ network, account, file, now, wall = Date.now, admission = () => true,
  roster = () => [], platform = () => '', refreshRoster, report = () => {} }) {
  const ledger = createLedger(file, now);
  const quotes = new Map();
  let busy = false;
  let generation;
  let studyPreview;
  function identity() {
    const socket = network.getWs();
    const state = network.getUserState();
    const gid = decimalOf(state.gid);
    const login = state.loginScene?.farmConfirmedAt;
    if (!account || !decimal(gid) || !socket || !network.isConnected()) throw failure('账号未连接，请稍后刷新');
    if (!generation || generation.socket !== socket || generation.gid !== gid || generation.login !== login) {
      generation = { socket, gid, login, owner: digest(`${account}:${gid}`), id: crypto.randomUUID() };
      quotes.clear();
      studyPreview = null;
    }
    return generation;
  }
  function currentAccount(who) {
    try { return identity() === who; } catch { return false; }
  }
  function revision(who, data) { return digest(`${who.id}:${data.day}:${data.revision}`); }
  function nextAt() {
    const data = ledger.read(identity().owner);
    return wall() + Math.max(0, scheduledAt(data) - now());
  }
  function automation(change) {
    const who = identity();
    const data = ledger.read(who.owner);
    const receiptId = ticket => digest([revision(who, data), ticket.key, ticket.at].join(':'));
    const canCheck = ticket => !busy && now() - ticket.at >= 60000;
    const pending = () => Object.values(data.receipts).filter(r => r.state === 'pending');
    function reserved() {
      const plan = data.studyPlan;
      if (!plan?.limit || data.receipts.study?.state === 'pending') return;
      return { key: `tuition:${plan.dispatch}`, at: plan.at, cost: plan.limit, action: 'study',
        label: '已在小游戏处理偷师学费，停止自动结算', study: plan };
    }
    let checked;
    if (change !== undefined) {
      if (change?.revision !== revision(who, data)) throw stale();
      const consent = Object.hasOwn(change, 'acceptMoochRisk') && change.acceptMoochRisk === true;
      const repeatConsent = Object.hasOwn(change, 'acceptMoochRepeatRisk') && change.acceptMoochRepeatRisk === true;
      const hireConsent = Object.hasOwn(change, 'acceptHireCost') && change.acceptHireCost === true;
      const tuitionConsent = Object.hasOwn(change, 'acceptStudyCost') && change.acceptStudyCost === true;
      if (Object.keys(change).length !== 2 + Number(consent) + Number(repeatConsent) + Number(hireConsent) + Number(tuitionConsent)) throw stale();
      if (Object.hasOwn(change, 'checkedReceiptId')) {
        const plan = reserved();
        const ticket = [...pending(), ...(plan ? [plan] : [])].find(t => receiptId(t) === change.checkedReceiptId);
        if (consent || repeatConsent || hireConsent || tuitionConsent || !ticket || !canCheck(ticket)) throw stale();
        if (ticket === plan || ticket.tuitionMax || (ticket.study && (ticket.cost || ticket.costUnclear || data.studyPlan?.limit))) {
          if (ticket.study?.dispatch) studyLedger.recordSettlement(data, ticket, now());
          data.policy.studyTuition = false;
          data.hold = true;
        }
        if (ticket.key.startsWith('mooch:')) {
          data.policy.mooch = false;
          data.policy.moochRepeat = false;
          data.policy.moochBatch = false;
          data.moochPaused = true;
        }
        if (ticket.cost || ticket.costUnclear || ticket.key.startsWith('hire:')) data.hold = true;
        if (ticket.key.startsWith('hire:')) data.policy.hire = false;
        ticket.state = 'checked';
        checked = ticket;
        history.record(data, ticket, 'checked', now());
        ticket.until ||= now() + 30 * 60000;
        data.policy.enabled = false;
        data.last = { at: now(), confirmed: false, message: '已标记人工核对，餐厅托管已关闭，未重新发送。' };
      } else {
        const next = upgradeSocialPolicy(change.policy, data.policy);
        if (!policyValid(next)) throw failure('餐厅托管设置或美食金币限额无效');
        const authorize = next.mooch && (!data.policy.mooch || (next.enabled && !data.policy.enabled));
        if (consent !== authorize) throw failure('请单独确认自动偷吃可能损失物品的风险');
        if (repeatConsent !== (next.moochRepeat && (!data.policy.moochRepeat || authorize)))
          throw failure('请单独确认多次自动偷吃可能损失物品的风险');
        if (hireConsent !== needsHireConsent(data.policy, next)) throw failure('请单独确认自动雇佣的岗位及预算');
        if (tuitionConsent !== needsTuitionConsent(data.policy, next)) throw failure('请确认偷师学费上限及结算方式');
        if (tuitionConsent && data.receipts.study?.state === 'pending') throw failure('请先核对上次偷师结果');
        if (hireConsent && pending().some(t => t.key.startsWith('hire:'))) throw failure('请先核对上次雇佣结果');
        if ((authorize || repeatConsent) && pendingMooch(data)) throw failure('请先核对上次偷吃结果');
        if (authorize) delete data.moochStop;
        data.policy = { ...next };
      }
      data.revision = crypto.randomUUID();
      data.nextAt = data.policy.enabled && lanes(data).length ? now() + TICK_MS : 0;
      ledger.save(data);
      quotes.clear();
      studyPreview = null;
      if (checked) report(false, data.last.message, false, history.event(checked, 'checked', data.last.at));
    }
    const plan = reserved();
    const next = scheduledAt(data);
    return { revision: revision(who, data), policy: data.policy, spent: data.spent,
      tuitionHeld: studyLedger.held(data),
      tuitionItem: plan && { id: receiptId(plan), at: plan.at, label: plan.label, cost: plan.cost, canCheck: canCheck(plan) },
      pending: pending().length, paymentBlocked: paymentBlocked(data),
      paymentPending: paymentPending(data), paymentHeldToday: data.hold,
      pendingItems: pending().map(r => ({ id: receiptId(r), view: reviewView(r), label: pendingLabel(r),
        cost: r.cost, ...(r.costUnclear && { costUnclear: true }), at: r.at, canCheck: canCheck(r) })),
      last: data.last, history: history.snapshot(data), nextAt: Number.isFinite(next) ? next : 0,
      friendCleanPaused: friendCleanPaused(data), friendCleanNoExp: data.friendCleanNoExp,
      moochUsed: data.moochUsed, moochPaused: data.moochPaused, moochStop: data.moochStop };
  }
  function enabled(data, view) { return LANES[view].some(key => data.policy[key]); }
  function lanes(data) {
    const checks = new Set(Object.values(data.receipts).map(reviewView));
    return Object.keys(LANES).filter(view => enabled(data, view) || checks.has(view));
  }
  function dueAt(data, view) {
    const at = data.reviewAt?.[view];
    return !enabled(data, view) && Number.isSafeInteger(at) ? Math.min(at, now() + REVIEW_MS) : 0;
  }
  function scheduledAt(data) {
    if (!data.policy.enabled) return Infinity;
    return Math.max(data.nextAt, Math.min(...lanes(data).map(view => dueAt(data, view))));
  }
  function issueQuotes(who, data, ctx, result) {
    const actions = [];
    for (const [id, old] of quotes) if (old.expires <= wall() || old.view === ctx.view) quotes.delete(id);
    for (const action of result.actions) {
      if (actions.length >= 500 || !eligible(data, ctx, action)) {
        const row = result.rows.find(r => r.actionKey === action.key);
        if (row) { delete row.actionKey; row.status = '暂缓操作'; row.detail = '请核对最近回执、预算和当前进度。'; }
        continue;
      }
      const quoteId = crypto.randomUUID();
      quotes.set(quoteId, { who, view: ctx.view, friend: ctx.friend, action, day: data.day, coins: ctx.coins,
        revision: data.revision, expires: wall() + QUOTE_MS });
      const { key, label, detail, kind, cost, manualOnly } = action;
      actions.push({ quoteId, key, label, detail, kind, cost, manualOnly, tuitionMax: action.tuitionMax });
    }
    const host = ctx.view === 'study' && result.activeHost && result.activeHost !== ctx.friend
      && friends(who).find(f => f.gid === result.activeHost);
    return { view: ctx.view, readAt: now(), friend: ctx.friend, profile: ctx.profile,
      coins: ctx.coins, rows: result.rows, note: result.note || '', actions,
      ...(host && { studyHost: { gid: host.gid, name: host.name } }) };
  }
  function friends(who) {
    return roster().filter(f => decimal(f.gid) && f.gid !== who.gid);
  }
  // Keep the old numeric cursor for earlier ledgers. Roster updates can shift
  // positions, so prefer the next host if still admitted in this login.
  function nextFriend(data, view, list) {
    const cursor = data.friends[view];
    const index = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor % list.length : 0;
    const target = data.friends[`${view}Next`];
    const matches = row => digest(`${data.owner}:${row.gid}`) === target;
    if (!target || matches(list[index])) return index;
    const saved = list.findIndex(matches);
    return saved < 0 ? index : saved;
  }
  function positionFriend(data, view, list, host, advance) {
    const index = list.findIndex(f => f.gid === host);
    if (index < 0) return false;
    const next = advance ? (index + 1) % list.length : index;
    data.friends[view] = next;
    data.friends[`${view}Next`] = digest(`${data.owner}:${list[next].gid}`);
    return true;
  }
  function visitBatch(data, list, start) {
    if (!data.policy.moochBatch || moochBlock(data)) return;
    const key = platform();
    const canClean = data.policy.friendClean && !friendCleanPaused(data);
    const limit = key === 'qq' ? require('./friend-roster-pages').QQ_FRIEND_LIST_BATCH_SIZE : list.length;
    const seen = new Set();
    const targets = [];
    for (let offset = 0; offset < list.length && targets.length < limit; offset++) {
      // Keep a short final QQ page short instead of querying the first page
      // again. Wrap only when the entire tail was already on cooldown.
      if (start + offset === list.length && list.length > limit && targets.length) break;
      const { gid } = list[(start + offset) % list.length];
      if (seen.has(gid)) continue;
      seen.add(gid);
      const hash = digest(gid);
      const mooch = !data.receipts[`mooch:${hash}`];
      const ticket = data.receipts[`friendClean:${hash}`];
      const review = ticket?.state === 'pending' && ticket.trash?.length > 0;
      // A lost cleaning receipt still needs the visitor's trash snapshot.
      if (mooch || canClean || review) targets.push({ gid, mooch, clean: canClean, review });
    }
    return { platform: key, targets };
  }
  async function run({ view, friend, batch, quote, automatic = false, ready, reviewOnly = false, staffFriends = false }) {
    const handler = Object.hasOwn(views, view) && views[view];
    if (!handler || (friend && handler !== social)) throw stale();
    const who = identity();
    if (handler === social && !friend) {
      if (automatic || quote) throw stale();
      return { view, friends: friends(who), readAt: now(), actions: [], rows: [],
        note: '仅显示当前可访问的好友。名单为空时可先到好友页刷新。' };
    }
    if (busy) throw failure('餐厅正在操作，请稍后再试');
    const data = ledger.read(who.owner);
    if (quote && (quote.who !== who || quote.revision !== data.revision || quote.day !== data.day || quote.expires <= wall())) throw stale();
    function skip(record, reason) {
      if (automatic && currentAccount(who) && record.revision === data.revision) {
        history.check(record, view, reason, now());
        ledger.save(record);
      }
      return { skipped: true };
    }
    function guard() {
      if (identity() !== who || tasks.day(now()) !== data.day || (batch && platform() !== batch.platform)) throw stale();
      if ((ready && !ready()) || !admission({ automatic, view, friend })) throw failure('餐厅操作已暂停，请稍后再试');
      if (friend && !friends(who).some(f => f.gid === friend)) throw failure('请刷新好友名单并确认访问范围');
    }
    // Count the scene login, GetRestaurant and two farm restoration attempts.
    // A visit adds enter/view/write/leave and at most one friend summary.
    async function inScene(callback) {
      const maxCalls = automatic && view === 'friends' ? (batch ? 9 : 8) : 10;
      const staffFriend = handler === staff && (automatic ? staffFriends : quote?.action.source === 2);
      const options = { maxCalls, backgroundFriend: !!(friend || staffFriend) };
      if (!automatic || (view !== 'study' && !staffFriend)) return network.withRestaurantScene(callback, options);
      const atHome = () => {
        // Paid settlement re-reads this dispatch and the wallet before paying.
        const pay = !!(data.studyPlan?.limit && data.policy.studyTuition && data.policy.recall);
        return network.withRestaurantScene(scope => callback(scope, true, pay), { ...options, maxCalls: pay ? 8 : 6 });
      };
      if (view === 'study' && (!data.policy.study || data.receipts.study?.state === 'pending' || data.studyPlan)) return atHome();
      let started = false;
      try {
        return await network.withRestaurantScene(scope => {
          started = true;
          return callback(scope);
        }, options);
      } catch (error) {
        // Only a proven local preflight refusal permits a smaller, home-only
        // reservation. Never start another scene after a request was made.
        if (started || (!staffFriend && !data.policy.recall) || error?.code !== 'RANCH_BUDGET_BUSY'
          || error.sceneRecoveryRequired || error.outcome !== 'not_sent' || error.isLocalRequestRejection !== true
          || writeOutcomeUncertain(error) || !classifyWriteFailure(error).unsent) throw error;
        guard();
        if (ledger.read(who.owner).revision !== data.revision) throw stale();
        if (staffFriend) {
          // This reservation excludes all player targets, even if a new roster arrives.
          staffFriends = false;
          return network.withRestaurantScene(callback, { ...options, backgroundFriend: false });
        }
        return atHome();
      }
    }
    guard();
    busy = true;
    try {
      return await inScene(async (scope, homeOnly = false, allowTuition = true) => {
        function assertCurrent() { scope.assertCurrent(); guard(); }
        async function rpc(service, method, req, reply, payload) {
          assertCurrent();
          const { body } = await network.sendMsgAsync(service, method, codec.encode(req, payload), 2500);
          assertCurrent();
          return codec.decode(reply, body);
        }
        let restaurant;
        try {
          ({ restaurant } = await rpc('gamepb.restaurantpb.RestaurantService', 'GetRestaurant', 'Empty', 'GetRestaurantReply'));
        } catch (error) {
          // Only an explicit "shop not created" response can stand in for an empty shop.
          if (error.isServerBusinessError !== true || error.serverErrorCode !== 1054003) throw error;
          assertCurrent();
        }
        const profile = describe(restaurant);
        if (!profile) {
          // A scene login permits reading progress. It is not proof of shop ownership.
          quotes.clear();
          if (quote) throw stale();
          if (automatic) return skip(ledger.read(who.owner), 'paused');
          if (handler === social) throw failure('未确认开店，请在小游戏确认餐厅开业后再访问好友');
          const ctx = { rpc, assertCurrent, view, now, items, shopUnconfirmed: true };
          const result = handler === staff || view === 'menu' ? { rows: [] } : await handler.read(ctx);
          assertCurrent();
          if (ledger.read(who.owner).revision !== data.revision) throw stale();
          const rows = result.rows.map(row => {
            if (!row.actionKey) return row;
            const progress = { ...row, status: '已达标' };
            delete progress.actionKey;
            return progress;
          });
          return { view, readAt: now(), profile: null, coins: null, shopUnconfirmed: true,
            rows, note: result.note || '', actions: [] };
        }
        let selected;
        if (batch) {
          function checkBatch() {
            assertCurrent();
            const current = ledger.read(who.owner);
            const list = friends(who);
            const allowed = new Set(list.map(f => f.gid));
            // guard() checks the account-wide switch and quiet hours. The current
            // roster already excludes every blocked host for this login.
            if (current.revision !== data.revision || batch.targets.some(t => !allowed.has(t.gid))) throw stale();
            return { current, list };
          }
          checkBatch();
          let summary;
          try { summary = await social.selectVisit(rpc, batch); }
          catch (error) {
            // A server refusal for one page must not starve every later page.
            // Keep the same page on local budget refusals and lost connections.
            if (batch.platform === 'qq' && error?.isServerBusinessError === true) {
              const { current, list } = checkBatch();
              positionFriend(current, view, list, batch.targets.at(-1).gid, true);
              ledger.save(current);
            }
            throw error;
          }
          const { current, list } = checkBatch();
          selected = summary.selected;
          if (!selected) {
            positionFriend(current, view, list, batch.targets.at(-1).gid, true);
            return skip(current, summary.reason);
          }
          friend = selected.gid;
          assertCurrent();
        }
        // With two roster/price reads there is room for one wallet check
        // before HireStaff, reserving both farm restoration attempts.
        const deferBalance = handler === staff && !!(automatic || quote);
        async function wallet() {
          const coins = balance(await rpc('gamepb.itempb.ItemService', 'GetBag',
            'GetBagRequest', 'GetBagReply', { global_scene_id: 3 }), now());
          // A later observation supersedes every older study preview on this connection.
          const affordable = a => Number.isSafeInteger(coins) && coins - a.tuitionMax >= data.policy.reserveCoins;
          if (studyPreview && !affordable(studyPreview.action)) studyPreview = null;
          for (const [id, prior] of quotes) {
            if (prior.action.tuitionMax && !affordable(prior.action)) quotes.delete(id);
          }
          return coins;
        }
        const readWallet = view === 'menu' || (handler === staff && !deferBalance)
          || (view === 'study' && data.policy.studyTuition && !automatic && !quote);
        const coins = readWallet ? await wallet() : quote?.coins ?? null;
        let staffScope;
        const ctx = { rpc, assertCurrent, view, friend, now, gid: who.gid, automatic, coins, profile, items,
          deferBalance, allowTuition,
          includeStudyHost: view === 'study' && !automatic && !quote,
          refreshStaffScope: () => {
            staffScope = (!automatic || staffFriends) && new Set(friends(who).map(f => f.gid));
          },
          canHireFriend: gid => !!staffScope && staffScope.has(gid) && admission({ automatic, view, friend: gid }),
          dishName: id => dishes[id]?.name || `菜品 #${id}`, slots: restaurant.dish_slots,
          social: restaurant.social, trials: data.trials, trialCount: data.trialCount,
          friendName: friend && friends(who).find(f => f.gid === friend)?.name,
          policy: { ...data.policy, remainingCoins: paymentBlocked(data) ? 0 : Math.max(0, data.policy.dailyCoins - data.spent - studyLedger.held(data)) } };
        if (automatic && handler === social) {
          if (homeOnly) ctx.policy.study = false;
          ctx.beforeVisit = () => {
            const current = ledger.read(who.owner);
            if (homeOnly || current.revision !== data.revision
              || !positionFriend(current, view, friends(who), friend, true)) throw stale();
            ledger.save(current);
          };
          ctx.pendingStudy = data.receipts.study?.state === 'pending' || !!data.studyPlan;
        }
        if (automatic && view === 'study' && !ctx.pendingStudy) {
          // The current dispatch can belong to a different host than the patrol
          // cursor. Rebind before any visit, never from a manual quote.
          ctx.selectStudyHost = matches => {
            assertCurrent();
            const list = friends(who);
            const index = list.findIndex(f => f.gid === friend);
            if (index < 0) throw stale();
            const next = [...list.slice(index + 1), ...list.slice(0, index)].find(f => matches(f.gid));
            if (!next) return;
            friend = next.gid;
            ctx.friend = friend;
            ctx.friendName = next.name;
            assertCurrent();
            return friend;
          };
        }
        let preview;
        const work = async () => {
          const result = await handler.read(ctx);
          assertCurrent();
          const current = ledger.read(who.owner);
          if (current.revision !== data.revision) throw stale();
          if (handler === staff) {
            if (witnessStaff(current, ctx)) ledger.save(current);
            ctx.firstStaffRoster = ctx.staffRoster;
          }
          if (automatic && view === 'study' && result.activeHost && current.policy.recall
            && positionFriend(current, view, friends(who), result.activeHost, false)) ledger.save(current);
          const pendingChanged = reconcile(current, ctx, result);
          if (pendingChanged) {
            if (automatic) history.check(current, view, 'reconciled', now());
            ledger.save(current);
            for (const { ticket, message, at } of ctx.reconciled)
              report(false, message, automatic, history.event(ticket, 'reconciled', at));
            // Leave any next action for a separate verified turn.
            if (automatic) return { skipped: true };
          }
          if (reviewOnly) return skip(current, 'reviewing');
          if (!quote && !automatic) {
            const snapshot = issueQuotes(who, current, ctx, result);
            if (pendingChanged) snapshot.pendingChanged = true;
            return snapshot;
          }
          let choices = result.actions;
          if (selected) choices = choices.filter(a =>
            (a.kind === 'mooch' && selected.canMooch) || (a.kind === 'friendClean' && selected.canClean));
          if (automatic && view === 'study')
            choices = [...choices].sort((a, b) => (a.tuitionMax || 0) - (b.tuitionMax || 0));
          if (automatic && view === 'friends' && current.policy.moochRepeat && current.friends.preferClean)
            choices = [...choices].sort((a, b) => Number(b.kind === 'friendClean') - Number(a.kind === 'friendClean'));
          const action = choices.find(a => (!homeOnly || a.kind === 'recall')
            && (automatic || isDeepStrictEqual(a, quote.action)) && eligible(current, ctx, a, deferBalance || view === 'study'));
          if (!action) {
            if (automatic) return skip(current, history.skipped(current, ctx, result));
            throw stale();
          }
          // A full study visit has no spare write after reading the wallet.
          // Preview after leaving, then verify the same quote on a later visit.
          if (automatic && action.tuitionMax) {
            const prior = studyPreview;
            studyPreview = null;
            if (!prior || prior.who !== who || prior.friend !== friend || prior.day !== data.day
              || prior.revision !== data.revision || prior.spent !== current.spent || prior.expires <= wall() || !isDeepStrictEqual(prior.action, action)) {
              preview = action;
              return { skipped: true };
            }
            ctx.coins = prior.coins;
          }
          let entry;
          let record;
          let replied = false;
          ctx.send = async (service, method, req, reply, payload) => {
            if (entry) throw stale();
            if (action.cost || action.kind === 'hire') {
              ctx.coins = await wallet();
              ctx.deferBalance = false;
              if ((handler === staff || action.kind === 'recall') && (!Number.isSafeInteger(ctx.coins)
                || ctx.coins - action.cost - (handler === staff ? studyLedger.held(data) : 0) < data.policy.reserveCoins))
                throw Object.assign(failure('可用美食金币不足，请核对余额和保留额'), { code: 'RESTAURANT_WALLET_LOW' });
            }
            if (handler === staff && action.source === 2) ctx.refreshStaffScope();
            const encoded = codec.encode(req, payload);
            assertCurrent();
            record = ledger.read(who.owner);
            if (record.revision !== data.revision || record.day !== data.day || (quote && quote.expires <= wall())
              || !eligible(record, ctx, action)) throw stale();
            const idle = !lanes(record).length;
            const firstCheck = !automatic && record.policy.enabled
              && !Object.values(record.receipts).some(r => reviewView(r) === view);
            const reservation = reserve(record, ctx, action);
            if (firstCheck && reviewView(reservation)) {
              if (record.reviewAt) delete record.reviewAt[view];
              if (idle || !record.nextAt || record.nextAt > now() + TICK_MS) record.nextAt = now() + TICK_MS;
            }
            ledger.save(record);
            entry = reservation;
            if (action.cost || action.kind === 'hire') studyPreview = null;
            const { body } = await network.sendMsgAsync(service, method, encoded, 2500);
            replied = true;
            if (identity() !== who) throw stale();
            return codec.decode(reply, body);
          };
          let outcome;
          let rejected = false;
          try { outcome = await handler.perform(ctx, action); }
          catch (error) {
            if (!entry && automatic && error.code === 'RESTAURANT_WALLET_LOW') return skip(ledger.read(who.owner), 'wallet');
            if (!entry) throw error;
            // A contradictory or incomplete error cannot release a reservation.
            const refusal = !replied && !writeOutcomeUncertain(error) ? classifyWriteFailure(error) : {};
            rejected = !!(refusal.unsent || refusal.rejected);
            outcome = { confirmed: false, unsent: refusal.unsent === true,
              message: rejected ? '本次操作未执行，请刷新后核对条件' : '操作结果待核对，暂不重复操作' };
          }
          if (!entry) throw stale();
          // A stop or edit while the RPC was in flight must survive the receipt.
          record = ledger.read(who.owner);
          const ticket = Object.values(record.receipts).find(r => r.id === entry.id && r.key === entry.key && r.at === entry.at);
          if (!ticket || ticket.state !== 'pending') return { confirmed: false, message: '操作跨期，请在当前餐厅核对结果' };
          if (handler === staff && outcome.rejected === true && !outcome.confirmed && !outcome.costUnclear) rejected = true;
          if (action.kind === 'study' && outcome.confirmed && record.settledStudies[outcome.dispatch])
            outcome = { confirmed: false, message: '派遣编号与已结算记录冲突，请在小游戏核对。' };
          settle(record, action, ticket, outcome, rejected, now());
          if (automatic) {
            let reason = ticket.state;
            if (action.kind === 'friendClean' && friendCleanPaused(record)) reason = 'friendCleanPaused';
            if (action.kind === 'mooch' && record.moochPaused && ticket.state !== 'pending') reason = 'moochPaused';
            history.check(record, view, reason, now());
          }
          if (outcome.confirmed && generation === who && view === 'study' && record.policy.recall)
            positionFriend(record, view, friends(who), friend, action.kind === 'recall');
          ledger.save(record);
          quotes.clear();
          const { confirmed, message, rewards } = outcome;
          if (currentAccount(who)) report(confirmed, message, automatic,
            history.event(ticket, confirmed ? 'ok' : rejected ? 'rejected' : 'pending', record.last.at));
          return { confirmed, message, rewards };
        };
        if (handler !== social) return work();
        const outcome = await social.withFriend(ctx, work);
        if (preview) {
          ctx.coins = await wallet();
          assertCurrent();
          const current = ledger.read(who.owner);
          if (current.revision !== data.revision) throw stale();
          if (eligible(current, ctx, preview) && positionFriend(current, view, friends(who), friend, false)) {
            history.check(current, view, 'preview', now());
            ledger.save(current);
            studyPreview = { who, friend, action: preview, day: current.day, coins: ctx.coins, spent: current.spent,
              revision: current.revision, expires: wall() + 8 * TICK_MS };
          } else return skip(current, 'wallet');
        }
        return outcome;
      });
    } finally { busy = false; }
  }
  function operate(id) {
    const quote = quotes.get(id);
    quotes.delete(id);
    if (!quote) throw stale();
    return run({ ...quote, quote });
  }

  async function tick(ready) {
    if (busy || (ready && !ready()) || !admission({ automatic: true })) return;
    const who = identity();
    let data = ledger.read(who.owner);
    const available = lanes(data).filter(view => dueAt(data, view) <= now());
    if (!data.policy.enabled || !available.length || data.nextAt > now()) return;
    const view = available[data.cursor % available.length];
    data.cursor = (data.cursor + 1) % available.length;
    data.nextAt = now() + TICK_MS;
    const reviewOnly = !enabled(data, view);
    if (reviewOnly) data.reviewAt = { ...data.reviewAt, [view]: now() + REVIEW_MS };
    if (view === 'friends' && (!data.policy.friendClean || friendCleanPaused(data))) {
      const reason = data.policy.mooch ? moochBlock(data) : 'friendCleanPaused';
      if (reason) {
        history.check(data, view, reason, now());
        ledger.save(data);
        return;
      }
    }
    let friend;
    let batch;
    let staffFriends = view === 'staff' && data.policy.hireFriends && admission({ automatic: true, view, friend: true });
    if (views[view] === social || staffFriends) {
      if (!admission({ automatic: true, view, friend: true })) {
        history.check(data, view, 'quiet', now());
        ledger.save(data);
        return;
      }
      let list = friends(who);
      if (!list.length && refreshRoster) {
        // Reserve this turn before yielding to the ordinary farm roster reader.
        ledger.save(data);
        busy = true;
        const requestTimeout = () => {
          if (identity() !== who || tasks.day(now()) !== data.day || (ready && !ready(requestTimeout))
            || !admission({ automatic: true, view, friend: true }) || ledger.read(who.owner).revision !== data.revision) throw stale();
          return 2500;
        };
        try { await refreshRoster(requestTimeout); }
        catch (error) {
          if (!staffFriends || !error?.isGovernedRejection || error.governedReason !== 'budget_friend'
            || error.outcome !== 'not_sent' || error.sceneRecoveryRequired || writeOutcomeUncertain(error)) throw error;
          staffFriends = false;
        } finally { busy = false; }
        if (identity() !== who || (ready && !ready()) || !admission({ automatic: true, view, friend: true })) return;
        const current = ledger.read(who.owner);
        if (current.revision !== data.revision || current.day !== data.day) return;
        data = current;
        list = friends(who);
      }
      if (view === 'staff') staffFriends = staffFriends && list.length > 0;
      else if (list.length) {
        const ticket = data.receipts.study;
        const host = ticket?.state === 'pending' ? ticket.study?.friend : data.studyPlan?.friend;
        const index = view === 'study' && host
          ? list.findIndex(f => digest(f.gid) === host)
          : nextFriend(data, view, list);
        if (view === 'friends') batch = visitBatch(data, list, index);
        if (batch && (!batch.targets.length || !['wx', 'wechat', 'qq'].includes(batch.platform))) {
          history.check(data, view, batch.targets.length ? 'summary' : 'cooldown', now());
          ledger.save(data);
          return;
        }
        if (index >= 0) friend = batch ? batch.targets[0].gid : list[index].gid;
      }
    }
    if (views[view] === social && !friend) history.check(data, view, 'roster', now());
    ledger.save(data);
    if (views[view] === social && !friend) return;
    try { return await run({ view, friend, batch, automatic: true, ready, reviewOnly, staffFriends }); }
    catch (error) {
      // A failed check is diagnostic only. Preserve every reservation and any
      // newer settings or transition, including a confirmed write before leave.
      if (currentAccount(who) && error?.code !== 'RESTAURANT_LEDGER') {
        const current = ledger.read(who.owner);
        if (current.revision === data.revision && current.last?.at === data.last?.at) {
          history.check(current, view, error?.code === 'RANCH_BUDGET_BUSY' ? 'budget' : 'paused', now());
          ledger.save(current);
        }
      }
      throw error;
    }
  }
  return { state: (view, friend) => run({ view, friend }), operate, automation, tick, nextAt };
}

let instance;
function service() {
  if (instance) return instance;
  const account = String(process.env.FARM_ACCOUNT_ID || '');
  const friends = require('./friend-api');
  const store = require('../models/store');
  const { getServerTimeMs, log } = require('../utils/utils');
  instance = createRestaurantService({
    network: require('../utils/network'), account, now: getServerTimeMs,
    platform: () => require('../config/config').CONFIG.platform,
    file: owner => require('../config/runtime-paths').getDataFile(`restaurant-${owner}.json`),
    admission: ({ automatic, friend }) => store.getPauseRemainMs(account) <= 0
      && (!friend || (!friends.inFriendQuietHours() && (!automatic || store.getAutomation(account).friend === true))),
    refreshRoster(requestTimeout) {
      // An empty or fully excluded current roster is authoritative.
      if (!friends.getRestaurantRosterSnapshot())
        return require('./friend-orchestrator').refreshFriendRipeSchedule({ rosterOnly: true, requestTimeout });
    },
    roster() {
      const snapshot = friends.getRestaurantRosterSnapshot();
      if (!snapshot || Date.now() - snapshot.at > 15 * 60000 || snapshot.at > Date.now()) return [];
      const excluded = new Set([...store.getFriendBlacklist(account), ...(snapshot.ranchExcluded || [])].map(String));
      return snapshot.gids.filter(id => Number.isSafeInteger(id) && !excluded.has(String(id)))
        .map(id => ({ gid: String(id), name: snapshot.names?.[id] || '好友' }));
    },
    report: (ok, message, automatic, detail) => log('餐厅', message, { module: 'restaurant', ...detail }),
  });
  return instance;
}

async function handle(method, ...args) {
  try { return { ok: true, data: await service()[method](...args) }; }
  catch (error) { return { ok: false, error: messageOf(error) }; }
}
module.exports = { createRestaurantService, balance,
  getRestaurantState: (view, friend) => handle('state', view, friend),
  operateRestaurant: quoteId => handle('operate', quoteId),
  getRestaurantAutomation: () => handle('automation'),
  setRestaurantAutomation: change => handle('automation', change),
  runRestaurantAutomation: ready => handle('tick', ready),
  getRestaurantNextAt() {
    try { return service().nextAt(); } catch { return Infinity; }
  } };
if (process.env.FARM_SESSION_BUSINESS === '1') {
  const { wrapBusinessFunction } = require('./business-state');
  for (const name of ['getRestaurantState', 'operateRestaurant', 'getRestaurantAutomation', 'setRestaurantAutomation', 'runRestaurantAutomation'])
    module.exports[name] = wrapBusinessFunction(`restaurant:${name}`, module.exports[name]);
}
