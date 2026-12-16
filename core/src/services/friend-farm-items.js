'use strict';

const { createFeatureJournal, fingerprint, isInt } = require('./feature-journal');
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
const validHold = held => held === null || (supported(held?.id)
  && (held.uid === undefined ? isInt(held.before, 1)
    : held.uid && decimalOf(held.uid) === held.uid && held.expire && decimalOf(held.expire) === held.expire
      && held.before && decimalOf(held.before) === held.before && held.before !== '0'));
const schema = {
  bindConnection: true,
  initial: () => ({ policy: defaults, held: null, day: '', spent: 0, next: 0, status: '' }),
  validate: r => valid(r.policy) && isInt(r.spent, 0, 20) && isInt(r.next) && typeof r.status === 'string'
    && typeof r.day === 'string' && validHold(r.held),
  active: r => r.policy.enabled,
};

function usableBatch(batch, now) {
  return batch && !batch.locked
    && (batch.expire === '0' || BigInt(batch.expire) > BigInt(Math.floor(now / 1000)));
}

function available(batches, now, useEarliestExpiry = false) {
  let count = 0n;
  let selected;
  for (const batch of batches.values()) {
    if (!usableBatch(batch, now)) continue;
    count += BigInt(batch.count);
    if (batch.count === '0') continue;
    // 烟花的下一次自动放置可能晚于临期批次的有效期。永久批次留到最后。
    if (!selected || (useEarliestExpiry && batch.expire !== '0'
      && (selected.expire === '0' || BigInt(batch.expire) < BigInt(selected.expire)))) selected = batch;
  }
  return { count, selected };
}

async function rpc(method, input) {
  if (method === 'Bag') return getBag();
  if (method === 'Friends') return require('./friend-land-analyzer').getFriendsList(true, { throwOnError: true });
  if (method !== 'Use') throw new Error('未知的好友操作');
  const { types } = require('../utils/proto');
  const send = require('./own-quiet-priority').wrapSend(require('../utils/network').sendMsgAsync);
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
    const stock = new Map(Object.keys(names).map(id => [id, new Map()]));
    for (const item of getBagItems(bag)) {
      const id = decimalOf(item?.id);
      const batches = stock.get(id);
      if (!batches) continue;
      const hasUid = Object.hasOwn(item, 'uid');
      if (!hasUid && names[id].placement) continue;
      const uid = decimalOf(hasUid ? item.uid : 0);
      if (!uid || (uid === '0' && names[id].placement)) continue;
      const count = Object.hasOwn(item, 'count') ? decimalOf(item.count) : '';
      const expire = decimalOf(Object.hasOwn(item, 'expire_time') ? item.expire_time : 0);
      const locked = [item.is_locked, item.locked].some(value => value !== undefined && value !== false);
      const batch = batches.has(uid) || !count || !expire ? null : { uid, hasUid, count, expire, locked };
      batches.set(uid, batch);
    }
    const r = ctx.record;
    const held = r.held;
    const batch = held && stock.get(String(held.id)).get(held.uid);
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
    return { revision: ctx.revision(), policy, status, pending: Boolean(held), quiet: guard().quiet, spent: spent(ctx),
      items: [...stock].map(([id, batches]) => {
        const { count } = available(batches, ctx.now());
        const { name, intervalHours, placement } = names[id];
        return { id: Number(id), name, intervalHours, placement: Boolean(placement),
          count: count <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(count) : String(count) };
      }),
      friends: friends.map(({ key, name }) => ({ key, name })) };
  });
  const configure = request => run(schema, async ctx => {
    const p = request?.policy;
    if (!valid(p)) throw new Error('请检查好友、道具、每日上限和保留数量');
    if (p.enabled && (request.confirm !== true || !(await contacts(ctx)).some(f => f.key === p.peer)))
      throw new Error('请确认当前可用的指定好友与自动消耗上限');
    const { enabled, peer, itemId, limit, reserve } = p;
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
    const batches = stock.get(String(itemId));
    if (available(batches, ctx.now()).count <= BigInt(p.reserve)) throw new Error('库存不足或已达保留数量');
    const target = (await contacts(ctx)).find(f => f.key === peer);
    const access = guard();
    if (!target || access.quiet || !access.allows(target.gid)) throw new Error('指定好友当前不可用');
    const now = ctx.now();
    const { name, intervalHours, placement } = names[itemId];
    const { count, selected: item } = available(batches, now, placement);
    if (!item || count <= BigInt(p.reserve)) throw new Error('库存不足或已达保留数量');
    if (automatic) {
      const today = day(now);
      r.spent = (r.day === today ? r.spent : 0) + 1;
      r.day = today;
    }
    r.revision++;
    r.held = { id: itemId, uid: item.uid, before: item.count, expire: item.expire };
    r.next = now + intervalHours * 60 * minute;
    r.status = name + '回执待核对，原批次数量核实前暂停互动';
    const { reply, unsent, rejected } = await ctx.write('Use', {
      item: { id: itemId, uid: item.uid, count: 1 }, target: { host_gid: target.gid, use_config_id: 0 },
    });
    const used = reply?.used_items;
    if (unsent || rejected) {
      if (automatic) r.spent--;
      r.held = null;
      r.status = unsent ? '本次互动未发送' : '互动被拒绝（' + rejected + '）';
    } else if (Array.isArray(used) && used.length === 1 && decimalOf(used[0]?.id) === String(itemId)
      && decimalOf(used[0]?.count) === '1' && decimalOf(used[0]?.uid) === item.uid) {
      r.held = null;
      r.status = (placement ? '已放置' : '已使用') + name + ' × 1';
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
      if (guard().quiet || ctx.now() < r.next || spent(ctx) >= r.policy.limit) return null;
      return use(ctx, null, true);
    }, current);
  };
  return { panel, configure, manual: request => run(schema, ctx => use(ctx, request, false)), tick };
}
module.exports = { createFriendItems, ...createFriendItems() };
