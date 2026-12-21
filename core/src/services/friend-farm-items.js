'use strict';

const { createFeatureJournal, fingerprint, isInt } = require('./feature-journal');
const Long = require('long');
const { decimalOf } = require('./item-amounts');
const { day, nameOf, permission } = require('./pet-travel-access');
const { getBag, getBagItems } = require('./bag-reader');
const names = require('./friend-item-catalog.json');
const supported = id => isInt(id, 1) && Object.hasOwn(names, id);
const minute = 60000;
const defaults = { enabled: false, peer: '', itemId: 6011, limit: 1, reserve: 0 };
const valid = p => p && typeof p.enabled === 'boolean' && supported(p.itemId)
  && typeof p.peer === 'string' && ((!p.enabled && !p.peer) || /^[a-f0-9]{64}$/.test(p.peer))
  && isInt(p.limit, 1, 20) && isInt(p.reserve, 0, 999999);
// The item service also sends 0001-01-01 UTC (Unix seconds) for an
// undated stack. Keep its exact marker in the receipt, separate from 0.
const undated = '-62135596800';
function expiry(value) {
  if (value instanceof Long) value = value.toString();
  if (value === undated || value === -62135596800 || value === -62135596800n) return undated;
  return decimalOf(value);
}
const timed = batch => batch.expire !== '0' && batch.expire !== undated;
const amount = n => n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : String(n);
const validHold = held => held === null || (supported(held?.id)
  && (held.uid === undefined ? isInt(held.before, 1)
    : held.uid && decimalOf(held.uid) === held.uid && held.expire && expiry(held.expire) === held.expire
      && held.before && decimalOf(held.before) === held.before && held.before !== '0'));
const schema = {
  bindConnection: true,
  initial: () => ({ policy: defaults, held: null, day: '', spent: 0, next: 0, status: '' }),
  validate: r => valid(r.policy) && isInt(r.spent, 0, 20) && isInt(r.next) && typeof r.status === 'string'
    && (r.weeklyReset === undefined || isInt(r.weeklyReset))
    && typeof r.day === 'string' && validHold(r.held),
  active: r => r.policy.enabled,
};

function usableBatch(batch, now) {
  return batch && !batch.locked
    && (!timed(batch) || BigInt(batch.expire) > BigInt(Math.floor(now / 1000)));
}

function available(stock, now, useEarliestExpiry = false) {
  let count = 0n;
  let locked = 0n;
  let expired = 0n;
  let noDate = 0n;
  let selected;
  for (const batch of stock.batches.values()) {
    if (!batch || batch.count === '0') continue;
    const quantity = BigInt(batch.count);
    if (batch.locked) {
      locked += quantity;
      continue;
    }
    if (!usableBatch(batch, now)) {
      expired += quantity;
      continue;
    }
    if (batch.expire === undated) noDate += quantity;
    count += quantity;
    // 烟花的下一次自动放置可能晚于临期批次的有效期。永久批次留到最后。
    if (!selected || (useEarliestExpiry && timed(batch)
      && (!timed(selected) || BigInt(batch.expire) < BigInt(selected.expire)))) selected = batch;
  }
  return { count, selected, locked, expired, noDate };
}

const weekSeconds = 7 * 86400;

function currentWeek(start, end, now) {
  return isInt(start, 1) && isInt(end, 1) && isInt(end * 1000) && end - start === weekSeconds
    && start * 1000 <= now && now < end * 1000;
}

async function weeklyQuota(ctx, target, itemId) {
  const unavailable = { state: 'unavailable' };
  let reply;
  try {
    reply = await ctx.read('CheckIntimacyWeeklyLimit', { gid: target.gid, item_id: itemId });
  } catch {
    ctx.assertCurrent();
    return unavailable;
  }
  if (!reply || !Object.hasOwn(reply, 'period_end')) return unavailable;
  const end = Number(decimalOf(reply.period_end));
  const hasStart = Object.hasOwn(reply, 'period_start');
  // 部分回包只返回余额和结束时间。仅接受北京时间下周一零点，
  // 且必须有明确余额。显式下发的起点始终按原值校验。
  const monday = (4 * 24 - 8) * 3600; // Unix 纪元始于周四 00:00 UTC。
  if (!hasStart && (!Object.hasOwn(reply, 'remaining') || end % weekSeconds !== monday)) return unavailable;
  const start = hasStart ? Number(decimalOf(reply.period_start)) : end - weekSeconds;
  if (!currentWeek(start, end, ctx.now())) return unavailable;
  // 只有完整周期才允许 proto3 省略为零的余额。
  const value = Object.hasOwn(reply, 'remaining') ? decimalOf(reply.remaining) : '0';
  if (!value || !isInt(Number(value))) return unavailable;
  const remaining = Number(value);
  return { state: remaining ? 'available' : 'reached', remaining, resetsAt: end * 1000 };
}

function cappedWeek(ctx) {
  const end = ctx.record.weeklyReset / 1000;
  if (!currentWeek(end - weekSeconds, end, ctx.now())) return null;
  return { state: 'reached', remaining: 0, resetsAt: ctx.record.weeklyReset };
}

async function rpc(method, input) {
  if (method === 'Bag') return getBag();
  if (method === 'Friends') return require('./friend-land-analyzer').getFriendsList(true, { throwOnError: true });
  const { types } = require('../utils/proto');
  const send = require('./own-quiet-priority').wrapSend(require('../utils/network').sendMsgAsync);
  if (method === 'CheckIntimacyWeeklyLimit') {
    const { CheckIntimacyWeeklyLimitRequest: request, CheckIntimacyWeeklyLimitReply: reply } = types;
    const bytes = request.encode(request.create(input)).finish();
    const { body } = await send('gamepb.closefriendpb.CloseFriendService', method, bytes);
    return reply.decode(body);
  }
  if (method !== 'Use') throw new Error('未知的好友操作');
  const bytes = types.UseRequest.encode(types.UseRequest.create(input)).finish();
  const { body } = await send('gamepb.itempb.ItemService', 'Use', bytes);
  require('./warehouse').invalidatePanelBagCache();
  return types.UseReply.decode(body);
}

function createFriendItems(deps = {}) {
  const run = createFeatureJournal('friend-items', { rpc, ...deps });
  const guard = deps.permission || permission;
  const contacts = async ctx => {
    if (guard().quiet) return [];
    const rows = await ctx.read('Friends');
    const access = guard();
    if (access.quiet) return [];
    const peers = new Map();
    for (const row of rows) {
      const gid = decimalOf(row?.gid);
      if (!gid || gid === '0' || !access.allows(gid)) continue;
      peers.set(gid, { gid, key: fingerprint(['farm-item', ctx.owner, gid]), name: nameOf(row.name) });
    }
    return Array.from(peers.values());
  };
  const inventory = async ctx => {
    const bag = await ctx.read('Bag');
    if (!Array.isArray(bag?.item_bag?.items) && !Array.isArray(bag?.items)) throw new Error('背包读取不完整');
    const stock = new Map(Object.keys(names).map(id => [id, {
      batches: new Map(), total: 0n, incomplete: false, unknownTotal: false,
    }]));
    for (const item of getBagItems(bag)) {
      const id = decimalOf(item?.id);
      const entry = stock.get(id);
      if (!entry) continue;
      const { batches } = entry;
      const hasUid = Object.hasOwn(item, 'uid');
      const uid = decimalOf(hasUid ? item.uid : 0);
      const count = Object.hasOwn(item, 'count') ? decimalOf(item.count) : '';
      const expire = expiry(Object.hasOwn(item, 'expire_time') ? item.expire_time : 0);
      const locked = [item.is_locked, item.locked].some(value => value !== undefined && value !== false);
      if (count) entry.total += BigInt(count);
      else entry.unknownTotal = true;
      if (!uid || (uid === '0' && names[id].placement)) {
        entry.incomplete = true;
        continue;
      }
      // A repeated UID is ambiguous even when the two reported counts agree.
      if (batches.has(uid)) entry.unknownTotal = true;
      const batch = batches.has(uid) || !count || !expire ? null : { uid, hasUid, count, expire, locked };
      if (!batch) entry.incomplete = true;
      batches.set(uid, batch);
    }
    const r = ctx.record;
    const held = r.held;
    const batch = held && stock.get(String(held.id)).batches.get(held.uid);
    // 旧声明只记录道具总数，缺少批次凭据，不能用现在的可用总数结算。
    if (batch?.hasUid && batch.expire === held.expire && usableBatch(batch, ctx.now())
      && BigInt(held.before) - BigInt(batch.count) === 1n) {
      r.held = null;
      r.status = '已核对原批次数量减少，实际效果以游戏结算为准';
      r.revision++;
      ctx.save();
    }
    return stock;
  };
  const spent = ctx => ctx.record.day === day(ctx.now()) ? ctx.record.spent : 0;
  const panel = () => run(schema, async ctx => {
    const stock = await inventory(ctx);
    const friends = await contacts(ctx);
    const { policy, held, status } = ctx.record;
    const target = friends.find(f => f.key === policy.peer);
    const weekly = target && !held ? cappedWeek(ctx) || await weeklyQuota(ctx, target, policy.itemId) : null;
    const access = guard();
    const visible = access.quiet ? [] : friends.filter(f => access.allows(f.gid));
    return { revision: ctx.revision(), policy, status, pending: Boolean(held), quiet: access.quiet, spent: spent(ctx),
      weekly: visible.includes(target) ? weekly : null,
      items: [...stock].map(([id, entry]) => {
        const { count, locked, expired, noDate } = available(entry, ctx.now());
        const { name, intervalHours, placement } = names[id];
        return { id: Number(id), name, intervalHours, placement: Boolean(placement),
          stock: entry.unknownTotal ? null : amount(entry.total), count: amount(count), locked: amount(locked),
          expired: amount(expired), undated: amount(noDate), incomplete: entry.incomplete };
      }),
      friends: visible.map(({ key, name }) => ({ key, name })) };
  });
  const configure = request => run(schema, async ctx => {
    const p = request?.policy;
    if (!valid(p)) throw new Error('请检查好友、道具、每日上限和保留数量');
    if (p.enabled && (request.confirm !== true || !(await contacts(ctx)).some(f => f.key === p.peer)))
      throw new Error('请确认当前可用的指定好友与自动消耗上限');
    const { enabled, peer, itemId, limit, reserve } = p;
    if (peer !== ctx.record.policy.peer || itemId !== ctx.record.policy.itemId) delete ctx.record.weeklyReset;
    ctx.update(request, { enabled, peer, itemId, limit, reserve });
    return { message: enabled ? '已开启指定好友自动互动' : '已保存，自动互动关闭' };
  });
  async function use(ctx, request, automatic) {
    const r = ctx.record;
    const p = r.policy;
    const { itemId, peer } = automatic ? p : request || {};
    if (!automatic && (!supported(itemId) || request?.confirm !== true || request.revision !== ctx.revision()))
      throw new Error('请刷新并确认本次道具和目标好友');
    if (guard().quiet) throw new Error('好友静默时段，暂停互动');
    const previouslyHeld = r.held;
    const stock = await inventory(ctx);
    if (previouslyHeld) return { message: r.status };
    const entry = stock.get(String(itemId));
    if (available(entry, ctx.now()).count <= BigInt(p.reserve)) throw new Error('库存不足或已达保留数量');
    const target = (await contacts(ctx)).find(f => f.key === peer);
    const access = guard();
    if (!target || access.quiet || !access.allows(target.gid)) throw new Error('指定好友当前不可用');
    if (automatic) {
      const quota = await weeklyQuota(ctx, target, itemId);
      const current = guard();
      if (current.quiet || !current.allows(target.gid)) throw new Error('指定好友当前不可用');
      if (quota.state === 'reached') {
        r.weeklyReset = quota.resetsAt;
        ctx.save();
        return { message: '该好友本周亲密度已达上限，自动互动暂停至下周' };
      }
      if (quota.state !== 'available' || quota.resetsAt <= ctx.now())
        return { message: '未读到本周亲密度额度，本次未消耗道具' };
    }
    const now = ctx.now();
    const { name, intervalHours, placement } = names[itemId];
    const { count, selected: item } = available(entry, now, placement);
    if (!item || count <= BigInt(p.reserve)) throw new Error('库存不足或已达保留数量');
    if (automatic) {
      const today = day(now);
      r.spent = (r.day === today ? r.spent : 0) + 1;
      r.day = today;
    }
    r.revision++;
    r.held = { id: itemId, uid: item.uid, before: item.count, expire: item.expire };
    r.next = now + intervalHours * 60 * minute;
    r.status = `${name}回执待核对，原批次数量核实前暂停互动`;
    const { reply, unsent, rejected } = await ctx.write('Use', {
      item: { id: itemId, uid: item.uid, count: 1 }, target: { host_gid: target.gid, use_config_id: 0 },
    });
    const used = reply?.used_items;
    if (unsent || rejected) {
      if (automatic) r.spent--;
      r.held = null;
      r.status = unsent ? '本次互动未发送' : `互动被拒绝（${rejected}）`;
    } else if (Array.isArray(used) && used.length === 1 && decimalOf(used[0]?.id) === String(itemId)
      && decimalOf(used[0]?.count) === '1' && decimalOf(used[0]?.uid) === item.uid) {
      r.held = null;
      r.status = `${placement ? '已放置' : '已使用'}${name} × 1`;
    }
    ctx.save();
    if (!r.held && !unsent && !rejected) {
      try {
        require('../utils/utils').log('好友', r.status, { module: 'friend', event: 'friend_item_used', result: 'ok',
          source: automatic ? 'automatic' : 'manual', itemId, count: 1 });
      } catch { /* Logging cannot change the settled order. */ }
    }
    return { message: r.status };
  }
  let checkAt = 0;
  const tick = current => {
    const now = deps.now ? deps.now() : Date.now();
    if (now < checkAt) return null;
    checkAt = now + 5 * minute;
    return run(schema, async ctx => {
      const r = ctx.record;
      if (!r.policy.enabled || guard().quiet || ctx.now() < r.next || spent(ctx) >= r.policy.limit) return null;
      if (!r.held && cappedWeek(ctx)) return null;
      return use(ctx, null, true);
    }, current);
  };
  return { panel, configure, manual: request => run(schema, ctx => use(ctx, request, false)), tick };
}
module.exports = { createFriendItems, ...createFriendItems() };
