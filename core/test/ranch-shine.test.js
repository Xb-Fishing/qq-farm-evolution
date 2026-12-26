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
      else if (method === 'ClaimDecorRewards') result = f.claim(input, display());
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
      if (method === 'GetBag' && f.extraStacks) result.physical_items.push(...f.extraStacks);
      return { body: codec.encode(route.reply, result) };
    },
  };
  f.network = network;
  const file = path.join(dir, String(++serial) + '.json');
  f.make = () => createRanchService({ network, file: () => file, now: () => f.clock, quoteNow: () => f.clock, wallNow: () => f.clock + (f.wallOffset || 0), canAutomate: () => true });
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

test('闪耀礼包按背包实存计数，不把无日期库存当作零，也不放宽出售和培育条件', async () => {
  const f = setup();
  f.extraStacks = [
    { id: '300001', count: '2', uid: '81', expire_time: '-62135596800' },
    { id: '300001', count: '1', uid: '82', is_locked: true },
    { id: '1008', count: '1000', uid: '83', expire_time: '-62135596800' },
  ];
  f.bag[1008] = 0;
  const state = result(await f.api.getState('shine'));
  const gifts = state.inventory.filter(row => row.id === '300001');
  assert.deepEqual(gifts.map(row => [row.count, row.locked, row.canSell]), [['2', false, false], ['1', true, false]]);
  assert.equal(state.shine.gifts, '3');
  assert.equal(state.shine.animals[0].affordable, false);
  assert.deepEqual(state.shine.animals[0].missing, [{ name: '松果', count: 1000 }]);
  assert.deepEqual(state.giftSlots, []);
  assert.equal(f.writes.length, 0);
});

test('培育前逐项展示材料缺口，已有闪耀礼包显示背包总数', async () => {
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
  }] } }, 26, now, () => ({ total: '0', available: '0' }));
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
      facility_id: '8001001', state: 1 }] } }, 26, at, () => ({ total: '0', available: '0' }));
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
    const data = shine.summarize(raw, 32, now, () => ({ total: '0', available: '0' }));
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
    [[panel(placed), panel(placed)]], [[panel(held, held)]], [[panel(placed, piece('42', 0x80000000))]],
    [[panel(placed), panel(wrong)]], [[panel()], [], panel(placed)], [undefined, [], panel(placed)],
    [[panel(piece('0'))]], [[panel(piece('0'))], [adult]], [[panel(piece('0'))], [], panel(piece('0'))],
  ]) {
    const snapshot = state(...args);
    const view = snapshot.shine.display;
    assert.ok(view?.readOnly);
    assert.equal(view.entries.filter(x => x.name === '闪耀鸭' && x.score === 86).length, 1);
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
test('五色图鉴单行汇总与明细不同，保留已列出的次数、其他动物与独立等级进度', async () => {
  for (const [summary, counts] of [[4, [1]], [1, [3, 1]], [3, []], [12, [2]], [2, [0, 3]]]) {
    const f = albumFixture();
    f.book.list.push({ fruit_id: 2060004, shine: { collected_colors: summary,
      colors: counts.map((count, i) => ({ color: i + 1, count, tier: 2, score: 4200 + i })) } });
    const book = result(await f.api.getState('album')).album;
    assert.deepEqual([book.level, book.points, book.next], [4, 100, 140]);
    const [duck, rabbit] = book.entries;
    assert.equal(duck.collected, 1);
    assert.equal(duck.partial, undefined);
    assert.equal(rabbit.partial, true);
    assert.equal(rabbit.reportedCollected, summary > 5 ? undefined : summary);
    assert.equal(rabbit.collected, counts.filter(n => n > 0).length);
    assert.deepEqual(rabbit.shades.map(x => x.count), Array.from({ length: 5 }, (_, i) => counts[i] || 0));
    if (counts.length) assert.equal(rabbit.shades[0].score, 4200);
    assert.deepEqual(book.reward.levels, [2, 4]);
    assert.deepEqual(f.writes, []);
  }
});

test('颜色明细不足不给图鉴新增领取资格，等级和积分仍须独立匹配', async () => {
  for (const change of [f => { f.book.has_claimable_reward = false; },
    f => { f.levels.total_progress++; }, f => { f.levels.current_level++; }]) {
    const f = albumFixture();
    f.book.list[0].shine.collected_colors = 4;
    change(f);
    const book = result(await f.api.getState('album')).album;
    assert.equal(book.entries[0].collected, 1);
    assert.equal(book.reward, undefined);
    assert.equal((await f.api.prepare('claimAlbum', {})).ok, false);
    result(await f.api.setAutomation(albumOnly));
    await f.api.automate();
    assert.deepEqual(f.writes, []);
  }
});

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

// The entry scene can have a reduced animal record. The independent AllCells
// response is the current player's, within the same scene and request budget.
function pairedCoops(f, animals, count = animals.length) {
  const coop = { instance_id: '11', facility_id: 6001002, module_type: 6, state: 1, level: 2, capacity: 4,
    ranch: { ranch_inst_id: '11', capacity: 4, animal_count: count, husbandry_type: 1, animals } };
  const cells = { grid_height: 6, grid_width: 6, facilities: [coop,
    { instance_id: '20', facility_id: 8001001, module_type: 10, state: 1 }] };
  const initial = codec.encode('SceneData', { homestead_cells: cells });
  const within = f.network.withRanchScene;
  f.network.withRanchScene = (fn, limits) => within(ctx => fn({ ...ctx, initial }), limits);
  const send = f.network.sendMsgAsync;
  f.checked = 0;
  f.network.sendMsgAsync = async (s, method, body) => {
    if (method === 'AllCells') f.checked++;
    return send(s, method, body);
  };
}
test('满窝、次数耗尽、装扮部分返回时从地块详情找回四个在养窝位', async () => {
  const f = setup();
  f.used = f.paid = 3;
  f.animals = [2, 3, 4, 5].map((n, i) => coopAnimal(n, i + 1));
  f.decor = panel => ({ ...panel, pieces: [...panel.pieces, { slot: 0 }] });
  pairedCoops(f, f.animals.map(a => ({ ...a, shine_cub_item_id: '0' })));
  const state = result(await f.api.getState('shine'));
  assert.deepEqual(state.animals.map(x => x.shineCubId), ['67002', '67003', '67004', '67005']);
  assert.deepEqual(state.shine.coopCheck, { complete: true, recovered: 4 });
  assert.equal(state.facilities[0].ranch.openSlots, 0);
  assert.equal(state.shine.display.readOnly, true);
  assert.equal(state.shine.collection, null);
  assert.equal(f.checked, 1);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.sceneCosts, [{ used: 7, allowed: 7 }]);
});
test('窝舍只返回数量时按原窝舍补齐，资料齐全、其他视图或无内嵌地块时不重读', async () => {
  const f = setup();
  f.animals = [coopAnimal(3), coopAnimal(4, 2)];
  pairedCoops(f, [], 2);
  const state = result(await f.api.getState('shine'));
  assert.equal(state.shine.coopCheck.recovered, 2);
  assert.deepEqual(state.animals.map(x => x.shineCubId), ['67003', '67004']);
  assert.equal(state.shine.collection.rows[2].status, 'raising');
  result(await f.api.getState('animals'));
  assert.equal(f.checked, 1);
  const g = setup();
  g.animals = [coopAnimal(4, 1, 2)];
  pairedCoops(g, g.animals);
  result(await g.api.getState('shine'));
  assert.equal(g.checked, 0);
  const h = setup();
  h.animals = [coopAnimal(4, 1, 0, 0)];
  result(await h.api.getState('shine'));
  assert.deepEqual(h.sceneCosts, [{ used: 7, allowed: 7 }]);
});
test('复查时同窝已换动物、改槽、改变出生批次或变异冲突时阻止按缺失品种补购', async () => {
  for (const change of [{ animal_inst_id: 92 }, { slot_index: 2 }, { ranch_inst_id: '88' },
    { grow_ready_at_ms: String(now + 1) }, { animal_id: '60002' }, { mutation: { mutation_type: 1 } }, { shine_cub_item_id: '67003' }]) {
    const f = setup();
    f.animals = [{ ...coopAnimal(4), ...change }];
    pairedCoops(f, [coopAnimal(4, 1, 0, 0)]);
    const state = result(await f.api.getState('shine'));
    assert.equal(state.animals[0].shineCubId, undefined);
    assert.equal(state.shine.coopCheck.complete, false);
    assert.equal(state.shine.collection, null);
    assert.deepEqual(f.writes, []);
  }
});
test('普通同种动物不借用别的窝位的闪耀标识，干净的二次读取可以确认零只', async () => {
  const f = setup();
  f.animals = [coopAnimal(4, 1, 0, 0), coopAnimal(4, 2, 1, 0)];
  pairedCoops(f, f.animals);
  const state = result(await f.api.getState('shine'));
  assert.deepEqual(state.shine.coopCheck, { complete: true, recovered: 0 });
  assert.ok(state.animals.every(row => !row.shineCubId && !row.shineConflict));
  assert.equal(state.shine.collection.rows[2].status, 'missing');
  assert.equal(f.checked, 1);
  assert.deepEqual(f.writes, []);
});


test('只有展示位与成体、缺少外层物品号或成色时保留只读的摆放记录', async () => {
  for (const variant of ['nested', 'brief', 'both', 'untrusted']) {
    const f = setup();
    f.decor = panel => {
      const piece = panel.pieces[0];
      piece.slot = 1;
      piece.placed_at_ms = String(now - 60000);
      if (variant === 'nested') delete piece.item;
      if (variant === 'brief' || variant === 'both') delete piece.box;
      if (variant === 'untrusted') piece.box.items[0].id = '2060004';
      if (variant === 'both') panel.pieces.push({ ...piece, slot: 0 });
      return panel;
    };
    const { shine } = result(await f.api.getState('shine'));
    if (variant === 'untrusted') {
      assert.ok(!shine.display?.entries.length);
      continue;
    }
    assert.ok(shine.display?.readOnly);
    assert.equal(shine.display.used, 1);
    assert.equal(shine.display.entries.length, 1);
    const [entry] = shine.display.entries;
    assert.equal(entry.name, '闪耀鸭');
    assert.equal(entry.slot, 1);
    assert.equal(entry.known, variant === 'nested');
    assert.equal(entry.placedAt, now - 60000);
    assert.deepEqual(shine.display.available, []);
    assert.equal(shine.collection, null);
    assert.deepEqual(f.writes, []);
  }
});
test('装扮位简报必须有摆放凭据和成体编号，缺位、越界、蛋或巨型动物不计入', async () => {
  for (const piece of [
    { slot: 2, item: '2060004' },
    ...['1060002', '67002', '2060001', '2060099'].map(item => ({ item, slot: 1, placed_at_ms: String(now - 60000) })),
    ...[0, -1].map(slot => ({ slot, item: '2060002', placed_at_ms: String(now - 60000) })),
  ]) {
    const f = setup();
    f.decor = panel => ({ ...panel, pieces: [piece] });
    const { shine } = result(await f.api.getState('shine'));
    assert.ok(!shine.display?.entries.length);
    assert.equal(shine.collection, null);
    assert.deepEqual(f.writes, []);
  }
});


test('补齐时复核已在养的鹅，不重复培育已集齐的动物', async () => {
  const f = setup();
  f.animals = [coopAnimal(3)];
  pairedCoops(f, [coopAnimal(3, 1, 0, 0)]);
  f.bag[67004] = 1;
  f.bag[67005] = 1;
  result(await f.api.setAutomation(collectSet));
  const state = result(await f.api.getState('shine'));
  assert.equal(state.shine.collection.rows[1].status, 'raising');
  assert.equal(state.shine.collection.plan.reason, 'shine_complete');
  await f.api.automate();
  assert.deepEqual(f.writes, []);
  assert.ok(f.checked >= 2);
  assert.ok(f.sceneCosts.every(c => c.used <= c.allowed));
});

test('自动补齐在选种、准备和执行时各自核对窝舍，保留两次返场请求', async () => {
  const f = setup();
  f.animals = [coopAnimal(4, 1, 0, 0)];
  pairedCoops(f, f.animals);
  result(await f.api.setAutomation(collectSet));
  const outcome = result(await f.api.automate());
  assert.equal(outcome.outcome, 'confirmed');
  assert.equal(f.checked, 3);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].input.animal_id, '60003');
  assert.ok(f.sceneCosts.every(c => c.used <= c.allowed), JSON.stringify(f.sceneCosts));
  assert.ok(f.sceneCosts.some(c => c.used === 10 && c.allowed === 10));
});

test('缩略场景和完整窝舍要逐栏核对，失败的栏舍不能抹去另一栏舍已证实的种类', () => {
  const shine = require('../src/services/ranch-shine');
  const coop = (id, row) => ({ instance_id: id, facility_id: 6001002, module_type: 6, state: 1, level: 2,
    ranch: { ranch_inst_id: id, capacity: 4, animal_count: 1, husbandry_type: 1, animals: [{ ...row, ranch_inst_id: id }] } });
  const cells = (...facilities) => ({ grid_width: 6, grid_height: 6, facilities });
  const reduced = () => cells(coop('11', coopAnimal(4, 1, 0, 0)), coop('12', coopAnimal(5)));
  const current = reduced();
  const later = cells(coop('12', coopAnimal(5, 1, 0, 0)), coop('11', coopAnimal(4)));
  assert.deepEqual(shine.checkCoops(current, later), { complete: true, recovered: 1 });
  assert.deepEqual(current.facilities.map(f => String(f.ranch.animals[0].shine_cub_item_id)), ['67004', '67005']);
  for (const partial of [cells(), cells(coop('12', coopAnimal(5))), cells(...later.facilities, later.facilities[0]),
    { ...later, grid_width: 7 }, cells({ ...later.facilities[1], level: 3 }, later.facilities[0])]) {
    const prior = reduced();
    assert.equal(shine.checkCoops(prior, partial).complete, false);
    assert.equal(prior.facilities[1].ranch.animals[0].shine_cub_item_id, '67005');
  }
});

test('单只省略栏号时只用所属窝舍，复核回包损坏时保留原画面并暂停补齐', async () => {
  for (const malformed of [false, true]) {
    const f = setup();
    f.animals = [{ ...coopAnimal(4), ranch_inst_id: '0' }];
    pairedCoops(f, [{ ...coopAnimal(4, 1, 0, 0), ranch_inst_id: '0' }]);
    const send = f.network.sendMsgAsync;
    if (malformed) f.network.sendMsgAsync = async (s, m, b) => m === 'AllCells'
      ? { body: Buffer.from([34, 128]) } : send(s, m, b);
    const state = result(await f.api.getState('shine'));
    assert.equal(state.shine.coopCheck.complete, !malformed);
    assert.equal(state.animals[0].ranchId, '11');
    assert.equal(state.animals[0].shineCubId, malformed ? undefined : '67004');
    assert.equal(state.shine.collection === null, malformed);
    assert.equal(state.shine.display.entries[0].known, true);
    assert.deepEqual(f.writes, []);
  }
});

test('复核遇到连接失效时不继续读旧展示位或执行操作', async () => {
  const f = setup(), calls = [];
  pairedCoops(f, [coopAnimal(4, 1, 0, 0)]);
  const send = f.network.sendMsgAsync;
  f.network.sendMsgAsync = async (s, m, b) => {
    calls.push(m);
    if (m === 'AllCells') throw Object.assign(Error('reconnected'), { code: 'RANCH_SESSION_CHANGED' });
    return send(s, m, b);
  };
  assert.equal((await f.api.getState('shine')).ok, false);
  assert.equal(calls.at(-1), 'AllCells');
  assert.deepEqual(f.writes, []);
});

function displayPiece(position, { brief = false, slot = position } = {}) {
  const n = position + 1;
  const animal = { breed: '6000' + n, cub: '6700' + n,
    ...(!brief && { glow: { color: { id: n, score: 80, tier: 2 } } }) };
  const id = '206000' + n;
  return { slot, item: id, uid: String(BigInt(uid) + BigInt(position)),
    ...(slot && { placed_at_ms: String(now - 60000) }),
    box: { items: [{ id, detail: { animals: [animal] } }] } };
}
function displayScene(...panels) {
  const writer = require('protobufjs/minimal').Writer.create().uint32(8).uint32(1);
  for (const panel of panels) writer.uint32(42).bytes(codec.encode('Exhibit', panel));
  return writer.finish();
}

test('装扮列表把同一件成体列为库存，进场有明确摆放位时，三件都只计入展示', async () => {
  for (const brief of [false, true]) {
    const f = setup();
    f.used = 3;
    const pieces = [1, 2, 3].map(n => displayPiece(n, { brief }));
    const initial = displayScene({ kind: 3, pieces });
    f.network.withRanchScene = fn => fn({ initial, assertCurrent() {} });
    f.decor = panel => ({ ...panel, pieces: [1, 2, 3].map(n => displayPiece(n, { slot: 0 })) });
    const state = result(await f.api.getState('shine'));
    const view = state.shine.display;
    assert.equal(view.used, 3);
    assert.equal(view.entries.length, 3);
    assert.deepEqual(view.entries.map(x => x.slot), [1, 2, 3]);
    assert.deepEqual(view.entries.map(x => x.name), ['闪耀鸭', '闪耀鹅', '闪耀兔子']);
    assert.equal(view.readOnly, true);
    assert.deepEqual(view.available, []);
    assert.deepEqual(view.slotSources, { panel: [], scene: [1, 2, 3] });
    assert.equal(state.shine.collection, null);
    assert.equal((await f.api.prepare('displayShine', { uid: pieces[0].uid })).ok, false);
    assert.deepEqual(f.writes, []);
  }
});

test('入库三件和已展示三件可以共存，成体盒缺少成色、物品号或明细只按位置列出', async () => {
  const f = setup();
  f.decor = panel => {
    const shown = [3, 1, 2].map(n => ({ ...displayPiece(n, { brief: true }), uid: '0' }));
    delete shown[0].item;
    delete shown[1].box.items[0].detail;
    shown[2].box.items[0].detail.animals[0] = {};
    return { ...panel, pieces: [...[1, 2, 3].map(n => displayPiece(n, { slot: 0 })), ...shown] };
  };
  const state = result(await f.api.getState('shine'));
  const view = state.shine.display;
  assert.equal(view.used, 3);
  assert.equal(view.entries.length, 6);
  assert.deepEqual(view.entries.filter(x => x.slot).map(x => x.slot), [1, 2, 3]);
  assert.deepEqual(view.entries.filter(x => x.slot).map(x => x.known), [false, false, false]);
  assert.deepEqual(view.slotSources, { panel: [1, 2, 3], scene: null });
  assert.equal(view.readOnly, true);
  assert.deepEqual(view.available, []);
  assert.equal(state.shine.collection, null);
  assert.deepEqual(f.writes, []);
});

test('同场有其他装扮分组时只读唯一的闪耀组，重复分组不拼接', () => {
  const shine = require('../src/services/ranch-shine');
  const target = { kind: 3, pieces: [displayPiece(2)] };
  const other = { kind: 1, pieces: [displayPiece(1)] };
  for (const input of [[other, target], [target, other]]) {
    const panel = shine.sceneDisplay(displayScene(...input), codec);
    assert.deepEqual(panel?.pieces.map(row => row.slot), [2]);
  }
  for (const input of [[other], [target, target], [target, other, target]]) {
    assert.equal(shine.sceneDisplay(displayScene(...input), codec), null);
  }
});

test('展示简报有矛盾成体、明细、缺少时间或时间超前时不认作已放置', async () => {
  for (const conflict of [
    x => { x.box.items[0].id = '2060003'; },
    x => { x.box.items[0].detail.animals[0].cub = '67004'; },
    x => { x.box.items[0].detail.animals[0].breed = '60003'; },
    x => { x.box.items.push(x.box.items[0]); },
    x => { x.box.items[0].detail.animals.push({}); },
    x => { x.placed_at_ms = '0'; },
    x => { x.placed_at_ms = String(now + 86400000); },
  ]) {
    const f = setup(), row = displayPiece(1, { brief: true });
    conflict(row);
    f.decor = panel => ({ ...panel, pieces: [row] });
    const state = result(await f.api.getState('shine'));
    assert.ok(!state.shine.display?.entries.length);
    assert.equal(state.shine.collection, null);
    assert.deepEqual(f.writes, []);
  }
});

test('进场有展示位但成体互斥，后读空面板也不能继续托管补买或放置', async () => {
  const f = setup(), row = displayPiece(2, { brief: true });
  row.box.items[0].id = '2060004';
  const initial = displayScene({ kind: 3, pieces: [row] });
  f.network.withRanchScene = fn => fn({ initial, assertCurrent() {} });
  f.decor = panel => ({ ...panel, pieces: [] });
  const state = result(await f.api.getState('shine'));
  assert.equal(state.shine.display?.readOnly, true);
  assert.deepEqual(state.shine.display.slotSources, { panel: [], scene: [2] });
  assert.equal(state.shine.display.entries.length, 0);
  assert.equal(state.shine.collection, null);
  assert.equal(require('../src/services/ranch-shine').inspect(policy.normalizePolicy(collectSet), state, 'research').reason,
    'shine_collection_unavailable');
  assert.deepEqual(f.writes, []);
});

function activeColors(quantities = [0, 2, 1, 0, 0]) {
  return quantities.map((count, index) => ({ color: index + 1, count, value: count * 200 }));
}

function looseAdult(n, color, score, slot = 0) {
  const row = displayPiece(n - 1, { slot });
  row.uid = '0';
  row.placed_at_ms = String(now - 28800000 - score);
  row.box.items[0].detail.animals[0].glow.color = { id: color, tier: 2, score };
  return row;
}

function sampledDisplay(primary, scene) {
  const shine = require('../src/services/ranch-shine');
  const wire = (type, obj) => codec.decode(type, codec.encode(type, obj));
  const raw = {
    cells: { facilities: [{ instance_id: '11', module_type: 10, facility_id: '8001001', state: 1 }] },
    ...(primary && { exhibit: wire('ExhibitReply', { exhibits: [{ kind: 3, ...primary }] }) }),
    ...(scene && { sceneExhibit: wire('Exhibit', { kind: 3, ...scene }) }),
  };
  return shine.summarize(raw, 32, now, () => ({ total: '0', available: '0' }));
}

test('三件库存与三件正在加成的装扮分开统计，缺少位号不能推断品种或自动补齐', () => {
  const held = [displayPiece(3, { slot: 0 }), displayPiece(4, { slot: 0 }), {
    ...displayPiece(4, { slot: 0 }), uid: '22',
  }];
  const effects = activeColors();
  for (const [main, scene] of [
    [{ pieces: held, effects }, { pieces: [], effects }],
    [{ pieces: held, effects }, null],
    [{ pieces: held }, { pieces: [], effects }],
    [{ pieces: [{ slot: 0 }, ...held], effects }, { effects: [...effects].reverse() }],
  ]) {
    const shine = sampledDisplay(main, scene);
    const view = shine.display;
    assert.equal(view.used, 3);
    assert.equal(view.readOnly, true);
    assert.equal(view.unnamed, 3);
    assert.deepEqual(view.entries.map(x => x.name), ['闪耀兔子', '闪耀火鸡', '闪耀火鸡']);
    assert.ok(view.entries.every(row => !row.slot && !row.unnumbered && !row.production));
    assert.deepEqual(view.effects.map(row => [row.name, row.count, row.value]),
      [['牧场经验', 2, 400], ['生长提速', 1, 200]]);
    assert.deepEqual(view.available, []);
    assert.equal(shine.gifts, '0');
    assert.equal(require('../src/services/ranch-shine').collection({ shine }), null);
  }
});

test('展示编号可超过容量，真正缺少编号的成体单独保留记录', () => {
  const full = Buffer.from([8, 2, 16, 2, 32, 192, 112]);
  const pieces = [looseAdult(2, 2, 72), looseAdult(3, 3, 82, 8), looseAdult(5, 2, 92, 12)];
  pieces[0].production = full;
  const held = displayPiece(3, { slot: 0 });
  const effects = activeColors();
  const view = sampledDisplay({ pieces: [held, ...pieces], effects }, { pieces: [...pieces].reverse(), effects }).display;
  assert.equal(view.used, 3);
  assert.equal(view.entries.length, 4);
  assert.equal(view.readOnly, true);
  assert.equal(view.unnamed || 0, 0);
  assert.deepEqual(view.slotSources, { panel: [8, 12], scene: [8, 12] });
  assert.deepEqual(view.entries.filter(row => row.unnumbered).map(row => row.name), ['闪耀鸭']);
  const current = view.entries.filter(row => row.slot || row.unnumbered);
  assert.deepEqual(current.map(row => row.name).sort(), ['闪耀火鸡', '闪耀鸭', '闪耀鹅'].sort());
  assert.deepEqual(current.map(row => row.slot), [8, 12, 0]);
  assert.ok(current.every(row => row.placedAt > 0));
  assert.equal(current.find(row => row.name === '闪耀鸭').production.count, 2);
  const solo = sampledDisplay({ pieces: [pieces[0]] }).display;
  assert.equal(solo.used, 1);
  assert.equal(solo.entries[0].unnumbered, true);
  assert.equal(solo.entries[0].production.nextAt, null);
  assert.deepEqual(solo.available, []);
});

test('第三件缺少外层编号时，按有摆放时间的成体明细核对，不能用同色库存代替', () => {
  const effects = activeColors([0, 1, 2, 0, 0]);
  const held = displayPiece(2, { slot: 0 });
  const other = [looseAdult(3, 3, 80, 8), looseAdult(5, 2, 32, 14)];
  const third = looseAdult(4, 3, 56, 17);
  const product = third.box.items[0];
  product.detail.animals[0].product = third.item;
  delete product.id;
  delete third.item;
  const panel = { effects, pieces: [...other, third, held] };
  const current = () => sampledDisplay(panel, { ...panel, pieces: [...panel.pieces].reverse() }).display;
  const view = current();
  assert.deepEqual(view.entries.map(row => [row.name, row.slot]), [
    ['闪耀鹅', 8], ['闪耀火鸡', 14], ['闪耀兔子', 17], ['闪耀鹅', 0],
  ]);
  assert.equal(view.used, 3);
  assert.equal(view.unnamed, undefined);
  assert.equal(view.readOnly, true);
  assert.deepEqual(view.available, []);
  for (const bad of ['1060004', '2060003', '0']) {
    product.detail.animals[0].product = bad;
    assert.equal(current().unnamed, 1);
    assert.ok(!current().entries.some(row => row.slot === 17));
  }
});

test('未编号的第三件有独立产出和成体，无成色仍显示，库存编号或缺少产出时不能挪用', () => {
  const effects = activeColors([0, 1, 2, 0, 0]);
  const shown = [looseAdult(3, 3, 80, 8), looseAdult(5, 2, 32, 14)];
  const brief = { slot: 0, item: '2060002', placed_at_ms: String(now - 36000000),
    production: Buffer.from([8, 2, 16, 2, 32, 192, 112]) };
  const read = row => sampledDisplay({ pieces: [...shown, row], effects }, { pieces: [row], effects }).display;
  const view = read(brief);
  assert.equal(view.used, 3);
  assert.equal(view.unnamed, undefined);
  assert.equal(view.readOnly, true);
  const third = view.entries[2];
  assert.equal(third.name, '闪耀鸭');
  assert.equal(third.unnumbered, true);
  assert.equal(third.known, false);
  assert.equal(third.production.count, 2);
  assert.equal(third.production.nextAt, null);
  const detail = { ...looseAdult(2, 3, 55), placed_at_ms: brief.placed_at_ms };
  for (const [left, right] of [[detail, brief], [brief, detail]]) {
    const rich = sampledDisplay({ pieces: [...shown, left], effects }, { pieces: [right], effects }).display;
    assert.equal(rich.entries.length, 3);
    assert.equal(rich.entries[2].score, 55);
    assert.equal(rich.entries[2].production.count, 2);
    assert.equal(rich.unnamed, undefined);
  }
  for (const patch of [{ uid }, { production: undefined }, { item: '1060002' },
    { placed_at_ms: '0' }, { placed_at_ms: String(now + 120000) }]) {
    const invalid = read({ ...brief, ...patch });
    assert.equal(invalid.unnamed, 1);
    assert.equal(invalid.entries.length, 2);
  }
});

test('已标号与未标号的同一条摆放记录只计一次，独立库存不受影响', () => {
  const placed = looseAdult(2, 2, 72);
  const normal = { ...placed, slot: 2 };
  const effects = activeColors([0, 1, 0, 0, 0]);
  for (const groups of [[normal, placed], [placed, normal]]) {
    const view = sampledDisplay({ pieces: [groups[0]], effects }, { pieces: [groups[1]], effects }).display;
    assert.equal(view.entries.length, 1);
    assert.equal(view.entries[0].slot, 2);
    assert.equal(view.used, 1);
    assert.deepEqual(view.available, []);
  }
});

test('冲突、缺失、超限及不可信的加成不能确认摆放或冒充背包礼包', () => {
  const held = displayPiece(3, { slot: 0 });
  const duplicate = activeColors();
  duplicate[0].color = 2;
  for (const bad of [activeColors([1, 1, 1, 1, 0]), activeColors([0, 0, 3, 0, 0]), duplicate,
    activeColors([0, -1, 0, 0, 0]), activeColors([0, 0, 0, 0, 0]),
    activeColors().map(row => ({ ...row, value: 0 }))]) {
    const snapshot = sampledDisplay({ pieces: [held], effects: activeColors() }, { effects: bad });
    assert.equal(snapshot.display.readOnly, true);
    assert.equal(snapshot.display.used, 0);
    assert.equal(snapshot.display.effects.length, 0);
    assert.equal(snapshot.display.entries.length, 1);
    assert.equal(snapshot.gifts, '0');
  }
  const active = looseAdult(2, 2, 88);
  const timed = { ...active, production: Buffer.from([8, 2, 16, 2, 32, 192, 112]) };
  const nested = structuredClone(timed);
  nested.box.items[0].uid = '555';
  for (const piece of [active, nested, { ...timed, uid }, { ...timed, item: '1060002' },
    { ...timed, placed_at_ms: String(now + 120000) }, { ...timed, production: Buffer.from([8, 128]) }]) {
    const snapshot = sampledDisplay({ pieces: [piece] });
    assert.equal(snapshot.display?.used || 0, 0);
    assert.ok(!snapshot.display?.entries.some(row => row.production || row.unnumbered));
    assert.equal(snapshot.gifts, '0');
  }
});

test('有加成无位号的回包不会生成放置、补购或重复计数，完整快照恢复后仍可正常读取', async () => {
  const f = setup();
  const shine = require('../src/services/ranch-shine');
  const effects = activeColors();
  f.decor = panel => ({ ...panel, effects });
  let state = result(await f.api.getState('shine'));
  assert.equal(state.shine.display.used, 3);
  assert.equal(state.shine.display.unnamed, 3);
  assert.equal(state.shine.collection, null);
  for (const action of ['research', 'displayShine'])
    assert.equal(shine.inspect(policy.normalizePolicy(collectSet), state, action).reason, 'shine_collection_unavailable');
  assert.equal((await f.api.prepare('displayShine', { uid })).ok, false);
  assert.deepEqual(f.writes, []);
  const occupied = [looseAdult(2, 2, 72, 1), looseAdult(3, 3, 82, 2), looseAdult(5, 2, 92, 3)];
  f.decor = panel => ({ ...panel, pieces: [...occupied, ...panel.pieces], effects });
  f.clock += 65000;
  state = result(await f.api.getState('shine'));
  assert.equal(state.shine.display.used, 3);
  assert.ok(!state.shine.display.readOnly);
  assert.equal(state.shine.display.entries.length, 4);
  assert.equal(state.shine.collection.count, 3);
  assert.equal(state.shine.gifts, '0');
});

test('仅有加成时显示总数，有明确背包编号的同色成体仍列入库存', () => {
  const effects = activeColors([0, 1, 0, 0, 0]);
  const empty = sampledDisplay({ pieces: [], effects }, { effects }).display;
  assert.equal(empty.used, 1);
  assert.equal(empty.unnamed, 1);
  assert.deepEqual(empty.entries, []);
  const held = displayPiece(1, { slot: 0 });
  const heldOnly = sampledDisplay({ pieces: [held], effects }).display;
  assert.equal(heldOnly.used, 1);
  assert.equal(heldOnly.unnamed, 1);
  assert.equal(heldOnly.entries[0].uid, held.uid);
  assert.ok(!heldOnly.entries[0].unnumbered && !heldOnly.entries[0].locationUnknown);
  const unlocated = sampledDisplay({ pieces: [{ ...held, uid: '0' }] }).display;
  assert.equal(unlocated.entries[0].locationUnknown, true);
  assert.equal(unlocated.used, 0);
  const wrongBonus = sampledDisplay({ pieces: [looseAdult(3, 3, 73, 1)], effects }).display;
  assert.equal(wrongBonus.effectConflict, true);
  assert.equal(wrongBonus.used, 1);
  assert.deepEqual(wrongBonus.effects, []);
});

test('无位号的两份回包时间或品种相互矛盾时，只显示双方一致的加成数量', () => {
  const effects = activeColors([0, 1, 0, 0, 0]);
  const one = looseAdult(2, 2, 72);
  for (const other of [looseAdult(5, 2, 92), { ...one, placed_at_ms: String(now - 10000) }]) {
    const view = sampledDisplay({ effects, pieces: [one] }, { effects, pieces: [other] }).display;
    assert.equal(view.used, 1);
    assert.equal(view.unnamed, 1);
    assert.equal(view.readOnly, true);
    assert.equal(view.effects[0].count, 1);
    assert.deepEqual(view.entries, []);
  }
});

function giftFixture(stock = [2], next = 0) {
  const f = setup();
  f.stock = stock.slice();
  f.offset = 0;
  f.decor = (panel) => {
    panel.pieces = f.stock.map((count, i) => {
      const piece = structuredClone(panel.pieces[0]);
      const data = require('protobufjs/minimal').Writer.create();
      if (count) data.uint32(8).uint32(count);
      data.uint32(16).uint32(2);
      if (count < 2) data.uint32(24).uint64(next || f.clock + 14400000);
      data.uint32(32).uint32(14400);
      return { ...piece, slot: f.ids?.[i] ?? i + 1, uid: '0', placed_at_ms: String(now - 36000000 + f.offset + i), production: data.finish() };
    });
    if (f.mutate) f.mutate(panel.pieces);
    return panel;
  };
  f.claim = ({ slots }, panel) => {
    assert.equal(slots.length, 1);
    const [slot] = slots;
    const index = f.ids ? f.ids.indexOf(slot) : slot - 1;
    assert.ok(index >= 0 && index < f.stock.length);
    const count = f.stock[index];
    f.stock[index] = 0;
    f.bag[300001] = (f.bag[300001] || 0) + count;
    const receipt = { rewards: [{ id: '300001', count: String(count) }], changes: [f.decor(panel)], collected: [{ slot, count }] };
    if (f.alter) f.alter(receipt);
    return receipt;
  };
  return f;
}
const autoGifts = { enabled: true, harvest: true, produce: false, clean: false, tasks: false, shineDisplay: false,
  shineResearch: false, albumRewards: false, mallGift: false };

test('闪耀礼包按展示位单独领取，确认位号、产出、奖励和牧场背包，原单不会重放', async () => {
  const f = giftFixture([1, 2, 2]);
  f.bag[300001] = 3;
  const view = result(await f.api.getState('shine'));
  assert.deepEqual(view.giftSlots.map(x => [x.slot, x.count]), [[2, 2], [3, 2], [1, 1]]);
  const q = result(await f.api.prepare('claimShineGift', { slot: 2 }));
  assert.deepEqual(q.costItems, []);
  assert.deepEqual(q.expectedRewards.map(x => [x.id, x.count, x.name]), [['300001', '2', '闪耀礼包']]);
  assert.deepEqual(q.gift, view.giftSlots[0]);
  assert.deepEqual([...codec.encode('ShineGiftQuery', { slots: [2] })], [10, 1, 2]);
  const op = result(await f.api.execute(q.id));
  assert.equal(op.outcome, 'confirmed', op.message);
  assert.equal(op.completed, 1);
  assert.deepEqual(op.rewards.map(x => [x.id, x.count]), [['300001', '2']]);
  assert.deepEqual(f.stock, [1, 0, 2]);
  assert.equal(op.snapshot.shine.gifts, '5');
  assert.equal(op.snapshot.shine.display.entries[1].production.count, 0);
  assert.equal(result(await f.api.getState('shine')).shine.gifts, '5');
  await f.make().execute(q.id);
  assert.deepEqual(f.writes, [{ method: 'ClaimDecorRewards', input: { slots: [2] } }]);
  assert.ok(f.sceneCosts.every(x => x.used <= x.allowed), JSON.stringify(f.sceneCosts));
});

test('闪耀礼包跟随自动收获，先领满产再领其余，保留在背包，不依赖培育与放置开关', async () => {
  const f = giftFixture([1, 2]);
  result(await f.api.setAutomation({ ...autoGifts, harvest: false }));
  for (let k = 0; k < 4; k++) { await f.api.automate(); f.clock += 4000; }
  assert.deepEqual(f.writes, []);
  result(await f.api.setAutomation(autoGifts));
  for (let k = 0; k < 8; k++) { await f.api.automate(); f.clock += 4000; }
  assert.deepEqual(f.writes.map(row => [row.method, row.input.slots]), [['ClaimDecorRewards', [2]], ['ClaimDecorRewards', [1]]]);
  assert.equal(f.bag[300001], 3);
  assert.equal(f.bag[1007], 9000);
  assert.ok(f.sceneCosts.every(x => x.used <= x.allowed), JSON.stringify(f.sceneCosts));
});

test('闪耀礼包不按列表顺序猜位号，空位、未解锁、临界点、重复位、未知来源和额外参数都不发送', async () => {
  const bad = [
    f => { f.closed = true; }, f => { f.bag[1102] = 0; }, f => { f.stock[0] = 0; },
    f => { f.mutate = rows => { rows[0].slot = 0; }; },
    f => { f.mutate = rows => { rows.push(rows[0]); }; },
    f => { f.mutate = rows => { rows[0].item = '2060005'; }; },
    f => { f.mutate = rows => { rows[0].production = Buffer.from([8, 128]); }; },
    f => { f.mutate = rows => { delete rows[0].placed_at_ms; }; },
  ];
  for (const change of bad) {
    const f = giftFixture();
    change(f);
    assert.equal((await f.api.prepare('claimShineGift', { slot: 1 })).ok, false);
    assert.equal(f.writes.length, 0);
  }
  const late = giftFixture([1], now + 1000);
  assert.equal((await late.api.prepare('claimShineGift', { slot: 1 })).ok, false);
  const f = giftFixture();
  for (const input of [{}, { slot: 0 }, { slot: '1' }, { slot: 1, count: 9 }, { slot: [1] }, { slot: 1, all: true }])
    assert.equal((await f.api.prepare('claimShineGift', input)).ok, false);
  assert.equal(f.writes.length, 0);
});

test('闪耀礼包确认前已换装扮或产出变化时原单失效，手动预览期间自动收获不能抢领', async () => {
  for (const update of [f => { f.offset++; }, f => { f.stock[0] = 1; }, f => { f.stock[0] = 0; }]) {
    const f = giftFixture();
    result(await f.api.setAutomation(autoGifts));
    const q = result(await f.api.prepare('claimShineGift', { slot: 1 }));
    for (let i = 0; i < 4; i++) { await f.api.automate(); f.clock += 2000; }
    update(f);
    assert.equal((await f.api.execute(q.id)).ok, false);
    assert.equal(f.writes.length, 0);
  }
});

test('闪耀礼包回执缺位、错位、伪造数量、库存未增和位号重复均不能记成到账', async () => {
  for (const alter of [
    (_, reply) => { delete reply.collected; }, (_, reply) => { reply.collected[0].slot = 2; },
    (_, reply) => { reply.collected[0].count = 1; }, (_, reply) => { reply.rewards[0].id = '300002'; },
    (_, reply) => { reply.rewards[0].count = '1'; }, (_, reply) => { reply.collected.push(reply.collected[0]); },
    (_, reply) => { reply.changes = []; }, (_, reply) => { reply.changes[0].pieces[0].slot = 2; },
    (f) => { f.stock[0] = 2; }, (f) => { f.bag[300001] = 0; },
  ]) {
    const f = giftFixture();
    f.alter = reply => alter(f, reply);
    const q = result(await f.api.prepare('claimShineGift', { slot: 1 }));
    const op = result(await f.api.execute(q.id));
    assert.equal(op.outcome, 'unknown');
    assert.equal(op.completed, 0);
    assert.equal(op.rewards?.length || 0, 0);
    await f.make().execute(q.id);
    assert.equal(f.writes.length, 1);
  }
});

test('动物页进场时展示位产出可用于一键收获，提交前以新面板与当前场景共同核对', async () => {
  for (const changed of [false, true]) {
    const f = giftFixture();
    const scene = () => {
      const piece = displayPiece(1);
      const panel = f.decor({ kind: 3, pieces: [piece] });
      if (changed) panel.pieces[0].placed_at_ms = String(now - 120000);
      return displayScene(panel);
    };
    const original = f.network.withRanchScene;
    f.network.withRanchScene = (fn, options) => original(ctx => fn({ ...ctx, initial: scene() }), options);
    const snapshot = result(await f.api.getState('animals'));
    assert.deepEqual(snapshot.giftSlots.map(g => [g.slot, g.count]), [[1, 2]]);
    const q = await f.api.prepare('claimShineGift', { slot: 1 });
    assert.equal(q.ok, !changed);
    if (!changed) assert.equal(result(await f.api.execute(q.data.id)).outcome, 'confirmed');
    assert.equal(f.writes.length, changed ? 0 : 1);
  }
});

test('闪耀礼包领取回执丢失且展示位未变，重启后保留原位防重，其他位继续领取', async () => {
  const f = giftFixture([2, 2]);
  result(await f.api.setAutomation(autoGifts));
  f.error = new Error('timeout');
  for (let i = 0; i < 5 && !f.writes.length; i++) { await f.api.automate(); f.clock += 31000; }
  assert.deepEqual(f.writes.map(x => x.input.slots), [[1]]);
  f.api = f.make();
  delete f.error;
  for (let i = 0; i < 9; i++) { f.clock += 68000; await f.api.automate(); }
  assert.deepEqual(f.writes.map(x => x.input.slots), [[1], [2]]);
  assert.equal((await f.api.prepare('claimShineGift', { slot: 1 })).ok, false);
  assert.equal(f.bag[300001], 2);
  f.stock[0] = 0;
  result(await f.api.getState('shine'));
  f.stock[0] = 2;
  const newQuote = result(await f.api.prepare('claimShineGift', { slot: 1 }));
  assert.equal(result(await f.api.execute(newQuote.id)).outcome, 'confirmed');
  assert.equal(f.bag[300001], 4);
});

test('闪耀礼包单独收入口袋，自动出售不会把未开启礼包当成货架商品', async () => {
  const f = giftFixture();
  const q = result(await f.api.prepare('claimShineGift', { slot: 1 }));
  const op = result(await f.api.execute(q.id));
  const gift = op.snapshot.inventory.find(x => x.id === '300001');
  assert.equal(gift.name, '闪耀礼包');
  assert.equal(gift.count, '2');
  assert.equal(gift.canSell, false);
  assert.deepEqual(model.automaticSaleItems(op.snapshot, false), []);
});

test('动物页进场缺少装扮时从面板补齐闪耀礼包，附加读取失败不影响普通动物和库存', async () => {
  const f = giftFixture();
  const first = result(await f.api.getState('animals'));
  assert.deepEqual(first.giftSlots.map(row => [row.slot, row.count]), [[1, 2]]);
  f.malformedDecor = true;
  const fallback = result(await f.api.getState('animals'));
  assert.equal(fallback.giftSlots, undefined);
  assert.deepEqual(fallback.inventory, first.inventory);
  assert.deepEqual(fallback.animals, first.animals);
  assert.ok(f.sceneCosts.every(x => x.used <= x.allowed), JSON.stringify(f.sceneCosts));
  assert.equal(f.writes.length, 0);
});

test('闪耀礼包附加读取只在进场前额度不足时降级，进场后预算变化不重进', async () => {
  for (const before of [true, false]) {
    const f = giftFixture();
    const reserved = [];
    const original = f.network.withRanchScene;
    const deny = () => { throw Object.assign(new Error('budget'), { code: 'RANCH_BUDGET_BUSY' }); };
    f.network.withRanchScene = (fn, limits) => {
      reserved.push(limits.maxCalls);
      if (before && limits.maxCalls > 5) deny();
      return original(async ctx => {
        const response = await fn(ctx);
        if (!before) deny();
        return response;
      }, limits);
    };
    const view = await f.api.getState('animals');
    assert.equal(view.ok, before);
    if (before) assert.equal(view.data.giftSlots, undefined);
    assert.deepEqual(reserved, before ? [6, 5] : [6]);
    assert.ok(f.sceneCosts.every(x => x.used <= x.allowed));
    assert.equal(f.writes.length, 0);
  }
});

test('换过装扮后用非连续编号逐个领取，三只上限与编号大小无关，满产优先', async () => {
  const f = giftFixture([1, 2, 2]);
  f.ids = [257, 12, 4];
  f.wallOffset = 2300;
  result(await f.api.setAutomation({ ...autoGifts, clean: true, produce: true, tasks: true }));
  const state = result(await f.api.getState('shine'));
  assert.equal(state.shine.display.used, 3);
  assert.equal(state.shine.display.limit, 3);
  assert.deepEqual(state.giftSlots.map(x => x.slot), [4, 12, 257]);
  assert.equal(state.shine.display.readOnly, undefined);
  for (const slot of [4, 12, 257]) {
    const check = f.api.schedule().farmAt - f.wallOffset;
    assert.ok(check >= f.clock && check <= f.clock + 2500);
    f.clock = check;
    const op = result(await f.api.automate());
    assert.equal(op.outcome, 'confirmed', op.message);
    assert.deepEqual(f.writes.at(-1).input.slots, [slot]);
  }
  assert.deepEqual(f.stock, [0, 0, 0]);
  assert.equal(f.bag[300001], 5);
  assert.equal(f.api.schedule().farmAt, f.clock + 14400000 + 500 + f.wallOffset);
  assert.equal(f.writes.length, 3);
  assert.ok(f.sceneCosts.every(x => x.used <= x.allowed));
});

test('自动收获在展示产出到点独立唤醒，普通巡查保留时间，关闭和换连接不沿用', async () => {
  const end = now + 2640000;
  const f = giftFixture([0], end);
  f.ids = [7];
  f.wallOffset = -25000;
  result(await f.api.setAutomation(autoGifts));
  result(await f.api.getState('shine'));
  const due = end + f.wallOffset + 500;
  assert.equal(f.api.schedule().farmAt, due);
  f.clock += 50000;
  await f.api.automate();
  assert.equal(f.api.schedule().farmAt, due);
  assert.deepEqual(f.writes, []);
  result(await f.api.setAutomation({ ...autoGifts, harvest: false }));
  assert.equal(f.api.schedule().farmAt, Infinity);
  result(await f.api.setAutomation(autoGifts));
  assert.equal(f.api.schedule().farmAt, due);
  f.clock = end + 500;
  f.stock[0] = 2;
  f.mutate = rows => {
    if (!f.stock[0]) rows[0].production = require('protobufjs/minimal').Writer.create()
      .uint32(16).uint32(2).uint32(24).uint64(f.clock + 14400000).uint32(32).uint32(14400000).finish();
  };
  assert.equal(result(await f.api.automate()).outcome, 'confirmed');
  assert.deepEqual(f.writes.map(w => w.input.slots), [[7]]);
  assert.equal(f.bag[300001], 2);
  assert.equal(f.api.schedule().farmAt, f.clock + f.wallOffset + 14400500);
  f.network.getWs = () => f.network;
  assert.equal(f.api.schedule().farmAt, Infinity);
});

test('展示位自动领取尊重手动确认和请求预算，回读失败不空转', async () => {
  const f = giftFixture([2]);
  f.ids = [1001];
  result(await f.api.setAutomation(autoGifts));
  result(await f.api.getState('shine'));
  const q = result(await f.api.prepare('claimShineGift', { slot: 1001 }));
  assert.equal(f.api.schedule().farmAt, q.expiresAt);
  await f.api.automate();
  assert.equal(f.writes.length, 0);
  f.clock = q.expiresAt + 1;
  const original = f.network.withRanchScene;
  f.network.withRanchScene = () => { throw Object.assign(new Error('budget'), { code: 'RANCH_BUDGET_BUSY' }); };
  assert.equal((await f.api.automate()).ok, false);
  assert.ok(f.api.schedule().farmAt > f.clock);
  f.clock = f.api.schedule().farmAt;
  f.network.withRanchScene = original;
  f.malformedDecor = true;
  assert.equal((await f.api.automate()).ok, false);
  assert.ok(f.api.schedule().farmAt >= f.clock + 30000);
  f.clock = f.api.schedule().farmAt;
  delete f.malformedDecor;
  assert.equal(result(await f.api.automate()).outcome, 'confirmed');
  assert.deepEqual(f.writes.map(w => w.input.slots), [[1001]]);
});

test('四只或重复编号拒绝领取，编号为零、负数和缺失时不按列表位置发请求', async () => {
  for (const ids of [[4, 5, 6, 7], [9, 9], [0], [-1]]) {
    const f = giftFixture(ids.map(() => 2));
    f.ids = ids;
    result(await f.api.setAutomation(autoGifts));
    const state = result(await f.api.getState('shine'));
    assert.deepEqual(state.giftSlots, []);
    assert.ok(!state.shine.display || state.shine.display.readOnly);
    await f.api.automate();
    assert.equal((await f.api.prepare('claimShineGift', { slot: ids[0] })).ok, false);
    assert.deepEqual(f.writes, []);
  }
});

test('不同装扮的领取回执不能互认，非连续编号按编号核实，与面板顺序无关', async () => {
  const f = giftFixture([2, 2]);
  f.ids = [65536, 13];
  f.mutate = pieces => pieces.reverse();
  f.alter = receipt => { receipt.collected[0].slot = 13; };
  const q = result(await f.api.prepare('claimShineGift', { slot: 65536 }));
  assert.equal(result(await f.api.execute(q.id)).outcome, 'unknown');
  await f.make().execute(q.id);
  assert.deepEqual(f.writes.map(x => x.input.slots), [[65536]]);
});

test('牧场定时器静默期间不抢领，恢复后不依靠动物巡查也能连续收完三只', async () => {
  const f = giftFixture([2, 2, 2]);
  f.ids = [891, 13, 21];
  result(await f.api.setAutomation(autoGifts));
  result(await f.api.getState('shine'));
  const resumeAt = now + 5400000;
  let arm;
  let priority = true;
  const clock = require('../src/services/ranch-scheduler').createRanchScheduler({
    read: f.api.schedule, ready: () => true, now: () => f.clock, run: f.api.automate,
    pauseMs: () => Math.max(0, resumeAt - f.clock), retryMs: () => 6000,
    arm: delay => { arm = f.clock + delay; }, cancel: () => { arm = null; },
    farmStrikeDue: () => priority, onError: assert.fail,
  });
  clock.start();
  assert.equal(arm, resumeAt);
  f.clock += 5000;
  await clock.tick();
  assert.equal(arm, resumeAt);
  f.clock = resumeAt;
  await clock.tick();
  assert.equal(arm, f.clock + 6000);
  assert.equal(f.writes.length, 0);
  priority = false;
  clock.farmTurnEnded();
  for (const slot of [13, 21, 891]) {
    assert.ok(arm > f.clock && arm <= f.clock + 2500);
    f.clock = arm;
    await clock.tick();
    assert.deepEqual(f.writes.at(-1).input.slots, [slot]);
  }
  assert.equal(f.writes.length, 3);
  assert.equal(f.bag[300001], 6);
  assert.equal(arm, f.clock + 14400500);
  clock.stop();
});

test('高编号展示位同样检查场景和面板的身份、时间与产出，冲突不写入', async () => {
  for (const change of ['slot', 'placed_at_ms', 'production']) {
    const f = giftFixture([2]);
    f.ids = [44];
    const original = f.network.withRanchScene;
    const initial = displayScene({ kind: 3, pieces: [{ ...looseAdult(2, 2, 80, 44),
      placed_at_ms: String(now - 36000000), production: Buffer.from([8, 2, 16, 2, 32, 192, 112]),
      [change]: { slot: 45, placed_at_ms: String(now - 36000010), production: Buffer.alloc(0) }[change],
    }] });
    f.network.withRanchScene = (fn, options) => original(ctx => fn({ ...ctx, initial }), options);
    result(await f.api.setAutomation(autoGifts));
    const state = result(await f.api.getState('shine'));
    assert.deepEqual(state.giftSlots, []);
    assert.equal((await f.api.prepare('claimShineGift', { slot: 44 })).ok, false);
    assert.equal(f.writes.length, 0);
  }
});

function slotDrop(at = now + 3600000, count = 0) {
  const writer = require('protobufjs/minimal').Writer.create();
  if (count) writer.uint32(8).uint32(count);
  return writer.uint32(16).uint64(2)
    .uint32(24).uint64(at).uint32(32).uint64(14400).finish();
}

function numberedView(left, right = left) {
  const effects = activeColors([0, 1, 2, 0, 0]);
  const goose = looseAdult(3, 3, 80, 8);
  const turkey = looseAdult(5, 2, 32, 14);
  goose.box.items[0].uid = uid;
  const stock = displayPiece(1, { slot: 0 });
  return sampledDisplay({ pieces: [goose, left, turkey, stock], effects },
    { pieces: [turkey, right, goose], effects }).display;
}

test('展示位 8 和 10 复用成体盒编号，两个位号和各自的礼包计时都保留', () => {
  const rabbit = { ...looseAdult(4, 3, 58, 10), production: slotDrop() };
  rabbit.box.items[0].uid = uid;
  const view = numberedView(rabbit);
  assert.deepEqual(view.entries.map(x => [x.slot, x.name]), [
    [8, '闪耀鹅'], [10, '闪耀兔子'], [14, '闪耀火鸡'], [0, '闪耀鸭'],
  ]);
  assert.equal(view.entries[1].production.nextAt, now + 3600000);
  assert.equal(view.entries[0].production, undefined);
  assert.equal(view.readOnly, true);
  assert.deepEqual(view.available, []);
  assert.equal(view.unnamed, undefined);
});

test('10 号位缺外层物品号，用本位动物和闪耀幼崽核对品种，不借库存或其他位的时间', () => {
  for (const [n, expected] of [[2, '鸭'], [3, '鹅'], [4, '兔子'], [5, '火鸡']]) {
    const row = { ...looseAdult(n, 3, 58, 10), production: slotDrop() };
    delete row.item;
    delete row.box.items[0].id;
    const view = numberedView(row);
    assert.equal(view.used, 3);
    assert.equal(view.unnamed, undefined);
    const entry = view.entries.find(x => x.slot === 10);
    assert.equal(entry?.name, `闪耀${expected}`);
    assert.equal(entry?.colorName, '蓝晶');
    assert.equal(entry?.production?.nextAt, now + 3600000);
    assert.equal(view.readOnly, true);
    assert.deepEqual(view.available, []);
    assert.equal(view.entries.filter(x => x.slot === 0).length, 1);
  }
});

test('同位同次摆放的品种和礼包分开返回时可互补，位号、摆放批次或品种不同不互借', () => {
  const detail = looseAdult(4, 3, 58, 10);
  const timer = { slot: 10, placed_at_ms: detail.placed_at_ms, production: slotDrop() };
  const read = (left, right) => numberedView(left, right).entries.find(x => x.slot === 10);
  for (const [left, right] of [[detail, timer], [timer, detail], [detail, { ...detail, production: slotDrop() }]]) {
    const row = read(left, right);
    assert.equal(row.name, '闪耀兔子');
    assert.equal(row.production?.nextAt, now + 3600000);
  }
  for (const patch of [{ slot: 12 }, { placed_at_ms: String(now - 60000) }, { item: '2060002' },
    { item: '1060004' }, { production: Buffer.from([8, 128]) }]) {
    assert.equal(read(detail, { ...timer, ...patch }).production, undefined);
  }
});

test('只有展示位和实际礼包，保留该位计时，不能凭同色库存补品种或生成领奖资格', () => {
  const piece = { slot: 10, placed_at_ms: String(now - 3600000), production: slotDrop() };
  const view = numberedView(piece);
  const entry = view.entries.find(x => x.slot === 10);
  assert.equal(entry?.known, false);
  assert.equal(entry?.animalId, '');
  assert.equal(entry?.production?.nextAt, now + 3600000);
  assert.equal(view.unnamed, undefined);
  assert.equal(view.readOnly, true);
  assert.equal(require('../src/services/ranch-shine').giftIdentity(entry), null);
  const conflict = looseAdult(4, 3, 58, 10);
  conflict.box.items[0].detail.animals[0].cub = '67003';
  const bad = numberedView({ ...conflict, production: slotDrop() });
  assert.ok(!bad.entries.find(x => x.slot === 10)?.animalId);
  assert.equal(bad.readOnly, true);
});

test('已标号的实际计时可单独读取，缺少摆放时间不补造时间，缺少完整面板不给领取', () => {
  const timed = { slot: 10, production: slotDrop(), item: '2060004' };
  const view = numberedView(timed);
  const entry = view.entries.find(row => row.slot === 10);
  assert.equal(entry.name, '闪耀兔子');
  assert.equal(entry.placedAt, null);
  assert.equal(entry.production.nextAt, now + 3600000);
  assert.equal(view.readOnly, true);
  const panel = { kind: 3, pieces: [{ ...timed, production: Buffer.from([8, 2, 16, 2, 32, 192, 112]) }] };
  const raw = { cells: { facilities: [{ module_type: 10, facility_id: '8001001', state: 1 }] },
    exhibit: { exhibits: [panel] }, sceneExhibit: panel };
  assert.deepEqual(require('../src/services/ranch-shine').giftSlots(raw, 32, now), []);
  for (const patch of [{ placed_at_ms: String(now + 120000) }, { placed_at_ms: '1' }, { production: Buffer.from([8, 128]) }]) {
    assert.ok(!numberedView({ ...timed, ...patch }).entries.find(row => row.slot === 10)?.production);
  }
});

test('展示只用该位的品种或幼崽核验，成体目录的只读匹配不改变培育名单', () => {
  const version = info => {
    const row = { slot: 10, placed_at_ms: String(now - 60000), production: slotDrop(),
      box: { items: [{ detail: { animals: [info] } }] } };
    return numberedView(row).entries.find(entry => entry.slot === 10);
  };
  assert.equal(version({ breed: '60004' }).name, '闪耀兔子');
  assert.equal(version({ cub: '67002' }).name, '闪耀鸭');
  const fromCatalog = version({ breed: '60006', product: '2060006' });
  assert.equal(fromCatalog.name, '闪耀天竺鼠');
  assert.equal(fromCatalog.known, false);
  assert.equal(version({ breed: '60006', product: '1060006' }), undefined);
  assert.equal(version({ breed: '60004', cub: '67002' }), undefined);
  assert.equal(require('../src/services/ranch-shine').breeds.length, 4);
});

test('展示位的幼崽编号是同品种的普通编号时，保留成体与本位产出，不增加自动操作资格', () => {
  for (const [n, name] of [[2, '鸭'], [3, '鹅'], [4, '兔子'], [5, '火鸡']]) {
    const row = { ...looseAdult(n, 3, 4800, 10), production: slotDrop() };
    const animal = row.box.items[0].detail.animals[0];
    animal.cub = animal.breed;
    const view = numberedView(row);
    const entry = view.entries.find(x => x.slot === 10);
    assert.equal(entry?.name, `闪耀${name}`);
    assert.equal(entry.colorName, '蓝晶');
    assert.equal(entry.score, 4800);
    assert.equal(entry.production.nextAt, now + 3600000);
    assert.equal(view.unnamed, undefined);
    assert.equal(view.readOnly, true);
    assert.deepEqual(view.available, []);
    assert.equal(require('../src/services/ranch-shine').giftIdentity(entry), null);
  }
});

test('装扮清单和进场记录同一位都列出成体编号，缺少时间也能认出动物，不能从加成补时间', () => {
  const piece = { slot: 10, item: '2060004' };
  const view = numberedView(piece);
  const entry = view.entries.find(x => x.slot === 10);
  assert.equal(entry?.name, '闪耀兔子');
  assert.equal(entry.known, false);
  assert.equal(entry.placedAt, null);
  assert.equal(entry.production, undefined);
  assert.equal(view.readOnly, true);
  assert.deepEqual(view.available, []);
  for (const other of [{ slot: 10 }, { slot: 10, item: '2060003' }, { slot: 11, item: piece.item }]) {
    assert.ok(!numberedView(piece, other).entries.some(e => e.slot === 10 && e.animalId));
  }
  const solo = sampledDisplay({ pieces: [piece], effects: activeColors([0, 0, 1, 0, 0]) }).display;
  assert.ok(!solo.entries.some(e => e.slot === 10));
});

test('同一展示位的品种互斥时不猜品种，前后两份相同的产出与时间仍可读', () => {
  const shine = require('../src/services/ranch-shine');
  const piece = { ...looseAdult(4, 3, 2300, 10), production: slotDrop() };
  piece.box.items[0].detail.animals[0].cub = '67003';
  const view = numberedView(piece);
  const entry = view.entries.find(e => e.slot === 10);
  assert.equal(entry?.production?.nextAt, now + 3600000);
  assert.equal(entry.name, '闪耀动物');
  assert.equal(entry.animalId, '');
  assert.equal(entry.known, false);
  assert.equal(entry.reportedAdult, '兔子');
  assert.equal(shine.giftIdentity(entry), null);
  const silent = numberedView({ ...piece, production: undefined }).entries.find(e => e.slot === 10);
  assert.equal(silent.reportedAdult, '兔子');
  assert.equal(silent.animalId, '');
  assert.equal(silent.production, undefined);
  assert.equal(shine.giftIdentity(silent), null);
  assert.equal(view.readOnly, true);
  assert.equal(view.unnamed, undefined);
  for (const changed of [{ production: slotDrop(now + 4200000) },
    { placed_at_ms: String(now - 2000) }, { production: Buffer.from([8, 128]) },
    { production: undefined }, { item: '2060002' }, { slot: 11 }]) {
    const latest = numberedView(piece, { ...piece, ...changed });
    const recovered = latest.entries.find(e => e.slot === 10);
    assert.ok(!recovered?.production);
    assert.ok(!recovered?.animalId);
  }
});

test('只有一份记录带摆放日期时，保留它的成体、时间和产出', () => {
  const left = { slot: 10, item: '2060004', production: slotDrop() };
  const right = { ...left, placed_at_ms: String(now - 40000) };
  for (const [a, b] of [[left, right], [right, left]]) {
    const entry = numberedView(a, b).entries.find(row => row.slot === 10);
    assert.equal(entry?.name, '闪耀兔子');
    assert.equal(entry.production?.nextAt, now + 3600000);
    assert.equal(entry.placedAt, Number(right.placed_at_ms));
    assert.equal(require('../src/services/ranch-shine').giftIdentity(entry), null);
  }
});

function giantAtTen(n = 4, cub = 67000 + n) {
  const piece = { ...looseAdult(n, 3, 4812, 10), production: slotDrop() };
  const product = piece.box.items[0];
  const animal = product.detail.animals[0];
  piece.item = product.id = animal.product = String(2065000 + n);
  animal.cub = String(cub);
  return piece;
}

test('8 号鹅与 14 号火鸡之间的蓝晶巨大兔保留独立的名称、图标、评分和礼包时间', () => {
  const shine = require('../src/services/ranch-shine');
  const piece = giantAtTen();
  const view = numberedView(piece);
  assert.deepEqual(view.entries.map(row => [row.slot, row.name]), [
    [8, '闪耀鹅'], [10, '闪耀巨大兔'], [14, '闪耀火鸡'], [0, '闪耀鸭'],
  ]);
  const entry = view.entries[1];
  assert.equal(entry.itemId, '2065004');
  assert.equal(entry.animalId, '60004');
  assert.equal(entry.colorName, '蓝晶');
  assert.equal(entry.score, 4812);
  assert.match(entry.image, /2065004/);
  assert.equal(entry.placedAt, Number(piece.placed_at_ms));
  assert.equal(entry.production.nextAt, now + 3600000);
  assert.equal(view.unnamed, undefined);
  assert.equal(view.readOnly, true);
  assert.deepEqual(view.available, []);
  assert.equal(entry.known, false);
  assert.equal(shine.giftIdentity(entry), null);
  const ready = { ...piece, production: Buffer.from([8, 2, 16, 2, 32, 192, 112]) };
  const panel = { kind: 3, pieces: [ready] };
  const raw = { cells: { facilities: [{ module_type: 10, instance_id: '11', facility_id: '8001001', state: 1 }] },
    exhibit: { exhibits: [panel] }, sceneExhibit: panel };
  assert.deepEqual(shine.giftSlots(raw, 32, now).map(({ slot, count }) => [slot, count]), [[10, 2]]);
  assert.deepEqual(shine.giftSlots({ ...raw, sceneExhibit: { kind: 3, pieces: [{ ...ready, box: undefined }] } }, 32, now), []);
  assert.equal(shine.collection({ shine: { display: view } }), null);
});

test('巨大成体只读匹配本品种的幼崽编号，外层和内层均可核对，缺少计时不推算', () => {
  for (const [n, name] of [[2, '巨大鸭'], [3, '巨大鹅'], [4, '巨大兔'], [5, '巨大火鸡']]) {
    for (const cub of [0, 60000 + n, 65000 + n, 67000 + n]) {
      const piece = giantAtTen(n, cub);
      if (!cub) delete piece.item;
      const entry = numberedView(piece).entries.find(row => row.slot === 10);
      assert.equal(entry?.name, `闪耀${name}`);
      assert.equal(entry.production.nextAt, now + 3600000);
      assert.equal(entry.known, false);
    }
    const bare = { slot: 10, item: String(2065000 + n) };
    const row = numberedView(bare).entries.find(entry => entry.slot === 10);
    assert.equal(row?.name, `闪耀${name}`);
    assert.equal(row.placedAt, null);
    assert.equal(row.production, undefined);
    assert.equal(row.colorName, '');
  }
  const detail = giantAtTen();
  const timer = { slot: 10, placed_at_ms: detail.placed_at_ms, production: detail.production };
  delete detail.production;
  for (const [first, second] of [[detail, timer], [timer, detail]]) {
    const entry = numberedView(first, second).entries.find(row => row.slot === 10);
    assert.equal(entry?.name, '闪耀巨大兔');
    assert.equal(entry.production.nextAt, now + 3600000);
  }
});

test('8、10、14 号位中，同批巨大兔的闪耀和普通幼崽编号保留 10 号位评分与产量', () => {
  const pieces = [giantAtTen(), giantAtTen(4, 60004)];
  for (const piece of pieces) piece.production = slotDrop(now + 3600000, 1);
  for (const [left, right] of [pieces, [...pieces].reverse()]) {
    const rows = numberedView(left, right).entries.filter(row => row.slot);
    assert.deepEqual(rows.map(({ slot, score }) => [slot, score]), [[8, 80], [10, 4812], [14, 32]]);
    assert.equal(rows[1].colorName, '蓝晶');
    assert.equal(rows[1].production.count, 1);
  }
});

test('两份巨大兔记录都有同一分数时，档位未返回也保留本位分数', () => {
  const piece = giantAtTen();
  delete piece.box.items[0].detail.animals[0].glow.color.tier;
  const entry = numberedView(piece).entries.find(row => row.slot === 10);
  assert.equal(entry.score, 4812);
  assert.equal(entry.tierName, '');
});

test('巨大兔不借同色库存、巨大兔毛、其他品种或另一批次的资料', () => {
  const giant = giantAtTen();
  const read = (left, right = left) => numberedView(left, right).entries.find(row => row.slot === 10);
  for (const other of [giantAtTen(3), { ...giant, placed_at_ms: String(now - 9000) },
    { ...giant, item: '2060004' }, { ...giant, item: '1065004' }]) {
    const entry = read(giant, other);
    assert.ok(!entry?.animalId);
    assert.ok(!entry?.production);
  }
  const conflict = read(giantAtTen(4, 67003));
  assert.equal(conflict?.reportedAdult, '巨大兔');
  assert.equal(conflict.animalId, '');
  assert.equal(conflict.known, false);
  for (const item of ['1065004', '65004', '2065999']) {
    const unknown = read({ slot: 10, item, production: slotDrop() });
    assert.ok(!unknown?.animalId);
  }
  const bag = { ...giant, slot: 0, uid: '31', placed_at_ms: '0', production: undefined };
  const panel = { pieces: [bag, { slot: 10 }], effects: activeColors([0, 0, 1, 0, 0]) };
  assert.ok(!sampledDisplay(panel, panel).display.entries.some(row => row.animalId));
});

test('巨大成体只在摆放记录内补全，单边缺时间、评分冲突时不串用', () => {
  const dated = giantAtTen();
  const undated = giantAtTen();
  delete undated.placed_at_ms;
  undated.production = slotDrop(now + 7200000);
  const middle = (a, b) => numberedView(a, b).entries.find(row => row.slot === 10);
  for (const entry of [middle(dated, undated), middle(undated, dated)]) {
    assert.equal(entry.name, '闪耀巨大兔');
    assert.equal(entry.placedAt, Number(dated.placed_at_ms));
    assert.equal(entry.production.nextAt, now + 3600000);
  }
  delete dated.production;
  assert.equal(middle(dated, undated).production, undefined);
  const other = giantAtTen();
  other.box.items[0].detail.animals[0].glow.color.score = 1500;
  const entry = middle(dated, other);
  assert.equal(entry.name, '闪耀巨大兔');
  assert.equal(entry.score, 0);
  assert.equal(entry.colorName, '');
  assert.equal(entry.production.nextAt, now + 3600000);
  delete dated.item;
  delete dated.box.items[0].id;
  assert.equal(middle(dated, dated).name, '闪耀巨大兔');
});

test('两份成体记录一致时用该位的成体图标，品种冲突不借邻位或赋予操作资格', () => {
  const shine = require('../src/services/ranch-shine');
  for (const [n, name] of [[2, '巨大鸭'], [3, '巨大鹅'], [4, '巨大兔'], [5, '巨大火鸡']]) {
    const piece = giantAtTen(n, 67000 + (n === 2 ? 5 : 2));
    const entry = numberedView(piece).entries.find(row => row.slot === 10);
    assert.equal(entry.reportedAdult, name);
    assert.ok(entry.image.includes(String(2065000 + n)));
    assert.equal(entry.known, false);
    assert.equal(entry.animalId, '');
    assert.equal(entry.score, 0);
    assert.equal(entry.production.nextAt, now + 3600000);
    assert.equal(shine.giftIdentity(entry), null);
  }
  const rabbit = giantAtTen(4, 67003);
  const changed = numberedView(rabbit, giantAtTen(3)).entries.find(row => row.slot === 10);
  assert.ok(!changed?.image && !changed?.reportedAdult);
});

function rabbitGiftFixture(giant, stock = 1, next = 0) {
  const f = giftFixture([stock], next);
  f.ids = [10];
  f.mutate = ([row]) => {
    const rabbit = giant ? giantAtTen() : looseAdult(4, 3, 58, 10);
    Object.assign(row, { item: rabbit.item, box: rabbit.box });
  };
  const withScene = f.network.withRanchScene;
  f.network.withRanchScene = (fn, options) => withScene(ctx => {
    if (f.omitSceneDisplay) return fn(ctx);
    const panel = f.decor({ kind: 3, pieces: [{}] });
    f.changeScene?.(panel.pieces);
    return fn({ ...ctx, initial: displayScene(panel) });
  }, options);
  return f;
}

function rabbitColorSummary([row]) {
  const animal = row.box.items[0].detail.animals[0];
  animal.cub = '60004';
  animal.glow.color = { id: animal.glow.color.id };
}

function useRabbitPanelSummary(f) {
  const decor = f.decor;
  f.decor = panel => {
    const result = decor(panel);
    rabbitColorSummary(result.pieces);
    return result;
  };
  f.changeScene = ([row]) => { row.box = giantAtTen().box; };
}

for (const automatic of [false, true]) {
  for (const summaryPanel of [false, true]) {
    test(`巨大兔${summaryPanel ? '装扮' : '进场'}成色摘要与当次明细相符时可${automatic ? '自动' : '手动'}领取`, async () => {
      const f = rabbitGiftFixture(true);
      if (summaryPanel) useRabbitPanelSummary(f);
      else f.changeScene = rabbitColorSummary;
      result(await f.api.setAutomation({ ...autoGifts, harvest: false }));
      const state = result(await f.api.getState('shine'));
      assert.deepEqual(state.giftSlots.map(({ slot, count }) => [slot, count]), [[10, 1]]);
      assert.equal(state.shine.display.entries.find(row => row.slot === 10).score, 4812);
      await f.api.automate();
      assert.deepEqual(f.writes, []);
      let op;
      if (automatic) {
        result(await f.api.setAutomation(autoGifts));
        op = result(await f.api.automate());
      } else {
        const quote = result(await f.api.prepare('claimShineGift', { slot: 10 }));
        assert.equal(quote.gift.identity, state.giftSlots[0].identity);
        op = result(await f.api.execute(quote.id));
        await f.make().execute(quote.id);
      }
      assert.equal(op.outcome, 'confirmed', op.message);
      assert.deepEqual(op.rewards.map(({ id, count }) => [id, count]), [['300001', '1']]);
      const after = result(await f.api.getState('shine'));
      assert.equal(after.shine.gifts, '1');
      assert.equal(after.shine.display.entries.find(row => row.slot === 10).production.count, 0);
      assert.deepEqual(after.giftSlots, []);
      assert.deepEqual(f.writes, [{ method: 'ClaimDecorRewards', input: { slots: [10] } }]);
      assert.ok(f.sceneCosts.every(({ used, allowed }) => used <= allowed));
    });
  }
}

for (const giant of [false, true]) {
  for (const automatic of [false, true]) {
    test(`${giant ? '巨大兔' : '普通兔'} 10 号位单份礼包走${automatic ? '托管' : '手动确认'}并核对下一轮`, async () => {
      const f = rabbitGiftFixture(giant);
      result(await f.api.setAutomation({ ...autoGifts, harvest: false }));
      const state = result(await f.api.getState('shine'));
      assert.deepEqual(state.giftSlots.map(g => [g.slot, g.count]), [[10, 1]]);
      await f.api.automate();
      assert.deepEqual(f.writes, []);

      let op;
      if (automatic) {
        result(await f.api.setAutomation(autoGifts));
        op = result(await f.api.automate());
        assert.equal(f.api.schedule().farmAt, f.clock + 14400500);
      } else {
        const quote = result(await f.api.prepare('claimShineGift', { slot: 10 }));
        assert.deepEqual(quote.costItems, []);
        assert.deepEqual(quote.expectedRewards.map(item => [item.id, item.count]), [['300001', '1']]);
        assert.deepEqual(f.writes, []);
        op = result(await f.api.execute(quote.id));
        await f.make().execute(quote.id);
      }
      assert.equal(op.outcome, 'confirmed', op.message);
      assert.deepEqual(op.rewards.map(item => [item.id, item.count]), [['300001', '1']]);
      assert.deepEqual(f.writes, [{ method: 'ClaimDecorRewards', input: { slots: [10] } }]);
      assert.equal(op.snapshot.shine.gifts, '1');
      const drop = op.snapshot.shine.display.entries.find(row => row.slot === 10).production;
      assert.equal(drop.count, 0);
      assert.equal(drop.nextAt, f.clock + 14400000);
      assert.deepEqual(result(await f.api.getState('shine')).giftSlots, []);
    });
  }
}

test('动物页用进场记录显示巨大兔一键收获，确认前仍要读取当次装扮面板', async () => {
  for (const mismatch of [false, true]) {
    const f = rabbitGiftFixture(true);
    f.changeScene = ([row]) => {
      // An older scene reports the base cub for the same giant adult.
      row.box.items[0].detail.animals[0].cub = '60004';
      row.placed_at_ms = String(now - 36000000);
    };
    const state = result(await f.api.getState('animals'));
    assert.deepEqual(state.giftSlots.map(({ slot, count }) => [slot, count]), [[10, 1]]);
    const read = f.decor;
    if (mismatch) {
      f.decor = panel => {
        const current = read(panel);
        current.pieces[0].placed_at_ms = String(now - 30000);
        return current;
      };
    }
    const quote = await f.api.prepare('claimShineGift', { slot: 10 });
    if (mismatch) {
      assert.equal(quote.ok, false);
      assert.deepEqual(f.writes, []);
    } else {
      const op = result(await f.api.execute(result(quote).id));
      assert.equal(op.outcome, 'confirmed');
      assert.equal(op.snapshot.shine.gifts, '1');
      assert.deepEqual(f.writes.map(row => row.input.slots), [[10]]);
    }
  }
});

test('10 号巨大兔的各份来源均须独立给出相符的位号、身份、摆放和有效产出', async () => {
  const animal = row => row.box.items[0].detail.animals[0];
  for (const change of [
    rows => { rows[0].slot = 0; }, rows => { rows[0].slot = 11; }, rows => { rows.push(rows[0]); },
    ([row]) => { row.placed_at_ms = '0'; }, ([row]) => { row.placed_at_ms = String(now - 120000); },
    ([row]) => { row.box = undefined; }, ([row]) => { row.box.items.push(row.box.items[0]); },
    ([row]) => { animal(row).cub = '67003'; }, ([row]) => { animal(row).product = '2060004'; },
    ([row]) => { animal(row).glow.color.score++; }, ([row]) => { delete animal(row).glow.color.tier; },
    ([row]) => { delete animal(row).glow.color.score; },
    rows => { rabbitColorSummary(rows); animal(rows[0]).glow.color.id = 2; },
    rows => { rabbitColorSummary(rows); animal(rows[0]).breed = '60003'; },
    rows => { rabbitColorSummary(rows); rows[0].uid = '24'; },
    ([row]) => { row.production = slotDrop(); },
    ([row]) => { row.production = require('protobufjs/minimal').Writer.create()
      .uint32(8).uint32(1).uint32(16).uint32(2).uint32(24).uint64(now + 3600000)
      .uint32(32).uint32(14400).finish(); },
  ]) {
    const f = rabbitGiftFixture(true);
    const mutate = f.mutate;
    f.mutate = rows => { mutate(rows); rows[0].uid = '23'; };
    f.changeScene = change;
    result(await f.api.setAutomation(autoGifts));
    assert.equal((await f.api.prepare('claimShineGift', { slot: 10 })).ok, false);
    await f.api.automate();
    assert.deepEqual(f.writes, []);
  }
  for (const [count, at] of [[0, 0], [1, now + 1000], [1, now - 61000]]) {
    const f = rabbitGiftFixture(true, count, at);
    assert.equal((await f.api.prepare('claimShineGift', { slot: 10 })).ok, false);
    assert.deepEqual(f.writes, []);
  }
});

test('只有一份或两份巨大兔成色摘要时保持只读', async () => {
  for (const scene of ['summary', 'absent']) {
    const f = rabbitGiftFixture(true);
    useRabbitPanelSummary(f);
    delete f.changeScene;
    if (scene === 'absent') f.omitSceneDisplay = true;
    result(await f.api.setAutomation(autoGifts));
    assert.deepEqual(result(await f.api.getState('shine')).giftSlots, []);
    assert.equal((await f.api.prepare('claimShineGift', { slot: 10 })).ok, false);
    await f.api.automate();
    assert.deepEqual(f.writes, []);
  }
});

test('装扮摘要必须在发出前仍有该位明细，并核对领取回执中的同批摘要', async () => {
  const f = rabbitGiftFixture(true);
  useRabbitPanelSummary(f);
  const quote = result(await f.api.prepare('claimShineGift', { slot: 10 }));
  f.omitSceneDisplay = true;
  assert.equal((await f.api.execute(quote.id)).ok, false);
  assert.deepEqual(f.writes, []);

  f.omitSceneDisplay = false;
  const next = result(await f.api.prepare('claimShineGift', { slot: 10 }));
  f.alter = receipt => {
    receipt.changes[0].pieces[0].box.items[0].detail.animals[0].glow.color.id = 2;
  };
  const unclear = result(await f.api.execute(next.id));
  assert.equal(unclear.outcome, 'unknown');
  assert.equal(unclear.completed, 0);
  await f.make().execute(next.id);
  assert.deepEqual(f.writes.map(row => row.input.slots), [[10]]);
});

test('装扮与进场互证时，摘要领取核对同一实例及缺省实例', async () => {
  for (const summaryPanel of [false, true]) {
    for (const [receipt, fresh, outcome] of [['24', '23', 'unknown'], ['23', '24', 'unknown'],
      ['0', '0', 'unknown'], ['0', '23', 'confirmed']]) {
      const f = rabbitGiftFixture(true);
      const decorate = f.mutate;
      let instance = '23';
      f.mutate = rows => { decorate(rows); rows[0].uid = instance; };
      if (summaryPanel) useRabbitPanelSummary(f);
      else f.changeScene = rabbitColorSummary;
      const quote = result(await f.api.prepare('claimShineGift', { slot: 10 }));
      assert.equal(quote.gift.instance, '23');
      f.alter = value => { value.changes[0].pieces[0].uid = receipt; instance = fresh; };
      const operation = result(await f.api.execute(quote.id));
      assert.equal(operation.outcome, outcome, operation.message);
      const replayed = await f.make().execute(quote.id);
      assert.ok(!replayed.ok || replayed.data.outcome === outcome);
      assert.deepEqual(f.writes.map(row => row.input.slots), [[10]]);
    }
  }
});

test('巨大兔成色摘要通过报价后，切号或场景中断仍不发请求，明确拒绝不重放原单', async () => {
  for (const scenario of ['account', 'scene', 'rejected']) {
    const f = rabbitGiftFixture(true);
    f.changeScene = rabbitColorSummary;
    const quote = result(await f.api.prepare('claimShineGift', { slot: 10 }));
    if (scenario === 'account') f.network.getUserState = () => ({ gid: 43 });
    if (scenario === 'scene') f.network.withRanchScene = () => { throw new Error('synthetic scene interruption'); };
    if (scenario === 'rejected') {
      f.error = Object.assign(new Error('not active'), { isServerBusinessError: true, serverErrorCode: 42 });
      assert.equal(result(await f.api.execute(quote.id)).outcome, 'rejected');
      assert.equal(result(await f.make().execute(quote.id)).outcome, 'rejected');
      assert.deepEqual(f.writes, [{ method: 'ClaimDecorRewards', input: { slots: [10] } }]);
    } else {
      assert.equal((await f.api.execute(quote.id)).ok, false);
      assert.deepEqual(f.writes, []);
    }
  }
});

for (const summarySource of ['none', 'scene', 'panel']) {
  test(`10 号巨大兔丢回执后重开保留原位防重，双源同位归零才释放下一轮（${summarySource}）`, async () => {
    const f = rabbitGiftFixture(true);
    const decorate = f.mutate;
    let instance = '23';
    if (summarySource !== 'none') f.mutate = rows => { decorate(rows); rows[0].uid = instance; };
    if (summarySource === 'scene') f.changeScene = rabbitColorSummary;
    if (summarySource === 'panel') useRabbitPanelSummary(f);
    result(await f.api.setAutomation(autoGifts));
    result(await f.api.getState('shine'));
    f.alter = () => { throw new Error('lost receipt'); };
    const failed = result(await f.api.automate());
    assert.equal(failed.outcome, 'unknown');
    delete f.alter;
    f.api = f.make();
    f.clock += 31000;

    f.stock[0] = 0;
    const currentScene = f.changeScene;
    f.changeScene = ([row]) => { delete row.box; };
    result(await f.api.getState('shine'));
    f.stock[0] = 1;
    f.changeScene = currentScene;
    assert.equal((await f.api.prepare('claimShineGift', { slot: 10 })).ok, false);
    assert.equal(f.writes.length, 1);

    if (summarySource !== 'none') {
      instance = '24';
      f.stock[0] = 0;
      result(await f.api.getState('shine'));
      f.stock[0] = 1;
      assert.equal((await f.api.prepare('claimShineGift', { slot: 10 })).ok, false);
      assert.equal(f.writes.length, 1);
      instance = '23';
    }
    f.stock[0] = 0;
    result(await f.api.getState('shine'));
    f.stock[0] = 1;
    const quote = result(await f.api.prepare('claimShineGift', { slot: 10 }));
    const op = result(await f.api.execute(quote.id));
    assert.equal(op.outcome, 'confirmed');
    assert.equal(op.snapshot.shine.gifts, '2');
    assert.deepEqual(f.writes.map(row => row.input.slots), [[10], [10]]);
  });
}

function sourcedGiant(n, count = 1) {
  const row = giantAtTen(n);
  row.production = slotDrop(now + 3600000, count);
  row.box.items[0].detail.animals[0].product = String(2060000 + n);
  return row;
}

function sourcedGiftFixture(n = 4, count = 1) {
  const f = rabbitGiftFixture(true, count);
  f.mutate = ([row]) => {
    const { item, box } = sourcedGiant(n);
    Object.assign(row, { item, box, uid: '23' });
  };
  return f;
}

test('巨大成体两份记录同指本品种普通来源时保留同位实报分值，产出为零不领', async () => {
  for (const [n, name] of [[2, '巨大鸭'], [3, '巨大鹅'], [4, '巨大兔'], [5, '巨大火鸡']]) {
    const left = sourcedGiant(n, 0);
    const right = sourcedGiant(n, 0);
    const entry = () => numberedView(left, right).entries.find(row => row.slot === 10);
    const actual = entry();
    assert.equal(actual?.name, `闪耀${name}`);
    assert.equal(actual.colorName, '蓝晶');
    assert.equal(actual.score, 4812);
    assert.equal(actual.known, false);
    assert.equal(actual.production.count, 0);
    right.box.items[0].detail.animals[0].glow.color.score++;
    assert.equal(entry().score, 0);
    for (const row of [left, right]) row.box.items[0].detail.animals[0].glow.color = { id: 3 };
    assert.equal(entry().score, 0);
  }
  const f = sourcedGiftFixture(4, 0);
  result(await f.api.setAutomation(autoGifts));
  const state = result(await f.api.getState('shine'));
  assert.equal(state.shine.display.entries[0].score, 4812);
  assert.deepEqual(state.giftSlots, []);
  await f.api.automate();
  assert.deepEqual(f.writes, []);
});

test('巨大成体同品种普通来源须双份互证，按自动收获开关领取并核对回执和背包', async () => {
  for (const n of [2, 3, 4, 5]) {
    const f = sourcedGiftFixture(n);
    result(await f.api.setAutomation({ ...autoGifts, harvest: false }));
    await f.api.automate();
    assert.deepEqual(f.writes, []);
    const state = result(await f.api.getState('shine'));
    assert.deepEqual(state.giftSlots.map(g => [g.slot, g.count]), [[10, 1]]);
    result(await f.api.setAutomation(autoGifts));
    const op = result(await f.api.automate());
    assert.equal(op.outcome, 'confirmed', op.message);
    assert.equal(op.snapshot.shine.gifts, '1');
    assert.equal(op.snapshot.shine.display.entries[0].production.count, 0);
    assert.deepEqual(result(await f.api.getState('shine')).giftSlots, []);
    assert.deepEqual(f.writes, [{ method: 'ClaimDecorRewards', input: { slots: [10] } }]);
    assert.ok(f.sceneCosts.every(({ used, allowed }) => used <= allowed));
  }
});

test('巨大成体来源不明、内外不符、异品种、冲突和单份记录均不触发领取', async () => {
  const animal = row => row.box.items[0].detail.animals[0];
  for (const change of [
    f => { f.omitSceneDisplay = true; },
    f => { f.changeScene = ([row]) => { animal(row).product = row.item; }; },
    f => { f.changeScene = ([row]) => { animal(row).glow.color.score++; }; },
    f => { f.changeScene = ([row]) => { row.uid = '24'; }; },
    f => { f.changeScene = ([row]) => { row.placed_at_ms = String(now - 50000); }; },
    ...[row => { animal(row).product = '2060003'; }, row => { animal(row).product = '1060004'; },
      row => { animal(row).breed = '60003'; }, row => { animal(row).cub = '67003'; },
      row => { row.box.items[0].id = '2060004'; }, row => { row.item = '0'; },
      row => { animal(row).glow.color = { id: 3 }; },
    ].map(edit => f => {
      const before = f.mutate;
      f.mutate = rows => { before(rows); edit(rows[0]); };
    }),
  ]) {
    const f = sourcedGiftFixture();
    change(f);
    result(await f.api.setAutomation(autoGifts));
    assert.equal((await f.api.prepare('claimShineGift', { slot: 10 })).ok, false);
    await f.api.automate();
    assert.deepEqual(f.writes, []);
  }
});

test('巨大成体普通来源确认前缺少互证不发，回执或复读换来源和实例不记成到账', async () => {
  const f = sourcedGiftFixture();
  const quote = result(await f.api.prepare('claimShineGift', { slot: 10 }));
  f.omitSceneDisplay = true;
  assert.equal((await f.api.execute(quote.id)).ok, false);
  assert.deepEqual(f.writes, []);
  for (const phase of ['receipt', 'fresh', 'instance']) {
    const sample = sourcedGiftFixture();
    const q = result(await sample.api.prepare('claimShineGift', { slot: 10 }));
    sample.alter = receipt => {
      if (phase === 'instance') receipt.changes[0].pieces[0].uid = '24';
      else if (phase === 'receipt') receipt.changes[0].pieces[0].box.items[0].detail.animals[0].product = '2065004';
      else {
        const before = sample.mutate;
        sample.mutate = rows => { before(rows); rows[0].box.items[0].detail.animals[0].product = '2065004'; };
      }
    };
    const op = result(await sample.api.execute(q.id));
    assert.equal(op.outcome, 'unknown');
    await sample.make().execute(q.id);
    assert.equal(sample.writes.length, 1);
  }
});
