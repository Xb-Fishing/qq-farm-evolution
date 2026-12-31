'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os'); const crypto = require('node:crypto'); const vm = require('node:vm');
const temp = fs.realpathSync(os.tmpdir()); const repo = path.resolve(__dirname, '../..');
assert.ok(temp !== repo && !temp.startsWith(repo + path.sep));
const prefix = path.resolve(temp, 'friend-transport-'); assert.equal(path.dirname(prefix), temp);
const data = fs.mkdtempSync(prefix); assert.equal(fs.realpathSync(data), data);
const previousEnv = Object.fromEntries(['FARM_DATA_DIR', 'FARM_LOG_DIR', 'FARM_PRIVATE_CONFIG_FILE'].map(key => [key, process.env[key]]));
process.env.FARM_DATA_DIR = data; delete process.env.FARM_LOG_DIR;
process.env.FARM_PRIVATE_CONFIG_FILE = path.join(data, 'none.json');
const files = ['../src/services/friend-visit.js', '../src/services/friend-api.js', '../src/services/logger.js', '../src/services/privacy-guard.js', '../src/config/runtime-paths.js', 'friend-transport-fallback.test.js'].map(f => path.resolve(__dirname, f));
const fingerprints = () => files.map(f => [fs.statSync(f).mode, crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')]);
const original = fingerprints();
test.after(() => {
  try { assert.deepEqual(fingerprints(), original); }
  finally {
    fs.rmSync(data, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
const biz = code => Object.assign(new Error('synthetic refusal'), { isServerBusinessError: true, serverErrorCode: code });
const transport = kind => Object.assign(new Error('synthetic failure'), kind === 'budget' ? { isGovernedRejection: true, governedReason: 'budget_total' } : kind === 'epoch' ? { code: 'SESSION_EPOCH_RETIRED' } : {});
function fixture(outcomes = [], flags = {}) {
  const calls = []; const records = []; const logs = []; const saved = new Map();
  let lands = [11, 12, 13]; let entered = 0;
  const install = (name, exports) => { const file = require.resolve(name); if (!saved.has(file)) saved.set(file, require.cache[file]); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
  const utils = { toNum: n => Number(n) || 0, log: (...args) => { if (flags.logThrows && args[2]?.event === 'friend_visit_failure') throw new Error('synthetic diagnostic sink'); logs.push(args); }, logWarn() {}, randomDelay: async () => {}, sleep: async () => {} };
  install('../src/utils/utils', utils);
  install('../src/config/config', { PlantPhase: { MATURE: 4 } });
  install('../src/models/store', { getPlantBlacklist: () => [], getFriendBlacklist: () => [], isAutomationOn: key => key === 'friend' || (key === 'friend_steal' && flags.steal !== false) || flags.help && key === 'friend_help' || flags.bad && key === 'friend_bad', getPauseRemainMs: () => 0 });
  let socket = {};
  const actor = { gid: 7, accountId: 'synthetic-owner' };
  const switchAt = phase => {
    if (flags.switchAt !== phase) return;
    if (flags.kind === 'gid') actor.gid++;
    if (flags.kind === 'account') actor.accountId = 'next-owner';
    if (flags.kind === 'socket') socket = {};
  };
  install('../src/utils/network', { getUserState: () => actor, getWs: () => socket });
  install('../src/services/governed-warn-aggregation', { getGovernedRejectionInfo: () => null, getGovernedWarnLifecycleSeq: () => 1, noteGovernedWarn: () => ({ handled: false }) });
  install('../src/utils/behavior', { stealIsDue: () => false });
  install('../src/services/stats', { recordOperation: (...x) => records.push(x) });
  install('../src/services/daily-events', { recordEvent() {} });
  install('../src/services/warehouse', { sellAllFruits: async () => calls.push('sell') });
  install('../src/services/friend-api', {
    enterFriendFarm: async () => { entered++; calls.push('enter'); switchAt('enter'); return { lands: lands.map(id => ({ id, plant: { id: 40001, stealable: true, phases: [{ phase: 4 }], steal_num: 3 } })) }; },
    leaveFriendFarm: async () => calls.push('leave'), checkCanOperateRemote: async (_gid, op) => {
      calls.push('precheck'); switchAt('precheck');
      if (flags.precheck) return flags.precheck(op);
      return flags.deferred ? { canOperate: false, canStealNum: 0, deferred: true } : { canOperate: true, canStealNum: 0 }; }, handleFriendEnterError: () => ({ handled: false }),
  });
  install('../src/services/fertilizer-watch', { inspectFriendLands: () => ({ ripeAt: 0 }), unwatchFriend() {}, isPriorityGid: () => flags.priority !== false });
  install('../src/services/friend-activity', { noteEnterPresence: () => ({ onlineEdge: false }) });
  install('../src/services/farm-land-analyzer', { getCurrentPhase: () => ({ phase: 4 }) });
  install('../src/services/friend-land-analyzer', { analyzeFriendLands: () => ({ stealable: [...lands], stealableInfo: lands.map(landId => ({ landId, name: 'synthetic crop' })), needWeed: flags.helpTargets || [31], needBug: flags.helpTargets || [32], needWater: flags.helpTargets || [33], canPutBug: flags.noBadTargets ? [] : [34], canPutWeed: flags.noBadTargets ? [] : [35] }) });
  const write = async (_gid, ids) => {
    calls.push([...ids]);
    switchAt('write');
    const value = outcomes.shift();
    if (value instanceof Error) throw value;
    return value || { qty: ids.length * 2, land: ids.map(id => ({ id, plant: { id: 40001, stealable: false } })) };
  };
  const help = async () => {
    calls.push('help'); switchAt('write');
    if (flags.helpError) throw flags.helpError;
    return flags.helpReply;
  };
  const place = field => async (_gid, ids, _guard, manual) => {
    calls.push('bad'); switchAt('write');
    for (const id of ids) {
      const land = flags.badOwner ? [{ id, plant: { id: 40001, [field]: [flags.badOwner] } }] : [];
      manual?.onReceipt(id, { land });
    }
    return { ok: ids.length };
  };
  install('../src/services/friend-operation-limits', { stealHarvest: write, sumHarvestItemCount: r => ({ total: r.qty, detail: 'synthetic crop' }), getCanGetHelpExp: () => true, setCanGetHelpExp() {}, canGetExpByCandidates: () => true,
    helpWeed: help, helpWater: help, helpInsecticide: help, getBadRemainingTimes: () => flags.sharedRemaining ?? 20, getRemainingTimes: () => flags.itemRemaining ?? 20, BAD_DAILY_LIMIT: 20,
    putInsectsDetailed: place('insect_owners'), putWeedsDetailed: place('weed_owners') });
  const source = require.resolve('../src/services/friend-visit'); saved.set(source, require.cache[source]); delete require.cache[source]; const service = require(source);
  const tally = { steal: 0, weed: 0, bug: 0, water: 0, putBug: 0, putWeed: 0 };
  return { service, tally, calls, records, logs, setLands: ids => { lands = ids; }, get entered() { return entered; },
    run: mode => service[mode]({ gid: 42, name: 'synthetic friend' }, tally, 7, 'synthetic-owner'),
    restore() { for (const [file, previous] of saved) { if (previous) require.cache[file] = previous; else delete require.cache[file]; } } };
}
test('manual eligibility refusals report zero operations without a success status', async () => {
  for (const action of ['steal', 'water', 'weed', 'bug']) {
    for (const deferred of [true, false]) {
      const h = fixture([], { precheck: () => ({ canOperate: false, canStealNum: 0, deferred }) });
      try {
        const result = await h.service.doFriendOperation(42, action);
        assert.equal(result.ok, false);
        assert.equal(result.count, 0);
        assert.match(result.message, deferred ? /资格查询暂缓/ : /资格查询未通过/);
        assert.deepEqual(h.calls, ['enter', 'precheck', 'leave']);
        assert.deepEqual(h.records, []);
      } finally { h.restore(); }
    }
  }
});

test('手动好友操作已获资格，写入未确认时不报成功、不重复单地请求', async () => {
  for (const action of ['steal', 'water', 'weed', 'bug']) {
    for (const error of [biz(1), transport('timeout'), transport('budget')]) {
      const h = fixture([error], { helpError: error });
      try {
        h.setLands([11]);
        const result = await h.service.doFriendOperation(42, action);
        assert.equal(result.ok, false);
        assert.equal(result.count, 0);
        assert.match(result.message, /未取得成功回执|未确认/);
        assert.deepEqual(h.calls, ['enter', 'precheck', action === 'steal' ? [11] : 'help', 'leave']);
        assert.deepEqual(h.records, []);
      } finally { h.restore(); }
    }
  }
});

test('手动采摘保留多地拆分、部分成功和无目标分支', async () => {
  const h = fixture([biz(1), { qty: 3 }, transport('timeout')]);
  try {
    const result = await h.service.doFriendOperation(42, 'steal');
    assert.equal(result.ok, true);
    assert.equal(result.count, 1);
    assert.deepEqual(h.calls, ['enter', 'precheck', [11, 12, 13], [11], [12], 'sell', 'leave']);
    assert.deepEqual(h.records, [['steal', 3]]);
    h.calls.length = 0;
    h.setLands([]);
    const empty = await h.service.doFriendOperation(42, 'steal');
    assert.equal(empty.ok, true);
    assert.equal(empty.count, 0);
    assert.deepEqual(h.calls, ['enter', 'leave']);
  } finally { h.restore(); }
});

test('捣乱资格拒绝、暂缓和次数耗尽均不报成功，空目标正常退出', async () => {
  for (const [flags, expected] of [
    [{ precheck: () => ({ canOperate: false }) }, /资格查询未通过/],
    [{ deferred: true }, /资格查询暂缓/],
    [{ sharedRemaining: 0 }, /次数/],
    [{ noBadTargets: true }, /没有可捣乱土地/],
  ]) {
    const h = fixture([], flags);
    try {
      const result = await h.service.doFriendOperation(42, 'bad');
      assert.equal(result.ok, !!flags.noBadTargets);
      assert.deepEqual([result.count, result.bugCount, result.weedCount], [0, 0, 0]);
      assert.match(result.message, expected);
      assert.equal(h.calls.includes('bad'), false);
      assert.equal(h.calls.at(-1), 'leave');
      assert.deepEqual(h.records, []);
    } finally { h.restore(); }
  }
});

test('采摘只按当前地块回执计数，空回包不出售，单地保留果实数量确认', async () => {
  const taken = id => ({ id, plant: { id: 40001, stealable: false } });
  const unchanged = { id: 11, plant: { id: 40001, stealable: true } };
  for (const [ids, reply, count, quantity] of [
    [[11], {}, 0],
    [[11], { land: [taken(99)] }, 0],
    [[11], { land: [{ id: 11 }] }, 0],
    [[11], { land: [{ id: 11, plant: { id: 40001 } }] }, 0],
    [[11], { land: [unchanged] }, 0],
    [[11], { land: [unchanged], qty: 5 }, 0],
    [[11], { land: [taken(99)], qty: 5 }, 0],
    [[11], { land: [{ id: 11, plant: { id: 40002, stealable: false } }] }, 0],
    [[11], { land: [taken(11), unchanged] }, 0],
    [[11], { land: [taken(11)] }, 1],
    [[11], { land: [{ id: 11, plant: { id: 40001, stealers: [7] } }] }, 1],
    [[11], { qty: 5 }, 1, 5],
    [[11, 12, 13], { qty: 5 }, 0],
    [[11, 12, 13], { land: [taken(11), taken(11), taken(99)] }, 1],
    [[11, 12, 13], { land: [taken(12), taken(13)] }, 2],
  ]) {
    const h = fixture([reply]);
    try {
      h.setLands(ids);
      const result = await h.service.doFriendOperation(42, 'steal');
      assert.equal(result.ok, count > 0);
      assert.equal(result.count, count);
      if (!count) assert.match(result.message, /未取得成功回执/);
      assert.deepEqual(h.calls, ['enter', 'precheck', ids, ...(count ? ['sell'] : []), 'leave']);
      assert.deepEqual(h.records, count ? [['steal', quantity || count]] : []);
    } finally { h.restore(); }
    for (const mode of ['visitFriend', 'visitFriendForSteal']) {
      const auto = fixture([reply]);
      try {
        auto.setLands(ids);
        const result = await auto.run(mode);
        assert.equal(result.acted, count > 0);
        assert.equal(auto.tally.steal, count);
        assert.deepEqual(auto.calls.filter(Array.isArray), [ids]);
        assert.deepEqual(auto.records, count ? [['steal', quantity || count]] : []);
      } finally { auto.restore(); }
    }
  }
});

test('帮忙仅按本轮目标地对应状态确认，不把解决另一种问题计入结果', async () => {
  for (const [action, record, field, before, after] of [
    ['water', 'helpWater', 'dry_num', 1, 0],
    ['weed', 'helpWeed', 'weed_owners', [5], []],
    ['bug', 'helpBug', 'insect_owners', [6], []],
  ]) {
    const row = (id, value, plantId = 40001) => ({ id, plant: { id: plantId, [field]: value } });
    for (const [land, count] of [
      [[], 0], [[row(99, after)], 0], [[{ id: 11 }], 0], [[row(11, before)], 0],
      [[row(11, after, 40002)], 0], [[row(11, after), row(11, before)], 0],
      [[row(11, after), row(11, after), row(12, before), row(99, after)], 1],
      [[row(11, after), row(12, after)], 2],
    ]) {
      const h = fixture([], { helpTargets: [11, 12, 13], helpReply: { land } });
      try {
        const result = await h.service.doFriendOperation(42, action);
        assert.equal(result.ok, count > 0);
        assert.equal(result.count, count);
        if (!count) assert.match(result.message, /未取得成功回执/);
        assert.deepEqual(h.calls, ['enter', 'precheck', 'help', 'leave']);
        assert.deepEqual(h.records, count ? [[record, count]] : []);
      } finally { h.restore(); }
      for (const mode of ['visitFriend', 'visitFriendForHelp']) {
        const operationId = { weed: 10005, bug: 10006, water: 10007 }[action];
        const auto = fixture([], {
          steal: false, help: true, helpTargets: [11, 12, 13], helpReply: { land },
          precheck: id => ({ canOperate: id === operationId }),
        });
        try {
          const result = await auto.run(mode);
          assert.equal(result.acted, count > 0);
          assert.equal(auto.tally[action], count);
          assert.equal(auto.calls.filter(call => call === 'help').length, 1);
          assert.deepEqual(auto.records, count ? [[record, count]] : []);
        } finally { auto.restore(); }
      }
    }
  }
});

test('手动放虫草只认目标地的本人记录，未确认不计收益', async () => {
  for (const [owner, expected] of [[null, false], [99, false], [7, true]]) {
    const h = fixture([], { badOwner: owner });
    try {
      h.setLands([34, 35]);
      const result = await h.service.doFriendOperation(42, 'bad');
      assert.equal(result.ok, expected);
      assert.equal(result.count, expected ? 2 : 0);
      assert.deepEqual(h.calls, ['enter', 'precheck', 'bad', 'precheck', 'bad', 'leave']);
      assert.deepEqual(h.records, expected ? [['bug', 1], ['weed', 1]] : []);
    } finally { h.restore(); }
  }
});

test('手动好友操作进门、预检或写入时换号或换连接，停止推进且不在新连接离场', async () => {
  for (const kind of ['gid', 'account', 'socket']) {
    for (const phase of ['enter', 'precheck', 'write']) {
      for (const action of ['steal', 'water', 'weed', 'bug', 'bad']) {
        const h = fixture([], { switchAt: phase, kind, badOwner: 7 });
        try {
          h.setLands([11]);
          const result = await h.service.doFriendOperation(42, action);
          assert.equal(result.ok, false);
          assert.equal(result.count, 0);
          assert.match(result.message, /账号|连接/);
          const write = action === 'steal' ? [11] : action === 'bad' ? 'bad' : 'help';
          assert.deepEqual(h.calls, ['enter', ...(phase === 'enter' ? [] : ['precheck']), ...(phase === 'write' ? [write] : [])]);
          assert.deepEqual(h.records, []);
        } finally { h.restore(); }
      }
    }
  }
});

test('inconclusive prechecks keep successful writes, actual denials and timeouts distinct', async () => {
  const queried = [];
  const h = fixture([], { help: true, helpTargets: [11],
    helpReply: { land: [{ id: 11, plant: { id: 40001, weed_owners: [], dry_num: 0 } }] },
    precheck(op) {
    queried.push(op);
    if (op === 10006) return { canOperate: false, canStealNum: 0 };
    return { canOperate: true, canStealNum: 0, inconclusiveOperationId: op };
  } });
  try {
    assert.equal((await h.run('visitFriend')).acted, true);
    assert.deepEqual(queried, [10008, 10005, 10006, 10007]);
    assert.equal(h.tally.steal, 3);
    assert.equal(h.tally.weed, 1);
    assert.equal(h.tally.bug, 0);
    const receipts = h.logs.filter(row => row[2]?.event === '好友操作回执').map(row => row[2]);
    assert.deepEqual(receipts.map(row => [row.action, row.acknowledgedLands]), [['偷菜', 3], ['除草', 1], ['浇水', 1]]);
  } finally { h.restore(); }
  const failed = fixture([transport('timeout')], { precheck: op => ({
    canOperate: true, canStealNum: 0, inconclusiveOperationId: op,
  }) });
  try {
    const result = await failed.service.doFriendOperation(42, 'steal');
    assert.equal(result.ok, false);
    assert.equal(result.count, 0);
    assert.equal(failed.logs.find(row => row[2]?.event === '好友操作回执')?.[2]?.result, 'unconfirmed');
    assert.deepEqual(failed.calls, ['enter', 'precheck', [11, 12, 13], 'leave']);
  } finally { failed.restore(); }
});

test('ordinary visits do not precheck mischief when there are no targets or no remaining quota', async () => {
  for (const eligibility of [{ noBadTargets: true }, { sharedRemaining: 0 }, { itemRemaining: 0 }]) {
    const h = fixture([], { steal: false, bad: true, ...eligibility });
    try {
      await h.run('visitFriend');
      assert.deepEqual(h.calls, ['enter', 'leave']);
    } finally { h.restore(); }
  }
});
for (const mode of ['visitFriend', 'visitFriendForSteal']) {
  test(`${mode}: transport/epoch/budget batch failure never replays singles or advances other writes`, async () => {
    for (const kind of ['timeout', 'epoch', 'budget']) {
      const h = fixture([transport(kind)], { help: true, bad: true });
      try { const result = await h.run(mode); assert.deepEqual(h.calls.filter(Array.isArray), [[11, 12, 13]]); assert.equal(result.retryNeeded, true); assert.equal(h.tally.steal, 0); assert.ok(!h.calls.includes('help') && !h.calls.includes('bad')); if (mode === 'visitFriend') assert.equal(h.calls.at(-1), 'leave'); else assert.equal(h.calls.includes('leave'), false, 'priority visits retain existing residency'); } finally { h.restore(); }
    }
  });
  test(`${mode}: confirmed business fallback continues contention, partial transport retains accounting and due`, async () => {
    const h = fixture([biz(12345), { qty: 4 }, transport('timeout')], { help: true, bad: true });
    try {
      const result = await h.run(mode); assert.deepEqual(h.calls.filter(Array.isArray), [[11, 12, 13], [11], [12]]); assert.equal(result.retryNeeded, true); assert.equal(result.acted, true); assert.equal(h.tally.steal, 1); assert.deepEqual(h.records, [['steal', 4]]); assert.ok(!h.calls.includes('help') && !h.calls.includes('bad'));
      // The existing due result consumer must preserve both evidence caches.
      const source = fs.readFileSync(path.resolve(__dirname, '../src/services/friend-orchestrator.js'), 'utf8');
      const extract = name => { const a = source.indexOf(`function ${name}(`); const b = source.indexOf('\n}\n', a); assert.ok(a >= 0 && b > a); return source.slice(a, b + 2); };
      const summarySchedule = require('../src/services/friend-summary-schedule').createFriendSummarySchedule();
      summarySchedule.update([{ gid: 42, plant: { stealPlantNum: 3 } }], { now: 100, myGid: 1, blacklist: new Set() });
      const sandbox = { friendReadLifecycleSeq: 1, toNum: Number, Date, summarySchedule };
      vm.runInNewContext(`${extract('applyStealVisitResult')  }\nthis.apply=applyStealVisitResult;`, sandbox);
      sandbox.apply(42, result, 150);
      assert.equal(summarySchedule.nearest(150), 150);
      assert.equal(summarySchedule.entries()[0].stealableSince, 100);
      h.calls.length = 0; h.setLands([12, 13]); const recovered = await h.run(mode);
      assert.equal(h.entered, 2); assert.deepEqual(h.calls.filter(Array.isArray), [[12, 13]]); assert.equal(recovered.acted, true); assert.equal(h.records.filter(x => x[0] === 'steal').length, 2); assert.equal(h.tally.steal, 3);
    } finally { h.restore(); }
  });
  test(`${mode}: priority business single refusal preserves fallback; malformed markers stop`, async () => {
    const h = fixture([biz(12345), biz(12346), { qty: 2 }, { qty: 2 }]);
    try { const result = await h.run(mode); assert.deepEqual(h.calls.filter(Array.isArray), [[11, 12, 13], [11], [12], [13]]); assert.equal(h.tally.steal, 2); assert.notEqual(result.retryNeeded, true); } finally { h.restore(); }
    for (const error of [Object.assign(new Error('synthetic'), { isServerBusinessError: 'true', serverErrorCode: 1 }), biz(0), biz('0x10'), Object.assign(biz(1), { unknown: true })]) {
      const bad = fixture([error]); try { await bad.run(mode); assert.equal(bad.calls.filter(Array.isArray).length, 1); } finally { bad.restore(); }
    }
  });
  test(`${mode}: deferred precheck performs zero writes, keeps due and cleanup`, async () => { const h = fixture([], { deferred: true, help: true, bad: true }); try { const result = await h.run(mode); assert.equal(result.retryNeeded, true); assert.equal(h.calls.filter(Array.isArray).length, 0); assert.deepEqual(h.calls, mode === 'visitFriend' ? ['enter', 'precheck', 'leave'] : ['enter', 'precheck']); } finally { h.restore(); } });
}
test('anonymous diagnostic failures are bounded, safe, and do not suppress confirmed business fallback', async () => {
  const h = fixture([biz(12345), {}, transport('timeout')]);
  try { await h.run('visitFriend'); const rows = h.logs.filter(x => x[2]?.event === 'friend_visit_failure').map(x => x[2]); assert.ok(rows.length > 0 && rows.length <= 3); assert.equal(new Set(rows.map(x => x.visitTrace)).size, 1); assert.match(rows[0].targetRef, /^[0-9a-f]{16}$/); assert.doesNotMatch(JSON.stringify(rows), /synthetic friend|gid|synthetic failure|stack/); } finally { h.restore(); }
});

test('diagnostic sink failure cannot stop confirmed successes; per-process diagnostic volume stays bounded', async () => {
  const sink = fixture([biz(1), { qty: 2 }, { qty: 2 }, { qty: 2 }], { logThrows: true });
  try { assert.equal((await sink.run('visitFriend')).acted, true); assert.equal(sink.tally.steal, 3); } finally { sink.restore(); }
  const bounded = fixture(Array.from({ length: 150 }, () => transport('timeout')));
  try { for (let i = 0; i < 150; i++) await bounded.run('visitFriend'); assert.equal(bounded.logs.filter(x => x[2]?.event === 'friend_visit_failure').length, 1); assert.equal(bounded.calls.filter(Array.isArray).length, 150); } finally { bounded.restore(); }
});

test('generic visit stops remaining help and bad writes after a non-business help failure', async () => {
 const h = fixture([], { steal: false, help: true, bad: true, helpError: transport('timeout') });
 try { const result = await h.run('visitFriend'); assert.equal(result.retryNeeded, true); assert.deepEqual(h.calls, ['enter', 'precheck', 'help', 'leave']); } finally { h.restore(); }
});

test('help-only visit stops at the same non-business batch boundary and retains fresh-read scheduling', async () => {
 const h = fixture([], { steal: false, help: true, bad: true, helpError: transport('timeout') });
 try { const result = await h.run('visitFriendForHelp'); assert.equal(result.retryNeeded, true); assert.deepEqual(h.calls, ['enter', 'precheck', 'help', 'leave']); } finally { h.restore(); }
});

test('ordinary friends skip rejected batches and stop short-cycle retries; a later normal visit can still succeed', async () => {
  const h = fixture([biz(12345)], { priority: false });
  try {
    const first = await h.run('visitFriendForSteal');
    assert.equal(first.retryNeeded, false); assert.equal(h.calls.filter(Array.isArray).length, 1); assert.equal(h.tally.steal, 0);
    const messages = h.logs.filter(row => row[2]?.event === 'friend_visit_failure'); assert.equal(messages.length, 1);
    assert.match(messages[0][1], /本次不再逐地重试/); assert.equal(messages[0][2].category, 'business');
    const later = await h.run('visitFriendForSteal'); assert.equal(later.acted, true); assert.equal(h.tally.steal, 3);
  } finally { h.restore(); }
});


test('both visit entries retain stable business tags through real sanitization and isolated logger files', async () => {
  const { sanitizeMeta } = require('../src/services/logger');
  const rows = [];
  for (const mode of ['visitFriend', 'visitFriendForSteal']) {
    for (const error of [biz(12345), biz('12345'), biz(12346), transport('timeout'), transport('epoch'), transport('budget'),
      Object.assign(biz(1), { isServerBusinessError: 'true' }), biz(0), biz('0x10'), Object.assign(biz(1), { unknown: true }),
      Object.assign(biz(1), { isGovernedRejection: true })]) {
      const h = fixture([error], { priority: false });
      try {
        await h.run(mode);
        assert.deepEqual(h.calls.filter(Array.isArray), [[11, 12, 13]]);
        const meta = h.logs.find(row => row[2]?.event === 'friend_visit_failure')?.[2];
        assert.ok(meta);
        const sanitized = sanitizeMeta(meta);
        if (meta.category === 'business') {
          assert.match(sanitized.businessFailureTag, /^[0-9a-f]{12}$/);
          assert.equal(sanitized.businessFailureTag, meta.businessFailureTag);
        } else assert.equal(sanitized.businessFailureTag || '', '');
        assert.equal(Object.hasOwn(meta, 'serverCodeTag'), false);
        rows.push(meta);
      } finally { h.restore(); }
    }
    const deferred = fixture([], { priority: false, deferred: true });
    try {
      await deferred.run(mode);
      assert.equal(deferred.calls.filter(Array.isArray).length, 0);
      const meta = deferred.logs.find(row => row[2]?.event === 'friend_visit_failure')?.[2];
      assert.equal(meta?.category, 'deferred');
      assert.equal(sanitizeMeta(meta).businessFailureTag, '');
      rows.push(meta);
    } finally { deferred.restore(); }
  }
  const business = rows.filter(row => row.category === 'business');
  assert.equal(business.length, 6);
  assert.equal(business[0].businessFailureTag, business[1].businessFailureTag);
  assert.equal(business[0].businessFailureTag, business[3].businessFailureTag);
  assert.equal(business[2].businessFailureTag, business[5].businessFailureTag);
  assert.notEqual(business[0].businessFailureTag, business[2].businessFailureTag);
  const sentinel = `synthetic-sensitive-${  crypto.randomBytes(12).toString('hex')}`;
  const sensitiveKeys = ['code', 'token', 'password', 'auth', 'secret'];
  const queryPrefix = `?${  new URLSearchParams({ token: '' }).toString()}`;
  // secret text follows the real privacy query redactor; other keys use the logger key rule.
  const sensitive = Object.fromEntries(sensitiveKeys.map(key => [key, key === 'secret' ? queryPrefix + sentinel : sentinel]));
  const payload = rows.map((row, index) => ({ ...row, diagnosticIndex: index, ...sensitive }));
  const logData = path.resolve(data, 'real-logger-data');
  assert.equal(path.dirname(logData), data);
  fs.mkdirSync(logData, { mode: 0o700 }); assert.equal(fs.realpathSync(logData), logData);
  const env = { ...process.env, FARM_DATA_DIR: logData, FARM_PRIVATE_CONFIG_FILE: path.join(logData, 'none.json'), LOG_LEVEL: 'info' };
  delete env.FARM_LOG_DIR; delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  const childSource = `
    const fs = require('node:fs'), path = require('node:path');
    const root = fs.realpathSync(process.env.FARM_DATA_DIR);
    const logs = path.resolve(root, 'logs');
    if (path.dirname(logs) !== root) process.exit(2);
    const { createModuleLogger } = require(process.argv[1]);
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { input += chunk; });
    process.stdin.on('end', () => {
      const rows = JSON.parse(input), logger = createModuleLogger('friend-diagnostic-fixture');
      for (const row of rows) logger.info('synthetic diagnostic', row);
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        const files = fs.existsSync(logs) ? fs.readdirSync(logs).filter(name => /^combined.*[.]log$/.test(name)) : [];
        const lines = files.flatMap(name => fs.readFileSync(path.join(logs, name), 'utf8').trim().split('\\n')).filter(Boolean);
        if (lines.length >= rows.length) { clearInterval(timer); process.exit(0); }
        if (Date.now() >= deadline) { clearInterval(timer); process.exit(3); }
      }, 25);
    });
  `;
  const { spawn } = require('node:child_process');
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childSource, path.resolve(__dirname, '../src/services/logger.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('isolated logger timed out')); }, 8000);
    child.stdout.on('data', chunk => { text += chunk; }); child.stderr.on('data', chunk => { text += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); if (code !== 0) reject(new Error(`isolated logger exit ${code}`)); else resolve(text); });
    child.stdin.end(JSON.stringify(payload));
  });
  assert.equal(output.includes(sentinel), false, 'console must redact sensitive values');
  const logDir = path.resolve(logData, 'logs'); assert.equal(fs.realpathSync(logDir), logDir);
  const contents = fs.readdirSync(logDir).filter(name => /^combined.*\.log$/.test(name)).map(name => fs.readFileSync(path.join(logDir, name), 'utf8')).join('');
  assert.equal(contents.includes(sentinel), false, 'files must redact sensitive values');
  const persisted = contents.trim().split('\n').map(line => JSON.parse(line)).map(row => row.meta || row).sort((a, b) => a.diagnosticIndex - b.diagnosticIndex);
  assert.equal(persisted.length, payload.length);
  for (let index = 0; index < persisted.length; index++) {
    const row = persisted[index];
    assert.equal(row.businessFailureTag, rows[index].businessFailureTag);
    for (const key of sensitiveKeys.filter(key => key !== 'secret')) assert.equal(row[key], '[REDACTED]');
    assert.equal(row.secret, `${queryPrefix  }[REDACTED]`);
  }
});

test('diagnostic map caps distinct business keys at 128 and expires them after 60 seconds', async () => {
  const h = fixture(Array.from({ length: 130 }, (_, index) => biz(20000 + index)), { priority: false });
  const originalNow = Date.now; let now = originalNow(); Date.now = () => now;
  try {
    for (let index = 0; index < 129; index++) await h.run('visitFriend');
    assert.equal(h.logs.filter(row => row[2]?.event === 'friend_visit_failure').length, 128);
    assert.equal(h.calls.filter(Array.isArray).length, 129);
    now += 60000; await h.run('visitFriend');
    assert.equal(h.logs.filter(row => row[2]?.event === 'friend_visit_failure').length, 129);
    assert.equal(h.calls.filter(Array.isArray).length, 130);
  } finally { Date.now = originalNow; h.restore(); }
});
