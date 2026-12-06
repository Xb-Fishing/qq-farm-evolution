'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-scheduled-ripen-'));
process.env.FARM_DATA_DIR = dataDir;
const store = require('../src/models/store');
const state = require('../src/services/scheduled-ripen-state');
const { createAdminAccountAccess } = require('../src/controllers/admin-account-access');
const { registerScheduledRipenRoutes } = require('../src/controllers/admin-scheduled-ripen-routes');

const DAY = 86_400_000;
const BEIJING_EIGHT = Date.parse('2026-12-06T00:00:00Z');
let gid = 1_000;

function addAccount(fields = {}) {
  return store.addOrUpdateAccount({ username: 'alice', platform: 'qq', gid: String(++gid), ...fields }).accounts.at(-1);
}

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('Beijing time, one claim per day across time edits, and idempotent completion', () => {
  const { id, gid } = addAccount();
  const at = BEIJING_EIGHT;
  assert.deepEqual(state.getSettings(id, at), { enabled: false, time: '08:00', nextRunAt: null, lastRun: null });
  state.saveSettings(id, { enabled: true, time: '08:00' }, at - 1);
  const { revision, runAt } = state.getPlan(id, at - 1);
  assert.equal(runAt, at);
  assert.equal(state.claim(id, revision, runAt, at - 1), null);
  const run = state.claim(id, revision, runAt, at);
  assert.ok(run);
  assert.equal(state.isClaimCurrent(run, at, gid), true);
  assert.equal(state.isClaimCurrent(run, at, '123456'), false);
  assert.equal(state.claim(id, revision, runAt, at + 1), null);
  const result = { status: 'success', message: '已检查全田。' };
  assert.equal(state.finish(run, result, at + 2), true);
  assert.equal(state.finish(run, result, at + 2), true);
  assert.equal(state.finish(run, { ...result, status: 'failed' }, at + 2), false);
  assert.equal(state.isClaimCurrent(run, at + 3, gid), false);

  const edited = state.saveSettings(id, { enabled: true, time: '09:00' }, at + 3);
  assert.equal(edited.nextRunAt, at + DAY + 3_600_000);
  assert.deepEqual(edited.lastRun, { startedAt: at, ...result });
  assert.equal(state.claim(id, state.getPlan(id, at + 3).revision, at + 3_600_000, at + 3_600_000), null);
});

test('expired occurrences are skipped and an interrupted claim remains consumed after restart', async () => {
  const { id } = addAccount();
  const at = Date.parse('2026-12-06T16:01:00Z'); // 12月7日 00:01 北京时间
  state.saveSettings(id, { enabled: true, time: '00:01' }, at - 1);
  const { revision } = state.getPlan(id, at - 1);
  assert.equal(state.getPlan(id, at + 1).runAt, at + DAY);
  assert.equal(state.claim(id, revision, at, at + 60_000), null);
  assert.equal(state.getPlan(id, at + 60_000).runAt, at + DAY);
  const attempted = at + DAY;
  const command = `const state = require(${JSON.stringify(require.resolve('../src/services/scheduled-ripen-state'))});
    process.stdout.write(state.claim(${JSON.stringify(id)}, ${JSON.stringify(revision)}, ${attempted}, ${attempted}) ? '\\nwon' : '\\nlost');`;
  const execute = promisify(execFile);
  const concurrent = await Promise.all([1, 2].map(() => execute(process.execPath, ['-e', command])));
  assert.deepEqual(concurrent.map(({ stdout }) => stdout.match(/(?:won|lost)$/)[0]).sort(), ['lost', 'won']);
  assert.equal(state.getSettings(id, attempted + 1).lastRun.status, 'running');
  assert.equal(state.getSettings(id, attempted + 300_000).lastRun.status, 'unknown');
  assert.equal(state.claim(id, revision, attempted, attempted + 2), null);
});

test('configuration follows the confirmed account and revokes stale execution after account changes', () => {
  const { id } = addAccount({ gid: '', code: 'synthetic-login' });
  const at = BEIJING_EIGHT;
  assert.equal(state.saveSettings(id, { enabled: true, time: '08:00' }, at - 1).enabled, true);
  const plan = state.getPlan(id, at - 1);
  assert.equal(plan.runAt, at);
  assert.equal(state.claim(id, plan.revision, at, at), null);
  const liveGid = String(++gid);
  store.addOrUpdateAccount({ id, gid: liveGid });
  const run = state.claim(id, state.getPlan(id, at).revision, at, at);
  assert.ok(run);
  assert.equal(state.isClaimCurrent(run, at + 1, liveGid), true);
  assert.equal(state.isClaimCurrent(run, at + 60_000, liveGid), true);
  assert.equal(state.isClaimCurrent(run, at + 300_000, liveGid), false);
  store.addOrUpdateAccount({ id, gid: liveGid, name: '重授权' }, { newAuthorization: true, activateSession: true });
  assert.equal(state.isClaimCurrent(run, at + 1, liveGid), false);
  store.addOrUpdateAccount({ id, gid: String(++gid), platform: 'wx' });
  assert.deepEqual(state.getSettings(id, at + 1), { enabled: false, time: '08:00', nextRunAt: null, lastRun: null });
  assert.equal(state.finish(run, { status: 'success', message: '旧结果' }, at + 1), false);
});

test('legacy records load and recreated panel ids cannot inherit previously scheduled configuration', () => {
  const file = path.join(dataDir, 'accounts.json');
  const original = fs.readFileSync(file);
  const at = BEIJING_EIGHT;
  try {
    const legacy = { id: '1', username: 'alice', platform: 'qq', gid: '7777' };
    fs.writeFileSync(file, JSON.stringify({ accounts: [legacy], nextId: 2 }));
    state.saveSettings(legacy.id, { enabled: true, time: '08:00' }, at - 1);
    assert.equal(state.getPlan(legacy.id, at).runAt, at);
    store.deleteAccount(legacy.id);
    const recreated = addAccount({ gid: '7777' });
    assert.equal(recreated.id, legacy.id);
    assert.equal(state.getSettings(recreated.id, at).enabled, false);
  } finally {
    fs.writeFileSync(file, original);
  }
});

test('account settings route authorizes the path id, validates only settings, and saves while worker refresh fails', async () => {
  const account = addAccount();
  store.addOrUpdateAccount({ id: account.id, autoLogin: false });
  const anotherAccount = addAccount({ username: 'bob' });
  const refreshes = [];
  const handlers = new Map();
  const { canAccessAccount } = createAdminAccountAccess({ store });
  registerScheduledRipenRoutes({
    app: { get: (name, handler) => handlers.set(`GET ${name}`, handler), put: (name, handler) => handlers.set(`PUT ${name}`, handler) },
    canAccessAccount,
    provider: { async refreshScheduledRipen(id) { refreshes.push(id); throw new Error('账号离线'); } },
  });

  async function request(method, id, body, currentUser = { username: 'alice', role: 'user' }) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await handlers.get(`${method} /api/accounts/:id/scheduled-ripen`)({ params: { id }, currentUser, body,
      headers: { 'x-account-id': account.id } }, res);
    return res;
  }

  assert.equal((await request('GET', account.id, undefined, null)).statusCode, 401);
  assert.equal((await request('PUT', anotherAccount.id, { enabled: true, time: '09:00' })).statusCode, 403);
  for (const body of [{ enabled: true, time: '24:00' }, { enabled: 'true', time: '08:00' }, { enabled: true, time: '8:00' },
    { enabled: true, time: '08:00', accountId: anotherAccount.id }]) {
    assert.equal((await request('PUT', account.id, body)).statusCode, 400);
  }
  assert.deepEqual(refreshes, []);
  const saved = await request('PUT', account.id, { enabled: true, time: '23:05' });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.data.enabled, true);
  assert.equal(saved.body.data.time, '23:05');
  assert.deepEqual(refreshes, [account.id]);
  assert.deepEqual((await request('GET', account.id)).body, saved.body);
  assert.equal(state.getPlan(account.id), null);
  assert.equal(Object.hasOwn(store.getConfigSnapshot(account.id), 'scheduledRipen'), false);
});
