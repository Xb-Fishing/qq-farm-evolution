'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const source = { targetCommit: 'a'.repeat(40), nonce: 'one-time-replacement',
    oldPid: 30, oldStartTicks: 'instance-identifier-30' };

test('panel stop in a multi-account boot and stop during a later retry both survive the portable handoff', async t => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'portable-stop-'));
    process.env.FARM_DATA_DIR = dir;
    process.env.FARM_PRIVATE_CONFIG_FILE = path.join(dir, 'private.json');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = require.resolve('../src/runtime/runtime-engine');
    const local = require('node:module').createRequire(file);
    const store = local('../models/store');
    const adapter = local('../services/wx-login-adapter');
    const scheduler = local('../services/scheduler');
    const { createPortableAccounts } = require('../src/runtime/portable-accounts');
    const current = createPortableAccounts({ pid: source.oldPid, now: () => Date.now() });
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.UTC(2026, 4, 12, 2) });
    const started = [];
    const requests = [];
    // Hold one startup exchange and later one automatic retry in flight.
    let finish;
    let waitFor = 3;
    t.mock.method(adapter, 'getFarmCode', async wxid => {
        requests.push(wxid);
        if (requests.length === waitFor) await new Promise(resolve => { finish = resolve; });
        return { Success: true, Data: { code: `temp-${requests.length}` } };
    });
    t.mock.method(adapter, 'keepWxCredentialAlive', async () => assert.fail('no renewal expected'));
    for (const id of ['1', '2', '3']) {
        store.addOrUpdateAccount({
            platform: 'wx', username: 'owner', wxid: `user-${id}`, loginBuffer: `mock-${id}`,
            wxDefaultsApplied: true, refreshtoken: `test-${id}`, wxCredentialExpiresAt: Date.now() + 14400000,
        });
        store.setAutoCodeRefresh(id, { enabled: true, intervalMinutes: 1 });
    }
    class Thread extends EventEmitter {
        constructor(_file, { workerData }) { super(); this.id = workerData.accountId; }
        postMessage(msg) {
            if (msg.type === 'start') started.push(this.id);
            if (msg.type === 'stop' && this.id !== '2') this.emit('exit', 0);
            if (msg.type === 'watchdog_ping') this.emit('message', { type: 'watchdog_pong' });
        }
    }
    const reminder = {
        needsRescan: () => false, getScanCheckpoint: () => null,
        startMaintenanceSweep() {}, stopMaintenanceSweep() {},
    };
    let panel;
    const mod = {};
    const load = require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'),
        ['module', 'require', '__dirname'], { filename: file });
    load(mod, name => {
        if (name === 'node:worker_threads') return { Worker: Thread };
        if (name === './portable-accounts') return current;
        if (name === '../services/wx-login-reminder') return { getSharedWxLoginReminder: () => reminder };
        if (name === './relogin-reminder') return { createReloginReminderService: () => ({
            getOfflineAutoDeleteMs: () => Infinity, triggerOfflineReminder() {},
        }) };
        return local(name);
    }, path.dirname(file));
    const engine = mod.exports.createRuntimeEngine({ runtimeMode: 'thread', processRef: { connected: true, env: {} },
        startAdminServer: provider => { panel = provider; } });
    t.after(async () => { await engine.detachAll(); scheduler.createScheduler('worker_manager').clearAll(); });
    const boot = engine.start();
    await new Promise(setImmediate);
    assert.deepEqual(started, ['1', '2']);
    assert.equal(await panel.stopAccount('1'), true);
    const delayed = engine.workers['2'].process;
    assert.equal(await panel.stopAccount('2'), true);
    await assert.rejects(current.prepare(source), /portable_accounts_unsupported/);
    finish();
    await boot;
    engine.workers['3'].status = { connection: { connected: true } };
    const tasks = () => scheduler.getSchedulerRegistrySnapshot('auto_code_refresh')
        .schedulers.flatMap(s => s.tasks.map(t => t.name)).filter(name => name.startsWith('wx_keepalive_'));
    await assert.rejects(current.prepare(source));
    delayed.emit('exit', 0);
    const packet = await current.prepare(source);
    assert.deepEqual(tasks(), ['wx_keepalive_3']);
    assert.deepEqual(packet.expected.map(a => a.state), ['stopped', 'stopped', 'wx']);
    assert.deepEqual(requests, ['user-1', 'user-2', 'user-3', 'user-3']);
    assert.deepEqual(started, ['1', '2', '3']);
    assert.ok(store.getAccounts().accounts.every(store.isAccountAutoLogin));
    waitFor = 5;
    engine.workers['3'].process.emit('message', { type: 'ws_reconnect_failed', reason: 'fixture' });
    t.mock.timers.tick(60000);
    await new Promise(setImmediate);
    assert.equal(engine.workers['3'], undefined);
    assert.equal(panel.getAccounts().accounts[2].recovery.state, 'retrying');
    assert.equal(await panel.stopAccount('3'), true);
    await assert.rejects(current.prepare(source));
    finish();
    await new Promise(setImmediate);
    assert.equal(panel.hasCodeRefresh('3'), false);
    assert.deepEqual(tasks(), []);
    const next = await current.prepare(source);
    assert.deepEqual(next.expected.map(a => a.state), ['stopped', 'stopped', 'stopped']);
    assert.equal(next.accounts.length, 0);
    assert.deepEqual(started, ['1', '2', '3']);
    assert.deepEqual(requests, ['user-1', 'user-2', 'user-3', 'user-3', 'user-3']);
    assert.equal(store.getAccounts().accounts[2].code, 'temp-3');
});
