'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranch-shine-'));
process.env.FARM_DATA_DIR = dir;
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const codec = require('../src/services/ranch-codec');
const model = require('../src/services/ranch-model');
const policy = require('../src/services/ranch-policy');
const { createRanchService } = require('../src/services/ranch-service');
const now = 1797724800000;
const uid = '9007199254741031';
let serial = 0;
function setup() {
  const f = { clock: now, used: 0, paid: 0, slot: 0, bag: { 1007: 9000, 1008: 3000, 1002: 50, 1102: 385600, 67002: 0 }, writes: [], animals: [] };
  const quota = () => ({ pine_used: f.used, pine_max: 3, coupon_used: f.paid, coupon_max: 3, coupon_price: 30, reset_at: String(now + 86400000) });
  const display = () => ({ kind: 3, pieces: [{ slot: f.slot, uid: f.slot && f.noPlacedUid ? '0' : uid, item: '2060002', box: { items: [{ id: '2060002', detail: {
    animals: [{ breed: '60002', cub: '67002', glow: { color: { id: 2, score: 80, tier: 2 } } }],
  } }] } }] });
  const socket = {};
  const network = {
    getWs: () => socket, isConnected: () => true, getUserState: () => ({ gid: 42 }),
    getRanchSceneState: () => ({}),
    withRanchScene: async (fn, limits) => {
      let calls = 1;
      const previous = f.sceneCall;
      f.sceneCall = () => { calls++; };
      try { return await fn({ assertCurrent() {} }); }
      finally {
        f.sceneCall = previous;
        (f.sceneCosts ||= []).push({ used: calls + 2, allowed: limits.maxCalls });
      }
    },
    async sendMsgAsync(service, method, body) {
      f.sceneCall?.();
      const route = Object.values(codec.ROUTES).find(r => r.method === method && r.service === service);
      const input = codec.decode(route.request, body);
      if (route.writing) f.writes.push({ method, input });
      if (route.writing && f.error) throw f.error;
      let result;
      if (method === 'AllCells') result = { grid_width: 6, grid_height: 6, facilities: [
        { instance_id: '11', facility_id: 6001002, module_type: 6, state: 1, level: 2, capacity: 4,
          ranch: { ranch_inst_id: '11', capacity: 4, animal_count: f.animals.length, husbandry_type: 1, animals: f.animals } },
        { instance_id: '20', facility_id: 8001001, module_type: 10, state: f.closed ? 3 : 1 },
      ] };
      else if (method === 'GetBag') result = { global_scene_id: 2,
        physical_items: Object.entries(f.bag).filter(([id]) => id.startsWith('67')).map(([id, amount]) => ({ id, count: String(amount) })),
        virtual_items: Object.entries(f.bag).filter(([id]) => !id.startsWith('67')).map(([id, amount]) => ({ id, count: String(amount) })) };
      else if (method === 'ActivateFacility') {
        assert.equal(input.instance_id, '20');
        f.closed = false;
        result = { facility: { instance_id: '20', facility_id: 8001001, module_type: 10, state: 1 } };
      }
      else if (method === 'GetIllustratedListV2') {
        (f.bookRequests ||= []).push(input);
        result = f.book;
      }
      else if (method === 'GetIllustratedLevelListV2') {
        assert.equal(input.type, 102);
        f.readLevels = (f.readLevels || 0) + 1;
        result = f.levels || {};
      }
      else if (method === 'ClaimAllRewardsV2') {
        assert.equal(input.type, 102);
        const awards = f.levels.level_list.filter(row => row.can_claim && !row.claimed);
        result = { total_rewards: awards.flatMap(row => row.rewards), claimed_level_ids: awards.map(row => row.level),
          current_level: f.book.current_level };
        if (!f.stillOpen) {
          for (const row of awards) Object.assign(row, { can_claim: false, claimed: true });
          f.book.has_claimable_reward = false;
        }
        if (f.alter) f.alter(result);
      }
      else if (method === 'GetLabInfo') result = { quotas: [quota()] };
      else if (method === 'GetRanchDecorPanel') {
        if (f.malformedDecor) return { body: Buffer.from([10, 128]) };
        const panel = display();
        result = { exhibits: [f.decor ? f.decor(panel) : panel] };
      }
      else if (method === 'ResearchAnimal') {
        if (f.used < 3) { f.used++; f.bag[1008] -= 1000; } else { f.paid++; f.bag[1002] -= 30; }
        const id = { 60002: 67002, 60003: 67003 }[input.animal_id];
        assert.ok(id);
        f.bag[1007] -= f.badCost ? 1081 : id === 67002 ? 1080 : 2712;
        f.bag[id] = (f.bag[id] || 0) + 1;
        result = { quota: quota(), obtained: [{ id: String(id), count: '1' }] };
      } else if (method === 'PlaceAnimal') {
        f.bag[67002]--;
        f.animals.push({ ranch_inst_id: '11', animal_inst_id: 7, animal_id: '60002', slot_index: 1, stage: f.baby ? 1 : 2, grow_ready_at_ms: String(f.clock + 7200000), ...(f.placedDetail || { mutation: { mutation_type: f.type ?? 2 } }) });
        result = { op_results: [{ kind: 1, target_id: '7', facility_inst_id: '11' }] };
      } else if (method === 'PlaceDecor') {
        f.slot = 1;
        result = { exhibits: [display()] };
      } else throw Error(method);
      return { body: codec.encode(route.reply, result) };
    },
  };
  f.network = network;
  const file = path.join(dir, String(++serial) + '.json');
  f.make = () => createRanchService({ network, file: () => file, now: () => f.clock, quoteNow: () => f.clock, canAutomate: () => true });
  f.api = f.make();
  return f;
}
const result = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r.data; };
const duck = { source: '1008', animalId: '60002' };

test('培育、放养、展示使用独立回执，保留 64 位装扮实例', async () => {
  const f = setup();
  const state = result(await f.api.getState('shine'));
  assert.equal(state.shine.remaining.pine, 3);
  assert.deepEqual(state.shine.animals.map(x => x.tickets), [1080, 2712, 4068, 5640]);
  assert.deepEqual(state.shine.animals[0].missing, []);
  assert.equal(state.shine.gifts, '0');
  assert.equal(state.shine.display.available[0].uid, uid);
  for (const [action, input] of [['research', duck], ['place', { ranchId: '11', itemId: '67002', count: 1 }], ['displayShine', { uid }]]) {
    const quote = result(await f.api.prepare(action, input));
    const receipt = result(await f.api.execute(quote.id));
    assert.equal(receipt.outcome, 'confirmed', JSON.stringify(receipt));
    assert.equal(result(await f.api.execute(quote.id)).replayed, true);
  }
  assert.deepEqual(f.writes.map(x => x.method), ['ResearchAnimal', 'PlaceAnimal', 'PlaceDecor']);
  assert.equal(f.writes[1].input.items[0].shine_cub_item_id, '67002');
  assert.equal(f.writes[2].input.uid, uid);
  assert.equal(f.bag[1002], 50);
  assert.equal(result(await f.api.getState('shine')).shine.display.used, 1);
});

test('剩余松果次数、额度与点券授权在报价和写入前独立复核', async () => {
  const f = setup();
  const quote = result(await f.api.prepare('research', duck));
  f.used = 3;
  assert.notEqual((await f.api.execute(quote.id)).data?.outcome, 'confirmed');
  assert.equal((await f.api.prepare('research', { ...duck, source: '1002' })).ok, false);
  assert.equal(f.writes.length, 0);
  const offer = result(await f.api.prepare('research', { ...duck, source: '1002', allowCoupons: true }));
  assert.equal(result(await f.api.execute(offer.id)).outcome, 'confirmed');
  assert.equal(f.bag[1002], 20);
  f.closed = true;
  assert.equal(result(await f.api.getState('shine')).shine.activation, '20');
  assert.equal((await f.api.prepare('research', duck)).ok, false);
  assert.equal((await f.api.prepare('activateLab', { facilityId: '11' })).ok, false);
  const opening = result(await f.api.prepare('activateLab', { facilityId: '20' }));
  assert.equal(result(await f.api.execute(opening.id)).outcome, 'confirmed');
  assert.equal(result(await f.api.getState('shine')).shine.remaining.coupons, 2);
  f.bag[1102] = 0;
  assert.equal(result(await f.api.getState('shine')).shine.unlocked, false);
});

test('错误扣款不会被当作培育成功，跨重启相同订单不重发', async () => {
  const f = setup();
  f.badCost = true;
  const quote = result(await f.api.prepare('research', duck));
  assert.equal(result(await f.api.execute(quote.id)).outcome, 'unknown');
  assert.equal(result(await f.make().execute(quote.id)).replayed, true);
  assert.equal(f.writes.length, 1);
});

test('培育策略先补缺再比价格，额度、保留量、满栏、装扮偏好独立生效', async () => {
  const f = setup();
  const p = policy.normalizePolicy({ enabled: true, shineResearch: true, shineRaise: true, shineDisplay: true });
  const inspect = (state, key, usage = {}) => policy.inspectAction(p, state, policy.SLOTS.findIndex(s => s.key === key), usage).selected;
  const state = result(await f.api.getState('shine'));
  assert.equal(inspect(state, 'shineResearch').input.animalId, '60002');
  assert.equal(inspect(state, 'shineResearch', { 'research:1008': 1000 }), undefined);
  state.cubs.push({ id: '67002', shineCub: true, husbandryType: 1, count: '1' });
  assert.equal(inspect(state, 'shineResearch').input.animalId, '60003');
  p.shineTicketReserve = 8500;
  assert.equal(inspect(state, 'shineResearch'), undefined);
  assert.equal(inspect(state, 'shineRaise').input.itemId, '67002');
  state.facilities[0].ranch.count = 4;
  assert.equal(inspect(state, 'shineRaise'), undefined);
  assert.equal(inspect(state, 'shineDisplay').input.uid, uid);
  p.shineColor = 1;
  assert.equal(inspect(state, 'shineDisplay'), undefined);
  f.used = 3;
  p.shineTicketReserve = 0;
  assert.equal(inspect(result(await f.api.getState('shine')), 'shineResearch'), undefined);
});

test('自动培育先启用同一培育所，再核对用料，独立处理无背包编号的已放置装扮', async () => {
  const f = setup();
  f.closed = true;
  const settings = { enabled: true, shineResearch: true, shineRaise: false, shineDisplay: false,
    harvest: false, produce: false, clean: false, tasks: false };
  result(await f.api.setAutomation(settings));
  assert.equal(result(await f.api.automate()).outcome, 'confirmed');
  assert.deepEqual(f.writes.map(x => x.method), ['ActivateFacility']);
  f.clock += 300000;
  const breed = result(await f.api.automate());
  assert.equal(breed.outcome, 'confirmed', breed.message);
  assert.deepEqual(f.writes.map(x => x.method), ['ActivateFacility', 'ResearchAnimal']);
  f.clock += 300000;
  await f.api.automate();
  assert.equal(f.writes.length, 2);
  f.noPlacedUid = true;
  const display = result(await f.api.prepare('displayShine', { uid }));
  assert.equal(result(await f.api.execute(display.id)).outcome, 'confirmed');
});

test('重启后托管能自动放养、装扮，已使用的培育预算继续生效', async () => {
  const f = setup();
  const base = { enabled: true, harvest: false, produce: false, clean: false, tasks: false };
  result(await f.api.setAutomation({ ...base, shineResearch: true }));
  assert.equal(result(await f.api.automate()).outcome, 'confirmed');
  f.api = f.make();
  f.clock += 180000;
  await f.api.automate();
  assert.equal(f.writes.length, 1);
  result(await f.api.setAutomation({ ...base, shineRaise: true }));
  assert.equal(result(await f.api.automate()).outcome, 'confirmed');
  result(await f.api.setAutomation({ ...base, shineDisplay: true }));
  assert.equal(result(await f.api.automate()).outcome, 'confirmed');
  assert.deepEqual(f.writes.map(x => x.method), ['ResearchAnimal', 'PlaceAnimal', 'PlaceDecor']);
  assert.equal(f.bag[67002], 0);
});

test('松果培育收到明确拒绝时归还当天额度，下一次可以按预算培育', async () => {
  const f = setup();
  result(await f.api.setAutomation({ enabled: true, shineResearch: true, harvest: false, produce: false, clean: false, tasks: false }));
  f.error = Object.assign(new Error('not active'), { isServerBusinessError: true, serverErrorCode: 42 });
  assert.equal(result(await f.api.automate()).outcome, 'rejected');
  f.error = null;
  f.clock += 300000;
  const breed = result(await f.api.automate());
  assert.equal(breed.outcome, 'confirmed', breed.message);
  assert.equal(f.bag[1008], 2000);
});

test('培育所只显示明确拒绝的错误码和限定原因，不泄露传输层详情，冲突回执保持拦截', async () => {
  const f = setup();
  f.closed = true;
  f.error = Object.assign(new Error('区域尚未解锁 secret-field'), { isServerBusinessError: true, serverErrorCode: 98765 });
  const opening = result(await f.api.prepare('activateLab', { facilityId: '20' }));
  const refusal = result(await f.api.execute(opening.id));
  assert.equal(refusal.outcome, 'rejected');
  assert.match(refusal.message, /区域.*98765/);
  assert.doesNotMatch(JSON.stringify(refusal), /secret-field/);
  assert.equal(result(await f.api.execute(opening.id)).replayed, true);
  assert.equal(f.writes.length, 1);
  f.error.unknown = true;
  const next = result(await f.api.prepare('activateLab', { facilityId: '20' }));
  assert.equal(result(await f.api.execute(next.id)).outcome, 'unknown');
});

test('培育前逐项展示材料缺口，已有闪耀礼包只显示实际可用库存', async () => {
  const f = setup();
  Object.assign(f.bag, { 1007: 1000, 1008: 760, 300001: 2 });
  const state = result(await f.api.getState('shine'));
  assert.equal(state.shine.animals[0].affordable, false);
  assert.deepEqual(state.shine.animals[0].missing, [{ name: '松果', count: 240 }, { name: '金券', count: 80 }]);
  assert.equal(state.shine.gifts, '2');
  assert.equal(state.inventory.find(x => x.id === '300001').name, '闪耀礼包');
  assert.equal(f.writes.length, 0);
});

test('闪耀幼崽先入栏、变异类型仍为零时，按实例和实扣库存核验并在重启后保留来源', async () => {
  const f = setup();
  f.bag[67002] = 1; f.baby = true; f.type = 0;
  const q = result(await f.api.prepare('place', { ranchId: '11', itemId: '67002', count: 1 }));
  const saved = result(await f.api.execute(q.id));
  assert.equal(saved.outcome, 'confirmed');
  assert.equal(saved.snapshot.animals[0].name, '闪耀鸭');
  assert.equal(saved.snapshot.animals[0].mutation.mutation_type, 0);
  f.api = f.make();
  assert.equal(result(await f.api.getState('shine')).animals[0].shineCubId, '67002');
  assert.equal(result(await f.api.execute(q.id)).replayed, true);
  assert.equal(f.writes.length, 1);
  f.animals[0].animal_inst_id = 9;
  assert.equal(result(await f.api.getState('animals')).animals[0].name, '鸭');
  f.animals[0].animal_inst_id = 7;
  assert.equal(result(await f.api.getState('animals')).animals[0].name, '鸭');
});

test('闪耀放养拒绝与断线分开，冲突的变异类型和成长期缺少来源不能认领', async () => {
  for (const scenario of ['refused', 'ambiguous', 'giant', 'grown']) {
    const f = setup();
    f.bag[67002] = 1; f.baby = scenario !== 'grown'; f.type = scenario === 'giant' ? 1 : 0;
    if (['refused', 'ambiguous'].includes(scenario))
      f.error = Object.assign(new Error('货架有产物 private-detail'), { isServerBusinessError: true, serverErrorCode: 56789, unknown: scenario === 'ambiguous' });
    const q = result(await f.api.prepare('place', { ranchId: '11', itemId: '67002', count: 1 }));
    const r = result(await f.api.execute(q.id));
    assert.equal(r.outcome, scenario === 'refused' ? 'rejected' : 'unknown', scenario);
    if (scenario === 'refused') assert.match(r.message, /货架.*56789/);
    assert.doesNotMatch(JSON.stringify(r), /private-detail/);
    assert.equal(result(await f.api.execute(q.id)).replayed, true);
    assert.equal(f.writes.length, 1);
  }
});

test('空位中的可收货架优先，空闲的第二间窝舍仍可用，普通采购不能抢占名额', async () => {
  const f = setup();
  f.bag[67002] = 1;
  const state = result(await f.api.getState('shine'));
  const p = policy.normalizePolicy({ enabled: true, shineRaise: true });
  const inspect = () => policy.inspectAction(p, state, policy.SLOTS.findIndex(s => s.key === 'shineRaise'), {});
  const room = state.facilities.find(f => f.ranch);
  Object.assign(room.ranch, { capacity: 2, count: 1, animals: [{ slot: 2 }], shelves: [{ slot: 1, canCollect: true }] });
  assert.equal(inspect().reason, 'shine_shelf');
  assert.equal(policy.chooseStock(p, state, 1, {}).reason, 'shine_shelf');
  state.facilities.push({ ...room, id: '99', ranch: { ...room.ranch, shelves: [] } });
  assert.equal(inspect().selected.input.ranchId, '99');
  room.ranch.shelves[0].slot = 2;
  assert.equal(inspect().selected.input.ranchId, room.id);
  room.ranch.shelves[0] = { slot: 1, canCollect: false };
  assert.equal(inspect().selected.input.ranchId, room.id);
});

test('闪耀来源只绑定同一账号、窝舍、实例、位置与生长周期', () => {
  const shine = require('../src/services/ranch-shine');
  const data = {};
  const baby = { id: 9, animalId: '60002', slot: 2, ranchId: '11', growReadyAtMs: '1000', mutation: { mutation_type: 0 } };
  const fresh = () => ({ animals: [{ ...baby }] });
  shine.observePlacements(data, fresh(), '10', { itemId: '67002', ranchId: '11', ids: ['9'] });
  const other = fresh();
  shine.observePlacements(data, other, '11');
  assert.equal(other.animals[0].shineCubId, undefined);
  for (const changed of [{ ranchId: '12' }, { slot: 1 }, { animalId: '60004' }, { growReadyAtMs: '2000' }, { mutation: { mutation_type: 1 } }])
    assert.equal(shine.markCub({ ...baby, ...changed }, data.shinePlacements), undefined);
  assert.equal(shine.markCub(fresh().animals[0], data.shinePlacements).itemId, '67002');
  shine.observePlacements(data, { animals: [] }, '10');
  assert.equal(data.shinePlacements, undefined);
});

test('摆放凭据同时核对旧装扮、新展示位、品种、色系与原背包实例', () => {
  const shine = require('../src/services/ranch-shine');
  const piece = (slot, id, score = 80) => ({ slot, uid: id, item: '2060002',
    placed_at_ms: String(slot ? now / 1000 : 0), box: { items: [{ id: '2060002', detail: {
      animals: [{ breed: '60002', cub: '67002', glow: { color: { id: 2, score, tier: 2 } } }],
    } }] } });
  const view = (...pieces) => ({ exhibits: [{ kind: 3, pieces, effects: [] }] });
  const old = piece(2, '0', 75), picked = piece(0, uid), placed = piece(3, '0');
  const display = exhibit => shine.summarize({ exhibit, cells: { facilities: [{
    instance_id: '11', module_type: 10, facility_id: '8001001', state: 1,
  }] } }, 26, now, () => ({ available: '0' }));
  const unsorted = view(piece(0, '4', 10), old, piece(0, '3', 95), piece(0, '2', 95));
  const ranked = display(unsorted);
  assert.deepEqual(ranked.display.entries.map(row => row.score), [10, 75, 95, 95]);
  assert.deepEqual(ranked.display.available.map(row => row.uid), ['2', '3', '4']);
  assert.equal(shine.inspect({ shineColor: 2 }, { shine: ranked }, 'displayShine').selected.input.uid, '2');
  const plan = { action: 'displayShine' };
  const fail = () => { throw new Error('invalid placement'); };
  shine.prepare(plan, { uid }, { shine: display(view(old, picked)) }, null, fail);
  const verify = (ack, after = view(old, placed)) => shine.verify(plan, ack, { exhibit: after }, now, null, fail);
  const saved = display(view(old, placed)).display.entries[1];
  assert.equal(saved.placedAt, now);
  assert.equal(saved.colorName, '紫晶');
  assert.equal(saved.tierName, '流光');
  assert.equal(plan.shineTerms.target.placedAt, null);
  for (const receipt of [{ pieces: [placed] }, view(old, placed), { pieces: [placed], ...view(old, placed) }])
    assert.deepEqual(verify(receipt), []);
  const changed = piece(3, '0');
  changed.box.items[0].detail.animals[0].breed = '60003';
  for (const ack of [{}, { pieces: [piece(3, '333')] }, { pieces: [placed, placed] },
    { pieces: [placed], ...view(old, piece(3, '0', 5)) },
    { pieces: [piece(2, uid)], ...view(old, placed) }, { pieces: [changed], ...view(old, changed) },
    { pieces: [changed], ...view(old, placed) }])
    assert.throws(() => verify(ack), /invalid placement/);
  for (const after of [view(old, placed, picked), view(old, changed), view(placed), view(piece(2, '0', 90), placed),
    view(piece(1, '0', 75), placed), view(old, piece(3, '111')), view(old, piece(3, '0', 5))])
    assert.throws(() => verify(view(old, placed), after), /invalid placement/);
});

const collectSet = { enabled: true, shineResearch: true, shineCollectSet: true,
  harvest: false, produce: false, clean: false, tasks: false };

function addDecor(panel, n) {
  const piece = structuredClone(panel.pieces[0]);
  piece.uid = String(BigInt(uid) + BigInt(panel.pieces.length));
  piece.slot = 0;
  piece.item = '206000' + n;
  const item = piece.box.items[0];
  item.id = piece.item;
  Object.assign(item.detail.animals[0], { breed: '6000' + n, cub: '6700' + n });
  panel.pieces.push(piece);
  return panel;
}

test('按品种收集同时计算已放置、未放置、在养和锁定幼崽，一种只计一次', async () => {
  const f = setup();
  f.slot = 1;
  f.noPlacedUid = true;
  f.decor = panel => addDecor(addDecor(panel, 3), 3);
  const service = require('../src/services/ranch-shine');
  const state = result(await f.api.getState('shine'));
  assert.deepEqual(state.shine.collection.rows.map(x => x.status), ['placed', 'stored', 'missing', 'missing']);
  const p = policy.normalizePolicy(collectSet);
  assert.equal(service.inspect(p, state, 'research').selected.input.animalId, '60004');
  state.cubs.push({ id: '67004', shineCub: true, count: '1', locked: true });
  state.animals.push({ animalId: '60005', shineCubId: '67005', mutation: { mutation_type: 0 } });
  assert.equal(service.inspect(p, state, 'research').reason, 'shine_complete');
  state.animals[0] = { animalId: '60005', mutation: { mutation_type: 2 } };
  assert.equal(service.inspect(p, state, 'research').reason, 'shine_complete');
  state.animals[0].mutation.mutation_type = 1;
  assert.equal(service.inspect(p, state, 'research').selected.input.animalId, '60005');
  const coop = state.facilities.find(row => row.moduleType === 6);
  coop.ranch.count++;
  assert.equal(service.inspect(p, state, 'research').reason, 'shine_collection_unavailable');
  coop.ranch.count--;
  const { ranch } = coop;
  coop.ranch = null;
  assert.equal(service.inspect(p, state, 'research').reason, 'shine_collection_unavailable');
  coop.ranch = ranch;
  state.shine.display.entries[0].known = false;
  assert.equal(service.inspect(p, state, 'research').reason, 'shine_collection_unavailable');
  state.shine.display = null;
  assert.equal(service.inspect(p, state, 'research').reason, 'shine_collection_unavailable');
  assert.equal(service.inspect({ ...p, shineCollectSet: false }, state, 'research').selected.input.animalId, '60002');
  assert.throws(() => policy.normalizePolicy({ ...collectSet, shineAnimal: '60002' }));
  assert.equal(policy.normalizePolicy({ shineResearch: true }).shineCollectSet, false);
});

test('补齐策略的费用须满足上限和留存，不能退回更便宜的已有种类', async () => {
  const f = setup();
  const inspect = (p, state, usage = {}) => require('../src/services/ranch-shine').inspect(
    policy.normalizePolicy({ ...collectSet, ...p }), state, 'research', usage);
  const state = result(await f.api.getState('shine'));
  assert.equal(inspect({}, state).selected.input.animalId, '60003');
  assert.equal(inspect({ shineTicketLimit: 2711 }, state).reason, 'shine_budget');
  assert.equal(inspect({ shineTicketReserve: 6289 }, state).reason, 'shine_budget');
  assert.equal(inspect({}, state, { 'research:1007': 3289 }).reason, 'shine_budget');
  assert.equal(inspect({ shineTicketLimit: 2712, shineTicketReserve: 6288 }, state).selected.input.animalId, '60003');
  f.used = 3;
  const paid = result(await f.api.getState('shine'));
  assert.equal(inspect({}, paid).reason, 'shine_quota');
  assert.equal(inspect({ shineCouponLimit: 29 }, paid).reason, 'shine_budget');
  assert.equal(inspect({ shineCouponLimit: 30 }, paid).selected.input.animalId, '60003');
});

test('自动补齐在真实场景预算内三次读装扮、培育一次，核对扣款及幼崽，重启后不重复', async () => {
  const f = setup(), calls = [];
  const { createGameSceneCoordinator, SCENE_METHOD } = require('../src/runtime/game-scene-coordinator');
  const rpc = f.network.sendMsgAsync;
  const scene = createGameSceneCoordinator({
    now: () => f.clock, identity: () => ({ key: 'shine-collection', connected: true, level: 30, revision: 1 }),
    profile: () => ({ totalLimit: 80, windowCount: 0, perMethodLimit: 5, top: [] }),
    encodeScene: id => Buffer.from([id]), decodeScene: id => ({ global_scene_id: id[0],
      ...(id[0] === 1 ? { farm_scene_ext_data: Buffer.from([1]) } : { big_farm_scene_ext_data: Buffer.from([8, 1]) }) }),
    send: async (s, m, body) => {
      calls.push(m === SCENE_METHOD ? body[0] : m);
      return m === SCENE_METHOD ? { body } : rpc(s, m, body);
    },
  });
  Object.assign(f.network, { withRanchScene: scene.run, sendMsgAsync: scene.send });
  result(await f.api.setAutomation(collectSet));
  const r = result(await f.api.automate());
  assert.equal(r.outcome, 'confirmed', r.message);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].input.animal_id, '60003');
  assert.equal(f.bag[1007], 6288);
  assert.equal(f.bag[67003], 1);
  assert.equal(calls.filter(x => x === 'GetRanchDecorPanel').length, 3);
  assert.deepEqual(calls.slice(calls.indexOf('ResearchAnimal') + 1), ['GetBag', 'GetLabInfo', 1]);
  f.api = f.make();
  f.clock += 180000;
  await f.api.automate();
  assert.equal(f.writes.length, 1);
  const state = result(await f.api.getState('shine'));
  assert.deepEqual(state.shine.collection.rows.map(r => r.status), ['stored', 'cub', 'missing', 'missing']);
});

test('补齐前重新读到目标已入库、已集齐或未知装扮，均零请求写入', async () => {
  for (const mode of ['changed', 'complete', 'unknown']) {
    const f = setup();
    let reads = 0;
    f.decor = panel => {
      reads++;
      if (mode === 'unknown') panel.pieces[0].box = {};
      else if (mode === 'complete') addDecor(addDecor(addDecor(panel, 3), 4), 5);
      else if (reads === 3) addDecor(panel, 3);
      return panel;
    };
    result(await f.api.setAutomation(collectSet));
    await f.api.automate();
    assert.equal(reads, mode === 'changed' ? 3 : 1);
    assert.equal(f.writes.length, 0);
    assert.equal(f.bag[1007], 9000);
  }
});

test('补齐提示与真实额度一致，切换玩家不继承培育授权，也不降级到连续培育', async () => {
  const f = setup();
  result(await f.api.setAutomation({ ...collectSet, shineTicketLimit: 2711 }));
  const paused = result(await f.api.getState('shine')).shine.collection;
  assert.equal(paused.plan.reason, 'shine_budget');
  assert.equal(paused.plan.animalId, null);
  const setting = result(await f.api.setAutomation(collectSet));
  const next = result(await f.api.getState('shine')).shine.collection;
  assert.equal(next.plan.animalId, '60003');
  assert.equal(next.plan.revision, setting.revision);
  assert.equal(f.writes.length, 0);
  f.network.getUserState = () => ({ gid: 43 });
  f.api = f.make();
  const other = result(await f.api.getAutomation()).policy;
  assert.equal(other.shineResearch, false);
  assert.equal(other.shineCollectSet, true);
  await f.api.automate();
  assert.equal(f.writes.length, 0);
  assert.equal(result(await f.api.getState('shine')).shine.collection.plan, undefined);
});

test('手动和原有连续培育不依赖装扮接口，显式指定鸭仍可培育', async () => {
  const f = setup();
  let queries = 0;
  f.decor = panel => { queries++; return panel; };
  const quote = result(await f.api.prepare('research', duck));
  assert.equal(result(await f.api.execute(quote.id)).outcome, 'confirmed');
  f.clock += 180000;
  result(await f.api.setAutomation({ ...collectSet, shineCollectSet: false, shineAnimal: '60002' }));
  assert.equal(result(await f.api.automate()).outcome, 'confirmed');
  assert.equal(f.writes.length, 2);
  assert.equal(queries, 0);
  assert.ok(f.writes.every(x => x.input.animal_id === '60002'));
});

test('装扮按独立展示位读取四小时计数，背包、下一次产出和发放凭据互不代替', () => {
  const { Writer } = require('protobufjs/minimal');
  const shine = require('../src/services/ranch-shine');
  const fourHours = 4 * 3600 * 1000;
  function timer(count, bound = 4, at = now + 16000, step = 14400, tail) {
    const w = Writer.create();
    if (count) w.uint32(8).uint64(count);
    w.uint32(16).uint64(bound);
    if (at) w.uint32(24).uint64(at);
    w.uint32(32).uint64(step);
    if (tail) w.uint32(tail).uint64(1);
    return w.finish();
  }
  function piece(slot, production) {
    return { slot, uid: slot ? '0' : uid, item: '2060002', production, placed_at_ms: String((now - fourHours + 16000) / 1000),
      box: { items: [{ id: '2060002', detail: {
        animals: [{ breed: '60002', cub: '67002', glow: { color: { id: 2, score: 80, tier: 2 } } }],
      } }] } };
  }
  function summary(at, ...pieces) {
    const wire = codec.encode('ExhibitReply', { exhibits: [{ kind: 3, pieces }] });
    const exhibit = codec.decode('ExhibitReply', wire);
    return shine.summarize({ exhibit, cells: { facilities: [{ instance_id: '11', module_type: 10,
      facility_id: '8001001', state: 1 }] } }, 26, at, () => ({ available: '0' }));
  }
  const seen = summary(now, piece(1, timer(0)), piece(2, timer(1)), piece(0, timer(1)));
  assert.deepEqual(seen.display.entries[0].production, { count: 0, nextAt: now + 16000, intervalMs: fourHours });
  assert.equal(seen.display.entries[1].production.count, 1);
  assert.equal(seen.display.entries[2].production, undefined);
  assert.equal(seen.gifts, '0');
  const next = now + 16000 + fourHours;
  const later = summary(now + 20000, piece(1, timer(1, 4, next / 1000, fourHours)), piece(2, timer(4, 4, 0)));
  assert.deepEqual(later.display.entries[0].production, { count: 1, nextAt: next, intervalMs: fourHours });
  assert.deepEqual(later.display.entries[1].production, { count: 4, nextAt: null, intervalMs: fourHours });
  assert.equal(later.gifts, '0');
  for (const bytes of [undefined, Buffer.from([8, 128]), Buffer.alloc(88), timer(5), timer(1, 0), timer(2, 25),
    timer(1, 3, 0), timer(1, 3, now - 61000), timer(1, 3, now + 2 * fourHours), timer(1, 3, next, 0),
    timer(1, 3, now, 14400, 8), timer(1, 3, now, 14400, 40), timer('9007199254741000')]) {
    const view = summary(now, piece(1, bytes));
    assert.equal(view.display.used, 1);
    assert.equal(view.display.entries[0].known, true);
    assert.equal(view.display.entries[0].production, undefined);
    assert.equal(view.gifts, '0');
  }
});

test('次数耗尽时从装扮和背包独立找回现有成体，冲突数据只读且不补种', () => {
  const shine = require('../src/services/ranch-shine');
  const animal = { breed: '60002', cub: '67002', glow: { active: 2, color: { id: 2, score: 86, tier: 2 } } };
  const piece = (id = uid, slot = 0) => ({ slot, uid: id, item: '2060002', box: { items: [
    { id: '2060002', uid: id, detail: { animals: [animal] } },
  ] } });
  const held = piece(), placed = piece('0', 1);
  const panel = (...pieces) => ({ kind: 3, pieces, effects: [] });
  const adult = { id: held.item, count: '1', uid, item_detail: { ranch_product: {
    src_animal_id: animal.breed, shine_item: animal.cub, glow: animal.glow,
  } } };
  const egg = { ...adult, id: '1060002', uid: '123' };
  const state = (exhibits, physical_items = [egg], sceneExhibit) => {
    const raw = { exhibit: exhibits && { exhibits }, sceneExhibit, bag: { physical_items },
      cells: { facilities: [{ instance_id: '11', module_type: 10, facility_id: '8001001', state: 1 }] },
      lab: { quotas: [{ pine_used: 3, pine_max: 3, coupon_used: 3, coupon_max: 3, reset_at: now + 70000 }] } };
    const data = shine.summarize(raw, 32, now, () => ({ available: '0' }));
    assert.equal(data.remaining.pine + data.remaining.coupons, 0);
    return { shine: data, facilities: [], cubs: [], animals: [] };
  };
  const valid = state([panel(held)], [adult, egg]);
  assert.equal(valid.shine.display.entries.length, 1);
  assert.equal(valid.shine.display.available[0].uid, uid);
  assert.equal(shine.collection(valid).count, 1);
  const wrong = { slot: 0, uid: '0', item: '0' };
  for (const args of [
    [[panel(placed, wrong)]], [[{ ...panel(placed), kind: 1 }]], [null, [adult, egg]],
    [[panel(placed, placed)]], [[panel()], [adult]], [[panel({ ...held, uid: '0' })], [adult]],
    [[panel(placed), panel(placed)]], [[panel(held, held)]], [[panel(placed, piece('42', 4))]],
    [[panel(placed), panel(wrong)]], [[panel()], [], panel(placed)], [undefined, [], panel(placed)],
    [[panel(piece('0'))]], [[panel(piece('0'))], [adult]], [[panel(piece('0'))], [], panel(piece('0'))],
  ]) {
    const snapshot = state(...args);
    const view = snapshot.shine.display;
    assert.ok(view?.readOnly);
    assert.equal(view.entries.filter(x => x.name === '闪耀鸭' && x.score === 86 && x.slot < 4).length, 1);
    assert.deepEqual(view.available, []);
    assert.equal(shine.collection(snapshot), null);
    assert.throws(() => shine.prepare({ action: 'displayShine' }, { uid }, snapshot, null,
      code => { throw new Error(code); }), /RANCH_STATE_CHANGED/);
  }
  for (const items of [[egg], [{ ...adult, count: '0' }], [{ ...adult, id: '2060003' }],
    [{ ...adult, item_detail: { ranch_product: { ...adult.item_detail.ranch_product, shine_item: '67003' } } }],
    [{ ...adult, item_detail: { ranch_product: { ...adult.item_detail.ranch_product, glow: null } } }]]) {
    assert.equal(state(null, items).shine.display?.entries.length || 0, 0);
  }
});

test('同次进场的闪耀展示可独立回读，旧副本不能开出放置或补齐报价', async () => {
  const { Writer } = require('protobufjs/minimal');
  const shine = require('../src/services/ranch-shine');
  const panel = { kind: 3, pieces: [{ item: '2060002', slot: 1, box: { items: [{ id: '2060002',
    detail: { animals: [{ breed: '60002', cub: '67002', glow: { color: { id: 1, score: 95, tier: 2 } } }] },
  }] } }] };
  const bytes = codec.encode('Exhibit', panel);
  const initial = Writer.create().uint32(8).uint32(1).uint32(42).bytes(bytes).finish();
  assert.deepEqual(shine.sceneDisplay(initial, codec), codec.decode('Exhibit', bytes));
  for (const other of [null, Buffer.from([42, 128]), Buffer.concat([initial, initial]), Buffer.alloc(512001),
    Writer.create().uint32(42).bytes(codec.encode('Exhibit', { kind: 1 })).finish()]) {
    assert.equal(shine.sceneDisplay(other, codec), null);
  }
  for (const malformedDecor of [true, false]) {
    const f = setup();
    f.network.withRanchScene = fn => fn({ initial, assertCurrent() {} });
    f.malformedDecor = malformedDecor;
    f.decor = () => ({ kind: 3 });
    const snapshot = result(await f.api.getState('shine'));
    assert.equal(snapshot.shine.display.entries[0].name, '闪耀鸭');
    assert.equal(snapshot.shine.display.entries[0].slot, 1);
    assert.equal(snapshot.shine.display.readOnly, true);
    assert.equal(shine.collection(snapshot), null);
    assert.equal(shine.inspect(policy.normalizePolicy(collectSet), snapshot, 'research').reason, 'shine_collection_unavailable');
    assert.equal((await f.api.prepare('displayShine', { uid })).ok, false);
    assert.deepEqual(f.writes, []);
  }
});

test('五色图鉴只在牧场主动查看，历史颜色、当前展示和产出相互独立', async () => {
  const f = setup();
  f.book = { type: 102, current_level: 2, total_progress: 7, next_level_progress: 15, has_claimable_reward: true,
    list: [
      { fruit_id: 2060002, shine: { collected_colors: 2, colors: [
        { color: 5, count: 1, tier: 1, score: 42 }, { color: 1, count: 2, tier: 2, score: 3151 },
      ] } },
      { fruit_id: 2060003, shine: {} },
      { fruit_id: 2060004, unlocked: true },
    ] };
  const initial = result(await f.api.getState('shine'));
  assert.equal(initial.album, undefined);
  assert.equal(f.bookRequests, undefined);
  assert.equal(initial.shine.display.used, 0);
  const state = result(await f.api.getState('album'));
  assert.deepEqual(f.bookRequests, [{ type: 102, rarity: 0 }]);
  assert.equal(state.shine, undefined);
  assert.equal(state.album.canClaim, true);
  assert.equal(state.album.level, 2);
  assert.equal(state.album.points, 7);
  assert.equal(state.album.next, 15);
  const [duck, goose] = state.album.entries;
  assert.equal(state.album.entries.length, 2);
  assert.equal(duck.name, '鸭');
  assert.equal(duck.collected, 2);
  assert.deepEqual(duck.shades.map(s => s.count), [2, 0, 0, 0, 1]);
  assert.deepEqual(duck.shades[0], { color: 1, name: '黄金', count: 2, tier: '流光', score: 3151 });
  assert.equal(goose.collected, 0);
  assert.equal(goose.shades.length, 5);
  assert.deepEqual(f.writes, []);
});

test('图鉴等级不足不请求，错误类型和冲突的颜色明细不能编造成零进度', async () => {
  const low = setup();
  low.bag[1102] = 0;
  assert.equal(result(await low.api.getState('album')).album.unlocked, false);
  assert.equal(low.bookRequests, undefined);
  const item = { fruit_id: 2060002, shine: { colors: [{ color: 1, count: 1 }] } };
  for (const book of [
    { type: 101 }, { type: 102, total_progress: -1 },
    { type: 102, list: [item, item] },
    { type: 102, list: [{ ...item, shine: { colors: [{ color: 1 }, { color: 1 }] } }] },
    { type: 102, list: [{ ...item, shine: { colors: [{ color: 6 }] } }] },
    { type: 102, list: [{ ...item, shine: { colors: [{ color: 1, count: -1 }] } }] },
    { type: 102, list: [{ ...item, shine: { ...item.shine, collected_colors: 4 } }] },
  ]) {
    const f = setup();
    f.book = book;
    const reply = await f.api.getState('album');
    assert.equal(reply.ok, false);
    assert.equal(reply.code, 'RANCH_RESPONSE_MISMATCH');
    assert.deepEqual(f.writes, []);
  }
});

function albumFixture() {
  const f = setup();
  f.book = { type: 102, current_level: 4, total_progress: 100, next_level_progress: 140, has_claimable_reward: true,
    list: [{ fruit_id: 2060002, shine: { colors: [{ color: 3, count: 1 }] } }] };
  f.levels = { current_level: 4, total_progress: 100, level_list: [
    { level: 1, claimed: true, rewards: [{ id: '1007', count: '50' }] },
    { level: 4, point_condition: 95, can_claim: true, rewards: [{ id: '1007', count: '70' }, { id: '1008', count: '1' }] },
    { level: 2, point_condition: 10, can_claim: true, rewards: [{ id: '1007', count: '50' }] },
    { level: 5, point_condition: 140, rewards: [{ id: '1007', count: '100' }] },
  ] };
  return f;
}

const albumOnly = { enabled: true, albumRewards: true, harvest: false, produce: false, clean: false, tasks: false };
test('图鉴等级奖励先核对当前可领等级，汇总同币种，单次手动确认与展示位产出隔离', async () => {
  const f = albumFixture();
  const view = result(await f.api.getState('album'));
  assert.deepEqual(view.album.reward.levels, [2, 4]);
  assert.deepEqual(view.album.reward.items.map(x => [x.id, x.count]), [['1007', '120'], ['1008', '1']]);
  assert.equal((await f.api.prepare('claimAlbum', { type: 101 })).ok, false);
  const q = result(await f.api.prepare('claimAlbum', {}));
  assert.deepEqual(q.costItems, []);
  assert.equal(q.count, 2);
  assert.deepEqual(f.writes, []);
  const completed = result(await f.api.execute(q.id));
  assert.equal(completed.outcome, 'confirmed', completed.message);
  assert.equal(completed.snapshot.album.canClaim, false);
  assert.deepEqual(f.sceneCosts.at(-1), { used: 10, allowed: 10 });
  assert(f.sceneCosts.every(row => row.used <= row.allowed));
  assert.deepEqual(completed.rewards, q.expectedRewards);
  assert.equal(result(await f.make().execute(q.id)).replayed, true);
  assert.equal((await f.api.prepare('claimAlbum', {})).ok, false);
  assert.deepEqual(f.writes, [{ method: 'ClaimAllRewardsV2', input: { type: 102 } }]);
});

test('图鉴单独授权后按原托管调度，手动确认占用时让行，无资格不查等级及不重复发放', async () => {
  const f = albumFixture();
  assert.equal(policy.normalizePolicy({ enabled: true, tasks: true }).albumRewards, false);
  result(await f.api.setAutomation({ ...albumOnly, albumRewards: false }));
  await f.api.automate();
  assert.equal(f.bookRequests, undefined);
  result(await f.api.setAutomation(albumOnly));
  const q = result(await f.api.prepare('claimAlbum', {}));
  await f.api.automate();
  assert.deepEqual(f.writes, []);
  await f.api.cancel(q.id);
  f.clock += 300000;
  const receipt = result(await f.api.automate());
  assert.equal(receipt.outcome, 'confirmed', JSON.stringify(receipt).slice(0, 180));
  const reads = f.readLevels;
  f.clock += 300000;
  await f.api.automate();
  assert.equal(f.readLevels, reads);
  assert.deepEqual(f.writes.map(x => x.method), ['ClaimAllRewardsV2']);
});

test('图鉴等级、积分、资格或奖励变化后旧确认失效，缺明细时保留收集记录', async () => {
  for (const change of [
    f => f.levels.total_progress++,
    f => f.levels.current_level++,
    f => f.levels.level_list.push(f.levels.level_list[1]),
    f => f.levels.level_list[1].claimed = true,
    f => f.levels.level_list[1].level = 6,
    f => f.levels.level_list[1].point_condition = 150,
    f => f.levels.level_list[1].rewards = [],
    f => f.levels.level_list[1].rewards[0].count = '0',
    f => f.levels = null,
  ]) {
    const f = albumFixture();
    change(f);
    const { album } = result(await f.api.getState('album'));
    assert.equal(album.reward, undefined);
    assert.equal(album.entries.length, 1);
    assert.equal((await f.api.prepare('claimAlbum', {})).ok, false);
    assert.deepEqual(f.writes, []);
  }
  for (const change of [
    f => f.book.has_claimable_reward = false,
    f => f.levels.level_list[1].rewards[0].count = '71',
    f => f.levels.level_list[1].level = 3,
  ]) {
    const f = albumFixture();
    const q = result(await f.api.prepare('claimAlbum', {}));
    change(f);
    await f.api.execute(q.id);
    assert.deepEqual(f.writes, []);
  }
});

test('图鉴回执必须逐级、逐物品一致，超时或状态滞后不重发', async () => {
  for (const alter of [
    x => x.current_level = 1,
    x => x.current_level = 5,
    x => x.claimed_level_ids = [4, 4],
    x => x.claimed_level_ids = [4, 3],
    x => x.total_rewards = [],
    x => x.total_rewards[0].count = '69',
    x => x.total_rewards.push({ id: '1007', count: '0' }),
    null,
  ]) {
    const f = albumFixture();
    f.alter = alter;
    f.stillOpen = !alter;
    const q = result(await f.api.prepare('claimAlbum', {}));
    assert.equal(result(await f.api.execute(q.id)).outcome, 'unknown');
    assert.equal(result(await f.make().execute(q.id)).replayed, true);
    assert.equal(f.writes.length, 1);
  }
  const f = albumFixture();
  f.error = new Error('timeout');
  result(await f.api.setAutomation(albumOnly));
  await f.api.automate();
  f.error = undefined;
  for (let i = 0; i < 4; ++i) { f.clock += 300000; await f.api.automate(); }
  assert.equal(f.writes.length, 1);
});

// Construct field 27 independent of the production schema. The adjacent flag
// and the mutation submessage alone do not identify an individual shine cub.
function coopAnimal(n, slot = 1, type = 0, item = 67000 + n, flag = 1) {
  const { Writer } = require('protobufjs/minimal');
  const data = Writer.create().uint32(8).int64(11).uint32(16).int32(slot)
    .uint32(24).int32(70 + slot).uint32(32).int64(60000 + n).uint32(40).int32(1)
    .uint32(80).int64(now + 4320000);
  if (flag) data.uint32(208).int32(flag);
  if (item) data.uint32(216).int64(item);
  if (type !== null)
    data.uint32(242).bytes(Writer.create().uint32(8).int32(type).uint32(64).bool(true).finish());
  const row = codec.decode('AnimalDetail', data.finish());
  if (row.mutation == null) delete row.mutation;
  return row;
}

test('窝舍独立标识四种闪耀幼崽，不依赖面板放养、剩余次数或变异类型', async () => {
  const f = setup();
  f.animals = [2, 3, 4, 5].map((n, i) => coopAnimal(n, i + 1, [0, 2, 0, null][i]));
  f.used = 3;
  f.paid = 3;
  for (const view of ['animals', 'shine', 'animals', 'shine']) {
    f.api = f.make();
    const state = result(await f.api.getState(view));
    assert.deepEqual(state.animals.map(x => x.name), ['闪耀鸭', '闪耀鹅', '闪耀兔子', '闪耀火鸡']);
    assert.deepEqual(state.animals.map(x => x.shineCubId), ['67002', '67003', '67004', '67005']);
    assert.deepEqual(state.animals.map(x => x.mutation?.mutation_type), [0, 2, 0, undefined]);
    assert(state.animals.every(x => x.shineFromScene));
    assert.equal(state.facilities[0].ranch.openSlots, 0);
    if (view === 'shine') {
      assert.deepEqual(state.shine.collection.rows.map(x => x.status), ['stored', 'raising', 'raising', 'raising']);
      assert.equal(state.shine.collection.count, 4);
    }
    for (const row of f.animals) { row.stage = Math.min(3, row.stage + 1); row.grow_ready_at_ms = String(f.clock + 12000); }
  }
  assert.deepEqual(f.writes, []);
});

test('已有闪耀鹅和鸭时补齐只选择新物种，空位换上普通鹅、巨大鹅不会继承', async () => {
  const f = setup();
  const shine = require('../src/services/ranch-shine');
  const next = async () => {
    const state = result(await f.api.getState('shine'));
    return shine.inspect(policy.normalizePolicy(collectSet), state, 'research');
  };
  f.animals = [coopAnimal(3)];
  assert.equal((await next()).selected.input.animalId, '60004');
  f.animals.push(coopAnimal(4, 2, 0, 67004, 0), coopAnimal(5, 3, 0, 67005, 0));
  assert.equal((await next()).reason, 'shine_complete');
  assert.equal((await next()).reason, 'shine_complete');
  for (const type of [0, 1, null]) {
    f.animals[0] = coopAnimal(3, 1, type, 0);
    const state = result(await f.api.getState('animals'));
    assert.equal(state.animals[0].shineCubId, undefined);
    assert.equal(state.animals[0].name, type === 1 ? '巨大鹅' : '鹅');
    assert.equal((await next()).selected.input.animalId, '60003');
  }
  assert.deepEqual(f.writes, []);
});

test('闪耀幼崽编号和品种或变异冲突时，拒用旧来源并保留预算', async () => {
  const shine = require('../src/services/ranch-shine');
  for (const [type, id] of [[0, 67004], [1, 67003], [2, 67002], [0, 67099]]) {
    const f = setup();
    f.animals = [coopAnimal(3, 1, type, id)];
    const state = result(await f.api.getState('shine'));
    const row = state.animals[0];
    assert.equal(row.shineConflict, true);
    assert.equal(row.shineCubId, undefined);
    assert(!row.name.includes('闪耀'));
    assert.equal(shine.markCub(row, [{ ...row, itemId: '67003' }]), undefined);
    assert.equal(state.shine.collection, null);
    assert.equal(shine.inspect(policy.normalizePolicy(collectSet), state, 'research').reason, 'shine_collection_unavailable');
    assert.deepEqual(f.writes, []);
  }
});

test('放养比对服务端幼崽编号，编号冲突时不接受空变异或已变异回执', async () => {
  for (const [type, id, expected] of [[null, '67002', 'confirmed'], [0, '67002', 'confirmed'],
    [0, '67003', 'unknown'], [2, '67003', 'unknown'], [1, '67002', 'unknown']]) {
    const f = setup();
    f.bag[67002] = 1;
    f.baby = true;
    f.placedDetail = { shine_cub_item_id: id, ...(type != null && { mutation: { mutation_type: type } }) };
    const q = result(await f.api.prepare('place', { ranchId: '11', itemId: '67002', count: 1 }));
    const x = result(await f.api.execute(q.id));
    assert.equal(x.outcome, expected);
    assert.equal(result(await f.api.execute(q.id)).replayed, true);
    assert.equal(f.writes.length, 1);
  }
});
