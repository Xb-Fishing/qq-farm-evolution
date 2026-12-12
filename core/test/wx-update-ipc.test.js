'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { bindWxRestartIpc, relayWxRestartIpc } = require('../src/services/wx-restart-ipc');
const { createRestartReadiness, observeRestartReadiness } = require('../src/services/wx-restart-ready');
const { createWxRestartCoordinator } = require('../src/runtime/wx-restart-handoff');
const { processStarttime } = require('../src/runtime/process-inspection');

function fixture(t) {
  const temp = fs.realpathSync(require('node:os').tmpdir());
  const dir = fs.mkdtempSync(path.join(temp, 'wx-update-'));
  assert.equal(path.dirname(dir), temp);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const expected = { targetCommit: 'c'.repeat(40), oldPid: process.pid, oldStartTicks: processStarttime(process.pid) };
const request = { ...expected, type: 'wx_restart_request', action: 'prepare', nonce: 'synthetic-handoff-2026', requestId: 'one' };
function channel() {
  const peer = new EventEmitter();
  peer.connected = true;
  peer.replies = [];
  peer.send = (message, done) => { peer.replies.push(message); done?.(); };
  return peer;
}

test('handoff refuses an unrelated process or commit and rechecks ownership after asynchronous validation', async () => {
  const peer = channel();
  let live = true; let release; let cancellations = 0;
  const handoff = { nonce: request.nonce, accounts: [] };
  bindWxRestartIpc(peer, expected, {
    provider: {
      prepareWxRestart: () => ({ ok: true, handoff }),
      validateWxRestart: () => new Promise(resolve => { release = resolve; }),
      cancelWxRestart: () => cancellations++,
    }, isCurrent: () => live,
  });
  for (const patch of [{ oldPid: 1 }, { oldStartTicks: 'changed' }, { targetCommit: '0'.repeat(40) }, { nonce: '' }])
    peer.emit('message', { ...request, ...patch });
  assert.equal(peer.replies.length, 0);
  peer.emit('message', request);
  await delay(0);
  assert.equal(peer.replies[0].ok, true);
  peer.emit('message', { ...request, action: 'validate', handoff, requestId: 'two' });
  live = false; release(true);
  await delay(0);
  assert.equal(peer.replies[1].ok, false);
  assert.equal(cancellations, 1);
  assert.equal(peer.listenerCount('message'), 0);
});

test('relay ignores the wrong nonce and fails closed when the manager disconnects', async () => {
  const helper = channel(); const manager = channel();
  relayWxRestartIpc(helper, expected, manager);
  helper.emit('message', request);
  const upstream = manager.replies[0];
  assert.notEqual(upstream.requestId, request.requestId);
  manager.emit('message', { ...upstream, type: 'wx_restart_response', nonce: 'not-the-same-nonce', ok: true });
  assert.equal(helper.replies.length, 0);
  manager.connected = false;
  manager.emit('disconnect');
  await delay(0);
  assert.equal(helper.replies[0].ok, false);
  assert.equal(helper.replies[0].reasonCode, 'disconnected');
  assert.equal(manager.listenerCount('message'), 0);
  assert.equal(helper.listenerCount('message'), 0);
});

test('manager readiness requires every transferred account, the same live PID and an owned listening port', async t => {
  const slot = path.join(fixture(t), 'nonce.json');
  const server = require('node:net').createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => server.close());
  const proof = createRestartReadiness(slot, server.address().port);
  const connected = { status: { connection: { connected: true } } };
  const workers = { first: connected };
  const stop = observeRestartReadiness(slot, ['first', 'second'], workers, 10000, 5);
  t.after(stop);
  await delay(25); assert.equal(proof.ready(), false);
  workers.second = connected;
  for (let i = 0; i < 100 && !proof.ready(); i++) await delay(10);
  assert.equal(proof.ready(), true);
  delete workers.first;
  for (let i = 0; i < 100 && proof.ready(); i++) await delay(10);
  assert.equal(proof.ready(), false);
  fs.writeFileSync(`${slot}.ready`, JSON.stringify({ pid: process.pid, starttime: '0' }));
  assert.equal(proof.ready(), false);
  proof.cleanup();
  workers.first = connected;
  await delay(25); assert.equal(fs.existsSync(`${slot}.ready`), false);
});

// Two real Node IPC hops with an isolated, synthetic update. Never launch the
// production installer, stop a manager or contact the game from this test.
async function helperMain() {
  const { prepareUpdatePreflight } = require('./src/services/wx-update-preflight');
  const { strict: check } = require('node:assert');
  const settings = JSON.parse(process.argv[1]);
  const result = await prepareUpdatePreflight({ ...settings, timeoutMs: 4000 });
  try {
    check.equal(result.env.FARM_RUNTIME_MODE, 'thread');
    check.equal(await result.validate(), true);
    check.equal((await result.verifyReady()).ok, false);
    check.equal(require('node:fs').statSync(result.file).mode & 0o777, 0o600);
  } finally { result.cleanup(); require('node:fs').rmSync(result.file, { force: true }); }
}
async function workerMain() {
  const { relayWxRestartIpc: relay } = require('./src/services/wx-restart-ipc');
  const { starttime, read, put } = require('./src/services/program-update');
  const [helperCode, dir] = process.argv.slice(1);
  const file = require('node:path').join(dir, 'program-update.json');
  const state = read(file);
  const identity = { targetCommit: state.targetCommit, oldPid: state.botPid, oldStartTicks: state.botStarttime };
  const helper = require('node:child_process').spawn(process.execPath, ['-e', helperCode, JSON.stringify({ ...identity, dataDir: dir })],
    { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  relay(helper, identity);
  put(require('node:path').join(dir, 'program-update-lock/owner.json'), { runId: state.runId, pid: process.pid, starttime: starttime(process.pid) });
  put(file, { ...state, phase: 'applying', workerPid: process.pid, workerStarttime: starttime(process.pid),
    helperPid: helper.pid, helperStarttime: starttime(helper.pid) });
  const [code] = await require('node:events').once(helper, 'exit');
  process.exitCode = code ?? 1;
}
test('background install relays prepare and validate through two processes without persisting a code', { timeout: 15000 }, async t => {
  const dir = fixture(t);
  const dataDir = path.join(dir, 'data');
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const git = (...args) => cp.execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '--allow-empty', '-qm', 'initial');
  const origin = require('node:url').format({ protocol: 'https:', hostname: 'github.com', pathname: '/Xb-Fishing/qq-farm-evolution.git' });
  git('remote', 'add', 'origin', origin);
  const updater = require('../src/services/program-update');
  updater.put(path.join(dataDir, 'private-config.json'), { evolutionKnowledgeDir: path.join(dir, 'artifacts') });
  let refreshed = 0; let validated = 0; let worker;
  const wxRestart = createWxRestartCoordinator({
    runtimeMode: 'thread', getAccounts: () => ({ accounts: [{ id: 'a', platform: 'wx' }] }), isAutoLogin: () => true,
    workers: { a: { status: { connection: { connected: true } } } },
    autoCodeRefresh: {
      prepareRestartCode: async () => { refreshed++; return { code: 'fixture-transfer-only', generation: 1 }; },
      isRestartGenerationCurrent: () => { validated++; return true; },
    },
  });
  updater.begin({ root, dataDir, publishedTarget: { commit: expected.targetCommit, version: '1.1.0' },
    wxRestart, resolvePane: () => '%fixture', spawn(bin, args, opts) {
      assert.equal(opts.stdio.at(-1), 'ipc');
      worker = cp.spawn(bin, ['-e', `(${workerMain})()`, `(${helperMain})()`, args[1]], {
        ...opts, detached: false, cwd: path.resolve(__dirname, '..'),
      });
      return worker;
    } });
  worker.ref();
  const [code] = await once(worker, 'exit');
  assert.equal(code, 0);
  assert.equal(refreshed, 1); assert.equal(validated, 2);
  const file = path.join(dataDir, 'program-update.json');
  const state = updater.read(file);
  assert.equal(state.restartIpc, true);
  for (const artifact of [file, path.join(state.artifactsRoot, 'worker.log')])
    assert.doesNotMatch(fs.readFileSync(artifact, 'utf8'), /fixture-transfer-only/);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'wx-restart-handoffs')), []);
});
