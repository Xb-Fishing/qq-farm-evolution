'use strict';

const { createFeatureJournal, isInt } = require('./feature-journal');
const { decimalOf } = require('./item-amounts');
const { getBagItems } = require('./bag-reader');

const minute = 60000;
const schema = {
  initial: () => ({ pending: {}, retryAt: {}, nextWrite: 0 }),
  validate: r => isInt(r.nextWrite) && r.pending && r.retryAt && !Array.isArray(r.pending)
    && !Array.isArray(r.retryAt) && typeof r.pending === 'object' && typeof r.retryAt === 'object'
    && Object.values(r.retryAt).every(n => isInt(n))
    && Object.values(r.pending).every(row => isInt(row?.id, 1) && isInt(row.before, 1)
      && isInt(row.count, 1, row.before) && decimalOf(row.uid) && isInt(row.at)),
};

function inventory(bag) {
  const items = getBagItems(bag);
  if (!Array.isArray(bag?.item_bag?.items) && !Array.isArray(bag?.items)) throw new Error('背包数据不完整');
  return items.map(item => {
    const uid = decimalOf(item.uid ?? 0);
    const count = Number(decimalOf(item.count) || NaN);
    const id = Number(decimalOf(item.id) || NaN);
    return { id, uid, count };
  });
}

function createRefill({ getBag, batchUseItems, eligible, capacity, notify, ...deps }) {
  const run = createFeatureJournal('fertilizer-refill', { ...deps,
    rpc: (method, input) => method === 'Bag' ? getBag() : batchUseItems([input]) });
  return () => run(schema, async ctx => {
    const { record: state } = ctx;
    if (state.nextWrite > ctx.now()) return 0;
    const items = inventory(await ctx.read('Bag'));
    const totals = new Map();
    for (const { id, count, uid } of items) {
      if (!eligible(id)) continue;
      const total = (totals.get(id) || 0) + count;
      if (!uid || !isInt(count) || !isInt(total)) throw new Error('化肥堆叠数量无效');
      totals.set(id, total);
    }

    // A new read may settle a declaration left by a disconnected worker.
    // Never infer a reward from stock alone or repeat a write on unchanged stock.
    const held = new Set(Object.keys(state.pending).map(Number));
    for (const id of held) {
      const row = state.pending[id];
      if ((totals.get(id) ?? 0) <= row.before - row.count) {
        delete state.pending[id];
        ctx.save();
        notify('已核对化肥库存减少，原操作不再重复提交');
      }
    }
    const now = ctx.now();
    for (const item of items) {
      const { id, uid } = item;
      if (!totals.has(id) || !item.count || held.has(id) || state.retryAt[id] > now) continue;
      const count = Math.min(item.count, capacity(id, items));
      if (!isInt(count, 1)) continue;
      state.pending[id] = { id, uid, before: totals.get(id), count, at: now };
      const { reply, rejected, unsent } = await ctx.write('BatchUse', { itemId: id, uid, count });
      if (unsent || rejected) {
        delete state.pending[id];
        state.retryAt[id] = ctx.now() + (unsent ? minute : 20 * minute);
        state.nextWrite = ctx.now() + (unsent ? minute : 2 * minute);
        ctx.save();
        notify(unsent ? '本次化肥填充未发送，稍后复查'
          : `化肥填充被拒绝（${rejected}），该道具 20 分钟后再核对`);
        return 0;
      }
      const used = reply?.used_items;
      const exact = used?.length === 1 && decimalOf(used[0]?.id) === String(id)
        && decimalOf(used[0]?.count) === String(count)
        && (decimalOf(used[0]?.uid ?? 0) === '0' || decimalOf(used[0].uid) === uid);
      if (exact) {
        delete state.pending[id];
        delete state.retryAt[id];
        ctx.save();
        return count;
      }
      state.nextWrite = ctx.now() + minute;
      ctx.save();
      notify('化肥使用回执不完整，自动复查背包和容器，核对前不重复使用该道具');
      return 0;
    }
    if (!held.size) notify(totals.size ? '化肥尚在冷却或容器余量不足' : '化肥查询完成：没有可使用的化肥道具');
    return 0;
  });
}
module.exports = { createRefill };
