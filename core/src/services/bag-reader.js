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
  if (!sequence || !event?.type?.includes('ItemNotify')) return;
  try {
    const { types } = require('../utils/proto');
    const changes = types.ItemNotify.decode(event.body).items || [];
    for (const change of changes) {
      const id = Number(change.item?.id);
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
const observedDiamond = () => observedAmount('diamond');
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

module.exports = { getBag: tracked, getBagItems, beanAmount, observedGoldBean, observedDiamond, invalidateWalletNotify, inspectBagItemShows, bagShowStates };
