'use strict';

// Portable updates run in a parent-owned child with a private IPC channel.
// No bearer material is passed in arguments, environment variables or files.
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { accountStamp, wxAccountsStamp, validEnvelope } = require('./wx-restart-handoff');

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (ok, reason = 'portable_accounts_changed') => {
    if (!ok) throw new Error(reason);
};
// Thread reconnects already use their own saved Code. Retain only a digest of
// the actual QQ start message. The account record might have been edited later.
const dispatches = new WeakMap();
function trackThread(Worker) {
    return class extends Worker {
        postMessage(message, ...args) {
            const result = super.postMessage(message, ...args);
            if (message?.type === 'start' && message.config?.platform === 'qq' && message.config.code)
                dispatches.set(this, fingerprint(message.config.code));
            return result;
        }
    };
}
const pending = 'portable_accounts_pending';
const readHead = () => execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8', timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
}).trim();

function identity(request) {
    check(Number.isSafeInteger(request?.oldPid) && request.oldPid > 0
        && typeof request.oldStartTicks === 'string' && /^[a-z0-9-]{16,128}$/i.test(request.oldStartTicks)
        && typeof request.nonce === 'string' && /^[a-z0-9-]{16,128}$/i.test(request.nonce)
        && typeof request.targetCommit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(request.targetCommit));
    const { oldPid, oldStartTicks, nonce, targetCommit } = request;
    return { oldPid, oldStartTicks, nonce, targetCommit };
}

// A stop belongs to one owner, authorization and worker generation.
function stopKey(a) {
    return fingerprint([String(a.id), a.platform, a.username, a.credentialGeneration, a.sessionGeneration]);
}

// A successful exchange may rotate a long credential on the old process.
function snapshot(ctx, live, stops) {
    const { store, workers, autoCodeRefresh, dataProvider } = ctx;
    const accounts = store.getAccounts().accounts;
    const list = new Map();
    const expected = [];
    for (const a of accounts) {
        const id = String(a.id || '');
        check(id && !list.has(id));
        list.set(id, a);
        const enabled = store.isAccountAutoLogin(a);
        const wx = a.platform === 'wx';
        const rescan = wx && ctx.reminder.needsRescan(id);
        const stopped = enabled && !rescan && stops.has(id) && stops.get(id) === stopKey(a);
        const state = !enabled ? 'paused' : rescan ? 'rescan' : stopped ? 'stopped' : a.platform;
        const qq = enabled && a.platform === 'qq';
        if (enabled) {
            // A stopped thread does not need login material and must never receive a Code.
            const available = qq
                ? stopped || (typeof a.code === 'string' && a.code.trim() && /^[1-9]\d*$/.test(String(a.gid)))
                : wx && (stopped || (a.wxid && a.loginBuffer)) && !ctx.reminder.getScanCheckpoint(id);
            check(available && a.credentialGeneration && a.sessionGeneration, 'portable_accounts_unsupported');
            check(!autoCodeRefresh.getRecovery(id) && !dataProvider.hasCodeRefresh(id)
                && autoCodeRefresh.isCredentialBlocked(id) === rescan);
        }
        const worker = workers[id];
        if (!enabled || rescan || stopped) {
            check(!worker && (!live || dataProvider.canCleanStoppedAccount(id) === true));
        } else if (live) {
            check(worker && !worker.stopping && !worker.wsError && !worker.process?.persistentSession
                && worker.credentialGeneration === a.credentialGeneration && worker.sessionGeneration === a.sessionGeneration);
            check(worker.status?.connection?.connected === true, pending);
            if (qq) {
                const profile = worker.status.status;
                check(dispatches.get(worker.process) === fingerprint(a.code)
                    && profile?.platform === 'qq' && String(profile.gid) === String(a.gid)
                    && (!a.openId || a.openId === profile.openId));
            }
        }
        expected.push({ id, state, ...(stopped && { stopKey: stops.get(id) }),
            binding: fingerprint([id, a.platform, a.username, a.wxid, enabled,
            a.credentialGeneration, a.sessionGeneration, rescan, a.wxDefaultsApplied, store.getAutoCodeRefresh(id),
            qq ? [String(a.gid), a.openId, a.qq, a.uin, a.httpApiEnabled, a.httpApiUrl] : null,
            state === 'wx' ? null : accountStamp(a, store.isAccountAutoLogin)]) });
    }
    check(Object.keys(workers).every(id => list.has(id)));
    expected.sort((a, b) => a.id.localeCompare(b.id));
    return { accounts, list, expected };
}

function checkPacket(ctx, packet, live, stops) {
    const { accounts, list, expected } = snapshot(ctx, live, stops);
    const enabled = ctx.store.isAccountAutoLogin;
    check(fingerprint(expected) === fingerprint(packet.expected)
        && wxAccountsStamp(accounts, enabled) === packet.accountsStamp);
    const online = new Set(expected.filter(a => a.state === 'wx').map(a => a.id));
    const codes = new Set();
    for (const item of packet.accounts) {
        const a = list.get(item.accountId);
        check(online.delete(item.accountId) && accountStamp(a, enabled) === item.accountStamp
            && typeof item.code === 'string' && item.code.trim() && item.code !== a.code && !codes.has(item.code));
        codes.add(item.code);
    }
    check(online.size === 0);
}

function createPortableAccounts({ pid = process.pid, head = readHead, now = Date.now } = {}) {
    let ctx; let rollback = false; let ready = false; let preparing = false; let issued; let incoming; let received; let failed = false;
    const registered = new Map();

    // Missing workers alone never prove that the user stopped the account.
    // A late exit from an older thread cannot stop its replacement.
    const stops = new Map();
    let activeExits;
    function recordStop(ref, exits) {
        if (activeExits !== exits || ctx.runtimeMode !== 'thread') return;
        const id = String(ref);
        const worker = ctx.workers[id];
        const a = ctx.store.getAccounts().accounts.find(account => String(account.id) === id);
        if (!a || !ctx.store.isAccountAutoLogin(a) || !a.credentialGeneration || !a.sessionGeneration) return;
        const key = stopKey(a);
        if (!worker) {
            // The panel can also stop a current recovery while its Code is
            // being fetched. snapshot still requires cancellation and drain.
            if (!exits.has(id) && ctx.autoCodeRefresh.getRecovery(id)?.state === 'retrying'
                && ctx.autoCodeRefresh.hasCodeRefresh?.(id) === true) stops.set(id, key);
            return;
        }
        if (worker.stopping || worker.process?.persistentSession || typeof worker.process?.once !== 'function'
            || worker.credentialGeneration !== a.credentialGeneration || worker.sessionGeneration !== a.sessionGeneration) return;
        const pendingExit = { key };
        stops.delete(id);
        exits.set(id, pendingExit);
        worker.process.once('exit', () => {
            if (activeExits !== exits || exits.get(id) !== pendingExit) return;
            exits.delete(id);
            if (worker.stopping && !ctx.workers[id]) stops.set(id, key);
        });
    }

    function stoppedForRollback(packet) {
        return packet.expected.filter(item => item.state === 'stopped').map(item => [item.id, item.stopKey]);
    }

    function markRollback(saved = []) {
        check(!ctx && !incoming && !received);
        for (const [id, key] of saved) {
            check(typeof id === 'string' && typeof key === 'string' && /^[a-f0-9]{64}$/.test(key));
            stops.set(id, key);
        }
        rollback = true;
    }

    function seed(packet, source) {
        check(!ctx && !incoming && !received && !rollback);
        const expected = identity(source);
        check(expected.oldPid !== pid && validEnvelope(packet, expected, now())
            && packet.runtimeMode === 'thread' && Array.isArray(packet.sessions) && !packet.sessions.length
            && Number.isSafeInteger(packet.expiresAt) && expected.targetCommit === head());
        const { checksum, ...body } = packet;
        check(checksum === fingerprint(body));
        for (const item of packet.expected) {
            if (item.state === 'stopped') stops.set(item.id, item.stopKey);
        }
        incoming = structuredClone(packet);
        received = fingerprint(incoming);
    }

    async function validate(packet) {
        check(ready && issued && issued.digest === fingerprint(packet)
            && validEnvelope(packet, issued.source, now()));
        checkPacket(ctx, packet, true, stops);
        check(await ctx.wxRestart.validateWxRestart(packet));
        check(ready && issued && issued.digest === fingerprint(packet) && now() < packet.expiresAt);
        checkPacket(ctx, packet, true, stops);
        return true;
    }

    async function prepare(request) {
        check(ready && !preparing && ctx.runtimeMode === 'thread', 'portable_accounts_unsupported');
        const source = identity(request);
        check(source.oldPid === pid);
        preparing = true;
        issued = null;
        try {
            const { expected } = snapshot(ctx, true, stops);
            const result = await ctx.wxRestart.prepareWxRestart({ ...source, guard: () => ready });
            check(result.ok, 'portable_accounts_unavailable');
            const packet = { ...result.handoff, expected };
            packet.checksum = fingerprint(packet);
            issued = { source, digest: fingerprint(packet) };
            await validate(packet);
            return packet;
        } finally {
            preparing = false;
        }
    }

    async function restore(packet) {
        const { store, workers, withAccountCredentialLock, startWorker } = ctx;
        check(ctx.runtimeMode === 'thread' && !Object.keys(workers).length
            && packet.targetCommit === head() && now() < packet.expiresAt);
        checkPacket(ctx, packet, false, stops);
        async function launch(account) {
            let actual;
            check(now() < packet.expiresAt && !workers[account.id]);
            check(await startWorker(account, { onWorkerRegistered: worker => { actual = worker; } }));
            check(actual && actual === workers[account.id]);
            registered.set(String(account.id), new WeakRef(actual));
        }
        for (const item of packet.accounts) {
            const id = item.accountId;
            await withAccountCredentialLock('', id, async () => {
                const { list, expected } = snapshot(ctx, false, stops);
                const account = list.get(id);
                check(fingerprint(expected) === fingerprint(packet.expected) && !workers[id]
                    && accountStamp(account, store.isAccountAutoLogin) === item.accountStamp && now() < packet.expiresAt);
                // startWorker reads the canonical account, not its caller's snapshot.
                store.addOrUpdateAccount({ id, code: item.code });
                const saved = store.getAccounts().accounts.find(a => String(a.id) === id);
                check(saved?.code === item.code && saved.credentialGeneration === account.credentialGeneration
                    && saved.sessionGeneration === account.sessionGeneration && store.isAccountAutoLogin(saved)
                    && !ctx.autoCodeRefresh.isCredentialBlocked(id) && now() < packet.expiresAt);
                await launch(saved);
            });
        }
        for (const { id, state } of packet.expected) {
            if (state !== 'qq') continue;
            const { list, expected } = snapshot(ctx, false, stops);
            check(fingerprint(expected) === fingerprint(packet.expected));
            await launch(list.get(id));
        }
    }

    function attach(context) {
        check(!received || incoming);
        ctx = context;
        ready = false;
        issued = null;
        // The panel accepts stops while other accounts are still starting.
        // Suppress keepalive immediately, but hand off only proven exits.
        const exits = new Map();
        activeExits = exits;
        const isStopped = account => stops.size > 0 && stops.get(String(account.id)) === stopKey(account);
        return {
            rollback, seeded: !!incoming, isStopped,
            stopping(id) { recordStop(id, exits); },
            workerStarted(id) {
                if (activeExits !== exits) return;
                exits.delete(String(id));
                stops.delete(String(id));
            },
            skipRefresh(account) {
                if (activeExits !== exits) return true;
                const exit = exits.get(String(account.id));
                return isStopped(account) || (!!exit && exit.key === stopKey(account));
            },
            async resume() {
                check(incoming);
                const packet = incoming;
                incoming = null;
                try {
                    check(context.autoStart && !context.fileHandoff);
                    await restore(packet);
                    return true;
                } catch {
                    failed = true;
                    throw new Error('portable_accounts_restore_failed');
                }
            },
            started() { if (activeExits === exits) ready = true; },
            detached() {
                if (activeExits !== exits) return;
                activeExits = null;
                ready = false;
                issued = null;
            },
        };
    }

    async function verify(packet) {
        check(received && !failed && received === fingerprint(packet));
        check(ready, pending);
        const { expected, list } = snapshot(ctx, true, stops);
        check(fingerprint(expected) === fingerprint(packet.expected));
        for (const { id, state } of expected) {
            if (state === 'qq' || state === 'wx') check(registered.get(id)?.deref() === ctx.workers[id]);
        }
        for (const item of packet.accounts) check(list.get(item.accountId)?.code === item.code);
        return true;
    }

    return { attach, prepare, validate, seed, verify, markRollback, stoppedForRollback, trackThread };
}

module.exports = { ...createPortableAccounts(), createPortableAccounts };
