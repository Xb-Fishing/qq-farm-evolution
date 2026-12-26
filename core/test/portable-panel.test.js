'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');

test('thread workers retain the original default share file, but custom data stays isolated', async () => {
    const paths = require.resolve('../src/config/runtime-paths');
    const dir = path.resolve(os.tmpdir(), 'fixture', 'core');
    const shared = path.join(dir, 'share.txt');
    async function share(data, value) {
        const worker = new Worker(`
            const { parentPort, workerData } = require('node:worker_threads');
            parentPort.postMessage(require(workerData).getShareFilePath());
        `, { eval: true, workerData: paths, env: { FARM_DATA_DIR: data, FARM_PANEL_SHARE_FILE: value } });
        try {
            const [file] = await once(worker, 'message');
            return file;
        } finally { await worker.terminate(); }
    }
    assert.equal(await share(path.join(dir, 'data'), shared), shared);
    assert.equal(await share(path.join(dir, 'other'), shared), path.join(dir, 'other/share.txt'));
    assert.equal(await share(path.join(dir, 'data'), path.join(dir, 'elsewhere')), path.join(dir, 'data/share.txt'));
});

test('managed panel only offers published upgrades and never requests a terminal during startup', async t => {
    const panel = require('../src/runtime/portable-update-client');
    const updater = require('../src/services/program-update');
    const releases = require('../src/services/portable-release');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-check-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const root = path.resolve(__dirname, '../..');
    const published = 'b'.repeat(40);
    const remote = require('node:url').format({ protocol: 'https:', hostname: 'github.com', pathname: '/Xb-Fishing/qq-farm-evolution.git' });
    t.mock.method(require('node:child_process'), 'execFileSync', (cmd, args) => {
        assert.equal(cmd, 'git');
        if (args.join(' ') === 'remote get-url origin') return remote;
        assert.equal(args.join(' '), 'rev-parse HEAD');
        return 'a'.repeat(40);
    });
    t.mock.method(panel, 'managed', () => true);
    t.mock.method(panel, 'available', () => false);
    let tagged = false;
    t.mock.method(releases, 'checkRelease', async (repo, head, version) => {
        assert.deepEqual([repo, head, version], [root, published, '99.0.1']);
        return tagged;
    });
    const options = { root, dataDir, readRemoteHead: async () => published, readTargetVersion: async () => '99.0.1' };
    if (updater.isLocalSource?.(root)) {
        assert.throws(() => updater.begin(options), /upstream_disabled_local_only/);
        return;
    }
    assert.equal((await updater.check(options)).phase, 'current');
    assert.throws(() => updater.begin(options), /check_update_first/);
    tagged = true;
    assert.equal((await updater.check(options)).phase, 'available');
    assert.throws(() => updater.begin(options), /manager_starting/);
    assert.equal(updater.lockHeld(dataDir), false);
});
