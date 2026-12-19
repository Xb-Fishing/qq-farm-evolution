'use strict';

// 北京时间 12 月 18 日 14:00 至 20 日结束。只读取列表中实际出现的本期入口。
const ROOT = 2026121600;
const SHOP = 2026121602;
const START = 1797573600;
const END = 1797782399;
const TICKET = 1050;
const products = new Map([
  [80013, ['有机化肥', 8]], [80033, ['有机罐头', 8]], [80003, ['化肥', 8]],
  [80023, ['罐头', 8]], [80001, ['化肥', 1]],
]);

function inSeason(now = Date.now()) {
  return now >= START * 1000 && now < (END + 1) * 1000;
}

function matches(node, id, type) {
  return node?.id === id && node.parentId === (id === ROOT ? 0 : ROOT)
    && node.type === type && node.title === '邀友兑好礼' && node.visible === true
    && node.startTime === START && node.endTime === END;
}

// 商品的 status 值不是个人限额或兑换权限。不要沿用旧活动的化肥限购推断。
function quoteOnly(row) {
  if (!row) return null;
  return {
    ...row, statusLabel: '商品报价', isRepeatable: null, exchangeLimit: null, ownedBlocksExchange: null,
    currencyName: row.currencyId === TICKET ? '活动兑换券' : row.currencyName,
    itemTypeLabel: products.has(row.itemId) ? '道具' : row.itemTypeLabel,
  };
}

function offers(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const rows = [];
  for (const item of items) {
    if (!Number.isSafeInteger(item?.id) || item.id <= 0 || seen.has(item.id)) return [];
    seen.add(item.id);
    const product = products.get(item.itemId);
    if (!product || item.currencyId !== TICKET || !Number.isSafeInteger(item.price) || item.price <= 0
      || !Number.isSafeInteger(item.itemCount) || item.itemCount <= 0) continue;
    const [name, hours] = product;
    if (item.name !== name + '(' + hours + '小时)' || !Number.isSafeInteger(item.itemCount * hours)) continue;
    const image = typeof item.image === 'string' && item.image.startsWith('/game-config/seed_images_named/' + item.itemId + '_')
      && /^\/game-config\/seed_images_named\/[a-zA-Z0-9_]+\.png$/.test(item.image) ? item.image : '';
    rows.push({ id: item.id, itemId: item.itemId, image, name, hours, count: item.itemCount,
      tickets: item.price, totalHours: item.itemCount * hours });
  }
  return rows;
}

// 只描述背包所见，余额无法反推邀请人数、加赠进度、实物余量或可兑换次数。
function ticketBalance(bag) {
  if (!Array.isArray(bag?.originalItems) || !bag.originalItems.length
    || !Array.isArray(bag.items) || !bag.items.length) return null;
  const seen = new Set();
  let total = 0n;
  for (const row of bag.originalItems) {
    if (!Number.isSafeInteger(row?.id) || row.id <= 0) return null;
    if (row.id !== TICKET) continue;
    if (!/^[1-9]\d{0,19}$/.test(row.countDec) || !/^(0|[1-9]\d{0,19})$/.test(row.uidDec)) return null;
    if (row.uidDec !== '0' && seen.has(row.uidDec)) return null;
    seen.add(row.uidDec);
    total += BigInt(row.countDec);
  }
  const merged = bag.items.filter(row => row?.id === TICKET);
  if (total === 0n && !merged.length) return '0';
  return merged.length === 1 && merged[0].countDec === String(total) ? String(total) : null;
}

function currentRules(node) {
  const lines = node?.payload?.tips?.txt;
  if (node?.payload?.uid !== 'FriendRecallUI' || !Array.isArray(lines)) return false;
  return lines.includes('每邀请1位好友得1张券，累计邀请满3/6位好友，额外得+1/2张活动兑换券。')
    && lines.some(line => typeof line === 'string' && line.includes('邀请好友（新用户与回流均计）得「活动兑换券」'))
    && lines.some(line => typeof line === 'string' && line.includes('每件实物商品活动内每人限兑1次'))
    && lines.some(line => typeof line === 'string' && line.includes('「活动兑换券」随活动结束当日失效；「实物兑换券」将于活动结束7天后失效'));
}

async function readInviteGifts(provider, account, check) {
  const hidden = { available: false };
  if (!inSeason()) return hidden;
  const list = await provider.getActivityDiscoveryList(account);
  check();
  if (!Array.isArray(list)) throw new Error('活动列表读取失败');
  const roots = list.filter(item => item?.id === ROOT);
  if (!inSeason() || roots.length !== 1 || !matches(roots[0], ROOT, 1)) return hidden;
  const group = await provider.getActivityGroupSnapshot(account, ROOT, '');
  check();
  if (!inSeason() || !matches(group, ROOT, 1) || !Array.isArray(group.children)) return hidden;
  function child(id, type) {
    const found = group.children.filter(node => node?.id === id);
    return found.length === 1 && matches(found[0], id, type) ? found[0] : null;
  }
  const rules = child(2026121601, 34);
  if (!currentRules(rules)) return hidden;
  const items = offers(child(SHOP, 3)?.details?.exchangeShop?.items);
  const physical = Boolean(child(2026121603, 35));
  let balance = null;
  try { balance = ticketBalance(await provider.getBag(account)); }
  catch { /* 背包失败保留已确认的活动规则和报价。 */ }
  check();
  if (!inSeason()) return hidden;
  return { available: true, endTime: END, observedAt: Date.now(), balance, items, physical };
}

module.exports = { ROOT, SHOP, inSeason, quoteOnly, readInviteGifts };
