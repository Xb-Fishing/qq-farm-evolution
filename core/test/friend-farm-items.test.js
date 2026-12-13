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
    ownership: () => ({ account: 'a', valid: () => true, connection: f.socket }),
    permission: () => ({ quiet: f.quiet, allows: gid => !f.blocked && gid !== '9' }),
    rpc: async (method, data) => {
      f.calls.push(method);
      if (method === 'Friends') return [{ gid: 9 }, { gid: 15, name: '好友' }, { gid: 16, name: '另一位' }];
      if (method === 'Bag') return { item_bag: { items: [6011, 6012].map(id => ({ id, count: f.count, uid: '9007199254740993' })) } };
      assert.equal(method, 'Use');
      const { UseRequest } = proto.types;
      const decoded = UseRequest.decode(UseRequest.encode(UseRequest.create(data)).finish());
      f.writes.push(decoded);
      if (f.error) throw f.error;
      return { used_items: [decoded.item] };
    } });
  f.api = f.open();
  f.request = async (itemId = 6011, index = 0) => {
    const panel = await f.api.panel();
    return { revision: panel.revision, peer: panel.friends[index].key, itemId, confirm: true };
  };
  f.enable = async () => {
    const { revision, peer } = await f.request();
    return f.api.configure({ revision, confirm: true, policy: { enabled: true, itemId: 6012, peer, reserve: 1, limit: 1 } });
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
