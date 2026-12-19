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
  assert.deepEqual(apply.mock.calls.map(call => call.arguments), [[[1, 5, 8], api.NORMAL_FERTILIZER_ID]]);
});
const grow = (id, left, fields = {}) => ({
  id, level: 1, unlocked: true, plant: {
    id: 1020008, season: 1, phases: [{ phase: 2, phase_id: 20, begin_time: 100 }, { phase: 6, phase_id: 19, begin_time: 200 }],
    ...(left == null ? {} : { left_inorc_fert_times: left }),
  }, ...fields,
});

async function simulate(t, mode, lands, reply = id => ({ land: [grow(id, 0)] })) {
  const proto = require('../src/utils/proto');
  if (!proto.types.FertilizeRequest) await proto.loadProto();
  const sent = [];
  const stats = [];
  let reads = 0;
  t.mock.method(require('../src/utils/network'), 'sendMsgAsync', async (_service, method, bytes) => {
    if (method !== 'Fertilize' || sent.length >= 10) throw new Error('unexpected operation');
    const request = proto.types.FertilizeRequest.decode(bytes);
    const batch = request.land_ids.map(Number);
    sent.push(...batch);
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
  t.mock.method(api, 'getAllLands', async () => {
    reads++;
    return { lands };
  });
  const { runFertilizerByConfig } = require('../src/services/farm-fertilizer');
  return { run: ids => runFertilizerByConfig(ids, { skipNormal: true }), sent, stats, reads: () => reads };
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
