const test = require('node:test');
const assert = require('node:assert/strict');

test('巡田时最终阶段普通肥只选中下一阶段即成熟的地块', async (t) => {
  const api = require('../src/services/farm-api');
  const growing = { phase: 2, phase_id: 20, begin_time: 100 };
  const mature = { phase: 6, phase_id: 19, begin_time: 200 };
  const land = (id, phases, plantId = 1020008) => ({
    id, unlocked: true, level: 1, plant: { id: plantId, phases },
  });
  const lands = [
    land(1, [growing, mature]),
    land(2, [growing, { ...growing, begin_time: 150 }, mature]),
    land(3, [mature]),
    land(4, [{ ...growing, phase: 7 }, mature]),
    land(5, [growing, { ...mature, phase: 2 }], 1020147),
    land(6, [growing, { phase: 1, begin_time: 200 }]),
    { ...land(7, [growing, mature]), unlocked: false },
    land(8, [{ ...growing, phase: 20 }, mature]),
    land(9, [growing, { ...mature, begin_time: 0 }]),
  ];
  t.mock.method(api, 'getAllLands', async () => ({ lands }));
  const apply = t.mock.method(api, 'fertilize', async ids => ids.length);
  t.mock.method(require('../src/models/store'), 'getAutomation', () => ({ fertilizer: 'final_normal' }));
  t.mock.method(require('../src/services/stats'), 'recordOperation', () => {});
  const { runFertilizerByConfig } = require('../src/services/farm-fertilizer');

  const result = await runFertilizerByConfig([], { skipNormal: true });
  assert.deepEqual(result, { normal: 3, organic: 0 });
  assert.deepEqual(apply.mock.calls.map(({ arguments: [ids, type] }) => [ids, type]),
    [[[1, 5, 8], api.NORMAL_FERTILIZER_ID]]);
});
const grow = (id, left, fields = {}) => ({
  id, level: 1, unlocked: true, plant: {
    id: 1020008, season: 1, phases: [{ phase: 2, phase_id: 20, begin_time: 100 }, { phase: 6, phase_id: 19, begin_time: 200 }],
    ...(left == null ? {} : { left_inorc_fert_times: left }),
  }, ...fields,
});

async function simulate(t, mode, lands, reply = id => ({ land: [grow(id, 0)] }), hooks = {}) {
  const proto = require('../src/utils/proto');
  if (!proto.types.FertilizeRequest) await proto.loadProto();
  const sent = [];
  const batches = [];
  const stats = [];
  let reads = 0;
  let socket = {};
  const network = require('../src/utils/network');
  t.mock.method(network, 'getWs', () => socket);
  t.mock.method(network, 'sendMsgAsync', async (_service, method, bytes) => {
    if (method === 'AllLands') {
      proto.types.AllLandsRequest.decode(bytes);
      reads++;
      const body = proto.types.AllLandsReply.encode({ lands }).finish();
      await hooks.afterRead?.();
      return { body };
    }
    if (method !== 'Fertilize' || batches.length >= 12) throw new Error('unexpected operation');
    const request = proto.types.FertilizeRequest.decode(bytes);
    const batch = request.land_ids.map(Number);
    batches.push(batch);
    sent.push(...batch);
    await hooks.onFertilize?.(batch);
    const responses = batch.map(id => reply(id, sent));
    const land = responses.flatMap(item => item.land || []);
    return { body: proto.types.FertilizeReply.encode({ ...responses.at(-1), land }).finish() };
  });
  const utils = require('../src/utils/utils');
  t.mock.method(utils, 'randomDelay', async () => {});
  t.mock.method(utils, 'getServerTimeSec', () => 105);
  t.mock.method(utils, 'sleep', async () => {});
  t.mock.method(require('../src/models/store'), 'getAutomation', () => ({ fertilizer: mode }));
  t.mock.method(require('../src/services/stats'), 'recordOperation', (_, count) => stats.push(count));
  for (const path of ['../src/services/farm-api', '../src/services/farm-fertilizer']) delete require.cache[require.resolve(path)];
  const api = require('../src/services/farm-api');
  const { runFertilizerByConfig } = require('../src/services/farm-fertilizer');
  return {
    run: (ids = []) => runFertilizerByConfig(ids, { skipNormal: true }),
    manual: ids => api.fertilize(ids),
    reconnect: () => { socket = {}; },
    setMode: value => { mode = value; },
    sent, batches, stats, reads: () => reads,
  };
}

test('最终阶段普通肥同一地只发一次，冲突地、从属地和未选中的地不发', async t => {
  const h = await simulate(t, 'final_normal', [grow(1, 0), grow(1, 0), grow(2, 2), grow(2, 2, { unlocked: false }),
    grow(3, 1), grow(4, 2, { master_land_id: 1 })]);
  assert.deepEqual(await h.run([1, 1, 2, 4]), { normal: 1, organic: 0 });
  assert.deepEqual(h.sent, [1]);
  assert.deepEqual(h.stats, [1]);
});

test('最终阶段有机肥按地轮转，余量一只发一次，旧回执不能增加额度', async t => {
  const h = await simulate(t, 'final_organic', [grow(1, 1), grow(1, 1), grow(2, 2), grow(3, 0), grow(4, 2)],
    (id, sent) => ({ land: [grow(id, id === 2 ? 2 - sent.filter(n => n === id).length : 9)] }));
  assert.deepEqual(await h.run([1, 2, 2, 3]), { normal: 0, organic: 3 });
  assert.deepEqual(h.sent, [1, 2, 2]);
  assert.deepEqual(h.stats, [3]);
});

test('有机肥按指定范围处理，缺少余量只试一次，成熟地、未知或切季回执不续发', async t => {
  const ready = grow(5, 1);
  ready.plant.phases.shift();
  const h = await simulate(t, 'organic', [grow(1, null), grow(2, 5), grow(3, 3), grow(4, 4), ready, grow(6, 1)],
    (id) => {
      if (id === 4) return {};
      const next = grow(id, id === 2 ? 4 : 2);
      if (id === 2) next.plant.season++;
      if (id === 3) next.plant.phases.shift();
      return { land: [next] };
    });
  await h.run([1, 2, 3, 4, 5]);
  assert.deepEqual(h.sent, [1, 2, 3, 4]);
});

test('快成熟普通肥不依赖有机肥余量，复用同一次地块读取', async t => {
  const h = await simulate(t, 'smart_normal', [grow(1, 0), grow(2, 1)]);
  assert.deepEqual(await h.run([1]), { normal: 1, organic: 0 });
  assert.deepEqual(h.sent, [1]);
  assert.equal(h.reads(), 1);
});

test('有机肥总余额用尽后停止当前批次，即使还有其他地块', async t => {
  const h = await simulate(t, 'smart_only', [grow(1, 5), grow(2, 3)],
    id => ({ land: id === 1 ? [grow(id, 4)] : [], fertilizer: 0 }));
  assert.deepEqual(await h.run([]), { normal: 0, organic: 1 });
  assert.deepEqual(h.sent, [1, 2]);
  assert.equal(h.reads(), 1);
});

const noFertilizer = { normal: 0, organic: 0 };
const businessError = (code = 1001025) => Object.assign(new Error('Fertilize rejected'), {
  isServerBusinessError: true, serverErrorCode: code,
});

async function assertStageRejectionHandled(run) {
  const result = await run().catch(error => {
    if (error?.isServerBusinessError !== true || error.serverErrorCode !== 1001025) throw error;
    return { escapedBusinessRejection: error.serverErrorCode };
  });
  assert.deepEqual(result, noFertilizer);
}

test('最终阶段和快成熟普通肥共用拒绝记录，乱序巡田不重发，目标集变化仍可施肥', async t => {
  const lands = [grow(2, 0), grow(1, 0)];
  const h = await simulate(t, 'final_normal', lands, undefined, {
    onFertilize(batch) { if (batch.length === 2) throw businessError(); },
  });
  await assertStageRejectionHandled(h.run);
  lands.reverse();
  assert.deepEqual(await h.run(), noFertilizer);
  h.setMode('smart_normal');
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(h.batches, [[2, 1]]);
  assert.deepEqual(h.stats, []);
  assert.equal(h.reads(), 3);
  lands.pop();
  assert.deepEqual(await h.run(), { normal: 1, organic: 0 });
  assert.deepEqual(h.batches, [[2, 1], [1]]);
  assert.deepEqual(h.stats, [1]);
});

test('单块普通肥拒绝去重，手动调用保留原返回值，当前相位、开始时间、作物、季次或连接变化恢复资格', async t => {
  const lands = [grow(1, 0)];
  const h = await simulate(t, 'smart_normal', lands, undefined, {
    onFertilize() { throw businessError(); },
  });
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(h.batches, [[1]]);
  assert.equal(await h.manual([1]), 0);
  assert.deepEqual(await h.run([1]), noFertilizer);
  assert.equal(h.batches.length, 3);
  const plant = lands[0].plant;
  for (const change of [
    () => { plant.phases[0].phase_id = 21; },
    () => { plant.phases[0].phase = 3; },
    () => { plant.phases[0].begin_time++; },
    () => { plant.id++; },
    () => { plant.season++; },
    h.reconnect,
  ]) {
    const before = h.batches.length;
    change();
    assert.deepEqual(await h.run(), noFertilizer);
    assert.deepEqual(await h.run(), noFertilizer);
    assert.equal(h.batches.length, before + 1);
  }
  assert.deepEqual(h.stats, []);
});

test('其他错误维持原路径，普通肥回执按已证成功计数', async t => {
  const lands = [grow(1, 0)];
  let error;
  const h = await simulate(t, 'final_normal', lands, id => ({ land: id === 1 ? [grow(id, 0)] : [] }), {
    onFertilize() { if (error) throw error; },
  });
  for (const failure of [
    businessError(1001026),
    businessError('1001025'),
    Object.assign(new Error('code=1001025'), { serverErrorCode: 1001025 }),
    new Error('请求超时'),
  ]) {
    error = failure;
    assert.deepEqual(await h.run(), noFertilizer);
  }
  assert.equal(h.batches.length, 4);
  lands.push(grow(2, 0));
  await assert.rejects(h.run(), error);
  error = businessError(1001026);
  await assert.rejects(h.run(), error);
  error = null;
  assert.deepEqual(await h.run(), { normal: 1, organic: 0 });
  assert.deepEqual(await h.run(), { normal: 1, organic: 0 });
  assert.deepEqual(h.stats, [1, 1]);
});

test('缺少季次、详细阶段或开始时间的批次仍按原资格发送', async t => {
  const lands = [grow(1, 0), grow(2, 0)];
  const h = await simulate(t, 'final_normal', lands, undefined, {
    onFertilize() { throw businessError(); },
  });
  const plant = lands[1].plant;
  delete plant.season;
  await assertStageRejectionHandled(h.run);
  assert.deepEqual(await h.run(), noFertilizer);
  plant.season = 1;
  delete plant.phases[0].phase_id;
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(await h.run(), noFertilizer);
  plant.phases[0].phase_id = 20;
  delete plant.phases[0].begin_time;
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(h.batches, Array.from({ length: 6 }, () => [1, 2]));
});

test('旧连接在途拒绝不影响新连接，同连接同批次重入只发一次', async t => {
  let rejectPending;
  let notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const h = await simulate(t, 'final_normal', [grow(1, 0)], undefined, {
    onFertilize() {
      if (rejectPending) throw businessError();
      return new Promise((_, reject) => { rejectPending = reject; notifyStarted(); });
    },
  });
  const first = h.run();
  await started;
  try {
    assert.deepEqual(await h.run(), noFertilizer);
    assert.deepEqual(h.batches, [[1]]);
    h.reconnect();
  } finally {
    rejectPending(businessError());
    await first;
  }
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(h.batches, [[1], [1]]);
  assert.deepEqual(h.stats, []);
});

test('读取地块期间更换连接时，下轮使用新连接的快照施肥', async t => {
  let switchDuringRead = true;
  const h = await simulate(t, 'smart_normal', [grow(1, 0)], undefined, {
    afterRead() {
      if (!switchDuringRead) return;
      switchDuringRead = false;
      h.reconnect();
    },
  });
  assert.deepEqual(await h.run(), noFertilizer);
  assert.deepEqual(h.batches, []);
  assert.deepEqual(await h.run(), { normal: 1, organic: 0 });
  assert.deepEqual(h.batches, [[1]]);
  assert.equal(h.reads(), 2);
});
