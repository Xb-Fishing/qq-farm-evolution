'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'farm-smart-feed-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.FARM_DATA_DIR = root;
process.env.FARM_LOG_DIR = path.join(root, 'logs');

const codec = require('../src/services/ranch-codec');
const { createRanchService } = require('../src/services/ranch-service');
const { DEFAULT_POLICY, SLOTS, chooseSmartFeed, normalizePolicy, slotEnabled } = require('../src/services/ranch-policy');
const smart = { ...DEFAULT_POLICY, smartFeed: true };
const feedSlot = SLOTS.find(slot => slot.feed);
const policy = { ...smart, enabled: true, harvest: false, produce: false, clean: false, tasks: false };

function room(id = '11', count = 1, capacity = 4) {
  return { id, moduleType: 6, active: true, state: 1,
    ranch: { husbandryType: 1, count, capacity, animals: Array.from({ length: count }, (_, index) => ({ id: String(index + 1) })) } };
}
function machine(id = '22', count = 0, capacity = 100, remainingSec = null) {
  return { id, moduleType: 8, active: true, state: 1, capacity, upgradeState: 0, feed: { count, remainingSec, status: 3 } };
}
function card(overrides = {}) {
  return { id: '10001', reward: { id: '7001', count: '1' }, price: { id: '1007', count: '60' },
    maxCount: 999, available: true, remaining: null, ...overrides };
}
function state({ facilities = [room(), machine()], grass = '0', gold = '1000000', goods = [card()] } = {}) {
  return { facilities, grass, currencies: [{ id: '1007', available: gold }],
    shop: goods && { shopId: '6', goods } };
}
const add = (facilityId, count) => ({ action: 'addGrass', input: { facilityId, count } });
const buy = count => ({ action: 'buy', input: { goodsId: '10001', shopId: '6', count } });

test('smart feed is opt-in and parks the old selected grass rules without affecting other shop targets', () => {
  assert.equal(normalizePolicy({ enabled: true }, { fromStorage: true }).smartFeed, false);
  assert.equal(normalizePolicy({ smartFeed: true }).grassDailyLimit, 0);
  const parked = normalizePolicy({ smartFeed: true, grassEnabled: true });
  assert.equal(slotEnabled(normalizePolicy({ ...parked, smartFeed: false }, { previous: parked }), SLOTS[4]), false);
  assert.throws(() => normalizePolicy({ grassEnabled: true }), /每日补草上限/);
  assert.equal(slotEnabled({ ...smart, grassEnabled: true, grassDailyLimit: 100 }, SLOTS[4]), false);
  assert.equal(slotEnabled({ ...smart, buyEnabled: true, shopId: '6', goodsId: '10001', currencyDailyLimit: 100 }, SLOTS[6]), false);
  assert.equal(slotEnabled({ ...smart, buyEnabled: true, goodsId: '10002', currencyDailyLimit: 100 }, SLOTS[6]), true);
  assert.equal(slotEnabled({ ...smart, smartFeed: false, grassEnabled: true, grassDailyLimit: 100 }, SLOTS[4]), true);
  assert.equal(slotEnabled({ ...smart, smartFeed: false, buyEnabled: true, shopId: '6', goodsId: '10001', currencyDailyLimit: 100 }, SLOTS[6]), true);
  assert.equal(slotEnabled(DEFAULT_POLICY, feedSlot), false);
});

test('补草阈值只用于智能供草，旧设置等用空，逐台计算空余容量和购草差额', () => {
  assert.equal(normalizePolicy({ smartFeed: true }, { fromStorage: true }).smartFeedThreshold, 0);
  for (const invalid of [null, '', '20', true, [], 1.2, -1, 1000000001])
    assert.throws(() => normalizePolicy({ ...policy, smartFeedThreshold: invalid }));
  const configured = normalizePolicy({ ...policy, smartFeedThreshold: 20 });
  const partial = (n, grass = '15', gold = '1000000') => state({ facilities: [room(), machine('22', n)], grass, gold });
  assert.equal(chooseSmartFeed(configured, partial(21)).reason, 'grass_sufficient');
  assert.deepEqual(chooseSmartFeed(configured, partial(20)).selected, buy(65));
  assert.deepEqual(chooseSmartFeed(configured, partial(19, '100')).selected, add('22', 81));
  assert.deepEqual(chooseSmartFeed(configured, partial(20, '15', '0')).selected, add('22', 15));
  assert.deepEqual(chooseSmartFeed({ ...configured, growGrass: true }, partial(45)).selected, add('22', 15));
  assert.equal(chooseSmartFeed({ ...configured, smartFeedThreshold: 1000 }, partial(100)).reason, 'grass_sufficient');
  const facilities = [room(), machine('22', 20), machine('23', 21), machine('24', 5, 20)];
  assert.deepEqual(chooseSmartFeed(configured, state({ facilities, grass: '14' })).selected, buy(81));
  assert.deepEqual(chooseSmartFeed(configured, state({ facilities, grass: '15' })).selected, add('24', 15));
  assert.deepEqual(chooseSmartFeed(configured, state({ facilities, grass: '100' })).selected, add('24', 15));
  assert.equal(chooseSmartFeed(configured, state({ facilities: [room('11', 0), machine('22', 8)] })).reason, 'no_animals');
});

test('补草阈值按机器余量预估巡查时间，实际库存有变化则不提前购买', () => {
  const { ownDeadline } = require('../src/services/ranch-patrol');
  const now = 1800000000000;
  const snapshot = { animals: [], facilities: [room(), machine('22', 80, 100, 800)] };
  assert.equal(ownDeadline(snapshot, policy, now).at, now + 800000);
  const early = { ...policy, smartFeedThreshold: 20 };
  assert.deepEqual(ownDeadline(snapshot, early, now), { key: 'smartFeed', at: now + 600000 });
  assert.equal(ownDeadline(snapshot, { ...early, growGrass: true }, now).at, now + 800000);
  assert.equal(chooseSmartFeed(early, state({ facilities: snapshot.facilities })).reason, 'grass_sufficient');
});

test('waits for confirmed empty machines and fills capacity regardless of occupancy', () => {
  const machine100 = machine();
  for (const remaining of [1, 10, 99]) {
    const nearEmpty = machine('22', remaining, 100, '1');
    const blocked = room();
    blocked.ranch.animals[0].grassBlocked = true;
    assert.deepEqual(chooseSmartFeed(smart, state({ facilities: [blocked, nearEmpty], goods: null })), { reason: 'grass_sufficient' });
  }
  assert.deepEqual(chooseSmartFeed(smart, state({ facilities: [room('11', 1, 3), machine100], grass: '100' })).selected, add('22', 100));
  assert.deepEqual(chooseSmartFeed(smart, state({ facilities: [room(), machine100], grass: '33' })).selected, buy(67));
  assert.deepEqual(chooseSmartFeed(smart, state({ facilities: [room(), machine100], grass: '33', gold: '0' })).selected, add('22', 33));
  assert.equal(chooseSmartFeed(smart, state({ facilities: [room('11', 0), machine100] })).reason, 'no_animals');
  assert.equal(chooseSmartFeed(smart, state({ facilities: [room(), machine('22', 100)] })).reason, 'grass_sufficient');
  assert.equal(chooseSmartFeed(smart, state({ facilities: [room(), { ...machine100, feed: null }] })).reason, 'facility_unconfirmed');
  assert.equal(chooseSmartFeed(smart, state({ facilities: [room(), { ...machine100, feed: { count: 0, status: 0 } }] })).reason, 'facility_unconfirmed');
  for (const upgradeState of [1, 2]) {
    const active = { ...machine100, upgradeState, upgrade: { canComplete: false, nextCapacity: 400 } };
    assert.deepEqual(chooseSmartFeed(smart, state({ facilities: [room(), active], grass: '200' })).selected, add('22', 100));
  }
  assert.equal(chooseSmartFeed(smart, state({ facilities: [room(), { ...machine100, upgradeState: 9 }] })).reason, 'facility_unconfirmed');
  const ready = { ...machine100, upgradeState: 2, upgrade: { canComplete: true } };
  assert.equal(chooseSmartFeed(smart, state({ facilities: [room(), ready], grass: '100' })).selected.action, 'addGrass');
  const incomplete = room();
  incomplete.ranch.animals.length = 0;
  assert.equal(chooseSmartFeed(smart, state({ facilities: [incomplete, machine100] })).reason, 'facility_unconfirmed');
});

test('prefers verified urgent machines and buys a single shared shortfall within exact shop and wallet bounds', () => {
  const facilities = [room('11', 4), machine('22', 1, 100, '2'), machine('23', 0, 7), machine('24', 0, 6)];
  const existing = chooseSmartFeed(smart, state({ facilities, grass: '7', goods: null }));
  assert.deepEqual(existing, { selected: add('23', 7), urgent: true });
  assert.deepEqual(chooseSmartFeed(smart, state({ facilities, goods: null })), { needsShop: true });
  assert.deepEqual(chooseSmartFeed(smart, state({ facilities })).selected, buy(13));
  const packs = [card({ reward: { id: '7001', count: '2' }, remaining: '4' })];
  assert.deepEqual(chooseSmartFeed(smart, state({ facilities, goods: packs })).selected, buy(4));
  assert.deepEqual(chooseSmartFeed(smart, state({ facilities, goods: packs, gold: '130' })).selected, buy(2));
  assert.equal(chooseSmartFeed(smart, state({ facilities, goods: packs, gold: '59' })).reason, 'insufficient_balance');
  assert.equal(chooseSmartFeed(smart, state({ facilities, goods: [card({ remaining: '0', available: false })] })).reason, 'shop_limit');
  assert.equal(chooseSmartFeed(smart, state({ facilities, goods: [card(), card()] })).reason, 'shop_unconfirmed');
  assert.equal(chooseSmartFeed(smart, state({ facilities, goods: [card({ reward: { id: '7001', count: '14' } })] })).reason, 'grass_pack_exceeds_deficit');
  assert.equal(chooseSmartFeed(smart, state({ facilities, goods: [card({ reward: { id: '7003', count: '1' } })] })).reason, 'no_product');
  assert.deepEqual(chooseSmartFeed(smart, state({ facilities: [room('11', 4), machine('22', 0, 8000)] })).selected, buy(999));
});

let fileSequence = 0;
function fixture({ grass: initialGrass = 0, initialFeed = 10, machineCapacity = 100, beforePrepareDelta = 0, receiptMode = 'complete', afterFeed } = {}) {
  const file = path.join(root, `ledger-${++fileSequence}.json`);
  const writes = [];
  const reads = [];
  const leases = [];
  const ws = {};
  let now = 1800000000000;
  let count = initialFeed;
  let grass = initialGrass;
  let gold = 6000;
  let produce = false;
  let uncertain = false;
  let allow = true;
  let gid = 42;
  let facilityId = 7001001;
  let capacity = machineCapacity;
  let failRefresh = false;
  const feed = () => ({ feed_count: count, consume_rate: 0, remaining_secs: '-1', is_owner: true, status: 3 });
  const cells = () => ({ grid_width: 10, grid_height: 10, facilities: [
    { instance_id: '11', facility_id: 6001002, module_type: 6, state: 1, level: 2, capacity: 4,
      ranch: { ranch_inst_id: '11', husbandry_type: 1, animal_count: 1, capacity: 4,
        animals: [{ ranch_inst_id: '11', animal_inst_id: 1, animal_id: '60001', can_deliver: produce }] } },
    { instance_id: '22', facility_id: facilityId, module_type: 8, state: 1, level: 1, capacity, feed_machine: feed() },
  ] });
  const network = {
    getWs: () => ws, isConnected: () => true, getUserState: () => ({ gid }),
    withRanchScene: (callback, { maxCalls }) => {
      leases.push(maxCalls);
      return callback({ initial: null, assertCurrent() {} });
    },
    sendMsgAsync: async (service, method, body) => {
      const route = Object.values(codec.ROUTES).find(row => row.service === service && row.method === method);
      const request = codec.decode(route.request, body);
      let reply;
      if (method === 'AllCells') {
        if (failRefresh) {
          failRefresh = false;
          throw new Error('synthetic refresh failure');
        }
        if (beforePrepareDelta && reads.filter(read => read === 'AllCells').length === 1) count += beforePrepareDelta;
        reply = cells();
      } else if (method === 'GetBag') reply = { global_scene_id: 2, physical_items: grass ? [{ id: '7001', count: String(grass) }] : [],
        virtual_items: [{ id: '1007', count: String(gold) }] };
      else if (method === 'ShopProfiles') reply = { shop_profiles: [{ shop_id: 6, global_scene_ids: [2] }] };
      else if (method === 'ShopInfo') {
        assert.equal(request.shop_id, '6');
        reply = { goods_list: [{ id: '10001', item_id: '7001', item_count: '1', price: '60', unlocked: true }] };
      } else if (method === 'BuyGoods') {
        writes.push([method, request.num]);
        const quantity = Number(request.num);
        grass += quantity;
        gold -= quantity * 60;
        if (uncertain) {
          gold--;
          throw new Error('fixture buy response lost with another balance change');
        }
        if (receiptMode === 'lost') throw new Error('synthetic missing purchase reply');
        reply = { goods: { id: '10001' }, get_items: [{ id: '7001', count: String(quantity) }],
          cost_items: [{ id: '1007', count: String(quantity * 60) }] };
      } else if (method === 'AddFeed') {
        writes.push([method, request.add_count]);
        assert.equal(request.instance_id, '22');
        assert.equal(request.use_gold, false);
        grass -= request.add_count;
        count += request.add_count;
        if (uncertain) {
          count--;
          throw new Error('fixture feed response lost with an ambiguous machine delta');
        }
        if (receiptMode === 'lost') throw new Error('synthetic missing feeding reply');
        reply = receiptMode === 'incomplete' ? {} : { detail: feed(), consumed: [{ id: '7001', count: String(request.add_count) }] };
        if (receiptMode === 'consumed-in-between') { reply.consumed = []; count--; }
        if (afterFeed) {
          const changes = afterFeed(reply);
          grass += changes?.grassDelta ?? 0;
          count += changes?.machineDelta ?? 0;
          now += changes?.elapsed ?? 0;
          facilityId = changes?.facilityId ?? facilityId;
          capacity = changes?.capacity ?? capacity;
          failRefresh = changes?.failRefresh ?? false;
        }
      } else if (method === 'TriggerProduce') {
        writes.push([method]);
        produce = false;
        reply = { op_results: [{ facility_inst_id: '11', kind: 1, target_id: '1' }] };
      } else throw new Error(`Unexpected fixture RPC: ${method}`);
      if (!route.writing) reads.push(method);
      return { body: codec.encode(route.reply, reply) };
    },
  };
  const make = () => createRanchService({ file: () => file, network, now: () => now, canAutomate: () => allow });
  return { file, make, service: make(), writes, reads, leases, advance: ms => { now += ms; },
    switchPlayer: value => { gid = value; },
    options: ({ feedCount = count, produces = produce, loseReply = uncertain, enabled = allow }) => {
      count = feedCount; produce = produces; uncertain = loseReply; allow = enabled;
    } };
}

test('智能供草保存阈值后重启仍有效，先买当前缺口，余量提高后停止购草和投喂', async () => {
  const f = fixture({ initialFeed: 20, grass: 15 });
  const revised = { ...policy, smartFeedThreshold: 20 };
  assert.equal((await f.service.setAutomation(revised)).ok, true);
  const restored = f.make();
  assert.equal((await restored.getAutomation()).data.policy.smartFeedThreshold, 20);
  f.advance(30000);
  assert.equal((await restored.automate()).data.outcome, 'confirmed');
  assert.deepEqual(f.writes, [['BuyGoods', '65']]);
  f.options({ feedCount: 21 });
  f.advance(30000);
  await restored.automate();
  assert.deepEqual(f.writes, [['BuyGoods', '65']]);
  f.options({ feedCount: 20 });
  f.advance(60000);
  assert.equal((await restored.automate()).data.outcome, 'confirmed');
  assert.deepEqual(f.writes, [['BuyGoods', '65'], ['AddFeed', 80]]);
});

test('scheduler buys only the deficit and uses a later fresh inventory snapshot to add it', async () => {
  const f = fixture({ initialFeed: 0, grass: 15 });
  assert.equal((await f.service.setAutomation(policy)).ok, true);
  f.advance(30000);
  const bought = await f.service.automate();
  assert.equal(bought.data.outcome, 'confirmed', JSON.stringify(bought));
  assert.deepEqual(f.writes, [['BuyGoods', '85']]);
  const feedAt = f.service.schedule().farmAt;
  assert.ok(feedAt > Date.now() && feedAt <= Date.now() + 15_000, 'inventory changes schedule a fresh feeding turn');
  assert.deepEqual(f.leases, [7, 7, 10]);
  const usage = (await f.service.getAutomation()).data.usage;
  assert.equal(usage['smartFeed:buy:1007'], '5100');
  assert.equal(usage['buy:1007'], undefined);
  const reads = f.reads.length;
  assert.equal((await f.service.automate('help')).data.skipped, true);
  assert.equal(f.reads.length, reads);
  f.advance(30000);
  const fed = await f.service.automate();
  assert.equal(fed.data.outcome, 'confirmed', JSON.stringify(fed));
  assert.deepEqual(f.writes, [['BuyGoods', '85'], ['AddFeed', 100]]);
  assert.equal(f.service.schedule().farmAt, Infinity);
  assert.deepEqual(f.leases.slice(3), [7, 5, 10]);
  assert.ok(f.reads.slice(reads).includes('GetBag'));
  assert.ok(!f.reads.slice(reads).includes('ShopInfo'));
  f.advance(300000);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.writes.length, 2);
});

test('operator holding a grass quote, paused automation, and an unknown write each block further writes', async () => {
  const f = fixture({ initialFeed: 0, grass: 100 });
  await f.service.setAutomation(policy);
  f.advance(30000);
  const manual = await f.service.prepare('addGrass', { facilityId: '22', count: 1 });
  assert.equal(manual.ok, true);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.writes.length, 0);
  f.options({ enabled: false });
  f.advance(60000);
  assert.equal((await f.service.automate()).data.skipped, true);
  f.options({ enabled: true, loseReply: true });
  assert.equal((await f.service.automate()).data.outcome, 'unknown');
  assert.deepEqual(f.writes, [['AddFeed', 100]]);
  f.advance(86400000);
  assert.equal((await f.make().automate()).data.skipped, true);
  assert.equal(f.writes.length, 1);
});

test('a starving machine takes one inventory-only turn and hands the deferred rotation slot back', async () => {
  const f = fixture({ grass: 100 });
  f.options({ feedCount: 25 });
  await f.service.setAutomation({ ...policy, produce: true });
  f.advance(30000);
  assert.equal((await f.service.automate()).data.skipped, true);

  f.options({ feedCount: 0, produces: true });
  f.advance(300000);
  assert.equal((await f.service.automate()).data.action, 'addGrass');
  assert.deepEqual(f.writes, [['AddFeed', 100]]);
  f.advance(300000);
  assert.equal((await f.service.automate()).data.action, 'produce');
  assert.deepEqual(f.writes, [['AddFeed', 100], ['TriggerProduce']]);
});

test('a lost grass purchase reply does not start a second purchase or a feed against ambiguous inventory', async () => {
  const f = fixture({ initialFeed: 0, grass: 15 });
  await f.service.setAutomation(policy);
  f.options({ loseReply: true });
  f.advance(30000);
  assert.equal((await f.service.automate()).data.outcome, 'unknown');
  f.advance(86400000);
  assert.equal((await f.make().automate()).data.skipped, true);
  assert.deepEqual(f.writes, [['BuyGoods', '85']]);
});

test('a newly refilled machine cancels an automatic transfer before the write', async () => {
  const f = fixture({ initialFeed: 0, grass: 100, beforePrepareDelta: 1 });
  await f.service.setAutomation(policy);
  f.advance(30000);
  const result = await f.service.automate();
  assert.equal(result.ok, false);
  assert.deepEqual(f.writes, []);
});

test('stock-only feeding waits for zero and observes the reserve and daily allowance', async () => {
  const f = fixture({ initialFeed: 1, grass: 90 });
  await f.service.setAutomation({ ...policy, smartFeed: false, grassEnabled: true, grassReserve: 25, grassDailyLimit: 70 });
  f.advance(60000);
  assert.equal((await f.service.automate()).data.skipped, true);
  f.options({ feedCount: 0 });
  f.advance(60000);
  const fed = await f.service.automate();
  assert.equal(fed.data?.outcome, 'confirmed', JSON.stringify(fed));
  assert.deepEqual(f.writes, [['AddFeed', 65]]);
  assert.equal((await f.service.getAutomation()).data.usage['addGrass:7001'], '65');
  assert.ok(!f.reads.includes('ShopInfo'));
});

test('a high-level empty machine can receive its full capacity from inventory in one write', async () => {
  const f = fixture({ initialFeed: 0, grass: 8000, machineCapacity: 8000 });
  await f.service.setAutomation(policy);
  f.advance(30000);
  const result = await f.service.automate();
  assert.equal(result.data?.outcome, 'confirmed', JSON.stringify(result));
  assert.deepEqual(f.writes, [['AddFeed', 8000]]);
  assert.equal((await f.service.getAutomation()).data.usage['smartFeed:addGrass:7001'], '8000');
});

test('a fresh snapshot with a smaller deficit invalidates the older, larger purchase before sending', async () => {
  const f = fixture({ initialFeed: 0, beforePrepareDelta: 12 });
  await f.service.setAutomation(policy);
  f.advance(30000);
  assert.equal((await f.service.automate()).code, 'RANCH_AUTOMATION_PAUSED');
  assert.deepEqual(f.writes, []);
});


test('fresh before/after records settle missing feed debits and lost replies without a second write', async () => {
  for (const mode of ['incomplete', 'consumed-in-between', 'lost']) {
    const f = fixture({ grass: 15, receiptMode: mode });
    const quote = await f.service.prepare('addGrass', { facilityId: '22', count: 15 });
    const result = (await f.service.execute(quote.data.id)).data;
    assert.equal(result.outcome, 'confirmed', mode);
    assert.equal(result.reconciliation.expectedGrass, '15');
    assert.equal(result.reconciliation.observedGrass, '15');
    assert.equal(result.reconciliation.observedMachine, mode === 'consumed-in-between' ? '14' : '15');
    assert.equal(result.reconciliation.confirmedDebit, undefined);
    assert.match(result.message, /自动核账已确认/);
    assert.equal(result.reconciliation.balanceVerified, true);
    assert.doesNotMatch(result.message, /未确认/);
    const replay = await f.make().execute(quote.data.id);
    assert.equal(replay.data.replayed, true);
    assert.equal(f.writes.length, 1);
  }
  const f = fixture({ initialFeed: 0, grass: 85, receiptMode: 'lost' });
  await f.service.setAutomation(policy); f.advance(30000);
  const bought = (await f.service.automate()).data;
  assert.equal(bought.outcome, 'confirmed');
  assert.equal(bought.reconciliation.observedTickets, '900');
  f.advance(30000);
  assert.equal((await f.service.automate()).data.action, 'addGrass');
  assert.equal(f.writes.filter(([action]) => action === 'BuyGoods').length, 1);
});

const concurrentFeedChanges = { grassDelta: 20, machineDelta: -20 };

test('a complete AddFeed receipt confirms once while the bag rises and the machine falls', async () => {
  const f = fixture({ grass: 15, afterFeed: reply => {
    reply.consumed = [{ id: '7001', count: '6' }, { id: '7001', count: '9' }];
    return concurrentFeedChanges;
  } });
  const quote = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
  const result = (await f.service.execute(quote.id)).data;
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.completed, 15);
  assert.deepEqual(result.costs.map(({ id, count }) => [id, count]), [['7001', '15']]);
  assert.equal(result.reconciliation.confirmedDebit, '15');
  assert.equal(result.reconciliation.grassNetChange, '5');
  assert.equal(result.reconciliation.observedGrass, '-5');
  assert.equal(result.reconciliation.observedMachine, '-5');
  assert.match(result.message, /牧草扣除回执 15.*前后刷新净变化：背包牧草 5，牧草机 -5/);
  assert.equal((await f.make().execute(result.id)).data.replayed, true);
  assert.deepEqual(f.writes, [['AddFeed', 15]]);
});

test('incomplete feed replies require matching net changes and hold a mismatched operation without replay', async t => {
  for (const [name, changeReply] of [
    ['no reply fields', reply => { delete reply.detail; delete reply.consumed; }],
    ['machine only', reply => { delete reply.consumed; }],
    ['debit only', reply => { delete reply.detail; }],
    ['missing feed_count', reply => { delete reply.detail.feed_count; }],
    ['zero debit', reply => { reply.consumed[0].count = '0'; }],
    ['empty item beside a matching debit', reply => { reply.consumed.push({}); }],
  ]) {
    await t.test(name, async () => {
      const f = fixture({ grass: 15, afterFeed: reply => {
        changeReply(reply);
        return concurrentFeedChanges;
      } });
      const q = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
      const result = (await f.service.execute(q.id)).data;
      assert.equal(result.outcome, 'unknown');
      assert.equal(result.reconciliation.confirmedDebit, undefined);
      assert.equal((await f.make().getState()).data.lastOperation.outcome, 'unknown');
      assert.equal((await f.make().execute(q.id)).data.replayed, true);
      assert.deepEqual(f.writes, [['AddFeed', 15]]);
    });
  }
});

test('explicitly conflicting feed replies fail confirmation even with matching net changes', async t => {
  for (const [name, changeReply] of [
    ['wrong debit', reply => { reply.consumed[0].count = '14'; }],
    ['negative debit masked by a larger positive row', reply => {
      reply.consumed[0].count = '16';
      reply.consumed.push({ id: '7001', count: '-1' });
    }],
    ['another item', reply => { reply.consumed.push({ id: '1007', count: '1' }); }],
    ['wrong machine count', reply => { reply.detail.feed_count = 24; }],
    ['machine above capacity', reply => { reply.detail.feed_count = 101; }],
    ['negative machine count', reply => { reply.detail.feed_count = -1; }],
  ]) {
    await t.test(name, async () => {
      const f = fixture({ grass: 15, afterFeed: changeReply });
      const q = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
      const result = (await f.service.execute(q.id)).data;
      assert.equal(result.outcome, 'unknown');
      assert.equal(result.reconciliation.confirmedDebit, undefined);
      assert.equal((await f.make().getState()).data.lastOperation.outcome, 'unknown');
      assert.equal((await f.make().execute(q.id)).data.replayed, true);
      assert.deepEqual(f.writes, [['AddFeed', 15]]);
    });
  }
});

test('the full receipt still needs the same refreshed facility, capacity and observation window', async t => {
  for (const [name, changes] of [
    ['facility changed', { facilityId: 7001002 }],
    ['capacity changed', { capacity: 90 }],
    ['expired reading', { elapsed: 120001 }],
  ]) {
    await t.test(name, async () => {
      const f = fixture({ grass: 15, afterFeed: () => ({ ...concurrentFeedChanges, ...changes }) });
      const q = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
      const result = (await f.service.execute(q.id)).data;
      assert.equal(result.outcome, 'unknown');
      assert.equal(result.reconciliation.confirmedDebit, undefined);
      assert.deepEqual(f.writes, [['AddFeed', 15]]);
    });
  }
});

test('a stored full receipt can settle after a failed refresh only for the original player and with new proof', async () => {
  for (const legacy of [false, true]) {
    const f = fixture({ grass: 15, afterFeed: () => ({ ...concurrentFeedChanges, failRefresh: true }) });
    const q = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
    assert.equal((await f.service.execute(q.id)).data.outcome, 'unknown');
    if (legacy) {
      const ledger = JSON.parse(fs.readFileSync(f.file));
      delete ledger.quotes.find(row => row.id === q.id).feedReceipt.explicitDebit;
      fs.writeFileSync(f.file, JSON.stringify(ledger));
    }
    const restored = f.make();
    f.switchPlayer(43);
    await restored.getState();
    assert.equal(JSON.parse(fs.readFileSync(f.file)).lastOperation.outcome, 'unknown');
    f.switchPlayer(42);
    const result = (await restored.getState()).data.lastOperation;
    assert.equal(result.outcome, legacy ? 'unknown' : 'confirmed');
    assert.equal(result.reconciliation.confirmedDebit, legacy ? undefined : '15');
    assert.equal((await restored.execute(q.id)).data.replayed, true);
    assert.deepEqual(f.writes, [['AddFeed', 15]]);
  }
});

test('unmatched delivery is rechecked read-only after restart; the refreshed ledger releases the hold', async () => {
  const f = fixture({ grass: 15 });
  f.options({ loseReply: true });
  const quote = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
  const pending = (await f.service.execute(quote.id)).data;
  assert.equal(pending.outcome, 'unknown');
  assert.deepEqual([pending.reconciliation.expectedGrass, pending.reconciliation.observedGrass, pending.reconciliation.observedMachine], ['15', '15', '14']);
  assert.equal(pending.reconciliation.checking, true);
  assert.equal((await f.service.acknowledge(quote.id)).code, 'RANCH_AUTO_RECONCILING');
  f.options({ loseReply: false, feedCount: 25 });
  f.advance(30000);
  const restored = f.make();
  await restored.automate();
  const observed = (await restored.getState()).data.lastOperation;
  assert.equal(observed.outcome, 'confirmed');
  assert.equal(observed.reconciliation.observedMachine, '15');
  assert.equal(f.writes.length, 1);
});

test('an old decoded feed response with no bag baseline is archived only after two reads prove its command obsolete', async () => {
  const f = fixture({ grass: 15 });
  f.options({ loseReply: true });
  const q = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
  assert.equal((await f.service.execute(q.id)).data.outcome, 'unknown');
  const data = JSON.parse(fs.readFileSync(f.file));
  const held = data.quotes.find(row => row.id === q.id);
  delete held.feedBefore; delete held.feedReceipt; delete held.result.reconciliation;
  held.result.message = '补草扣除回执未匹配，请核对牧草数量'; data.lastOperation = held.result;
  fs.writeFileSync(f.file, JSON.stringify(data));
  const restored = f.make();
  await restored.automate();
  const one = JSON.parse(fs.readFileSync(f.file)).lastOperation;
  assert.equal(one.outcome, 'unknown');
  assert.equal(one.reconciliation.observedGrass, null);
  f.advance(30000); await restored.automate();
  const end = (await restored.getState()).data.lastOperation;
  assert.equal(end.outcome, 'replanned'); assert.deepEqual(end.costs, []); assert.equal(end.completed, 0);
  assert.equal((await restored.execute(q.id)).data.replayed, true); assert.equal(f.writes.length, 1);
});


test('an overdue feed still rechecks at low frequency and retires a satisfied goal without fabricating an old debit', async () => {
  const f = fixture({ grass: 15 });
  f.options({ loseReply: true });
  const q = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
  assert.equal((await f.service.execute(q.id)).data.outcome, 'unknown');
  const resumed = f.make();
  f.options({ feedCount: 25, loseReply: false });
  f.advance(700000);
  await resumed.automate();
  const reads = f.reads.length;
  await resumed.automate();
  assert.equal(f.reads.length, reads);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).lastOperation.outcome, 'unknown');
  f.advance(600000); await resumed.automate();
  const end = JSON.parse(fs.readFileSync(f.file)).lastOperation;
  assert.equal(end.outcome, 'replanned'); assert.equal(end.completed, 0); assert.equal(f.writes.length, 1);
});

test('lost dashboard responses read the bound feed receipt and only cancel an unused quote', async () => {
  const f = fixture({ grass: 15 });
  const prepared = (await f.service.prepare('addGrass', { facilityId: '22', count: 5 })).data;
  const cancelled = (await f.service.acknowledge({ feedReceiptId: prepared.id })).data;
  assert.equal(cancelled.id, prepared.id); assert.equal(cancelled.outcome, 'not_sent');
  assert.equal((await f.service.execute(prepared.id)).data.outcome, 'not_sent'); assert.equal(f.writes.length, 0);
  const prepared2 = (await f.service.prepare('addGrass', { facilityId: '22', count: 5 })).data;
  const completed = (await f.service.execute(prepared2.id)).data;
  assert.equal(completed.outcome, 'confirmed');
  const replay = (await f.service.acknowledge({ feedReceiptId: prepared2.id })).data;
  assert.equal(replay.outcome, 'confirmed'); assert.equal(f.writes.length, 1);
});

test('unmatched grass delivery eventually fences only its feeder, then a new empty cycle releases that target', async () => {
  const f = fixture({ grass: 60 });
  f.options({ loseReply: true });
  const prepared = (await f.service.prepare('addGrass', { facilityId: '22', count: 15 })).data;
  assert.equal((await f.service.execute(prepared.id)).data.outcome, 'unknown');
  assert.ok(Number.isFinite(f.service.schedule().farmAt));
  f.advance(30000);
  await f.service.automate();
  f.advance(600000);
  const restored = f.make();
  await restored.automate();
  const result = (await restored.getOperation(prepared.id)).data;
  assert.equal(result.outcome, 'replanned');
  assert.equal(result.completed, 0);
  assert.equal(result.reconciliation.checking, false);
  assert.equal((await restored.prepare('addGrass', { facilityId: '22', count: 2 })).code, 'RANCH_TARGET_HELD');
  f.options({ feedCount: 0, loseReply: false });
  await restored.getState();
  assert.equal((await restored.prepare('addGrass', { facilityId: '22', count: 2 })).ok, true);
  assert.deepEqual(f.writes, [['AddFeed', 15]]);
});
