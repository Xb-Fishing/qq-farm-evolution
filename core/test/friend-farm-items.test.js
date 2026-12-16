'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'friend-items-'));
process.env.FARM_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { createFriendItems } = require('../src/services/friend-farm-items');
const proto = require('../src/utils/proto');
test.before(() => proto.loadProto());

function setup(t) {
  const dir = fs.mkdtempSync(path.join(root, 'fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = { count: 3, calls: [], writes: [], blocked: false, quiet: false, now: 86400000, socket: {} };
  f.open = () => createFriendItems({ dir, now: () => f.now,
    ownership: () => {
      const account = f.account || 'a';
      const connection = f.socket;
      return { account, connection, valid: () => account === (f.account || 'a') && connection === f.socket };
    },
    permission: () => ({ quiet: f.quiet, allows: gid => !f.blocked && gid !== '9' }),
    rpc: async (method, data) => {
      f.calls.push(method);
      if (method === 'Friends') {
        await f.onFriends?.();
        return [{ gid: 9 }, { gid: 15, name: '好友' }, { gid: f.secondGid || 16, name: '另一位' }];
      }
      if (method === 'Bag') return { item_bag: { items: f.items || [6011, 6012].map(id => ({ id, count: f.count, uid: '9007199254740993' })) } };
      assert.equal(method, 'Use');
      const { UseRequest } = proto.types;
      const decoded = UseRequest.decode(UseRequest.encode(UseRequest.create(data)).finish());
      f.writes.push(decoded);
      if (f.error) throw f.error;
      const { UseReply } = proto.types;
      const reply = f.receipt ? f.receipt(decoded) : { used_items: [decoded.item] };
      return UseReply.decode(UseReply.encode(UseReply.create(reply)).finish());
    } });
  f.api = f.open();
  f.request = async (itemId = 6011, index = 0) => {
    const panel = await f.api.panel();
    const options = panel.items.filter(item => item.id === itemId);
    assert.equal(options.length, 1, '当前面板应提供唯一的指定道具选项');
    assert.ok(panel.friends[index]?.key, '当前面板应提供已授权好友的选择凭据');
    return { revision: panel.revision, peer: panel.friends[index].key, itemId: options[0].id, confirm: true };
  };
  f.enable = async (itemId = 6012, index = 0, limit = 1) => {
    const { revision, peer } = await f.request(itemId, index);
    return f.api.configure({ revision, confirm: true, policy: { enabled: true, itemId, peer, reserve: 1, limit } });
  };
  return f;
}

test('no background reads by default, exact recipient and stack on both item types, no stale replay', async t => {
  const f = setup(t);
  await f.api.tick(() => true);
  assert.deepEqual(f.calls, []);
  for (const [id, index] of [[6011, 0], [6012, 1]]) {
    const request = await f.request(id, index);
    assert.match((await f.api.manual(request)).message, /已使用/);
    const { item, target } = f.writes[index];
    assert.equal(String(item.uid), '9007199254740993');
    assert.equal(Number(item.id), id);
    assert.equal(Number(item.count), 1);
    assert.equal(Number(target.host_gid), 15 + index);
    assert.deepEqual(target.land_ids, []);
    await assert.rejects(f.api.manual(request), /刷新/);
  }
  assert.equal(f.writes.length, 2);
});

test('manual and automatic orders enforce permissions, account, whitelist and consent', async t => {
  const f = setup(t);
  const req = await f.request();
  const policy = { enabled: true, peer: req.peer, itemId: 6011, reserve: 1, limit: 1 };
  await assert.rejects(f.api.configure({ policy, revision: req.revision }), /确认/);
  await assert.rejects(f.api.manual({ ...req, itemId: 40064 }), /确认/);
  await assert.rejects(f.api.manual({ ...req, peer: '9' }), /不可用/);
  f.quiet = true;
  await assert.rejects(f.api.manual(req), /静默/);
  f.quiet = false;
  f.blocked = true;
  await assert.rejects(f.api.manual(req), /不可用/);
  f.socket = {};
  await assert.rejects(f.api.manual(req), /刷新/);
  assert.equal(f.writes.length, 0);
});

test('auto consumption honors retention and day limit across restarts, no use on save', async t => {
  const f = setup(t);
  await f.enable();
  assert.equal(f.writes.length, 0);
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 1);
  assert.equal(Number(f.writes[0].item.id), 6012);
  f.now += 5 * 3600000;
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 1);
  f.now += 86400000;
  f.count = 1;
  await assert.rejects(f.open().tick(() => true), /保留/);
  await assert.rejects(f.api.manual(await f.request()), /保留/);
  f.count = 2;
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 2);
});

test('unknown outcome holds through restart, release only on stock decrease', async t => {
  const f = setup(t);
  f.error = new Error('lost response');
  await f.api.manual(await f.request());
  assert.equal((await f.open().panel()).pending, true);
  await f.open().manual(await f.request());
  assert.equal(f.writes.length, 1);
  f.count--;
  assert.equal((await f.open().panel()).pending, false);
});

test('fireworks use the audited farm-only request with exact recipient and usable batch', async t => {
  const f = setup(t);
  const uid = '9007199254740995';
  const gid = '9007199254740997';
  f.secondGid = gid;
  f.items = [
    { id: 6001, uid: '81', count: 8, is_locked: true },
    { id: 6001, uid: '82', count: 9, expire_time: f.now / 1000 },
    { id: 6001, uid: ['83'], count: 9 },
    { id: 6001, uid: '84', count: 9, expire_time: 'broken' },
    { id: 6001, uid, count: '9007199254740994' },
    { id: 6002, uid: '85', count: 2 },
  ];
  const panel = await f.api.panel();
  assert.deepEqual(panel.items.filter(item => item.id < 6011).map(({ id, name, count, intervalHours }) => [id, name, count, intervalHours]), [
    [6001, '烟花·玉兔望月', '9007199254740994', 1],
    [6002, '烟花·花好月圆', 2, 1],
  ]);
  const request = await f.request(6001, 1);
  const [first, duplicate] = await Promise.allSettled([f.api.manual(request), f.open().manual(request)]);
  assert.equal(first.status, 'fulfilled');
  assert.match(first.value.message, /已放置烟花·玉兔望月/);
  assert.equal(duplicate.status, 'rejected');
  assert.equal(f.writes.length, 1);
  await f.enable(6002, 1, 2);
  f.now += 3_599_999;
  await f.api.tick(() => true);
  assert.equal(f.writes.length, 1);
  f.now++;
  await f.open().tick(() => true);
  assert.deepEqual(f.writes.map(({ item, target }) => [
    String(item.id), String(item.uid), String(item.count), String(target.host_gid),
    String(target.use_config_id), target.land_ids,
  ]), [
    ['6001', uid, '1', gid, '0', []],
    ['6002', '85', '1', gid, '0', []],
  ]);
  assert.equal((await f.api.panel()).spent, 1);
  f.now += 3_600_000;
  f.items[4] = { ...f.items[4], count: 1 };
  f.items[5].count = 1;
  await assert.rejects(f.open().tick(() => true), /保留/);
  f.items[5].count = 2;
  await f.open().tick(() => true);
  f.now += 3_600_000;
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 3);
});

test('firework inventory requires a unique positive batch and a one-item debit to settle an uncertain placement', async t => {
  const f = setup(t);
  const batch = { id: 6002, count: 4, uid: '73' };
  f.items = [{ id: 6002, count: 1 }, { ...batch, uid: '0' }, { ...batch, uid: ['1'] }, batch, { ...batch }];
  await assert.rejects(f.api.manual(await f.request(6002)), /库存/);
  assert.equal(f.writes.length, 0);
  f.items = [batch];
  f.receipt = () => ({ used_items: [] });
  assert.match((await f.api.manual(await f.request(6002))).message, /待核对/);
  f.items = [{ ...batch, count: 2 }];
  assert.equal((await f.open().panel()).pending, true);
  assert.equal(f.writes.length, 1);
});

test('manual and scheduled fireworks choose the soonest usable expiry after checking the friend', async t => {
  const f = setup(t);
  const now = f.now / 1000;
  const item = { id: 6002, count: 2 };
  f.items = [
    { ...item, uid: '10' },
    { ...item, uid: '11', expire_time: now + 8000 },
    { ...item, uid: '12', expire_time: now + 4000 },
    { ...item, uid: '13', expire_time: now + 60 },
    { ...item, uid: '14', expire_time: now + 100, locked: true },
    { ...item, uid: '15', expire_time: now + 120, count: 0 },
  ];
  const request = await f.request(6002);
  f.onFriends = () => { f.now += 61000; };
  await f.api.manual(request);
  assert.deepEqual(f.writes.map(row => String(row.item.uid)), ['12']);
  f.onFriends = undefined;
  await f.enable(6002);
  f.now += 4000000;
  await f.open().tick(() => true);
  assert.deepEqual(f.writes.map(row => String(row.item.uid)), ['12', '11']);
  assert.equal((await f.api.panel()).spent, 1);
});

test('a mismatched firework receipt cannot reconcile from locked, expired, incomplete or unrelated batches', async t => {
  const f = setup(t);
  const batch = { id: 6001, uid: '61', count: 3, expire_time: f.now / 1000 + 60 };
  const other = { id: 6001, uid: '62', count: 2 };
  f.items = [batch, other];
  f.receipt = ({ item }) => ({ used_items: [{ id: item.id, uid: '62', count: 1 }] });
  const result = await f.api.manual(await f.request(6001));
  assert.match(result.message, /待核对/);
  for (const observation of [
    [{ ...batch, count: 2, is_locked: true }, other],
    [{ ...batch, count: 2, expire_time: f.now / 1000 }, other],
    [{ ...batch, count: undefined }, other],
    [{ ...batch, uid: undefined, count: 2 }, other],
    [other],
    [batch, { ...other, count: 1 }],
  ]) {
    f.items = observation;
    assert.equal((await f.open().panel()).pending, true);
  }
  await f.open().manual(await f.request(6001));
  assert.equal(f.writes.length, 1);
  f.items = [{ ...batch, count: 2 }, other];
  assert.equal((await f.open().panel()).pending, false);
});

test('firework releases only a proven local queue rejection and holds conflicting errors', async t => {
  const { encode, decode } = require('../src/runtime/session-codec');
  const f = setup(t);
  f.items = [{ id: 6002, uid: '71', count: 2 }];
  await f.enable(6002);
  f.error = decode(encode(Object.assign(new Error('synthetic queue'), { isLocalRequestRejection: true })));
  assert.match((await f.api.tick(() => true)).message, /未发送/);
  assert.equal((await f.open().panel()).spent, 0);
  f.now += 3_600_000;
  f.error = { isGovernedRejection: true, governedReason: 'budget_total', outcome: 'unknown' };
  assert.match((await f.open().tick(() => true)).message, /待核对/);
  assert.equal((await f.open().panel()).pending, true);
  assert.equal((await f.open().panel()).spent, 1);
});

test('firework rejections and confirmed non-sends release the claim, and revocation or switch sends nothing', async t => {
  const f = setup(t);
  f.items = [{ id: 6002, uid: '71', count: 2 }];
  await f.enable(6002);
  f.error = Object.assign(new Error('rejected'), { isServerBusinessError: true, serverErrorCode: 42 });
  assert.match((await f.api.tick(() => true)).message, /拒绝.*42/);
  assert.equal((await f.open().panel()).spent, 0);
  assert.equal((await f.open().panel()).pending, false);
  f.now += 3_600_000;
  f.error = Object.assign(new Error('not sent'), { isLocalRequestRejection: true, outcome: 'not_sent' });
  assert.match((await f.open().tick(() => true)).message, /未发送/);
  assert.equal((await f.open().panel()).spent, 0);
  assert.equal((await f.open().panel()).pending, false);
  f.error = null;
  f.now += 3_600_000;
  f.onFriends = () => { f.blocked = true; };
  await assert.rejects(f.open().tick(() => true), /不可用/);
  f.onFriends = () => { f.account = 'b'; };
  await assert.rejects(f.open().tick(() => true), /账号连接/);
  f.onFriends = null;
  assert.equal((await f.open().panel()).policy.enabled, false);
  assert.equal(f.writes.length, 2);
});

test('automatic unknown firework outcome reserves quota and blocks replay on a new day and connection', async t => {
  const f = setup(t);
  f.items = [{ id: 6002, uid: '72', count: 3 }];
  await f.enable(6002);
  f.receipt = ({ item }) => ({ used_items: [{ id: item.id, count: 1 }] });
  assert.match((await f.api.tick(() => true)).message, /待核对/);
  assert.equal((await f.open().panel()).spent, 1);
  f.socket = {};
  f.now += 86_400_000;
  f.items[0].is_locked = true;
  const restarted = f.open();
  assert.match((await restarted.tick(() => true)).message, /待核对/);
  assert.equal((await restarted.panel()).pending, true);
  assert.equal(f.writes.length, 1);
});
