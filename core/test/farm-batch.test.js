'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const proto = require('../src/utils/proto');
const { fertilizerReceipt, manualFertilize, validTargets } = require('../src/services/farm-batch');
test.before(() => proto.loadProto());

test('施肥回执按主地去重，保留真实消耗和零余额，兼容旧余额', () => {
  const data = {
    land: [{ id: 1 }, { id: 2, master_land_id: 1 }, { id: 7 }],
    fertilizer: { id: 1011, count: 0 },
    land_op_drops: [{ land_id: 1, costs: [{ id: 1011, count: 30 }] }],
  };
  const read = () => fertilizerReceipt(proto.types.FertilizeBatchReply.encode(data).finish(), [1, 2], 1011);
  assert.deepEqual(read().confirmedIds, [1]);
  assert.equal(read().remainingSec, 0);
  assert.equal(read().consumedSec, 30);
  data.fertilizer.id = 1012;
  data.land_op_drops[0].costs[0].id = 1012;
  assert.equal(read().consumedSec, null);
  assert.equal(read().remainingSec, null);
  data.land.push({ id: 1 });
  assert.equal(read().count, 0);
  const old = proto.types.FertilizeReply.encode({ fertilizer: 300, land: [{ id: 1 }] }).finish();
  assert.equal(fertilizerReceipt(old, [1, 2], 1011).remainingSec, 300);
});

test('发送前重新核对作物和季次，独立主地一次提交，重叠调用不重入', async t => {
  const api = require('../src/services/farm-api');
  const net = require('../src/utils/network');
  const ws = {};
  t.mock.method(net, 'getWs', () => ws);
  t.mock.method(net, 'getUserState', () => ({ gid: 12 }));
  t.mock.method(net, 'isConnected', () => true);
  t.mock.method(require('../src/services/stats'), 'recordOperation', () => {});
  t.mock.method(require('../src/utils/utils'), 'log', () => {});
  const lands = [1, 2].map(id => ({ id, unlocked: true, status: 'growing', plantId: 12, matureInSec: 45, currentSeason: 1 }));
  const targets = lands.map(({ id }) => ({ id, identity: '[12,1,null]' }));
  assert.equal(validTargets([...targets, targets[0]]), false);
  t.mock.method(require('../src/services/farm-land-analyzer'), 'getLandsDetail', async () => ({ lands }));
  const send = t.mock.method(api, 'fertilizeBatch', async ids => {
    assert.deepEqual(ids, [1, 2]);
    return { count: 2, requested: 2, confirmedIds: ids };
  });
  const write = manualFertilize(targets, 1012);
  await assert.rejects(manualFertilize(targets, 1012));
  assert.equal((await write).success, true);
  for (const fields of [{ currentSeason: 2 }, { currentSeason: 1, matureInSec: 5 }, { matureInSec: 50, occupiedByMaster: true }]) {
    Object.assign(lands[0], fields);
    await assert.rejects(manualFertilize(targets, 1012));
  }
  assert.equal(send.mock.callCount(), 1);
});
