'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'qq-sync-'));
process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { types, loadProto } = require('../src/utils/proto');
const { CONFIG } = require('../src/config/config');
const store = require('../src/models/store');
const network = require('../src/utils/network');
const { type } = require('../src/services/shop-travel-rpc');

const known = [11, 12, 13, 14, 15, 16, 17];
const friends = Array.from({ length: 16 }, (_, i) => 11 + i);
const rows = gids => gids.map(gid => ({ gid, name: '好友' + gid, level: 2 }));
const encoded = (schema, data) => ({ body: schema.encode(schema.fromObject(data)).finish() });

async function fixture(t, answer) {
  await loadProto();
  const account = process.env.FARM_ACCOUNT_ID;
  const previous = CONFIG.platform;
  process.env.FARM_ACCOUNT_ID = 'panel-qq';
  CONFIG.platform = 'qq';
  const file = require.resolve('../src/services/friend-api');
  const old = require.cache[file];
  delete require.cache[file];
  t.after(() => {
    delete require.cache[file];
    if (old) require.cache[file] = old;
    CONFIG.platform = previous;
    if (account === undefined) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = account;
  });
  const calls = [];
  const visitors = [];
  t.mock.method(require('../src/services/interact'), 'getInteractRecords', async () => visitors);
  const live = { gid: 99 };
  t.mock.method(network, 'getUserState', () => live);
  t.mock.method(store, 'getKnownFriendGids', () => [...known]);
  t.mock.method(store, 'getFriendBlacklist', () => [77]);
  t.mock.method(store, 'getFriendQuietHours', () => ({ enabled: false }));
  t.mock.method(store, 'applyConfigSnapshot', () => assert.fail('worker must not save a speculative roster'));
  t.mock.method(network, 'sendMsgAsync', async (_, method, body) => {
    calls.push(method);
    const batch = method === 'GetGameFriends' ? types.GetGameFriendsRequest.decode(body).gids.map(Number) : [];
    const result = await answer(method, batch, live);
    if (method === 'ListSentInvites') return encoded(type('TravelContacts'), { friends: result.map(friend => ({ friend })) });
    return encoded(types.GetAllFriendsReply, { game_friends: result });
  });
  const api = require(file);
  const read = async (syncQQ = true) => {
    const reply = await api.getAllFriends(true, null, undefined, { syncQQ });
    return reply.game_friends.map(row => Number(row.gid)).sort((a,b) => a-b);
  };
  return { api, calls, read, visitors };
}

test('QQ manual sync finds a full game roster even with seven saved friends, ignoring self, blacklist, placeholders and duplicates', async t => {
  const f = await fixture(t, (method, ids) => method === 'GetAll'
    ? [...rows([...friends, 11, 99, 77]), { gid: 88, name: '小小农夫', level: 1 }] : rows(ids));
  assert.deepEqual(await f.read(false), known);
  assert.deepEqual(f.calls, ['GetGameFriends']);
  assert.deepEqual(await f.read(), friends);
  assert.deepEqual(f.calls, ['GetGameFriends', 'GetAll', 'SyncAll', 'ListSentInvites']);
  assert.deepEqual(f.api.getRosterSnapshot().gids, friends);
});

test('QQ empty list gateways confirm social candidates by GID, keeping known friends and omitting unconfirmed rows', async t => {
  const f = await fixture(t, (method, ids) => {
    if (method === 'ListSentInvites') return rows([18, 19, 99, 77]);
    if (method === 'GetGameFriends') {
      assert.deepEqual(ids, [...known, 18, 19]);
      return rows([...known, 19, 666]);
    }
    return [];
  });
  assert.deepEqual(await f.read(), [...known, 19]);
  assert.deepEqual(f.calls, ['GetAll', 'SyncAll', 'ListSentInvites', 'GetGameFriends']);
});

test('QQ manual sync keeps a saved friend outside a partial game roster and ignores rejected reads', async t => {
  let reject = false;
  const f = await fixture(t, (method, ids) => {
    if (reject) throw Object.assign(new Error('budget'), { isGovernedRejection: true, governedReason: 'budget_total' });
    return method === 'GetAll' ? rows(friends.slice(1)) : rows(ids);
  });
  assert.deepEqual(await f.read(), friends);
  assert.deepEqual(f.calls, ['GetAll', 'SyncAll', 'ListSentInvites', 'GetGameFriends']);
  const before = f.api.getRosterSnapshot();
  reject = true;
  await assert.rejects(f.read(), /budget/);
  assert.equal(f.calls.length, 5);
  assert.equal(f.api.getRosterSnapshot(), before);
});

test('QQ manual sync discards a delayed game roster after the login changes', async t => {
  const f = await fixture(t, (_method, _ids, live) => { live.gid++; return rows(friends); });
  await assert.rejects(f.read(), /变化|变更|切换/);
  assert.equal(f.calls.length, 1);
  assert.ok(!f.api.getRosterSnapshot());
});

test('QQ a nonempty GetAll covering only the original list cannot mask a larger SyncAll', async t => {
  const f = await fixture(t, method => rows(method === 'SyncAll' ? friends : known));
  assert.deepEqual(await f.read(), friends);
  assert.deepEqual(f.calls, ['GetAll', 'SyncAll', 'ListSentInvites']);
});

test('QQ an unavailable travel feature does not invalidate an existing friend reply', async t => {
  const f = await fixture(t, method => {
    if (method === 'ListSentInvites') throw Object.assign(new Error('未解锁'), { isServerBusinessError: true });
    return rows(known);
  });
  assert.deepEqual(await f.read(), known);
  assert.deepEqual(f.calls, ['GetAll', 'SyncAll', 'ListSentInvites']);
});

test('QQ a quiet period skips travel lookup and the batch request stays within the original roster', async t => {
  const f = await fixture(t, (method, ids) => method === 'GetGameFriends' ? rows(ids) : []);
  store.getFriendQuietHours.mock.mockImplementation(() => ({ enabled: true, start: '00:00', end: '00:00' }));
  assert.deepEqual(await f.read(), known);
  assert.deepEqual(f.calls, ['GetAll', 'SyncAll', 'GetGameFriends']);
});

test('QQ manual synchronization saves only new IDs on the owning account, ignoring stale responses', async () => {
  const routes = new Map();
  const writes = [];
  let saved = [...known], scope = 'session-A', access = true;
  let change = () => {};
  const provider = {
    getGamePanelReadScope: () => scope,
    syncQqFriends: async account => {
      assert.equal(account, 'panel-A');
      change();
      return rows([...friends, 77, 18]);
    },
    broadcastConfig: id => writes.push(id),
  };
  require('../src/controllers/admin-friend-routes').registerAdminFriendRoutes({
    app: { get() {}, post: (route, handler) => routes.set(route, handler) },
    provider, store: {
      getKnownFriendGids: () => [...saved],
      getFriendBlacklist: () => [77],
      setKnownFriendGids(id, gids) { assert.equal(id, 'panel-A'); saved = store.setKnownFriendGids(id, gids); },
    },
    getAccountIdFromRequest: () => 'panel-A', canAccessAccount: () => access,
    sendProviderError: (_, error) => { throw error; },
  });
  async function invoke() {
    const res = { setTimeout() {}, status(code) { this.code = code; return this; }, json(reply) { this.reply = reply; } };
    await routes.get('/api/friends/sync')({ setTimeout() {} }, res);
    return res.reply.ok;
  }
  change = () => { scope = 'session-B'; };
  assert.equal(await invoke(), false);
  change = () => { saved.shift(); };
  assert.equal(await invoke(), false);
  assert.deepEqual(saved, known.slice(1));
  change = () => { access = false; };
  assert.equal(await invoke(), false);
  assert.deepEqual(writes, []);
  change = () => {};
  access = true;
  saved = [...known, 80];
  assert.ok(await invoke());
  assert.deepEqual(saved, [...known, 80, ...friends.slice(7)]);
  assert.ok(await invoke());
  assert.deepEqual(writes, ['panel-A']);
  const fresh = require('node:child_process').execFileSync(process.execPath, ['-e',
    "const store=require('./src/models/store'); console.log(JSON.stringify(['panel-A','panel-B'].map(store.getKnownFriendGids)))"],
  { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(fresh.trim().split('\n').at(-1)), [saved, []]);
});

test('QQ existing roster can discover recent visitors, but only confirmed eligible IDs are shown', async t => {
  const f = await fixture(t, (method, ids) => {
    if (method === 'GetGameFriends') {
      assert.deepEqual(ids, [18, 19]);
      return rows([19]);
    }
    return method === 'GetAll' ? rows(known) : [];
  });
  f.visitors.push(...[18, 18, 19, 99, 77].map(visitorGid => ({ visitorGid })));
  assert.deepEqual(await f.read(), [...known, 19]);
});

test('QQ a single new row does not hide other sources and none of the hints can bypass confirmation', async t => {
  const f = await fixture(t, (method, ids) => {
    if (method === 'GetAll') return rows([...known, 18]);
    if (method === 'SyncAll') return rows([19]);
    if (method === 'ListSentInvites') return rows([20, 21]);
    assert.deepEqual(ids, [20, 21, 22]);
    return rows([20, 22]);
  });
  f.visitors.push({ visitorGid: 22 });
  assert.deepEqual(await f.read(), [...known, 18, 19, 20, 22]);
});

test('QQ empty replies and busy travel service preserve the previous roster without retrying', async t => {
  let busy = false;
  const f = await fixture(t, (method, ids) => {
    if (method === 'ListSentInvites' && busy) throw Object.assign(new Error('繁忙'), { isServerBusinessError: true, serverErrorCode: 1000032 });
    return f.calls.length === 1 ? rows(ids) : [];
  });
  assert.deepEqual(await f.read(false), known);
  const before = f.api.getRosterSnapshot();
  await assert.rejects(f.read(), /保留原名单/);
  busy = true;
  await assert.rejects(f.read(), /繁忙/);
  assert.equal(f.calls.at(-1), 'ListSentInvites');
  assert.equal(f.api.getRosterSnapshot(), before);
});

test('QQ visitor cooldown preserves an already read list and does not trigger another query', async t => {
  const f = await fixture(t, method => rows(method === 'ListSentInvites' ? [19] : known));
  require('../src/services/interact').getInteractRecords.mock.mockImplementation(async () => { throw new Error('访客记录接口暂停请求'); });
  assert.deepEqual(await f.read(), known);
  assert.equal(f.calls.at(-1), 'ListSentInvites');
});

function gameError(serverErrorCode, message = '游戏拒绝请求') {
  return Object.assign(new Error(message), { isServerBusinessError: true, serverErrorCode });
}

test('QQ manual GetAll parameter rejection uses one SyncAll and verifies travel and visitor candidates', async t => {
  const batches = [];
  const getAllRejected = gameError('1000020', '参数错误');
  const f = await fixture(t, (method, ids) => {
    if (method === 'GetAll') throw getAllRejected;
    if (method === 'SyncAll') return rows(known);
    if (method === 'ListSentInvites') return rows([18, 19]);
    batches.push(ids);
    return rows(ids.filter(id => id === 18 || id === 20));
  });
  require('../src/services/interact').getInteractRecords.mock.mockImplementation(async () => {
    f.calls.push('visitors');
    return [{ visitorGid: 20 }, { visitorGid: 21 }];
  });
  let roster;
  try { roster = await f.read(); }
  catch (error) {
    if (error !== getAllRejected || f.calls.length !== 1 || f.calls[0] !== 'GetAll') throw error;
  }
  assert.deepEqual(roster, [...known, 18, 20]);
  assert.deepEqual(f.calls, ['GetAll', 'SyncAll', 'ListSentInvites', 'visitors', 'GetGameFriends']);
  assert.deepEqual(batches, [[18, 19, 20, 21]]);
});

test('QQ manual roster preserves the prior snapshot for local failures and SyncAll parameter rejection', async t => {
  let methodToFail;
  let failure;
  const f = await fixture(t, (method, ids) => {
    if (method === methodToFail) throw failure;
    return rows(method === 'GetAll' ? [11] : ids);
  });
  assert.deepEqual(await f.read(false), known);
  const original = f.api.getRosterSnapshot();
  for (const marker of [
    { isLocalRequestRejection: true }, { isGovernedRejection: true }, { isSessionAuthorityRejection: true },
    { unknown: true }, { code: 'LOCAL_CONNECTION_CHANGED' }, { isServerBusinessError: false },
    { serverErrorCode: '1.00002e6' }, { serverErrorCode: 1000021 },
  ]) {
    f.calls.length = 0;
    methodToFail = 'GetAll';
    failure = Object.assign(gameError(1000020, '参数错误'), marker);
    await assert.rejects(f.read(), error => error === failure);
    assert.deepEqual(f.calls, ['GetAll']);
    assert.equal(f.api.getRosterSnapshot(), original);
  }
  f.calls.length = 0;
  methodToFail = 'SyncAll';
  failure = gameError(1000020, '不支持此接口，参数错误');
  await assert.rejects(f.read(), error => error === failure);
  assert.deepEqual(f.calls, ['GetAll', 'SyncAll']);
  assert.equal(f.api.getRosterSnapshot(), original);
});

test('QQ gateways without legacy lists or unlocked travel still discover and confirm visitors', async t => {
  const f = await fixture(t, (method, ids) => {
    if (method === 'GetAll') throw gameError(101, '接口不存在');
    if (method === 'SyncAll') throw gameError(102, 'method not supported');
    if (method === 'ListSentInvites') throw gameError(1000026);
    return rows(ids.filter(gid => gid !== 19));
  });
  f.visitors.push({ visitorGid: 18 }, { visitorGid: 19 });
  assert.deepEqual(await f.read(), [...known, 18]);
  assert.equal(f.calls.filter(method => method === 'ListSentInvites').length, 1);
});

test('QQ travel failure cannot discard a confirmed roster or trigger another lookup', async t => {
  const f = await fixture(t, method => {
    if (method === 'ListSentInvites') throw Object.assign(new Error('读取超时'), { code: 'LOCAL_REQUEST_TIMEOUT' });
    return rows(friends);
  });
  assert.deepEqual(await f.read(), friends);
  assert.equal(require('../src/services/interact').getInteractRecords.mock.callCount(), 0);
  assert.equal(f.calls.at(-1), 'ListSentInvites');
});

test('QQ travel candidates and known friends are confirmed before a failed visitor read on an empty gateway', async t => {
  const f = await fixture(t, (method, ids) => {
    if (method === 'ListSentInvites') return rows([18, 19]);
    return rows(ids.filter(gid => gid !== 19));
  });
  require('../src/services/interact').getInteractRecords.mock.mockImplementation(async () => {
    f.calls.push('visitors');
    throw new Error('访客记录接口当前不可用，已停止请求');
  });
  assert.deepEqual(await f.read(), [...known, 18]);
  assert.deepEqual(f.calls, ['GetAll', 'SyncAll', 'ListSentInvites', 'GetGameFriends', 'visitors']);
});

test('QQ discovery never publishes results after a pause, budget refusal, or logout in an optional read', async t => {
  let failure;
  const f = await fixture(t, (method, _ids, live) => {
    if (method !== 'ListSentInvites') return rows(friends);
    if (!failure) live.gid++;
    throw failure || gameError(1000026);
  });
  for (failure of [
    Object.assign(new Error('budget'), { isGovernedRejection: true, governedReason: 'budget_friend' }),
    Object.assign(new Error('pause'), { code: 'LOCAL_BUSINESS_PAUSED' }),
    null,
  ]) {
    await assert.rejects(f.read(), /budget|pause|变化/);
    assert.equal(f.api.getRosterSnapshot(), null);
    assert.equal(f.calls.at(-1), 'ListSentInvites');
  }
});

async function syncHttp(t, provider) {
  const app = require('express')();
  let writes = 0;
  const { sendProviderError } = require('../src/controllers/admin-route-helpers').createAdminRouteHelpers({});
  require('../src/controllers/admin-friend-routes').registerAdminFriendRoutes({
    app, provider, sendProviderError, store: {
      getKnownFriendGids: () => [...known], getFriendBlacklist: () => [],
      setKnownFriendGids() { writes++; },
    },
    getAccountIdFromRequest: req => req.headers['x-account-id'], canAccessAccount: () => true,
  });
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(() => server.close());
  return async () => {
    const response = await new Promise((resolve, reject) => {
      const { address: host, port } = server.address();
      const request = require('node:http').request({
        host, port, path: '/api/friends/sync', method: 'POST',
        headers: { 'x-account-id': '2', 'content-type': 'application/json' },
      }, resolve);
      request.on('error', reject);
      request.end('{}');
    });
    let body = '';
    for await (const chunk of response.setEncoding('utf8')) body += chunk;
    return { status: response.statusCode, reply: JSON.parse(body), writes };
  };
}

test('QQ sync HTTP reports the connection going away before or during the request without saving', async t => {
  let connected = false, attempts = 0;
  const post = await syncHttp(t, {
    getGamePanelReadScope() {
      if (!connected) throw new Error('账号连接状态未知');
      return 'active';
    },
    async syncQqFriends() { attempts++; connected = false; return rows(friends); },
  });
  for (const start of [false, true]) {
    connected = start;
    const { status, reply, writes } = await post();
    assert.equal(status, 409);
    assert.equal(reply.ok, false);
    assert.match(reply.error, /连接|账号/);
    assert.equal(writes, 0);
    assert.equal(attempts, Number(start));
  }
});

test('QQ sync HTTP distinguishes unavailable, throttled and empty game reads across the worker message boundary', async t => {
  let failure;
  await fixture(t, () => { if (failure) throw failure; return []; });
  const file = require.resolve('../src/services/friend-land-analyzer');
  const old = require.cache[file];
  delete require.cache[file];
  t.after(() => { delete require.cache[file]; if (old) require.cache[file] = old; });
  const analyzer = require(file);
  const post = await syncHttp(t, {
    getGamePanelReadScope: () => 'active',
    async syncQqFriends() {
      try { return await analyzer.getFriendsList(true, { syncQQ: true, throwOnError: true }); }
      catch (error) { throw new Error(error.message); }
    },
  });
  for (const [problem, expected, reason] of [
    [gameError(1000032, 'private upstream detail'), 409, /游戏/],
    [Object.assign(new Error('private upstream detail'), { isGovernedRejection: true, governedReason: 'budget_method' }), 429, /频繁|额度/],
    [null, 409, /保留原名单/],
  ]) {
    failure = problem;
    const { status, reply, writes } = await post();
    assert.equal(status, expected);
    assert.equal(reply.ok, false);
    assert.match(reply.error, reason);
    assert.doesNotMatch(reply.error, /private upstream detail/);
    assert.equal(writes, 0);
    assert.equal(analyzer.getFriendsListCache(), null);
  }
});

test('QQ split confirmation queries each candidate once and ignores unrequested rows', async t => {
  const batches = [];
  const f = await fixture(t, (method, ids) => {
    if (method === 'ListSentInvites') return rows([18, 19]);
    if (method !== 'GetGameFriends') return [];
    batches.push(ids);
    return rows([...ids.filter(gid => gid !== 19), 55]);
  });
  f.visitors.push({ visitorGid: 18 }, { visitorGid: 19 }, { visitorGid: 20 });
  assert.deepEqual(await f.read(), [...known, 18, 20]);
  assert.deepEqual(batches, [[...known, 18, 19], [20]]);
});

test('QQ a second list failure cannot replace the roster with only part of the saved list', async t => {
  const f = await fixture(t, (method, ids) => {
    if (method === 'GetAll') return rows([11, 18]);
    if (method === 'SyncAll') throw gameError(1000032, '繁忙');
    return rows(ids);
  });
  assert.deepEqual(await f.read(false), known);
  const snapshot = f.api.getRosterSnapshot();
  await assert.rejects(f.read(), /繁忙/);
  assert.deepEqual(f.calls, ['GetGameFriends', 'GetAll', 'SyncAll']);
  assert.equal(f.api.getRosterSnapshot(), snapshot);
});
