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

async function getBag(timeout) {
  const { types } = require('../utils/proto');
  const sendMsgAsync = wrapSend(require('../utils/network').sendMsgAsync);
  const request = types.BagRequest.encode(types.BagRequest.create({})).finish();
  const { body } = await sendMsgAsync('gamepb.itempb.ItemService', 'Bag', request, timeout);
  const reply = types.BagReply.decode(body);
  observeUnknownBagItems(body, reply);
  return reply;
}

// Retain the existing operation identifier when a session changes business code.
const tracked = globalThis.process?.env?.FARM_SESSION_BUSINESS === '1'
  ? require('./business-state').wrapBusinessFunction('services/warehouse.js:getBag', getBag) : getBag;

module.exports = { getBag: tracked, getBagItems, inspectBagItemShows, bagShowStates };
