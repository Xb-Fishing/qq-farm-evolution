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
const schema = {
  bindConnection: true,
  initial: () => ({ policy: defaults, held: null, day: '', spent: 0, next: 0, status: '' }),
  validate: r => valid(r.policy) && isInt(r.spent, 0, 20) && isInt(r.next) && typeof r.status === 'string'
    && typeof r.day === 'string' && (r.held === null || (supported(r.held?.id) && isInt(r.held.before, 1))),
  active: r => r.policy.enabled,
};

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
      const gid = decimalOf(row.gid);
      if (!gid || gid === '0' || !access.allows(gid)) continue;
      peers.set(gid, { gid, key: fingerprint(['farm-item', ctx.owner, gid]), name: nameOf(row.name) });
    }
    return Array.from(peers.values());
  };
  const inventory = async ctx => {
    const bag = await ctx.read('Bag');
    if (!Array.isArray(bag?.item_bag?.items) && !Array.isArray(bag?.items)) throw new Error('背包读取不完整');
    const stock = Object.keys(names).map(id => ({ id: Number(id), name: names[id].name, count: 0, uid: '' }));
    for (const item of getBagItems(bag)) {
      const row = stock.find(s => String(s.id) === decimalOf(item.id));
      if (!row) continue;
      const count = Number(decimalOf(item.count) || NaN);
      const uid = decimalOf(item.uid ?? 0);
      if (!isInt(count) || !isInt(row.count + count) || !uid) throw new Error('无法核实互动道具数量');
      if (count && !row.uid) row.uid = uid;
      row.count += count;
    }
    const r = ctx.record;
    if (r.held && stock.find(s => s.id === r.held.id).count < r.held.before) {
      r.held = null;
      r.status = '已核对库存减少，未重复使用。实际效果以游戏为准';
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
      items: stock.map(({ id, name, count }) => ({ id, name, count })),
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
    const item = stock.find(s => s.id === itemId);
    if (item.count <= p.reserve) throw new Error('库存不足或已达保留数量');
    const target = (await contacts(ctx)).find(f => f.key === peer);
    const access = guard();
    if (!target || access.quiet || !access.allows(target.gid)) throw new Error('指定好友当前不可用');
    const today = day(ctx.now());
    if (automatic) {
      r.spent = spent(ctx) + 1;
      r.day = today;
    }
    r.revision++;
    r.held = { id: itemId, before: item.count };
    r.next = ctx.now() + names[itemId].intervalHours * 60 * minute;
    r.status = item.name + '回执待核对，库存减少前暂停互动';
    const { reply, unsent, rejected } = await ctx.write('Use', {
      item: { id: itemId, uid: item.uid, count: 1 }, target: { host_gid: target.gid, use_config_id: 0 },
    });
    const used = reply?.used_items;
    const uid = decimalOf(used?.[0]?.uid ?? 0);
    if (unsent || rejected) {
      if (automatic) r.spent--;
      r.held = null;
      r.status = unsent ? '本次互动未发送' : '互动被拒绝（' + rejected + '）';
    } else if (used?.length === 1 && decimalOf(used[0]?.id) === String(itemId)
      && decimalOf(used[0]?.count) === '1' && (uid === '0' || uid === item.uid)) {
      r.held = null;
      r.status = '已使用' + item.name + ' × 1';
    }
    ctx.save();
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
