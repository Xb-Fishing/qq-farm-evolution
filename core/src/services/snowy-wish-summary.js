'use strict';

// Beijing time. ActivityService sends inclusive end times in seconds.
const SNOWY_WISH_GROUP_ID = 2026122200;
const SNOWY_WISH_DRAW_ID = 2026122201;
const SNOWY_WISH_EXCHANGE_ID = 2026122202;
const SNOWY_WISH_SHARE_ID = 2026122204;
const SNOWY_WISH_DROP_ID = 2026122205;
const SNOWY_WISH_ACTIVITY_IDS = Object.freeze([
    SNOWY_WISH_GROUP_ID, SNOWY_WISH_DRAW_ID, SNOWY_WISH_EXCHANGE_ID, SNOWY_WISH_SHARE_ID, SNOWY_WISH_DROP_ID,
]);
const title = '雪乡围炉';
const startsAt = Date.parse('2026-12-24T10:00:00+08:00');
const mainEndsAt = Date.parse('2027-01-11T00:00:00+08:00');
const exchangeEndsAt = Date.parse('2027-01-14T00:00:00+08:00');
const names = new Map([
    [200000, '雪乡围炉'], [610314, '雪落琉璃'], [204014, '雪乡盆栽'],
    [2170, '雪乡头像框'], [401014, '雪乡铭牌'], [501001, '雪乡信纸'],
    [101628, '雪乡种子礼包'], [1055, '星尘'], [1056, '祈愿券'], [80002, '化肥(4小时)'], [5013, '珍品催化剂'],
]);
// Prices and currency verified in this season's shop. 410 costs diamonds.
const offers = new Map([
    [411, [200000, 388]], [412, [610314, 38]], [413, [204014, 28]], [414, [2170, 18]],
    [415, [401014, 18]], [416, [501001, 18]], [417, [101628, 1]],
]);

const offerIds = Object.freeze([...offers.keys()]);
function offerFor(id) {
    const v = offers.get(id);
    return v && { itemId: v[0], price: v[1] };
}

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
    const offer = offerFor(row.id);
    return { id: row.id, ...item, price: row.price, currency,
        starDustQuote: row.currencyId === 1055 && item.count === 1 && offer?.itemId === item.itemId && row.price === offer.price,
        mainPeriodOnly: row.id === 410 && item.itemId === 1056 && row.currencyId === 1004 };
}

function shareMilestone(row) {
    if (!thresholds.has(row?.threshold)) return null;
    const rewards = projectList(row.rewards, 8, itemOf, 'itemId');
    return rewards?.length ? { threshold: row.threshold, rewards } : null;
}

function currentShareOf(children, readAt, now) {
    // Some early responses used the group deadline for the share node.
    const share = uniqueById(children, SNOWY_WISH_SHARE_ID);
    if (now >= mainEndsAt || readAt >= mainEndsAt) return null;
    return (matches(share, SNOWY_WISH_GROUP_ID, 24, mainEndsAt)
        || matches(share, SNOWY_WISH_GROUP_ID, 24, exchangeEndsAt)) ? share.details?.shareReward : null;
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
    const currentShare = currentShareOf(children, readAt, now);
    const shop = exchange?.details?.exchangeShop;
    const quotes = matches(exchange, SNOWY_WISH_GROUP_ID, 3, exchangeEndsAt) && shop?.amountsVerified === true
        ? projectList(shop.items, 24, exchangeQuote, 'id') : null;
    return {
        startsAt, mainEndsAt, exchangeEndsAt, readAt,
        exchangeQuotes: quotes && (now < mainEndsAt ? quotes : quotes.filter(quote => !quote.mainPeriodOnly)),
        shareMilestones: projectList(currentShare?.milestones, 16, shareMilestone, 'threshold'),
    };
}

function snowyWishPhase(now = Date.now()) {
    if (!Number.isSafeInteger(now) || now < startsAt || now >= exchangeEndsAt) return '';
    return now < mainEndsAt ? 'main' : 'exchange';
}

function inventoryCount(bag, id) {
    if (!Array.isArray(bag?.originalItems)) return null;
    const rows = bag.originalItems.filter(row => row?.id === id);
    if (!rows.length) return null;
    let total = 0n;
    for (const row of rows) {
        if (typeof row.countDec !== 'string' || !/^[1-9]\d{0,18}$/.test(row.countDec)) return null;
        total += BigInt(row.countDec);
    }
    return total.toString();
}

// Personal facts must come from this connected account, never the monitor's
// first-online-account report. Recheck ownership before every upstream read.
async function readSnowyWish(provider, accountId, phase, checkAccess) {
    const unavailable = { available: false };
    const active = () => phase && phase === snowyWishPhase();
    if (!active()) return unavailable;
    const activities = await provider.getActivityDiscoveryList(accountId);
    checkAccess();
    if (!active() || !matches(uniqueById(activities, SNOWY_WISH_GROUP_ID), 0, 1, exchangeEndsAt)) return unavailable;
    const group = await provider.getActivityGroupSnapshot(accountId, SNOWY_WISH_GROUP_ID, '');
    checkAccess();
    if (!active() || group?.id !== SNOWY_WISH_GROUP_ID || !matches(group, 0, 1, exchangeEndsAt)) return unavailable;
    const scannedAt = Date.now();
    const summary = getSnowyWishSummary({ online: { available: true, activities, groups: [group], scannedAt } }, scannedAt);
    if (!summary) return unavailable;
    let bag;
    try { bag = await provider.getBag(accountId); } catch { /* Inventory can be unavailable independently. */ }
    checkAccess();
    if (!active()) return unavailable;
    const state = { available: true, ...summary, starDust: inventoryCount(bag, 1055) };
    if (phase === 'main') {
        const info = currentShareOf(group.children, scannedAt, Date.now());
        const score = info?.scoreVerified === true && Number.isSafeInteger(info.currentScore)
            && info.currentScore >= 0 ? info.currentScore : null;
        state.currentScore = score;
        state.nextThreshold = score !== null && summary.shareMilestones?.length === thresholds.size
            ? [...thresholds].find(value => value > score) ?? null : null;
        state.tickets = inventoryCount(bag, 1056);
    }
    return state;
}

function snowyItemName(id) {
    return names.get(id) || require('../config/gameConfig').getItemById(id)?.name || `物品 #${id}`;
}

module.exports = {
    snowyItemName, mainEndsAt, exchangeEndsAt, startsAt, offerIds, offerFor,
    getSnowyWishSummary, snowyWishPhase, readSnowyWish,
    SNOWY_WISH_GROUP_ID, SNOWY_WISH_DRAW_ID, SNOWY_WISH_EXCHANGE_ID, SNOWY_WISH_SHARE_ID, SNOWY_WISH_DROP_ID,
    SNOWY_WISH_ACTIVITY_IDS,
};
