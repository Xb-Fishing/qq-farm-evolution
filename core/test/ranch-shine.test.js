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
    withRanchScene: fn => fn({ assertCurrent() {} }),
    async sendMsgAsync(service, method, body) {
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
        physical_items: [{ id: '67002', count: String(f.bag[67002]) }],
        virtual_items: Object.entries(f.bag).filter(([id]) => id !== '67002').map(([id, amount]) => ({ id, count: String(amount) })) };
      else if (method === 'ActivateFacility') {
        assert.equal(input.instance_id, '20');
        f.closed = false;
        result = { facility: { instance_id: '20', facility_id: 8001001, module_type: 10, state: 1 } };
      }
      else if (method === 'GetLabInfo') result = { quotas: [quota()] };
      else if (method === 'GetRanchDecorPanel') result = { exhibits: [display()] };
      else if (method === 'ResearchAnimal') {
        if (f.used < 3) { f.used++; f.bag[1008] -= 1000; } else { f.paid++; f.bag[1002] -= 30; }
        f.bag[1007] -= f.badCost ? 1081 : 1080;
        f.bag[67002]++;
        result = { quota: quota(), obtained: [{ id: '67002', count: '1' }] };
      } else if (method === 'PlaceAnimal') {
        f.bag[67002]--;
        f.animals.push({ ranch_inst_id: '11', animal_inst_id: 7, animal_id: '60002', slot_index: 1, stage: f.baby ? 1 : 2, grow_ready_at_ms: String(f.clock + 7200000), mutation: { mutation_type: f.type ?? 2 } });
        result = { op_results: [{ kind: 1, target_id: '7', facility_inst_id: '11' }] };
      } else if (method === 'PlaceDecor') {
        f.slot = 1;
        result = { exhibits: [display()] };
      } else throw Error(method);
      return { body: codec.encode(route.reply, result) };
    },
  };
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
