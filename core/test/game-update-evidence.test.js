const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const prefix = path.resolve(fs.realpathSync(os.tmpdir()), 'farm-update-evidence-');
assert.equal(path.dirname(prefix), fs.realpathSync(os.tmpdir()));
const root = fs.mkdtempSync(prefix); process.env.FARM_DATA_DIR = root;
const protectedFiles = ['services/game-update-evidence.js','services/activity-update-monitor.js','core/worker.js','runtime/data-provider.js'].map(f => path.resolve(__dirname, '../src', f));
const fingerprint = () => protectedFiles.map(f => [crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'), fs.statSync(f).mode]);
const initial = fingerprint();
test.after(() => { assert.deepEqual(fingerprint(), initial); fs.rmSync(root, { recursive: true, force: true }); });
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function dataDir() { const dir = path.resolve(root, crypto.randomUUID()); assert.ok(dir.startsWith(root + path.sep)); fs.mkdirSync(dir, { mode: 0o700 }); return dir; }
function load(file, mocks, extra = {}) {
  const req = createRequire(file); const module = { exports: {} };
  const context = { module, exports: module.exports, require: name => Object.hasOwn(mocks, name) ? mocks[name] : req(name),
    Buffer, structuredClone, process: { env: { FARM_ACCOUNT_ID: 'synthetic-update' } }, console, ...extra };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file }); return { service: module.exports, context };
}
function evidenceHarness(disk = fs) {
  const dir = dataDir(); const calls = []; let now = 1800000000000; let connected = true; let conn = {};
  const rows = {
    announcements: { fetchedAt: now, announcements: [{ id: '71001', title: '合成公告', content: '合成正文', detailLoaded: true }] },
    emails: { fetchedAt: now, boxes: { 1: { ok: true, fetchedAt: now, total: 1, claimable: 1, idHashes: ['a'.repeat(64)] }, 2: { ok: true, fetchedAt: now, total: 0, claimable: 0, idHashes: [] } } },
    solarCalendar: { events: [], seasons: [] }, tasks: { task_info: { daily_tasks: [], growth_tasks: [{ id: 9101, is_unlocked: true, total_progress: 1, progress: 1 }] } },
    illustrated: { items: [] }, mall: [],
  };
  const net = { isConnected: () => connected, getWs: () => conn };
  const file = path.resolve(__dirname, '../src/services/game-update-evidence.js');
  const h = load(file, { 'node:fs': disk, '../utils/network': net, '../config/runtime-paths': { getDataDir: () => dir } });
  const deps = { now: () => now, ...net, getConnection: net.getWs };
  for (const name of Object.keys(rows)) deps[name] = async () => { calls.push(name); return rows[name]; };
  return { ...h, dir, calls, rows, deps, read: () => h.service.collectGameUpdateEvidence({ deps }), advance: n => { now += n; },
    disconnect: () => { connected = false; }, replace: () => { conn = {}; } };
}
test('bounded collector coalesces six known readers, persists only sanitized facts with private modes and uses source timestamps', async () => {
  const h = evidenceHarness(); const [a, b] = await Promise.all([h.read(), h.read()]);
  assert.equal(h.calls.length, 6); assert.equal(a.factsComplete, true); assert.equal(b.sources.tasks.growth, 1);
  assert.equal(a.status, 'partial_coverage'); assert.equal(a.gaps.length, 3); assert.doesNotMatch(JSON.stringify(a), /合成公告|合成正文/);
  const file = path.join(h.dir, 'game-update-evidence', fs.readdirSync(path.join(h.dir, 'game-update-evidence'))[0]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await h.read(); assert.equal(h.calls.length, 6); h.disconnect(); await assert.rejects(h.read()); assert.equal(h.calls.length, 6);
});
test('task and mall history reproduces the existing hashes with only public IDs and no extra reads', async () => {
  const h = evidenceHarness(); const dir = path.join(h.dir, 'game-update-history');
  const Long = require('long'); const large = '9223372036854775807';
  const task = h.rows.tasks.task_info;
  task.daily_tasks = [{ id: 2, progress: 7 }, { id: '10' }, { id: 2 }];
  task.tasks = [{ id: Long.fromString(large), desc: 'private-fixture', accountId: 88888 }];
  task.actives = [{ type: 2, rewards: [{ point_id: 7, status: 2 }, { point_id: 12 }] }, { type: 1, rewards: [] }];
  h.rows.mall = [{ goods_id: Long.fromInt(8), price: 123, name: 'private-fixture', is_free: true, enabled: true },
    { goods_id: '19', is_owned: true }, { goods_id: 8 }];
  const before = JSON.stringify(h.rows);
  const [first, joined] = await Promise.all([h.read(), h.read()]);
  assert.deepEqual(h.calls, ['announcements', 'emails', 'solarCalendar', 'tasks', 'illustrated', 'mall']);
  assert.equal(JSON.stringify(h.rows), before);
  const expected = { tasks: [['10', '2'], ['9101'], [large], [[2, ['12', '7']], [1, []]]], mall: ['19', '8'] };
  const history = name => fs.readdirSync(dir).filter(file => file.startsWith(`${name}-`));
  const files = {};
  for (const [name, facts] of Object.entries(expected)) {
    const body = JSON.stringify(facts);
    const hash = crypto.createHash('sha256').update(body).digest('hex');
    assert.equal(first.sources[name].factsHash, hash);
    assert.deepEqual(history(name), [`${name}-${hash}.json`]);
    files[name] = path.join(dir, history(name)[0]);
    assert.equal(fs.readFileSync(files[name], 'utf8'), body);
    assert.equal(fs.statSync(files[name]).mode & 0o777, 0o600);
  }
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.doesNotMatch(JSON.stringify([first, joined, await h.read()]), /private-fixture|9223372036854775807|game-update-history|(?:tasks|mall)-[0-9a-f]{64}/);
  assert.equal(h.calls.length, 6);
  task.daily_tasks[0].progress++; task.actives[0].rewards[0].status = 1;
  h.rows.mall[0].enabled = false; h.rows.mall.reverse(); h.advance(60001);
  const progress = await h.read();
  assert.equal(progress.semanticHash, first.semanticHash);
  assert.equal(progress.sources.tasks.activeClaimable, 0); assert.equal(progress.sources.mall.free, 0);
  for (const name of Object.keys(expected)) assert.equal(history(name).length, 1);
  task.actives[0].rewards[0].point_id = 9; h.rows.mall[1].goods_id = 20; h.advance(60001);
  const changed = await h.read();
  for (const name of Object.keys(expected)) {
    assert.notEqual(first.sources[name].factsHash, changed.sources[name].factsHash);
    assert.equal(history(name).length, 2);
    assert.equal(fs.readFileSync(files[name], 'utf8'), JSON.stringify(expected[name]));
  }
});
test('malformed rows do not become empty catalogs or block unrelated sources', async () => {
  for (const bad of [undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '01', '1e2', '9223372036854775808', 'private-fixture', [1]]) {
    const h = evidenceHarness();
    h.rows.tasks.task_info.tasks = [{ id: 1 }, { id: bad }];
    h.rows.mall = [{ goods_id: bad }];
    const result = await h.read();
    assert.equal(result.sources.tasks.status, 'error'); assert.equal(result.sources.mall.status, 'error');
    assert.equal(result.sources.illustrated.status, 'ok'); assert.equal(result.factsComplete, false);
    assert.equal(fs.readdirSync(path.join(h.dir, 'game-update-history')).some(file => /^(?:tasks|mall)-/.test(file)), false);
  }
  for (const active of [{ type: '1e2', rewards: [] }, { type: 2147483648, rewards: [] }, { type: 1, rewards: [{}] }]) {
    const h = evidenceHarness(); h.rows.tasks.task_info.actives = [active];
    const result = await h.read();
    assert.equal(result.sources.tasks.status, 'error'); assert.equal(result.sources.mall.status, 'ok');
    assert.equal(fs.readFileSync(path.join(h.dir, 'game-update-history', `mall-${result.sources.mall.factsHash}.json`), 'utf8'), '[]');
  }
});
test('unavailable or corrupt catalog archives preserve valid observations and never follow links', async () => {
  let link; let opened = false;
  const h = evidenceHarness({
    ...fs,
    lstatSync: file => file === link ? { isSymbolicLink: () => true } : fs.lstatSync(file),
    readFileSync(file, encoding) {
      if (file === link) opened = true;
      return fs.readFileSync(file, encoding);
    },
  });
  h.rows.mall = [{ goods_id: 77 }];
  const first = await h.read(); const dir = path.join(h.dir, 'game-update-history');
  const file = name => path.join(dir, `${name}-${first.sources[name].factsHash}.json`);
  fs.writeFileSync(file('tasks'), '[]');
  link = file('mall');
  h.advance(60001); const next = await h.read();
  assert.equal(next.factsComplete, true); assert.equal(next.semanticHash, first.semanticHash);
  for (const name of ['tasks', 'mall']) {
    assert.equal(next.sources[name].historyUnavailable, true); assert.equal(next.sources[name].status, 'ok');
  }
  assert.equal(fs.readFileSync(file('tasks'), 'utf8'), '[]');
  assert.equal(opened, false);
  assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.tmp')), false);
  assert.doesNotMatch(JSON.stringify(next), /game-update-history/);
});
test('catalog write failures clean temporary files and a later read can supply the same proof', async () => {
  let fail = true;
  const h = evidenceHarness({
    ...fs,
    renameSync(from, to) {
      if (fail && path.basename(to).startsWith('tasks-')) throw new Error('synthetic-disk-error');
      fs.renameSync(from, to);
    },
  });
  const first = await h.read(); const dir = path.join(h.dir, 'game-update-history');
  assert.equal(first.sources.tasks.historyUnavailable, true);
  assert.equal(first.sources.mall.status, 'ok'); assert.equal(first.factsComplete, true);
  assert.equal(fs.readdirSync(dir).some(f => f.endsWith('.tmp') || f.startsWith('tasks-')), false);
  assert.ok(fs.existsSync(path.join(dir, `mall-${first.sources.mall.factsHash}.json`)));
  assert.doesNotMatch(JSON.stringify(first), /synthetic-disk-error|game-update-history/);
  fail = false; h.advance(60001);
  const next = await h.read();
  assert.equal(next.semanticHash, first.semanticHash); assert.equal(next.sources.tasks.historyUnavailable, undefined);
  assert.ok(fs.existsSync(path.join(dir, `tasks-${first.sources.tasks.factsHash}.json`)));
});
test('an oversized otherwise valid catalog is omitted without changing facts or other histories', async () => {
  const h = evidenceHarness();
  const many = Array.from({ length: 4000 }, (_, i) => ({ id: String(9000000000000000000n + BigInt(i)) }));
  h.rows.tasks.task_info = { daily_tasks: many, growth_tasks: many, tasks: many };
  const result = await h.read();
  assert.equal(result.sources.tasks.status, 'ok'); assert.equal(result.sources.tasks.historyUnavailable, true);
  assert.equal(result.sources.tasks.main, 4000);
  const files = fs.readdirSync(path.join(h.dir, 'game-update-history'));
  assert.equal(files.some(name => name.startsWith('tasks-')), false);
  assert.equal(files.some(name => name.startsWith('mall-')), true);
});
test('login scene numbers stay in the local snapshot, outside API responses, caches and update detection', async () => {
  const h = evidenceHarness();
  const loginScene = { farmConfirmedAt: h.deps.now() - 100, unlockedSceneIds: [1, 71] };
  h.deps.getUserState = () => ({ loginScene: { ...loginScene, unexpected: 'never-store' }, gid: 'never-store' });
  const value = await h.read();
  const directory = path.join(h.dir, 'game-update-evidence');
  const local = () => JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8'));
  assert.deepEqual(local().loginScene, loginScene);
  assert.doesNotMatch(JSON.stringify(local()), /never-store/);
  assert.doesNotMatch(JSON.stringify([value, await h.read()]), /loginScene|unlockedSceneIds|never-store/);
  assert.equal(h.calls.length, 6);
  h.replace();
  h.deps.getUserState = () => ({});
  const next = await h.read();
  assert.equal(local().loginScene, undefined);
  assert.equal(value.semanticHash, next.semanticHash);
  assert.equal(value.factsComplete, next.factsComplete);
});
test('login observation cannot mix a replacement connection or block ordinary evidence', async () => {
  const h = evidenceHarness();
  h.deps.getUserState = () => {
    h.replace();
    return { loginScene: { farmConfirmedAt: h.deps.now(), unlockedSceneIds: [1] } };
  };
  await assert.rejects(h.read(), /连接已变更/);
  assert.equal(fs.existsSync(path.join(h.dir, 'game-update-evidence')), false);
  assert.equal(fs.readdirSync(path.join(h.dir, 'game-update-history')).some(file => /^(?:tasks|mall)-/.test(file)), false);
  h.deps.getUserState = () => { throw new Error('private'); };
  const value = await h.read();
  assert.equal(value.factsComplete, true);
  const directory = path.join(h.dir, 'game-update-evidence');
  assert.doesNotMatch(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8'), /private|loginScene/);
});
test('ordinary failure is not empty success; volatile progress does not change facts and a new mail/catalog does', async () => {
  const h = evidenceHarness(); const first = await h.read(); h.advance(60001); h.rows.tasks.task_info.growth_tasks[0].progress = 0;
  const second = await h.read(); assert.equal(first.semanticHash, second.semanticHash);
  h.advance(60001); h.rows.emails.boxes[1].idHashes.push('b'.repeat(64)); const third = await h.read(); assert.notEqual(second.semanticHash, third.semanticHash);
  h.advance(60001); h.deps.tasks = async () => { throw new Error('private-input-must-not-persist'); };
  const partial = await h.read(); assert.equal(partial.sources.tasks.status, 'error'); assert.equal(partial.factsComplete, false);
  assert.doesNotMatch(JSON.stringify(partial), /private-input/);
});
test('connection replacement stops remaining entries and prevents persistence or cache reuse of late results', async () => {
  const h = evidenceHarness(); const gate = defer(); h.deps.announcements = async () => { h.calls.push('announcements'); await gate.promise; return h.rows.announcements; };
  const read = h.read(); h.replace(); gate.resolve(); await assert.rejects(read);
  assert.equal(h.calls.length, 1); assert.equal(fs.existsSync(path.join(h.dir, 'game-update-evidence')), false);
});
test('default collector uses actual module exports and declared existing strict readers instead of swallowed-error wrappers', async () => {
  const dir = dataDir(); const file = path.resolve(__dirname, '../src/services/game-update-evidence.js'); const calls = []; const conn = {};
  const codec = { create: x => x, encode: () => ({ finish: () => Buffer.from([0]) }), decode: () => ({ items: [], goods_list: [] }) };
  const types = Object.fromEntries(['GetIllustratedListV2Request','GetIllustratedListV2Reply','GetMallListBySlotTypeRequest','GetMallListBySlotTypeResponse','MallGoods'].map(name => [name, codec]));
  const h = load(file, {
    '../config/runtime-paths': { getDataDir: () => dir }, '../utils/proto': { types },
    '../utils/network': { isConnected: () => true, getWs: () => conn, sendMsgAsync: async (service, method) => { calls.push(method); return { body: Buffer.alloc(0) }; } },
    './official-announcements': { getOfficialAnnouncements: async () => ({ fetchedAt: Date.now(), announcements: [] }) },
    './email': { getEmailSnapshot: async () => ({ fetchedAt: Date.now(), boxes: { 1: { ok: true, idHashes: [] }, 2: { ok: true, idHashes: [] } } }) },
    './solar-calendar': { getSolarCalendar: async () => ({ events: [], seasons: [] }) }, './task': { getTaskInfo: async () => ({ task_info: {} }) },
  });
  const value = await h.service.collectGameUpdateEvidence(); assert.equal(value.factsComplete, true);
  assert.deepEqual(calls, ['GetIllustratedListV2', 'GetMallListBySlotType']);
});
function monitorHarness() {
  const dir = dataDir(); const callbacks = []; let now = 1800000000000; let reads = 0;
  class Clock extends Date { static now() { return now; } }
  const file = path.resolve(__dirname, '../src/services/activity-update-monitor.js');
  const h = load(file, { '../config/runtime-paths': { getDataFile: name => path.join(dir, name) } }, {
    Date: Clock, setTimeout: (fn, delay) => { const handle = { fn, delay, cancelled: false, unref() {} }; callbacks.push(handle); return handle; }, clearTimeout: handle => { handle.cancelled = true; },
  });
  const online = { available: true, activities: [{ id: 91001, endTime: (now + 10000) / 1000 }], groups: [], unknownActivityIds: [], gameUpdateEvidence: { factsComplete: true, semanticHash: 'a'.repeat(64) } };
  h.service.startActivityUpdateMonitor({ knownActivityIds: [91001], onlineScanner: async () => { reads++; return online; } });
  return { ...h, dir, callbacks, online, now: () => now, setNow: value => { now = value; }, reads: () => reads };
}
test('expiry wakes at the exact boundary; premature, replaced and stopped callbacks cause no probes', async () => {
  const h = monitorHarness(); await h.service.runActivityUpdateScan(); const early = h.callbacks.at(-1);
  h.setNow(h.now() + 2000); await early.fn(); assert.equal(h.reads(), 1); assert.equal(h.callbacks.at(-1).delay, 8000);
  const stale = h.callbacks.at(-1); h.online.activities[0].endTime += 10; h.service.armEndTimeReview({ online: h.online });
  await stale.fn(); assert.equal(h.reads(), 1);
  const due = h.callbacks.at(-1); h.setNow(h.online.activities[0].endTime * 1000); await due.fn(); assert.equal(h.reads(), 2);
  assert.deepEqual(Array.from(h.service.getActivityUpdateState().report.endedActivityIds), [91001]);
  h.service.stopActivityUpdateMonitor(); assert.equal(h.service.getActivityUpdateState().nextEndTimeReviewAt, 0);
});
test('stable game changes persist unreviewed across ordinary scans, failures and reload; long deadline is bounded', async () => {
  const h = monitorHarness(); await h.service.runActivityUpdateScan();
  h.online.gameUpdateEvidence.semanticHash = 'b'.repeat(64); await h.service.runActivityUpdateScan();
  let value = h.service.readSavedDigest(); assert.equal(value.unreviewed.filter(row => row.kind === 'game_facts').length, 2);
  h.online.available = false; await h.service.runActivityUpdateScan(); value = h.service.readSavedDigest(); assert.equal(value.unreviewed.length, 2);
  assert.equal(fs.statSync(path.join(h.dir, 'activity-update-digest.json')).mode & 0o777, 0o600);
  h.online.available = true; h.online.activities[0].endTime = (h.now() + 2 ** 32) / 1000;
  h.service.armEndTimeReview({ online: h.online }); assert.equal(h.callbacks.at(-1).delay, 2 ** 31 - 1);
  h.service.stopActivityUpdateMonitor();
});
test('authorized routes and real provider/Worker switch keep snapshots read-only, gate disconnected accounts and pass sufficient IPC timeout', async () => {
  const handlers = new Map(); const calls = []; let allowed = true; let connected = true;
  const provider = { getStatus: () => ({ connection: { connected } }), getGamePanelReadScope: id => `fixture:${id}`, getEmailSnapshot: async id => { calls.push(id); return { boxes: {} }; }, getGameUpdateEvidence: async () => ({ sources: {} }) };
  require('../src/controllers/admin-game-update-routes').registerAdminGameUpdateRoutes({ app: { get: (p, f) => handlers.set(p, f), post: (p, f) => handlers.set(p, f) }, provider,
    getAccountIdFromRequest: req => req.account, canAccessAccount: () => allowed, sendProviderError: (_res, e) => { throw e; } });
  const res = { code: 200, status(code) { this.code = code; return this; }, json(value) { this.value = value; return this; } };
  allowed = false; await handlers.get('/api/activity/emails')({ account: 'fixture' }, res); assert.equal(res.code, 403); assert.equal(calls.length, 0);
  allowed = true; connected = false; await handlers.get('/api/activity/emails')({ account: 'fixture' }, res); assert.equal(calls.length, 0);
  connected = true; await handlers.get('/api/activity/emails')({ account: 'fixture' }, res); assert.equal(calls.length, 1);
  const { createDataProvider } = require('../src/runtime/data-provider'); const ipc = [];
  const adapter = createDataProvider({ getAccounts: () => ({ accounts: [{ id: 'fixture' }] }), callWorkerApi: (...args) => { ipc.push(args); return {}; } });
  adapter.getGameUpdateEvidence('fixture'); adapter.getEmailSnapshot('fixture');
  assert.equal(ipc[0].at(-1)._timeoutMs, 120000); assert.equal(ipc[1].at(-1)._timeoutMs, 30000);
  const worker = fs.readFileSync(path.resolve(__dirname, '../src/core/worker.js'), 'utf8'); const start = worker.indexOf('async function handleApiCall(msg)'); const end = worker.indexOf('// ==================== 每日礼包总览', start);
  const replies = []; const context = vm.createContext({ FRIEND_PANEL_ENTRY_METHODS: new Set(), BAG_PANEL_ENTRY_METHODS: new Set(), isRunning: true, loginReady: true, getWs: () => ({ readyState: 1 }),
    require: name => name === '../services/email' ? { getEmailSnapshot: async () => ({ source: 'fixture-mail' }) } : { collectGameUpdateEvidence: async () => ({ source: 'fixture-update' }) },
    sendToMaster: value => replies.push(value), collectPetDiaryErrorMeta: () => null });
  const handle = vm.runInContext(`${worker.slice(start, end)  }\n;handleApiCall`, context);
  await handle({ id: 'one', method: 'getEmailSnapshot', args: [] }); assert.equal(replies.at(-1).result.source, 'fixture-mail');
  await handle({ id: 'two', method: 'getGameUpdateEvidence', args: [] }); assert.equal(replies.at(-1).result.source, 'fixture-update');
  context.loginReady = false; await handle({ id: 'three', method: 'getEmailSnapshot', args: [] }); assert.ok(replies.at(-1).error);
});

test('actual business gate drains a pending evidence read without adding a persistent state domain', async () => {
  const business = require('../src/services/business-state');
  const { createBusinessGate } = require('../src/runtime/business-gate');
  const gate = createBusinessGate('synthetic-evidence-epoch'); gate.activate(); business.setBusinessGate(gate);
  const before = Object.keys(business.snapshotBusinessState().domains).length;
  const h = evidenceHarness(); const pause = defer();
  h.deps.announcements = async () => { await pause.promise; return h.rows.announcements; };
  const file = path.resolve(__dirname, '../src/services/game-update-evidence.js');
  const loaded = load(file, { '../utils/network': {}, '../config/runtime-paths': { getDataDir: () => h.dir } },
    { process: { env: { FARM_ACCOUNT_ID: 'synthetic-update', FARM_SESSION_BUSINESS: '1' } } });
  try {
    const read = loaded.service.collectGameUpdateEvidence({ deps: h.deps });
    assert.equal(gate.active, 1);
    let drained = false; const drain = gate.quiesce(5000).then(() => { drained = true; });
    await Promise.resolve(); assert.equal(drained, false);
    pause.resolve(); await read; await drain; assert.equal(gate.active, 0);
    assert.equal(Object.keys(business.snapshotBusinessState().domains).length, before);
  } finally { pause.resolve(); gate.retire(); business.setBusinessGate(null); }
});

test('reward opportunities include task-active milestones, illustrated level rewards and calendar seasons', async () => {
  const h = evidenceHarness(); h.rows.tasks = { task_info: { actives: [{ type: 1, rewards: [{ point_id: 99001, status: 2 }] }] } };
  h.rows.illustrated = { items: [], has_level_reward: true }; h.rows.solarCalendar = { events: [], seasons: [{ id: 9001, canClaim: true }] };
  const value = await h.read(); assert.equal(value.sources.tasks.activeClaimable, 1); assert.equal(value.sources.tasks.claimable, 1);
  assert.equal(value.sources.illustrated.levelClaimable, 1); assert.equal(value.sources.illustrated.claimable, 1);
  assert.equal(value.sources.solarCalendar.seasonClaimable, 1); assert.equal(value.sources.solarCalendar.claimable, 1);
});
test('aggregate read budget stops starting later RPC chains instead of timing out an orphan sequence', async () => {
  const h = evidenceHarness();
  for (const name of Object.keys(h.rows)) h.deps[name] = async () => { h.calls.push(name); h.advance(20000); return h.rows[name]; };
  const value = await h.read(); assert.equal(h.calls.length, 4); assert.equal(value.sources.illustrated.errorClass, 'read_budget_exhausted');
  assert.equal(value.sources.mall.errorClass, 'read_budget_exhausted'); assert.equal(value.factsComplete, false);
});
test('stop or replacement while scanner is pending cannot publish old results or resurrect timers', async () => {
  const h = monitorHarness(); const gate = defer(); let published = 0;
  h.service.startActivityUpdateMonitor({ knownActivityIds: [91001], onlineScanner: async () => { await gate.promise; return h.online; }, onReport: () => published++ });
  const pending = h.service.runActivityUpdateScan(); await Promise.resolve(); h.service.stopActivityUpdateMonitor(); gate.resolve();
  await assert.rejects(pending, error => error.code === 'SCAN_CANCELLED'); assert.equal(published, 0);
  assert.equal(h.service.getActivityUpdateState().nextScanAt, 0); assert.equal(h.service.getActivityUpdateState().nextEndTimeReviewAt, 0);
});

test('same solar event detects question/reward/window updates but ignores claim and quiz progress', async () => {
  const h = evidenceHarness();
  h.rows.solarCalendar.events = [{ id: 403, name: '立冬', question: '问题甲', options: ['甲', '乙'], startTime: 100, endTime: 200, rewards: [{ id: 1002, count: '200' }] }];
  const first = await h.read();
  h.advance(60001); h.rows.solarCalendar.events[0].directClaimed = true;
  h.rows.solarCalendar.events[0].canClaim = false;
  const progress = await h.read(); assert.equal(first.semanticHash, progress.semanticHash);
  h.advance(60001); h.rows.solarCalendar.events[0].rewards[0].count = '300';
  const reward = await h.read(); assert.notEqual(progress.semanticHash, reward.semanticHash);
  h.advance(60001); h.rows.solarCalendar.events[0].question = '问题乙';
  const question = await h.read(); assert.notEqual(reward.semanticHash, question.semanticHash);
  h.advance(60001); h.rows.solarCalendar.events[0].endTime = 300;
  assert.notEqual(question.semanticHash, (await h.read()).semanticHash);
});

test('local client version evidence compares configured and authoritative connection versions without extra game reads and reaches durable dispatch', async () => {
  const h=evidenceHarness();const config=require('../src/config/config').CONFIG;const previous=config.clientVersion;
  const target=require('../src/gameConfig/GameClientReference.json').version;
  const digestService=require('../src/services/game-update-digest');
  try {
    fs.writeFileSync(path.join(h.dir,'store.json'),JSON.stringify({systemConfig:{clientVersion:target},unrelatedPrivateNote:'fixture-do-not-export'}),{mode:0o600});
    config.clientVersion='1.13.0.5_20260723';const old=await h.read();assert.equal(h.calls.length,6);
    assert.equal(old.sources.clientVersion.currentVersion,'1.13.0.5_20260723');assert.equal(old.sources.clientVersion.configuredVersion,target);assert.equal(old.sources.clientVersion.synchronized,false);assert.equal(old.sources.clientVersion.outdated,true);assert.equal(old.sources.clientVersion.latestVersion,target);
    assert.doesNotMatch(JSON.stringify(old),/fixture-do-not-export/);
    const pending=digestService.recordUpdateDigest(h.dir,{scannedAt:1800000000000,online:{gameUpdateEvidence:old}},'a'.repeat(32));
    assert.ok(pending.unreviewed.some(row=>row.source==='clientVersion'));
    const batch=digestService.captureUpdateBatch(h.dir);assert.ok(digestService.updateTriggerFingerprint(batch));
    config.clientVersion=target;h.advance(60001);const synced=await h.read();assert.equal(synced.sources.clientVersion.synchronized,true);assert.equal(synced.sources.clientVersion.outdated,false);assert.notEqual(old.semanticHash,synced.semanticHash);
  } finally {config.clientVersion=previous;}
});
