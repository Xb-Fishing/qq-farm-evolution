'use strict';

// A real fork/IPC and Git checkout for each role, without a panel, network or game account.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { supervise } = require('../src/runtime/portable-update-host');

function read(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function until(condition, message) {
    const deadline = Date.now() + 15000;
    while (!condition()) {
        if (Date.now() > deadline) assert.fail(message);
        await sleep(25);
    }
}

function git(root, ...args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = path.join(root, '.git', 'unused-config');
    return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
        '-c', `core.hooksPath=${  path.join(root, '.git', 'no-hooks')}`, ...args],
    { cwd: root, env, encoding: 'utf8', windowsHide: true }).trim();
}

// Serialized into each throwaway repository as its only service entry point.
function childMain({ mode, trace, port }) {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '..');
    const head = fs.readFileSync(path.join(root, 'tmp', 'commit'), 'utf8');
    let instance;
    let staleHandoff = false;
    let pauseHandoff = false;
    let pendingHandoff;
    let stopOutcome;
    const mark = (event, extra) => fs.appendFileSync(trace, `${JSON.stringify({ event, head, pid: process.pid, ...extra })  }\n`);
    if (mode === 'client-ready' || mode === 'client-fails') {
        const panel = require('../tmp/src/runtime/portable-update-client');
        panel.launch(process.env.FARM_DATA_DIR);
        process.on('message', msg => {
            if (msg.kind === 'boot') mark('boot', { rollback: msg.rollback });
            if (msg.kind === 'accepted') mark('accepted', { available: panel.available() });
        });
        void panel.beforeStart(async () => {
            mark('stop');
            setTimeout(() => process.exit(0), 50);
        }).then(async () => {
            if (mode === 'client-fails') {
                if (!panel.startFailed()) process.exit(12);
                return;
            }
            panel.listening({ listening: true, address: () => ({ port }) });
            await panel.ready();
            mark('reported', { available: panel.available(), managed: panel.managed() });
        });
        return;
    }
    process.on('disconnect', () => process.exit(0));
    process.on('message', msg => {
        if (msg.kind === 'boot') {
            if (process.env.FARM_PANEL_CHILD !== '1') process.exit(12);
            instance = msg.instance;
            mark('boot', { handoff: msg.handoff, expected: msg.expected, rollback: msg.rollback });
            if (mode === 'crash') process.exit(13);
            process.send({
                kind: 'ready', port, instance: mode === 'wrong-instance' ? `${instance  }-other` : instance,
                commit: mode === 'wrong-commit' ? '0'.repeat(40) : head,
            });
        } else if (msg.kind === 'simulate') {
            staleHandoff = msg.staleHandoff === true;
            pauseHandoff = msg.pauseHandoff === true;
            stopOutcome = msg.stopOutcome;
            const request = { kind: 'install', instance, ...msg.payload };
            if (msg.forged) request.instance += '-other';
            process.send(request);
            if (msg.duplicate) process.send(request);
            process.send({ kind: 'fixture-sent' });
        } else if (msg.kind === 'prepare' && msg.instance === instance) {
            mark('prepare', { expected: msg.expected });
            const handoff = { ...msg.expected, accounts: [] };
            if (staleHandoff) handoff.nonce += '-stale';
            if (pauseHandoff) pendingHandoff = handoff;
            else process.send({ kind: 'prepared', instance, handoff });
        } else if (msg.kind === 'release-handoff' && pendingHandoff) {
            process.send({ kind: 'prepared', instance, handoff: pendingHandoff });
            pendingHandoff = null;
        } else if (msg.kind === 'stop' && msg.instance === instance) {
            if (msg.switchOver && stopOutcome === 'reject') {
                mark('refused');
                process.send({ kind: 'rejected', instance });
                return;
            }
            mark('stop');
            process.exit(msg.switchOver && stopOutcome === 'error' ? 9 : 0);
        }
    });
}

async function fixture(t, onProbe = () => true) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'panel host '));
    const owner = path.join(base, 'source tree');
    const dataDir = path.join(base, 'user data');
    const trace = path.join(base, 'events.jsonl');
    const port = 32843;
    const state = path.join(dataDir, 'program-update.json');
    const active = path.join(dataDir, 'portable-active.json');
    const lock = path.join(dataDir, 'program-update-lock');
    const prepared = [];
    const exits = [];
    const releases = new Map();
    let host;
    let rejectVerification = false;
    let probes = 0;
    function repo(root, version, mode = 'normal') {
        fs.mkdirSync(path.join(root, 'core'), { recursive: true });
        fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
        fs.writeFileSync(path.join(root, '.gitignore'), '/tmp/\n');
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test-panel', version }));
        fs.writeFileSync(path.join(root, 'core', 'client.js'),
            `(${  childMain.toString()  })(${  JSON.stringify({ mode, trace, port })  });\n`);
        git(root, 'init', '--quiet');
        git(root, 'add', '.gitignore', 'package.json', 'core/client.js');
        git(root, 'commit', '--quiet', '-m', `fixture ${  version}`);
        const commit = git(root, 'rev-parse', 'HEAD');
        fs.writeFileSync(path.join(root, 'tmp', 'commit'), commit);
        if (mode.startsWith('client-')) {
            const dir = path.join(root, 'tmp', 'src', 'runtime');
            fs.mkdirSync(dir, { recursive: true });
            fs.copyFileSync(require.resolve('../src/runtime/portable-update-client'), path.join(dir, 'portable-update-client.js'));
            fs.writeFileSync(path.join(dir, 'portable-accounts.js'),
                'module.exports = { seed() {}, verify: async () => true, markRollback() {} };');
        }
        return { root, commit, version };
    }
    async function stop() {
        if (!host) return;
        const child = host.child;
        await host.close();
        if (child) await until(() => child.exitCode !== null || child.signalCode !== null, 'service did not exit');
        host = null;
    }
    t.after(async () => {
        await stop();
        fs.rmSync(base, { recursive: true, force: true });
    });
    fs.mkdirSync(dataDir);
    const original = repo(owner, '1.0.0');
    git(owner, 'remote', 'add', 'origin', require('node:url').format({
        protocol: 'https:', hostname: 'github.com', pathname: '/Xb-Fishing/qq-farm-evolution.git',
    }));
    const sentinel = path.join(dataDir, 'retained.json');
    fs.writeFileSync(sentinel, '{"setting":42}');
    async function start() {
        host = await supervise({
            owner, dataDir, port, timeoutMs: 2500, onExit: code => exits.push(code),
            async prepareRelease({ current, head, version, runId }) {
                prepared.push({ current, head, version, runId });
                if (releases.has('staged')) {
                    const staged = releases.get('staged');
                    const dest = path.join(owner, 'tmp', 'panel-releases', runId);
                    fs.renameSync(staged.root, dest);
                    releases.set(runId, { ...staged, root: dest });
                    releases.delete('staged');
                }
                const candidate = releases.get(runId);
                assert.equal(head, candidate.commit);
                assert.equal(version, candidate.version);
                return candidate;
            },
            verifyRelease({ root, commit, version }) {
                if (rejectVerification && root !== owner) throw new Error('unverified release');
                assert.equal(git(root, 'rev-parse', 'HEAD'), commit);
                assert.equal(read(path.join(root, 'package.json')).version, version);
            },
            probe: async () => onProbe(++probes, { lock, state, active }),
        });
    }
    function candidate(runId, version, mode) {
        const release = repo(path.join(owner, 'tmp', 'panel-releases', runId), version, mode);
        releases.set(runId, release);
        return release;
    }
    function queue(version, mode) {
        const runId = randomUUID();
        const release = candidate(runId, version, mode);
        const currentCommit = git(host.root, 'rev-parse', 'HEAD');
        const event = { runId, version, head: release.commit };
        fs.mkdirSync(lock);
        fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({
            runId, manager: process.pid, pid: host.child.pid, host: os.hostname(),
        }));
        fs.writeFileSync(state, JSON.stringify({ phase: 'queued', runId, currentCommit,
            targetCommit: event.head, latestVersion: version, portable: true }));
        return { release, event };
    }
    function send(payload, options = {}) {
        host.child.send({ kind: 'simulate', payload, ...options });
    }
    async function settled(phase) {
        await until(() => read(state).phase === phase && !fs.existsSync(lock), `expected ${  phase  } and released lock`);
        assert.equal(git(owner, 'rev-parse', 'HEAD'), original.commit);
        assert.equal(git(owner, 'status', '--porcelain'), '');
        assert.equal(fs.readFileSync(sentinel, 'utf8'), '{"setting":42}');
        assert.ok(host.child.connected);
    }
    await start();
    return {
        owner, original, state, active, lock, dataDir, prepared, candidate, queue, send, settled, start, stop, exits,
        get host() { return host; },
        rejectChecks() { rejectVerification = true; },
        events() { return fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)); },
    };
}

test('panel begin and host share a UUID, queue and lock, and a broken channel allows a fresh check', async t => {
    const f = await fixture(t);
    const updater = require('../src/services/program-update');
    const panel = require('../src/runtime/portable-update-client');
    const cp = require('node:child_process');
    // Only the panel's origin/HEAD read is simulated. The host checks the real fixture repositories.
    t.mock.method(cp, 'execFileSync', (cmd, args, options) => {
        if (cmd === 'git' && options.cwd === path.resolve(__dirname, '../..')) {
            if (args.join(' ') === 'remote get-url origin') return require('node:url').format({ protocol: 'https:', hostname: 'github.com', pathname: '/Xb-Fishing/qq-farm-evolution.git' });
            if (args.join(' ') === 'rev-parse HEAD') return f.original.commit;
        }
        throw new Error('unexpected command from panel');
    });
    t.mock.method(panel, 'available', () => true);
    const release = f.candidate('staged', '1.0.1');
    const check = () => updater.put(f.state, {
        phase: 'available', currentCommit: f.original.commit, targetCommit: release.commit, latestVersion: release.version,
    });
    const begin = () => updater.begin({ dataDir: f.dataDir, resolvePane() { assert.fail('unexpected terminal lookup'); } });
    if (updater.isLocalSource?.(path.resolve(__dirname, '../..'))) {
        check();
        assert.throws(begin, /upstream_disabled_local_only/);
        assert.equal(updater.lockHeld(f.dataDir), false);
        return;
    }
    const requests = [];
    t.mock.method(panel, 'install', request => {
        assert.match(request.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.equal(request.portable, true);
        assert.equal(request.phase, 'queued');
        assert.deepEqual(read(f.state), request);
        const owner = read(path.join(f.lock, 'owner.json'));
        assert.equal(owner.runId, request.runId);
        assert.equal(owner.manager, process.ppid);
        assert.equal(owner.pid, process.pid);
        requests.push(request.runId);
        if (requests.length === 1) throw new Error('update_manager_disconnected');
        // This test drives begin() from the harness, then relays through its actual child.
        fs.writeFileSync(path.join(f.lock, 'owner.json'), JSON.stringify({
            ...owner, manager: process.pid, pid: f.host.child.pid,
        }));
        f.send({ runId: request.runId, head: request.targetCommit, version: request.latestVersion });
    });
    check();
    assert.throws(begin, /update_manager_disconnected/);
    assert.equal(read(f.state).phase, 'interrupted');
    assert.equal(updater.lockHeld(f.dataDir), false);
    check();
    const queued = begin();
    assert.equal(queued.runId, requests[1]);
    assert.notEqual(requests[0], requests[1]);
    await f.settled('applied');
    assert.equal(f.prepared[0].runId, queued.runId);
    assert.equal(read(f.active).commit, release.commit);
});

test('portable host switches twice across a cold start, handing off once per accepted run', async t => {
    const f = await fixture(t);
    let previous = f.original;
    for (const version of ['1.0.1', '1.0.2']) {
        const old = f.host.child;
        const { release, event } = f.queue(version);
        f.send(event, { duplicate: true });
        await f.settled('applied');
        assert.equal(old.exitCode, 0);
        assert.notEqual(f.host.child.pid, old.pid);
        assert.equal(f.host.root, release.root);
        const pointer = read(f.active);
        for (const key of ['root', 'commit', 'version']) assert.equal(pointer[key], release[key]);
        const matches = f.prepared.filter(r => r.runId === event.runId);
        assert.equal(matches.length, 1);
        assert.equal(matches[0].current, previous.root);
        const events = f.events();
        const outgoing = events.filter(row => row.pid === old.pid);
        assert.deepEqual(outgoing.map(row => row.event), ['boot', 'prepare', 'stop']);
        const boot = events.find(row => row.pid === f.host.child.pid && row.event === 'boot');
        assert.deepEqual(boot.handoff, { ...outgoing[1].expected, accounts: [] });
        assert.ok(events.indexOf(outgoing[2]) < events.indexOf(boot));
        await f.stop();
        await f.start();
        assert.equal(f.host.root, release.root);
        assert.equal(f.events().at(-1).head, release.commit);
        previous = release;
    }
});

for (const mode of ['wrong-instance', 'wrong-commit', 'crash']) {
    test(`portable host restores old checkout when candidate reports ${  mode}`, async t => {
        const f = await fixture(t);
        const { release, event } = f.queue('1.0.1', mode);
        f.send(event);
        await f.settled('failed');
        assert.equal(f.host.root, f.owner);
        assert.equal(f.events().at(-1).head, f.original.commit);
        assert.ok(f.events().some(row => row.head === release.commit && row.event === 'boot'));
        if (fs.existsSync(f.active)) assert.notEqual(read(f.active).commit, release.commit);
    });
}

test('portable host ignores another instance and keeps the running service when preflight fails', async t => {
    const f = await fixture(t);
    const first = f.host.child;
    const { event } = f.queue('1.0.1');
    f.rejectChecks();
    const ack = new Promise(resolve => {
        const handle = msg => {
            if (msg.kind !== 'fixture-sent') return;
            first.off('message', handle);
            resolve();
        };
        first.on('message', handle);
    });
    f.send(event, { forged: true });
    await ack;
    assert.equal(f.prepared.length, 0);
    assert.equal(read(f.state).phase, 'queued');
    f.send(event);
    await f.settled('failed');
    assert.equal(f.host.child, first);
    assert.deepEqual(f.events().map(row => row.event), ['boot']);
    assert.equal(f.prepared.length, 1);
});

test('handoff from a prior attempt cannot stop the running service', async t => {
    const f = await fixture(t);
    const current = f.host.child;
    const { event } = f.queue('1.0.1');
    f.send(event, { staleHandoff: true });
    await f.settled('failed');
    assert.equal(f.host.child, current);
    assert.deepEqual(f.events().map(row => row.event), ['boot', 'prepare']);
    assert.equal(fs.existsSync(f.active), false);
});

test('moving the candidate HEAD during handoff neither stops the old child nor launches new code', async t => {
    const f = await fixture(t);
    const current = f.host.child;
    const { event, release } = f.queue('1.0.1');
    f.send(event, { pauseHandoff: true });
    await until(() => f.events().some(e => e.event === 'prepare'), 'handoff was not requested');
    git(release.root, 'commit', '--quiet', '--allow-empty', '-m', 'changed while waiting for handoff');
    assert.notEqual(git(release.root, 'rev-parse', 'HEAD'), event.head);
    current.send({ kind: 'release-handoff' });
    await f.settled('failed');
    assert.deepEqual(f.events().map(row => row.event), ['boot', 'prepare']);
    assert.equal(f.host.child, current);
    assert.equal(fs.existsSync(f.active), false);
});

test('an explicit switch refusal preserves the same child and accepts a later update', async t => {
    const f = await fixture(t);
    const current = f.host.child;
    const refused = f.queue('1.0.1');
    f.send(refused.event, { stopOutcome: 'reject' });
    await f.settled('failed');
    assert.equal(f.host.child, current);
    assert.equal(current.killed, false);
    assert.deepEqual(f.events().map(row => row.event), ['boot', 'prepare', 'refused']);
    assert.equal(fs.existsSync(f.active), false);
    const accepted = f.queue('1.0.2');
    f.send(accepted.event);
    await f.settled('applied');
    assert.equal(current.exitCode, 0);
    assert.equal(f.host.root, accepted.release.root);
});

test('a nonzero shutdown exit restarts the original checkout without launching the candidate', async t => {
    const f = await fixture(t);
    const current = f.host.child;
    const { event } = f.queue('1.0.1');
    f.send(event, { stopOutcome: 'error' });
    await f.settled('failed');
    assert.equal(current.exitCode, 9);
    assert.notEqual(f.host.child, current);
    assert.equal(f.host.root, f.owner);
    assert.ok(f.events().every(row => row.head === f.original.commit));
    assert.equal(fs.existsSync(f.active), false);
});

test('a failed final health probe rolls back to the last verified release, also on cold start', async t => {
    const f = await fixture(t, n => n !== 5); // Original boot, two successful probes, new boot, then failure.
    const first = f.queue('1.0.1');
    f.send(first.event);
    await f.settled('applied');
    const { event } = f.queue('1.0.2');
    f.send(event);
    await f.settled('failed');
    assert.equal(f.host.root, first.release.root);
    assert.equal(read(f.active).commit, first.release.commit);
    await f.stop();
    await f.start();
    assert.equal(f.host.root, first.release.root);
    assert.equal(f.events().at(-1).head, first.release.commit);
    assert.equal(f.events().at(-1).rollback, true);
});

test('an install that loses its lock during the final probe cannot activate or unlock another run', async t => {
    const successor = randomUUID();
    const f = await fixture(t, (n, { lock }) => {
        if (n === 3) fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ runId: successor }));
        return true;
    });
    const { event } = f.queue('1.0.1');
    f.send(event);
    await until(() => fs.existsSync(f.active) || f.events().filter(e => e.event === 'boot').length >= 3,
        'lost lock did not trigger rollback');
    assert.equal(fs.existsSync(f.active), false);
    assert.equal(f.host.root, f.owner);
    assert.equal(read(path.join(f.lock, 'owner.json')).runId, successor);
    assert.notEqual(read(f.state).phase, 'applied');
});

test('cold start retires a queued request owned by a confirmed dead local worker', async t => {
    const f = await fixture(t);
    const { event } = f.queue('1.0.1');
    const manager = f.host.child.pid;
    fs.writeFileSync(path.join(f.lock, 'owner.json'), JSON.stringify({ runId: event.runId, manager, host: os.hostname() }));
    await f.stop();
    await f.start();
    assert.equal(f.host.root, f.owner);
    assert.equal(read(f.state).phase, 'interrupted');
    assert.equal(fs.existsSync(f.lock), false);
    assert.equal(f.prepared.length, 0);
});


test('the real IPC client enables updates only after its supervisor accepts the healthy service', async t => {
    const f = await fixture(t);
    const { event } = f.queue('1.0.1', 'client-ready');
    f.send(event);
    await f.settled('applied');
    await until(() => f.events().some(row => row.event === 'accepted'), 'acceptance missing');
    const reported = f.events().find(row => row.event === 'reported');
    assert.equal(reported.managed, true);
    assert.equal(reported.available, false);
    assert.equal(f.events().find(row => row.event === 'accepted').available, true);
});

test('the real IPC client reports startup failure and detaches before rollback', async t => {
    const f = await fixture(t);
    const { event } = f.queue('1.0.1', 'client-fails');
    f.send(event);
    await f.settled('failed');
    assert.equal(read(f.state).failure, 'service_boot_failed');
    assert.equal(f.events().at(-1).rollback, true);
    assert.equal(f.events().filter(row => row.head === event.head && row.event === 'stop').length, 1);
    assert.equal(require('../src/runtime/portable-update-client').startFailed(), false);
});

test('a failed rollback retires the unhealthy child and retains safe cold recovery', async t => {
    const f = await fixture(t, n => n !== 2 && n !== 3);
    const { event } = f.queue('1.0.1');
    f.send(event);
    await until(() => f.exits.length > 0, 'rollback failure not reported');
    assert.deepEqual(f.exits, [1]);
    assert.equal(f.host.child.connected, false);
    assert.equal(read(f.state).phase, 'failed');
    assert.equal(read(f.state).failure, 'rollback_failed');
    assert.equal(fs.existsSync(f.lock), false);
    await f.stop();
    await f.start();
    assert.equal(f.events().at(-1).rollback, true);
});

for (const locked of [true, false]) {
    test(`an interrupted applying phase retains rollback safety on repeated cold boots (lock=${locked})`, async t => {
        const f = await fixture(t);
        const { event } = f.queue('1.0.1');
        const manager = f.host.child.pid;
        await f.stop();
        fs.writeFileSync(f.state, JSON.stringify({ ...read(f.state), phase: 'applying' }));
        if (locked) {
            fs.writeFileSync(path.join(f.lock, 'owner.json'), JSON.stringify({ manager, runId: event.runId, host: os.hostname() }));
        } else fs.rmSync(f.lock, { recursive: true });
        for (let i = 0; i < 2; i++) {
            await f.start();
            assert.equal(read(f.state).phase, 'interrupted');
            assert.equal(fs.existsSync(f.lock), false);
            assert.equal(f.events().at(-1).rollback, true);
            assert.equal(f.events().at(-1).handoff, null);
            await f.stop();
        }
    });
}

test('source drift retires only the queued transaction of the requesting process pair', async t => {
    const f = await fixture(t);
    const original = f.host.child;
    const { event } = f.queue('1.0.1');
    fs.writeFileSync(f.state, JSON.stringify({ ...read(f.state), currentCommit: 'a'.repeat(40) }));
    f.send(event);
    await f.settled('failed');
    assert.equal(f.host.child, original);
    assert.equal(f.prepared.length, 0);
    const next = f.queue('1.0.2');
    f.send(next.event);
    await f.settled('applied');
});


test('matching run IDs do not authorize cleanup of another manager, child or host', async t => {
    const f = await fixture(t);
    const { event } = f.queue('1.0.1');
    const file = path.join(f.lock, 'owner.json');
    const owner = read(file);
    for (const change of [{ manager: owner.manager + 1 }, { pid: owner.pid + 1 }, { host: `other-${owner.host}` }]) {
        const foreign = { ...owner, ...change };
        fs.writeFileSync(file, JSON.stringify(foreign));
        const ack = new Promise(resolve => {
            const handle = msg => {
                if (msg.kind !== 'fixture-sent') return;
                f.host.child.off('message', handle);
                resolve();
            };
            f.host.child.on('message', handle);
        });
        f.send(event);
        await ack;
        assert.deepEqual(read(file), foreign);
        assert.equal(read(f.state).phase, 'queued');
        assert.equal(f.prepared.length, 0);
    }
    fs.writeFileSync(file, JSON.stringify(owner));
    f.send({ ...event, head: 'a'.repeat(40) });
    await f.settled('failed');
    assert.equal(f.prepared.length, 0);
});
