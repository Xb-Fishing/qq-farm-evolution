'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-harvest-'));
process.env.FARM_DATA_DIR = dataDir;
process.env.FARM_PRIVATE_CONFIG_FILE = path.join(dataDir, 'private.json');
const store = require('../src/models/store');
const { linkedHarvest, createLinkedHarvest, relayLinkedHarvest } = require('../src/services/linked-harvest');
const network = require('../src/utils/network');
const { types, loadProto } = require('../src/utils/proto');
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('bound harvest dispatches only actor-confirmed crops and reports only completed plots', async t => {
  const smallGid = 772;
  const actorGid = 771;
  const small = store.addOrUpdateAccount({ username: 'fixture-owner', platform: 'qq', name: 'Sub', gid: smallGid }).accounts.at(-1).id;
  const main = store.addOrUpdateAccount({ username: 'fixture-owner', platform: 'qq', name: 'Main', gid: actorGid }).accounts.at(-1).id;
  const smallEpoch = 'fixture-small-epoch';
  const mainEpoch = 'fixture-main-epoch';
  process.env.FARM_ACCOUNT_ID = small;
  process.env.FARM_SESSION_EPOCH = smallEpoch;
  t.after(() => {
    delete process.env.FARM_ACCOUNT_ID;
    delete process.env.FARM_SESSION_EPOCH;
    delete process.env.FARM_SESSION_BUSINESS;
  });
  store.setHarvestLink(small, main);
  const { linkId } = store.getHarvestLink(small);
  const startedAt = Date.now();
  let clock = startedAt;
  t.mock.method(Date, 'now', () => clock);
  const matureSince = Math.floor(startedAt / 1000) - 1;
  const row = (id, stealers, { season = 1, phase = 6, begin = matureSince } = {}) => ({
    id, unlocked: true, plant: { id: 501, season, stealers, phases: [{ phase, begin_time: begin }] },
  });
  let landed = [];
  let onHarvest = () => [];
  let reads = 0;
  const wireHarvests = [];
  await loadProto();
  t.mock.method(network, 'getUserState', () => ({ gid: smallGid }));
  t.mock.method(network, 'sendMsgAsync', async (_service, method, bytes, _timeout, options) => {
    if (method === 'AllLands') {
      reads++;
      return { body: types.AllLandsReply.encode(types.AllLandsReply.create({ lands: landed })).finish() };
    }
    assert.equal(method, 'Harvest');
    const req = types.HarvestRequest.decode(bytes);
    wireHarvests.push({ ids: req.land_ids.map(Number), all: req.is_all, gid: Number(req.host_gid), guard: options?.linkedHarvestGuard });
    return { body: types.HarvestReply.encode({ land: onHarvest() }).finish() };
  });
  const { harvest } = require('../src/services/farm-api');
  const notices = [];
  const deliveries = [];
  function worker(id, epoch, send) {
    const account = store.getAccounts().accounts.find(item => item.id === id);
    return {
      startedAt,
      credentialGeneration: account.credentialGeneration,
      sessionGeneration: account.sessionGeneration,
      process: { persistentSession: true, controlConnected: true, businessInitialized: true, send },
      sessionFacts: { game: { connected: true, userState: { gid: id === main ? actorGid : smallGid } }, business: { ready: true, epoch } },
    };
  }
  const workers = {
    [main]: worker(main, mainEpoch, msg => notices.push(msg)),
    [small]: worker(small, smallEpoch, (msg) => {
      deliveries.push(msg);
      linkedHarvest.acceptActor(small, smallGid, msg);
    }),
  };
  linkedHarvest.bind(msg => relayLinkedHarvest(small, msg, workers));
  t.after(() => linkedHarvest.bind(null));
  const initial = [row(1, [actorGid]), row(2, [881]), ...[3, 4, 5, 6, 7, 8].map(id => row(id, [actorGid]))];
  const ids = initial.map(land => land.id);
  landed = initial;
  assert.deepEqual((await harvest(ids)).linkedHarvestLandIds, []);
  assert.equal(wireHarvests.length, 0);
  assert.equal(notices[0].smallGid, smallGid);
  assert.equal(notices[0].mainId, main);
  assert.equal(notices[0].linkId, linkId);
  assert.equal(notices[0].targetEpoch, mainEpoch);
  assert.equal(notices[0].smallGeneration, workers[small].sessionGeneration);
  // A message from another panel account cannot certify the game actor.
  const actor = { ...notices[0], type: 'linked_harvest_actor', sourceEpoch: mainEpoch, mainGid: actorGid };
  relayLinkedHarvest('unrelated', actor, workers);
  relayLinkedHarvest(main, { ...actor, sourceEpoch: 'retired-epoch' }, workers);
  const liveGeneration = workers[main].sessionGeneration;
  workers[main].sessionGeneration = 'retired-generation';
  relayLinkedHarvest(main, actor, workers);
  workers[main].sessionGeneration = liveGeneration;
  assert.equal(deliveries.length, 0);
  relayLinkedHarvest(main, actor, workers);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].targetEpoch, smallEpoch);
  assert.deepEqual((await harvest(ids)).linkedHarvestLandIds, []);
  assert.equal(reads, 1);

  clock += 31_000;
  onHarvest = () => {
    const sameMatureCrop = row(6, [actorGid], { begin: matureSince + 1 });
    const newSeason = row(7, [], { season: 2, phase: 1, begin: matureSince + 31 });
    landed = [row(3, [actorGid]), { id: 4, unlocked: true }, row(5, [actorGid]), sameMatureCrop, newSeason, row(8, [actorGid])];
    return [row(1, [], { phase: 7 }), row(3, [actorGid]), { id: 5 }, sameMatureCrop, newSeason,
      row(8, [actorGid], { season: null }), row(9, [], { phase: 7 })];
  };
  const partial = await harvest(ids);
  assert.deepEqual(partial.linkedHarvestLandIds, [1, 4, 7]);
  assert.deepEqual(partial.land.map(land => Number(land.id)), [1, 4, 7]);
  assert.deepEqual(wireHarvests, [{ ids: [1, 3, 4, 5, 6, 7, 8], all: false, gid: smallGid,
    guard: { role: 'owner', smallId: small, linkId, mainId: main, gameGid: String(smallGid) } }]);
  assert.equal(reads, 3);
  assert.equal(linkedHarvest.retryAt(1), 0);
  assert.ok(linkedHarvest.retryAt(3) > clock);

  clock += 31_000;
  onHarvest = () => { landed = []; return []; };
  assert.deepEqual((await harvest([3])).linkedHarvestLandIds, []);
  assert.equal(reads, 5);

  clock += 31_000;
  landed = initial;
  onHarvest = () => {
    store.setHarvestLink(small, null);
    return [row(3, [], { phase: 7 })];
  };
  assert.deepEqual((await harvest([3])).linkedHarvestLandIds, []);
  assert.equal(reads, 6);

  onHarvest = () => [];
  assert.equal((await harvest([1, 2])).linkedHarvestLandIds, undefined);
  assert.deepEqual(wireHarvests.at(-1), { ids: [1, 2], all: true, gid: smallGid,
    guard: { role: 'owner', smallId: small, linkId: null, mainId: null, gameGid: String(smallGid) } });
  assert.equal(reads, 6);

  store.setHarvestLink(small, main);
  relayLinkedHarvest(main, { ...actor, at: clock }, workers);
  landed = [row(1, [actorGid], { season: 2 })];
  assert.deepEqual((await harvest([1])).linkedHarvestLandIds, []);
  const sent = wireHarvests.length;
  assert.equal(reads, 7);

  // An existing persistent host without guard support can still harvest an unlinked farm.
  process.env.FARM_SESSION_BUSINESS = '1';
  assert.deepEqual((await harvest([1])).linkedHarvestLandIds, []);
  assert.equal(wireHarvests.length, sent);
  assert.equal(reads, 7);
  store.setHarvestLink(small, null);
  await harvest([1]);
  assert.deepEqual(wireHarvests.at(-1), { ids: [1], all: true, gid: smallGid, guard: undefined });
});

test('a binding change during the land read discards the selection and sends no notice to the retired main', async () => {
  let link = { mainAccountId: 'main', linkId: 'link-a' };
  const runtime = createLinkedHarvest({ getLink: () => link });
  const messages = [];
  runtime.bind(msg => messages.push(msg));
  const result = await runtime.select('small', 2, [1], async () => {
    link = { mainAccountId: 'new', linkId: 'link-b' };
    return { lands: [{ id: 1, plant: { stealers: [1] } }] };
  }, () => true, () => {});
  assert.equal(result.linked, true);
  assert.deepEqual(result.ids, []);
  assert.deepEqual(messages, []);
});
