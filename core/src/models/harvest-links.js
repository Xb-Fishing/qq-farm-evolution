const { randomUUID } = require('node:crypto');

function accountPlatform(account) {
    return String(account.platform || 'qq').trim().toLowerCase();
}

function sharesHarvestLinkScope(alt, main) {
    return typeof alt.username === 'string' && !!alt.username.trim()
        && alt.username === main.username && accountPlatform(alt) === accountPlatform(main);
}

function hasSameHarvestIdentity(alt, main) {
    const identityMatches = ['gid', 'openId', 'wxid'].some(field => {
        const id = String(alt[field] || '').trim();
        return id && id !== '0' && id === String(main[field] || '').trim();
    });
    if (identityMatches || accountPlatform(alt) !== 'qq') return identityMatches;
    const qq = String(alt.qq || alt.uin || '').trim();
    return qq && qq !== '0' && qq === String(main.qq || main.uin || '').trim();
}

// Only a change of the account's stable player identity may break a harvest
// link. QQ uses qq/uin, WeChat uses openId/wxid; gid is the next fallback.
// Fields that can be refreshed per login (openId on some QQ paths) must not
// invalidate links while a stable identifier still exists and matches.
function harvestIdentityChanged(previous, next) {
    const value = (account, fields) => fields
        .map(field => String(account[field] || '').trim())
        .find(row => row && row !== '0') || '';
    const platform = String(previous.platform || next.platform || '').trim().toLowerCase();
    const fields = platform === 'qq'
        ? ['qq', 'uin', 'gid', 'openId']
        : platform === 'wx'
            ? ['openId', 'wxid', 'gid', 'qq', 'uin']
            : ['qq', 'uin', 'openId', 'wxid', 'gid'];
    const previousGid = value(previous, ['gid']);
    const nextGid = value(next, ['gid']);
    if (previousGid && nextGid && previousGid !== nextGid) return true;
    const before = value(previous, fields);
    const after = value(next, fields);
    return Boolean(before && after && before !== after);
}

function stripHarvestLinkFields(account) {
    const sanitized = { ...account };
    for (const field of ['harvestLink', 'harvestLinks', 'harvestLinkRole', 'mainAccountId', 'altAccountId', 'altAccountIds', 'eligibleMainAccountIds', 'linkId']) {
        delete sanitized[field];
    }
    return sanitized;
}

function normalizeHarvestLinks(input, accounts) {
    if (!Array.isArray(input)) return [];
    const byId = new Map(accounts.filter(Boolean).map(account => [String(account.id), account]));
    const sources = new Set();
    const destinations = new Set();
    return input.filter(link => {
        if (!link || typeof link.linkId !== 'string' || !link.linkId) return false;
        const { altAccountId, mainAccountId } = link;
        const alt = byId.get(altAccountId);
        const main = byId.get(mainAccountId);
        if (!alt || !main || altAccountId === mainAccountId || !sharesHarvestLinkScope(alt, main)
            || hasSameHarvestIdentity(alt, main) || sources.has(altAccountId)
            || destinations.has(altAccountId) || sources.has(mainAccountId)) return false;
        sources.add(altAccountId);
        destinations.add(mainAccountId);
        return true;
    }).map(({ altAccountId, mainAccountId, linkId }) => ({ altAccountId, mainAccountId, linkId }));
}

function getHarvestLinkSnapshot(links, accountId) {
    const outgoing = links.find(link => link.altAccountId === accountId);
    return {
        mainAccountId: outgoing?.mainAccountId || null,
        altAccountIds: links.filter(link => link.mainAccountId === accountId).map(link => link.altAccountId),
        linkId: outgoing?.linkId || null,
    };
}

function canLinkHarvestAccounts(alt, main, links) {
    return String(alt.id) !== String(main.id) && sharesHarvestLinkScope(alt, main)
        && !hasSameHarvestIdentity(alt, main)
        && !links.some(link => link.mainAccountId === String(alt.id) || link.altAccountId === String(main.id));
}

function createHarvestLink(altAccountId, mainAccountId) {
    return { altAccountId, mainAccountId, linkId: randomUUID() };
}

module.exports = {
    canLinkHarvestAccounts,
    createHarvestLink,
    getHarvestLinkSnapshot,
    harvestIdentityChanged,
    normalizeHarvestLinks,
    stripHarvestLinkFields,
};
