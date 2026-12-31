'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const codec = require('./restaurant-codec');
const { classifyWriteFailure } = require('./operation-error-meta');
const { writeOutcomeUncertain } = require('../runtime/session-codec');
const { decimalOf } = require('./item-amounts');
const tasks = require('./restaurant-tasks');
const social = require('./restaurant-social');
const dishes = require('../gameConfig/RestaurantDishes.json');
const { LANES, digest, eligible, reserve, settle, createLedger, policyValid, paymentBlocked, pendingMooch, reconcile } = require('./restaurant-ledger');

const views = { tasks, menu: require('./restaurant-menu'), events: require('./restaurant-events'), friends: social, study: social };
const names = { 1034: '美食金币', 1035: '时钟', 1036: '厨神券', 1104: '餐厅经验' };
const failure = message => Object.assign(new Error(message), { restaurantMessage: message });
const stale = () => failure('餐厅状态或账号已变化，请刷新后再确认');
const decimal = n => /^[1-9]\d{0,18}$/.test(n) && BigInt(n) <= 9223372036854775807n;
const number = value => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const QUOTE_MS = 90000;
const TICK_MS = 60000;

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

// One instance per account worker. Quotes never survive a socket change or worker replacement.
function createRestaurantService({ network, account, file, now, wall = Date.now, admission = () => true,
  roster = () => [], refreshRoster, report = () => {} }) {
  const ledger = createLedger(file, now);
  const quotes = new Map();
  let busy = false;
  let generation;
  function identity() {
    const socket = network.getWs();
    const state = network.getUserState();
    const gid = decimalOf(state.gid);
    const login = state.loginScene?.farmConfirmedAt;
    if (!account || !decimal(gid) || !socket || !network.isConnected()) throw failure('账号未连接，请稍后刷新');
    if (!generation || generation.socket !== socket || generation.gid !== gid || generation.login !== login) {
      generation = { socket, gid, login, owner: digest(`${account}:${gid}`), id: crypto.randomUUID() };
      quotes.clear();
    }
    return generation;
  }
  function revision(who, data) { return digest(`${who.id}:${data.revision}`); }
  function nextAt() {
    const data = ledger.read(identity().owner);
    if (!data.policy.enabled || !lanes(data).length) return Infinity;
    return wall() + Math.max(0, data.nextAt - now());
  }
  function automation(change) {
    const who = identity();
    const data = ledger.read(who.owner);
    const receiptId = ticket => digest([revision(who, data), ticket.key, ticket.at].join(':'));
    const canCheck = ticket => !busy && now() - ticket.at >= 60000;
    const pending = () => Object.values(data.receipts).filter(r => r.state === 'pending');
    if (change !== undefined) {
      if (change?.revision !== revision(who, data)) throw stale();
      const consent = Object.hasOwn(change, 'acceptMoochRisk') && change.acceptMoochRisk === true;
      if (Object.keys(change).length !== (consent ? 3 : 2)) throw stale();
      if (Object.hasOwn(change, 'checkedReceiptId')) {
        const ticket = pending().find(t => receiptId(t) === change.checkedReceiptId);
        if (consent || !ticket || !canCheck(ticket)) throw stale();
        if (ticket.key.startsWith('mooch:')) data.policy.mooch = false;
        if (ticket.cost || ticket.costUnclear) data.hold = true;
        ticket.state = 'checked';
        ticket.until ||= now() + 30 * 60000;
        data.policy.enabled = false;
        data.last = { at: now(), confirmed: false, message: '已标记人工核对，餐厅托管已关闭，未重新发送。' };
      } else {
        if (!policyValid(change.policy)) throw failure('餐厅托管设置或美食金币限额无效');
        const authorize = change.policy.mooch && (!data.policy.mooch || (change.policy.enabled && !data.policy.enabled));
        if (consent !== authorize) throw failure('请单独确认自动偷吃可能损失物品的风险');
        if (authorize && pendingMooch(data)) throw failure('请先核对上次偷吃结果');
        if (authorize) delete data.moochStop;
        data.policy = { ...change.policy };
      }
      data.revision = crypto.randomUUID();
      data.nextAt = data.policy.enabled && lanes(data).length ? now() + TICK_MS : 0;
      ledger.save(data);
      quotes.clear();
    }
    return { revision: revision(who, data), policy: data.policy, spent: data.spent,
      pending: pending().length, paymentBlocked: paymentBlocked(data),
      pendingItems: pending().map(r => ({ id: receiptId(r), label: r.label, cost: r.cost, at: r.at, canCheck: canCheck(r) })),
      last: data.last, nextAt: data.nextAt, moochStop: data.moochStop };
  }
  function lanes(data) {
    return Object.keys(LANES).filter(view => LANES[view].some(key => data.policy[key]));
  }
  function issueQuotes(who, data, ctx, result) {
    const actions = [];
    for (const [id, old] of quotes) if (old.expires <= wall() || old.view === ctx.view) quotes.delete(id);
    for (const action of result.actions) {
      if (!eligible(data, ctx, action) || actions.length >= 500) {
        const row = result.rows.find(r => r.actionKey === action.key);
        if (row) { delete row.actionKey; row.status = '暂缓操作'; row.detail = '请核对最近回执、预算和当前进度。'; }
        continue;
      }
      const quoteId = crypto.randomUUID();
      quotes.set(quoteId, { who, view: ctx.view, friend: ctx.friend, action, day: data.day,
        revision: data.revision, expires: wall() + QUOTE_MS });
      const { key, label, detail, kind, cost, manualOnly } = action;
      actions.push({ quoteId, key, label, detail, kind, cost, manualOnly });
    }
    return { view: ctx.view, readAt: now(), friend: ctx.friend, profile: ctx.profile,
      coins: ctx.coins, rows: result.rows, note: result.note || '', actions };
  }
  function friends(who) {
    return roster().filter(f => decimal(f.gid) && f.gid !== who.gid);
  }
  async function run({ view, friend, quote, automatic = false, ready }) {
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
    function guard() {
      if (identity() !== who || tasks.day(now()) !== data.day) throw stale();
      if ((ready && !ready()) || !admission({ automatic, view, friend })) throw failure('餐厅操作已暂停，请稍后再试');
      if (friend && !friends(who).some(f => f.gid === friend)) throw failure('请刷新好友名单并确认访问范围');
    }
    guard();
    busy = true;
    try {
      return await network.withRestaurantScene(async scope => {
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
          if (automatic) return { skipped: true };
          if (handler === social) throw failure('未确认开店，请在小游戏确认餐厅开业后再访问好友');
          const ctx = { rpc, assertCurrent, view, now, items, shopUnconfirmed: true };
          const result = view === 'menu' ? { rows: [] } : await handler.read(ctx);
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
        const coins = view === 'menu' ? balance(await rpc('gamepb.itempb.ItemService', 'GetBag',
          'GetBagRequest', 'GetBagReply', { global_scene_id: 3 }), now()) : null;
        const ctx = { rpc, assertCurrent, view, friend, now, gid: who.gid, automatic, coins, profile, items,
          dishName: id => dishes[id]?.name || `菜品 #${id}`, slots: restaurant.dish_slots,
          social: restaurant.social, trials: data.trials, trialCount: data.trialCount,
          friendName: friend && friends(who).find(f => f.gid === friend)?.name,
          policy: { ...data.policy, remainingCoins: paymentBlocked(data) ? 0 : Math.max(0, data.policy.dailyCoins - data.spent) } };
        if (automatic && handler === social) {
          ctx.beforeVisit = () => {
            if (ledger.read(who.owner).revision !== data.revision) throw stale();
          };
          ctx.pendingStudy = data.receipts.study?.state === 'pending';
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
        const work = async () => {
          const result = await handler.read(ctx);
          assertCurrent();
          const current = ledger.read(who.owner);
          if (current.revision !== data.revision) throw stale();
          if (automatic && view === 'study' && result.activeHost && current.policy.recall) {
            const index = friends(who).findIndex(f => f.gid === result.activeHost);
            if (index >= 0) { current.friends.study = index; ledger.save(current); }
          }
          const pendingChanged = reconcile(current, ctx, result);
          if (pendingChanged) {
            ledger.save(current);
            // Leave a purchase or recall for a separate verified turn.
            if (automatic && (view === 'menu' || view === 'study')) return { skipped: true };
          }
          if (!quote && !automatic) {
            const snapshot = issueQuotes(who, current, ctx, result);
            if (pendingChanged) snapshot.pendingChanged = true;
            return snapshot;
          }
          const action = result.actions.find(a => eligible(current, ctx, a)
            && (automatic || isDeepStrictEqual(a, quote.action)));
          if (!action) {
            if (automatic) return { skipped: true };
            throw stale();
          }
          let entry;
          let record;
          let replied = false;
          ctx.send = async (service, method, req, reply, payload) => {
            if (entry) throw stale();
            if (action.cost) {
              const fresh = await rpc('gamepb.itempb.ItemService', 'GetBag', 'GetBagRequest', 'GetBagReply', { global_scene_id: 3 });
              ctx.coins = balance(fresh, now());
            }
            const encoded = codec.encode(req, payload);
            assertCurrent();
            record = ledger.read(who.owner);
            if (record.revision !== data.revision || record.day !== data.day || (quote && quote.expires <= wall())
              || !eligible(record, ctx, action)) throw stale();
            const reservation = reserve(record, ctx, action);
            ledger.save(record);
            entry = reservation;
            const { body } = await network.sendMsgAsync(service, method, encoded, 2500);
            replied = true;
            if (identity() !== who) throw stale();
            return codec.decode(reply, body);
          };
          let outcome;
          let rejected = false;
          try { outcome = await handler.perform(ctx, action); }
          catch (error) {
            if (!entry) throw error;
            // A contradictory or incomplete error cannot release a reservation.
            if (!replied && !writeOutcomeUncertain(error)) {
              const refusal = classifyWriteFailure(error);
              rejected = !!(refusal.unsent || refusal.rejected);
            }
            outcome = { confirmed: false, message: rejected ? '本次操作未执行，请刷新后核对条件' : '操作结果待核对，暂不重复操作' };
          }
          if (!entry) throw stale();
          // A stop or edit while the RPC was in flight must survive the receipt.
          record = ledger.read(who.owner);
          const ticket = Object.values(record.receipts).find(r => r.key === entry.key && r.at === entry.at);
          if (!ticket || ticket.state !== 'pending') return { confirmed: false, message: '操作跨期，请在当前餐厅核对结果' };
          settle(record, action, ticket, outcome, rejected, now());
          if (outcome.confirmed && action.kind === 'study' && record.policy.recall && generation === who) {
            const index = friends(who).findIndex(f => f.gid === friend);
            if (index >= 0) record.friends.study = index;
          }
          ledger.save(record);
          quotes.clear();
          const { confirmed, message, rewards } = outcome;
          report(confirmed, message, automatic);
          return { confirmed, message, rewards };
        };
        return handler === social ? social.withFriend(ctx, work) : work();
      }, { maxCalls: 10, backgroundFriend: !!friend });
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
    const available = lanes(data);
    if (!data.policy.enabled || !available.length || data.nextAt > now()) return;
    const view = available[data.cursor % available.length];
    data.cursor = (data.cursor + 1) % available.length;
    data.nextAt = now() + TICK_MS;
    if (view === 'friends' && !data.policy.friendClean && (data.moochUsed || pendingMooch(data))) {
      ledger.save(data);
      return;
    }
    let friend;
    if (views[view] === social) {
      let list = friends(who);
      if (!list.length && refreshRoster && admission({ automatic: true, view, friend: true })) {
        // Reserve this turn before yielding to the ordinary farm roster reader.
        ledger.save(data);
        busy = true;
        const requestTimeout = () => {
          if (identity() !== who || tasks.day(now()) !== data.day || (ready && !ready(requestTimeout))
            || !admission({ automatic: true, view, friend: true }) || ledger.read(who.owner).revision !== data.revision) throw stale();
          return 2500;
        };
        try { await refreshRoster(requestTimeout); } finally { busy = false; }
        if (identity() !== who || (ready && !ready()) || !admission({ automatic: true, view, friend: true })) return;
        const current = ledger.read(who.owner);
        if (current.revision !== data.revision || current.day !== data.day) return;
        data = current;
        list = friends(who);
      }
      if (list.length) {
        const ticket = data.receipts.study;
        const index = view === 'study' && ticket?.state === 'pending'
          ? list.findIndex(f => digest(f.gid) === ticket.study?.friend)
          : (data.friends[view] || 0) % list.length;
        if (index >= 0) {
          friend = list[index].gid;
          data.friends[view] = (index + 1) % list.length;
        }
      }
    }
    ledger.save(data);
    if (views[view] === social && !friend) return;
    return run({ view, friend, automatic: true, ready });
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
    report: (ok, message, automatic) => log('餐厅', message, { module: 'restaurant',
      event: automatic ? '餐厅托管' : '餐厅操作', result: ok ? 'ok' : 'pending' }),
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
