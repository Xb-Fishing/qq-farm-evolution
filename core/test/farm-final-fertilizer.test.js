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
