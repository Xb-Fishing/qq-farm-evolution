'use strict';

const path = require('node:path');
const { format } = require('node:url');
const { installedVersion, isNewer, stableVersion } = require('./program-version');

const ROOT = path.resolve(__dirname, '../../..');
const NOTICE_TTL = 24 * 60 * 60 * 1000;
const RELEASE_ENDPOINT = format({ protocol: 'https:', hostname: 'api.github.com',
    pathname: '/repos/Xb-Fishing/qq-farm-evolution/releases/latest' });

async function latestRelease() {
    const response = await fetch(RELEASE_ENDPOINT, {
        redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Accept: 'application/vnd.github+json' },
    });
    if (!response.ok) return null;
    const release = await response.json();
    const tag = release?.tag_name;
    if (release?.draft !== false || release?.prerelease !== false || typeof tag !== 'string'
        || tag.length > 81 || !tag.startsWith('v')) return null;
    const version = tag.slice(1);
    return stableVersion(version) ? version : null;
}

function createReleaseNotice({ root = ROOT, now = Date.now, readRelease = latestRelease,
    localOnly = candidate => require('./program-update').isLocalSource?.(candidate) === true } = {}) {
    let pending;
    let expiresAt = -Infinity;
    let notice = null;

    return function readNotice() {
        if (pending) return pending;
        if (now() < expiresAt) return Promise.resolve(notice);
        pending = Promise.resolve().then(async () => {
            if (localOnly(root)) return null;
            const currentVersion = installedVersion(root);
            if (!stableVersion(currentVersion)) return null;
            const latestVersion = await readRelease();
            return isNewer(currentVersion, latestVersion) ? { latestVersion } : null;
        }).catch(() => null).then(result => {
            notice = result;
            expiresAt = now() + NOTICE_TTL;
            pending = undefined;
            return result;
        });
        return pending;
    };
}

module.exports = { createReleaseNotice, readReleaseNotice: createReleaseNotice() };
