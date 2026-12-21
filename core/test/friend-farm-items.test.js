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
  const f = { count: 3, calls: [], checks: [], writes: [], blocked: false, quiet: false, now: 86400000, socket: {} };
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
      if (method === 'CheckIntimacyWeeklyLimit') {
        const { CheckIntimacyWeeklyLimitRequest: request, CheckIntimacyWeeklyLimitReply: reply } = proto.types;
        const query = request.decode(request.encode(request.create(data)).finish());
        f.checks.push([String(query.gid), Number(query.item_id)]);
        const start = Math.floor((f.now / 1000 - 1) / 604800) * 604800 + 1;
        const quota = { remaining: 100, period_start: start, period_end: start + 604800 };
        if (f.onWeekly) return f.onWeekly(quota, reply);
        return reply.decode(reply.encode(reply.create(quota)).finish());
      }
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

test('周额度耗尽时四种道具均不写入，省略零值时也保留库存和每日次数，重启跨周后读取新额度', async t => {
  for (const id of [6001, 6002, 6011, 6012]) {
    const f = setup(t);
    f.items = [{ id, uid: '9007199254740993', count: 3 }];
    f.secondGid = '9007199254740997';
    await f.enable(id, 1, 2);
    const end = 604801000;
    f.onWeekly = (period, reply) => {
      const current = { ...period, remaining: 0 };
      if (id % 2) delete current.remaining;
      return reply.decode(reply.encode(reply.create(current)).finish());
    };
    assert.match((await f.api.tick(() => true)).message, /亲密度已达上限/);
    assert.deepEqual(f.checks, [[f.secondGid, id]]);
    assert.equal(f.writes.length, 0);
    const snapshot = await f.open().panel();
    assert.equal(snapshot.spent, 0);
    assert.equal(snapshot.pending, false);
    assert.deepEqual(snapshot.weekly, { state: 'reached', remaining: 0, resetsAt: end });
    assert.equal(snapshot.items.find(row => row.id === id).count, 3);
    const n = f.calls.length;
    f.now = end - 1;
    await f.open().tick(() => true);
    assert.equal(f.calls.length, n);
    f.now++;
    f.onWeekly = period => ({ ...period, remaining: '1' });
    await f.open().tick(() => true);
    assert.equal(f.writes.length, 1);
    assert.equal(String(f.writes[0].target.host_gid), f.secondGid);
    assert.equal(Number(f.writes[0].item.id), id);
    assert.equal((await f.api.panel()).spent, 1);
  }
});

test('游戏仅下发本周结束时间和明确余额时，四种互动道具都按北京时间复核后使用', async t => {
  const end = Date.parse('2025-01-06T00:00:00+08:00') / 1000;
  for (const id of [6001, 6002, 6011, 6012]) {
    const f = setup(t);
    f.items = [{ id, uid: '9007199254740993', count: 3 }];
    f.now = (end - 604800) * 1000;
    await f.enable(id);
    f.onWeekly = (_, type) => type.decode(type.encode({ remaining: 73, period_end: end }).finish());
    const panel = await f.open().panel();
    assert.deepEqual(panel.weekly, { state: 'available', remaining: 73, resetsAt: end * 1000 });
    assert.equal(panel.spent, 0);
    assert.equal(f.writes.length, 0);
    f.now = end * 1000 - 1;
    await f.api.tick(() => true);
    assert.deepEqual(f.checks, [['15', id], ['15', id]]);
    assert.equal(f.writes.length, 1);
    assert.equal(Number(f.writes[0].item.id), id);
    assert.equal(String(f.writes[0].target.host_gid), '15');
  }
});

test('不完整周期的边界、余额和显式起点不能猜测，失败时不扣道具或每日次数', async t => {
  const end = Date.parse('2025-01-06T00:00:00+08:00') / 1000;
  const f = setup(t);
  f.now = (end - 3600) * 1000;
  await f.enable(6011);
  for (const value of [{ period_end: end }, { remaining: 1 }, { remaining: null, period_end: end },
    { remaining: -1, period_end: end }, { remaining: 1, period_start: 0, period_end: end },
    { remaining: 1, period_start: end - 86400, period_end: end },
    ...[-604800, -86400, -1, 1, 28800, 604800].map(offset => ({ remaining: 1, period_end: end + offset }))]) {
    f.onWeekly = () => value;
    await f.open().tick(() => true);
    const panel = await f.api.panel();
    assert.deepEqual(panel.weekly, { state: 'unavailable' });
    assert.equal(panel.spent, 0);
    assert.equal(panel.pending, false);
    assert.equal(f.writes.length, 0);
  }
  f.onWeekly = () => {
    f.now = end * 1000;
    return { remaining: 2, period_end: end };
  };
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 0);
  f.onWeekly = () => ({ remaining: 2, period_end: end + 604800 });
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 1);
});

test('精简周回包明确为零时跨重启暂停，新周先读再执行', async t => {
  const end = Date.parse('2025-01-06T00:00:00+08:00') / 1000;
  const f = setup(t);
  f.now = (end - 60) * 1000;
  await f.enable(6011);
  f.onWeekly = (_, type) => type.decode(type.encode({ remaining: 0, period_end: end }).finish());
  assert.match((await f.api.tick(() => true)).message, /已达上限/);
  assert.deepEqual((await f.open().panel()).weekly, { state: 'reached', remaining: 0, resetsAt: end * 1000 });
  assert.equal(f.checks.length, 1);
  assert.equal(f.writes.length, 0);
  f.now = end * 1000;
  f.onWeekly = (_, type) => type.decode(type.encode({ remaining: 1, period_end: end + 604800 }).finish());
  await f.open().tick(() => true);
  assert.equal(f.checks.length, 2);
  assert.equal(f.writes.length, 1);
});

test('亲密度周额度按本次好友和道具重新核对，手动确认仍能使用，换目标不沿用上个好友的暂停', async t => {
  const f = setup(t);
  await f.enable(6011);
  f.onWeekly = period => ({ ...period, remaining: 0 });
  await f.api.tick(() => true);
  const manual = await f.request(6011);
  await f.api.manual(manual);
  assert.equal(f.checks.length, 1);
  assert.equal(f.writes.length, 1);
  assert.equal((await f.open().panel()).spent, 0);
  f.now += 3600000;
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 1);
  await f.enable(6012, 1);
  f.onWeekly = null;
  await f.open().tick(() => true);
  assert.deepEqual(f.checks, [['15', 6011], ['16', 6012]]);
  assert.deepEqual(f.writes.map(row => String(row.target.host_gid)), ['15', '16']);
  f.account = 'b';
  await f.enable(6011);
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 3);
});

test('缺失、跨期、损坏或拒绝的周额度只跳过本次，保留重读能力，绝不从报错猜测已满', async t => {
  const f = setup(t);
  await f.enable(6011);
  for (const bad of [() => undefined, () => ({}), () => ({ remaining: 4 }),
    p => ({ ...p, remaining: -1 }), p => ({ ...p, remaining: null }), p => ({ ...p, remaining: [] }),
    p => ({ ...p, remaining: '9007199254740993' }), p => ({ ...p, period_end: p.period_start }),
    p => ({ ...p, period_start: p.period_end, period_end: p.period_end + 604800 }),
    () => { throw new Error('limit transport timeout'); }]) {
    f.onWeekly = bad;
    const blocked = await f.open().tick(() => true);
    assert.match(blocked.message, /本次未消耗/);
    const snapshot = await f.open().panel();
    assert.deepEqual(snapshot.weekly, { state: 'unavailable' });
    assert.equal(snapshot.spent, 0);
    assert.equal(snapshot.pending, false);
    assert.equal(f.writes.length, 0);
  }
  f.onWeekly = period => { f.now = period.period_end * 1000; return period; };
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 0);
  f.onWeekly = null;
  await f.open().tick(() => true);
  assert.equal(f.writes.length, 1);
});

test('周额度读取中静默、拉黑、停用业务或切号立即拦截，临期库存重新判断', async t => {
  const f = setup(t);
  await f.enable(6011);
  let active = true;
  for (const change of [() => { f.quiet = true; }, () => { f.blocked = true; }, () => { active = false; },
    () => { f.socket = {}; }, () => { f.account = 'b'; throw new Error('closed'); }]) {
    f.onWeekly = period => { change(); return period; };
    await assert.rejects(f.open().tick(() => active), /不可用|账号连接/);
    assert.equal(f.writes.length, 0);
    active = true;
    f.account = 'a';
    f.blocked = false;
    f.quiet = false;
  }
  f.items = [{ id: 6011, uid: '81', count: 5, expire_time: f.now / 1000 + 2 }];
  f.onWeekly = period => { f.now += 2000; return period; };
  await assert.rejects(f.open().tick(() => true), /保留/);
  assert.equal(f.writes.length, 0);
  assert.equal((await f.open().panel()).spent, 0);
});

test('生产读写入口按指定好友和道具查本周剩余，零值不发送 Use，跨周先查再用', async t => {
  const dir = fs.mkdtempSync(path.join(root, 'weekly-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contacts = require('../src/services/friend-land-analyzer');
  const network = require('../src/utils/network');
  const gid = '9007199254740997';
  const connection = {};
  let now = 86400000;
  const api = () => createFriendItems({
    dir, now: () => now, ownership: () => ({ account: 'test', connection, valid: () => true }),
    permission: () => ({ quiet: false, allows: id => id === gid }),
  });
  const events = [];
  t.mock.method(contacts, 'getFriendsList', async () => [{ gid }]);
  t.mock.method(network, 'sendMsgAsync', async (service, method, bytes) => {
    events.push(method);
    const { BagReply, UseRequest, UseReply, CheckIntimacyWeeklyLimitReply: weekly } = proto.types;
    if (method === 'Bag') return { body: BagReply.encode({ item_bag: { items: [{ id: 6011, count: 3, uid: 72 }] } }).finish() };
    if (method === 'CheckIntimacyWeeklyLimit') {
      assert.equal(service, 'gamepb.closefriendpb.CloseFriendService');
      const request = require('protobufjs').Reader.create(bytes);
      assert.equal(request.uint32(), 8);
      assert.equal(String(request.int64()), gid);
      assert.equal(request.uint32(), 16);
      assert.equal(Number(request.int64()), 6011);
      assert.equal(request.pos, request.len);
      const period = now >= 604801000
        ? { period_start: 604801, period_end: 1209601, remaining: 1 }
        : { period_start: 1, period_end: 604801 };
      return { body: weekly.encode(period).finish() };
    }
    assert.equal(method, 'Use');
    const used = UseRequest.decode(bytes);
    assert.equal(String(used.target.host_gid), gid);
    return { body: UseReply.encode({ used_items: [used.item] }).finish() };
  });
  const view = await api().panel();
  const policy = { ...view.policy, enabled: true, peer: view.friends[0].key };
  await api().configure({ policy, confirm: true, revision: view.revision });
  assert.deepEqual(events, ['Bag']);
  events.length = 0;
  assert.match((await api().tick(() => true)).message, /上限/);
  await api().tick(() => true);
  assert.deepEqual(events, ['Bag', 'CheckIntimacyWeeklyLimit']);
  now = 604801000;
  assert.match((await api().tick(() => true)).message, /已使用/);
  assert.deepEqual(events.slice(2), ['Bag', 'CheckIntimacyWeeklyLimit', 'Use']);
});

function bagBatches(items) {
  const { BagReply } = proto.types;
  return BagReply.decode(BagReply.encode({ item_bag: { items } }).finish()).item_bag.items;
}

test('好友道具的零日期保留可用库存，静默时四种道具只读背包，不读取好友或周额度', async t => {
  const f = setup(t);
  const amounts = [33, 9, 10, 7];
  f.quiet = true;
  f.items = bagBatches([6001, 6002, 6011, 6012].map((id, i) =>
    ({ id, count: amounts[i], uid: 70 + i, expire_time: '-62135596800' })));
  const snapshot = await f.api.panel();
  assert.deepEqual(snapshot.items.map(x => x.count), amounts);
  assert.deepEqual(snapshot.items.map(x => x.stock), amounts);
  assert.deepEqual(snapshot.items.map(x => x.undated), amounts);
  assert(snapshot.items.every(x => x.expired === 0 && x.locked === 0 && !x.incomplete));
  assert.deepEqual(f.calls, ['Bag']);
  assert.equal(snapshot.weekly, null);
  assert.equal(f.writes.length, 0);
});

test('无期限、限时、锁定和过期批次分别合计，优先放置临期烟花，保留数只扣可用量', async t => {
  const f = setup(t);
  const now = f.now / 1000;
  const rows = [
    { id: 6002, uid: 31, count: 2, expire_time: '-62135596800' },
    { id: 6002, uid: 32, count: 1, expire_time: now + 90 },
    { id: 6002, uid: 33, count: 2, expire_time: now },
    { id: 6002, uid: 34, count: 9, is_locked: true, expire_time: '-62135596800' },
    { id: 6002, uid: 35, count: 3 },
  ];
  f.items = bagBatches(rows);
  const row = (await f.api.panel()).items.find(x => x.id === 6002);
  assert.deepEqual([row.count, row.stock, row.expired, row.locked, row.undated], [6, 17, 2, 9, 2]);
  assert(!row.incomplete);
  const { revision, peer } = await f.request(6002);
  await f.api.configure({ revision, confirm: true, policy: { enabled: true, itemId: 6002, peer, reserve: 5, limit: 1 } });
  await f.api.tick(() => true);
  assert.deepEqual(f.writes.map(r => String(r.item.uid)), ['32']);
  f.items = bagBatches(rows.filter(r => r.uid !== 32));
  await assert.rejects(f.api.manual(await f.request(6002)), /保留数量/);
  assert.equal(f.writes.length, 1);
});

test('只有精确的背包零日期表示无期限，其他负值、非整数、异常标记与重复批次都不能使用', async t => {
  const f = setup(t);
  f.items = [-1, '-62135596799', '-62135596801', '-62135596800000', 3.1, ['-62135596800'],
    { toString: () => '-62135596800' }].map((value, i) => ({ id: 6012, uid: 200 + i, count: 2, expire_time: value }));
  f.items.push({ id: 6012, uid: 220, count: 5, expire_time: '-62135596800' },
    { id: 6012, uid: 220, count: 5 }, { id: 6012, uid: 221, count: 7, locked: 1 });
  const row = (await f.api.panel()).items.find(x => x.id === 6012);
  assert.equal(row.count, 0);
  assert.equal(row.incomplete, true);
  assert.equal(row.stock, null);
  await assert.rejects(f.api.manual(await f.request(6012)), /库存/);
  assert.equal(f.writes.length, 0);
});

test('四种零日期道具保留每周限额，跨周只用一次，真实协议请求与回包都保留批次', async t => {
  for (const id of [6001, 6002, 6011, 6012]) {
    const f = setup(t);
    f.items = bagBatches([{ id, uid: '9007199254740993', count: 3, expire_time: '-62135596800' }]);
    await f.enable(id, 0, 2);
    f.onWeekly = period => ({ ...period, remaining: 0 });
    await f.api.tick(() => true);
    assert.equal(f.writes.length, 0);
    const before = await f.open().panel();
    assert.equal(before.weekly.state, 'reached');
    assert.equal(before.items.find(row => row.id === id).count, 3);
    f.now = before.weekly.resetsAt;
    f.onWeekly = period => ({ ...period, remaining: 3 });
    const api = f.open();
    await api.tick(() => true);
    await api.tick(() => true);
    assert.equal(f.writes.length, 1);
    assert.equal(String(f.writes[0].item.uid), '9007199254740993');
    const after = await api.panel();
    assert.equal(after.pending, false);
    assert.equal(after.spent, 1);
  }
});

test('零日期回执缺失时重启只认同一批次和到期标记，数量超安全整数仍然精确', async t => {
  const f = setup(t);
  const row = { id: 6011, uid: 71, count: '9007199254740994', expire_time: '-62135596800' };
  f.items = bagBatches([row]);
  const before = (await f.api.panel()).items.find(x => x.id === 6011);
  assert.equal(before.count, row.count);
  assert.equal(before.stock, row.count);
  f.receipt = () => ({});
  await f.api.manual(await f.request(6011));
  const api = f.open();
  const after = { ...row, count: '9007199254740993' };
  for (const fields of [{ uid: 72 }, { expire_time: 0 }, { is_locked: true }]) {
    f.items = bagBatches([{ ...after, ...fields }]);
    assert.equal((await api.panel()).pending, true);
  }
  f.items = bagBatches([after]);
  assert.equal((await api.panel()).pending, false);
  assert.equal(f.writes.length, 1);
});
