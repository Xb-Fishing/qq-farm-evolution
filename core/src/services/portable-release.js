'use strict';

// Release preparation never operates on the running installation's dependencies.
// Only the supervisor can select an already built tree for a restart.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { createRequire } = require('node:module');
const { offlineEnv } = require('./program-build');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const VERSION = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/;
const gitOptions = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.longpaths=true'];

function check(condition, reason = 'release_unverified') {
    if (!condition) throw new Error(reason);
}

function environment() {
    const env = offlineEnv();
    for (const key of Object.keys(env)) {
        if (/^(?:ESBUILD_BINARY_PATH|GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES))$/i.test(key)) delete env[key];
    }
    return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', CI: 'true', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' };
}

function git(cwd, ...args) {
    try {
        return cp.execFileSync('git', [...gitOptions, ...args], {
            cwd, encoding: 'utf8', env: environment(), windowsHide: true, timeout: 30000,
            maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
        }).trimEnd();
    } catch { throw new Error('release_git_failed'); }
}

function run(cwd, bin, args, reason, timeout = 120000) {
    return new Promise((resolve, reject) => {
        cp.execFile(bin, args, {
            cwd, env: environment(), encoding: 'utf8', windowsHide: true, shell: false,
            timeout, maxBuffer: 16 * 1024 * 1024,
        }, (error, stdout) => error ? reject(new Error(reason)) : resolve(stdout));
    });
}

// Git for Windows may use slash separators and a different drive-letter case.
function samePath(left, right) {
    return path.isAbsolute(left) && path.isAbsolute(right) && path.relative(left, right) === '';
}

function contains(base, target) {
    const relative = path.relative(base, target);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${  path.sep}`);
}

function directory(dir) {
    check(path.isAbsolute(dir) && path.resolve(dir) === dir && samePath(fs.realpathSync(dir), dir)
        && fs.lstatSync(dir).isDirectory(), 'release_path_invalid');
    return dir;
}

function childDirectory(base, name, create) {
    const dir = path.join(base, name);
    if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
    return directory(dir);
}

function regular(file) {
    check(fs.lstatSync(file).isFile() && samePath(fs.realpathSync(file), file), 'release_path_invalid');
    return fs.readFileSync(file);
}

function workspace(owner, dataDir, runId, create) {
    check(typeof runId === 'string' && UUID.test(runId), 'release_path_invalid');
    if (create) git(owner, 'check-ignore', '-q', '--', `tmp/panel-releases/${  runId}`);
    const tmp = childDirectory(owner, 'tmp', create);
    const parent = childDirectory(tmp, 'panel-releases', create);
    const root = path.join(parent, runId);
    check(!contains(root, dataDir) && !contains(dataDir, root), 'release_path_invalid');
    return root;
}

function trusted(root) {
    // Git expands insteadOf when reporting the effective fetch URL.
    require('./program-update').assertOfficialUrl(git(root, 'remote', 'get-url', '--all', 'origin'));
}

// Older Git prints unknown rev-parse options verbatim. Resolve relative
// metadata against the checkout that answered, including linked worktrees.
function commonDirectory(root) {
    try { return fs.realpathSync(path.resolve(root, git(root, 'rev-parse', '--git-common-dir'))); }
    catch { throw new Error('release_git_failed'); }
}

function inspect(root, common, original = false) {
    directory(root);
    check(samePath(fs.realpathSync(git(root, 'rev-parse', '--show-toplevel')), root)
        && samePath(commonDirectory(root), common), 'release_repo_mismatch');
    trusted(root);
    const changes = git(root, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none');
    // The original checkout owns this tracked, mutable input. Never apply this
    // exception to staged changes, other files, symlinks or the new release.
    if (original && changes === ' M core/share.txt') regular(path.join(root, 'core/share.txt'));
    else check(!changes, 'worktree_dirty');
    return git(root, 'rev-parse', '--verify', 'HEAD');
}

function baseline(owner, current, dataDir) {
    directory(owner);
    directory(dataDir);
    const common = commonDirectory(owner);
    const base = inspect(owner, common, true);
    if (!samePath(current, owner)) {
        check(samePath(current, workspace(owner, dataDir, path.basename(current), false)), 'release_path_invalid');
    }
    const running = samePath(current, owner) ? base : inspect(current, common);
    check(!require('./program-update-overlay').hasRegisteredOverlay(owner), 'overlay_registration_required');
    return { common, base, running };
}

function versionOf(root) {
    const versions = ['package.json', 'core/package.json', 'web/package.json']
        .map(file => JSON.parse(regular(path.join(root, file))).version);
    check(versions.every(value => typeof value === 'string' && VERSION.test(value) && value === versions[0]), 'program_version_invalid');
    return versions[0];
}

function newer(version, before) {
    const next = version.split('.').map(Number);
    const previous = before.split('.').map(Number);
    const index = next.findIndex((value, i) => value !== previous[i]);
    return index >= 0 && next[index] > previous[index];
}

async function upstream(owner, head, version) {
    trusted(owner);
    const tag = `refs/tags/v${  version}`;
    const refs = ['refs/heads/main', tag, `${tag  }^{}`];
    const text = await run(owner, 'git', [...gitOptions, 'ls-remote', 'origin', ...refs], 'remote_unreadable', 30000);
    const seen = new Map();
    for (const row of text.trim().split(/\r?\n/)) {
        const [sha, ref] = row.split('\t');
        check(SHA.test(sha) && refs.includes(ref) && !seen.has(ref), 'remote_unreadable');
        seen.set(ref, sha);
    }
    check(seen.get(refs[0]) === head && seen.has(tag) && (seen.get(refs[2]) || seen.get(tag)) === head, 'upstream_changed_check_again');
}

async function checkRelease(root, head, version) {
    if (typeof version !== 'string' || !VERSION.test(version) || !newer(version, versionOf(root))) return false;
    if (typeof head !== 'string' || !SHA.test(head)) return false;
    try {
        await upstream(root, head, version);
        return true;
    } catch (error) {
        if (error.message === 'upstream_changed_check_again') return false;
        throw error;
    }
}

// npm's Windows shims are command scripts, not native executables. Prefer the
// installed JS entry with this Node, then a native pnpm installation.
function packageManager({ platform, execPath, env } = process, isFile = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    const windows = platform === 'win32';
    const paths = windows ? path.win32 : path.posix;
    const bin = paths.dirname(execPath);
    const dirs = [bin, paths.resolve(bin, '../lib'), ...(env.PATH || env.Path || '').split(paths.delimiter)];
    if (windows) {
        // npm's default Windows prefix can be absent from a service's PATH.
        dirs.push(env.npm_config_prefix || env.NPM_CONFIG_PREFIX, env.PNPM_HOME);
        if (env.APPDATA) dirs.push(paths.join(env.APPDATA, 'npm'));
    }
    const roots = [...new Set(dirs.filter(dir => dir && paths.isAbsolute(dir)))];
    for (const tool of ['pnpm', 'corepack']) {
        const entry = tool === 'pnpm' ? 'node_modules/pnpm/bin/pnpm.cjs' : 'node_modules/corepack/dist/pnpm.js';
        for (const dir of roots) {
            const script = paths.join(dir, entry);
            if (isFile(script)) return [execPath, script];
            const file = paths.join(dir, tool + (windows ? '.exe' : ''));
            if (isFile(file)) return tool === 'pnpm' ? [file] : [file, 'pnpm'];
        }
    }
    throw new Error('pnpm_unavailable');
}

// A restrictive install umask may strip the native tool's executable bit.
// Follow Vite's actual frozen dependency graph, never a global binary or a
// recursive chmod. pnpm may have hard-linked even a fresh install to its store.
function prepareBundler(root) {
    if (process.platform === 'win32') return;
    const web = path.join(root, 'web/package.json');
    const app = JSON.parse(regular(web));
    if (!app.devDependencies?.vite && !app.dependencies?.vite) return;
    function dependency(parent, name) {
        const file = fs.realpathSync(createRequire(parent).resolve(`${name  }/package.json`));
        check(['node_modules', 'web/node_modules'].some(folder => contains(path.join(root, folder), file)), 'dependency_outside_release');
        const manifest = JSON.parse(regular(file));
        check(manifest.name === name, 'dependency_identity_changed');
        return { file, manifest };
    }
    const vite = dependency(web, 'vite');
    if (!vite.manifest.dependencies?.esbuild) return;
    const tool = dependency(vite.file, 'esbuild');
    const name = `@esbuild/${  process.platform  }-${  process.arch}`;
    const native = dependency(tool.file, name);
    const version = tool.manifest.version;
    check(typeof version === 'string' && tool.manifest.optionalDependencies?.[name] === version
        && native.manifest.version === version && native.manifest.os?.includes(process.platform)
        && native.manifest.cpu?.includes(process.arch), 'dependency_identity_changed');
    const bin = directory(path.join(path.dirname(native.file), 'bin'));
    const file = path.join(bin, 'esbuild');
    check(fs.lstatSync(file).isFile(), 'dependency_identity_changed');
    try { fs.accessSync(file, fs.constants.X_OK); return; }
    catch (error) { if (error.code !== 'EACCES') throw error; }
    const bytes = regular(file);
    check(bytes.length > 0, 'dependency_identity_changed');
    const temp = path.join(bin, `.executable-${  crypto.randomUUID()}`);
    const fd = fs.openSync(temp, 'wx', 0o700);
    try {
        try {
            fs.writeFileSync(fd, bytes);
            fs.fchmodSync(fd, 0o700);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temp, file);
        fs.accessSync(file, fs.constants.X_OK);
    } finally { fs.rmSync(temp, { force: true }); }
}

// Bind the release to the bytes actually checked out, independent of the Node
// runtime. Read the commit's file list even if index flags hide local changes.
function sourceDigest(root) {
    const files = git(root, 'ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0').filter(Boolean);
    check(files.includes('core/client.js') && files.includes('pnpm-lock.yaml'), 'release_identity_changed');
    const hash = crypto.createHash('sha256');
    for (const name of files) {
        const file = path.join(root, name);
        check(contains(root, file), 'release_path_invalid');
        const content = regular(file);
        hash.update(JSON.stringify([name, content.length])).update(content);
    }
    return hash.digest('hex');
}

function buildDigest(root) {
    const dist = directory(path.join(root, 'web', 'dist'));
    const html = regular(path.join(dist, 'index.html')).toString();
    check(/<script\b[^>]+\bsrc=["']\/?assets\//i.test(html), 'build_incomplete');
    const assets = Array.from(html.matchAll(/\b(?:src|href)=["']\/?(assets\/[^"']+)["']/gi), match => match[1]);
    check(assets.some(name => name.endsWith('.js')) && assets.some(name => name.endsWith('.css')), 'build_incomplete');
    for (const name of assets) {
        check(/^assets\/[\w-][\w.-]*$/.test(name)
            && regular(path.join(dist, name)).length > 0, 'build_incomplete');
    }
    const hash = crypto.createHash('sha256');
    function visit(dir) {
        for (const item of fs.readdirSync(dir).sort()) {
            const file = path.join(dir, item);
            if (fs.lstatSync(file).isDirectory()) visit(file);
            else {
                const content = regular(file);
                hash.update(JSON.stringify([path.relative(dist, file), content.length])).update(content);
            }
        }
    }
    visit(dist);
    return hash.digest('hex');
}

// A manual pull can advance the original checkout beyond the active build.
// Only resume the recorded build. Local refs never authorize an installation.
function canResumeAfterOwnerFastForward({ owner, dataDir, base, root, commit, version }) {
    try {
        const active = readActiveRelease(dataDir);
        if (!active || active.commit !== commit || active.version !== version || !samePath(active.root, root)) return false;
        const pulled = versionOf(owner);
        if (!newer(pulled, version)
            || git(owner, 'rev-parse', '--verify', 'refs/tags/v' + pulled + '^{commit}') !== base) return false;
        git(owner, 'merge-base', '--is-ancestor', commit, base);
        git(owner, 'merge-base', '--is-ancestor', base, 'refs/remotes/origin/main');
        return true;
    } catch { return false; }
}

function readActiveRelease(dataDir) {
    const file = path.join(dataDir, 'portable-active.json');
    try {
        if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
        const active = JSON.parse(regular(file));
        check(active && typeof active.root === 'string' && path.isAbsolute(active.root)
            && typeof active.commit === 'string' && SHA.test(active.commit)
            && typeof active.version === 'string' && VERSION.test(active.version), 'release_identity_changed');
        return active;
    } catch { throw new Error('release_identity_changed'); }
}

function assertActiveReleaseUnchanged(dataDir, previous) {
    const active = readActiveRelease(dataDir);
    check(previous ? active && samePath(active.root, previous.root) && active.commit === previous.commit
        && active.version === previous.version : !active, 'release_identity_changed');
}

function verifyActiveRelease({ owner, current, dataDir, commit }, verify = verifyRelease) {
    if (samePath(current, owner)) {
        check(baseline(owner, owner, dataDir).running === commit && !readActiveRelease(dataDir), 'release_identity_changed');
        return;
    }
    const active = readActiveRelease(dataDir);
    check(active && samePath(active.root, current) && active.commit === commit, 'release_identity_changed');
    try {
        // Verify the recorded fallback as on a cold boot, without activating it.
        verify({ owner, current: owner, dataDir, root: current, commit, version: active.version });
    } catch { throw new Error('release_identity_changed'); }
    assertActiveReleaseUnchanged(dataDir, active);
}

function verifyRelease({ owner, current, dataDir, root, commit, version, activating = false, currentCommit }) {
    check(typeof commit === 'string' && SHA.test(commit) && typeof version === 'string' && VERSION.test(version));
    const { common, base, running } = baseline(owner, current, dataDir);
    check(samePath(root, workspace(owner, dataDir, path.basename(root), false)), 'release_path_invalid');
    check(inspect(root, common) === commit && versionOf(root) === version, 'release_identity_changed');
    const proof = JSON.parse(regular(`${root  }.json`));
    if (activating) check(base === proof.base && running === proof.previous && running === currentCommit, 'release_identity_changed');
    const advanced = proof.base !== base && base !== commit && samePath(current, owner)
        && canResumeAfterOwnerFastForward({ owner, dataDir, base, root, commit, version });
    check(typeof proof.base === 'string' && SHA.test(proof.base) && (proof.base === base || base === commit || advanced)
        && proof.commit === commit && proof.version === version && samePath(proof.dataDir, dataDir)
        && samePath(proof.root, root) && (running === proof.previous || running === commit || samePath(current, owner))
        && proof.source === sourceDigest(root) && proof.build === buildDigest(root), 'release_identity_changed');
    git(root, 'merge-base', '--is-ancestor', proof.base, commit);
    if (!advanced) git(root, 'merge-base', '--is-ancestor', running, commit);
    if (activating) verifyActiveRelease({ owner, current, dataDir, commit: currentCommit });
    return true;
}

async function prepareRelease({ owner, current, dataDir, head, version, runId }) {
    check(typeof head === 'string' && SHA.test(head) && typeof version === 'string' && VERSION.test(version), 'program_version_invalid');
    const { common, base, running } = baseline(owner, current, dataDir);
    verifyActiveRelease({ owner, current, dataDir, commit: running });
    check(newer(version, versionOf(current)), 'program_version_invalid');
    const root = workspace(owner, dataDir, runId, true);
    check(!fs.lstatSync(root, { throwIfNoEntry: false }) && !fs.lstatSync(`${root  }.json`, { throwIfNoEntry: false }), 'release_path_occupied');
    await upstream(owner, head, version);
    trusted(owner);
    // The version check normally fetched this exact object. Reuse it only
    // after checking the live branch and tag, never a local ref or FETCH_HEAD.
    let cached = false;
    try { cached = git(owner, 'cat-file', '-t', head) === 'commit'; }
    catch { /* The object may have been pruned since the check. */ }
    if (!cached) {
        await run(owner, 'git', [...gitOptions, 'fetch', '--no-recurse-submodules', '--no-write-fetch-head', '--no-tags', 'origin', head], 'remote_unreadable');
    }
    if (base !== running && git(owner, 'merge-base', base, running) === running) {
        // Require a target at or beyond both checkouts after a manual pull.
        git(owner, 'merge-base', '--is-ancestor', base, head);
        check(head === base || newer(version, versionOf(owner)), 'upstream_changed_check_again');
    } else {
        git(owner, 'merge-base', '--is-ancestor', base, running);
    }
    git(owner, 'merge-base', '--is-ancestor', running, head);
    check(!git(owner, 'ls-tree', '-r', '-z', head).split('\0').some(line => line && !/^100(?:644|755) blob /.test(line)), 'release_path_invalid');
    workspace(owner, dataDir, runId, false);
    await run(owner, 'git', [...gitOptions, 'worktree', 'add', '--detach', root, head], 'worktree_create_failed');
    check(inspect(root, common) === head && versionOf(root) === version, 'program_version_invalid');
    const source = sourceDigest(root);
    const [bin, ...prefix] = packageManager();
    // A frozen isolated install lets pnpm reuse its store for unchanged inputs;
    // lock changes never write into the running tree, even its TS build cache.
    await run(root, bin, [...prefix, 'install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline', '--prod=false'], 'dependency_install_failed', 600000);
    prepareBundler(root);
    await run(root, bin, [...prefix, '-C', 'web', 'build'], 'frontend_build_failed', 600000);
    await upstream(owner, head, version);
    check(git(current, 'rev-parse', 'HEAD') === running && git(owner, 'rev-parse', 'HEAD') === base, 'release_identity_changed');
    const proof = { root, dataDir, base, previous: running, commit: head, version, source, build: buildDigest(root) };
    fs.writeFileSync(`${root  }.json`, JSON.stringify(proof), { flag: 'wx', mode: 0o600 });
    verifyRelease({ owner, current, dataDir, root, commit: head, version, activating: true, currentCommit: running });
    return { root, commit: head, version };
}

module.exports = { checkRelease, prepareRelease, verifyRelease, packageManager,
    readActiveRelease, assertActiveReleaseUnchanged, verifyActiveRelease };
