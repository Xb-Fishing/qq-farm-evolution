const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const vm = require('node:vm'); const { createRequire } = require('node:module');
const prefix = path.resolve(os.tmpdir(), 'share-protocol-recovery-'); assert.equal(path.dirname(prefix), path.resolve(os.tmpdir()));
const temporary = fs.mkdtempSync(prefix); process.env.FARM_DATA_DIR = temporary;
const { loadProto, types } = require('../src/utils/proto');
test.before(loadProto); test.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
// Independent wire fixtures: an opaque field-1 bytes result and field-1 Item.
// They contain no natural response or sharing credential.
const reportWire = Buffer.concat([Buffer.from([10, 39]), Buffer.alloc(39, 8)]);
const claimWire = Buffer.from([10, 5, 8, 233, 7, 16, 5]);
let ordinal = 0;
function fixture(options = {}) {
  const dir = path.resolve(temporary, `case-${++ordinal}`); assert.equal(path.dirname(dir), temporary);
  fs.mkdirSync(dir); const calls = []; const logs = []; const clock = { now: Date.parse('2026-10-21T10:00:00Z') };
  let capsule; let response = options.reply; let release;
  class ClockDate extends Date { constructor(...args) { super(...(args.length ? args : [clock.now])); } static now() { return clock.now; } }
  const filename = path.resolve(__dirname, '../src/services/share.js'); const native = createRequire(filename);
  const replies = { CheckCanShare: Buffer.from([8, 1]), ReportShare: reportWire, ClaimShareReward: claimWire };
  const network = { sendMsgAsync: async (service, method, bytes) => {
    assert.equal(service, 'gamepb.sharepb.ShareService');
    const rejection = options.beforeSend?.(method);
    if (rejection) throw rejection;
    calls.push({ method, bytes: Buffer.from(bytes) });
    if (options.hold && method === 'CheckCanShare') await new Promise(resolve => { release = resolve; });
    const value = response ? await response(method) : replies[method];
    if (value instanceof Error) throw value;
    return { body: value };
  } };
  function reload() {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, Buffer, Date: ClockDate,
      process: { platform: options.platform || process.platform, env: { FARM_ACCOUNT_ID: 'synthetic-share', FARM_SESSION_BUSINESS: '1' }, pid: process.pid },
      require: name => name === 'node:fs' ? options.fs || fs : name === '../utils/network' ? network : name === '../utils/proto' ? { types }
        : name === '../utils/utils' ? { log: (tag, text, data) => logs.push({ tag, text, data }), toNum: Number }
          : name === '../config/gameConfig' ? { getItemById: () => null }
            : name === '../config/runtime-paths' ? { getDataFile: name => {
              const target = path.resolve(dir, name); assert.equal(path.dirname(target), dir); return target;
            } }
              : name === './business-state' ? { wrapBusinessFunction: (_name, fn) => fn,
                registerDataState: (_name, capture, restore, settings) => { capsule = { capture, restore, settings }; } } : native(name),
    }, { filename });
    return module.exports;
  }
  return { service: reload(), reload, calls, logs, clock, replies, dir, capsule: () => capsule,
    setResponse: value => { response = value; }, release: () => release?.() };
}

test('field-1 bytes report and field-1 reward list decode without fictitious success flags', () => {
  assert.equal(reportWire.length, 41);
  let report; assert.doesNotThrow(() => { report = types.ReportShareReply.decode(reportWire); });
  assert.equal(report.result.length, 39);
  const claim = types.ClaimShareRewardReply.decode(claimWire);
  assert.equal(Number(claim.items[0].id), 1001); assert.equal(Number(claim.items[0].count), 5);
});

test('actual daily flow accepts opaque report, claims once and logs only verified reward names', async () => {
  const f = fixture(); assert.equal(await f.service.performDailyShare(), true);
  assert.deepEqual(f.calls.map(row => row.method), ['CheckCanShare', 'ReportShare', 'ClaimShareReward']);
  assert.equal(f.calls[1].bytes.toString('hex'), '0801'); assert.equal(f.calls[2].bytes.toString('hex'), '0801');
  assert.ok(f.logs.some(row => row.text === '领取成功 → 金币5'));
  assert.equal(JSON.stringify(f.logs).includes('result":{"type":"Buffer"'), false);
  assert.equal(await f.service.performDailyShare(true), false); assert.equal(f.calls.length, 3);
  const reloaded = f.reload(); await reloaded.performDailyShare(true); assert.equal(f.calls.length, 3);
});

test('malformed report stops claim and its durable stage prevents forced/restarted replay', async () => {
  const f = fixture(); f.setResponse(method => method === 'ReportShare' ? Buffer.from([10, 39, 1]) : f.replies[method]);
  assert.equal(await f.service.performDailyShare(), false);
  assert.deepEqual(f.calls.map(row => row.method), ['CheckCanShare', 'ReportShare']);
  assert.ok(f.logs.some(row => row.data.stage === 'ReportShare' && row.data.result === 'unknown' && row.data.reason === 'SHARE_REPLY_DECODE_FAILED'));
  f.setResponse(null); await f.service.performDailyShare(true); await f.reload().performDailyShare(true);
  assert.equal(f.calls.length, 2); assert.equal(f.service.getShareDailyState().doneToday, false);
  f.clock.now += 86400000; assert.equal(await f.reload().performDailyShare(), true); assert.equal(f.calls.length, 5);
});

test('unknown or empty claim outcome is not reported successful or replayed on the next business', async () => {
  for (const outcome of [Buffer.from([10, 5, 8]), Buffer.alloc(0), new Error('synthetic lost reply')]) {
    const f = fixture(); f.setResponse(method => method === 'ClaimShareReward' ? outcome : f.replies[method]);
    assert.equal(await f.service.performDailyShare(), false); assert.equal(f.calls.length, 3);
    assert.ok(f.logs.some(row => row.data.stage === 'ClaimShareReward' && row.data.result === 'unknown'));
    await f.reload().performDailyShare(true); assert.equal(f.calls.length, 3);
    assert.equal(f.logs.some(row => row.data.result === 'ok'), false);
  }
});

test('read failures can retry; numeric already-claimed errors complete without inventing a new award', async () => {
  const f = fixture(); f.setResponse(() => Buffer.from([8]));
  await f.service.performDailyShare(); assert.equal(f.calls.length, 1);
  assert.equal(f.logs.at(-1).data.stage, 'CheckCanShare'); assert.equal(f.logs.at(-1).data.result, 'error');
  f.setResponse(method => method === 'ClaimShareReward' ? Object.assign(new Error('synthetic server rejection'), { code: 1009001 }) : f.replies[method]);
  await f.service.performDailyShare(true); assert.equal(f.calls.length, 4);
  assert.equal(f.service.getShareDailyState().doneToday, true); assert.equal(f.logs.at(-1).data.result, 'none');
});

test('concurrent and warm callers keep the old capsule fields and wait for the active operation', async () => {
  const f = fixture({ hold: true });
  assert.deepEqual(Object.keys(f.capsule().capture()).sort(), ['doneDateKey', 'lastCheckAt', 'lastClaimAt']);
  const oldState = { doneDateKey: '', lastCheckAt: 0, lastClaimAt: 0 }; f.capsule().restore(oldState);
  const first = f.service.performDailyShare(); assert.equal(f.capsule().settings.idle?.(), false, 'an in-flight share must prevent checkpoint capture');
  await f.service.performDailyShare(true); assert.equal(f.calls.length, 1); f.release(); await first;
  assert.equal(f.capsule().settings.idle?.(), true); assert.equal(f.calls.length, 3);
});

test('corrupt journal blocks new writes and crossing midnight during the read does not write under the wrong day', async () => {
  const f = fixture(); const file = path.resolve(f.dir, 'daily-share-attempt-synthetic-share.json');
  assert.equal(path.dirname(file), f.dir); fs.writeFileSync(file, 'invalid');
  await f.service.performDailyShare(); assert.equal(f.calls.length, 0); assert.equal(f.logs.at(-1).data.stage, 'journal');
  const next = fixture(); next.setResponse(method => { next.clock.now += 86400000; return next.replies[method]; });
  await next.service.performDailyShare(); assert.deepEqual(next.calls.map(row => row.method), ['CheckCanShare']);
});

test('the share receipt keeps coupons, planting experience and exact counts separate', async () => {
  const f = fixture();
  f.setResponse(method => method === 'ClaimShareReward'
    ? types.ClaimShareRewardReply.encode({ items: [
      { id: 1002, count: 17 }, { id: 1101, count: 6 }, { id: 500002, count: 7 },
      { id: 1001, count: '9007199254740993' }, { id: 500, count: 2 },
    ] }).finish() : f.replies[method]);
  assert.equal(await f.service.performDailyShare(), true);
  assert.equal(f.logs.at(-1).text, '领取成功 → 点券17/种植经验6/经验7/金币9007199254740993/点券2');
});

function journalFixture(platform, fail = {}, beforeSend) {
  const files = new Map();
  const flushes = [];
  const fsError = () => Object.assign(new Error('synthetic storage fault'), { code: 'EPERM' });
  let writes = 0;
  const instrumented = {
    ...fs,
    openSync(file, flags, mode) {
      const directory = flags === 'r';
      if (directory && platform === 'win32') throw fsError();
      const fd = directory && process.platform === 'win32' ? -100 : fs.openSync(file, flags, mode);
      files.set(fd, flags);
      return fd;
    },
    fsyncSync(fd) {
      const flags = files.get(fd);
      flushes.push(flags);
      if (flags === 'wx') writes++;
      if (fail.at === writes && (fail.when === 'file' ? flags === 'wx' : fail.when === 'committed' && flags !== 'wx')) {
        if (fail.replace) fail.replace();
        throw fsError();
      }
      if (fd !== -100) fs.fsyncSync(fd);
    },
    closeSync(fd) {
      files.delete(fd);
      if (fd !== -100) fs.closeSync(fd);
    },
    renameSync(from, to) {
      if (fail.at === writes && fail.when === 'rename') throw fsError();
      fs.renameSync(from, to);
    },
    unlinkSync(file) {
      if (fail.when === 'unlink' && file.endsWith('.json')) throw fsError();
      fs.unlinkSync(file);
    },
  };
  const f = fixture({ platform, fs: instrumented, beforeSend });
  const file = path.resolve(f.dir, 'daily-share-attempt-synthetic-share.json');
  assert.equal(path.dirname(file), f.dir);
  return { ...f, file, files, flushes, sends: () => f.calls.map(c => c.method).filter(m => m !== 'CheckCanShare') };
}

test('budget rejection before reporting releases only its own unsent marker and preserves cooldown', async () => {
  let blocked = true;
  const rejection = Object.assign(new Error('synthetic budget refusal'), {
    isGovernedRejection: true, governedReason: 'budget_total',
  });
  const f = journalFixture('linux', {}, method => blocked && method === 'ReportShare' && rejection);
  assert.equal(await f.service.performDailyShare(), false);
  assert.deepEqual(f.calls.map(call => call.method), ['CheckCanShare']);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.logs.at(-1).data.result, 'deferred');
  assert.equal(f.logs.at(-1).data.reason, 'SHARE_REQUEST_UNSENT');
  blocked = false;
  assert.equal(await f.service.performDailyShare(), false);
  assert.deepEqual(f.calls.map(call => call.method), ['CheckCanShare']);
  f.clock.now += 10 * 60 * 1000;
  assert.equal(await f.service.performDailyShare(), true);
  assert.deepEqual(f.sends(), ['ReportShare', 'ClaimShareReward']);
});

test('queue rejection before claiming saves a reward-only retry across restart', async () => {
  for (const platform of ['win32', 'linux']) {
    let blocked = true;
    const rejection = Object.assign(new Error('synthetic queue refusal'), { isLocalRequestRejection: true });
    const f = journalFixture(platform, {}, method => blocked && method === 'ClaimShareReward' && rejection);
    assert.equal(await f.service.performDailyShare(), false);
    assert.deepEqual(f.sends(), ['ReportShare']);
    const ready = JSON.parse(fs.readFileSync(f.file));
    assert.equal(ready.stage, 'ClaimShareReward');
    assert.equal(ready.outcome, 'ready');
    assert.equal(f.logs.at(-1).data.result, 'deferred');
    blocked = false;
    assert.equal(await f.service.performDailyShare(), false);
    assert.deepEqual(f.sends(), ['ReportShare']);
    assert.equal(await f.reload().performDailyShare(), true);
    assert.equal(await f.reload().performDailyShare(true), false);
    assert.deepEqual(f.sends(), ['ReportShare', 'ClaimShareReward']);
  }
});

test('conflicting unsent evidence and replaced pending records keep blocking replay', async () => {
  for (const stage of ['ReportShare', 'ClaimShareReward']) {
    for (const conflict of [{ unknown: true }, { outcome: 'unknown' }, {
      business: true, isServerBusinessError: true, serverErrorCode: 1009001, code: 1009001,
    }]) {
      const f = journalFixture('linux', {}, method => method === stage && Object.assign(new Error('synthetic conflict'), {
        isLocalRequestRejection: true, ...conflict,
      }));
      assert.equal(await f.service.performDailyShare(), false);
      assert.equal(JSON.parse(fs.readFileSync(f.file)).outcome, 'pending');
      assert.equal(await f.reload().performDailyShare(true), false);
      assert.deepEqual(f.calls.map(call => call.method), stage === 'ReportShare' ? ['CheckCanShare'] : ['CheckCanShare', 'ReportShare']);
    }

    const attemptId = '12345678-1234-1234-1234-123456789012';
    const f = journalFixture('linux', {}, method => {
      if (method !== stage) return;
      const saved = JSON.parse(fs.readFileSync(f.file));
      fs.writeFileSync(f.file, JSON.stringify({ ...saved, attemptId }));
      return Object.assign(new Error('synthetic queue refusal'), { isLocalRequestRejection: true });
    });
    assert.equal(await f.service.performDailyShare(), false);
    const saved = JSON.parse(fs.readFileSync(f.file));
    assert.equal(saved.attemptId, attemptId);
    assert.equal(saved.outcome, 'pending');
    assert.equal(await f.reload().performDailyShare(true), false);
    assert.deepEqual(f.sends(), stage === 'ReportShare' ? [] : ['ReportShare']);
  }
});

test('failed rollback I/O keeps the rejected request pending across restart', async () => {
  const refusal = Object.assign(new Error('synthetic queue refusal'), { isLocalRequestRejection: true });
  const report = journalFixture('linux', { when: 'unlink' }, method => method === 'ReportShare' && refusal);
  assert.equal(await report.service.performDailyShare(), false);
  assert.equal(JSON.parse(fs.readFileSync(report.file)).outcome, 'pending');
  assert.equal(await report.reload().performDailyShare(true), false);
  assert.deepEqual(report.calls.map(call => call.method), ['CheckCanShare']);

  for (const when of ['file', 'rename', 'committed']) {
    const f = journalFixture('win32', { at: 3, when }, method => method === 'ClaimShareReward' && refusal);
    assert.equal(await f.service.performDailyShare(), false);
    assert.equal(JSON.parse(fs.readFileSync(f.file)).outcome, 'pending');
    assert.equal(await f.reload().performDailyShare(true), false);
    assert.deepEqual(f.sends(), ['ReportShare']);
  }
});

test('share flushes a writable file on Windows and the directory on POSIX, including the receipt', async () => {
  for (const platform of ['win32', 'linux']) {
    const f = journalFixture(platform);
    assert.equal(await f.service.performDailyShare(), true);
    assert.deepEqual(f.sends(), ['ReportShare', 'ClaimShareReward']);
    assert.deepEqual(f.flushes, Array.from({ length: 3 }, () => ['wx', platform === 'win32' ? 'r+' : 'r']).flat());
    assert.equal(f.files.size, 0);
    assert.equal(JSON.parse(fs.readFileSync(f.file)).outcome, 'ok');
    await f.reload().performDailyShare(true);
    assert.equal(f.sends().length, 2);
  }
});

test('a failed report declaration leaves no unsent lock and a fresh worker can claim on the same day', async () => {
  for (const platform of ['win32', 'linux']) {
    for (const when of ['file', 'rename', 'committed']) {
      const f = journalFixture(platform, { at: 1, when });
      assert.equal(await f.service.performDailyShare(), false);
      assert.deepEqual(f.sends(), []);
      assert.equal(f.logs.at(-1).data.result, 'error');
      assert.equal(f.logs.at(-1).data.reason, 'SHARE_JOURNAL_FAILED');
      assert.deepEqual(fs.readdirSync(f.dir), []);
      assert.equal(f.files.size, 0);
      assert.equal(await f.reload().performDailyShare(true), true);
      assert.deepEqual(f.sends(), ['ReportShare', 'ClaimShareReward']);
    }
  }
});

test('a reward declaration fault after a valid report retries only the unsent reward across restarts', async () => {
  for (const when of ['file', 'rename', 'committed']) {
    const f = journalFixture('win32', { at: 2, when });
    assert.equal(await f.service.performDailyShare(), false);
    assert.deepEqual(f.sends(), ['ReportShare']);
    assert.equal(f.logs.at(-1).data.stage, 'ClaimShareReward');
    assert.equal(f.logs.at(-1).data.result, 'error');
    assert.equal(JSON.parse(fs.readFileSync(f.file)).outcome, 'ready');
    assert.equal(f.files.size, 0);
    assert.equal(await f.reload().performDailyShare(), true);
    assert.equal(await f.reload().performDailyShare(true), false);
    assert.deepEqual(f.sends(), ['ReportShare', 'ClaimShareReward']);
  }
});

test('an unrelated replacement or an old ambiguous submission must survive rollback', async () => {
  const f = journalFixture('win32', { at: 1, when: 'committed', replace() {
    const data = JSON.parse(fs.readFileSync(f.file));
    delete data.attemptId;
    fs.writeFileSync(f.file, JSON.stringify(data));
  } });
  assert.equal(await f.service.performDailyShare(), false);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).outcome, 'pending');
  assert.equal(await f.reload().performDailyShare(true), false);
  assert.deepEqual(f.sends(), []);
  f.clock.now += 86400000;
  assert.equal(await f.reload().performDailyShare(), true);
});

test('receipt persistence faults never turn a submitted reward back into an unsent request', async () => {
  for (const when of ['file', 'rename', 'committed']) {
    const f = journalFixture('win32', { at: 3, when });
    assert.equal(await f.service.performDailyShare(), true);
    assert.equal(await f.reload().performDailyShare(true), false);
    assert.deepEqual(f.sends(), ['ReportShare', 'ClaimShareReward']);
    assert.equal(f.files.size, 0);
  }
});

test('an incomplete ready marker cannot skip reporting or authorize a new reward request', async () => {
  const f = journalFixture('win32');
  fs.writeFileSync(f.file, JSON.stringify({ version: 1, date: '2026-10-21', stage: 'ClaimShareReward', outcome: 'ready' }));
  assert.equal(await f.service.performDailyShare(true), false);
  assert.equal(f.calls.length, 0);
  assert.equal(f.logs.at(-1).data.stage, 'journal');
});
