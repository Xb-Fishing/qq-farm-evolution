'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRanchFriendRoster } = require('../src/services/ranch-friend-roster');
const proto = require('../src/utils/proto');
test.before(() => proto.loadProto());
test('500 QQ friends with sparse proto3 counters resolve to 13 cleanable friends without individual visits', async () => {
  const ids = Array.from({ length: 500 }, (_, i) => String(11000 + i));
  const { types } = proto;
  const pages = [];
  const get = createRanchFriendRoster({ types, platform: () => 'qq', knownFriends: () => [], origin: () => 'account',
    network: { getUserState: () => ({ gid: '10' }), withRanchScene: fn => fn({ assertCurrent() {} }),
      async sendMsgAsync(_, method, body) {
        let rows;
        if (method === 'GetAll') rows = ids.map(gid => ({ gid }));
        else {
          assert.equal(method, 'GetGameFriends');
          const page = types.GetGameFriendsRequest.decode(body).gids.map(String);
          pages.push(...page);
          rows = page.map(gid => ({ gid, big_farm_status: Number(gid) >= 11487 ? { help_count: 1 } : {} }));
        }
        return { body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({ game_friends: rows })).finish() };
      } },
  });
  const { friends } = await get(false, true);
  assert.deepEqual(pages, ids);
  assert.equal(friends.length, 500);
  assert.equal(friends.filter(row => row.ranchSummary.canSteal === false).length, 500);
  assert.equal(friends.filter(row => row.ranchSummary.canHelp === false).length, 487);
  assert.equal(friends.filter(row => row.ranchSummary.canHelp === true).length, 13);
});
test('QQ ranch refresh reads every GID in scene 2, resumes a failed batch and replaces stale status', async () => {
  const ids = Array.from({length: 149}, (_, index) => String(9007199254740993n + BigInt(index)));
  let scope = 'first';
  let scene = 1;
  let failed = false;
  let steal = true;
  let leases = 0;
  const calls = [];
  const failAt = ids[70];
  const types = proto.types;
  const network = {
    getUserState: () => ({gid: 42}),
    async withRanchScene(fn) {
      assert.equal(scene, 1); scene = 2; leases++;
      try { return await fn({ assertCurrent: () => assert.equal(scene, 2) }); } finally { scene = 1; }
    },
    async sendMsgAsync(service, method, body) {
      assert.equal(service, 'gamepb.friendpb.FriendService'); assert.equal(scene, 2);
      const request = (method === 'GetAll' ? types.GetAllFriendsRequest : types.GetGameFriendsRequest).decode(body);
      assert.equal(request.global_scene_id, 2);
      const idsInRequest = (request.gids || []).map(String);
      calls.push([method, idsInRequest]);
      if (!failed && idsInRequest[0] === failAt) { failed = true; throw new Error('interrupted'); }
      const rows = method === 'GetAll' ? [{gid: ids.at(-1)}, {gid: '42'}] : idsInRequest.map(gid => ({
        gid, name: `好友${ids.indexOf(gid)}`,
        ...(gid !== ids[10] && { big_farm_status: {steal_lot_count: Number(steal && [0,55,148].includes(ids.indexOf(gid))),
          help_count: Number([4,7,88,91,130].includes(ids.indexOf(gid))) } }),
      }));
      return {body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({game_friends: rows})).finish()};
    },
  };
  const get = createRanchFriendRoster({network, types, platform: () => 'qq',
    origin: () => scope, knownFriends: () => ids.slice(0,-1).map(gid => ({gid})) });
  await assert.rejects(get(false,true), /interrupted/);
  const roster = await get(false,true);
  const rows = roster.friends;
  assert.equal(scene,1); assert.ok(leases >= 2);
  assert.equal(rows.length, 149); assert.equal(rows.filter(row => row.ranchSummary?.canSteal).length, 3);
  assert.equal(rows.filter(row => row.ranchSummary?.canHelp).length, 5);
  assert.equal(rows.find(row => row.gid === ids[10]).ranchSummary, undefined);
  assert.equal(rows.find(row => row.gid === ids[6]).ranchSummary.canHelp, false);
  assert.equal(calls.filter(([method]) => method === 'GetAll').length, 1);
  assert.ok(calls.every(([, batch]) => batch.length <= 35));
  assert.equal(calls.filter(([, batch]) => batch[0] === failAt).length, 2);
  assert.equal(roster.knownOnly, true);
  steal = false; assert.equal(await get(), roster);
  const refreshed = await Promise.all([get(false,true), get(false,true)]);
  assert.equal(refreshed[0],refreshed[1]); assert.equal(refreshed[0].friends.filter(row => row.ranchSummary?.canSteal).length, 0);
  scope = 'second'; assert.notEqual(await get(true),refreshed[0]);
});
test('WeChat obtains a fresh full roster in the ranch scene without per-friend reads', async () => {
  const {types} = proto;
  const get = createRanchFriendRoster({types, platform: () => 'wx', origin: () => 'wx', knownFriends: () => [],
    network: {getUserState: () => ({gid: '10'}), withRanchScene: fn => fn({assertCurrent() {}}),
      async sendMsgAsync(_, method, body) {
        assert.equal(method, 'GetAll'); assert.equal(types.GetAllFriendsRequest.decode(body).global_scene_id, 2);
        return {body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({game_friends: [
          {gid:'10'}, {gid:'22', name:'小小农夫',level:1}, {gid:'33',big_farm_status:{can_help:true}}, {gid:'44'},
        ]})).finish()};
      }}});
  const { friends: rows, knownOnly } = await get(false,true);
  assert.equal(knownOnly,false);
  assert.deepEqual(rows.map(row => row.gid), ['33','44']);
  assert.equal(rows[0].ranchSummary.canHelp,true); assert.equal(rows[1].ranchSummary,undefined);
});
test('QQ still checks authorized known friends when full enumeration is unavailable', async () => {
  const {types} = proto;
  const methods = [];
  const get = createRanchFriendRoster({types, platform: () => 'qq', origin: () => 'qq', knownFriends: () => [{gid:'73'}],
    network: {getUserState: () => ({gid:'1'}), withRanchScene: fn => fn({assertCurrent() {}}),
      async sendMsgAsync(_, method, body) {
        methods.push(method);
        if (method === 'GetAll') throw Object.assign(new Error('服务端未提供完整好友列表'), {isServerBusinessError: true});
        assert.deepEqual(types.GetGameFriendsRequest.decode(body).gids.map(String), ['73']);
        return {body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({game_friends: [
          {gid:'73',big_farm_status:{can_steal:true}},
        ]})).finish()};
      }}});
  const roster = await get(false,true);
  assert.equal(roster.knownOnly,true); assert.equal(roster.friends[0].ranchSummary.canSteal,true);
  assert.deepEqual(methods,['GetAll','GetGameFriends']);
});

test('500 ranch friends advance one slice per turn, keep the denied page past 90s and expire only the old hints', async () => {
  let now = 100000;
  const ids = Array.from({length: 500}, (_, i) => String(10000 + i));
  const { types } = proto;
  const attempts = []; const seen = []; const reports = [];
  let refused = false; let enumerations = 0; let connected = true;
  const origin = () => {
    if (!connected) throw Object.assign(new Error('offline'), { code: 'RANCH_OFFLINE' });
    return 'fixture';
  };
  const get = createRanchFriendRoster({ types, platform: () => 'qq', origin, knownFriends: () => [],
    now: () => now, onRead: progress => reports.push(progress),
    network: { getUserState: () => ({gid: '1'}), withRanchScene: fn => fn({assertCurrent() {}}),
      async sendMsgAsync(_, method, body) {
        let rows;
        if (method === 'GetAll') { enumerations++; rows = ids.map(gid => ({gid})); }
        else {
          assert.equal(method, 'GetGameFriends');
          const batch = types.GetGameFriendsRequest.decode(body).gids.map(String);
          attempts.push(batch[0]);
          if (!refused && batch[0] === ids[140]) {
            refused = true;
            throw Object.assign(new Error('quota'), { isGovernedRejection: true, governedRetryAt: now + 60001 });
          }
          seen.push(...batch);
          rows = batch.map(gid => ({ gid, big_farm_status: { can_steal: true, can_help: gid === ids.at(-1) } }));
        }
        return { body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({game_friends: rows})).finish() };
      } },
  });
  const first = await get(false, false, true);
  assert.equal(first.partial, true);
  assert.equal(reports[0].checked, 105);
  assert.equal(first.friends.at(-1).ranchSummary, undefined);
  connected = false;
  assert.equal(get.nextPageAt(), 0, 'the status panel can read a disconnected clock during a partial scan');
  connected = true;
  now = get.nextPageAt();
  await assert.rejects(get(false, false, true), /quota/);
  const count = attempts.length;
  now += 100;
  await get(false, false, true);
  assert.equal(attempts.length, count);
  now += 95000;
  const tail = await get(false, true);
  assert.equal(enumerations, 1);
  assert.deepEqual(attempts.slice(4, 6), [ids[140], ids[140]]);
  assert.deepEqual(seen, ids);
  assert.equal(tail.friends[0].ranchSummary, undefined);
  assert.equal(tail.friends[0].scannedRanchSummary.canSteal, true);
  assert.equal(tail.friends.at(-1).ranchSummary.canHelp, true);
  assert.equal(reports.at(-1).checked, 500);
  now += 90001;
  await get(false, false, true);
  assert.equal(enumerations, 2, 'a completed roster still expires at 90 seconds');
});

test('a manual refresh joining an automatic slice returns the full QQ list once, including via SyncAll', async () => {
  const {types} = proto;
  const ids = Array.from({length: 180}, (_, i) => String(22000 + i));
  let release; let enumerations = 0; let syncs = 0;
  const batches = [];
  const waiting = new Promise(resolve => { release = resolve; });
  const get = createRanchFriendRoster({ types, platform: () => 'qq', origin: () => 'fixture', knownFriends: () => [],
    network: { getUserState: () => ({gid: '1'}), withRanchScene: fn => fn({assertCurrent() {}}),
      async sendMsgAsync(_, method, body) {
        let rows = []; let reply = types.GetAllFriendsReply;
        if (method === 'GetAll') { enumerations++; await waiting; }
        else if (method === 'SyncAll') {
          assert.equal(types.SyncAllFriendsRequest.decode(body).global_scene_id, 2);
          syncs++; rows = ids.map(gid => ({gid})); reply = types.SyncAllFriendsReply;
        } else {
          const batch = types.GetGameFriendsRequest.decode(body).gids.map(String);
          batches.push(...batch);
          rows = batch.map(gid => ({ gid, big_farm_status: { can_help: gid === ids.at(-1) } }));
        }
        return { body: reply.encode(reply.fromObject({game_friends: rows})).finish() };
      } },
  });
  const auto = get(false, false, true);
  const manual = get(false, true);
  const alsoManual = get(false, true);
  release();
  assert.ok((await auto).partial);
  const full = await manual;
  assert.equal(full, await alsoManual);
  assert.equal(full.partial, undefined);
  assert.equal(full.friends.at(-1).ranchSummary.canHelp, true);
  assert.deepEqual(batches, ids);
  assert.deepEqual([enumerations, syncs], [1, 1]);
});

test('牧场缓存和进行中的查询只移除已确认删除的好友，新查询仍允许重新加入', async () => {
  const { types } = proto;
  let release;
  let reads = 0;
  const get = createRanchFriendRoster({ types, platform: () => 'wx', origin: () => 'account', knownFriends: () => [],
    network: { getUserState: () => ({ gid: '1' }), withRanchScene: fn => fn({ assertCurrent() {} }),
      async sendMsgAsync() {
        if (++reads === 2) await new Promise(resolve => { release = resolve; });
        return { body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({
          game_friends: [{ gid: '11' }, { gid: '22' }, { gid: '33' }],
        })).finish() };
      } },
  });
  const ids = roster => roster.friends.map(row => row.gid);
  const first = await get();
  const pending = get(false, true);
  get.remove(22);
  release();
  assert.deepEqual(ids(first), ['11', '22', '33']);
  assert.deepEqual(ids(await pending), ['11', '33']);
  get.remove('11');
  assert.deepEqual(ids(await get(true)), ['33']);
  assert.equal(reads, 2);
  assert.deepEqual(ids(await get(false, true)), ['11', '22', '33']);
});

for (const size of [300, 500]) {
  test(`牧场独立读取 ${size} 人完整摘要，清理和采摘共用一次名单，不再逐批重读`, async () => {
    const ids = Array.from({ length: size }, (_, index) => String(20000 + index));
    const { types } = proto;
    const calls = [];
    const reports = [];
    const get = createRanchFriendRoster({ types, platform: () => 'qq', origin: () => 'session', knownFriends: () => [],
      onRead: r => reports.push(r),
      network: { getUserState: () => ({ gid: '7' }), withRanchScene: fn => fn({ assertCurrent() {} }),
        async sendMsgAsync(_, method, body) {
          calls.push(method);
          const request = (method === 'GetAll' ? types.GetAllFriendsRequest : types.GetGameFriendsRequest).decode(body);
          assert.equal(request.global_scene_id, 2);
          const rows = (request.gids?.map(String) || ids).map(gid => ({ gid,
            big_farm_status: gid === ids.at(-1) ? { steal_lot_count: 1 } : gid === ids.at(-2) ? { help_count: 3 } : {} }));
          return { body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({ game_friends: rows })).finish() };
        } },
    });
    const [steal, help] = await Promise.all([get(false, false, true), get(false, false, true)]);
    assert.equal(steal, help);
    assert.deepEqual(calls, ['GetAll']);
    assert.equal(get.nextPageAt(), 0);
    assert.equal(steal.friends.length, size);
    assert.equal(steal.friends.at(-1).ranchSummary.canSteal, true);
    assert.equal(help.friends.at(-2).ranchSummary.canHelp, true);
    assert.deepEqual(reports, [{ checked: size, total: size, canSteal: 1, canHelp: 1, complete: true }]);
  });
}

test('500 人中只补查缺少牧场摘要的好友，保留分页进度和大整数身份', async () => {
  const ids = Array.from({ length: 500 }, (_, i) => String(9007199254741120n + BigInt(i)));
  const gaps = ids.filter((_, index) => index % 4 === 1);
  const calls = [];
  const reports = [];
  const { types } = proto;
  let now = 1800000000000;
  const get = createRanchFriendRoster({ types, platform: () => 'qq', origin: () => 'session', now: () => now,
    knownFriends: () => ids.map(gid => ({ gid })), onRead: r => reports.push(r),
    network: { getUserState: () => ({ gid: '7' }), withRanchScene: fn => fn({ assertCurrent() {} }),
      async sendMsgAsync(_, method, body) {
        const page = method === 'GetGameFriends' ? types.GetGameFriendsRequest.decode(body).gids.map(String) : null;
        if (page) calls.push(page);
        const rows = (page || ids).map(gid => ({ gid, ...(page || !gaps.includes(gid)
          ? { big_farm_status: { can_steal: gid === gaps.at(-1) || gid === ids[0] } } : {}) }));
        return { body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({ game_friends: rows })).finish() };
      } },
  });
  const first = await get(false, false, true);
  assert.equal(first.partial, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(reports[0], { checked: 480, total: 500, canSteal: 1, canHelp: 0, complete: false });
  now = get.nextPageAt();
  const full = await get(false, false, true);
  assert.deepEqual(calls.flat(), gaps);
  assert.equal(full.friends.filter(row => row.ranchSummary?.canSteal).length, 2);
  assert.deepEqual(reports[1], { checked: 500, total: 500, canSteal: 2, canHelp: 0, complete: true });
});

test('补查分页完成但只返回部分牧场摘要时，名单覆盖率只计实际摘要', async () => {
  const { types } = proto;
  const reports = [];
  const pages = [];
  let leases = 0;
  const get = createRanchFriendRoster({ types, platform: () => 'qq', origin: () => 'session',
    knownFriends: () => [{ gid: '72', big_farm_status: { can_steal: true } }],
    onRead: row => reports.push(row),
    network: { getUserState: () => ({ gid: '7' }),
      withRanchScene(fn) { leases++; return fn({ assertCurrent() {} }); },
      async sendMsgAsync(_, method, body) {
        const page = method === 'GetGameFriends';
        if (page) pages.push(types.GetGameFriendsRequest.decode(body).gids.map(String));
        const rows = page ? [{ gid: '71', big_farm_status: {} }] : [{ gid: '71' }, { gid: '72' }];
        const reply = types.GetAllFriendsReply;
        return { body: reply.encode(reply.fromObject({ game_friends: rows })).finish() };
      } },
  });
  const roster = await get();
  assert.equal(reports[0].checked, 1);
  assert.deepEqual(reports, [{ checked: 1, total: 2, canSteal: 0, canHelp: 0, complete: false, pagesComplete: true }]);
  assert.deepEqual(pages, [['72', '71']]);
  assert.equal(roster.partial, undefined);
  assert.equal(roster.friends.find(row => row.gid === '71').ranchSummary.canSteal, false);
  assert.equal(roster.friends.find(row => row.gid === '72').ranchSummary, undefined);
  assert.equal(get.nextPageAt(), 0);
  assert.equal(await get(), roster);
  assert.equal(leases, 1);
});

test('500 人没有初始摘要时沿用真实场景和每分钟额度，保留第 491 人断点', async t => {
  const governor = require('../src/services/request-governor');
  const { createGameSceneCoordinator } = require('../src/runtime/game-scene-coordinator');
  governor.resetForTest();
  t.after(() => governor.resetForTest());
  governor.configurePolicy({ enabled: true, total60s: 80, method60s: 30, friend60s: 80 });
  governor.setRosterSize(500);
  let now = 1800000000000;
  const ids = Array.from({ length: 500 }, (_, i) => String(41000 + i));
  const { types } = proto;
  const queried = [];
  let switches = 0;
  const profile = () => governor.getRequestProfile(now);
  const scene = createGameSceneCoordinator({
    now: () => now, identity: () => ({ key: 'qq', connected: true, level: 30, revision: 1 }), profile,
    encodeScene: id => id, decodeScene: id => ({ global_scene_id: id, farm_scene_ext_data: [1], big_farm_scene_ext_data: [2] }),
    async send(service, method, body) {
      const lane = governor.getRosterReadLane(service, method, body);
      const options = { friend: !!lane, rosterLane: lane };
      assert.equal(governor.checkRequest(service, method, now, options).allowed, true, method);
      governor.recordSent(service, method, true, now, options);
      if (method === 'PlayerSceneLogin') { switches++; return { body }; }
      const page = method === 'GetAll' ? null : types.GetGameFriendsRequest.decode(body).gids.map(String);
      if (page) queried.push(...page);
      const rows = (page || ids).map(gid => ({ gid, ...(page && { big_farm_status: { can_steal: gid === ids.at(-1) } }) }));
      return { body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({ game_friends: rows })).finish() };
    },
  });
  const get = createRanchFriendRoster({ types, platform: () => 'qq', origin: () => 'qq', now: () => now,
    knownFriends: () => [], network: { getUserState: () => ({ gid: 7 }), getRequestProfile: profile,
      withRanchScene: scene.run, sendMsgAsync: scene.send } });
  const started = now;
  for (const checked of [105, 210, 315, 420, 490]) {
    const page = await get(false, false, true);
    assert.equal(page.partial, true);
    assert.deepEqual(queried, ids.slice(0, checked));
    assert.equal(scene.snapshot().scene, 1);
    if (checked < 490) now = get.nextPageAt();
  }
  assert.equal(queried.length, 490);
  assert.equal(profile().rosterReads.ranch.count, 15);
  assert.equal(get.nextPageAt(), started + 60001);
  now = get.nextPageAt() - 1;
  await get(false, false, true);
  assert.equal(switches, 10);
  now++;
  const completed = await get(false, false, true);
  assert.equal(completed.partial, undefined);
  assert.equal(completed.friends.at(-1).ranchSummary.canSteal, true);
  assert.deepEqual(queried, ids);
  assert.equal(switches, 12);
  assert.equal(profile().droppedTotal, 0);
});

test('单次名单额度的 QQ 兼容入口可以从 SyncAll 继续，不会无限重发 GetAll', async () => {
  const { types } = proto;
  const methods = [];
  let now = 1800000000000;
  let until = 0;
  const get = createRanchFriendRoster({ types, platform: () => 'qq', origin: () => 'qq', now: () => now,
    knownFriends: () => [], network: { getUserState: () => ({ gid: 7 }),
      getRequestProfile: () => ({ enabled: true, rosterReads: { ranch: { limit: 1, count: Number(until > now), pending: 0, retryAt: until } } }),
      withRanchScene: fn => fn({ assertCurrent() {} }),
      async sendMsgAsync(_, method) {
        methods.push(method);
        until = now + 60001;
        const type = method === 'GetAll' ? types.GetAllFriendsReply : types.SyncAllFriendsReply;
        const rows = method === 'GetAll' ? [] : [{ gid: '55', big_farm_status: { can_help: true } }];
        return { body: type.encode(type.fromObject({ game_friends: rows })).finish() };
      } } });
  await assert.rejects(get(false, false, true), { governedReason: 'budget_method' });
  assert.equal(get.nextPageAt(), until);
  now = until;
  const full = await get(false, false, true);
  assert.equal(full.friends[0].ranchSummary.canHelp, true);
  assert.deepEqual(methods, ['GetAll', 'SyncAll']);
});
