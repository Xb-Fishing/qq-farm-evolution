'use strict';
// A source deployment retains the original service manager and PID. Only the
// exact child launched by this supervisor can request a switch over its IPC.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fork, execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { readActiveRelease, assertActiveReleaseUnchanged, verifyActiveRelease } = require('../services/portable-release');

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const check = (test, reason) => { if (!test) throw new Error(reason); };
const headAt = cwd => execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'],
}).trim();
const id = () => crypto.randomUUID();
function save(file, record, beforeReplace) {
    const temp = `${file  }.${  id()  }.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(record)  }\n`, { flag: 'wx', mode: 0o600 });
    try {
        beforeReplace?.();
        fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
}
function timed(promise, timeout, reason) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), timeout);
    })]).finally(() => clearTimeout(timer));
}
async function checkHealth(port) {
    const r = await fetch(`http://127.0.0.1:${  port  }/api/health`, {
        signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    return r.status === 200 && (await r.json()).ok === true;
}
function send(live, kind, fields = {}) {
    check(live.child.connected && !live.exited, 'child_not_connected');
    live.child.send({ ...fields, kind, instance: live.instance }, err => {
        if (err) live.reject?.(new Error('child_channel_closed'));
    });
}
function exchange(live, request, response, fields, ms) {
    const wait = new Promise((resolve, reject) => {
        live.resolve = message => {
            if (message.kind === response) resolve(message);
            else if (message.kind === 'rejected') reject(new Error('child_rejected'));
        };
        live.reject = reject;
        send(live, request, fields);
    });
    return timed(wait, ms, 'child_timeout').finally(() => { live.resolve = live.reject = null; });
}
async function stop(live, timeout, switchOver = false) {
    if (!live || live.exited) return;
    if (switchOver) {
        const refused = new Promise((_, reject) => { live.reject = reject; });
        try {
            send(live, 'stop', { switchOver: true });
            const code = await timed(Promise.race([live.exit, refused]), timeout, 'shutdown_timeout');
            check(code === 0, 'shutdown_failed');
        } finally { live.reject = null; }
        return;
    }
    live.stopping = true;
    try {
        if (live.child.connected) send(live, 'stop');
        await timed(live.exit, timeout, 'shutdown_timeout');
    } catch {
        if (!live.exited) {
            // Never select a process by port, numeric PID or executable name.
            live.child.kill('SIGTERM');
            await timed(live.exit, timeout, 'shutdown_unconfirmed');
        }
    }
}
function recover(stateFile, lock) {
    if (!fs.existsSync(stateFile)) return false;
    const state = read(stateFile);
    if (state.portable !== true) return false;
    const locked = fs.existsSync(lock);
    if (locked) {
        const owned = read(path.join(lock, 'owner.json'));
        check(owned.runId === state.runId && owned.host === os.hostname()
            && Number.isSafeInteger(owned.manager) && owned.manager >= 2, 'update_owner_unknown');
        try { process.kill(owned.manager, 0); throw new Error('update_owner_alive'); }
        catch (err) { if (err.code !== 'ESRCH') throw err; }
    }
    // An interrupted candidate may already have consumed a one-time Code.
    // Retain that fact through repeated cold starts, including a crash between
    // persisting the interrupted phase and retiring the manager's lock.
    const rollback = state.phase === 'applying' || state.rollbackRequired === true;
    if (['queued', 'preparing', 'applying'].includes(state.phase)) {
        save(stateFile, { ...state, phase: 'interrupted', rollbackRequired: rollback, updatedAt: Date.now() });
    }
    if (locked) {
        fs.unlinkSync(path.join(lock, 'owner.json'));
        fs.rmdirSync(lock);
    }
    return rollback;
}
async function supervise({ owner, dataDir, port, prepareRelease, verifyRelease,
    probe = checkHealth, timeoutMs = 180000, onExit = () => {}, args = [] }) {
    const stateFile = path.join(dataDir, 'program-update.json');
    const activeFile = path.join(dataDir, 'portable-active.json');
    const lock = path.join(dataDir, 'program-update-lock');
    const lockOwner = path.join(lock, 'owner.json');
    let live; let switching = false; let closing = false;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const verify = (current, release, currentCommit) => {
        const { root, commit, version } = release;
        check(typeof root === 'string' && /^[a-f0-9]{40}$/.test(commit) && typeof version === 'string', 'release_shape');
        verifyRelease({ owner, current, dataDir, root, commit, version, activating: currentCommit !== undefined, currentCommit });
        check(headAt(root) === commit, 'release_moved');
        return root;
    };
    const active = readActiveRelease(dataDir);
    const initial = active ? verify(owner, active) : owner;
    const recovering = recover(stateFile, lock);

    async function start(root, handoff = null, expected = null, rollback = false, targetCommit = expected?.targetCommit) {
        check(!closing && (!live || live.exited), 'service_busy');
        const commit = headAt(root);
        check(!targetCommit || commit === targetCommit, 'unexpected_candidate');
        const child = fork(path.join(root, 'core/client.js'), args, {
            cwd: root, execArgv: [], windowsHide: true, stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
            env: { ...process.env, FARM_PANEL_CHILD: '1', FARM_DATA_DIR: dataDir,
                FARM_PANEL_SHARE_FILE: process.env.FARM_DATA_DIR ? '' : path.join(owner, 'core/share.txt') },
        });
        const current = { root, commit, child, instance: id(), exited: false };
        live = current;
        current.exit = new Promise(resolve => {
            const end = code => {
                if (current.exited) return;
                current.exited = true;
                if (current.resolve) current.reject?.(new Error('service_exited'));
                resolve(code);
                if (current === live && current.ready && !closing && !switching && !current.stopping) onExit(code);
            };
            child.once('exit', end);
            child.on('error', () => {
                current.reject?.(new Error('service_channel_error'));
                if (!child.pid) end(1);
            });
        });
        child.on('message', msg => {
            if (current !== live || current.exited || !msg || msg.instance !== current.instance) return;
            if (msg.kind === 'startup-failed') current.reject?.(new Error('service_boot_failed'));
            else if (msg.kind === 'rejected') current.reject?.(new Error('child_rejected'));
            else if (msg.kind === 'install') {
                if (!closing && !switching && current.ready) {
                    void install(current, msg).catch(() => {
                        process.stderr.write('[panel-update] installation could not be confirmed\n');
                        if (!closing && live.exited && !live.notified) {
                            live.notified = true;
                            onExit(1);
                        }
                    });
                }
            } else current.resolve?.(msg);
        });
        const ready = await exchange(current, 'boot', 'ready', { handoff, expected, rollback }, timeoutMs);
        check(ready.commit === commit && ready.port === port && !current.exited, 'service_identity');
        check(await probe(port) && !current.exited && !closing, 'service_health');
        current.ready = true;
        if (!switching) send(current, 'accepted');
    }

    async function install(old, { runId, head, version }) {
        const state = read(stateFile);
        let requiredPhase = 'queued';
        const stillOwned = () => {
            try {
                const now = read(stateFile);
                const owned = read(lockOwner);
                return owned.runId === runId && owned.manager === process.pid && owned.pid === old.child.pid
                    && owned.host === os.hostname() && now.runId === runId
                    && now.phase === requiredPhase && now.portable === true
                    && now.targetCommit === state.targetCommit && now.latestVersion === state.latestVersion
                    && now.currentCommit === (now.phase === 'applied' ? head : state.currentCommit);
            } catch { return false; }
        };
        check(typeof runId === 'string' && /^[a-f0-9-]{36}$/.test(runId) && stillOwned(), 'stale_request');
        switching = true;
        let committed = false;
        let rollbackFailed = false;
        const phase = (name, extra = {}) => {
            check(stillOwned(), 'changed_request');
            save(stateFile, { ...state, ...extra, phase: name, updatedAt: Date.now() });
            requiredPhase = name;
        };
        try {
            // A checkout may have moved since the child booted. Its own queued
            // request must still finish, without touching a successor's lock.
            check(/^[a-f0-9]{40}$/.test(head) && state.targetCommit === head
                && state.latestVersion === version, 'stale_request');
            check(state.currentCommit === old.commit && headAt(old.root) === old.commit, 'source_changed');
            phase('preparing');
            const release = await prepareRelease({ owner, current: old.root, dataDir, head, version, runId });
            check(!closing && live === old && !old.exited && release.commit === head && release.version === version,
                'changed_release');
            const root = verify(old.root, release, old.commit);
            check(stillOwned() && headAt(old.root) === old.commit, 'source_changed');
            const expected = { targetCommit: head, nonce: id(), oldPid: old.child.pid, oldStartTicks: old.instance };
            const { handoff } = await exchange(old, 'prepare', 'prepared', { expected }, Math.min(timeoutMs, 60000));
            check(handoff && Object.keys(expected).every(k => handoff[k] === expected[k]), 'wrong_handoff');
            check(!closing && !old.exited, 'interrupted');
            verify(old.root, release, old.commit);
            check(stillOwned() && headAt(old.root) === old.commit, 'source_changed');
            phase('applying');
            await stop(old, Math.min(timeoutMs, 20000), true);
            check(!closing && stillOwned(), 'interrupted');
            verify(old.root, release, old.commit);
            await start(root, handoff, expected);
            await sleep(300);
            check(!closing && !live.exited && live.commit === head && stillOwned() && await probe(port)
                && !live.exited && !closing, 'candidate_not_stable');
            const previousActive = readActiveRelease(dataDir);
            verify(old.root, release, old.commit);
            check(stillOwned() && headAt(old.root) === old.commit && !live.exited && !closing, 'changed_request');
            save(activeFile, { root, commit: head, version }, () => assertActiveReleaseUnchanged(dataDir, previousActive));
            committed = true;
            phase('applied', { currentCommit: head });
        } catch (err) {
            if (!committed && !closing && (old.exited || old !== live)) {
                try {
                    await stop(live, Math.min(timeoutMs, 20000));
                    verifyActiveRelease({ owner, current: old.root, dataDir, commit: old.commit }, verifyRelease);
                    await start(old.root, null, null, true, old.commit);
                } catch {
                    rollbackFailed = true;
                    // Never leave a partially started replacement serving after
                    // releasing the lock, even when restoring the old tree failed.
                    try { await stop(live, Math.min(timeoutMs, 20000)); }
                    catch { /* fail the supervisor below */ }
                }
            }
            const reason = ['frontend_build_failed', 'dependency_install_failed', 'remote_unreadable',
                'release_git_failed', 'release_identity_changed', 'child_rejected', 'child_timeout',
                'worktree_dirty', 'worktree_create_failed', 'pnpm_unavailable', 'upstream_changed_check_again',
                'service_boot_failed', 'service_health', 'shutdown_failed', 'service_identity', 'service_exited',
                'release_path_invalid', 'program_version_invalid', 'build_incomplete'].includes(err?.message)
                ? err.message : 'update_failed';
            const failure = rollbackFailed ? 'rollback_failed' : reason;
            if (!committed && stillOwned()) {
                if (closing) phase('interrupted', { rollbackRequired: requiredPhase === 'applying' || rollbackFailed });
                else phase('failed', { failure, rollbackRequired: rollbackFailed || live !== old });
            }
            if (!committed) process.stderr.write(`[panel-update] candidate not activated: ${failure}\n`);
            else throw err;
        } finally {
            switching = false;
            if (stillOwned()) { fs.unlinkSync(lockOwner); fs.rmdirSync(lock); }
            if ((rollbackFailed || live.exited) && !closing && !live.notified) {
                live.notified = true;
                onExit(1);
            } else if (!closing && live.ready && live !== old && !live.exited) {
                send(live, 'accepted');
            }
        }
    }
    assertActiveReleaseUnchanged(dataDir, active);
    try { await start(initial, null, null, recovering, active?.commit); } catch (err) {
        closing = true;
        await stop(live, Math.min(timeoutMs, 20000));
        throw err;
    }
    return {
        get child() { return live.child; },
        get root() { return live.root; },
        async close() { closing = true; await stop(live, Math.min(timeoutMs, 20000)); },
    };
}

module.exports = { supervise };
