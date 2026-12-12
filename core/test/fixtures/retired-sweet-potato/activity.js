// Historical field 130 projection using the shared List and GetGroup readers.
const path = require('node:path');
const protobuf = require('protobufjs');
const stateType = new protobuf.Root()
  .loadSync(path.join(__dirname, 'sweet-potato-trade.proto'), { keepCase: true })
  .lookupType('gamepb.activitypb.sweetpotato.SweetPotatoState');
const Long = require('long');
const { toNum } = require('../../../src/utils/utils');
const { getActivityGroup, listActivityGroups } = require('../../../src/services/activity');

function parseActivityPayload(value) {
  if (value && typeof value === 'object') return value;
  const payloadText = String(value || '').trim();
  if (!payloadText) return null;
  try {
    return JSON.parse(payloadText);
  } catch {
    return { text: payloadText.slice(0, 2000) };
  }
}

function readProtoFields(rawBytes) {
  const buf = Buffer.from(rawBytes || []);
  const reader = protobuf.Reader.create(buf);
  const entries = [];

  while (reader.pos < reader.len) {
    let tag = 0;
    try {
      tag = reader.uint32();
    } catch {
      break;
    }

    const field = tag >>> 3;
    const wire = tag & 0x7;
    try {
      if (wire === 0) {
        entries.push({ field, wire, value: toNum(reader.uint64()) });
      } else if (wire === 2) {
        entries.push({ field, wire, value: Buffer.from(reader.bytes()) });
      } else if (wire === 5) {
        entries.push({ field, wire, value: reader.uint32() });
      } else if (wire === 1) {
        entries.push({ field, wire, value: reader.fixed64() });
      } else {
        reader.skipType(wire);
      }
    } catch {
      break;
    }
  }

  return entries;
}

function getProtoBytesAll(entries, field) {
  return (entries || [])
    .filter((entry) => entry.field === field && entry.wire === 2)
    .map((entry) => Buffer.from(entry.value || []));
}

const SWEET_POTATO_ROOT_ACTIVITY_ID = 2026111707;
const SWEET_POTATO_MAIN_ACTIVITY_ID = 2026111708;
const SWEET_POTATO_START = 1795572000;
const SWEET_POTATO_END = 1796831999;
const SWEET_POTATO_STATE_FIELD = 130;
const sweetPotatoConnections = new WeakMap();
let sweetPotatoConnectionSequence = 0;

function getSweetPotatoReadScope(socket) {
  if (socket?.readyState !== 1) return null;
  if (!sweetPotatoConnections.has(socket)) sweetPotatoConnections.set(socket, ++sweetPotatoConnectionSequence);
  return sweetPotatoConnections.get(socket);
}

function invalidateSweetPotatoReadScope(socket) {
  if (socket) sweetPotatoConnections.delete(socket);
}

function sweetPotatoUnavailable(reason, status = 'unavailable') {
  return { available: false, status, reason, startTime: SWEET_POTATO_START, endTime: SWEET_POTATO_END, personal: null };
}

function sweetPotatoOutsideWindow(now = Date.now()) {
  if (now < SWEET_POTATO_START * 1000) return sweetPotatoUnavailable('活动尚未开放');
  if (now >= SWEET_POTATO_END * 1000) return sweetPotatoUnavailable('活动已结束');
  return null;
}

function sweetPotatoNumber(value) {
  const number = Long.isLong(value) ? value.toNumber() : value;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function isSweetPotatoNode(node, id, parentId) {
  const info = node?.activity;
  return sweetPotatoNumber(info?.id) === id
    && sweetPotatoNumber(info?.parent_id) === parentId
    && sweetPotatoNumber(info?.start_time) === SWEET_POTATO_START
    && sweetPotatoNumber(info?.end_time) === SWEET_POTATO_END
    && info.visible === true;
}

function hasValidSweetPotatoFields(bytes, claims = false) {
  // protobufjs decodes known fields by number alone; check their wire types and
  // reject overflowing varints or invalid claim flags before projecting state.
  const reader = protobuf.Reader.create(bytes);
  const wireTypes = claims ? { 1: 0, 2: 0 } : { 1: 2, 3: 0, 5: 0, 6: 0, 7: 0, 11: 0 };
  const seen = new Set();
  try {
    while (reader.pos < reader.len) {
      const tag = reader.uint32();
      const field = tag >>> 3;
      const wire = tag & 7;
      const expected = wireTypes[field];
      if (!field || (expected !== undefined && (expected !== wire || seen.has(field)))) return false;
      if (expected !== undefined) seen.add(field);
      if (!claims && field === 1) {
        if (!hasValidSweetPotatoFields(reader.bytes(), true)) return false;
        continue;
      }
      const start = reader.pos;
      reader.skipType(wire);
      if (expected !== 0) continue;
      const length = reader.pos - start;
      if (claims && (length !== 1 || reader.buf[start] > 1)) return false;
      if (length > 10 || (length === 10 && reader.buf[reader.pos - 1] > 1)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

function readSweetPotatoState(rawBody, mainIndex) {
  const groups = readProtoFields(rawBody).filter(entry => entry.field === 1);
  if (groups.length !== 1 || groups[0].wire !== 2) return null;
  const main = getProtoBytesAll(readProtoFields(groups[0].value), 2)[mainIndex];
  const slots = readProtoFields(main).filter(entry => entry.field === SWEET_POTATO_STATE_FIELD);
  if (slots.length !== 1 || slots[0].wire !== 2 || !hasValidSweetPotatoFields(slots[0].value)) return null;
  return stateType.decode(slots[0].value);
}

async function getSweetPotatoActivity(isCurrent = () => true, requestTimeout) {
  const outside = sweetPotatoOutsideWindow();
  if (outside) return outside;

  const listed = await listActivityGroups(requestTimeout?.());
  const afterList = sweetPotatoOutsideWindow();
  if (afterList) return afterList;
  if (!isCurrent()) throw new Error('账号连接已变化，请重新读取');
  const roots = (listed?.groups || []).filter(node => sweetPotatoNumber(node?.activity?.id) === SWEET_POTATO_ROOT_ACTIVITY_ID);
  if (roots.length !== 1 || !isSweetPotatoNode(roots[0], SWEET_POTATO_ROOT_ACTIVITY_ID, 0)) {
    return sweetPotatoUnavailable('当前活动列表未下发有效的以薯换福');
  }

  const reply = await getActivityGroup(SWEET_POTATO_ROOT_ACTIVITY_ID, '', { discoveryProbe: true, timeout: requestTimeout?.() });
  const { group } = reply;
  const afterGroup = sweetPotatoOutsideWindow();
  if (afterGroup) return afterGroup;
  if (!isCurrent()) throw new Error('账号连接已变化，请重新读取');
  const children = (group?.children || []).filter(node => sweetPotatoNumber(node?.activity?.id) === SWEET_POTATO_MAIN_ACTIVITY_ID);
  const main = children[0];
  if (!isSweetPotatoNode(group, SWEET_POTATO_ROOT_ACTIVITY_ID, 0) || children.length !== 1
      || !isSweetPotatoNode(main, SWEET_POTATO_MAIN_ACTIVITY_ID, SWEET_POTATO_ROOT_ACTIVITY_ID)
      || parseActivityPayload(main.activity.payload)?.uid !== 'YiShuHuanFuMainUI') {
    return sweetPotatoUnavailable('活动详情未下发当前玩法');
  }

  const state = readSweetPotatoState(reply.__rawBody, group.children.indexOf(main));
  if (!state) {
    return sweetPotatoUnavailable('个人活动状态待确认', 'unknown');
  }
  const readNumber = field => Object.hasOwn(state, field) ? sweetPotatoNumber(state[field]) : null;
  const basePrice = readNumber('base_price');
  if (!(basePrice > 0)) return sweetPotatoUnavailable('个人铺价待确认', 'unknown');

  return {
    available: true,
    status: 'available',
    startTime: SWEET_POTATO_START,
    endTime: SWEET_POTATO_END,
    personal: {
      basePrice,
      criticalBonus: readNumber('critical_bonus'),
      receivedCount: readNumber('received_count'),
      coinBalance: readNumber('coin_balance'),
      pendingDividend: readNumber('pending_dividend'),
      seedsClaimed: state.claims ? state.claims.seeds_claimed === true : null,
      shared: state.claims ? state.claims.shared === true : null,
    },
  };
}

module.exports = { getSweetPotatoActivity, getSweetPotatoReadScope,
  invalidateSweetPotatoReadScope, sweetPotatoOutsideWindow };
