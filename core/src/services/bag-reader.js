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
let observation;
let sequence = 0;
function walletOrigin(network) {
  const game = globalThis.__farmSessionBridge?.readFacts()?.game;
  const state = game?.userState || network.getUserState?.();
  return { connection: game ? game.connectionEpoch : network.getWs?.(), login: game?.loginEpoch,
    gid: state?.gid, raw: state?.goldBean };
}
function sameWallet(a, b) {
  return !!a?.gid && a.connection != null && a.connection === b.connection
    && a.login === b.login && a.gid === b.gid && a.raw === b.raw;
}
function observedGoldBean() {
  if (!observation) return '';
  if (!sameWallet(observation.origin, walletOrigin(require('../utils/network')))) observation = undefined;
  return observation?.amount ?? '';
}
function beanAmount(reply) {
  const rows = getBagItems(reply).filter(row => Number(row?.id) === 1005);
  if (rows.length !== 1 || !Object.hasOwn(rows[0], 'count')) return '';
  return require('./item-amounts').decimalOf(rows[0].count);
}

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
  if ((!observation || serial > observation.serial) && sameWallet(origin, walletOrigin(network))) {
    observation = { origin, serial, amount: beanAmount(reply) };
  }
  return reply;
}

// Retain the existing operation identifier when a session changes business code.
const tracked = globalThis.process?.env?.FARM_SESSION_BUSINESS === '1'
  ? require('./business-state').wrapBusinessFunction('services/warehouse.js:getBag', getBag) : getBag;

module.exports = { getBag: tracked, getBagItems, beanAmount, observedGoldBean, inspectBagItemShows, bagShowStates };
