'use strict';

const { createFeatureJournal, isInt } = require('./feature-journal');
const { decimalOf } = require('./item-amounts');
const { getBagItems } = require('./bag-reader');

const ITEM_ID = 101619;
const minute = 60000;
const schema = {
  initial: () => ({ pending: null, nextAt: 0 }),
  validate: r => isInt(r.nextAt) && (r.pending === null
    || (isInt(r.pending?.before, 1) && decimalOf(r.pending.uid) === r.pending.uid && !!r.pending.uid)),
  active: () => true,
};

function inventory(bag) {
  if (!Array.isArray(bag?.item_bag?.items) && !Array.isArray(bag?.items)) throw new Error('背包数据不完整');
  let total = 0;
  let uid;
  for (const item of getBagItems(bag)) {
    if (decimalOf(item?.id) !== String(ITEM_ID)) continue;
    const count = Number(decimalOf(item.count) || NaN);
    const key = decimalOf(item.uid ?? 0);
    if (!key || !isInt(count) || !isInt(total + count)) throw new Error('礼包库存无效');
    if (count > 0) uid ??= key;
    total += count;
  }
  return { total, uid };
}

function createGiftOpener({ getBag, useItem, report, ...deps }) {
  const run = createFeatureJournal('gold-bean-gift', { ...deps,
    rpc: (method, uid) => method === 'Bag' ? getBag() : useItem(ITEM_ID, 1, uid) });
  return async current => {
    if (!current()) return;
    await run(schema, async ({ read, write, record, save, now }) => {
      if (record.nextAt > now()) return;
      record.nextAt = now() + minute;
      save();
      const { total, uid } = inventory(await read('Bag'));
      if (record.pending) {
        // A stock decrease resolves the hold, but does not prove a reward.
        if (total < record.pending.before) {
          record.pending = null;
          save();
          report('已核对金豆豆藏品礼包库存减少，本轮不重复开启', 'checked');
        }
        return;
      }
      if (!total) return;
      record.pending = { before: total, uid };
      const { reply, rejected, unsent } = await write('Use', uid);
      const used = reply?.used_items;
      const exact = used?.length === 1 && decimalOf(used[0]?.id) === String(ITEM_ID)
        && decimalOf(used[0]?.count) === '1' && ['0', uid].includes(decimalOf(used[0]?.uid ?? 0));
      if (!exact && !unsent && !rejected) {
        report('金豆豆藏品礼包回执不完整，核对库存前暂停开启', 'pending');
        return;
      }
      record.pending = null;
      record.nextAt = now() + (exact ? 10000 : rejected ? 20 * minute : minute);
      save();
      if (exact) report('自动打开金豆豆藏品礼包 × 1', 'ok');
      else if (rejected) report('金豆豆藏品礼包开启被拒，20 分钟后再检查', 'rejected');
    }, current);
  };
}

const tick = createGiftOpener({
  getBag: () => require('./bag-reader').getBag(),
  useItem: (_id, _count, uid) => require('./warehouse').useGoldBeanGift(uid),
  report: (message, result) => require('../utils/utils').log('仓库', message, {
    module: 'warehouse', event: 'gold_bean_gift_open', result, count: result === 'ok' ? 1 : 0,
  }),
});

module.exports = { ITEM_ID, createGiftOpener, tick };
