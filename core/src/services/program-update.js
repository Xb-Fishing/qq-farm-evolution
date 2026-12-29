'use strict';
// Version updates have their own lifecycle and proof directory. They never grant
// approval to a daily evolution batch or clear its feedback.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { format: formatUrl } = require('node:url');
const OFFICIAL_PROJECT = 'Xb-Fishing/qq-farm-evolution';
const { getDataDir } = require('../config/runtime-paths');
const pub = require('./evolution-publish');
const { resolveKnowledgeDir } = require('./evolution-knowledge');
const versions = require('./program-version');
const { bindWxRestartIpc, relayWxRestartIpc, supportsWxRestart } = require('./wx-restart-ipc');
const { offlineEnv, linkDependencies } = require('./program-build');
const ROOT = path.resolve(__dirname, '../../..');
const STATE = 'program-update.json';
const LOCK = 'program-update-lock';
const checks = new Map();
const NOTES_TTL = 10 * 60 * 1000;
const ACTIVE = new Set(['queued', 'fetching', 'dependencies', 'validating', 'overlay', 'preparing', 'applying']);
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function put(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)  }\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
}
const { readStat, processStarttime: starttime, aliveNonZombie } = require('../runtime/process-inspection');
function identityLive(pid, expected) {
    return Number.isSafeInteger(pid) && pid > 0 && /^\d+$/.test(String(expected || ''))
        && aliveNonZombie(pid, expected);
}
function lockHeld(dataDir) { return fs.existsSync(path.join(dataDir, LOCK)); }
function acquire(dataDir, runId, managed) {
    const lock = path.join(dataDir, LOCK);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try { fs.mkdirSync(lock, { mode: 0o700 }); } catch { throw new Error('update_busy'); }
    const identity = managed ? { manager: process.ppid } : { starttime: starttime(process.pid) };
    put(path.join(lock, 'owner.json'), { runId, pid: process.pid, ...identity, host: os.hostname() });
}
function release(dataDir, runId) {
    const lock = path.join(dataDir, LOCK);
    if (read(path.join(lock, 'owner.json')).runId !== runId) throw new Error('update_lock_changed');
    fs.unlinkSync(path.join(lock, 'owner.json')); fs.rmdirSync(lock);
}
function assertTrustedOrigin(root) {
    let origin;
    try { origin = cp.execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
    catch { throw new Error('no_git_update_source'); }
    assertOfficialUrl(origin);
}
function assertOfficialUrl(origin) {
    // Compare the effective fetch URL after Git's insteadOf rules. Only the
    // official host/repository may supply an install, including SSH URL syntax.
    const match = /^(?:https:\/\/github\.com(?::443)?\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([a-z0-9-]+\/[a-z0-9-]+)(?:\.git)?\/?$/i.exec(origin);
    if (match?.[1].toLowerCase() !== OFFICIAL_PROJECT.toLowerCase()) throw new Error('untrusted_update_source');
}
function busyEvolution(dataDir, sourceCommit = '') {
    try { const s = read(path.join(dataDir, 'activity-evolve-state.json'));
        if (/^[a-f0-9]{40}$/.test(sourceCommit) && s.commit === sourceCommit && !s.activeRun && ['pending_apply', 'applying'].includes(s.status)) return false;
        return !!s.activeRun || ['running', 'revising', 'pending_apply', 'applying', 'push_failed', 'review_blocked', 'privacy_blocked_local'].includes(s.status);
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function paneFor(pid) {
    let lines;
    // A deployment whose tmux cannot even be queried is not confirmable; report
    // the stable reason instead of the raw spawn error.
    try { lines = cp.execFileSync('tmux', ['list-panes', '-a', '-F', '#{pane_id} #{pane_pid}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { throw new Error('update_requires_existing_tmux'); }
    for (const line of lines.trim().split('\n')) {
        const [pane, ancestor] = line.split(/\s+/); let at = pid;
        for (let n = 0; at > 1 && n < 64; n++) {
            if (at === Number(ancestor)) return pane;
            at = readStat(at)?.ppid || 0;
        }
    }
    throw new Error('update_requires_existing_tmux');
}
function safeState(dataDir = getDataDir(), root = ROOT) {
    let s;
    try { s = read(path.join(dataDir, STATE)); } catch (e) { if (e.code !== 'ENOENT') throw e; s = { phase: 'idle' }; }
    const helperAlive = s.workerHost === os.hostname() && identityLive(s.helperPid, s.helperStarttime);
    if (ACTIVE.has(s.phase) && s.workerPid && s.workerHost === os.hostname() && !identityLive(s.workerPid, s.workerStarttime) && !helperAlive) {
        // Recover only this exact completed transaction in its actual new manager.
        try {
            const receipt = read(path.join(dataDir, 'evolution-apply-receipt.json'));
            const approved = read(path.join(dataDir, 'evolution-approved-runtime.json'));
            if (s.phase === 'applying' && receipt.phase === 'ready' && receipt.programUpdateId === s.runId
                && receipt.expectedHead === s.targetCommit && receipt.oldPid === s.botPid && receipt.oldStarttime === s.botStarttime
                && receipt.newPid === process.pid && receipt.newStarttime === starttime(process.pid)
                && approved.target?.runId === s.runId && approved.target?.commit === s.targetCommit
                && approved.target?.runtimeRoot === ROOT && currentCommit() === s.targetCommit
                && approved.process?.newPid === process.pid && approved.process?.newStarttime === receipt.newStarttime
                && (approved.validation?.state === 'passed' || (approved.programUpdateId === s.runId && approved.validation?.kind === 'published-release' && approved.validation?.state === 'published'))
                && approved.validation?.fingerprint === approved.target?.sourceFingerprint
                && pub.verifyRunningRuntime({ record: approved.target, repoRoot: ROOT, cwd: path.join(ROOT, 'core'), entry: path.join(ROOT, 'core/client.js'), dataDir }).ok
                && receipt.sessionPreservation?.verified === true
                && receipt.sessionPreservation.outcomes?.every(item => item.state === 'preserved')) {
                s = { ...s, phase: 'applied', currentCommit: s.targetCommit, ...preservation(receipt), updatedAt: Date.now() };
                put(path.join(dataDir, STATE), s);
                if (lockHeld(dataDir) && read(path.join(dataDir, LOCK, 'owner.json')).runId === s.runId) release(dataDir, s.runId);
                return safeState(dataDir, root);
            }
        } catch { /* An absent/mismatched receipt cannot prove success. */ }
        // Never trust a previous ready receipt or restart an interrupted update.
        s = { ...s, phase: 'interrupted', reason: '更新进程已退出；旧版本及日志保留，可重新检查更新', updatedAt: Date.now() };
        put(path.join(dataDir, STATE), s);
        if (lockHeld(dataDir) && read(path.join(dataDir, LOCK, 'owner.json')).runId === s.runId) release(dataDir, s.runId);
    }
    let running;
    try { running = currentCommit(root); }
    catch { return { phase: 'unavailable', currentCommit: '', targetCommit: '', source: 'origin/main', reason: '当前部署没有可读取的 Git 版本，请按现有部署方式更新。' }; }
    // Historical checks/transactions keep their original baseline on disk. The
    // status shown to a user always describes this actual running source root.
    const staleCheck = ['idle', 'current', 'available', 'applied'].includes(s.phase) && s.currentCommit && s.currentCommit !== running;
    return { phase: staleCheck ? 'idle' : s.phase, runId: s.runId || '', currentCommit: running, targetCommit: staleCheck ? '' : s.targetCommit || '',
        updatedAt: staleCheck ? 0 : s.updatedAt || 0, failure: s.failure, latestVersion: staleCheck ? null : s.latestVersion || null, reason: staleCheck ? '程序版本已变化，请重新检查上游新版本。' : s.reason || '', connectionPreserved: !staleCheck && s.phase === 'applied' && s.connectionPreserved === true, source: 'origin/main',
        ...(!staleCheck && s.phase === 'available' && s.releaseNotes?.expiresAt > Date.now() && { releaseNotes: s.releaseNotes }) };
}
function currentCommit(root = ROOT) { return cp.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function currentCommitOrEmpty(root) {
    try { return currentCommit(root); } catch { return ''; }
}
function remoteHeadAsync(root) {
    return new Promise((resolve, reject) => cp.execFile('git', ['ls-remote', 'origin', 'refs/heads/main'],
        { cwd: root, timeout: 30000, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout) => {
            const commit = String(stdout || '').trim().split(/\s+/)[0];
            if (error || !/^[a-f0-9]{40}$/.test(commit)) reject(new Error('remote_unreadable'));
            else resolve(commit);
        }));
}
async function publishedRelease() {
    try {
        const endpoint = formatUrl({ protocol: 'https:', hostname: 'api.github.com', pathname: `/repos/${OFFICIAL_PROJECT}/releases/latest` });
        const response = await fetch(endpoint,
            { redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Accept: 'application/vnd.github+json' } });
        if (!response.ok) throw new Error('release_request_failed');
        const release = await response.json();
        if (release.draft || release.prerelease || !/^v\d/.test(release.tag_name)) throw new Error('release_not_stable');
        return versions.parseVersion(JSON.stringify({ version: release.tag_name.slice(1) }));
    } catch { throw new Error('remote_unreadable'); }
}
async function publishedChangelog(version) {
    if (!versions.stableVersion(version)) return null;
    const endpoint = formatUrl({ protocol: 'https:', hostname: 'raw.githubusercontent.com',
        pathname: `/${OFFICIAL_PROJECT}/refs/tags/v${version}/docs/CHANGELOG.md` });
    const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!response.ok || !response.body) return null;
    const reader = response.body.getReader();
    try {
        const chunks = [];
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return Buffer.concat(chunks, size).toString('utf8');
            size += value.byteLength;
            if (size > versions.CHANGELOG_LIMIT) {
                void reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(value);
        }
    } finally { reader.releaseLock(); }
}
async function readReleaseNotes({ currentVersion, latestVersion, currentCommit, targetCommit }, readChangelog) {
    if (!versions.isNewer(currentVersion, latestVersion)) return null;
    try {
        const source = await readChangelog();
        const markdown = source && versions.selectChangelog(source, currentVersion, latestVersion);
        return markdown ? { markdown, currentVersion, latestVersion, currentCommit, targetCommit, expiresAt: Date.now() + NOTES_TTL } : null;
    } catch { return null; }
}
async function check({ root = ROOT, dataDir = getDataDir(), readRemoteHead = remoteHeadAsync, readTargetVersion = versions.targetVersion,
    readPublishedVersion = publishedRelease } = {}) {
    try { assertTrustedOrigin(root); } catch (error) {
        if (!['untrusted_update_source', 'no_git_update_source'].includes(error.message)) throw error;
        const currentVersion = versions.installedVersion(root);
        const running = currentCommitOrEmpty(root);
        const latestVersion = await readPublishedVersion();
        const state = { phase: 'manual', latestVersion };
        // Only the official latest release lookup can authorize a tag read.
        if (readPublishedVersion !== publishedRelease || !versions.isNewer(currentVersion, latestVersion)) return state;
        const target = { currentVersion, latestVersion, currentCommit: running, targetCommit: `v${latestVersion}` };
        const releaseNotes = await readReleaseNotes(target, () => publishedChangelog(latestVersion));
        return releaseNotes ? { ...state, currentCommit: running, targetCommit: target.targetCommit, releaseNotes } : state;
    }
    const status = safeState(dataDir, root);
    if (ACTIVE.has(status.phase)) return status;
    const key = path.resolve(dataDir);
    const token = Symbol('check'); checks.set(key, token);
    const file = path.join(dataDir, STATE);
    const snapshot = () => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
    try {
        let original = snapshot();
        if (original) {
            const previous = JSON.parse(original);
            if (previous.phase === 'available' && previous.releaseNotes) {
                delete previous.releaseNotes;
                if (snapshot() !== original) return safeState(dataDir, root);
                put(file, previous);
                original = snapshot();
            }
        }
        const changed = () => checks.get(key) !== token || snapshot() !== original;
        const targetCommit = await readRemoteHead(root);
        if (changed()) return safeState(dataDir, root);
        const latestVersion = await readTargetVersion(root, targetCommit);
        versions.parseVersion(JSON.stringify({ version: latestVersion }));
        if (changed()) return safeState(dataDir, root);
        const running = currentCommit(root);
        let available = targetCommit !== running;
        let displayVersion = latestVersion;
        if (available && require('../runtime/portable-update-client').managed()) {
            available = await require('./portable-release').checkRelease(root, targetCommit, latestVersion);
            if (!available) displayVersion = versions.installedVersion(root);
            if (changed() || currentCommit(root) !== running) return safeState(dataDir, root);
        }
        const s = { phase: available ? 'available' : 'current', currentCommit: running, targetCommit,
            latestVersion: displayVersion, updatedAt: Date.now() };
        const currentVersion = versions.installedVersion(root);
        if (available && /^[a-f0-9]{40}$/.test(targetCommit) && versions.isNewer(currentVersion, latestVersion)) {
            const releaseNotes = await readReleaseNotes({ ...s, currentVersion }, () => versions.targetChangelog(root, targetCommit));
            if (changed() || currentCommit(root) !== running) return safeState(dataDir, root);
            if (releaseNotes) s.releaseNotes = releaseNotes;
        }
        put(file, s);
        return safeState(dataDir, root);
    } finally { if (checks.get(key) === token) checks.delete(key); }
}
function publicState({ dataDir = getDataDir(), root = ROOT, state } = {}) {
    const status = state || safeState(dataDir, root);
    const currentVersion = versions.installedVersion(root);
    let latestVersion = null;
    try { latestVersion = versions.parseVersion(JSON.stringify({ version: status.latestVersion })); } catch {}
    const notes = status.releaseNotes;
    let showNotes = typeof notes?.markdown === 'string' && notes.markdown.length > 0
        && Buffer.byteLength(notes.markdown) <= versions.CHANGELOG_LIMIT && notes.expiresAt > Date.now()
        && notes.currentVersion === currentVersion && notes.latestVersion === latestVersion
        && versions.isNewer(currentVersion, latestVersion)
        && notes.currentCommit === status.currentCommit && notes.targetCommit === status.targetCommit
        && ((status.phase === 'available' && status.targetCommit !== status.currentCommit)
            || (status.phase === 'manual' && status.targetCommit === `v${latestVersion}`))
        && notes.currentCommit === currentCommitOrEmpty(root);
    if (showNotes && status.phase === 'available') {
        try { assertTrustedOrigin(root); } catch { showNotes = false; }
    }
    const messages = { manual: currentVersion === latestVersion ? '本机版本与官方发布版一致。' : '本部署可查看官方发布版本，请按原安装方式更新。', current: '已是最新版本', applied: '更新完成', failed: '更新未完成，请查看运行日志后重试。',
        interrupted: '更新已中断，请重新检查。', unavailable: '当前部署方式不支持后台更新，请按原部署方式更新。' };
    if (status.phase === 'failed' && status.failure) {
        const details = new Map([
            ['remote_unreadable', '无法从 Git 确认或下载发布版本。请检查网络后重新检查版本。'],
            ['release_git_failed', 'Git 仓库校验失败。请检查本地提交历史、Git 版本和目录权限。'],
            ['worktree_create_failed', 'Git 无法创建新版工作目录。请检查磁盘空间和目录写入权限。'],
            ['release_path_invalid', '更新目录校验失败。请核对源码、数据目录和符号链接。'],
            ['release_identity_changed', '源码或构建文件已变化，请核对本地修改后重新检查版本。'],
            ['worktree_dirty', '检测到源码有本地修改。请保留改动并核对后再更新。'],
            ['frontend_build_failed', '新版面板构建失败。请检查 Node.js 版本和磁盘空间，再重新检查版本。'],
            ['dependency_install_failed', '新版依赖安装失败。请检查网络和磁盘空间后再试。'],
            ['pnpm_unavailable', '未找到可用的 pnpm，请按源码部署说明安装项目指定版本。'],
            ['child_rejected', '账号交接未完成，原服务已保留。请在「设置 → 账号管理」检查连接，等待重连或取码完成。提示需要重新扫码时，请先授权，再检查新版本。'],
            ['upstream_changed_check_again', '上游版本或发布标签已变化，请重新检查版本。'],
        ]);
        messages.failed = details.get(status.failure) || messages.failed;
    }
    return { phase: currentVersion ? status.phase : 'unavailable', currentVersion,
        latestVersion, ...(showNotes && { releaseNotes: { markdown: notes.markdown, expiresAt: notes.expiresAt } }),
        ...(status.phase === 'manual' && { releasePage: formatUrl({protocol: 'https:', hostname: 'github.com', pathname: `/${OFFICIAL_PROJECT}/releases/latest`}) }),
        updateAvailable: !!currentVersion && !!latestVersion && status.phase === 'available' && !!status.targetCommit && status.targetCommit !== status.currentCommit,
        updatedAt: status.updatedAt || 0, message: currentVersion ? messages[status.phase] || '' : messages.unavailable };
}
function restartIdentity(state) {
    return { targetCommit: state.targetCommit, oldPid: state.botPid, oldStartTicks: state.botStarttime };
}
function workerStdio(fd, state) {
    return state.restartIpc ? ['ignore', fd, fd, 'ipc'] : ['ignore', fd, fd];
}
function preservation(receipt) {
    const connectionPreserved = Boolean(receipt.sessionPreservation?.outcomes?.length)
        && receipt.sessionPreservation.outcomes.every(item => item.state === 'preserved');
    return { connectionPreserved, reason: connectionPreserved ? '更新完成，原游戏连接已核验保留' : '更新完成，已核对新版本及登录状态' };
}
function startUpdateWorker(state, runnerRoot, spawn, wxRestart) {
    const { artifactsRoot, dataDir, root, runId } = state;
    const file = path.join(dataDir, STATE);
    const fd = fs.openSync(path.join(artifactsRoot, 'worker.log'), 'a', 0o600);
    let child;
    try { child = spawn(process.execPath, [path.join(runnerRoot, 'core/scripts/program-update-worker.js'), dataDir, runId], {
        cwd: root, detached: true, stdio: workerStdio(fd, state), env: { ...process.env, NODE_OPTIONS: '' },
    }); } finally { fs.closeSync(fd); }
    child.once('spawn', () => {
        const current = read(file);
        if (current.runId === runId && current.phase === 'queued') put(file, { ...current,
            workerPid: child.pid, workerStarttime: starttime(child.pid), workerHost: os.hostname() });
    });
    const failQueued = () => {
        const current = read(file);
        if (current.runId === runId && current.phase === 'queued') {
            put(file, { ...current, phase: 'failed', reason: '更新准备进程启动失败' });
            release(dataDir, runId);
        }
    };
    child.once('error', failQueued);
    child.once('exit', failQueued);
    if (state.restartIpc) {
        bindWxRestartIpc(child, restartIdentity(state), {
            provider: wxRestart,
            isCurrent() {
                const current = read(file);
                const owner = read(path.join(dataDir, LOCK, 'owner.json'));
                if (current.runId !== runId || owner.runId !== runId || current.phase !== 'applying'
                    || current.targetCommit !== state.targetCommit || current.botPid !== process.pid
                    || current.botStarttime !== state.botStarttime || current.workerPid !== child.pid
                    || owner.pid !== child.pid || owner.starttime !== current.workerStarttime
                    || !identityLive(child.pid, current.workerStarttime) || !identityLive(current.helperPid, current.helperStarttime)) return false;
                if (!state.sourceCommit) return true;
                const app = read(path.join(dataDir, 'activity-evolve-state.json'));
                return app.sourceProgramUpdateId === runId && app.status === 'applying' && app.commit === state.sourceCommit
                    && (app.applyingSource !== 'autonomous' || (app.autonomousEvolutionEnabled === true && app.evolutionEnabled !== false));
            },
        });
        child.channel?.unref();
    }
    child.unref();
}

function begin({ wxRestart, root = ROOT, dataDir = getDataDir(), spawn = cp.spawn, resolvePane = paneFor, ownerPid = process.pid, publishedTarget = null, sourceCommit = '' } = {}) {
    assertTrustedOrigin(root); safeState(dataDir, root);
    let previous;
    if (publishedTarget && /^[a-f0-9]{40}$/.test(publishedTarget.commit || '')) previous = { phase: 'available', currentCommit: currentCommit(root), targetCommit: publishedTarget.commit, latestVersion: publishedTarget.version };
    else {
        try { previous = read(path.join(dataDir, STATE)); }
        catch (error) { if (error.code === 'ENOENT') throw new Error('check_update_first'); throw error; }
    }
    let versionReady = false;
    try { versionReady = !!versions.parseVersion(JSON.stringify({ version: previous.latestVersion })); } catch {}
    if (!versionReady || previous.phase !== 'available' || previous.currentCommit !== currentCommit(root)) throw new Error('check_update_first');
    const panel = require('../runtime/portable-update-client');
    if (panel.managed() && !panel.available()) throw new Error('manager_starting');
    const managed = panel.available() && ownerPid === process.pid && root === ROOT && !sourceCommit && !publishedTarget;
    const runId = managed ? crypto.randomUUID() : `program-${Date.now()}-${crypto.randomUUID()}`;
    acquire(dataDir, runId, managed);
    try {
        if (busyEvolution(dataDir, sourceCommit === previous.targetCommit ? sourceCommit : '')) throw new Error('evolution_busy');
        if (managed) {
            const request = { phase: 'queued', portable: true, runId, updatedAt: Date.now(),
                currentCommit: previous.currentCommit, targetCommit: previous.targetCommit, latestVersion: previous.latestVersion };
            put(path.join(dataDir, STATE), request);
            try { panel.install(request); }
            catch (err) {
                put(path.join(dataDir, STATE), { ...request, phase: 'interrupted' });
                throw err;
            }
            return request;
        }
        const tmuxTarget = resolvePane(ownerPid);
        const artifactsRoot = path.join(resolveKnowledgeDir({ dataDir }), 'program-updates', runId);
        fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
        const { releaseNotes: _releaseNotes, ...checked } = previous;
        const state = { version: 1, ...checked, phase: 'queued', restartIpc: supportsWxRestart(wxRestart), runId, root, dataDir, artifactsRoot, tmuxTarget, sourceCommit: sourceCommit === previous.targetCommit ? sourceCommit : '',
            workerPid: process.pid, workerStarttime: starttime(process.pid), workerHost: os.hostname(),
            botPid: ownerPid, botStarttime: starttime(ownerPid), adminPort: Number(process.env.ADMIN_PORT) || 3007, updatedAt: Date.now() };
        put(path.join(dataDir, STATE), state);
        startUpdateWorker(state, root, spawn, wxRestart);
        return safeState(dataDir, root);
    } catch (error) { release(dataDir, runId); throw error; }
}
function validationEnv(options) {
    return require('./program-update-overlay').validationEnv(options);
}
function makeExecutor(logDir, onBuild) {
    let sequence = 0;
    return async (bin, args, options) => {
        if (args.includes('build') && args.includes('--outDir')) {
            const stats = path.join(options.cwd, 'stats.html');
            if (!fs.existsSync(stats)) { try { fs.lstatSync(stats); } catch { fs.symlinkSync(path.join(logDir, 'visualizer-stats.html'), stats); } }
            else if (!fs.lstatSync(stats).isSymbolicLink()) throw new Error('build_stats_destination_occupied');
        }
        const fd = fs.openSync(path.join(logDir, `${++sequence}-validation.log`), 'a', 0o600);
        try { await new Promise((resolve, reject) => {
            const child = cp.spawn(bin, args, { ...options, stdio: ['ignore', fd, fd] });
            child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error('validation_failed')));
        }); } finally { fs.closeSync(fd); }
        if (args.includes('build') && args.includes('--outDir') && onBuild) onBuild(args[args.indexOf('--outDir') + 1]);
    };
}
async function prepareDependencies({ sourceRoot, taskRoot, artifactsRoot, execute = makeExecutor(artifactsRoot) }) {
    const cache = require('./program-update-cache');
    const reuse = cache.reusableDependencies(sourceRoot, taskRoot);
    if (reuse.reused) {
        linkDependencies(sourceRoot, taskRoot);
        for (const [context, root] of reuse.identity.roots) if (fs.realpathSync(path.join(taskRoot, context, 'node_modules')) !== root) throw new Error('dependency_identity_changed');
        return { root: sourceRoot, reused: true };
    }
    for (const relative of ['node_modules', 'core/node_modules', 'web/node_modules']) {
        const file = path.join(taskRoot, relative); try { if (fs.lstatSync(file).isSymbolicLink()) fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const root = path.join(artifactsRoot, 'dependencies'); fs.mkdirSync(root, { mode: 0o700 });
    for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'core/package.json', 'web/package.json', '.npmrc', 'core/.npmrc', 'web/.npmrc', '.pnpmfile.cjs', '.pnpmfile.js']) {
        const from = path.join(taskRoot, file);
        if (!fs.existsSync(from)) continue;
        const out = path.join(root, file); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.copyFileSync(from, out);
    }
    await execute('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd: root, env: offlineEnv() });
    linkDependencies(root, taskRoot);
    return { root, reused: false };
}

async function runWorker(dataDir, runId) {
    let state = read(path.join(dataDir, STATE));
    if (state.runId !== runId || state.phase !== 'queued' || read(path.join(dataDir, LOCK, 'owner.json')).runId !== runId) throw new Error('stale_update_worker');
    const set = (phase, fields = {}) => {
        if (read(path.join(dataDir, STATE)).runId !== runId) throw new Error('stale_update_worker');
        state = { ...state, ...fields, phase, updatedAt: Date.now() }; put(path.join(dataDir, STATE), state);
    };
    set('fetching', { workerPid: process.pid, workerStarttime: starttime(process.pid), workerHost: os.hostname() });
    put(path.join(dataDir, LOCK, 'owner.json'), { runId, pid: process.pid, starttime: starttime(process.pid), host: os.hostname() });
    try {
        if (busyEvolution(dataDir, state.sourceCommit === state.targetCommit ? state.sourceCommit : '')) throw new Error('evolution_busy');
        assertTrustedOrigin(state.root);
        if (currentCommit(state.root) !== state.currentCommit || starttime(state.botPid) !== state.botStarttime) throw new Error('running_version_changed');
        const owner = pub.ownerStorageRoot(dataDir, state.root);
        const proofDir = path.join(state.artifactsRoot, 'proof'); fs.mkdirSync(proofDir, { recursive: true, mode: 0o700 });
        const priorHold = pub.readHoldManifest(dataDir);
        const hold = priorHold && pub.verifyHoldUnchanged(owner, priorHold).ok ? priorHold : pub.buildHoldManifest(owner);
        pub.recordHoldManifest(proofDir, hold);
        const provenance = pub.createTaskWorkspace({ repoRoot: owner, dataDir: proofDir, runId });
        if (provenance.publicBase !== state.targetCommit) throw new Error('upstream_changed_check_again');
        const taskRoot = provenance.taskRoot;
        // Reuse the matching installed graph; changed inputs install in isolation.
        // Retained source and the physical host's dependencies are never replaced.
        set('dependencies', { proofDir, taskRoot });
        const cache = require('./program-update-cache');
        const dependencyPreparation = await prepareDependencies({ sourceRoot: state.root, taskRoot, artifactsRoot: state.artifactsRoot });
        const depRoot = dependencyPreparation.root;
        set('dependencies', { dependenciesReused: dependencyPreparation.reused });
        // Published application updates deploy the owner's release directly.
        // Developer regression runs belong before publication, not installation.
        const release = cache.recordPublishedRelease({ dataDir: proofDir, sourceRoot: taskRoot, commit: state.targetCommit, runId });
        set('overlay', { installOnly: true, release });
        const overlay = await require('./program-update-overlay').prepareOverlay({ owner, taskRoot, artifactsRoot: state.artifactsRoot, executeFactory: makeExecutor, installOnly: true, runId, dataDir });
        set('preparing');
        const runtime = pub.prepareRuntimeWorkspace({ repoRoot: owner, runId, commit: state.targetCommit, dataDir: proofDir, validatedSourceRoot: taskRoot, options: { publishedRelease: true } });
        linkDependencies(depRoot, runtime.runtimeRoot);
        const dataLink = path.join(runtime.runtimeRoot, 'core/data');
        if (!fs.lstatSync(dataLink).isSymbolicLink()) throw new Error('runtime_data_not_link');
        fs.unlinkSync(dataLink); fs.symlinkSync(dataDir, dataLink, 'dir');
        if (!pub.verifyHoldUnchanged(owner, hold).ok) throw new Error('retained_source_changed');
        const target = { runId, commit: state.targetCommit, runtimeRoot: runtime.runtimeRoot, sourceFingerprint: runtime.logicFingerprint, holdDigest: pub.holdDigest(hold), createdAt: Date.now() };
        pub.recordApplyTarget(proofDir, target);
        const sharedProofBackup = path.join(proofDir, 'previous-shared-records.json');
        const names = ['evolution-workspace.json', 'evolution-holds.json', 'program-update-release.json', 'evolution-apply-target.json'];
        put(sharedProofBackup, Object.fromEntries(names.map(name => [name, fs.existsSync(path.join(dataDir, name)) ? fs.readFileSync(path.join(dataDir, name), 'utf8') : null])));
        set('applying', { target, overlay, sharedProofBackup });
        for (const name of names) put(path.join(dataDir, name), read(path.join(proofDir, name)));
        const script = path.join(taskRoot, 'core/scripts/evolution-apply-process.js');
        await new Promise((resolve, reject) => {
            if (state.restartIpc && !process.connected) throw new Error('update_manager_disconnected');
            const fd = fs.openSync(path.join(state.artifactsRoot, 'apply.log'), 'a', 0o600);
            let helper;
            try { helper = cp.spawn(process.execPath, [script, '--bot-pid', String(state.botPid), '--bot-starttime', state.botStarttime,
                '--expected-head', state.targetCommit, '--tmux-target', state.tmuxTarget, '--data-dir', dataDir,
                '--admin-port', String(state.adminPort), '--node-bin-dir', path.dirname(process.execPath), '--target-root', runtime.runtimeRoot,
                '--program-update', runId, '--proof-dir', proofDir], { cwd: state.root, stdio: workerStdio(fd, state), env: { ...process.env, NODE_OPTIONS: '' } });
            } finally { fs.closeSync(fd); }
            if (state.restartIpc) relayWxRestartIpc(helper, restartIdentity(state));
            helper.once('spawn', () => set('applying', { helperPid: helper.pid, helperStarttime: starttime(helper.pid) }));
            helper.once('error', reject); helper.once('exit', code => code === 0 ? resolve() : reject(new Error('apply_failed')));
        });
        const receipt = read(path.join(dataDir, 'evolution-apply-receipt.json'));
        if (receipt.phase !== 'ready' || receipt.expectedHead !== state.targetCommit || receipt.oldPid !== state.botPid
            || receipt.oldStarttime !== state.botStarttime || receipt.programUpdateId !== runId
            || receipt.sessionPreservation?.outcomes?.some(item => item.state !== 'preserved')) throw new Error('apply_receipt_mismatch');
        const dispatcherUpdated = upgradeOwnerDispatcher({ owner, oldRoot: state.root, targetRoot: taskRoot, dataDir, runId });
        set('applied', { dispatcherUpdated, currentCommit: state.targetCommit, ...preservation(receipt) });
    } catch (error) {
        // Raw child output stays in the private log; the API exposes stable stages.
        let receipt;
        try { receipt = read(path.join(dataDir, 'evolution-apply-receipt.json')); } catch {}
        if (state.sharedProofBackup && (!receipt || receipt.programUpdateId !== runId || receipt.phase === 'rolled_back')) restoreSharedProof(dataDir, state);
        fs.appendFileSync(path.join(state.artifactsRoot, 'worker.log'), `${JSON.stringify({ phase: state.phase, error: String(error.message).slice(0, 300) })  }\n`);
        set('failed', { reason: receipt?.programUpdateId === runId && receipt.phase === 'rolled_back'
            ? '更新未完成，已核验恢复原版本及原游戏连接' : `更新未完成（${state.phase}），当前运行状态和详细记录已保留` });
        throw error;
    } finally { release(dataDir, runId); }
}
// Keep the original checkout's startup router compatible after a release switch.
// Only the unchanged previous router is advanced; user edits are retained.
function upgradeOwnerDispatcher({ owner, oldRoot, targetRoot, dataDir, runId }) {
    const relative = 'core/src/runtime/approved-runtime-entry.js';
    const destination = path.join(owner, relative); const oldFile = path.join(oldRoot, relative); const source = path.join(targetRoot, relative);
    if (!fs.existsSync(destination) || !fs.existsSync(oldFile) || !fs.existsSync(source)) return false;
    const current = fs.readFileSync(destination); const next = fs.readFileSync(source);
    if (current.equals(next)) return true;
    if (!current.equals(fs.readFileSync(oldFile))) return false;
    if (cp.execFileSync('git', ['diff', '--cached', '--binary', '--', relative], { cwd: owner }).length) return false;
    const previousHold = pub.readHoldManifest(dataDir);
    if (!previousHold || !pub.verifyHoldUnchanged(owner, previousHold).ok) return false;
    const certificateFile = path.join(dataDir, 'evolution-approved-runtime.json');
    const certificate = read(certificateFile);
    if (certificate.programUpdateId !== runId) throw new Error('dispatcher_release_mismatch');
    const mode = fs.statSync(destination).mode & 0o777;
    const names = ['evolution-holds.json', 'evolution-apply-target.json', 'evolution-approved-runtime.json', 'evolution-apply-receipt.json'];
    const backups = names.map(name => [path.join(dataDir, name), fs.readFileSync(path.join(dataDir, name))]);
    const replace = bytes => { const temp = `${destination  }.${  crypto.randomUUID()  }.tmp`; fs.writeFileSync(temp, bytes, { mode, flag: 'wx' }); fs.chmodSync(temp, mode); fs.renameSync(temp, destination); };
    try {
        replace(next);
        const inspected = require('./evolution-worktree').inspectWorktree(owner);
        const updated = { ...previousHold, recordedAt: Date.now(), publicBase: { head: inspected.head, remoteMain: certificate.target.commit }, worktree: { ...inspected } };
        const others = files => files.filter(file => file !== relative).join('\0');
        if (inspected.head !== previousHold.worktree.head || others(updated.worktree.files) !== others(previousHold.worktree.files)
            || Object.keys(previousHold.worktree.fileFingerprints).some(file => file !== relative && previousHold.worktree.fileFingerprints[file] !== updated.worktree.fileFingerprints[file])) throw new Error('dispatcher_retained_source_changed');
        pub.recordHoldManifest(dataDir, updated);
        certificate.target.holdDigest = pub.holdDigest(updated);
        certificate.maintenance = { kind: 'startup-router-compatible', recordedAt: Date.now() };
        pub.recordApplyTarget(dataDir, certificate.target); put(certificateFile, certificate);
        const receiptFile = path.join(dataDir, 'evolution-apply-receipt.json'); const receipt = read(receiptFile);
        if (receipt.programUpdateId === runId && receipt.phase === 'ready') put(receiptFile, { ...receipt, holdDigest: certificate.target.holdDigest, maintainedAt: Date.now() });
        return true;
    } catch (error) {
        replace(current);
        for (const [file, bytes] of backups) { const temp = `${file  }.${  crypto.randomUUID()  }.restore`; fs.writeFileSync(temp, bytes, { mode: 0o600 }); fs.renameSync(temp, file); }
        throw error;
    }
}
function assertCandidate({ dataDir, runId, proofDir, expectedHead, botPid, botStarttime }) {
    const s = read(path.join(dataDir, STATE));
    if (s.runId !== runId || s.phase !== 'applying' || s.proofDir !== proofDir || s.targetCommit !== expectedHead
        || s.botPid !== botPid || s.botStarttime !== botStarttime || read(path.join(dataDir, LOCK, 'owner.json')).runId !== runId) throw new Error('update_certificate_mismatch');
    for (const name of ['evolution-workspace.json', 'evolution-holds.json', s.installOnly ? 'program-update-release.json' : 'evolution-validation.json', 'evolution-apply-target.json']) {
        if (sha(JSON.stringify(read(path.join(proofDir, name)))) !== sha(JSON.stringify(read(path.join(dataDir, name))))) throw new Error('update_proof_drift');
    }
    require('./program-update-overlay').verifyOverlay(s.overlay);
    return s;
}
function restoreSharedProof(dataDir, state) {
    const previous = read(state.sharedProofBackup);
    for (const name of ['evolution-workspace.json', 'evolution-holds.json', state.installOnly ? 'program-update-release.json' : 'evolution-validation.json', 'evolution-apply-target.json']) {
        if (previous[name] === null) fs.rmSync(path.join(dataDir, name), { force: true });
        else put(path.join(dataDir, name), JSON.parse(previous[name]));
    }
}
module.exports = { upgradeOwnerDispatcher, prepareDependencies, publicState, validationEnv, offlineEnv, restoreSharedProof, check, begin, safeState, runWorker, lockHeld, assertTrustedOrigin, assertOfficialUrl, assertCandidate, starttime, put, read, makeExecutor, linkDependencies };
