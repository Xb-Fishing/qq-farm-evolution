'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const root = path.resolve(__dirname, '../../..');
let connected = false;
let reported = false;
let stopping = false;
let boot;
let server;
let stop;
let session;
let prepared;
let pending;
let panelData;

function clearGitCheckoutOverrides() {
    // Git subprocesses must discover the repository from their own cwd. Keep
    // transport, credentials and Git config inherited from the caller.
    for (const key of [
        'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
        'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
        'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE',
        'GIT_PREFIX', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_QUARANTINE_PATH',
    ]) delete process.env[key];
}

function launch(dataDir) {
    if (!dataDir || process.pkg || process.env.FARM_WORKER === '1' || process.env.FARM_CAPTURE_SERVER === '1'
        || process.argv.includes('--capture')) return false;
    if (process.env.FARM_PANEL_CHILD === '1' && process.connected) {
        clearGitCheckoutOverrides();
        panelData = dataDir;
        delete process.env.FARM_PANEL_CHILD;
        boot = new Promise(resolve => {
            process.on('message', msg => {
                if (!msg || typeof msg.instance !== 'string') return;
                if (msg.kind === 'boot' && !session) {
                    session = msg;
                    resolve();
                } else if (session && msg.instance === session.instance) {
                    if (msg.kind === 'stop') void shutdown(msg.switchOver);
                    else if (msg.kind === 'accepted' && reported) connected = true;
                    else if (msg.kind === 'prepare' && connected) void prepare(msg.expected);
                }
            });
            process.once('disconnect', shutdown);
        });
        return false;
    }
    // Existing sealed deployments and one-shot credential handoffs retain their
    // original manager. A private installation can never opt into upstream code.
    const installed = fs.existsSync(path.join(dataDir, 'portable-active.json'));
    if (process.env.FARM_WX_RESTART_HANDOFF_FILE || process.env.FARM_RUNTIME_MODE === 'persistent'
        || fs.existsSync(path.join(dataDir, 'evolution-approved-runtime.json'))
        || fs.existsSync(path.join(dataDir, 'evolution-apply-target.json'))) {
        if (installed) throw new Error('ambiguous_panel_owner');
        return false;
    }
    clearGitCheckoutOverrides();
    try { require('../services/program-update').assertTrustedOrigin(root); }
    catch {
        if (fs.existsSync(path.join(dataDir, 'portable-active.json'))) throw new Error('panel_source_changed');
        return false;
    }
    if (require('../services/program-update-overlay').hasRegisteredOverlay(root)) {
        if (installed) throw new Error('panel_overlay_changed');
        return false;
    }
    const { supervise } = require('./portable-update-host');
    const { prepareRelease, verifyRelease } = require('../services/portable-release');
    const running = supervise({ owner: root, dataDir, port: Number(process.env.ADMIN_PORT) || 3007,
        prepareRelease, verifyRelease, args: process.argv.slice(2), onExit: code => process.exit(code ?? 1) });
    const finish = async () => {
        try { await (await running).close(); process.exit(0); }
        catch { process.exit(1); }
    };
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    running.catch(() => {
        process.stderr.write('[panel-update] panel startup failed\n');
        process.exit(1);
    });
    return true;
}
// Older supervisors do not pass the handoff back when reverting a failed
// candidate. Keep only stopped IDs and generation fingerprints for this run.
// A cold boot or a different update cannot inherit a temporary stop.
function saveStoppedAccounts(stops) {
    if (!stops.length) return;
    const { read, put } = require('../services/program-update');
    const state = read(path.join(panelData, 'program-update.json'));
    const owner = read(path.join(panelData, 'program-update-lock', 'owner.json'));
    if (!state.portable || state.phase !== 'applying' || !state.runId || state.runId !== owner.runId
        || owner.pid !== process.pid || owner.manager !== process.ppid
        || state.targetCommit !== pending.targetCommit) throw new Error('stale_update');
    put(path.join(panelData, 'portable-stopped.json'), { runId: state.runId, stops });
}
function rollbackStops() {
    const file = path.join(panelData, 'portable-stopped.json');
    if (!fs.existsSync(file)) return [];
    const { read } = require('../services/program-update');
    const state = read(path.join(panelData, 'program-update.json'));
    if (!state.portable || state.phase !== 'applying') return [];
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error('invalid_stop_record');
    const saved = read(file);
    return saved.runId === state.runId ? saved.stops : [];
}

async function shutdown(switchOver = false) {
    if (switchOver === true) {
        let stage = 'stop_validate';
        try {
            const accounts = require('./portable-accounts');
            if (!pending || !await accounts.validate(pending)) throw new Error('stale');
            stage = 'stop_record';
            saveStoppedAccounts(accounts.stoppedForRollback(pending));
        } catch (error) {
            pending = null;
            rejectHandoff(stage, error);
            return;
        }
    }
    if (stopping) return;
    stopping = true;
    connected = reported = false;
    if (stop) await stop();
    else process.exit(1);
}
function reply(kind, values = {}) {
    if (!process.connected || !session) throw new Error('update_manager_disconnected');
    process.send({ ...values, instance: session.instance, kind });
}
function rejectHandoff(stage, error) {
    reply('rejected');
    // Keep the IPC reply stable even with an older supervisor or a closed stderr.
    try {
        const blocker = require('./portable-accounts').handoffBlocker(error) || 'unknown';
        fs.writeSync(2, `[panel-update] child_rejected stage=${stage} blocker=${blocker}\n`);
    } catch { /* Diagnostics cannot change the rejection. */ }
}
async function prepare(expected) {
    if (prepared) return;
    prepared = true;
    let stage = 'prepare_identity';
    try {
        const handles = require('./portable-accounts');
        if (expected.oldPid !== process.pid || expected.oldStartTicks !== session.instance) throw new Error('identity');
        stage = 'prepare';
        const handoff = await handles.prepare(expected);
        stage = 'prepare_validate';
        if (!await handles.validate(handoff)) throw new Error('changed');
        pending = handoff;
        stage = 'prepare_reply';
        reply('prepared', { handoff });
    } catch (error) {
        rejectHandoff(stage, error);
    } finally { prepared = false; }
}
async function beforeStart(detach) {
    if (!boot) return;
    stop = detach;
    await boot;
    if (session.rollback) require('./portable-accounts').markRollback(rollbackStops());
    if (session.handoff) require('./portable-accounts').seed(session.handoff, session.expected);
}
function startFailed() {
    if (!boot) return false;
    // A partially started service may already own workers or the HTTP port.
    // Notify the supervisor immediately and still detach if IPC has gone away.
    try { reply('startup-failed'); } catch { /* parent disconnected */ }
    void shutdown().catch(() => process.exit(1));
    return true;
}
async function ready() {
    if (!boot) return;
    const expires = Date.now() + 75000;
    while (!server?.listening && Date.now() < expires) await sleep(100);
    if (!server?.listening) throw new Error('panel_not_listening');
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, windowsHide: true,
        timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    while (session.handoff) {
        try {
            await require('./portable-accounts').verify(session.handoff);
            session.handoff = null;
        } catch (err) {
            if (err.message !== 'portable_accounts_pending' || Date.now() >= expires) throw new Error('handoff_failed');
            await sleep(300);
        }
    }
    // Do not enqueue installs until the supervisor has probed this service.
    if (stopping) return;
    reported = true;
    reply('ready', { port: server.address().port, commit });
}
module.exports = {
    launch, beforeStart, ready, startFailed,
    listening(value) { if (boot) server = value; },
    managed: () => Boolean(boot),
    available: () => connected && process.connected === true,
    install(state) {
        if (!connected) throw new Error('update_manager_unavailable');
        reply('install', { runId: state.runId, head: state.targetCommit, version: state.latestVersion });
    },
};
