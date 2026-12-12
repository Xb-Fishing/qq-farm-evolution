const Long = require('long');
const { randomUUID } = require('node:crypto');
const { Root } = require('protobufjs');
const path = require('node:path');
const tradeRoot = new Root().loadSync(path.join(__dirname, 'sweet-potato-trade.proto'), { keepCase: true });
const { getUserState, sendMsgAsync } = require('../../../src/utils/network');
const { log, sleep } = require('../../../src/utils/utils');
const { getBag, getBagItems, invalidatePanelBagCache } = require('../../../src/services/warehouse');
const { strictBudgetRejection, strictServerBusinessError } = require('../../../src/services/operation-error-meta');
const { getSweetPotatoPlots, performSweetPotatoPlotAction } = require('./sweet-potato-plots');

const ACTIVITY_ID = 2026111708;
const FRIEND_SHOP_BATCH_SIZE = 8;
const FRIEND_QUOTE_TIMEOUT_MS = 5000;
const FRIEND_QUOTE_SPACING_MS = 250;
const COMPARISON_CONTEXT_MS = 2 * 60_000;
const COMPARISON_IDLE_MS = 15 * 60_000;
const COMPARISON_BUDGET_DELAY_MS = 60_000;
const COMPARISON_BATCH_DEADLINE_MS = 60_000;
const COMPARISON_DEADLINE_CODE = 'SWEET_POTATO_COMPARISON_DEADLINE';
const EXPIRED_SHOP_REF = 1034184;
const SEED_ID = 20307;
const POTATO_ID = 1032;
const COIN_ID = 1033;
// The catalogue response supplies slot and price. A changed price needs fresh item evidence.
const REWARDS = new Map([
  [1, [1000000, 204013, '七彩花弦']],
  [2, [60000, 101627, '福气金豆礼包']],
  [3, [40000, 40522, '金币果']],
  [4, [40000, 40523, '经验蘑菇']],
  [5, [8500, 80011, '有机化肥（1小时）']],
  [6, [28000, 101620, '南瓜种子礼包']],
  [7, [28000, 101621, '荷风种子礼包']],
  [8, [28000, 101622, '千星种子礼包']],
  [9, [35000, 101623, '萌宠种子礼包']],
  [10, [7000, 80001, '化肥（1小时）']],
]);
const COMMANDS = Object.freeze({
  seeds: 91,
  quote: 92,
  sale: 93,
  records: 95,
  exchange: 96,
  catalog: 97,
  share: 98,
  dividend: 99,
});

let pendingOperation = false;
let shopComparison = null;
let comparingShops = false;

function quantity(value) {
  if (typeof value !== 'number' && typeof value !== 'string' && !Long.isLong(value)) return null;
  const text = value.toString();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : null;
}

function positive(value, message) {
  const number = quantity(value);
  if (!(number > 0)) throw new Error(message);
  return number;
}

function tradeType(name) {
  return tradeRoot.lookupType(`gamepb.activitypb.sweetpotato.${name}`);
}

async function operate(action, args, checkConnection, onDispatch = () => {}, timeout) {
  checkConnection();
  if (require('./activity').sweetPotatoOutsideWindow()) throw new Error('以薯换福活动已结束或尚未开放');
  const command = COMMANDS[action];
  const request = tradeType('TradeRequest');
  const body = request.encode(request.create({ id: ACTIVITY_ID, command, [action]: args })).finish();
  onDispatch();
  const reply = await sendMsgAsync('gamepb.activitypb.ActivityService', 'Operate', body, timeout);
  checkConnection();
  const parsed = tradeType('TradeReply').decode(reply.body);
  if ((Object.hasOwn(parsed, 'id') && quantity(parsed.id) !== ACTIVITY_ID)
    || (Object.hasOwn(parsed, 'command') && parsed.command !== command)) {
    throw new Error('活动回执与本次操作不符，请刷新活动状态');
  }
  return parsed[action];
}

async function requireActivity(checkConnection, requestTimeout) {
  const { getSweetPotatoActivity } = require('./activity');
  const activity = await getSweetPotatoActivity(() => { checkConnection(); return true; }, requestTimeout);
  checkConnection();
  if (activity?.available !== true) throw new Error('当前账号的活动状态不可用');
  return activity.personal;
}

function shopReference(value) {
  const activityId = quantity(value?.activityId);
  const gid = quantity(value?.gid);
  const shareKey = value?.shareKey;
  // Preserve the server's opaque key. The byte limit bounds panel input.
  if (activityId !== ACTIVITY_ID || !(gid > 0)
    || typeof shareKey !== 'string' || !shareKey.trim() || Buffer.byteLength(shareKey) > 256) {
    throw new Error('铺子分享码无效，请使用本期活动分享码');
  }
  return { activityId, gid, shareKey };
}

function shopParameters({ gid, reference }) {
  if (!reference) return { shop: gid };
  return { shop: gid, shop_ref: { activity_id: reference.activityId, gid, share_key: reference.shareKey } };
}

async function currentFriendRoster(checkConnection, requestTimeout) {
  checkConnection();
  const { getAllFriends } = require('../../../src/services/friend-api');
  let partial = false;
  const roster = await getAllFriends(false, (read) => { partial = read.partial === true; }, requestTimeout);
  checkConnection();
  if (!Array.isArray(roster?.game_friends)) throw new Error('当前好友列表不可用，请稍后重试');
  return { gids: new Set(roster.game_friends.map(row => quantity(row.gid))), partial };
}

async function shopTarget(value, supplied, checkConnection) {
  const own = positive(getUserState()?.gid, '当前账号尚未进入农场');
  const reference = supplied === undefined || supplied === null ? null : shopReference(supplied);
  const gid = value === undefined || value === null || value === '' ? reference?.gid ?? own : positive(value, '好友编号无效');
  if (reference && reference.gid !== gid) throw new Error('分享码与所选铺主不符');
  if (gid === own) return { gid };
  if (!(await currentFriendRoster(checkConnection)).gids.has(gid)) {
    throw new Error('请从当前账号的好友列表选择铺子');
  }
  if (!reference) throw new Error('查询好友铺子需要该好友的活动分享码');
  return { gid, reference };
}

async function quote(shop, checkConnection, timeout = shop.reference ? FRIEND_QUOTE_TIMEOUT_MS : undefined) {
  const data = await operate('quote', shopParameters(shop), checkConnection, undefined,
    timeout);
  if (!data?.price || quantity(data.price.shop?.owner) !== shop.gid) {
    throw Object.assign(new Error('该铺子暂无可核实的行情'), { code: 'SWEET_POTATO_QUOTE_OWNER' });
  }
  const base = positive(data.price.base, '该铺子未下发有效的基础价格');
  const bonus = Object.hasOwn(data.price, 'bonus') ? quantity(data.price.bonus) : 0;
  if (bonus === null || !Number.isSafeInteger(base + bonus)) throw new Error('该铺子未下发有效的加成价格');
  return {
    shop: shop.gid, name: data.price.shop.name || '',
    unitPrice: base + bonus,
    remaining: Object.hasOwn(data.price, 'remaining') ? quantity(data.price.remaining) : null,
    acceptsSales: Object.hasOwn(data, 'accepts_sales') ? data.accepts_sales === true : null,
  };
}

async function compareShops({ references, comparisonId, more }, checkConnection) {
  if (!Array.isArray(references) || references.length < 1 || references.length > FRIEND_SHOP_BATCH_SIZE) {
    throw new Error(`每批可比较 1 到 ${FRIEND_SHOP_BATCH_SIZE} 个好友铺子`);
  }
  checkConnection();
  const own = positive(getUserState()?.gid, '当前账号尚未进入农场');
  const refs = new Map(references.map((value) => {
    const ref = shopReference(value);
    return [JSON.stringify([ref.gid, ref.shareKey]), ref];
  }));
  if (comparingShops) throw new Error('当前账号正在比价，请等待这一批结束');
  const startedAt = Date.now();
  const context = comparisonId === undefined
    ? { id: randomUUID(), own, checkConnection, loadedAt: 0, roster: null, stock: null }
    : shopComparison;
  if (!context || (comparisonId !== undefined && (context.id !== comparisonId || context.own !== own
    || startedAt - context.lastBatchAt >= COMPARISON_IDLE_MS))) {
    throw new Error('比价已过期，请重新开始');
  }
  if (comparisonId === undefined) shopComparison = null;
  const check = () => {
    checkConnection();
    context.checkConnection();
    if (require('./activity').sweetPotatoOutsideWindow()) throw new Error('以薯换福活动已结束或尚未开放');
  };
  const remaining = (maximum = 20_000) => {
    check();
    const time = startedAt + COMPARISON_BATCH_DEADLINE_MS - Date.now();
    if (time <= 0) throw Object.assign(new Error('本批比价读取时间已到，请继续比价'), { code: COMPARISON_DEADLINE_CODE });
    return Math.min(maximum, time);
  };
  const result = { quotes: [], skipped: [], interrupted: false, requested: refs.size, stock: null };
  comparingShops = true;
  try {
    check();
    try {
      if (!context.roster || startedAt - context.loadedAt >= COMPARISON_CONTEXT_MS) {
        await requireActivity(check, remaining);
        context.roster = await currentFriendRoster(check, remaining);
        context.loadedAt = Date.now();
        context.stock = null;
      }
      for (const reference of refs.values()) {
        check();
        if (reference.gid === own || !context.roster.gids.has(reference.gid)) {
          const reason = reference.gid !== own && context.roster.partial ? 'roster_unavailable' : 'not_friend';
          result.skipped.push({ shop: reference.gid, reason });
          continue;
        }
        const wait = (context.nextQuoteAt || 0) - Date.now();
        if (wait > 0) await sleep(wait);
        try {
          const value = await quote({ gid: reference.gid, reference }, check, remaining(FRIEND_QUOTE_TIMEOUT_MS));
          if (value.acceptsSales === true && value.remaining > 0) result.quotes.push({ ...value, reference });
          else result.skipped.push({ shop: reference.gid, reason: 'not_buying' });
        } catch (error) {
          check();
          const server = strictServerBusinessError(error);
          if (server?.code === EXPIRED_SHOP_REF) result.skipped.push({ shop: reference.gid, reason: 'expired' });
          else if (error?.code === 'SWEET_POTATO_QUOTE_OWNER') result.skipped.push({ shop: reference.gid, reason: 'unavailable' });
          else throw error;
        } finally {
          context.nextQuoteAt = Date.now() + FRIEND_QUOTE_SPACING_MS;
        }
      }
    } catch (error) {
      check();
      const budget = strictBudgetRejection(error);
      if (!context.roster && !budget && error?.code !== COMPARISON_DEADLINE_CODE) throw error;
      result.interrupted = true;
      if (budget) result.retryAfterMs = COMPARISON_BUDGET_DELAY_MS;
    }
    result.quotes.sort((a, b) => b.unitPrice - a.unitPrice || b.remaining - a.remaining || a.shop - b.shop);
    if (result.quotes.length) context.hasQuote = true;
    if (!context.stock && context.hasQuote && !result.interrupted) {
      try { context.stock = await stock(check, undefined, remaining()); }
      catch { check(); }
    }
    check();
    result.stock = context.stock;
    if (more === true || result.interrupted) {
      context.lastBatchAt = Date.now();
      shopComparison = context;
      result.comparisonId = context.id;
    } else shopComparison = null;
    return result;
  } finally {
    comparingShops = false;
  }
}

async function catalog(checkConnection) {
  const data = await operate('catalog', {}, checkConnection);
  if (!data) throw new Error('未收到活动兑换目录');
  return (data.rows || []).flatMap(row => {
    const index = quantity(row.index);
    const unitPrice = quantity(row.unit_price);
    if (!(index > 0 && unitPrice > 0)) return [];
    const reward = REWARDS.get(index);
    const identified = reward?.[0] === unitPrice;
    return [{
      index,
      unitPrice,
      itemId: identified ? reward[1] : null,
      name: identified ? reward[2] : '',
      state: Object.hasOwn(row, 'state') ? quantity(row.state) : null,
      limit: Object.hasOwn(row, 'limit') ? quantity(row.limit) : null,
    }];
  });
}

async function stock(checkConnection, selectedItemId, timeout) {
  checkConnection();
  const items = getBagItems(await getBag(timeout));
  checkConnection();
  const totals = { seeds: 0, potatoes: 0, coins: 0, ...(selectedItemId && { selected: 0 }) };
  for (const row of items) {
    const id = quantity(row.id);
    const count = quantity(row.count);
    if (count === null) continue;
    if (id === SEED_ID) totals.seeds += count;
    if (id === POTATO_ID) totals.potatoes += count;
    if (id === COIN_ID) totals.coins += count;
    if (selectedItemId && id === selectedItemId) totals.selected += count;
  }
  return totals;
}

function confirmedGrant(reward, expectedId) {
  const itemId = positive(reward?.item_id, '活动回执缺少奖励道具');
  const count = positive(reward?.count, '活动回执缺少奖励数量');
  if (expectedId && itemId !== expectedId) throw new Error('奖励与预期不符，请核对背包');
  return { itemId, count };
}

async function mutate(action, input, checkConnection, onDispatch) {
  if (action === 'share-shop' && input.confirmed !== true) throw new Error('请确认生成本次店铺分享码');
  if (pendingOperation) throw new Error('上一次活动操作正在确认，请稍等');
  pendingOperation = true;
  try {
    const activity = await requireActivity(checkConnection);
    if (action === 'plantCrop' || action === 'harvestCrop') {
      return performSweetPotatoPlotAction(action, quantity(input.landId), checkConnection, onDispatch);
    }
    if (action === 'seeds') {
      if (activity.seedsClaimed !== false) throw new Error('种子已领取或资格暂未确认');
      return confirmedGrant((await operate('seeds', {}, checkConnection, onDispatch))?.grant, SEED_ID);
    }
    if (action === 'dividend') {
      const amount = positive(activity.pendingDividend, '当前没有可确认的待领分红');
      const result = await operate('dividend', {}, checkConnection, onDispatch);
      if (quantity(result?.amount) !== amount) throw new Error('分红回执待核对，请刷新活动状态');
      return { amount, balance: quantity(result.balance) };
    }
    if (action === 'share-shop') {
      const own = positive(getUserState()?.gid, '当前账号尚未进入农场');
      const { guardSweetPotatoShopShare } = require('./sweet-potato-automation');
      return await guardSweetPotatoShopShare(own, activity?.shared, async declare => {
        const reply = await operate('share', {}, checkConnection, declare);
        const row = reply?.shop?.shop_ref;
        const reference = shopReference({ activityId: row?.activity_id, gid: row?.gid, shareKey: row?.share_key });
        if (quantity(reply.shop.owner) !== own || reference.gid !== own) throw new Error('分享回执与当前账号不符，请核对活动状态');
        return { reference, grant: reply.grant ? confirmedGrant(reply.grant) : null };
      });
    }
    const count = positive(input.count, '请输入有效的操作数量');
    const price = positive(input.unitPrice, '请刷新价格后重新确认');
    const total = count * price;
    if (!Number.isSafeInteger(total)) throw new Error('本次操作金额超出范围');
    const items = await stock(checkConnection);
    if (action === 'sale') {
      const shop = await shopTarget(input.shop, input.reference, checkConnection);
      const fresh = await quote(shop, checkConnection);
      if (items.potatoes !== quantity(input.potatoes) || items.potatoes < count) throw new Error('蜜薯库存已变化，请刷新');
      if (fresh.unitPrice !== price || fresh.acceptsSales !== true || fresh.remaining === null || fresh.remaining < count)
        throw new Error('铺子价格或收购额度已变化，请查询后重新确认');
      const result = await operate('sale', { ...shopParameters(shop), count }, checkConnection, onDispatch);
      if (quantity(result?.count) !== count || quantity(result.unit_price) !== price || quantity(result.proceeds) !== total)
        throw new Error('售卖回执待核对，请刷新铺价和背包');
      return { count, proceeds: total, balance: quantity(result.balance) };
    }
    const index = positive(input.index, '请选择有效的兑换档位');
    const goods = (await catalog(checkConnection)).find(row => row.index === index);
    if (items.coins !== quantity(input.coins) || items.coins < total) throw new Error('福气币余额已变化，请刷新');
    if (!goods?.itemId || goods.unitPrice !== price || goods.limit === null || goods.limit < count)
      throw new Error('兑换价格或余量已变化，请重新确认');
    const result = await operate('exchange', { index, count }, checkConnection, onDispatch);
    if (quantity(result?.unit_price) !== price) throw new Error('兑换回执待核对，请刷新目录和背包');
    const reward = confirmedGrant(result.grant, goods.itemId);
    return { reward, cost: total, balance: quantity(result.balance) };
  } finally {
    invalidatePanelBagCache();
    pendingOperation = false;
  }
}

async function runSweetPotatoTrade(action, input = {}, isCurrent = () => true, onDispatch) {
  const checkConnection = () => {
    if (!isCurrent()) throw new Error('账号连接已变化，请核对活动状态');
  };
  if (['seeds', 'sale', 'exchange', 'dividend', 'plantCrop', 'harvestCrop', 'share-shop'].includes(action)) {
    const result = await mutate(action, input, checkConnection, onDispatch);
    log('活动', `以薯换福已确认：${{ seeds: '领取红薯种子', sale: '出售蜜薯', exchange: '兑换奖励',
      dividend: '领取分红', plantCrop: '种植红薯', harvestCrop: '收获红薯', 'share-shop': '生成店铺分享码' }[action]}`, {
      module: 'activity', event: 'sweet_potato_action', action, result: 'ok', automatic: typeof onDispatch === 'function',
      ...(result.count !== undefined && { count: result.count }),
      ...(result.proceeds !== undefined && { proceeds: result.proceeds }),
      ...(result.cost !== undefined && { cost: result.cost }),
      ...(result.amount !== undefined && { amount: result.amount }),
      ...(result.landId !== undefined && { landId: result.landId }),
    });
    return result;
  }
  if (action === 'compare-shops') return compareShops(input, checkConnection);
  await requireActivity(checkConnection);
  if (action === 'plots') return getSweetPotatoPlots(checkConnection);
  if (action === 'stock') return { stock: await stock(checkConnection) };
  if (action === 'quote') return { quote: await quote(await shopTarget(input.shop, input.reference, checkConnection), checkConnection), stock: await stock(checkConnection) };
  if (action === 'catalog') return { catalog: await catalog(checkConnection), stock: await stock(checkConnection) };
  if (action === 'records') {
    const data = await operate('records', {}, checkConnection);
    return (data?.rows || []).map(row => ({
      seller: row.seller || '',
      at: quantity(row.time),
      count: quantity(row.count),
      proceeds: quantity(row.proceeds),
      dividend: quantity(row.dividend),
    }));
  }
  throw new Error('无效的活动操作');
}

module.exports = {
  getOwnSweetPotatoQuote: async check => quote(await shopTarget(undefined, undefined, check), check),
  getSweetPotatoCatalog: catalog,
  getSweetPotatoInventory: stock,
  getSweetPotatoRewardId: index => REWARDS.get(index)?.[1] || null,
  runSweetPotatoTrade: require('../../../src/services/business-state').wrapBusinessFunction(
    'services/sweet-potato-trade.js:runSweetPotatoTrade',
    runSweetPotatoTrade,
  ),
};
