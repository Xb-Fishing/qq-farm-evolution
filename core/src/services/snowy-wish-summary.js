'use strict';

// Beijing time. ActivityService sends inclusive end times in seconds.
const SNOWY_WISH_GROUP_ID = 2026122200;
const SNOWY_WISH_EXCHANGE_ID = 2026122202;
const title = '雪乡围炉';
const startsAt = Date.parse('2026-12-24T10:00:00+08:00');
const mainEndsAt = Date.parse('2027-01-11T00:00:00+08:00');
const exchangeEndsAt = Date.parse('2027-01-14T00:00:00+08:00');
const names = new Map([
    [200000, '雪乡围炉'], [610314, '雪落琉璃'], [204014, '雪乡盆栽'],
    [2170, '雪乡头像框'], [401014, '雪乡铭牌'], [501001, '雪乡信纸'],
    [101628, '雪乡种子礼包'], [1056, '祈愿券'], [80002, '化肥(4小时)'], [5013, '珍品催化剂'],
]);
const starDustOffers = new Map([
    [411, 200000], [412, 610314], [413, 204014], [414, 2170], [415, 401014], [416, 501001],
]);
const thresholds = new Set([5, 20, 50, 80]);
const positive = value => Number.isSafeInteger(value) && value > 0;

function uniqueById(list, id) {
    if (!Array.isArray(list)) return null;
    const rows = list.filter(row => row?.id === id);
    return rows.length === 1 ? rows[0] : null;
}

function matches(node, parentId, type, endsAt) {
    return node?.parentId === parentId && node.type === type && node.title === title
        && node.startTime === startsAt / 1000 && node.endTime === endsAt / 1000 - 1
        && node.visible === true && !node.error;
}

function itemOf(row) {
    if (!positive(row?.itemId) || !positive(row.itemCount)) return null;
    return { itemId: row.itemId, name: names.get(row.itemId) || `物品 #${row.itemId}`, count: row.itemCount };
}

function projectList(rows, limit, project, key) {
    if (!Array.isArray(rows) || rows.length > limit) return null;
    const result = [];
    const keys = new Set();
    for (const row of rows) {
        const value = project(row);
        if (!value || keys.has(value[key])) return null;
        keys.add(value[key]);
        result.push(value);
    }
    return result;
}

function exchangeQuote(row) {
    const item = itemOf(row);
    if (!item || !positive(row.id) || !positive(row.price) || !positive(row.currencyId)) return null;
    const currency = row.currencyId === 1055 ? '星尘' : row.currencyId === 1004 ? '钻石' : '未确认币种';
    return { id: row.id, ...item, price: row.price, currency,
        starDustQuote: row.currencyId === 1055 && starDustOffers.get(row.id) === item.itemId,
        mainPeriodOnly: row.id === 410 && item.itemId === 1056 && row.currencyId === 1004 };
}

function shareMilestone(row) {
    if (!thresholds.has(row?.threshold)) return null;
    const rewards = projectList(row.rewards, 8, itemOf, 'itemId');
    return rewards?.length ? { threshold: row.threshold, rewards } : null;
}

function getSnowyWishSummary(report, now = Date.now()) {
    const online = report?.online;
    const readAt = online?.scannedAt;
    if (!Number.isSafeInteger(now) || online?.available !== true || !Number.isSafeInteger(readAt)
        || readAt < startsAt || readAt > now || now >= exchangeEndsAt) return undefined;

    const listed = uniqueById(online.activities, SNOWY_WISH_GROUP_ID);
    if (!matches(listed, 0, 1, exchangeEndsAt)) return undefined;
    const group = uniqueById(online.groups, SNOWY_WISH_GROUP_ID);
    const children = matches(group, 0, 1, exchangeEndsAt) ? group.children : null;
    const exchange = uniqueById(children, SNOWY_WISH_EXCHANGE_ID);
    const share = uniqueById(children, 2026122204);
    // The early snapshot used the group deadline on the share node. The
    // official main period ends earlier and still caps what we display.
    const currentShare = now < mainEndsAt && readAt < mainEndsAt
        && (matches(share, SNOWY_WISH_GROUP_ID, 24, mainEndsAt) || matches(share, SNOWY_WISH_GROUP_ID, 24, exchangeEndsAt));
    const shop = exchange?.details?.exchangeShop;
    const quotes = matches(exchange, SNOWY_WISH_GROUP_ID, 3, exchangeEndsAt) && shop?.amountsVerified === true
        ? projectList(shop.items, 24, exchangeQuote, 'id') : null;
    return {
        startsAt, mainEndsAt, exchangeEndsAt, readAt,
        exchangeQuotes: quotes && (now < mainEndsAt ? quotes : quotes.filter(quote => !quote.mainPeriodOnly)),
        shareMilestones: currentShare
            ? projectList(share.details?.shareReward?.milestones, 16, shareMilestone, 'threshold') : null,
    };
}

module.exports = { getSnowyWishSummary, SNOWY_WISH_GROUP_ID, SNOWY_WISH_EXCHANGE_ID };
