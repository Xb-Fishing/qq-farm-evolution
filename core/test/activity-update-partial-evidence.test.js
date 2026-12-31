const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const routeModule = require.resolve('../src/controllers/admin-activity-update-routes');
const monitorModule = require.resolve('../src/services/activity-update-monitor');
const scanPath = '/api/activity/update/scan';
const statusPath = '/api/activity/update/status';
const pauseMessage = '当前处于重点防护，业务请求已暂停，请到点后重试';
const privateFixture = 'synthetic-private-content';
const accountId = 'synthetic-account';
const failedScanCalls = [['evidence', accountId, {}], ['list', accountId]];
const hash = char => char.repeat(64);

function setup(t, { localSource = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'farm-activity-partial-evidence-'));
  const config = { FARM_DATA_DIR: dataDir, ACTIVITY_LOCAL_SCAN_ENABLED: String(localSource),
    QQ_MINIAPP_SRC: path.join(dataDir, 'miniapp'), QQ_MINIAPP_FS: path.join(dataDir, 'game-cache') };
  const originalEnv = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  if (localSource) {
    const client = path.join(config.QQ_MINIAPP_SRC, '1112386029_3_fixture');
    fs.mkdirSync(path.join(client, 'tsdk'), { recursive: true });
    fs.mkdirSync(path.join(client, 'assets'));
    for (const file of ['game.js', 'game.json', 'tsdk/tsdk.wasm']) fs.writeFileSync(path.join(client, file), '');
  }
  let monitor = require(monitorModule);
  const { NANGUA_SHOP_ACTIVITY_ID: knownId } = require('../src/services/activity');
  const { readUpdateDigest } = require('../src/services/game-update-digest');
  const digestFile = path.join(dataDir, 'activity-update-digest.json');
  t.after(() => {
    monitor.stopActivityUpdateMonitor();
    delete require.cache[routeModule];
    delete require.cache[monitorModule];
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const calls = [];
  const state = { connected: true, evidence: () => undefined, list: () => [], groupTitle: 'Synthetic catalog',
    group: id => ({ id, title: state.groupTitle }) };
  const provider = {
    getAccounts: () => ({ accounts: [
      { id: accountId, name: privateFixture, running: true },
      { id: 'synthetic-spare', running: true },
    ] }),
    isAccountRunning: () => true,
    getStatus: () => ({ connection: { connected: state.connected } }),
    async getGameUpdateEvidence(id, options) {
      calls.push(['evidence', id, options]);
      return state.evidence();
    },
    async getActivityDiscoveryList(id) {
      calls.push(['list', id]);
      return state.list();
    },
    async getActivityGroupSnapshot(id, groupId, cursor) {
      calls.push(['group', id, groupId, cursor]);
      return state.group(groupId);
    },
    async getBag(id) {
      calls.push(['bag', id]);
      return { seedRecognition: { available: true, issues: [] } };
    },
    async getSolarCalendar(id) {
      calls.push(['solar', id]);
      return { events: [], seasons: [] };
    },
  };
  const handlers = new Map();
  const adminGuard = () => {};
  function register() {
    const add = (url, guard, handler) => {
      assert.equal(guard, adminGuard);
      handlers.set(url, handler);
    };
    require(routeModule).registerAdminActivityUpdateRoutes({ app: { get: add, post: add }, provider, requireAdminToken: adminGuard });
  }
  function reopen() {
    monitor.stopActivityUpdateMonitor();
    delete require.cache[routeModule];
    delete require.cache[monitorModule];
    monitor = require(monitorModule);
    register();
  }
  async function invoke(url) {
    const response = { status: 200, body: null };
    await handlers.get(url)({}, {
      status(code) { response.status = code; return this; },
      json(body) { response.body = body; },
    });
    return response;
  }
  async function scan() {
    const response = await invoke(scanPath);
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    return response.body;
  }
  register();
  return {
    calls, state, get monitor() { return monitor; }, knownId, reopen, scan, invoke, digestFile,
    digest: () => readUpdateDigest(dataDir),
    savedReport: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'activity-update-report.json'), 'utf8')),
  };
}

function partialEvidence({ announcement = 'a', mailbox = 'b', detailLoaded = false } = {}) {
  return {
    status: 'partial',
    collectedAt: Date.now(),
    accountId: privateFixture,
    sources: {
      clientVersion: {
        status: 'ok', factsHash: hash('c'), latestVersion: '9.1.0_20261201',
        currentVersion: '9.0.0_20261101', configuredVersion: '9.0.0_20261101',
        synchronized: true, outdated: true, debug: privateFixture,
      },
      announcements: {
        status: detailLoaded ? 'ok' : 'partial', listComplete: detailLoaded,
        title: privateFixture,
        entries: [{ id: '1', titleHash: hash(announcement), contentHash: hash(detailLoaded ? 'd' : 'e'), detailLoaded,
          textAvailable: true, body: privateFixture }],
      },
      emails: {
        status: 'partial', factsHash: hash('f'),
        boxes: {
          1: { status: 'ok', factsHash: hash(mailbox), idHashes: [privateFixture] },
          2: { status: 'error', factsHash: hash('a') },
        },
      },
      solarCalendar: { status: 'ok', factsHash: hash('1'), state: { events: [{ id: 7 }], seasons: [] } },
    },
  };
}

function assertUnavailable(report, expectedError) {
  assert.equal(report.status, 'unavailable');
  assert.equal(report.online.available, false);
  assert.equal(report.online.error, expectedError);
  assert.deepEqual(report.online.activities, []);
  assert.deepEqual(report.online.groups, []);
  assert.deepEqual(report.online.unknownActivityIds, []);
  assert.deepEqual(report.unknownActivityIds, []);
  assert.deepEqual(report.endedActivityIds, []);
  assert.equal(report.hasChanges, false);
}

test('paused List preserves same-scan sanitized evidence with no additional request', async t => {
  const h = setup(t);
  h.state.evidence = partialEvidence;
  h.state.list = () => { throw Object.assign(new Error(privateFixture), { code: 'LOCAL_BUSINESS_PAUSED' }); };

  const { report } = await h.scan();
  assert.deepEqual(h.calls, failedScanCalls);
  assertUnavailable(report, pauseMessage);
  assert.equal(report.online.code, 'LOCAL_BUSINESS_PAUSED');
  assert.equal(report.analysis.summary, '在线活动列表读取未完成');
  assert.deepEqual(report.online.festivalCalendar, { available: true, events: [{ id: 7 }], seasons: [] });
  const evidence = report.online.gameUpdateEvidence;
  assert.equal(evidence.status, 'partial');
  assert.equal(evidence.sources.clientVersion.latestVersion, '9.1.0_20261201');
  assert.equal(evidence.sources.announcements.entries[0].titleHash, hash('a'));
  assert.equal(evidence.sources.emails.boxes[1].factsHash, hash('b'));
  assert.equal(evidence.sources.emails.boxes[2].status, 'error');
  assert.doesNotMatch(JSON.stringify(report), /synthetic-private-content|idHashes/);
  assert.deepEqual(h.savedReport(), JSON.parse(JSON.stringify(report)));
});

test('a complete empty announcement list is distinct from an incomplete or invalid list', async t => {
  const h = setup(t);
  h.state.list = () => { throw new Error(privateFixture); };
  const announcements = { status: 'ok', listComplete: true, entries: [] };
  h.state.evidence = () => ({ status: 'partial', sources: { announcements } });

  await h.scan();
  const initialDigest = h.digest();
  assert.ok(initialDigest, 'a complete empty announcement list produces an observed source');
  assert.deepEqual(Object.keys(initialDigest.sourceHashes), ['announcements']);
  const previous = fs.readFileSync(h.digestFile, 'utf8');

  announcements.entries = [{ id: 'invalid', titleHash: hash('1'), body: privateFixture }];
  const { report } = await h.scan();
  assert.equal(report.online.gameUpdateEvidence.sources.announcements.entries, undefined);
  assert.equal(report.online.gameUpdateEvidence.sources.announcements.listComplete, false);
  assert.equal(fs.readFileSync(h.digestFile, 'utf8'), previous);
  assert.deepEqual(h.calls, [...failedScanCalls, ...failedScanCalls]);
});

test('usable mailbox facts do not publish an incomplete empty announcement list', async t => {
  const h = setup(t);
  h.state.list = () => [];
  h.state.evidence = () => partialEvidence({ detailLoaded: true });
  await h.scan();
  const before = h.digest();
  h.calls.length = 0;

  h.state.list = () => { throw new Error(privateFixture); };
  h.state.evidence = () => ({ status: 'partial', sources: {
    announcements: { status: 'partial', entries: [], listComplete: false, factsHash: hash('9') },
    emails: partialEvidence({ mailbox: '8' }).sources.emails,
  } });
  const report = await h.monitor.runActivityUpdateScan();
  assertUnavailable(report, '活动列表读取失败');
  const after = h.digest();
  assert.equal(after.sourceHashes.announcements, before.sourceHashes.announcements);
  assert.deepEqual(after.announcementFacts, before.announcementFacts);
  assert.equal(after.sourceHashes['emails.1'], hash('8'));
  assert.deepEqual(after.unreviewed.slice(before.unreviewed.length).map(entry => entry.source), ['emails.1']);
  assert.deepEqual(h.calls, failedScanCalls);
});

test('ordinary List failure records independent facts, preserves pending catalog and expiry, and recovers', async t => {
  const h = setup(t);
  const newId = 987654321;
  const endTime = Math.floor(Date.now() / 1000) + 3600;
  const activities = [{ id: h.knownId, endTime, enabled: true }, { id: newId }];
  const successCalls = [...failedScanCalls, ['group', accountId, newId, ''], ['group', accountId, h.knownId, ''], ['bag', accountId]];
  h.state.list = () => activities;
  h.state.evidence = () => {
    const evidence = partialEvidence({ detailLoaded: true });
    evidence.sources.emails.status = 'ok';
    evidence.sources.emails.boxes[2] = { status: 'ok', factsHash: hash('2') };
    return evidence;
  };
  const initial = await h.scan();
  assert.equal(initial.report.status, 'update-found');
  assert.deepEqual(initial.report.unknownActivityIds, [newId]);
  assert.equal(initial.nextEndTimeReviewAt, endTime * 1000);
  assert.deepEqual(h.calls.splice(0), successCalls);
  assert.equal((await h.scan()).upstreamCached, true);
  assert.deepEqual(h.calls, []);
  const before = h.digest();
  assert.ok(before.sourceHashes.activities);
  assert.ok(before.unreviewed.some(entry => entry.kind === 'unknown' && entry.id === newId));

  h.state.evidence = () => {
    const evidence = partialEvidence({ announcement: '3', mailbox: '4' });
    evidence.sources.clientVersion = { status: 'error' };
    evidence.sources.solarCalendar = { status: 'error' };
    return evidence;
  };
  h.state.list = () => { throw new Error(privateFixture); };
  const failed = await h.monitor.runActivityUpdateScan({ maxAgeMs: 0 });
  const after = h.digest();
  assert.equal(after.sourceHashes['emails.1'], hash('4'));
  assert.equal(after.sourceHashes['emails.2'], before.sourceHashes['emails.2']);
  assert.equal(after.sourceHashes.clientVersion, before.sourceHashes.clientVersion);
  assert.notEqual(after.sourceHashes.announcements, before.sourceHashes.announcements);
  assert.deepEqual(after.announcementFacts['1'], { titleHash: hash('3'), contentHash: hash('d'), historyRef: '' });
  assert.equal(after.sourceHashes.activities, before.sourceHashes.activities);
  assert.deepEqual(after.activityFacts, before.activityFacts);
  assert.deepEqual(after.unreviewed.slice(0, before.unreviewed.length), before.unreviewed);
  assert.deepEqual(after.unreviewed.slice(before.unreviewed.length).map(entry => entry.source), ['announcements', 'emails.1']);
  assertUnavailable(failed, '活动列表读取失败');
  assert.doesNotMatch(JSON.stringify(failed), /synthetic-private-content/);
  assert.deepEqual(h.calls.splice(0), failedScanCalls);
  assert.equal(h.monitor.getActivityUpdateState().nextEndTimeReviewAt, endTime * 1000);

  const repeated = await h.scan();
  assert.equal(repeated.upstreamCached, false);
  assertUnavailable(repeated.report, '活动列表读取失败');
  assert.deepEqual(h.calls.splice(0), failedScanCalls);
  assert.deepEqual(h.digest().unreviewed, after.unreviewed);
  assert.equal(h.monitor.getActivityUpdateState().nextEndTimeReviewAt, endTime * 1000);

  h.monitor.stopActivityUpdateMonitor();
  assert.equal(h.monitor.getActivityUpdateState().nextEndTimeReviewAt, 0);
  h.reopen();
  const status = await h.invoke(statusPath);
  assert.deepEqual(status.body.updateDigest.unreviewed, after.unreviewed);
  assertUnavailable(status.body.report, '活动列表读取失败');
  assert.equal(status.body.nextEndTimeReviewAt, endTime * 1000);
  assert.deepEqual(h.calls, []);

  h.state.list = () => activities;
  h.state.groupTitle = 'Synthetic catalog after recovery';
  const recovered = await h.scan();
  assert.equal(recovered.report.online.available, true);
  assert.deepEqual(recovered.report.online.groups.map(group => group.reviewKind), ['candidate', 'known-active']);
  assert.equal(recovered.nextEndTimeReviewAt, endTime * 1000);
  assert.deepEqual(h.calls.splice(0), successCalls);
  assert.notEqual(h.digest().sourceHashes.activities, before.sourceHashes.activities);
  assert.deepEqual(h.digest().unreviewed.slice(0, after.unreviewed.length), after.unreviewed);

  h.state.evidence = () => { throw new Error(privateFixture); };
  h.state.list = () => [];
  const empty = await h.monitor.runActivityUpdateScan({ maxAgeMs: 0 });
  assert.equal(empty.status, 'up-to-date');
  assert.equal(empty.online.available, true);
  assert.deepEqual(empty.online.activities, []);
  assert.deepEqual(empty.online.groups, []);
  assert.deepEqual(empty.endedActivityIds, [h.knownId]);
  assert.deepEqual(empty.online.festivalCalendar, { available: true, events: [], seasons: [] });
  assert.deepEqual(h.calls, [...failedScanCalls, ['bag', accountId], ['solar', accountId]]);
  assert.equal(h.monitor.getActivityUpdateState().nextEndTimeReviewAt, 0);
});

test('雪乡围炉五项已登记，跨主期与兑换期仍只读可用活动根', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-29T12:00:00+08:00') });
  const h = setup(t);
  const root = 2026122200;
  const newChild = 2099010101;
  const otherRoot = 2099010100;
  const startTime = Date.parse('2026-12-24T10:00:00+08:00') / 1000;
  const mainEnd = Date.parse('2027-01-10T23:59:59+08:00') / 1000;
  const exchangeEnd = Date.parse('2027-01-13T23:59:59+08:00') / 1000;
  const child = (id, endTime) => ({ id, parentId: root, startTime, endTime });
  const snowy = [
    { id: root, startTime, endTime: exchangeEnd },
    child(2026122201, exchangeEnd), child(2026122202, exchangeEnd),
    child(2026122204, mainEnd), child(2026122205, mainEnd),
  ];
  let activities = snowy;
  h.state.list = () => activities;
  const getGroup = id => ({ id, children: activities.filter(item => item.parentId === id) });
  h.state.group = getGroup;
  const takeGroupCalls = () => h.calls.splice(0).filter(([method]) => method === 'group');
  const snowyGroup = ['group', accountId, root, ''];
  const otherGroup = ['group', accountId, otherRoot, ''];
  const scan = () => h.monitor.runActivityUpdateScan({ maxAgeMs: 0 });

  for (const restart of [false, true]) {
    if (restart) h.reopen();
    const report = await scan();
    assert.deepEqual(report.online.unknownActivityIds, []);
    assert.deepEqual(report.online.checkedActivityIds, [root]);
    assert.deepEqual(report.endedActivityIds, []);
    assert.equal(report.online.groups[0].reviewKind, 'known-active');
    assert.deepEqual(report.online.groups[0].children.map(item => item.id), [2026122201, 2026122202, 2026122204, 2026122205]);
    assert.deepEqual(takeGroupCalls(), [snowyGroup]);
    assert.deepEqual(h.digest().unreviewed.filter(entry => entry.kind === 'unknown'), []);
  }

  activities = [...snowy, child(newChild, exchangeEnd), { id: otherRoot }];
  const candidate = await scan();
  assert.deepEqual(candidate.unknownActivityIds, [newChild, otherRoot]);
  assert.deepEqual(candidate.online.groups.map(group => [group.id, group.reviewKind]), [
    [root, 'candidate'], [otherRoot, 'candidate'],
  ]);
  assert.deepEqual(takeGroupCalls(), [snowyGroup, otherGroup]);
  const reported = h.digest();
  assert.deepEqual(reported.unreviewed.filter(entry => entry.kind === 'unknown').map(entry => entry.id),
    [newChild, otherRoot]);

  h.state.group = id => {
    if (id === root) throw new Error('Synthetic group unavailable');
    return getGroup(id);
  };
  const partial = await scan();
  assert.equal(partial.online.groups[0].error, 'Synthetic group unavailable');
  assert.deepEqual(partial.unknownActivityIds, [newChild, otherRoot]);
  assert.deepEqual(partial.endedActivityIds, []);
  assert.deepEqual(takeGroupCalls(), [snowyGroup, otherGroup]);
  const partialDigest = h.digest();
  assert.equal(partialDigest.sourceHashes.activities, reported.sourceHashes.activities);
  assert.deepEqual(partialDigest.unreviewed, reported.unreviewed);
  h.state.group = getGroup;

  t.mock.timers.setTime((mainEnd + 1) * 1000 - 1);
  const last = await scan();
  const lastDigest = h.digest();
  assert.equal(h.monitor.getActivityUpdateState().nextEndTimeReviewAt, (mainEnd + 1) * 1000);
  assert.deepEqual(last.endedActivityIds, []);
  assert.deepEqual(takeGroupCalls(), [snowyGroup, otherGroup]);

  t.mock.timers.setTime(Date.parse('2027-01-11T00:00:00+08:00'));
  h.state.list = () => { throw new Error(privateFixture); };
  assertUnavailable(await scan(), '活动列表读取失败');
  assert.deepEqual(h.calls.splice(0), failedScanCalls);
  assert.deepEqual(h.digest(), lastDigest);

  h.state.list = () => activities;
  const exchange = await scan();
  assert.deepEqual(exchange.endedActivityIds, [2026122205, 2026122204]);
  assert.deepEqual(exchange.unknownActivityIds, [newChild, otherRoot]);
  assert.deepEqual(takeGroupCalls(), [snowyGroup, otherGroup]);

  assert.equal(h.monitor.getActivityUpdateState().nextEndTimeReviewAt, (exchangeEnd + 1) * 1000);
  const { activityEnded } = require('../src/services/activity-window');
  assert.equal(activityEnded({ id: root, endTime: exchangeEnd }, exchangeEnd), false);
  assert.equal(activityEnded({ id: newChild, endTime: exchangeEnd }, exchangeEnd), true);
  assert.equal(activityEnded({ id: root, endTime: exchangeEnd + 10 }, exchangeEnd + 10), true);
  t.mock.timers.setTime(Date.parse('2027-01-14T00:00:00+08:00'));
  const ended = await scan();
  assert.deepEqual(ended.unknownActivityIds, [otherRoot]);
  assert.ok(ended.endedActivityIds.includes(root));
  assert.deepEqual(takeGroupCalls(), [otherGroup]);
});

test('after a failed scan and restart, a confirmed empty List retires the previously known activity once', async t => {
  const h = setup(t);
  const endTime = Math.floor(Date.now() / 1000) + 3600;
  h.state.list = () => [{ id: h.knownId, endTime, title: privateFixture }];
  const first = await h.monitor.runActivityUpdateScan();
  assert.equal(first.online.available, true);
  h.state.list = () => { throw new Error(privateFixture); };
  const failed = await h.monitor.runActivityUpdateScan();
  assertUnavailable(failed, '活动列表读取失败');
  assert.deepEqual(h.savedReport().lastAvailableActivityTimes, [{ id: h.knownId, endTime }]);
  assert.doesNotMatch(JSON.stringify(h.savedReport()), /synthetic-private-content/);
  h.reopen();
  assert.equal(h.monitor.getActivityUpdateState().nextEndTimeReviewAt, endTime * 1000);

  h.state.list = () => [];
  const empty = await h.monitor.runActivityUpdateScan();
  assert.equal(empty.online.available, true);
  assert.deepEqual(empty.endedActivities, [{ id: h.knownId, title: '', reason: 'missing' }]);
  assert.equal(empty.lastAvailableActivityTimes, undefined);
  assert.equal(h.monitor.getActivityUpdateState().nextEndTimeReviewAt, 0);
  assert.deepEqual((await h.monitor.runActivityUpdateScan()).endedActivities, []);
  assert.equal(h.digest().unreviewed.filter(entry => entry.kind === 'ended').length, 1);
});

test('local resource discovery never marks a failed List up to date or shortens its ordinary scan interval', async t => {
  const scheduled = [];
  t.mock.method(global, 'setTimeout', (run, delay) => {
    const timer = { run, delay, unref() {} };
    scheduled.push(timer);
    return timer;
  });
  t.mock.method(global, 'clearTimeout', () => {});
  const h = setup(t, { localSource: true });
  h.state.evidence = partialEvidence;
  h.state.list = () => { throw new Error(pauseMessage); };

  assert.equal(scheduled.length, 1);
  await scheduled[0].run();
  const report = h.savedReport();
  assert.equal(report.localEvidence.enabled, true);
  assert.ok(report.localEvidence.source);
  assertUnavailable(report, pauseMessage);
  assert.deepEqual(h.calls, failedScanCalls);
  assert.equal(scheduled.length, 2);
  assert.ok(scheduled[1].delay >= 24 * 60_000 && scheduled[1].delay <= 36 * 60_000);
});

test('disconnected accounts produce no scan requests or digest', async t => {
  const h = setup(t);
  h.state.connected = false;
  const { report } = await h.scan();
  assertUnavailable(report, '没有已连接账号，暂时无法调用 ActivityService.List');
  assert.equal(report.online.gameUpdateEvidence, undefined);
  assert.deepEqual(h.calls, []);
  assert.equal(h.digest(), null);
});

test('a partial announcement list or one usable mailbox can each advance the digest alone', async t => {
  const h = setup(t);
  const { announcements, emails } = partialEvidence().sources;
  h.state.list = () => { throw new Error(privateFixture); };
  h.state.evidence = () => ({ status: 'partial', sources: { announcements } });
  assertUnavailable((await h.scan()).report, '活动列表读取失败');
  assert.deepEqual(Object.keys(h.digest().sourceHashes), ['announcements']);

  h.state.evidence = () => ({ status: 'partial', sources: { emails } });
  assertUnavailable((await h.scan()).report, '活动列表读取失败');
  assert.deepEqual(Object.keys(h.digest().sourceHashes), ['announcements', 'emails.1']);
  assert.deepEqual(h.calls, [...failedScanCalls, ...failedScanCalls]);
});

test('legacy pause text is recognized while failed mailboxes and malformed List add no facts', async t => {
  const h = setup(t);
  h.state.evidence = () => ({
    status: 'partial', semanticHash: hash('f'), sources: {
      emails: { status: 'partial', factsHash: hash('e'), boxes: { 1: { status: 'error' }, 2: { status: 'error' } } },
      solarCalendar: { status: 'error', state: { events: [], seasons: [] } },
    },
  });
  h.state.list = () => { throw new Error(pauseMessage); };
  const legacy = await h.scan();
  assertUnavailable(legacy.report, pauseMessage);
  assert.equal(legacy.report.online.code, 'LOCAL_BUSINESS_PAUSED');
  assert.equal(legacy.report.online.festivalCalendar.available, false);
  assert.deepEqual(h.calls.splice(0), failedScanCalls);
  assert.equal(h.digest(), null);

  h.state.evidence = () => ({ status: 'ok', factsComplete: true, semanticHash: hash('5') });
  h.state.list = () => null;
  const invalid = await h.scan();
  assertUnavailable(invalid.report, '活动列表读取失败');
  assert.equal(invalid.report.online.festivalCalendar.available, false);
  assert.deepEqual(h.calls.splice(0), failedScanCalls);
  assert.equal(h.digest().gameFacts, hash('5'));
  assert.deepEqual(h.digest().unreviewed.map(entry => entry.kind), ['game_facts']);

  const previous = fs.readFileSync(h.digestFile, 'utf8');
  h.state.evidence = () => { throw new Error(privateFixture); };
  h.state.list = () => { throw new Error(privateFixture); };
  const noEvidence = await h.scan();
  assertUnavailable(noEvidence.report, '活动列表读取失败');
  assert.equal(noEvidence.report.online.gameUpdateEvidence.status, 'unknown');
  assert.equal(noEvidence.report.online.festivalCalendar.available, false);
  assert.deepEqual(h.calls, failedScanCalls);
  assert.equal(fs.readFileSync(h.digestFile, 'utf8'), previous);
});

test('the activity monitor coalesces previously seen facts when a catalog alternates', async t => {
  setup(t);
  const monitor = require(monitorModule);
  let key = '1';
  const onlineScanner = async () => {
    const row = { status: 'ok', factsHash: hash(key) };
    return { available: true, activities: [], unknownActivityIds: [], groups: [],
      gameUpdateEvidence: { sources: {
        announcements: { status: 'ok', listComplete: true, entries: [{ id: '1', titleHash: hash(key) }] },
        emails: { boxes: { 1: row, 2: row } }, solarCalendar: row, tasks: row, illustrated: row, mall: row,
      } } };
  };
  monitor.startActivityUpdateMonitor({ onlineScanner });
  for (let i = 0; i < 286; i++) {
    key = i % 2 ? '1' : '2';
    assert.ok(!(await monitor.runActivityUpdateScan()).digestPersistenceFailed);
  }
  assert.equal(monitor.readSavedDigest().unreviewed.length, 14);
  monitor.stopActivityUpdateMonitor();
});
