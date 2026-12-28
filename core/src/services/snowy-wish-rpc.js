'use strict';

const protobuf = require('protobufjs');
const { getResourcePath } = require('../config/runtime-paths');
const {
    snowyWishPhase, startsAt, mainEndsAt, exchangeEndsAt,
    SNOWY_WISH_GROUP_ID: groupId, SNOWY_WISH_EXCHANGE_ID: shopId, SNOWY_WISH_SHARE_ID: shareId,
    SNOWY_WISH_DRAW_ID: wishId, SNOWY_WISH_DROP_ID: dropId,
} = require('./snowy-wish-summary');

const root = new protobuf.Root().loadSync(getResourcePath('proto', 'snowy-wish.proto'), { keepCase: true });
const service = 'gamepb.activitypb.ActivityService';
const mainEnd = mainEndsAt / 1000 - 1;
const exchangeEnd = exchangeEndsAt / 1000 - 1;
const commands = {
    exchange: [shopId, 1], draw: [wishId, 106], share: [shareId, 70],
    milestones: [shareId, 71], resolve: [shareId, 73], daily: [shareId, 74],
};
// Prices and currency verified in this season's shop. 410 costs diamonds.
const offers = new Map([
    [411, [200000, 388]], [412, [610314, 38]], [413, [204014, 28]], [414, [2170, 18]],
    [415, [401014, 18]], [416, [501001, 18]], [417, [101628, 1]],
]);

function offerFor(id) {
    const v = offers.get(id);
    return v && { itemId: v[0], price: v[1] };
}

function encode(name, value) {
    const type = root.lookupType(`farm.snow.${name}`);
    return type.encode(type.fromObject(value)).finish();
}

function decode(name, bytes) {
    const type = root.lookupType(`farm.snow.${name}`);
    return type.toObject(type.decode(bytes), { longs: String, arrays: true });
}

async function request(send, method, name, input, reply) {
    const options = method === 'GetGroup' ? { breakerExemptBusinessError: true } : undefined;
    const { body } = await send(service, method, encode(name, input), 12000, options);
    if (!(body instanceof Uint8Array) || body.length > 2 * 1024 * 1024) throw new Error('雪乡活动回包异常');
    return decode(reply, body);
}

function amount(value) {
    if (protobuf.util.Long?.isLong(value)) value = value.toString();
    if (typeof value === 'string' && /^(?:0|[1-9]\d{0,15})$/.test(value)) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positive(value) {
    const n = amount(value);
    if (!n) throw new Error('雪乡活动物品或数量异常');
    return n;
}

function validUid(value) {
    return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

function items(rows) {
    return rows.map(row => ({ id: positive(row.id), count: positive(row.count) }));
}

function balance(bag, id, now) {
    const rows = bag?.item_bag?.items ?? bag?.items;
    if (!Array.isArray(rows)) return null;
    let count = 0;
    for (const row of rows) {
        if (amount(row?.id) !== id || row.is_locked) continue;
        const expires = amount(row.expire_time ?? 0);
        if (expires === null) return null;
        if (expires && (expires > 1e12 ? expires : expires * 1000) <= now) continue;
        const n = amount(row.count);
        if (n === null || !Number.isSafeInteger(count + n)) return null;
        count += n;
    }
    return count;
}

function matching(nodes, id, type, ...ends) {
    const rows = nodes.filter(n => amount(n.activity?.id) === id);
    if (rows.length !== 1) return null;
    const a = rows[0].activity;
    return a.visible === true && a.type === type && a.title === '雪乡围炉'
        && amount(a.parentId ?? 0) === (id === groupId ? 0 : groupId)
        && amount(a.start) === startsAt / 1000 && ends.includes(amount(a.end)) ? rows[0] : null;
}

function shopView({ offers: rows }) {
    const shop = [];
    for (const [id, [itemId, price]] of offers) {
        const matches = rows.filter(row => amount(row.id) === id);
        if (matches.length !== 1) continue;
        const row = matches[0];
        if (row.hidden || row.items.length !== 1 || row.costs.length !== 1
            || amount(row.items[0].id) !== itemId || amount(row.items[0].count) !== 1
            || amount(row.costs[0].id) !== 1055 || amount(row.costs[0].count) !== price
            || amount(row.diamonds ?? 0) !== 0) continue;
        const limit = amount(row.limit);
        const bought = amount(row.bought ?? 0);
        const available = !row.blocked && amount(row.restriction ?? 0) === 0 && !row.conditions.length
            && !row.bonus.length && amount(row.bonusNeed ?? 0) === 0 && bought !== null && bought < limit;
        shop.push({ id, itemId, itemCount: 1, price, limit, bought, available });
    }
    return shop;
}

function dropView({ tasks }) {
    const rows = tasks.filter(row => amount(row.reward?.id) === 1056);
    if (rows.length !== 1 || amount(rows[0].reward.count) !== 1) return undefined;
    return { count: amount(rows[0].count ?? 0), limit: amount(rows[0].limit) };
}

function wishView(wish) {
    // The three counters default to zero within a present 133 body only.
    return { total: amount(wish.total ?? 0), daily: amount(wish.daily ?? 0),
        progress: amount(wish.progress ?? 0), limit: 300 };
}

function tiersOf(summary) {
    // This operation claims every ready tier. Never keep a partial quote,
    // but a bad tier cannot invalidate an unrelated sharing link.
    try {
        return summary.tiers.map(tier => ({ id: positive(tier.id), threshold: positive(tier.threshold),
            state: amount(tier.state), rewards: items(tier.rewards) }));
    } catch { return []; }
}

function shareView({ summary, links }) {
    if (!summary) return undefined;
    const { daily } = summary;
    const dailyReward = amount(summary.dailyReward);
    const uids = new Set();
    const duplicates = new Set();
    for (const link of links) {
        if (uids.has(link.uid)) duplicates.add(link.uid);
        uids.add(link.uid);
    }
    const allowed = links.filter(link => validUid(link.uid) && amount(link.itemId) > 0
        && amount(link.claimed ?? 0) !== null && amount(link.limit ?? 0) !== null
        && !duplicates.has(link.uid));
    return {
        score: amount(summary.score), dailyReward, dailyClaimed: daily ? Boolean(daily.claimed) : null,
        canDaily: Boolean(daily && !daily.claimed && (summary.dots?.daily || dailyReward > 0)),
        received: daily ? amount(daily.received ?? 0) : null, limit: amount(daily?.limit),
        links: allowed.map(link => ({ itemId: amount(link.itemId), uid: link.uid,
            claimed: amount(link.claimed ?? 0), limit: amount(link.limit ?? 0) })),
        tiers: tiersOf(summary),
    };
}

function readChild(out, children, id, type, ends, key, message, project) {
    const node = matching(children, id, type, ...ends);
    if (!node || (node[key] && node.activity[key])) return;
    const body = node[key] ?? node.activity[key];
    if (!body) return;
    try {
        const view = project(decode(message, body));
        if (view) out[key] = view;
    } catch { /* A malformed child cannot supply eligibility for this feature. */ }
}

async function snapshot(send, getBag, now, assertCurrent) {
    const unavailable = { phase: '', tickets: null, starDust: null };
    const phase = snowyWishPhase(now());
    if (!phase) return unavailable;
    assertCurrent?.();
    const list = await request(send, 'List', 'Empty', {}, 'ListReply');
    assertCurrent?.();
    if (phase !== snowyWishPhase(now()) || !matching(list.groups, groupId, 1, exchangeEnd)) return unavailable;
    const { group } = await request(send, 'GetGroup', 'GroupRequest', { id: groupId, uid: '' }, 'GroupReply');
    assertCurrent?.();
    if (phase !== snowyWishPhase(now()) || !group || !matching([group], groupId, 1, exchangeEnd)) return unavailable;
    let bag;
    try { bag = await getBag(); } catch { /* An unreadable wallet prevents spending only. */ }
    assertCurrent?.();
    const at = now();
    if (phase !== snowyWishPhase(at)) return unavailable;
    const out = { phase, tickets: null, starDust: balance(bag, 1055, at) };
    readChild(out, group.children, shopId, 3, [exchangeEnd], 'shop', 'Shop', shopView);
    if (phase === 'main') {
        out.tickets = balance(bag, 1056, at);
        readChild(out, group.children, dropId, 6, [mainEnd], 'drop', 'Drop', dropView);
        readChild(out, group.children, wishId, 36, [exchangeEnd], 'wish', 'Wish', wishView);
        readChild(out, group.children, shareId, 24, [mainEnd, exchangeEnd], 'share', 'Share', shareView);
    }
    return out;
}

// Click and Ark share wire tags 1/2. A full card's host/key must never be
// mistaken for the activity/token. Send only the validated nested token.
function clickParam(bytes) {
    const click = decode('Click', bytes);
    if (amount(click.activityId) !== shareId || !click.token || /[\s\p{Cc}]/u.test(click.token)
        || !Buffer.from(bytes).equals(encode('Click', click))) return null;
    return click;
}

function fromCode(code) {
    if (typeof code !== 'string' || code.length > 4096 || !/^[\w-]+$/.test(code)) return null;
    try {
        const bytes = Buffer.from(code, 'base64url');
        if (bytes.toString('base64url') !== code) return null;
        const ark = decode('Ark', bytes);
        if (!bytes.equals(encode('Ark', ark))) return null;
        return clickParam(ark.param ?? bytes);
    } catch { return null; }
}

function codeKey(code) {
    return fromCode(code)?.token || '';
}

function validCode(code) {
    return fromCode(code) !== null;
}

function parameters(method, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const fields = (...keys) => Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
    if (method === 'daily' || method === 'milestones') return fields() ? {} : null;
    if (method === 'draw' && fields('count') && [1, 10].includes(input.count)) return { count: input.count };
    if (method === 'exchange' && fields('id', 'count') && offers.has(input.id) && input.count === 1)
        return { id: input.id, count: 1 };
    if (method === 'share' && fields('itemId', 'uid') && Number.isSafeInteger(input.itemId)
        && input.itemId > 0 && validUid(input.uid)) return { itemId: input.itemId, uid: input.uid };
    if (method === 'resolve' && fields('code')) {
        const click = fromCode(input.code);
        if (click) return { token: click.token };
    }
    return null;
}

function receipt(method, raw, params) {
    const unknown = new Error('雪乡操作回执不完整，请先核对结果');
    if (method === 'draw') {
        if (amount(raw.discount ?? 0) !== 0 || raw.sources.some(s => amount(s.itemId) !== 1056
            || amount(s.discount ?? 0) !== 0 || amount(s.shortage ?? 0) !== 0)) throw unknown;
        // drop_rewards is separate from the normal/special draw results.
        const rewards = [...raw.normal, ...raw.special].flatMap(result => items(result.items));
        return { rewards, costs: items(raw.costs), total: positive(raw.total),
            progress: amount(raw.progress ?? 0), special: raw.special.length };
    }
    const result = { rewards: items(raw.rewards ?? []), costs: items(raw.costs ?? []) };
    if (method === 'exchange') return result;
    if (method === 'milestones') return { ...result, claimed: raw.claimed.map(positive) };
    result.score = amount(raw.score ?? 0);
    if (result.score === null) throw unknown;
    if (method === 'share') {
        if (!raw.ark?.param || !clickParam(raw.ark.param)) throw unknown;
        result.code = Buffer.from(raw.ark.param).toString('base64url');
        if (!validCode(result.code)) throw unknown;
    }
    if (method === 'resolve') {
        if ((raw.activityId !== undefined && amount(raw.activityId) !== shareId)
            || (raw.token !== undefined && raw.token !== params.token)) throw unknown;
        result.result = amount(raw.result ?? 0);
    }
    return result;
}

async function rpc(method, input, deps = {}) {
    const now = deps.now ?? require('../utils/utils').getServerTimeMs;
    const send = deps.send ?? require('../utils/network').sendMsgAsync;
    if (method === 'snapshot') {
        return snapshot(send, deps.getBag ?? require('./bag-reader').getBag, now, input?.assertCurrent);
    }
    const phase = snowyWishPhase(now());
    const params = parameters(method, input);
    if (!params || !Object.hasOwn(commands, method) || !phase || (phase !== 'main' && method !== 'exchange'))
        throw Object.assign(new Error('当前不支持这项雪乡活动操作'), { isLocalRequestRejection: true });
    const [id, cmd] = commands[method];
    const reply = await request(send, 'Operate', 'OperateRequest', { id, cmd, [method]: params }, 'OperateReply');
    if (amount(reply.id) !== id || amount(reply.cmd) !== cmd || !reply[method]
        || Object.keys(commands).some(key => key !== method && reply[key])) throw new Error('雪乡操作回执不匹配');
    return receipt(method, reply[method], params);
}

module.exports = { rpc, validCode, codeKey, offerFor };
