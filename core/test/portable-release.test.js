'use strict';

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { checkRelease, prepareRelease, verifyRelease, packageManager } = require('../src/services/portable-release');
const { supervise } = require('../src/runtime/portable-update-host');

function put(root, relative, text) {
    const file = path.resolve(root, relative);
    assert.ok(file.startsWith(root + path.sep));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}

function git(root, ...args) {
    return cp.execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=fixture',
        '-c', 'user.email=fixture@invalid', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function fixture(t, external = false, { initialVersion = '1.0.0', client = 'module.exports = {};\n' } = {}) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'panel release '));
    const owner = path.join(dir, 'original');
    const upstream = path.join(dir, 'upstream');
    const origin = require('node:url').format({ protocol: 'https:', hostname: 'github.com', pathname: '/Xb-Fishing/qq-farm-evolution.git' });
    const dataDir = external ? path.join(dir, 'shared data') : path.join(owner, 'core/data');
    const data = { inputs: [], calls: [], reads: 0, origin, owner, upstream, dataDir };
    t.after(async () => {
        try { await data.close?.(); }
        finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    git(dir, 'init', '-q', '-b', 'main', upstream);
    function publish(version, lock = 'initial', annotated = false) {
        for (const filename of ['package.json', 'core/package.json', 'web/package.json']) {
            const tools = data.install && filename === 'web/package.json' ? { devDependencies: { vite: '1.0.0' } } : {};
            put(upstream, filename, JSON.stringify({ version, ...tools }));
        }
        put(upstream, 'pnpm-lock.yaml', lock);
        git(upstream, 'add', '.');
        git(upstream, 'commit', '-qm', `version ${  version}`);
        git(upstream, 'tag', ...(annotated ? ['-a', '-m', 'release'] : []), `v${  version}`);
        const head = git(upstream, 'rev-parse', 'HEAD');
        return { owner, current: owner, dataDir, head, version, runId: randomUUID() };
    }
    put(upstream, '.gitignore', 'tmp/\nweb/dist/\nnode_modules/\ncore/data/\n');
    put(upstream, 'core/client.js', client);
    put(upstream, 'core/share.txt', '');
    publish(initialVersion);
    git(dir, 'clone', '-q', upstream, owner);
    git(owner, 'remote', 'set-url', 'origin', origin);
    put(dataDir, 'keep', 'unchanged');
    put(owner, 'web/node_modules/preserve', 'original dependencies');

    const exec = cp.execFile;
    // Network operations are redirected to a local synthetic Git repository.
    // Only the worktree and Git operations are real. The build records its cwd.
    t.mock.method(cp, 'execFile', (bin, args, options, done) => {
        assert.equal(options.shell, false);
        if (bin === 'git') {
            const local = args.map(value => value === 'origin' ? upstream : value);
            if (args.includes('ls-remote') || args.includes('fetch')) {
                assert.ok(args.includes('origin'));
                assert.equal(options.cwd, owner);
                if (args.includes('ls-remote')) data.reads++;
                if (data.dropFetch && args.includes('fetch')) {
                    data.redundantFetchRefused = true;
                    return done(new Error('unreachable'));
                }
                if (data.offline) return done(new Error('unreachable'));
            } else assert.ok(args.includes('worktree'));
            return exec(bin, local, { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } }, done);
        }
        assert.ok(!/\.cmd$/i.test(bin));
        const root = options.cwd;
        assert.equal(path.dirname(root), path.join(owner, 'tmp', 'panel-releases'));
        data.calls.push({ root, args });
        if (args.includes('install')) {
            assert.ok(args.includes('--frozen-lockfile') && args.includes('--ignore-scripts'));
            assert.equal(fs.existsSync(path.join(root, 'web/node_modules/preserve')), false);
            data.inputs.push(fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'));
            for (const folder of ['', 'core', 'web']) put(root, path.join(folder, 'node_modules', 'fixture'), 'isolated');
            data.install?.(root);
        } else {
            assert.deepEqual(args.slice(-3), ['-C', 'web', 'build']);
            if (data.fail) return done(new Error('build stopped'));
            put(root, 'web/dist/index.html', '<script type="module" src="/assets/foo.js"></script><link rel="stylesheet" href="/assets/foo.css">');
            put(root, 'web/dist/assets/foo.js', 'void 0;');
            if (!data.missingAsset) put(root, 'web/dist/assets/foo.css', 'body{}');
            data.afterBuild?.();
        }
        done(null, '');
    });
    return { data, publish };
}

test('isolated release follows a stable tag, handles a changed lock, restarts offline and detects asset drift', async t => {
    const { data, publish } = fixture(t);
    const first = publish('1.0.1');
    const a = await prepareRelease(first);
    assert.deepEqual(a, { root: path.join(data.owner, 'tmp/panel-releases', first.runId), commit: first.head, version: first.version });
    assert.equal(verifyRelease({ ...first, ...a }), true);
    assert.equal(verifyRelease({ ...first, ...a, current: a.root }), true);
    put(data.dataDir, 'portable-active.json', JSON.stringify(a));
    const second = { ...publish('1.1.0', 'updated', true), current: a.root };
    const b = await prepareRelease(second);
    assert.equal(verifyRelease({ ...second, ...b, current: data.owner }), true);
    assert.deepEqual(data.inputs, ['initial', 'updated']);
    assert.equal(fs.readFileSync(path.join(data.owner, 'web/node_modules/preserve'), 'utf8'), 'original dependencies');
    assert.equal(fs.readFileSync(path.join(data.dataDir, 'keep'), 'utf8'), 'unchanged');
    assert.equal(git(data.owner, 'status', '--porcelain'), '');
    assert.equal(git(a.root, 'rev-parse', 'HEAD'), first.head);
    await assert.rejects(prepareRelease(second), /release_path_occupied/);
    put(b.root, 'web/dist/assets/foo.js', 'changed');
    assert.throws(() => verifyRelease({ ...second, ...b }), /release_identity_changed/);
    put(a.root, 'core/client.js', 'uncommitted');
    assert.throws(() => verifyRelease({ ...first, ...a }), /worktree_dirty/);
});

test('the supervisor cold starts an active release after the original checkout fast-forwards to its exact commit', async t => {
    const client = `
        const fs = require('node:fs');
        const path = require('node:path');
        const { execFileSync } = require('node:child_process');
        process.on('message', ({ kind, instance }) => {
            if (kind === 'stop') process.exit(0);
            if (kind !== 'boot') return;
            if (fs.readFileSync(path.join(process.env.FARM_DATA_DIR, 'keep'), 'utf8') !== 'unchanged') process.exit(1);
            const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
            process.send({ kind: 'ready', instance, port: 3007, commit });
        });
    `;
    const { data, publish } = fixture(t, true, { initialVersion: '2.14.0', client });
    const initial = git(data.owner, 'rev-parse', 'HEAD');
    const plan = publish('2.14.1');
    const release = await prepareRelease(plan);
    const verify = { ...plan, ...release };
    const proofFile = `${release.root}.json`;
    const proof = fs.readFileSync(proofFile, 'utf8');
    assert.equal(JSON.parse(proof).base, initial);
    assert.equal(verifyRelease(verify), true);
    put(data.dataDir, 'portable-active.json', JSON.stringify(release));
    git(data.owner, 'merge', '--ff-only', release.commit);
    async function coldStart() {
        const host = await supervise({ owner: data.owner, dataDir: data.dataDir, port: 3007, prepareRelease, verifyRelease,
            probe: async port => port === 3007, timeoutMs: 5000 });
        try { assert.equal(host.root, release.root); }
        finally { await host.close(); }
    }
    data.offline = true;
    const started = await coldStart().then(() => true, error => {
        if (error.message === 'release_identity_changed') return false;
        throw error;
    });
    assert.equal(started, true, 'the verified release must start after the original checkout fast-forwards');
    assert.equal(fs.readFileSync(proofFile, 'utf8'), proof);
    assert.equal(fs.readFileSync(path.join(data.dataDir, 'keep'), 'utf8'), 'unchanged');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data.dataDir, 'portable-active.json'), 'utf8')), release);

    const pointer = path.join(data.dataDir, 'portable-active.json');
    const replacement = JSON.stringify({ ...release, version: '2.15.0' });
    const read = fs.readFileSync;
    const asset = path.join(release.root, 'web/dist/index.html');
    const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (file === asset) fs.writeFileSync(pointer, replacement);
        return read(file, ...args);
    });
    try {
        await assert.rejects(coldStart(), { message: 'release_identity_changed' });
        assert.equal(read(pointer, 'utf8'), replacement);
    } finally {
        mock.mock.restore();
        fs.writeFileSync(pointer, JSON.stringify(release));
    }
    await coldStart();

    put(data.owner, 'core/client.js', 'dirty');
    await assert.rejects(coldStart(), /worktree_dirty/);
    git(data.owner, 'restore', 'core/client.js');
    put(release.root, 'web/dist/assets/foo.js', 'changed');
    await assert.rejects(coldStart(), /release_identity_changed/);
    put(release.root, 'web/dist/assets/foo.js', 'void 0;');
    const wrongData = path.join(data.owner, 'core/data');
    put(wrongData, 'keep', 'other');
    assert.throws(() => verifyRelease({ ...verify, dataDir: wrongData }), /release_identity_changed/);

    const second = publish('2.14.2');
    data.offline = false;
    const next = await prepareRelease({ ...second, current: release.root });
    assert.equal(verifyRelease({ ...second, ...next, current: release.root }), true);
    for (const [base, expected] of [[initial.slice(0, 12), /release_identity_changed/], [next.commit, /release_git_failed/]]) {
        fs.writeFileSync(proofFile, JSON.stringify({ ...JSON.parse(proof), base }));
        await assert.rejects(coldStart(), expected);
    }
    fs.writeFileSync(proofFile, proof);
    git(data.owner, 'commit', '--allow-empty', '-qm', 'different original checkout');
    await assert.rejects(coldStart(), /release_identity_changed/);
});

test('only an unstaged legacy share file in the original checkout remains mutable', async t => {
    const { data, publish } = fixture(t);
    put(data.owner, 'core/share.txt', 'local input');
    const plan = publish('1.0.1');
    const release = await prepareRelease(plan);
    put(data.owner, 'core/share.txt', 'another input');
    assert.equal(verifyRelease({ ...plan, ...release }), true);
    assert.equal(fs.readFileSync(path.join(release.root, 'core/share.txt'), 'utf8'), '');
    git(data.owner, 'add', 'core/share.txt');
    assert.throws(() => verifyRelease({ ...plan, ...release }), /worktree_dirty/);
});

test('dirty source, non-official fetch URL, traversal and redirected staging are rejected before building', async t => {
    const { data, publish } = fixture(t, true);
    const plan = publish('1.0.1');
    const local = path.join(data.owner, 'local.js');
    fs.writeFileSync(local, 'uncommitted');
    await assert.rejects(prepareRelease(plan), /worktree_dirty/);
    assert.equal(fs.readFileSync(local, 'utf8'), 'uncommitted');
    fs.unlinkSync(local);
    git(data.owner, 'remote', 'set-url', 'origin', '../other');
    await assert.rejects(prepareRelease(plan), /untrusted_update_source/);
    git(data.owner, 'remote', 'set-url', 'origin', data.origin);
    await assert.rejects(prepareRelease({ ...plan, runId: '../other' }), /release_path_invalid/);
    await assert.rejects(prepareRelease({ ...plan, version: '1.0.0' }), /program_version_invalid/);
    fs.symlinkSync(data.dataDir, path.join(data.owner, 'tmp'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(prepareRelease(plan), /release_path_invalid|worktree_dirty/);
    assert.deepEqual(fs.readdirSync(data.dataDir), ['keep']);
    assert.equal(data.calls.length, 0);
});

test('upstream drift during build and a failed build never yield a verified release', async t => {
    const { data, publish } = fixture(t, true);
    const plan = publish('1.0.1');
    git(data.upstream, 'tag', '-f', 'v1.0.1', 'HEAD~1');
    await assert.rejects(prepareRelease(plan), /upstream_changed_check_again/);
    git(data.upstream, 'tag', '-f', 'v1.0.1', 'HEAD');
    data.fail = true;
    await assert.rejects(prepareRelease(plan), /frontend_build_failed/);
    const info = { ...plan, commit: plan.head, root: path.join(data.owner, 'tmp/panel-releases', plan.runId) };
    assert.throws(() => verifyRelease(info));
    data.fail = false;
    data.missingAsset = true;
    await assert.rejects(prepareRelease({ ...plan, runId: randomUUID() }), /build_incomplete|ENOENT/);
    data.missingAsset = false;
    data.afterBuild = () => publish('1.0.2');
    await assert.rejects(prepareRelease({ ...plan, runId: randomUUID() }), /upstream_changed_check_again/);
    assert.equal(git(data.owner, 'status', '--porcelain'), '');
});

test('a stable tag on an unrelated history cannot replace the installed source', async t => {
    const { data, publish } = fixture(t, true);
    git(data.upstream, 'checkout', '-q', '--orphan', 'disjoint');
    const plan = publish('1.0.1');
    git(data.upstream, 'branch', '-f', 'main', plan.head);
    await assert.rejects(prepareRelease(plan), /release_git_failed/);
    assert.equal(data.calls.length, 0);
    assert.equal(git(data.owner, 'status', '--porcelain'), '');
});

test('a non-executable native bundler is repaired only in the new install, without mutating store hardlinks', async t => {
    const { data, publish } = fixture(t, true);
    const source = path.join(data.dataDir, 'store-binary');
    fs.writeFileSync(source, 'synthetic binary', { mode: 0o600 });
    const name = `@esbuild/${  process.platform  }-${  process.arch}`;
    const version = '2.3.4';
    let file;
    data.install = root => {
        const manifest = (pkg, extras) => put(root, `node_modules/${  pkg  }/package.json`,
            JSON.stringify({ name: pkg, version, ...extras }));
        manifest('vite', { dependencies: { esbuild: version } });
        manifest('esbuild', { optionalDependencies: { [name]: version } });
        manifest(name, { os: [process.platform], cpu: [process.arch] });
        file = path.join(root, 'node_modules', name, 'bin', 'esbuild');
        fs.mkdirSync(path.dirname(file));
        fs.linkSync(source, file);
    };
    const before = fs.statSync(source);
    await prepareRelease(publish('1.0.1'));
    const after = fs.statSync(source);
    assert.equal(after.mode, before.mode);
    assert.equal(after.ino, before.ino);
    assert.equal(fs.readFileSync(source, 'utf8'), 'synthetic binary');
    assert.equal(fs.readFileSync(file, 'utf8'), 'synthetic binary');
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(file).mode & 0o777, 0o700);
        assert.notEqual(fs.statSync(file).ino, after.ino);
        fs.accessSync(file, fs.constants.X_OK);
        data.install = root => {
            put(data.dataDir, 'outside/package.json', JSON.stringify({ name: 'vite', version }));
            fs.symlinkSync(path.join(data.dataDir, 'outside'), path.join(root, 'web/node_modules/vite'), 'dir');
        };
        await assert.rejects(prepareRelease(publish('1.0.2')), /dependency_outside_release/);
        assert.equal(data.calls.filter(c => c.args.includes('build')).length, 1);
    }
});

test('a Node patch upgrade preserves a release but even a hidden tracked edit invalidates it', async t => {
    const { publish } = fixture(t);
    const plan = publish('1.0.1');
    const release = await prepareRelease(plan);
    const active = { ...plan, ...release, current: release.root };
    const descriptor = Object.getOwnPropertyDescriptor(process, 'version');
    try {
        const version = process.version.replace(/\d+$/, patch => String(Number(patch) + 1));
        assert.notEqual(version, process.version);
        Object.defineProperty(process, 'version', { ...descriptor, value: version });
        assert.equal(verifyRelease(active), true);
    } finally { Object.defineProperty(process, 'version', descriptor); }
    git(release.root, 'update-index', '--assume-unchanged', 'core/client.js');
    put(release.root, 'core/client.js', 'changed');
    assert.equal(git(release.root, 'status', '--porcelain'), '');
    assert.throws(() => verifyRelease(active), /release_identity_changed/);
});

test('Windows finds npm global pnpm via its JS entry even with a limited service PATH', () => {
    const { join } = path.win32;
    const bin = join('C:/Program Files', 'nodejs');
    const env = { Path: 'relative;D:/tools', APPDATA: 'C:/Test Profile/AppData/Roaming' };
    const runtime = { platform: 'win32', execPath: join(bin, 'node.exe'), env };
    const files = new Set([join('D:/tools', 'pnpm.cmd'), join('relative', 'pnpm.exe')]);
    const locate = () => packageManager(runtime, file => files.has(file));
    assert.throws(locate, /pnpm_unavailable/);
    const corepack = join(bin, 'node_modules/corepack/dist/pnpm.js');
    files.add(corepack);
    assert.deepEqual(locate(), [runtime.execPath, corepack]);
    const script = join(env.APPDATA, 'npm/node_modules/pnpm/bin/pnpm.cjs');
    files.add(script);
    assert.deepEqual(locate(), [runtime.execPath, script]);
    env.NPM_CONFIG_PREFIX = 'D:/npm prefix';
    const custom = join(env.NPM_CONFIG_PREFIX, 'node_modules/pnpm/bin/pnpm.cjs');
    files.add(custom);
    assert.deepEqual(locate(), [runtime.execPath, custom]);
    const native = join('D:/tools', 'pnpm.exe');
    files.add(native);
    assert.deepEqual(locate(), [native]);
});

test('checking updates distinguishes newer tagged main from an unavailable remote or unpublished version', async t => {
    const { data, publish } = fixture(t);
    const { owner, head, version } = publish('1.1.0', 'initial', true);
    data.offline = true;
    for (const ignored of ['1.0.0', '0.9.0', '1.1.0-beta.1']) {
        assert.equal(await checkRelease(owner, head, ignored), false);
    }
    await assert.rejects(checkRelease(owner, head, version), /remote_unreadable/);
    data.offline = false;
    assert.equal(await checkRelease(owner, head, version), true);
    assert.equal(await checkRelease(owner, head, '1.1.1'), false);
    const later = publish('1.2.0');
    assert.equal(await checkRelease(owner, head, version), false);
    assert.equal(await checkRelease(owner, later.head, version), false);
    assert.equal(await checkRelease(owner, later.head, later.version), true);
    assert.deepEqual(data.calls, []);
});

test('relative Git metadata resolves against the checkout on both initial and linked starts', async t => {
    const { data, publish } = fixture(t, true);
    const plan = publish('1.0.1');
    const exec = cp.execFileSync;
    t.mock.method(cp, 'execFileSync', (bin, args, options) => {
        if (bin === 'git' && args.includes('--git-common-dir')) {
            // Older rev-parse prints unrecognised options literally.
            const output = exec(bin, args.filter(arg => arg !== '--path-format=absolute'), options);
            return args.includes('--path-format=absolute') ? '--path-format=absolute\n' + output : output;
        }
        return exec(bin, args, options);
    });
    const release = await prepareRelease(plan).catch(error => {
        if (error.code === 'ENOENT' && error.path?.includes('--path-format=absolute')) {
            assert.fail('the checkout must accept the relative Git metadata path');
        }
        throw error;
    });
    assert.equal(verifyRelease({ ...plan, ...release, current: release.root }), true);
    assert.equal(git(data.owner, 'status', '--porcelain'), '');
});

test('a checked commit needs no second fetch and still requires an unchanged official main and tag', async t => {
    const { data, publish } = fixture(t);
    const plan = publish('1.1.0', 'new lock', true);
    git(data.owner, 'fetch', '--no-tags', data.upstream, plan.head);
    const before = git(data.owner, 'rev-parse', 'FETCH_HEAD');
    data.dropFetch = true;
    const release = await prepareRelease(plan).catch(error => {
        if (data.redundantFetchRefused && error.message === 'remote_unreadable') {
            assert.fail('a checked commit must not depend on a second download');
        }
        throw error;
    });
    assert.equal(release.commit, plan.head);
    assert.equal(data.reads, 2);
    assert.equal(git(data.owner, 'rev-parse', 'FETCH_HEAD'), before);
    git(data.upstream, 'tag', '-f', 'v1.1.0', 'HEAD~1');
    await assert.rejects(prepareRelease({ ...plan, runId: randomUUID() }), /upstream_changed_check_again/);
    assert.equal(data.calls.length, 2);
});

function assertActiveReleaseStarts(verify) {
    let valid;
    try { valid = verify(); }
    catch (error) {
        if (error.message !== 'release_identity_changed') throw error;
        valid = false;
    }
    assert.equal(valid, true, 'a verified active build must start after a tagged fast-forward of its owner');
}

test('a manual fast-forward past the active release keeps the verified build and permits another web upgrade', async t => {
    const { data, publish } = fixture(t);
    const first = publish('1.1.0');
    const active = await prepareRelease(first);
    const pointer = path.join(data.dataDir, 'portable-active.json');
    put(data.dataDir, 'portable-active.json', JSON.stringify(active));
    const proof = fs.readFileSync(active.root + '.json', 'utf8');
    const boot = () => verifyRelease({ ...first, ...active });
    const pulled = publish('1.1.1', 'updated', true);
    git(data.owner, 'fetch', '--tags', data.upstream, 'refs/heads/main:refs/remotes/origin/main');
    git(data.owner, 'merge', '--ff-only', pulled.head);
    data.offline = true;
    assertActiveReleaseStarts(boot);
    assert.equal(fs.readFileSync(active.root + '.json', 'utf8'), proof);
    assert.equal(fs.readFileSync(pointer, 'utf8'), JSON.stringify(active));
    assert.equal(data.calls.length, 2, 'cold start never installs the pulled tree');

    put(data.owner, 'core/client.js', 'dirty');
    assert.throws(boot, /worktree_dirty/);
    git(data.owner, 'restore', 'core/client.js');
    put(active.root, 'web/dist/assets/foo.js', 'changed');
    assert.throws(boot, /release_identity_changed/);
    put(active.root, 'web/dist/assets/foo.js', 'void 0;');
    put(data.dataDir, 'portable-active.json', JSON.stringify({ ...active, commit: pulled.head }));
    assert.throws(boot, /release_identity_changed/);
    put(data.dataDir, 'portable-active.json', JSON.stringify(active));
    git(data.owner, 'tag', '-f', 'v1.1.1', first.head);
    assert.throws(boot, /release_identity_changed/);
    git(data.owner, 'tag', '-f', 'v1.1.1', pulled.head);
    git(data.owner, 'update-ref', 'refs/remotes/origin/main', first.head);
    assert.throws(boot, /release_identity_changed/);
    git(data.owner, 'update-ref', 'refs/remotes/origin/main', pulled.head);
    assertActiveReleaseStarts(boot);

    data.offline = false;
    const retry = { ...pulled, current: active.root };
    const installed = await prepareRelease(retry);
    assert.equal(installed.commit, pulled.head);
    assert.equal(verifyRelease({ ...retry, ...installed }), true);
    const later = { ...publish('1.1.2'), current: active.root };
    const next = await prepareRelease(later);
    assert.equal(verifyRelease({ ...later, ...next, current: data.owner }), true);
    assert.equal(fs.readFileSync(pointer, 'utf8'), JSON.stringify(active));
    assert.equal(fs.readFileSync(path.join(data.dataDir, 'keep'), 'utf8'), 'unchanged');
});

test('an advanced checkout cannot authorize a rollback to an earlier main or an intervening release', async t => {
    const { data, publish } = fixture(t, true);
    const first = publish('1.0.1');
    const active = await prepareRelease(first);
    put(data.dataDir, 'portable-active.json', JSON.stringify(active));
    const between = publish('1.0.2');
    const pulled = publish('1.0.3');
    git(data.owner, 'fetch', '--tags', data.upstream, 'refs/heads/main:refs/remotes/origin/main');
    git(data.owner, 'merge', '--ff-only', pulled.head);
    assertActiveReleaseStarts(() => verifyRelease({ ...first, ...active }));
    git(data.upstream, 'checkout', '-q', '--detach', pulled.head);
    git(data.upstream, 'branch', '-f', 'main', between.head);
    await assert.rejects(prepareRelease({ ...between, current: active.root }), /release_git_failed|upstream_changed_check_again/);
    assert.equal(data.calls.length, 2);
});

for (const fastForward of [false, true]) {
    test(`the next build rechecks the original active pointer and proof (manual fast-forward=${fastForward})`, async t => {
        const { data, publish } = fixture(t, true);
        const first = publish('1.0.1');
        const active = await prepareRelease(first);
        const pointer = path.join(data.dataDir, 'portable-active.json');
        const original = JSON.stringify(active);
        const proofFile = `${active.root}.json`;
        const proof = fs.readFileSync(proofFile, 'utf8');
        const asset = path.join(active.root, 'web/dist/assets/foo.js');
        fs.writeFileSync(pointer, original);
        const second = { ...publish('1.0.2'), current: active.root };
        if (fastForward) {
            git(data.owner, 'fetch', '--tags', data.upstream, 'refs/heads/main:refs/remotes/origin/main');
            git(data.owner, 'merge', '--ff-only', second.head);
        }
        assert.equal(verifyRelease({ ...first, ...active }), true);

        const replacement = JSON.stringify({ ...active, commit: second.head });
        for (const value of [null, replacement, '{', JSON.stringify({ ...active, version: second.version })]) {
            data.afterBuild = () => value === null ? fs.unlinkSync(pointer) : fs.writeFileSync(pointer, value);
            await assert.rejects(prepareRelease({ ...second, runId: randomUUID() }), { message: 'release_identity_changed' });
            if (value === null) assert.equal(fs.existsSync(pointer), false);
            else assert.equal(fs.readFileSync(pointer, 'utf8'), value);
            fs.writeFileSync(pointer, original);
        }

        data.afterBuild = () => fs.writeFileSync(asset, 'changed');
        await assert.rejects(prepareRelease({ ...second, runId: randomUUID() }), { message: 'release_identity_changed' });
        assert.equal(fs.readFileSync(asset, 'utf8'), 'changed');
        fs.writeFileSync(asset, 'void 0;');
        data.afterBuild = () => fs.unlinkSync(proofFile);
        await assert.rejects(prepareRelease({ ...second, runId: randomUUID() }), { message: 'release_identity_changed' });
        assert.equal(fs.existsSync(proofFile), false);
        fs.writeFileSync(proofFile, proof);

        data.afterBuild = undefined;
        const candidate = await prepareRelease(second);
        const activate = () => verifyRelease({ ...second, ...candidate, activating: true, currentCommit: active.commit });
        assert.equal(activate(), true);
        fs.writeFileSync(pointer, replacement);
        assert.throws(activate, { message: 'release_identity_changed' });
        fs.writeFileSync(pointer, original);
        data.offline = true;
        assert.equal(verifyRelease({ ...first, ...active }), true);
        assert.equal(fs.readFileSync(pointer, 'utf8'), original);
        assert.equal(fs.readFileSync(proofFile, 'utf8'), proof);
        assert.equal(fs.readFileSync(path.join(data.dataDir, 'keep'), 'utf8'), 'unchanged');
    });
}

test('a first build cannot replace an active pointer that appears during preparation', async t => {
    const { data, publish } = fixture(t, true);
    const first = publish('1.0.1');
    const active = await prepareRelease(first);
    const second = publish('1.0.2');
    const pointer = path.join(data.dataDir, 'portable-active.json');
    const original = JSON.stringify(active);
    data.afterBuild = () => fs.writeFileSync(pointer, original);
    await assert.rejects(prepareRelease(second), { message: 'release_identity_changed' });
    assert.equal(fs.readFileSync(pointer, 'utf8'), original);
    assert.equal(fs.readFileSync(path.join(data.dataDir, 'keep'), 'utf8'), 'unchanged');
    fs.unlinkSync(pointer);
    data.afterBuild = undefined;
    assert.equal((await prepareRelease({ ...second, runId: randomUUID() })).commit, second.head);
});

test('activation checks for pointer changes while either build is being verified', async t => {
    const { data, publish } = fixture(t, true);
    const active = await prepareRelease(publish('1.0.1'));
    const pointer = path.join(data.dataDir, 'portable-active.json');
    const original = JSON.stringify(active);
    fs.writeFileSync(pointer, original);
    const plan = { ...publish('1.0.2'), current: active.root };
    const candidate = await prepareRelease(plan);
    const replaced = JSON.stringify(candidate);
    const activate = () => verifyRelease({ ...plan, ...candidate, activating: true, currentCommit: active.commit });
    const read = fs.readFileSync;

    for (const { root } of [candidate, active]) {
        const asset = path.join(root, 'web/dist/index.html');
        const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
            if (file === asset) fs.writeFileSync(pointer, replaced);
            return read(file, ...args);
        });
        try {
            assert.throws(activate, { message: 'release_identity_changed' });
            assert.equal(mock.mock.calls.some(call => call.arguments[0] === asset), true);
            assert.equal(read(pointer, 'utf8'), replaced);
        } finally {
            mock.mock.restore();
            fs.writeFileSync(pointer, original);
        }
    }

    assert.equal(activate(), true);
});

async function activationFixture(t, probe = () => true) {
    const client = `
        const fs = require('node:fs');
        const path = require('node:path');
        const { execFileSync } = require('node:child_process');
        const trace = path.join(process.env.FARM_DATA_DIR, 'ipc.jsonl');
        let instance, expected;
        process.on('message', msg => {
            fs.appendFileSync(trace, JSON.stringify({ kind: msg.kind, pid: process.pid }) + '\\n');
            if (msg.kind === 'boot') {
                instance = msg.instance;
                const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
                process.send({ kind: 'ready', instance, port: 3007, commit });
            } else if (msg.kind === 'request-install') {
                process.send({ ...msg.request, kind: 'install', instance });
            } else if (msg.kind === 'prepare') {
                expected = msg.expected;
            } else if (msg.kind === 'release-handoff') {
                process.send({ kind: 'prepared', instance, handoff: expected });
            } else if (msg.kind === 'stop') process.exit(0);
        });
    `;
    const { data, publish } = fixture(t, true, { client });
    const active = await prepareRelease(publish('1.0.1'));
    const pointer = path.join(data.dataDir, 'portable-active.json');
    const state = path.join(data.dataDir, 'program-update.json');
    const lock = path.join(data.dataDir, 'program-update-lock');
    fs.writeFileSync(pointer, JSON.stringify(active));
    const trace = () => fs.readFileSync(path.join(data.dataDir, 'ipc.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const exits = [];
    let probes = 0;
    const host = await supervise({ owner: data.owner, dataDir: data.dataDir, port: 3007, timeoutMs: 5000,
        prepareRelease, verifyRelease, probe: async () => probe(++probes, active, pointer), onExit: code => exits.push(code) });
    data.close = () => host.close();
    async function until(condition) {
        const deadline = Date.now() + 10000;
        while (!condition()) {
            assert.ok(Date.now() < deadline, 'timed out waiting for the supervisor');
            await sleep(20);
        }
    }
    const plan = publish('1.0.2');
    async function queue() {
        const request = { runId: randomUUID(), head: plan.head, version: plan.version };
        fs.mkdirSync(lock);
        fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({
            runId: request.runId, manager: process.pid, pid: host.child.pid, host: os.hostname(),
        }));
        fs.writeFileSync(state, JSON.stringify({ phase: 'queued', runId: request.runId, currentCommit: active.commit,
            targetCommit: request.head, latestVersion: request.version, portable: true }));
        const handoffs = trace().filter(row => row.kind === 'prepare').length;
        host.child.send({ kind: 'request-install', request });
        await until(() => trace().filter(row => row.kind === 'prepare').length > handoffs);
    }
    async function settled(phase) {
        await until(() => !fs.existsSync(lock));
        const record = JSON.parse(fs.readFileSync(state, 'utf8'));
        assert.equal(record.phase, phase);
        assert.equal(fs.readFileSync(path.join(data.dataDir, 'keep'), 'utf8'), 'unchanged');
        return record;
    }
    return { active, pointer, plan, host, exits, trace, queue, settled };
}

test('real IPC rejects a replaced active pointer before stopping the child and permits retry', async t => {
    const f = await activationFixture(t);
    const old = f.host.child;
    await f.queue();
    const replacement = JSON.stringify({ ...f.active, commit: f.plan.head });
    fs.writeFileSync(f.pointer, replacement);
    old.send({ kind: 'release-handoff' });
    assert.equal((await f.settled('failed')).failure, 'release_identity_changed');
    assert.equal(f.host.child, old);
    assert.equal(old.connected, true);
    assert.deepEqual(f.trace().filter(row => ['stop', 'boot'].includes(row.kind)), [{ kind: 'boot', pid: old.pid }]);
    assert.equal(fs.readFileSync(f.pointer, 'utf8'), replacement);
    fs.writeFileSync(f.pointer, JSON.stringify(f.active));
    await f.queue();
    old.send({ kind: 'release-handoff' });
    await f.settled('applied');
    assert.notEqual(f.host.child, old);
    assert.equal(JSON.parse(fs.readFileSync(f.pointer, 'utf8')).commit, f.plan.head);
});

for (const drift of ['none', 'build', 'pointer', 'pointer before rename']) {
    test(`real IPC rechecks rollback after the candidate becomes ready (${drift})`, async t => {
        const f = await activationFixture(t, (probe, active, pointer) => {
            if (probe !== 3) return true;
            if (drift === 'build') fs.writeFileSync(path.join(active.root, 'web/dist/assets/foo.js'), 'changed');
            if (drift === 'pointer') fs.writeFileSync(pointer, '{');
            return drift !== 'none';
        });
        if (drift === 'pointer before rename') {
            const write = fs.writeFileSync;
            t.mock.method(fs, 'writeFileSync', (file, ...args) => {
                write(file, ...args);
                if (String(file).startsWith(`${f.pointer}.`) && String(file).endsWith('.tmp')) {
                    write(f.pointer, '{');
                }
            });
        }
        await f.queue();
        f.host.child.send({ kind: 'release-handoff' });
        const record = await f.settled('failed');
        assert.equal(record.rollbackRequired, true);
        const boots = f.trace().filter(row => row.kind === 'boot');
        if (drift === 'none') {
            assert.equal(record.failure, 'update_failed');
            assert.equal(f.host.root, f.active.root);
            assert.equal(boots.length, 3);
            assert.deepEqual(f.exits, []);
        } else {
            assert.equal(record.failure, 'rollback_failed');
            assert.equal(f.host.child.connected, false);
            assert.equal(boots.length, 2);
            assert.deepEqual(f.exits, [1]);
        }
        assert.equal(fs.readFileSync(f.pointer, 'utf8'), drift.startsWith('pointer') ? '{' : JSON.stringify(f.active));
        if (drift === 'build') assert.equal(fs.readFileSync(path.join(f.active.root, 'web/dist/assets/foo.js'), 'utf8'), 'changed');
    });
}
