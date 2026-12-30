'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { format } = require('node:url');
const express = require('express');
const notice = require('../src/services/release-notice');
const { registerAdminSuperAdminRoutes } = require('../src/controllers/admin-super-admin-routes');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'farm-release-notice-'));
    fs.mkdirSync(path.join(root, 'core'));
    fs.writeFileSync(path.join(root, 'core/package.json'), '{"version":"2.16.3"}');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test('release notice shares lookups for 24 hours and writes no update state', async t => {
    const root = fixture(t);
    const day = 86400000;
    let now = 0;
    let reads = 0;
    let finish;
    let check = () => new Promise(resolve => { finish = resolve; });
    const readRelease = () => { reads++; return check(); };
    const lookup = notice.createReleaseNotice({ root, now: () => now, readRelease });
    const first = lookup();
    assert.equal(lookup(), first);
    await Promise.resolve();
    now = 1000;
    finish('2.17.0');
    const available = { latestVersion: '2.17.0' };
    assert.deepEqual(await first, available);
    now += day - 1;
    assert.deepEqual(await lookup(), available);
    assert.equal(reads, 1);
    now++;
    for (const version of ['2.16.3', '2.15.9', '2.17.0-rc.1']) {
        check = () => version;
        assert.equal(await lookup(), null);
        assert.equal(await lookup(), null);
        now += day;
    }
    check = () => { throw new Error('upstream detail'); };
    assert.equal(await lookup(), null);
    assert.equal(await lookup(), null);
    assert.equal(reads, 5);
    assert.equal(await notice.createReleaseNotice({ root, localOnly: () => true, readRelease })(), null);
    assert.equal(reads, 5);
    assert.deepEqual(fs.readdirSync(root), ['core']);
    assert.deepEqual(fs.readdirSync(path.join(root, 'core')), ['package.json']);
});

test('release notice reads the official HTTPS stable release and honors the installed source policy', async t => {
    const root = fixture(t);
    const core = path.join(root, 'core/package.json');
    fs.writeFileSync(core, '{"version":"2.16.3","private":true}');
    const fixtureRelease = { draft: false, prerelease: false, tag_name: 'v2.17.0' };
    const fetch = t.mock.method(global, 'fetch', async (url, options) => {
        const endpoint = new URL(url);
        assert.equal(endpoint.protocol, 'https:');
        assert.equal(endpoint.hostname, 'api.github.com');
        assert.match(endpoint.pathname, /\/releases\/latest$/);
        assert.equal(options.redirect, 'error');
        return { ok: true, json: async () => fixtureRelease };
    });
    const local = typeof require('../src/services/program-update').isLocalSource === 'function';
    assert.deepEqual(await notice.createReleaseNotice({ root })(), local ? null : { latestVersion: '2.17.0' });
    assert.equal(fetch.mock.callCount(), local ? 0 : 1);
    fixtureRelease.draft = true;
    assert.equal(await notice.createReleaseNotice({ root, localOnly: () => false })(), null);
    fixtureRelease.draft = false;
    fixtureRelease.prerelease = true;
    assert.equal(await notice.createReleaseNotice({ root, localOnly: () => false })(), null);
});

test('the real release notice route is admin-only, silently handles failure, and rejects POST', async t => {
    let fail = false;
    const read = t.mock.method(notice, 'readReleaseNotice', async () => {
        if (fail) throw new Error('never relay this detail');
        return { latestVersion: '2.17.0' };
    });
    const app = express();
    registerAdminSuperAdminRoutes({ app, requireAdminToken(req, res, next) {
        const role = req.get('x-fixture-role');
        if (!role) return res.sendStatus(401);
        req.currentUser = { role };
        next();
    }, requireSuperAdminRole: (_req, res) => res.sendStatus(403) });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }));
    const url = format({ protocol: 'http:', hostname: '127.0.0.1', port: server.address().port,
        pathname: '/api/admin/release-notice' });
    const get = role => fetch(url, role ? { headers: { 'x-fixture-role': role } } : {});
    assert.equal((await get()).status, 401);
    assert.equal((await get('user')).status, 403);
    assert.equal(read.mock.callCount(), 0);
    const response = await get('admin');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ok: true, notice: { latestVersion: '2.17.0' } });
    fail = true;
    assert.deepEqual(await (await get('super_admin')).json(), { ok: true, notice: null });
    assert.equal((await fetch(url, { method: 'POST' })).status, 404);
    assert.equal(read.mock.callCount(), 2);
});
