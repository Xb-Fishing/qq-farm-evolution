'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-scheduled-ripen-'));
process.env.FARM_DATA_DIR = dataDir;
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function load(name, replacements) {
  const filename = path.join(__dirname, '../src/services', name);
  const nativeRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, process, Object, Promise, Date,
    require: key => Object.hasOwn(replacements, key) ? replacements[key] : nativeRequire(key),
  }, { filename });
  return module.exports;
}

const matureAt = 1786000000;
const grow = (id, { season = 1, start = matureAt - 1720, end = matureAt, left = 2, master = 0 } = {}) => ({
  id, unlocked: true, master_land_id: master,
  plant: { id: 501, season, left_inorc_fert_times: left, phases: [{ phase: 2, begin_time: start }, { phase: 6, begin_time: end }] },
});
const mature = (id, begin = matureAt, season = 1) => ({
  id, unlocked: true, plant: { id: 501, season, phases: [{ phase: 6, begin_time: begin }] },
});

function fixture(options = {}) {
  let current = true, pause = 0, socket = {};
  let organic = options.organic ?? 2;
  let readIndex = 0;
  const operations = [];
  const reads = options.reads || [];
  const api = load('scheduled-ripen.js', {
    '../utils/network': { getWs: () => socket, isConnected: () => !!socket, getUserState: () => ({ gid: 77 }) },
    '../models/store': { getPauseRemainMs: () => pause },
    './farm-api': {
      getAllLands: async () => ({ lands: options.snapshot ? options.snapshot() : reads[Math.min(readIndex++, reads.length - 1)] }),
      fertilizeOrganicOnce: async id => {
        operations.push(`fertilize:${id}`);
        const reply = await options.fertilize(id);
        if (Object.hasOwn(reply, 'fertilizer')) organic = reply.fertilizer / 3600;
        return reply;
      },
    },
    './warehouse': {
      async getBag() { operations.push('bag'); return { organic }; },
      getBagItems: bag => bag, getContainerHoursFromBagItems: value => value, invalidatePanelBagCache() {},
    },
    './stats': { recordOperation() {} },
    './farming-orchestrator': { async harvestScheduledLand(id, { beforeDispatch }) {
      if (id === options.waitingLand) return 'linked_waiting';
      await beforeDispatch();
      operations.push(`harvest:${id}`);
      return 'harvested';
    } },
  });
  return { ...api, operations, cancel: () => { current = false; }, pause: () => { pause = 100; },
    reconnect: () => { socket = {}; }, run: (beforeWrite) => api.runScheduledRipening({ isCurrent: () => current, beforeWrite }) };
}

test('harvests mature lands directly, skips slave lands and stops applying when there is no progress', async () => {
  const initial = [grow(1), mature(2), mature(3), grow(4, { master: 1 }), grow(5, { left: 0 }), grow(6)];
  const f = fixture({ reads: [initial], waitingLand: 3, fertilize: id => id === 1
    ? { land: [mature(1, matureAt - 1)], fertilizer: 3600 } : { land: [grow(6)], fertilizer: 3600 } });
  const intents = [];
  const result = await f.run((stage, id) => intents.push(`${stage}:${id}`));
  assert.deepEqual(f.operations, ['harvest:2', 'bag', 'fertilize:1', 'harvest:1', 'bag', 'fertilize:6']);
  assert.deepEqual(intents, ['harvest:2', 'fertilize:1', 'harvest:1', 'fertilize:6']);
  assert.equal(result.fertilized, 2);
  assert.equal(result.harvested, 2);
  assert.equal(result.stillGrowing, 1);
  assert.equal(result.linkedWaiting, 1);
  assert.equal(result.stopped, null);
});

test('a verified growth advance permits another application, then immediately harvests the same land', async () => {
  let applications = 0;
  const now = () => applications === 0 ? grow(1, { left: 2 })
    : applications === 1 ? grow(1, { end: matureAt - 200, left: 1 }) : mature(1, matureAt - 400);
  const f = fixture({ snapshot: () => [now()], fertilize: () => {
    applications++;
    return { land: [now()], fertilizer: applications === 1 ? 3600 : 0 };
  } });
  const result = await f.run();
  assert.deepEqual(f.operations, ['bag', 'fertilize:1', 'bag', 'fertilize:1', 'harvest:1']);
  assert.equal(result.fertilized, 1);
  assert.equal(result.fertilizerApplications, 2);
  assert.equal(result.harvested, 1);
  assert.equal(result.stillGrowing, 0);
});

test('legacy missing fertilizer counts allow one application but require new count evidence for another', async () => {
  let applied = false;
  const now = () => {
    const land = grow(1, { end: applied ? matureAt - 200 : matureAt });
    delete land.plant.left_inorc_fert_times;
    return land;
  };
  const f = fixture({ snapshot: () => [now()], fertilize: () => {
    applied = true;
    return { land: [now()], fertilizer: 3600 };
  } });
  const result = await f.run();
  assert.deepEqual(f.operations, ['bag', 'fertilize:1']);
  assert.equal(result.fertilizerApplications, 1);
  assert.equal(result.stillGrowing, 1);
});

test('matches a normal phase advance and never writes to a replaced crop', async () => {
  const initial = [grow(1), grow(2)];
  const latest = [mature(1), grow(2, { start: matureAt + 15, end: matureAt + 1900 })];
  const f = fixture({ reads: [initial, latest] });
  const result = await f.run();
  assert.deepEqual(f.operations, ['harvest:1']);
  assert.equal(result.skipped, 1);
});

test('unknown fertilizer response is terminal for the batch and never charges again', async () => {
  const f = fixture({ reads: [[grow(1), grow(2)]], fertilize() { throw new Error('synthetic timeout after write'); } });
  const result = await f.run();
  assert.deepEqual(f.operations, ['bag', 'fertilize:1']);
  assert.equal(result.fertilized, 0);
  assert.equal(result.stopped, 'fertilize_unconfirmed');
});

test('depleted balance, a cancelled lease, pause and reconnect never dispatch writes', async () => {
  const empty = fixture({ reads: [[grow(1), grow(2)]], organic: 0 });
  assert.equal((await empty.run()).stopped, 'no_fertilizer');
  assert.deepEqual(empty.operations, ['bag']);
  for (const [change, reason] of [['cancel', 'cancelled'], ['pause', 'paused'], ['reconnect', 'offline']]) {
    const f = fixture({ reads: [[grow(1), grow(2)]] });
    const result = await f.run(() => f[change]());
    assert.equal(result.stopped, reason);
    assert.deepEqual(f.operations, ['bag']);
  }
});

test('cancelled batch preserves the confirmed fertilizer count but sends no follow-on harvest', async () => {
  const f = fixture({ reads: [[grow(1)]], fertilize() { f.cancel(); return { land: [mature(1)], fertilizer: 0 }; } });
  const result = await f.run();
  assert.equal(result.fertilized, 1);
  assert.equal(result.stopped, 'cancelled');
  assert.deepEqual(f.operations, ['bag', 'fertilize:1']);
});

test('real farm encoders issue one organic fertilizer and exact harvest instead of Harvest-all', async () => {
  const proto = require('../src/utils/proto');
  const { cropStamp } = require('../src/services/linked-harvest');
  await proto.loadProto();
  const sent = [];
  let confirm = true;
  const farm = load('farm-api.js', {
    '../utils/network': { getUserState: () => ({ gid: 77 }), async sendMsgAsync(service, method, bytes) {
      assert.equal(service, 'gamepb.plantpb.PlantService');
      sent.push({ method, bytes });
      if (method === 'Fertilize') return { body: proto.types.FertilizeReply.encode({ fertilizer: 123 }).finish() };
      if (method === 'AllLands') return { body: proto.types.AllLandsReply.encode({ lands: [mature(1)] }).finish() };
      const land = confirm ? [{ ...mature(1), plant: { id: 501, phases: [{ phase: 7 }] } }] : [];
      return { body: proto.types.HarvestReply.encode({ land }).finish() };
    } },
    './own-quiet-priority': { wrapSend: send => send },
  });
  const ownAccountId = process.env.FARM_ACCOUNT_ID;
  delete process.env.FARM_ACCOUNT_ID;
  try {
    assert.equal(Number((await farm.fertilizeOrganicOnce(1)).fertilizer), 123);
    const report = await farm.harvest([1], { exactCrop: cropStamp(mature(1).plant) });
    assert.deepEqual(Array.from(report.exactHarvestLandIds), [1]);
    confirm = false;
    const unconfirmed = await farm.harvest([1], { exactCrop: cropStamp(mature(1).plant) });
    assert.deepEqual(Array.from(unconfirmed.exactHarvestLandIds), []);
  } finally {
    if (ownAccountId !== undefined) process.env.FARM_ACCOUNT_ID = ownAccountId;
  }
  assert.deepEqual(sent.map(row => row.method), ['Fertilize', 'Harvest', 'Harvest', 'AllLands']);
  const chemical = proto.types.FertilizeRequest.decode(sent[0].bytes);
  assert.equal(Number(chemical.fertilizer_id), 1012);
  assert.deepEqual(chemical.land_ids.map(Number), [1]);
  const harvest = proto.types.HarvestRequest.decode(sent[1].bytes);
  assert.equal(harvest.is_all, false);
  assert.deepEqual(harvest.land_ids.map(Number), [1]);
});
