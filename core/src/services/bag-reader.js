'use strict';

// Live inventory for planting, activity eligibility and trading. Consumers do
// not import one another, and no presentation cache can answer these reads.
const { wrapSend } = require('./own-quiet-priority');

function getBagItems(reply) {
  if (reply && reply.item_bag && reply.item_bag.items && reply.item_bag.items.length) {
    return reply.item_bag.items;
  }
  return reply && reply.items ? reply.items : [];
}

// 观察既有 field 100 的结构；没有经过 schema 核实的文字不能自动变成种子。
const { inspectBagItemShows } = require('./bag-item-evidence');
const bagShowStates = new Map();

function observeUnknownBagItems(rawBody, reply) {
  const { getItemById } = require('../config/gameConfig');
  const { toNum, log } = require('../utils/utils');
  const unknownIds = new Set(getBagItems(reply)
    .map(item => toNum(item.id)).filter(id => id > 0 && !getItemById(id)));
  const observations = inspectBagItemShows(rawBody, unknownIds);
  for (const [id, evidence] of observations) {
    const signature = JSON.stringify(evidence);
    if (bagShowStates.get(id) === signature) continue;
    if (bagShowStates.size >= 200 && !bagShowStates.has(id)) continue;
    bagShowStates.set(id, signature);
    log('仓库', `背包物品 ${id} 展示字段观察: ${evidence.state}`, {
      module: 'warehouse', event: 'bag_item_show_evidence', itemId: id,
      result: evidence.state, showBytes: evidence.showBytes, fields: evidence.fields,
    });
  }
}

// Keep a display observation separate from the host's earnings baseline.
// A new socket, login, player or wallet notification invalidates it.
const observations = new Map();
let sequence = 0;
// Supersede pending reads as well as cached values. A balance can return to its
// previous value between status frames, so comparing the two numbers is not enough.
function invalidateWalletNotify(event) {
  if (!event?.type?.includes('ItemNotify')) return;
  try {
    const { types } = require('../utils/proto');
    const changes = types.ItemNotify.decode(event.body).items || [];
    for (const change of changes) {
      const id = Number(change.item?.id);
      if (id === 1004) {
        // Retire a read started before this change, even if the numbers match.
        querying = null;
        lastCheck = null;
        premium = null;
      }
      if (id === 1004 || id === 1005)
        observations.set(id === 1004 ? 'diamond' : 'goldBean', { serial: ++sequence, amount: '' });
    }
    return changes;
  } catch { /* The host owns decoding and applying notifications to the wallet. */ }
}
function walletOrigin(network) {
  const game = globalThis.__farmSessionBridge?.readFacts()?.game;
  const state = game?.userState || network.getUserState?.();
  return { connection: game ? game.connectionEpoch : network.getWs?.(), login: game?.loginEpoch,
    gid: state?.gid, goldBean: state?.goldBean, diamond: state?.diamond };
}
function sameWallet(a, b) {
  return !!a?.gid && a.connection != null && a.connection === b.connection
    && a.login === b.login && a.gid === b.gid;
}
function observedAmount(key) {
  const entry = observations.get(key);
  if (!entry) return '';
  const current = walletOrigin(require('../utils/network'));
  if (sameWallet(entry.origin, current) && current[key] === entry.origin[key]) return entry.amount;
  entry.amount = '';
  return '';
}
const observedGoldBean = () => observedAmount('goldBean');
// The mall wallet is independent of inventory item 1004. Ordinary bag reads
// may omit that item entirely. These observations never authorize spending.
let premium;
let querying;
let lastCheck;
const CHECK_INTERVAL = 60000;
const BACKGROUND_INTERVAL = 15 * CHECK_INTERVAL;
function validBalance(info) {
  // A proto3 scalar is omitted when its value is zero. Only a decoded
  // wallet message supplies that default. A missing wallet is still unknown.
  if (!info) return '';
  const n = require('./item-amounts').decimalOf(info.balance);
  return n && Number.isSafeInteger(Number(n)) ? n : '';
}
function diamondDisplay() {
  if (premium && sameWallet(premium.origin, walletOrigin(require('../utils/network'))))
    return { amount: premium.amount, source: premium.source, matched: premium.matched, implicit: premium.implicit };
  const amount = observedAmount('diamond');
  return { amount, source: amount ? 'bag' : '', matched: false, implicit: false };
}
const observedDiamond = () => diamondDisplay().amount;
function recordDiamond(event) {
  if (event?.type !== 'gamepb.paypb.RechargeInfoNotify') return;
  try {
    const { types } = require('../utils/proto');
    const info = types.RechargeInfoNotify.decode(event.body).info;
    const value = validBalance(info);
    const origin = walletOrigin(require('../utils/network'));
    if (value === '' || !sameWallet(origin, origin)) return;
    const now = Date.now();
    const matched = premium?.source === 'mall' && sameWallet(origin, premium.origin) && premium.amount === value
      && now >= premium.at && now - premium.at <= 5000;
    premium = { origin, amount: value, source: 'notice', matched, implicit: !Object.hasOwn(info, 'balance') };
    if (querying && sameWallet(origin, querying.origin)) querying.notice = premium;
    querying = null;
    lastCheck = { origin, at: now };
  } catch { /* A malformed update is not evidence of a zero balance. */ }
}
async function refreshDiamond({ background = false } = {}) {
  try {
    const network = require('../utils/network');
    const origin = walletOrigin(network);
    if (!sameWallet(origin, origin) || network.isConnected?.() === false) return '';
    if (querying && sameWallet(origin, querying.origin)) return querying.promise;
    const now = Date.now();
    const interval = background ? BACKGROUND_INTERVAL : CHECK_INTERVAL;
    if (lastCheck && sameWallet(origin, lastCheck.origin) && now >= lastCheck.at && now - lastCheck.at < interval)
      return premium && sameWallet(premium.origin, origin) ? premium.amount : observedAmount('diamond');
    lastCheck = { origin, at: now };
    const ticket = { origin };
    querying = ticket;
    ticket.promise = (async () => {
      const { types } = require('../utils/proto');
      const bytes = types.GetRechargeInfoRequest.encode({ source: 'MallUI' }).finish();
      const { body } = await wrapSend(network.sendMsgAsync)('gamepb.paypb.PayService', 'GetRechargeInfo', bytes, 5000);
      if (!sameWallet(origin, walletOrigin(network))) return '';
      const rows = types.GetRechargeInfoReply.decode(body).recharge_infos;
      const amount = rows.length === 1 ? validBalance(rows[0]) : '';
      if (ticket !== querying) {
        // The notice owns the displayed amount even if an older read arrives
        // later. A matching reply can only corroborate that exact notice.
        if (ticket.notice && ticket.notice === premium && premium.amount === amount) premium.matched = true;
        return '';
      }
      if (amount !== '') premium = { origin, amount, source: 'mall', at: Date.now(),
        matched: false, implicit: !Object.hasOwn(rows[0], 'balance') };
      return amount;
    })().catch(() => '').finally(() => { if (ticket === querying) querying = null; });
    return await ticket.promise;
  } catch { return ''; }
}
function walletAmount(reply, id) {
  const rows = getBagItems(reply).filter(row => Number(row?.id) === id);
  if (rows.length !== 1 || !Object.hasOwn(rows[0], 'count')) return '';
  return require('./item-amounts').decimalOf(rows[0].count);
}
const beanAmount = reply => walletAmount(reply, 1005);

async function getBag(timeout) {
  const { types } = require('../utils/proto');
  const network = require('../utils/network');
  const sendMsgAsync = wrapSend(network.sendMsgAsync);
  const origin = walletOrigin(network);
  const serial = ++sequence;
  const request = types.BagRequest.encode(types.BagRequest.create({})).finish();
  const { body } = await sendMsgAsync('gamepb.itempb.ItemService', 'Bag', request, timeout);
  const reply = types.BagReply.decode(body);
  observeUnknownBagItems(body, reply);
  const current = walletOrigin(network);
  if (sameWallet(origin, current)) {
    for (const [key, id] of [['goldBean', 1005], ['diamond', 1004]]) {
      if (serial <= (observations.get(key)?.serial || 0)) continue;
      const amount = current[key] === origin[key] ? walletAmount(reply, id) : '';
      observations.set(key, { origin, serial, amount });
    }
  }
  return reply;
}

// Retain the existing operation identifier when a session changes business code.
const tracked = globalThis.process?.env?.FARM_SESSION_BUSINESS === '1'
  ? require('./business-state').wrapBusinessFunction('services/warehouse.js:getBag', getBag) : getBag;

module.exports = { getBag: tracked, getBagItems, beanAmount, observedGoldBean, observedDiamond, diamondDisplay, refreshDiamond, recordDiamond, invalidateWalletNotify, inspectBagItemShows, bagShowStates };
