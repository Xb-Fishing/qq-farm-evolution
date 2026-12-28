'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { format: formatUrl } = require('node:url');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const express = require('express');
const updater = require('../src/services/program-update');
const { registerAdminSuperAdminRoutes } = require('../src/controllers/admin-super-admin-routes');

const root = path.resolve(__dirname, '../..');
const source = 'core/src/runtime/portable-update-client.js';
const hostPath = path.join(root, 'core/src/runtime/portable-update-host.js');
const origin = formatUrl({ protocol: 'https:', hostname: 'github.com', pathname: '/Xb-Fishing/qq-farm-evolution.git' });
const fixtureEmail = ['fixture', 'example.invalid'].join('@');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-context-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const cleanGit = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const gitEnv = {
  ...cleanGit, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_ALLOW_PROTOCOL: 'file',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: fixtureEmail,
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: fixtureEmail,
};

function git(cwd, args, input) {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function revision(dir, message, manifest) {
  // Create fixture objects without committing changes from the worktree.
  const blob = git(dir, ['hash-object', '-w', '--stdin'], manifest);
  const core = git(dir, ['mktree'], `100644 blob ${blob}\tpackage.json\n`);
  const tree = git(dir, ['mktree'], `040000 tree ${core}\tcore\n`);
  return git(dir, ['commit-tree', tree, '-m', message]);
}

function checkout(dir, label, version) {
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true });
  const manifest = JSON.stringify({ version });
  fs.writeFileSync(path.join(dir, 'core/package.json'), manifest);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['remote', 'add', 'origin', origin]);
  const head = revision(dir, label, manifest);
  git(dir, ['update-ref', 'HEAD', head]);
  git(dir, ['read-tree', 'HEAD']);
  return head;
}

function snapshot(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => {
      const file = path.join(dir, entry.name);
      return [entry.name, fs.statSync(file).mode, entry.isDirectory() ? snapshot(file) : fs.readFileSync(file)];
    });
}

test('launch and the IPC panel use their own Git checkout while preserving transport settings', t => {
  const dir = scratch(t);
  const owner = path.join(dir, 'owner');
  const external = path.join(dir, 'external');
  const head = checkout(owner, 'owner', '2.14.2');
  const foreignHead = checkout(external, 'external', '99.0.0');
  const target = revision(owner, 'next', '{"version":"2.14.3"}');
  const before = snapshot(external);
  const trace = path.join(dir, 'git-setup.log');
  const data = path.join(dir, 'data');
  const ready = path.join(dir, 'ready.json');
  const stateFile = path.join(data, 'program-update.json');
  const environment = {
    ...gitEnv, GIT_TRACE_SETUP: trace, GIT_SSH_COMMAND: 'fixture-ssh',
    HTTPS_PROXY: formatUrl({ protocol: 'http:', hostname: 'proxy.example.invalid', port: 8080 }),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'fixture-helper',
    FARM_DATA_DIR: data, NODE_OPTIONS: '',
  };
  for (const key of ['FARM_PANEL_CHILD', 'FARM_WORKER', 'FARM_CAPTURE_SERVER', 'FARM_WX_RESTART_HANDOFF_FILE',
    'FARM_RUNTIME_MODE', 'FARM_LOCAL_BARK_WEB_DIST']) delete environment[key];
  const dotGit = path.join(external, '.git');
  const overrides = {
    GIT_DIR: dotGit, GIT_WORK_TREE: external, GIT_COMMON_DIR: dotGit, GIT_INDEX_FILE: path.join(dotGit, 'index'),
    GIT_OBJECT_DIRECTORY: path.join(dotGit, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(dotGit, 'objects'),
  };
  fs.mkdirSync(path.join(owner, 'core/src/runtime'), { recursive: true });
  fs.copyFileSync(path.join(root, source), path.join(owner, source));
  fs.writeFileSync(path.join(owner, 'core/client.js'), `
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const Module = require('node:module');
    const load = Module._load;
    const isChild = process.connected === true;
    const updater = require(${JSON.stringify(require.resolve('../src/services/program-update'))});
    if (!isChild) {
      // Re-introduce foreign Git overrides solely in this synthetic IPC child
      // to exercise its independent launch boundary as well as the owner.
      const fork = cp.fork;
      cp.fork = (file, args, options) => fork(file, args, {
        ...options, env: { ...options.env, ...${JSON.stringify(overrides)} },
      });
    }
    const host = require(${JSON.stringify(hostPath)});
    Module._load = function (id, ...args) {
      if (id === '../services/program-update' && args[0]?.filename.endsWith('portable-update-client.js')) return updater;
      if (id === '../services/program-update-overlay') return { hasRegisteredOverlay: () => false };
      if (id === '../services/portable-release') return {};
      if (id === './portable-update-host') return { supervise: async options => {
        const manager = await host.supervise({ ...options, probe: () => true, timeoutMs: 3000 });
        try {
          const state = await updater.check({ root: options.owner, dataDir: options.dataDir,
            readRemoteHead: () => ${JSON.stringify(target)} });
          console.log(JSON.stringify({ state, child: JSON.parse(fs.readFileSync(${JSON.stringify(ready)}, 'utf8')) }));
        } finally { await manager.close(); }
        return manager;
      } };
      return load.call(this, id, ...args);
    };
    const panel = require('./src/runtime/portable-update-client');
    if (panel.launch(process.env.FARM_DATA_DIR)) return;
    if (!isChild) throw new Error('ordinary source launcher did not supervise');
    void (async () => {
      await panel.beforeStart(() => process.exit(0));
      const current = updater.safeState(process.env.FARM_DATA_DIR, process.cwd()).currentCommit;
      const credential = cp.execFileSync('git', ['config', 'credential.helper'], { encoding: 'utf8' }).trim();
      fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({
        current, credential, ssh: process.env.GIT_SSH_COMMAND, proxy: process.env.HTTPS_PROXY,
      }));
      panel.listening({ listening: true, address: () => ({ port: Number(process.env.ADMIN_PORT) || 3007 }) });
      await panel.ready();
    })().catch(error => { console.error(error); process.exit(1); });
  `);
  let output;
  try {
    output = execFileSync(process.execPath, [path.join(owner, 'core/client.js')], {
      cwd: owner, env: { ...environment, ...overrides }, encoding: 'utf8', timeout: 10000,
    });
  } catch (error) {
    // The pre-fix owner/child can agree on the external HEAD, but the target
    // object then lives outside the repo they used. Keep that observed HEAD
    // available for the same behavior assertion with the old implementation.
    assert.ok(fs.existsSync(ready), String(error.stderr || error));
  } finally {
    assert.deepEqual(snapshot(external), before, 'external worktree, refs, index and object database must be untouched');
  }
  const panel = JSON.parse(fs.readFileSync(ready, 'utf8'));
  assert.equal(panel.current, head, 'IPC panel must resolve its own HEAD');
  assert.notEqual(panel.current, foreignHead);
  assert.deepEqual(panel, { current: head, credential: environment.GIT_CONFIG_VALUE_0, ssh: environment.GIT_SSH_COMMAND,
    proxy: environment.HTTPS_PROXY });
  const { state, child } = JSON.parse(output.trim());
  assert.deepEqual(child, panel);
  assert.equal(state.currentCommit, head);
  assert.equal(state.targetCommit, target);
  assert.equal(state.latestVersion, '2.14.3');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).currentCommit, head);
  assert.ok(fs.readFileSync(trace, 'utf8').includes('git_dir'));
  assert.equal(fs.readFileSync(trace, 'utf8').includes(external), false, 'no Git checkout setup may read the external repo');
});

test('version checks report fixed source errors and recover on the next check', async t => {
  const dir = scratch(t);
  const repo = path.join(dir, 'repo');
  const head = checkout(repo, 'running', '2.14.2');
  const missing = 'a'.repeat(40);
  const invalid = revision(repo, 'invalid version', '{"version":"secret-source-value"}');
  const healthy = revision(repo, 'valid version', '{"version":"2.14.3"}');
  const logs = [];
  let target = missing;
  // A missing object exercises the real Git fallback with transport disabled.
  for (const [key, value] of Object.entries({ GIT_ALLOW_PROTOCOL: '', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' })) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  const realCheck = updater.check;
  t.mock.method(updater, 'check', () => realCheck({ root: repo, dataDir: dir, readRemoteHead: () => target }));
  const publicState = updater.publicState;
  t.mock.method(updater, 'publicState', options => publicState({ ...options, root: repo, dataDir: dir }));
  const app = express();
  registerAdminSuperAdminRoutes({
    app, logger: { warn: (_, meta) => logs.push(meta) },
    requireAdminToken: (req, _res, next) => { req.currentUser = { role: 'admin' }; next(); },
    requireSuperAdminRole: (_req, _res, next) => next(),
    resolveUpdatePane: () => '%fixture',
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const endpoint = formatUrl({ protocol: 'http:', hostname: '127.0.0.1', port: server.address().port,
    pathname: '/api/admin/program-update/check' });
  for (const [revision, reason, message] of [
    [missing, 'version_source_unavailable', '无法读取目标版本文件。请检查 Git 网络和仓库写入权限，再检查新版本。'],
    [invalid, 'program_version_invalid', '目标版本文件中的版本号无效，请等待上游修复后重新检查。'],
  ]) {
    target = revision;
    const response = await fetch(endpoint, { method: 'POST' });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { ok: false, reason, error: message });
  }
  assert.deepEqual(logs.map(log => log.failureReason), ['version_source_unavailable', 'program_version_invalid']);
  assert.equal(JSON.stringify(logs).includes('secret-source-value'), false);
  target = healthy;
  const response = await fetch(endpoint, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).update.latestVersion, '2.14.3');
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'program-update.json'), 'utf8'));
  assert.equal(state.currentCommit, head);
  assert.equal(state.targetCommit, healthy);
});
