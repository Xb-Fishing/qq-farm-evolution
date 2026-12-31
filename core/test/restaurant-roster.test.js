'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'restaurant-roster-'));
process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { types, loadProto } = require('../src/utils/proto');
const { CONFIG } = require('../src/config/config');
const store = require('../src/models/store');
const network = require('../src/utils/network');
const utils = require('../src/utils/utils');

const rows = (...gids) => gids.map(gid => ({ gid, name: `好友${gid}`, level: 2 }));
const lifetime = 15 * 60 * 1000;
async function fixture(t, { resident = false, known = [] } = {}) {
  await loadProto();
  const previous = { platform: CONFIG.platform, bridge: globalThis.__farmSessionBridge };
  const env = ['FARM_ACCOUNT_ID', 'FARM_SESSION_BUSINESS'].map(key => [key, process.env[key]]);
  const modules = ['friend-api', 'friend-roster-pages', 'business-state'].map(name => {
    const file = require.resolve(`../src/services/${name}`);
    const old = require.cache[file];
    delete require.cache[file];
    return [file, old];
  });
  t.after(() => {
    for (const [file, old] of modules) {
      if (old) require.cache[file] = old;
      else delete require.cache[file];
    }
    CONFIG.platform = previous.platform;
    if (previous.bridge) globalThis.__farmSessionBridge = previous.bridge;
    else delete globalThis.__farmSessionBridge;
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const state = { gid: 9999, loginScene: {} };
  const game = { connectionEpoch: 3, loginEpoch: 8, connected: true, userState: state };
  const live = { time: Date.now(), socket: { send() {} }, game, state, calls: [], answer: () => rows(71, 72) };
  CONFIG.platform = known.length ? 'qq' : 'wechat';
  process.env.FARM_ACCOUNT_ID = 'roster-test';
  process.env.FARM_SESSION_BUSINESS = resident ? '1' : '0';
  if (resident) globalThis.__farmSessionBridge = { readFacts: () => ({ game }) };
  else delete globalThis.__farmSessionBridge;
  t.mock.method(Date, 'now', () => live.time);
  t.mock.method(utils, 'randomDelay', async () => {});
  t.mock.method(network, 'getWs', () => live.socket);
  t.mock.method(network, 'getUserState', () => state);
  t.mock.method(network, 'isConnected', () => game.connected);
  t.mock.method(store, 'getKnownFriendGids', () => [...known]);
  t.mock.method(store, 'getFriendBlacklist', () => []);
  t.mock.method(store, 'removeFriendFromCache', () => {});
  t.mock.method(store, 'applyConfigSnapshot', () => {});
  t.mock.method(network, 'sendMsgAsync', async (_, method, body) => {
    live.calls.push(method);
    if (method === 'DelFriend') return { body: Buffer.alloc(0) };
    const batch = method === 'GetGameFriends' ? types.GetGameFriendsRequest.decode(body).gids.map(Number) : [];
    const data = await live.answer(batch);
    const schema = types.GetAllFriendsReply;
    return { body: schema.encode(schema.fromObject({ game_friends: data })).finish() };
  });
  live.api = require('../src/services/friend-api');
  live.restaurant = live.api.getRestaurantRosterSnapshot;
  live.read = () => live.api.getAllFriends(false, null, undefined, { paged: true });
  return live;
}

test('餐厅只取本次回包中的有效好友，保留通用快照，读取不发请求', async t => {
  const f = await fixture(t);
  assert.equal(f.restaurant(), null);
  f.answer = () => [...rows(9999, 72, 71, 71, 0, -2, '9007199254740993'),
    { gid: 73, level: 1, name: '小小农夫' }, { gid: 74, level: 1, remark: '小小农夫' }];
  await f.read();
  const ordinary = f.api.getRosterSnapshot();
  assert.ok(ordinary.gids.includes(9999) && ordinary.gids.includes(73));
  const safe = f.restaurant();
  assert.deepEqual(safe.gids, [71, 72]);
  assert.deepEqual(safe.names, { 71: '好友71', 72: '好友72' });
  safe.gids.push(87);
  safe.names[71] = '已修改';
  assert.deepEqual(f.restaurant().gids, [71, 72]);
  assert.equal(f.restaurant().names[71], '好友71');
  assert.equal(f.api.getRosterSnapshot(), ordinary);
  assert.deepEqual(f.calls, ['GetAll']);
  f.api.recordRosterReply(rows(73));
  assert.equal(f.restaurant(), null);
});

test('请求发起到使用名册不超过十五分钟，时钟回拨和迟到回包均不续期', async t => {
  const f = await fixture(t);
  await f.read();
  f.time += lifetime;
  assert.deepEqual(f.restaurant().gids, [71, 72]);
  f.time++;
  assert.equal(f.restaurant(), null);
  await f.read();
  f.time--;
  assert.equal(f.restaurant(), null);
  f.answer = () => { f.time += lifetime + 1; return rows(73); };
  await f.read();
  assert.equal(f.restaurant(), null);
});

test('普通模式在读前、回包或访问前切号、断开或换登录都不能复用名册', async t => {
  const f = await fixture(t);
  f.game.connected = false;
  f.answer = () => { f.game.connected = true; return rows(71); };
  await f.read();
  assert.equal(f.restaurant(), null);
  f.answer = () => { f.socket = {}; return rows(72); };
  await f.read();
  assert.equal(f.restaurant(), null);
  f.answer = () => rows(73);
  for (const change of [
    () => { f.state.loginScene = {}; },
    () => { f.socket = {}; },
    () => { f.state.gid++; },
    () => { process.env.FARM_ACCOUNT_ID = 'other'; },
    () => { f.game.connected = false; },
  ]) {
    await f.read();
    assert.deepEqual(f.restaurant().gids, [73]);
    change();
    assert.equal(f.restaurant(), null);
  }
});

test('新名单和删除好友都能压过迟到的旧回包，其他好友不续期', async t => {
  const f = await fixture(t);
  let finish;
  f.answer = () => new Promise(resolve => { finish = resolve; });
  const pending = f.read();
  f.answer = () => rows(71, 72, 73);
  await f.read();
  finish(rows(90));
  await pending;
  const at = f.time;
  assert.deepEqual(f.restaurant().gids, [71, 72, 73]);
  f.answer = () => new Promise(resolve => { finish = resolve; });
  const stale = f.read();
  f.time += 5000;
  await f.api.delFriend(72);
  finish(rows(71, 72, 73));
  await stale;
  assert.deepEqual(f.restaurant().gids, [71, 73]);
  assert.equal(f.restaurant().at, at);
  f.api.removeKnownFriendGid(71);
  f.api.clearAllInvalidKnownFriendGidCooldown();
  assert.deepEqual(f.restaurant().gids, [73]);
});

test('常驻名册绑定连接和登录代次，恢复 checkpoint 不能恢复访问权限', async t => {
  const f = await fixture(t, { resident: true });
  const state = require('../src/services/business-state');
  await f.read();
  assert.deepEqual(f.restaurant().gids, [71, 72]);
  const checkpoint = structuredClone(state.snapshotBusinessState());
  state.restoreBusinessState(checkpoint);
  assert.deepEqual(f.api.getRosterSnapshot().gids, [71, 72]);
  assert.equal(f.restaurant(), null);
  await f.read();
  f.game.loginEpoch++;
  assert.equal(f.restaurant(), null);
  f.answer = () => { f.game.loginEpoch++; return rows(71); };
  await f.read();
  assert.equal(f.restaurant(), null);
  f.answer = () => rows(73);
  await f.read();
  f.game.connectionEpoch++;
  assert.equal(f.restaurant(), null);
  f.game.loginEpoch = 0;
  await f.read();
  assert.equal(f.restaurant(), null);
});

test('分批名册要求所有页面属于同一登录，旧 checkpoint 的前页不能续用', async t => {
  const known = Array.from({ length: 107 }, (_, i) => i + 1);
  const f = await fixture(t, { known, resident: true });
  f.answer = batch => rows(...batch);
  const state = require('../src/services/business-state');
  for (const stage of ['same', 'login', 'checkpoint']) {
    await f.read();
    f.time += 5000;
    if (stage === 'login') f.game.loginEpoch++;
    if (stage === 'checkpoint') state.restoreBusinessState(structuredClone(state.snapshotBusinessState()));
    await f.read();
    assert.deepEqual(f.api.getRosterSnapshot().gids, known);
    if (stage === 'same') assert.deepEqual(f.restaurant().gids, known);
    else assert.equal(f.restaurant(), null);
  }
  assert.equal(f.calls.length, 12);
});

test('QQ 读取中标记无效的好友，迟到回包不能重新授权访问', async t => {
  const f = await fixture(t, { known: [71, 72] });
  f.answer = () => {
    f.api.removeKnownFriendGid(71);
    return rows(71, 72);
  };
  await f.read();
  assert.equal(f.restaurant(), null);
  f.answer = () => rows(72);
  await f.read();
  assert.deepEqual(f.restaurant().gids, [72]);
});

test('餐厅借读 QQ 名单只确认已知好友，拒绝额外成员，不扩展名单或回退全量同步', async t => {
  const known = [71, 72];
  const f = await fixture(t, { known });
  const refresh = () => f.api.getAllFriends(false, null, () => 2500, { paged: true, rosterOnly: true });
  f.answer = batch => rows(...batch, 73);
  await refresh();
  assert.deepEqual(f.restaurant().gids, [71, 72]);
  f.answer = () => [];
  await refresh();
  assert.deepEqual(f.restaurant().gids, []);
  known.length = 0;
  await refresh();
  assert.deepEqual(f.calls, ['GetGameFriends', 'GetGameFriends']);
});
