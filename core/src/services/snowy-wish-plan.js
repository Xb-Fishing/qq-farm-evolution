'use strict';

const { isInt, fingerprint } = require('./feature-journal');
const { snowyItemName } = require('./snowy-wish-summary');

const defaults = { claim: false, draw: 0, maxTickets: 100, reserveTickets: 0, exchangeId: 0, reserveDust: 0 };
const labels = { daily: '每日奖励', milestones: '福气奖励', draw: '祈愿', exchange: '星尘兑换', share: '生成分享码', resolve: '领取好友礼包' };
const day = time => Math.floor((time + 28800000) / 86400000);
const hasJobs = p => Boolean(p.claim || p.draw || p.exchangeId);
const refOf = (scope, link) => fingerprint([scope, link.itemId, link.uid]);
const validItems = rows => Array.isArray(rows) && rows.length > 0 && rows.length <= 200
    && rows.every(row => isInt(row?.id, 1) && isInt(row.count, 1));
const validPolicy = p => p && Object.keys(p).length === Object.keys(defaults).length
    && typeof p.claim === 'boolean' && [0, 1, 10].includes(p.draw)
    && isInt(p.maxTickets, Math.max(10, p.draw * 10), 3000) && p.maxTickets % 10 === 0
    && isInt(p.reserveTickets, 0, 9999999) && isInt(p.reserveDust, 0, 9999999)
    && (p.exchangeId === 0 || isInt(p.exchangeId, 411, 416));

function tiersReady(share) {
    const tiers = share?.tiers;
    if (!Array.isArray(tiers) || !tiers.length || new Set(tiers.map(t => t.id)).size !== tiers.length
        || !tiers.every(t => isInt(t.id, 1, 4) && [5, 20, 50, 80][t.id - 1] === t.threshold
            && validItems(t.rewards) && [1, 2, 3].includes(t.state))) return [];
    const ready = tiers.filter(t => t.state === 2);
    if (ready.some(t => share.score !== null && !(isInt(share.score) && share.score >= t.threshold))) return [];
    return ready;
}

function offerValid(row) {
    const offer = require('./snowy-wish-rpc').offerFor(row.id);
    return offer && isInt(row.id, 411, 417) && row.itemCount === 1
        && row.price === offer.price && row.itemId === offer.itemId
        && isInt(row.limit, 1) && isInt(row.bought) && row.bought < row.limit && row.available === true;
}

// Quotes, single-click actions and scheduled work use the same eligibility.
function choices(ctx, view) {
    const { record, readScope } = ctx;
    const { phase, wish, tickets, starDust, share, shop } = view;
    const rows = [];
    function add(action, label, fields, why, input = {}, facts = {}) {
        const reason = record.holds[action] ? '上次结果待核对' : why || '';
        rows.push({ ui: { action, ...fields, label, enabled: !reason, reason }, input, facts });
    }
    if (phase === 'main') {
        const ready = tiersReady(share);
        add('milestones', '领取达标奖励', {}, !ready.length && (share ? '无可领取档位' : '福气状态未知'),
            {}, { tiers: ready.map(t => t.id), awards: ready.flatMap(t => t.rewards) });
        add('daily', '领取每日奖励', {}, !share?.canDaily && (share ? '暂无每日奖励' : '每日状态未知'));
        for (const count of [1, 10]) {
            const cost = count * 10;
            const why = !isInt(wish?.total) || !isInt(wish.daily) || !isInt(wish.limit, 1)
                || wish.daily > wish.total || !isInt(wish.progress, 0, 9) ? '祈愿次数未知'
                : wish.daily + count > wish.limit ? '今日剩余次数不足'
                    : !isInt(tickets) ? '可用祈愿券未知'
                        : tickets < cost ? `还差 ${cost - tickets} 张祈愿券` : '';
            add('draw', `祈愿 ${count} 次 · ${cost} 张券`, { count }, why, { count },
                { count, total: wish?.total, progress: wish?.progress, balance: tickets });
        }
        for (const link of share?.links || []) {
            const ref = refOf(readScope, link);
            const ok = isInt(link.claimed) && isInt(link.limit) && (!link.limit || link.claimed < link.limit);
            add('share', '生成分享码', { ref }, !ok && '该礼包已领完', { itemId: link.itemId, uid: link.uid },
                { ref: fingerprint([link.itemId, link.uid]), claimed: link.claimed });
        }
        add('resolve', '领取好友礼包', {}, !isInt(share?.received) || !isInt(share.limit, 1)
            ? '领取额度未知' : share.received >= share.limit && '今日领取已达上限', {}, { received: share?.received });
    }
    if (phase) {
        for (const row of shop || []) {
            const why = !offerValid(row) || shop.filter(t => t.id === row.id).length !== 1 ? '商品不可兑换或报价已变'
                : !isInt(starDust) ? '可用星尘未知' : starDust < row.price && `还差 ${row.price - starDust} 星尘`;
            add('exchange', `兑换${snowyItemName(row.itemId)} · ${row.price} 星尘`, { id: row.id },
                why, { id: row.id, count: 1 }, { id: row.id, bought: row.bought, balance: starDust, price: row.price, item: row.itemId });
        }
    }
    return rows;
}

function scheduled(ctx, view, rows) {
    const { record, now } = ctx;
    const p = record.policy;
    const spent = record.budget.day === day(now()) ? record.budget.used : 0;
    let wait = '';
    for (const row of rows) {
        const { action, enabled, reason, id, count } = row.ui;
        if (action === 'draw' ? p.draw !== count : action === 'exchange' ? p.exchangeId !== id
            : !p.claim || !['daily', 'milestones'].includes(action)) continue;
        if (!enabled) {
            if (action === 'draw' || action === 'exchange') wait ||= `${labels[action]} · ${reason}`;
            continue;
        }
        if (record.retry[action] > now()) {
            wait ||= `${labels[action]}稍后复查`;
            continue;
        }
        if (action === 'draw' && (spent + 10 * count > p.maxTickets || view.tickets - count * 10 < p.reserveTickets)) {
            wait ||= spent + 10 * count > p.maxTickets ? '今日托管券额度不足' : '等待达到祈愿券保留量';
            continue;
        }
        if (action === 'exchange' && view.starDust - row.facts.price < p.reserveDust) {
            wait ||= '等待达到星尘保留量';
            continue;
        }
        return { row, next: `托管将${row.ui.label}` };
    }
    return { next: wait };
}

function matches(rows, expected) {
    if (!validItems(rows) || !validItems(expected)) return false;
    const totals = items => {
        const result = new Map();
        for (const item of items) result.set(item.id, (result.get(item.id) || 0n) + BigInt(item.count));
        return result;
    };
    const a = totals(rows);
    const b = totals(expected);
    return a.size === b.size && [...a].every(([id, count]) => b.get(id) === count);
}

function verified(action, f, reply) {
    if (!reply || !Array.isArray(reply.costs) || (action !== 'draw' && action !== 'exchange' && reply.costs.length)) return false;
    switch (action) {
        case 'share': return require('./snowy-wish-rpc').validCode(reply.code);
        case 'resolve': return reply.result === 2 && (validItems(reply.rewards) || isInt(reply.score, 1));
        case 'daily': return validItems(reply.rewards) || isInt(reply.score, 1);
        case 'milestones': return Array.isArray(reply.claimed) && reply.claimed.length === f.tiers.length
            && f.tiers.every(id => reply.claimed.includes(id)) && matches(reply.rewards, f.awards);
        case 'exchange': return matches(reply.costs, [{ id: 1055, count: f.price }])
            && matches(reply.rewards, [{ id: f.item, count: 1 }]);
        case 'draw': return matches(reply.costs, [{ id: 1056, count: f.count * 10 }])
            && validItems(reply.rewards) && reply.total === f.total + f.count
            && isInt(f.progress, 0, 9) && reply.progress === (f.progress + f.count) % 10
            && reply.special === Math.floor((f.progress + f.count) / 10);
        default: return false;
    }
}

function advanced(action, hold, view, today) {
    const { share, wish, shop } = view;
    switch (action) {
        case 'daily': return hold.day < today || share?.dailyClaimed === true;
        case 'resolve': return hold.day < today || share?.received === hold.received + 1;
        case 'milestones': return hold.tiers.every(id => share?.tiers.some(t => t.id === id && t.state === 3));
        case 'draw': return wish?.total === hold.total + hold.count && view.tickets === hold.balance - hold.count * 10;
        case 'exchange': return shop?.some(row => row.id === hold.id && row.bought === hold.bought + 1)
            && view.starDust === hold.balance - hold.price;
        case 'share': return share?.links.some(link => fingerprint([link.itemId, link.uid]) === hold.ref && link.claimed > hold.claimed);
        default: return false;
    }
}

module.exports = { day, defaults, labels, refOf, validPolicy, hasJobs, choices, scheduled, verified, advanced };
