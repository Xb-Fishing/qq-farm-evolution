'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWxRestartCoordinator } = require('../src/runtime/wx-restart-handoff');
const { createPortableAccounts, trackThread } = require('../src/runtime/portable-accounts');

const source = { targetCommit: 'a'.repeat(40), nonce: 'one-time-replacement',
    oldPid: 30, oldStartTicks: 'instance-identifier-30' };
const wx = (id, extra) => ({ id, username: 'owner', platform: 'wx', wxid: `wx-${  id}`,
    credentialGeneration: `cred-${  id}`, sessionGeneration: `session-${  id}`,
    autoLogin: true, code: `old-${  id}`, loginBuffer: `buffer-${  id}`, ...extra });
const FakeThread = trackThread(class { postMessage() {} });
function worker(a) {
    const thread = new FakeThread();
    thread.postMessage({ type: 'start', config: { code: a.code, platform: a.platform } });
    return { status: { connection: { connected: true }, status: { platform: a.platform, gid: a.gid } },
        process: thread, stopping: false, credentialGeneration: a.credentialGeneration, sessionGeneration: a.sessionGeneration };
}
const mixed = () => [wx('1'), wx('2', { rescan: true }), wx('3', { autoLogin: false, platform: 'qq' })];

function fixture(accounts = mixed()) {
    const clock = { time: 100000, commit: source.targetCommit };
    const calls = { codes: [], starts: [], saved: [] };
    const now = () => clock.time;
    const byId = id => accounts.find(a => a.id === id);
    function context() {
        const workers = {};
        const store = {
            getAccounts: () => ({ accounts: structuredClone(accounts) }),
            isAccountAutoLogin: a => a.autoLogin !== false,
            getAutoCodeRefresh: id => ({ enabled: !!byId(id).enabled }),
            addOrUpdateAccount(patch) { calls.saved.push(patch.id); Object.assign(byId(patch.id), patch); },
        };
        const reminder = { needsRescan: id => !!byId(id).rescan, getScanCheckpoint: id => byId(id).checkpoint };
        const autoCodeRefresh = {
            getRecovery: id => byId(id).recovering,
            isCredentialBlocked: reminder.needsRescan,
            prepareRestartCode: async id => {
                calls.codes.push(id);
                return { code: `fresh-${  id}`, generation: 4 };
            },
            isRestartGenerationCurrent: (id, generation) => generation === 4 && !byId(id).changed,
        };
        return {
            runtimeMode: 'thread', workers, store, autoCodeRefresh, reminder, autoStart: true,
            dataProvider: { canCleanStoppedAccount: id => !workers[id] && !byId(id).pending,
                hasCodeRefresh: id => !!byId(id).pending },
            wxRestart: createWxRestartCoordinator({ runtimeMode: 'thread', workers, getAccounts: store.getAccounts,
                isAutoLogin: store.isAccountAutoLogin, autoCodeRefresh, now }),
            withAccountCredentialLock: (_owner, _id, fn) => fn(),
            startWorker(a, options) {
                calls.starts.push([a.id, a.code]);
                workers[a.id] = worker(a);
                workers[a.id].status = null;
                options.onWorkerRegistered(workers[a.id]);
                return true;
            },
        };
    }
    const old = context();
    for (const a of accounts) if (a.autoLogin && !a.rescan) old.workers[a.id] = worker(a);
    const next = context();
    const make = pid => createPortableAccounts({ pid, head: () => clock.commit, now });
    const current = make(source.oldPid);
    const engine = current.attach(old);
    engine.started();
    const target = make(31);
    return { accounts, old, next, calls, current, sourceEngine: engine, target, clock, make };
}

test('portable update exchanges only connected WX accounts and waits for the exact target worker', async () => {
    const { current, target, next, calls, accounts } = fixture();
    const packet = JSON.parse(JSON.stringify(await current.prepare(source)));
    assert.equal(await current.validate(packet), true);
    assert.deepEqual(calls.codes, ['1']);
    assert.deepEqual(calls.saved, []);
    target.seed(packet, source);
    assert.throws(() => target.seed(packet, source));
    const engine = target.attach(next);
    assert.equal(await engine.resume(), true);
    assert.deepEqual(calls.starts, [['1', 'fresh-1']]);
    assert.deepEqual(calls.saved, ['1']);
    assert.deepEqual(accounts.slice(1), mixed().slice(1));
    await assert.rejects(engine.resume());
    await assert.rejects(target.verify(packet), /portable_accounts_pending/);
    engine.started();
    await assert.rejects(target.verify(packet), /portable_accounts_pending/);
    next.workers['1'].status = { connection: { connected: true } };
    assert.equal(await target.verify(packet), true);
    next.workers['1'] = worker(accounts[0]);
    await assert.rejects(target.verify(packet));
});

test('an empty roster, paused accounts and waiting for a rescan all cross without a login', async () => {
    for (const accounts of [[], mixed().slice(1)]) {
        const { current, target, next, calls } = fixture(accounts);
        const packet = await current.prepare(source);
        target.seed(packet, source);
        const engine = target.attach(next);
        await engine.resume();
        engine.started();
        assert.equal(await target.verify(packet), true);
        assert.deepEqual(calls, { codes: [], starts: [], saved: [] });
        if (accounts.length) {
            accounts[0].rescan = false;
            await assert.rejects(target.verify(packet));
        }
    }
});

test('unknown connections, unsupported accounts, pending recovery and paused live accounts block before exchange', async () => {
    for (const mutate of [
        f => { f.old.runtimeMode = 'persistent'; },
        f => { f.accounts[0].platform = 'qq'; },
        f => { f.old.workers['1'].status = null; },
        f => { delete f.old.workers['1']; },
        f => { f.accounts[0].recovering = true; },
        f => { f.accounts[0].checkpoint = {}; },
        f => { f.accounts[0].pending = true; },
        f => { f.old.workers['2'] = worker(f.accounts[1]); },
        f => { f.old.workers['3'] = worker(f.accounts[2]); },
        f => { f.old.workers['1'].sessionGeneration = 'different'; },
        f => { f.old.workers['1'].wsError = {}; },
    ]) {
        const f = fixture();
        mutate(f);
        await assert.rejects(f.current.prepare(source));
        assert.deepEqual(f.calls.codes, []);
    }
});

test('handoff diagnostics identify the failed check without changing rejection or disclosing account data', async () => {
    const { EventEmitter } = require('node:events');
    const file = require.resolve('../src/runtime/portable-update-client');
    const load = require('node:vm').compileFunction(require('node:fs').readFileSync(file, 'utf8'),
        ['module', 'require', '__dirname', 'process'], { filename: file });
    const foreign = () => { throw Object.assign(new Error('untrusted\nsecond line'), { blocker: 'recovery' }); };
    for (const [stage, blocker] of [
        ['prepare', 'worker_missing'], ['prepare', 'rescan_busy'], ['prepare', 'recovery'],
        ['prepare', 'connection_pending'], ['prepare', 'unknown'], ['prepare_validate', 'worker_stopping'],
        ['stop_validate', 'generation_changed'], ['stop_record', 'unknown'], ['closed', 'unknown'],
    ]) {
        const f = fixture();
        const messages = [];
        const output = [];
        let detached = false;
        const proc = Object.assign(new EventEmitter(), { pid: source.oldPid, connected: true, argv: [],
            env: { FARM_PANEL_CHILD: '1' }, send: msg => messages.push(msg) });
        const mod = {};
        load(mod, name => {
            if (name === './portable-accounts') return { ...require('../src/runtime/portable-accounts'), ...f.current };
            if (name === 'node:child_process') return { execFileSync: () => source.targetCommit };
            if (name === 'node:fs') return { writeSync(fd, line) {
                if (stage === 'closed') foreign();
                output.push([fd, line]);
            } };
            return require(name);
        }, require('node:path').dirname(file), proc);
        const client = mod.exports;
        const instance = source.oldStartTicks;
        const send = (kind, fields) => proc.emit('message', { kind, instance, ...fields });
        client.launch('fixture');
        send('boot');
        await client.beforeStart(() => { detached = true; });
        client.listening({ listening: true, address: () => ({ port: 1 }) });
        await client.ready();
        send('accepted');
        if (blocker === 'worker_missing') delete f.old.workers['1'];
        else if (blocker === 'rescan_busy') f.old.workers['2'] = worker(f.accounts[1]);
        else if (blocker === 'recovery') f.accounts[0].recovering = true;
        else if (blocker === 'connection_pending') f.old.workers['1'].status = null;
        else if (stage === 'prepare_validate') {
            const { validate } = f.current;
            f.current.validate = packet => {
                f.old.workers['1'].stopping = true;
                return validate(packet);
            };
        } else if (stage === 'stop_record') f.current.stoppedForRollback = foreign;
        else if (blocker === 'unknown') f.old.store.getAccounts = foreign;
        send('prepare', { expected: source });
        await new Promise(resolve => setImmediate(resolve));
        if (stage.startsWith('stop_')) {
            assert.equal(messages.at(-1).kind, 'prepared');
            assert.deepEqual(output, []);
            if (stage === 'stop_validate') f.old.workers['1'].sessionGeneration = 'changed';
            send('stop', { switchOver: true });
            await new Promise(resolve => setImmediate(resolve));
        }
        assert.equal(detached, false);
        assert.equal(client.available(), true);
        assert.deepEqual(messages.at(-1), { kind: 'rejected', instance });
        assert.deepEqual(output, stage === 'closed' ? [] : [[2, `[panel-update] child_rejected stage=${stage} blocker=${blocker}\n`]]);
    }
});

test('target requires a live envelope, an independently supplied source identity, exact Git HEAD and unchanged packet', async () => {
    const { current, target, clock, make } = fixture();
    const packet = await current.prepare(source);
    for (const change of [{ nonce: 'another-valid-nonce' }, { oldPid: 29 },
        { oldStartTicks: 'other-instance-identifier' }, { targetCommit: 'f'.repeat(40) }])
        assert.throws(() => target.seed(packet, { ...source, ...change }));
    assert.throws(() => make(30).seed(packet, source));
    const corrupt = structuredClone(packet);
    corrupt.accounts[0].code = 'forged';
    await assert.rejects(current.validate(corrupt));
    assert.throws(() => target.seed(corrupt, source));
    clock.commit = 'b'.repeat(40);
    assert.throws(() => target.seed(packet, source));
    clock.commit = source.targetCommit;
    clock.time = packet.expiresAt;
    assert.throws(() => target.seed(packet, source));
    await assert.rejects(current.validate(packet));
});

test('a changed owner, authorization, recovery setting or roster invalidates the whole handoff before any login', async () => {
    for (const mutate of [
        a => { a[0].username = 'other'; }, a => { a[0].credentialGeneration = 'new'; },
        a => { a[0].sessionGeneration = 'new'; }, a => { a[1].rescan = false; },
        a => { a[2].enabled = true; }, a => { a.pop(); }, a => { a.push(wx('4')); },
    ]) {
        const f = fixture();
        const packet = await f.current.prepare(source);
        f.target.seed(packet, source);
        mutate(f.accounts);
        await assert.rejects(f.current.validate(packet));
        await assert.rejects(f.target.attach(f.next).resume(), /restore_failed/);
        assert.deepEqual(f.calls.saved, []);
        assert.deepEqual(f.calls.starts, []);
    }
});

test('waiting for a credential lock cannot authorize expired or superseded Codes or fall back to old ones', async () => {
    for (const mutate of [
        (f, p) => { f.clock.time = p.expiresAt; },
        f => { f.accounts[0].credentialGeneration = 'changed'; },
        f => { f.accounts[0].autoLogin = false; },
        f => { f.accounts[0].rescan = true; },
    ]) {
        const f = fixture();
        const packet = await f.current.prepare(source);
        f.target.seed(packet, source);
        f.next.withAccountCredentialLock = async (_who, _id, run) => { mutate(f, packet); return run(); };
        const engine = f.target.attach(f.next);
        await assert.rejects(engine.resume(), /restore_failed/);
        assert.deepEqual(f.calls.saved, []);
        assert.deepEqual(f.calls.starts, []);
        await assert.rejects(f.target.verify(packet));
    }
});

test('only a connected QQ worker with the exact dispatched Code and farm identity can migrate', async () => {
    const qq = () => wx('4', { platform: 'qq', gid: '400', wxid: '', loginBuffer: '', code: 'same-qq-code' });
    for (const change of [
        f => { f.accounts[0].code = 'new'; },
        f => { f.accounts[0].gid = '401'; },
        f => { f.old.workers['4'].status.status.platform = 'wx'; },
        f => { f.old.workers['4'].status.status.gid = ''; },
        f => { f.old.workers['4'].process = {}; },
        f => { f.old.workers['4'].status.connection.connected = false; },
    ]) {
        const f = fixture([qq()]);
        change(f);
        await assert.rejects(f.current.prepare(source));
        assert.deepEqual(f.calls.starts, []);
    }
    const f = fixture([qq()]);
    const packet = await f.current.prepare(source);
    assert.equal(JSON.stringify(packet).includes('same-qq-code'), false);
    assert.equal(packet.accounts.length, 0);
    f.target.seed(packet, source);
    const engine = f.target.attach(f.next);
    await engine.resume();
    engine.started();
    assert.deepEqual(f.calls, { codes: [], starts: [['4', 'same-qq-code']], saved: [] });
    await assert.rejects(f.target.verify(packet), /pending/);
    const live = f.next.workers['4'];
    live.status = worker(qq()).status;
    assert.equal(await f.target.verify(packet), true);
    live.status.status.gid = 'wrong';
    await assert.rejects(f.target.verify(packet));
    f.accounts[0].autoLogin = false;
    await assert.rejects(f.current.validate(packet));
});

test('rollback and one-time handoff are mutually exclusive', async () => {
    const f = fixture([]);
    const packet = await f.current.prepare(source);
    f.target.markRollback();
    assert.throws(() => f.target.seed(packet, source));
    const runtime = f.target.attach(f.next);
    assert.equal(runtime.rollback, true);
    assert.equal(runtime.seeded, false);
    assert.throws(() => f.target.markRollback());
    const other = f.make(33);
    other.seed(packet, source);
    assert.throws(() => other.markRollback());
});

test('real thread startup uses the correct QQ and WX credentials, with no second exchange or handoff file', async t => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { EventEmitter } = require('node:events');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'portable-start-'));
    process.env.FARM_DATA_DIR = dir;
    process.env.FARM_PRIVATE_CONFIG_FILE = path.join(dir, 'private.json');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = require('../src/models/store');
    const adapter = require('../src/services/wx-login-adapter');
    const requests = [];
    let refuse = false;
    const starts = [];
    t.mock.method(adapter, 'getFarmCode', async wxid => {
        requests.push(wxid);
        if (refuse) throw new Error('temporary failure');
        return { Success: true, Data: { code: 'new-code' } };
    });
    for (const id of ['1', '2', '3']) store.addOrUpdateAccount({
        platform: 'wx', username: 'owner', wxid: `wx-${  id}`, loginBuffer: `mock-${  id}`,
        wxDefaultsApplied: true, code: `old-${  id}`,
    });
    store.addOrUpdateAccount({ id: '3', autoLogin: false });
    store.addOrUpdateAccount({ platform: 'qq', gid: '400', code: 'stored-qq', username: 'owner' });
    class Thread extends EventEmitter {
        postMessage(msg) { if (msg.type === 'start') starts.push(msg.config.code); }
    }
    const reminder = {
        needsRescan: id => id === '2', getScanCheckpoint: () => null,
        startMaintenanceSweep() {}, stopMaintenanceSweep() {},
    };
    const file = require.resolve('../src/runtime/runtime-engine');
    const local = require('node:module').createRequire(file);
    function engine(portable) {
        const mod = {};
        const load = require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'),
            ['module', 'require', '__dirname'], { filename: file });
        load(mod, name => {
            if (name === 'node:worker_threads') return { Worker: Thread };
            if (name === './portable-accounts') return portable;
            if (name === '../services/wx-login-reminder') return { getSharedWxLoginReminder: () => reminder };
            return local(name);
        }, path.dirname(file));
        return mod.exports.createRuntimeEngine({ runtimeMode: 'thread', processRef: { connected: true, env: {} } });
    }
    const current = createPortableAccounts({ pid: source.oldPid });
    const target = createPortableAccounts({ pid: 31, head: () => source.targetCommit });
    const old = engine(current);
    t.after(() => old.detachAll());
    await old.start({ startAdminServer: false, autoStartAccounts: false });
    assert.equal(old.startWorker(store.getAccounts().accounts[0]), true);
    old.workers['1'].status = { connection: { connected: true } };
    assert.equal(old.startWorker(store.getAccounts().accounts[3]), true);
    const profile = { connection: { connected: true }, status: { platform: 'qq', gid: '400' } };
    old.workers['4'].status = profile;
    const handoff = await current.prepare(source);
    await old.detachAll();
    target.seed(handoff, source);
    const updated = engine(target);
    t.after(() => updated.detachAll());
    await updated.start({ startAdminServer: false });
    assert.deepEqual(requests, ['wx-1']);
    assert.deepEqual(starts, ['old-1', 'stored-qq', 'new-code', 'stored-qq']);
    assert.deepEqual(Object.keys(updated.workers), ['1', '4']);
    assert.equal(fs.existsSync(path.join(dir, 'wx-restart-handoffs')), false);
    await assert.rejects(target.verify(handoff), /portable_accounts_pending/);
    updated.workers['1'].status = { connection: { connected: true } };
    await assert.rejects(target.verify(handoff), /portable_accounts_pending/);
    updated.workers['4'].status = profile;
    assert.equal(await target.verify(handoff), true);
    await updated.detachAll();

    // The replacement may have already consumed the WX Code. The prior
    // runtime can request a fresh one, but must never fall back to this one.
    refuse = true;
    store.addOrUpdateAccount({ id: '4', autoLogin: false });
    store.addOrUpdateAccount({ id: '1', wxDefaultsApplied: false });
    for (const enabled of [false, true]) {
        store.setAutoCodeRefresh('1', { enabled, intervalMinutes: 10 });
        const fallback = createPortableAccounts();
        fallback.markRollback();
        const previous = engine(fallback);
        try {
            await previous.start({ startAdminServer: false });
            assert.deepEqual(Object.keys(previous.workers), []);
            assert.equal(store.getAutoCodeRefresh('1').enabled, enabled);
            const tasks = require('../src/services/scheduler').getSchedulerRegistrySnapshot('auto_code_refresh')
                .schedulers.flatMap(s => s.tasks.map(task => task.name));
            assert.equal(tasks.filter(name => name === 'relogin_1').length, enabled ? 1 : 0);
            assert.equal(store.getAccounts().accounts[0].wxDefaultsApplied, false);
        } finally { await previous.detachAll(); }
    }
    assert.deepEqual(requests, ['wx-1', 'wx-1', 'wx-1']);
});

test('only an explicit stop followed by exit crosses an update without restarting that account', async () => {
    const qq = wx('4', { platform: 'qq', gid: '400', wxid: '', loginBuffer: '' });
    const f = fixture([wx('1'), qq, wx('3', { autoLogin: false }), wx('2')]);
    for (const id of ['1', '4']) {
        const { EventEmitter } = require('node:events');
        const thread = f.old.workers[id].process = new EventEmitter();
        f.sourceEngine.stopping(id);
        f.old.workers[id].stopping = true;
        delete f.old.workers[id];
        await assert.rejects(f.current.prepare(source));
        thread.emit('exit', 0);
    }
    const packet = JSON.parse(JSON.stringify(await f.current.prepare(source)));
    assert.deepEqual(packet.expected.map(a => a.state), ['stopped', 'wx', 'paused', 'stopped']);
    assert.deepEqual(f.calls.codes, ['2']);
    assert.equal(JSON.stringify(packet).includes('old-4'), false);
    const saved = f.current.stoppedForRollback(packet);
    assert.equal(saved.length, 2);
    const rollback = f.make(33);
    rollback.markRollback(saved);
    const original = rollback.attach(f.next);
    assert.ok(original.isStopped(f.accounts[0]));
    assert.ok(!original.isStopped({ ...f.accounts[0], sessionGeneration: 'replaced' }));
    f.target.seed(packet, source);
    const next = f.target.attach(f.next);
    await next.resume();
    next.started();
    f.next.workers['2'].status = { connection: { connected: true } };
    assert.equal(await f.target.verify(packet), true);
    assert.deepEqual(f.calls.starts, [['2', 'fresh-2']]);
    assert.ok(next.isStopped(qq) && next.isStopped(f.accounts[0]));
    assert.equal(qq.autoLogin, true);
    assert.equal(f.accounts[0].autoLogin, true);
    f.next.autoCodeRefresh.prepareRestartCode = async () => ({ code: 'another-new-code', generation: 4 });
    const again = await f.target.prepare({ ...source, oldPid: 31, nonce: 'next-installation-proof' });
    assert.deepEqual(again.expected.map(a => a.state), ['stopped', 'wx', 'paused', 'stopped']);
    next.workerStarted('4');
    await assert.rejects(f.target.validate(again));
});

test('a stale exit or another pending operation cannot authorize a stopped account handoff', async () => {
    const { EventEmitter } = require('node:events');
    for (const change of ['restart', 'pending', 'recovery', 'owner', 'credential', 'session', 'scan', 'newWorker']) {
        const f = fixture([wx('1')]);
        const a = f.accounts[0];
        const old = f.old.workers['1'];
        const thread = old.process = new EventEmitter();
        f.sourceEngine.stopping('1');
        old.stopping = true;
        delete f.old.workers['1'];
        if (change === 'restart') f.sourceEngine.workerStarted('1');
        thread.emit('exit', 0);
        if (change === 'pending') a.pending = true;
        if (change === 'recovery') a.recovering = true;
        if (change === 'owner') a.username = 'different';
        if (change === 'credential') a.credentialGeneration = 'different';
        if (change === 'session') a.sessionGeneration = 'different';
        if (change === 'scan') a.checkpoint = {};
        if (change === 'newWorker') f.old.workers['1'] = worker(a);
        await assert.rejects(f.current.prepare(source), change);
        assert.deepEqual(f.calls.codes, []);
    }
});

test('a stop during startup survives an update only after startup and thread exit are both confirmed', async () => {
    const { EventEmitter } = require('node:events');
    for (const platform of ['qq', 'wx']) {
        const account = wx('1', { platform, gid: '100' });
        const f = fixture([account, wx('2')]);
        const boot = f.current.attach(f.old);
        const old = f.old.workers['1'];
        const thread = old.process = new EventEmitter();
        boot.stopping('1');
        old.stopping = true;
        delete f.old.workers['1'];
        await assert.rejects(f.current.prepare(source), /portable_accounts_unsupported/);
        thread.emit('exit', 0);
        await assert.rejects(f.current.prepare(source), /portable_accounts_unsupported/);
        boot.started();
        const packet = await f.current.prepare(source);
        assert.deepEqual(packet.expected.map(a => a.state), ['stopped', 'wx']);
        assert.deepEqual(f.calls.codes, ['2']);
        assert.equal(account.autoLogin, true);
    }
});

test('pending exit suppresses keepalive only for the matching authorization and never substitutes for exit', async () => {
    const { EventEmitter } = require('node:events');
    const f = fixture([wx('1')]);
    const boot = f.current.attach(f.old);
    const old = f.old.workers['1'];
    const thread = old.process = new EventEmitter();
    boot.stopping('1');
    old.stopping = true;
    boot.started();
    assert.equal(boot.skipRefresh(f.accounts[0]), true);
    assert.equal(boot.skipRefresh({ ...f.accounts[0], credentialGeneration: 'other' }), false);
    assert.equal(boot.isStopped(f.accounts[0]), false);
    delete f.old.workers['1'];
    await assert.rejects(f.current.prepare(source));
    assert.deepEqual(f.calls.codes, []);
    boot.detached();
    thread.emit('exit', 0);
    boot.started();
    await assert.rejects(f.current.prepare(source));
    const next = f.current.attach(f.old);
    next.started();
    await assert.rejects(f.current.prepare(source));
});

test('an explicit cancellation of a workerless retry waits for exchange, recovery and restart to settle', async () => {
    for (const change of ['cancel', 'missing', 'waiting', 'no exchange', 'new authorization', 'new session', 'scan']) {
        const f = fixture([wx('1')]);
        const account = f.accounts[0];
        delete f.old.workers['1'];
        account.recovering = change === 'missing' ? null : { state: change === 'waiting' ? 'waiting' : 'retrying' };
        account.pending = change !== 'no exchange';
        f.old.autoCodeRefresh.hasCodeRefresh = id => id === '1' && account.pending;
        f.sourceEngine.stopping('1');
        await assert.rejects(f.current.prepare(source));
        account.recovering = null;
        if (account.pending) await assert.rejects(f.current.prepare(source));
        account.pending = false;
        f.old.dataProvider.canCleanStoppedAccount = () => false;
        await assert.rejects(f.current.prepare(source));
        f.old.dataProvider.canCleanStoppedAccount = () => true;
        if (change === 'new authorization') account.credentialGeneration = 'changed';
        if (change === 'new session') account.sessionGeneration = 'changed';
        if (change === 'scan') account.checkpoint = {};
        if (change === 'cancel') {
            const packet = await f.current.prepare(source);
            assert.equal(packet.expected[0].state, 'stopped');
            assert.equal(f.sourceEngine.skipRefresh(account), true);
        } else {
            await assert.rejects(f.current.prepare(source), change);
        }
        assert.deepEqual(f.calls.codes, []);
    }
});
