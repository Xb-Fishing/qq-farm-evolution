'use strict';

// No business persistence modules are imported. Reserve a separate path before
// imports so adding an indirect storage dependency cannot touch account data.
process.env.FARM_DATA_DIR = `/tmp/ranch-codec-model-test-${process.pid}`;
const test = require('node:test');
const assert = require('node:assert/strict');
const protobuf = require('protobufjs');
const codec = require('../src/services/ranch-codec');
const model = require('../src/services/ranch-model');
const HUGE = '9007199254740993';
const NOW = 1700000000000;
const dto = (type, value) => codec.decode(type, codec.encode(type, value));

test('独立编码核对巨大幼崽字段、轮换集市的货架、数量与期次，保留 64 位商品号', () => {
    const wire = protobuf.Writer.create;
    const exchange = wire().uint32(8).int64(HUGE).uint32(16).int32(2).uint32(24).int64('20261215').uint32(32).int32(3).finish();
    assert.deepEqual(codec.encode('ExchangeRequest', { goods_id: HUGE, count: 2, period_day: '20261215', round_index: 3 }), exchange);
    const cub = wire().uint32(8).int64(HUGE).uint32(16).int64('60002').uint32(24).int64('65002').finish();
    assert.deepEqual(codec.encode('PlaceAnimalItem', { ranch_inst_id: HUGE, animal_id: '60002', giant_cub_item_id: '65002' }), cub);
    const card = wire().uint32(8).int32(1).uint32(16).int32(2).uint32(24).int64(7001).uint32(32).int64(3)
        .uint32(40).int64(7002).uint32(48).int64(10).uint32(56).int64(8).uint32(64).int64(1700000000)
        .uint32(72).int64(1700003600).uint32(80).int64(4).uint32(88).int64(1).uint32(104).int64(HUGE).finish();
    const shelf = wire().uint32(8).int32(1).uint32(18).string('集市').finish();
    const response = wire().uint32(8).bool(true).uint32(16).bool(true).uint32(24).int64('20261215')
        .uint32(32).int32(3).uint32(42).bytes(shelf).uint32(50).bytes(card).finish();
    const reply = codec.decode('MarketReply', response);
    assert.equal(reply.period_day, '20261215');
    assert.equal(reply.round_index, 3);
    assert.deepEqual(reply.shelves, [{ shelf_id: 1, shelf_name: '集市' }]);
    assert.deepEqual(reply.goods[0], { shelf_id: 1, slot: 2, item_id: '7001', item_count: '3', cost_item_id: '7002',
        cost_count: '10', discount_price: '8', discount_start_time: '1700000000', discount_end_time: '1700003600',
        limit_count: '4', limit_used: '1', buy_conds: [], goods_id: HUGE });
});

test('集市仅接受可核实的单价、开放状态、货架和购买条件', () => {
    const market = require('../src/services/ranch-market');
    const period = { shop_id: '7', present: true, period_day: '20261215', round_index: 1,
        shop_start_time: String(NOW / 1000 - 100), shop_end_time: String(NOW / 1000 + 100) };
    const card = dto('MarketCard', { shelf_id: 1, slot: 0, goods_id: HUGE, item_id: '7001', item_count: '1',
        cost_item_id: '7002', cost_count: '10', buy_conds: [{ type: '最低等级', params: '2' }] });
    const available = (fields, flags) => market.snapshot({
        period, reply: { ...period, opened: true, goods: [{ ...card, ...fields }], shelves: [{ shelf_id: 1 }], ...flags },
    }, NOW, 2, row => row).goods.some(row => row.available);
    assert.equal(available(), true);
    for (const fields of [{ cost_count: ['10'] }, { slot: '0' }, { limit_used: '03' }, { item_count: '9223372036854775808' },
        { buy_conds: [null] }, { buy_conds: [{ type: '最低等级', params: [2] }] }])
        assert.equal(available(fields), false);
    for (const flags of [{ opened: 'true' }, { present: 1 }, { shelves: [] }, { goods: null }])
        assert.equal(available({}, flags), false);
});

function fixture() {
    return {
        cells: dto('AllCellsReply', { facilities: [
            { instance_id: HUGE, facility_id: 6001002, module_type: 6, state: 1, level: 2, capacity: 4,
                ranch: { ranch_inst_id: HUGE, capacity: 4, animal_count: 1, husbandry_type: 1,
                    animals: [{ ranch_inst_id: HUGE, animal_inst_id: 7, animal_id: '60001', slot_index: 1, can_deliver: true, can_harvest: true }],
                    shelves: [{ slot_index: 2, total_remain: '3', can_collect: true, lots: [{ item_id: '1060001', remain_num: '3' }] }],
                    hazards: [{ hazard_id: '9007199254740995', hazard_type: 1 }] } },
            { instance_id: '22', facility_id: 7001001, module_type: 8, state: 1, level: 1, capacity: 100, feed_machine: { feed_count: 40 } },
        ] }),
        bag: dto('GetBagReply', { global_scene_id: 2,
            physical_items: [{ id: '60001', count: '5' }, { id: '7001', count: '80' }, { id: '1007', count: '20', is_locked: true }],
            virtual_items: [{ id: '1007', count: '9007199254741000' }] }),
        shopId: '5', shop: dto('ShopInfoReply', { goods_list: [{ id: '10002', item_id: '60001', item_count: '1', price: '10', unlocked: true }] }),
        tasks: dto('TaskInfoReply', { task_info: { growth_tasks: [
            { id: HUGE, progress: '2', total_progress: '2', task_type: 4, is_unlocked: true, rewards: [{ id: '1007', count: '2' }], share_multiple: '2' },
            { id: '300009', progress: '1', total_progress: '1', task_type: 5, is_unlocked: true, rewards: [{ id: '7001', count: '1' }] },
            { id: '9', progress: '2', total_progress: '2', task_type: 1, is_unlocked: true },
        ] } }),
    };
}

test('private codec uses exact independent field tags and preserves int64/defaults', () => {
    // field 2 (length-delimited) in SceneData, then field 1 (varint) grid_width.
    assert.deepEqual([...codec.encode('SceneData', { homestead_cells: { grid_width: 9 } })], [18, 2, 8, 9]);
    const wire = protobuf.Writer.create().uint32(8).int64(HUGE).uint32(16).int32(7).finish();
    assert.deepEqual(codec.decode('AnimalRef', wire), { ranch_inst_id: HUGE, animal_inst_id: 7 });
    assert.deepEqual([...codec.encode('AddFeedRequest', { instance_id: '1', add_count: 3, use_gold: false })], [8, 1, 16, 3]);
    assert.deepEqual([...codec.encode('AddFeedRequest', { instance_id: '1', add_count: 3, use_gold: true })], [8, 1, 16, 3, 24, 1]);
    const animal = codec.decode('AnimalDetail', Buffer.alloc(0));
    assert.equal(animal.can_deliver, false);
    assert.equal(animal.expected_harvest_exp, '0');
    assert.equal(animal.mutation, null);
    const bag = dto('GetBagReply', { global_scene_id: 2, physical_items: [{ id: HUGE, count: '2', uid: '9007199254740997', is_locked: true,
        show: { sells: [{ id: '1007', count: '8' }] }, item_detail: { ranch_product: { src_animal_id: HUGE, price_rate: '10000' } } }] });
    assert.equal(bag.physical_items[0].uid, '9007199254740997');
    assert.equal(bag.physical_items[0].show.sells[0].count, '8');
    assert.equal(bag.physical_items[0].is_locked, true);
    assert.equal(bag.physical_items[0].item_detail.ranch_product.src_animal_id, HUGE);
    assert.throws(() => codec.encode('AnimalRef', { ranch_inst_id: Number(HUGE) }), /Unsafe/);
    assert.throws(() => codec.encode('AnimalRef', { ranch_inst_id: '9223372036854775808' }), /int64/);
    assert.throws(() => codec.encode('AnimalRef', { ranchInstId: '1' }), /Unknown field/);
    assert.equal(codec.ROUTES.clean.service, 'gamepb.animalpb.RanchService');
    assert.equal(codec.ROUTES.bag.writing, false);
    assert.equal(codec.ROUTES.sceneLogin.method, 'PlayerSceneLogin');
});

test('牧场商场礼包 wire 区分场景、限购、状态和零价格', () => {
    assert.deepEqual([...codec.encode('RanchMallListRequest', { slot_type: 6, is_manual_open: true, global_scene_id: 2 })],
        [8, 6, 16, 1, 24, 2]);
    assert.deepEqual([...codec.encode('RanchMallPurchaseRequest', { goods_id: '2001', count: '1' })], [8, 209, 15, 16, 1]);
    const makeList = (price, count = 1) => {
        const wire = protobuf.Writer.create().uint32(10).fork()
            .uint32(8).int64(2001).uint32(34).fork().uint32(8).int64(80021).uint32(16).int64(count).ldelim()
            .uint32(48).bool(true).uint32(58).fork().uint32(8).int32(1).uint32(24).int64(1).ldelim()
            .uint32(64).bool(true);
        if (price) wire.uint32(42).bytes(price);
        return codec.decode('RanchMallListReply', wire.ldelim().finish());
    };
    const before = Date.parse('2026-12-05T00:00:00+08:00') - 1;
    const previousDay = model.ranchDay(before);
    const currentDay = model.ranchDay(before + 1);
    const status = (list, day = previousDay) => model.mallGiftOffer(list, day).status;
    assert.equal(status(makeList(Buffer.from([16, 0]))), 'ready');
    assert.equal(status(makeList(Buffer.alloc(0))), 'ready');
    assert.equal(status(makeList()), 'unconfirmed');
    assert.equal(status(makeList(Buffer.from([16, 1]))), 'unconfirmed');
    assert.equal(status(makeList(Buffer.from([8, 1]))), 'unconfirmed');
    assert.equal(status(makeList(Buffer.from([8, 1, 16, 0]))), 'ready');
    const fiveCans = makeList(Buffer.alloc(0), 5);
    assert.equal(status(fiveCans), 'ready');
    assert.equal(status(makeList(Buffer.alloc(0)), currentDay), 'ready');
    assert.equal(status(makeList(Buffer.alloc(0), 0), currentDay), 'unconfirmed');
    assert.equal(model.mallGiftOffer(fiveCans, currentDay).reward.count, '5');
    assert.deepEqual(model.normalizeState({ ...fixture(), mallGift: fiveCans, mallGiftDay: previousDay }, before + 1).mallGift,
        { status: 'unconfirmed' });
    const receipt = codec.decode('RanchMallPurchaseReply', protobuf.Writer.create().uint32(8).int64(2001).uint32(16).bool(true)
        .uint32(26).fork().uint32(8).int64(80021).uint32(16).int64(1).ldelim()
        .uint32(42).fork().uint32(8).int32(1).uint32(16).int64(1).uint32(24).int64(1).ldelim().finish());
    assert.equal(receipt.success, true);
    assert.equal(model.mallGiftReward(receipt.reward_items, { id: '80021', count: '1' }), true);
    assert.equal(model.dailyMallLimit(receipt.purchase_limit, '1'), true);
});

test('numeric validation and balance distinguish known zero, locked and unavailable', () => {
    assert.equal(model.decimal('0009007199254740993'), HUGE);
    for (const bad of [-1, Number(HUGE), '1.2', '', null, {}, '9223372036854775808']) assert.throws(() => model.decimal(bad));
    assert.throws(() => model.positiveId('0'));
    assert.throws(() => model.positiveCount('2147483648'));
    const raw = fixture();
    assert.deepEqual(model.balance(raw.bag, '1007'), { resourceKey: 'item:1007', state: 'known', total: '9007199254741020', locked: '20', available: '9007199254741000' });
    assert.equal(model.balance(raw.bag, '7002').available, '0');
    assert.equal(model.balance(null, '7002').state, 'unavailable');
    const state = model.normalizeState(raw, NOW);
    assert.equal(state.animals[0].ranchId, HUGE);
    assert.equal(state.animals[0].canProduce, true);
    assert.equal(state.cubs[0].name.includes('鸡'), true);
    assert.equal(state.tasks.length, 2);
    assert.equal(state.tasks[0].id, HUGE);
    delete raw.tasks;
    assert.equal(model.normalizeState(raw, NOW).tasksState, 'unavailable');
    raw.bag.global_scene_id = 1;
    assert.throws(() => model.normalizeState(raw, NOW), /场景/);
});

test('ranch inventory recognizes every catalogued giant harvest while requiring a physical stack and a live offer', () => {
    const giants = require('../src/gameConfig/ItemInfo.json').filter(item => item.name.startsWith('巨大') && [106, 107].includes(item.type));
    assert.ok(giants.length >= 56);
    const quoted = (id, uid) => ({ id, uid, count: '1', show: { sells: [{ id: '1008', count: '7' }] } });
    const stacks = giants.map((item, i) => quoted(item.id, String(BigInt(HUGE) + BigInt(i))));
    const raw = fixture();
    raw.bag = dto('GetBagReply', { global_scene_id: 2,
        physical_items: [...stacks, quoted(65002, '1'), { id: 1065001, count: '1', uid: '2' },
            { ...quoted(2065002, '3'), is_locked: true }, { ...quoted(1065002, '4'), show: { cond_sells: [{ id: '1008', count: '5' }] } }],
        virtual_items: [quoted(1065002, '5')],
    });
    const { inventory } = model.normalizeState(raw, NOW);
    assert.deepEqual(inventory.filter(row => row.canSell).map(row => [row.id, row.type, row.uid]),
        giants.map((item, i) => [String(item.id), item.type, stacks[i].uid]));
    const batch = model.planAction('sell', { all: true }, raw, NOW);
    assert.deepEqual(batch.payload.items.map(row => row.uid), stacks.map(row => row.uid));
    const auto = () => model.planAction('sell', { autoProducts: true }, raw, NOW).payload.items.map(row => row.uid);
    const first = new Set(auto());
    assert.equal(first.size, 50);
    raw.bag.physical_items = raw.bag.physical_items.filter(item => !first.has(item.uid));
    assert.deepEqual([...first, ...auto()], stacks.map(row => row.uid));
});

test('facility upgrade routes and independent wire fixtures preserve target, costs and int64 identifiers', () => {
    const routeTriples = [
        ['facilityDetail', 'GetFacilityDetail', false],
        ['upgrade', 'UpgradeBuilding', true],
        ['completeUpgrade', 'CompleteBuildingUpgrade', true],
    ];
    const idWire = protobuf.Writer.create().uint32(8).int64(HUGE).finish();
    for (const [route, method, writing] of routeTriples) {
        assert.deepEqual(codec.ROUTES[route], { service: 'gamepb.homesteadpb.HomesteadService', method,
            request: `${method}Request`, reply: `${method}Reply`, writing });
        assert.deepEqual(Buffer.from(codec.encode(`${method}Request`, { [writing ? 'inst_id' : 'instance_id']: HUGE })), Buffer.from(idWire));
    }
    const detailWire = protobuf.Writer.create().uint32(10).fork()
        .uint32(8).int64(HUGE).uint32(40).int32(6)
        .uint32(50).fork().uint32(8).int64('1007').uint32(16).int64('14000').ldelim()
        .uint32(56).int32(1).uint32(64).int32(6001001).ldelim().finish();
    const { info } = codec.decode('GetFacilityDetailReply', detailWire);
    assert.deepEqual([info.instance_id, info.module_type, info.level, info.facility_id], [HUGE, 6, 1, 6001001]);
    assert.deepEqual(info.upgrade_cost.map(({ id, count }) => [id, count]), [['1007', '14000']]);
    assert.equal(codec.decode('GetFacilityDetailReply', Buffer.alloc(0)).info, null);
    const started = protobuf.Writer.create().uint32(10).fork().uint32(8).int64(HUGE)
        .uint32(16).int32(1).uint32(24).int64('1700000010').uint32(32).int32(6001002).uint32(40).int32(2).ldelim().finish();
    assert.deepEqual(codec.decode('UpgradeBuildingReply', started).upgrade, {
        inst_id: HUGE, state: 1, end_time: '1700000010', target_facility_id: 6001002, target_level: 2,
    });
    const completed = protobuf.Writer.create().uint32(10).fork().uint32(8).int64(HUGE)
        .uint32(16).int32(6001002).uint32(56).int32(2).ldelim()
        .uint32(18).fork().uint32(8).int64(HUGE).uint32(16).int32(6001002).uint32(24).int32(2).ldelim().finish();
    const reply = codec.decode('CompleteBuildingUpgradeReply', completed);
    assert.deepEqual([reply.facility.instance_id, reply.facility.facility_id, reply.facility.level], [HUGE, 6001002, 2]);
    assert.deepEqual([reply.item.inst_id, reply.item.facility_id, reply.item.level], [HUGE, 6001002, 2]);
});

function upgradeFixture() {
    const raw = fixture();
    Object.assign(raw.cells.facilities[0], { facility_id: 6001001, level: 1, capacity: 3 });
    raw.bag.virtual_items.push({ id: '1102', count: String(model.metadata.levels.find(row => row.level === 8).exp) });
    const detail = { instance_id: HUGE, facility_id: 6001001, module_type: 6, level: 1,
        upgrade_cost: [{ id: '1007', count: '15000' }] };
    return { raw, detail, facility: raw.cells.facilities[0], input: { facilityId: HUGE } };
}

test('upgrade preview is read-only, uses the fixed level chain, and prepares against exact dynamic costs', () => {
    const { raw, detail, input } = upgradeFixture();
    const initial = model.normalizeState(raw, NOW).facilities[0].upgrade;
    assert.deepEqual({ ...initial, costs: initial.costs.map(({ id, count }) => [id, count]) }, {
        status: 'available', nextLevel: 2, nextCapacity: 4, durationSec: 10, requiredLevel: 8,
        costs: [['1007', '14000']], canStart: true, canComplete: false, reason: '', endTimeMs: null,
    });
    assert.throws(() => model.planAction('upgrade', input, raw, NOW), { code: 'RANCH_PRICE_UNKNOWN' });
    raw.facilityDetail = detail;
    const plan = model.planAction('upgrade', input, raw, NOW);
    assert.deepEqual(plan.payload, { inst_id: HUGE });
    assert.deepEqual(plan.upgradeTarget, { instanceId: HUGE, fromId: 6001001, fromLevel: 1, toId: 6001002, toLevel: 2 });
    assert.equal(plan.label, '开始升级：窝 Lv.1 → Lv.2');
    assert.deepEqual(plan.costItems.map(({ id, count }) => [id, count]), [['1007', '15000']]);
    for (const changes of [{ instance_id: '22' }, { facility_id: 6001002 }, { module_type: 7 }, { level: 2 }]) {
        raw.facilityDetail = { ...detail, ...changes };
        assert.throws(() => model.planAction('upgrade', input, raw, NOW), { code: 'RANCH_STATE_CHANGED' });
    }
    for (const costs of [undefined, [], [{ id: '1007', count: '0' }], [{ id: '1007', count: '-1' }]]) {
        raw.facilityDetail = { ...detail, upgrade_cost: costs };
        assert.throws(() => model.planAction('upgrade', input, raw, NOW), { code: 'RANCH_PRICE_UNKNOWN' });
    }
    raw.facilityDetail = { ...detail, upgrade_cost: [{ id: '1007', count: '9007199254741000' }, { id: '1007', count: '1' }] };
    assert.throws(() => model.planAction('upgrade', input, raw, NOW), { code: 'INSUFFICIENT_BALANCE' });
    raw.facilityDetail = detail;
    raw.bag.virtual_items.pop();
    assert.throws(() => model.planAction('upgrade', input, raw, NOW), { code: 'RANCH_UPGRADE_UNAVAILABLE' });
});

test('complete upgrade requires the same eligible facility and a known elapsed timer, and carries no costs', () => {
    const { raw, facility, input } = upgradeFixture();
    assert.throws(() => model.planAction('completeUpgrade', input, raw, NOW), { code: 'RANCH_UPGRADE_UNAVAILABLE' });
    for (const time of ['1700000000', String(NOW)]) {
        Object.assign(facility, { upgrade_state: 1, upgrade_end_time: time });
        assert.throws(() => model.planAction('completeUpgrade', input, raw, NOW - 1), { code: 'RANCH_UPGRADE_PENDING' });
        assert.throws(() => model.planAction('upgrade', input, raw, NOW), { code: 'RANCH_UPGRADE_UNAVAILABLE' });
        const plan = model.planAction('completeUpgrade', input, raw, NOW);
        assert.deepEqual(plan.payload, { inst_id: HUGE });
        assert.deepEqual(plan.costItems, []);
        assert.equal(plan.label, '完成升级：窝 Lv.1 → Lv.2');
        assert.equal(model.normalizeState(raw, NOW).facilities[0].upgrade.endTimeMs, NOW);
    }
    for (const [state, end] of [[2, '0'], [2, '-1'], [3, '1700000000']]) {
        Object.assign(facility, { upgrade_state: state, upgrade_end_time: end });
        assert.equal(model.normalizeState(raw, NOW).facilities[0].upgrade.canComplete, false);
    }
    Object.assign(facility, { upgrade_state: 0, upgrade_end_time: '0', facility_id: 6001008, level: 8 });
    assert.equal(model.normalizeState(raw, NOW).facilities[0].upgrade.status, 'not_available');
});

test('早期鸡窝升级任务仍能定位窝，其他类型的任务没有升级入口', () => {
    const raw = fixture();
    raw.tasks.task_info.growth_tasks.push({ id: '300018', task_type: 4, is_unlocked: true, total_progress: '2', progress: '1', rewards: [] });
    const tasks = model.normalizeState(raw, NOW).tasks;
    const task = tasks.find(row => row.id === '300018');
    assert.deepEqual([task.upgradeFacilityModuleType, task.upgradeFacilityLevel, task.canClaim], [6, 2, false]);
    assert.equal(tasks.filter(row => Object.hasOwn(row, 'upgradeFacilityModuleType')).length, 1);
});

test('buy cross-checks current shop, discounts, max count and exact BigInt affordability', () => {
    const raw = fixture();
    raw.shop.goods_list[0].price = '900719925474099';
    let plan = model.planAction('buy', { shopId: 5, goodsId: '10002', count: 9 }, raw, NOW);
    assert.equal(plan.costItems[0].count, '8106479329266891');
    assert.deepEqual(plan.payload, { goods_id: '10002', num: '9', price: '900719925474099', auto_add: false });
    assert.throws(() => model.planAction('buy', { shopId: 5, goodsId: '10002', count: 11 }, raw, NOW), /不足/);
    raw.shop.goods_list[0].discount_start_time = '1699999999';
    raw.shop.goods_list[0].discount_end_time = '1700000001';
    raw.shop.goods_list[0].discount_price = '0';
    plan = model.planAction('buy', { shopId: 5, goodsId: '10002', count: 1 }, raw, NOW);
    assert.equal(plan.payload.price, '0');
    assert.throws(() => model.planAction('buy', { shopId: 5, goodsId: '10002', count: 100 }, raw, NOW), /上限/);
    assert.throws(() => model.planAction('buy', { shopId: 5, goodsId: '10002', count: 1, autoPlace: true }, raw, NOW), /入包/);
    raw.shopId = '6';
    assert.throws(() => model.planAction('buy', { shopId: 6, goodsId: '10002', count: 1 }, raw, NOW), /未确认/);
    raw.shopId = '5'; raw.shop.goods_list[0].item_id = '7001';
    assert.throws(() => model.planAction('buy', { shopId: 5, goodsId: '10002', count: 1 }, raw, NOW), /未确认/);
});

test('giant cub mappings require a verified species, husbandry type and the exact locked or available item', () => {
    const raw = fixture();
    const supported = model.metadata.animals.filter(row => row.giant_cub_item_id);
    assert.equal(supported.length, 35);
    assert.equal(new Set(supported.map(row => row.giant_cub_item_id)).size, supported.length);
    for (const animal of supported) {
        const itemId = String(animal.giant_cub_item_id);
        raw.bag.physical_items = [{ id: itemId, count: '2' }];
        raw.cells.facilities[0].ranch.husbandry_type = animal.husbandry_type === '窝' ? 1 : 2;
        const input = { ranchId: HUGE, count: 1, itemId };
        const plan = model.planAction('place', input, raw, NOW);
        assert.deepEqual(plan.payload.items, [{ ranch_inst_id: HUGE, animal_id: String(animal.id), giant_cub_item_id: itemId }]);
        assert.equal(plan.costItems[0].id, itemId);
        assert.equal(plan.costItems[0].name, `巨大${animal.name}幼崽`);
        raw.bag.physical_items[0].is_locked = true;
        assert.throws(() => model.planAction('place', input, raw, NOW), /不足/);
    }
    raw.cells.facilities[0].ranch.husbandry_type = 1;
    raw.bag.physical_items = [{ id: '65001', count: '1' }];
    assert.throws(() => model.planAction('place', { ranchId: HUGE, count: 1, itemId: '65001' }, raw, NOW), /匹配/);
});

test('place verifies stock, kind and capacity; grass verifies exact machine stock and cap', () => {
    const raw = fixture();
    const plan = model.planAction('place', { ranchId: HUGE, itemId: '60001', count: 2 }, raw, NOW);
    assert.equal(plan.payload.items.length, 2);
    assert.deepEqual(plan.payload.items[0], { ranch_inst_id: HUGE, animal_id: '60001' });
    assert.equal(plan.costItems[0].count, '2');
    assert.throws(() => model.planAction('place', { ranchId: HUGE, itemId: '60001', count: 4 }, raw, NOW), /容量/);
    raw.cells.facilities[0].ranch.husbandry_type = 2;
    assert.throws(() => model.planAction('place', { ranchId: HUGE, itemId: '60001', count: 1 }, raw, NOW), /匹配/);
    raw.cells.facilities[0].ranch.husbandry_type = 1;
    raw.bag.physical_items[0].is_locked = true;
    assert.throws(() => model.planAction('place', { ranchId: HUGE, itemId: '60001', count: 1 }, raw, NOW), /不足/);
    assert.throws(() => model.planAction('place', { ranchId: HUGE, itemId: '999999', count: 1 }, raw, NOW), /匹配/);
    assert.deepEqual(model.planAction('addGrass', { facilityId: '22', count: 60 }, raw, NOW).payload, { instance_id: '22', add_count: 60, use_gold: false });
    assert.throws(() => model.planAction('addGrass', { facilityId: '22', count: 61 }, raw, NOW), /容量/);
    raw.bag.physical_items[1].is_locked = true;
    assert.throws(() => model.planAction('addGrass', { facilityId: '22', count: 1 }, raw, NOW), /不足/);
    assert.throws(() => model.planAction('addGrass', { facilityId: HUGE, count: 1 }, raw, NOW), /容量/);
});

test('produce/harvest use verified all/select semantics and reject stale/empty targets', () => {
    const raw = fixture();
    assert.deepEqual(model.planAction('produce', { all: true }, raw, NOW).payload, { targets: [] });
    assert.deepEqual(model.planAction('produce', { ranchId: HUGE, animalId: 7 }, raw, NOW).payload,
        { targets: [{ ranch_inst_id: HUGE, animal_inst_id: 7 }] });
    assert.deepEqual(model.planAction('harvest', { all: true }, raw, NOW).payload, { op: 1 });
    const plan = model.planAction('harvest', { ranchId: HUGE, animalId: 7 }, raw, NOW);
    assert.deepEqual(plan.payload, { op: 4, animals: [{ ranch_inst_id: HUGE, animal_inst_id: 7 }] });
    assert.deepEqual(model.planAction('harvest', { all: true }, raw, NOW).resultKeys, [`${HUGE}:1:7`, `${HUGE}:2:2`]);
    assert.throws(() => model.planAction('harvest', { targets: [] }, raw, NOW), /选择/);
    assert.throws(() => model.planAction('produce', { ranchId: HUGE, animalId: 8 }, raw, NOW), /变化/);
    raw.cells.facilities[0].ranch.animals[0].can_deliver = false;
    assert.throws(() => model.planAction('produce', { all: true }, raw, NOW), /没有/);
});

test('clean targets known own hazards; tasks batch only qualified ordinary rewards', () => {
    const raw = fixture();
    let plan = model.planAction('clean', {}, raw, NOW);
    assert.deepEqual(plan.payload, { ranch_inst_ids: [HUGE] });
    assert.deepEqual(plan.resultKeys, [`${HUGE}:3:9007199254740995`]);
    plan = model.planAction('claimTasks', { all: true }, raw, NOW);
    assert.deepEqual(plan.payload, { ids: [HUGE, '300009'], do_shared: false });
    assert.equal(plan.route, 'claimTasks');
    assert.equal(plan.expectedRewards[0].count, '2'); // share_multiple does not double ordinary rewards.
    assert.deepEqual(dto('BatchClaimTaskRewardRequest', plan.payload), plan.payload);
    assert.throws(() => model.planAction('claimTasks', { taskId: '9' }, raw, NOW), /未完成/);
    assert.throws(() => model.planAction('claimTasks', { all: true, double: true }, raw, NOW), /普通/);
    raw.tasks.task_info.growth_tasks[0].is_claimed = true;
    assert.throws(() => model.planAction('claimTasks', { taskId: HUGE }, raw, NOW), /未完成/);
    raw.cells.facilities[0].ranch.hazards = [];
    assert.throws(() => model.planAction('clean', {}, raw, NOW), /没有/);
    for (const unsupported of ['feed', 'useCan', 'claimIllustrated']) assert.throws(() => model.planAction(unsupported, {}, raw, NOW), /不支持/);
});

test('signed item-instance identifiers and unset timers do not become inventory quantities', () => {
    const raw = fixture();
    // Independent protobuf writer: Item field 6 is a signed identifier.
    const itemWire = protobuf.Writer.create().uint32(8).int64(60001).uint32(16).int64(5)
        .uint32(48).int64('-9223372036854775808').finish();
    raw.bag.physical_items[0] = codec.decode('Item', itemWire);
    raw.cells.facilities[0].upgrade_end_time = '-1';
    raw.cells.facilities[0].ranch.grass = { amount: '0', empty_at_ms: '-1' };
    raw.cells.facilities[0].ranch.animals[0].produce_ready_at_ms = '-1';
    raw.cells.facilities[1].feed_machine.remaining_secs = '-1';
    const state = model.normalizeState(raw, NOW);
    assert.equal(state.inventory[0].uid, '-9223372036854775808');
    assert.equal(state.inventory[0].count, '5');
    assert.equal(state.facilities[0].upgradeEndTime, null);
    assert.equal(state.facilities[0].ranch.grass.emptyAtMs, null);
    assert.equal(state.animals[0].produceReadyAtMs, null);
    assert.equal(state.facilities[1].feed.remainingSec, null);
    raw.bag.physical_items[0].count = '-1';
    assert.throws(() => model.normalizeState(raw, NOW), /物品数量必须是非负整数/);
    raw.bag.physical_items[0].count = '5';raw.cells.facilities[0].upgrade_end_time = '-2';
    assert.throws(() => model.normalizeState(raw, NOW), /设施升级时间必须是非负整数/);
});

test('shop zero timestamps are not quantities or active free discounts', () => {
    const raw = fixture();
    const goods = raw.shop.goods_list[0];
    goods.discount_start_time = '-62135596800'; goods.discount_end_time = '-62135596800'; goods.discount_price = '0';
    assert.equal(model.normalizeState(raw, NOW).shop.goods[0].price.count, '10');
    assert.equal(model.planAction('buy', { shopId: '5', goodsId: '10002', count: 2 }, raw, NOW).costItems[0].count, '20');
    goods.discount_start_time = String(Math.floor(NOW / 1000) - 10); goods.discount_end_time = String(Math.floor(NOW / 1000) + 10); goods.discount_price = '3';
    assert.equal(model.planAction('buy', { shopId: '5', goodsId: '10002', count: 2 }, raw, NOW).costItems[0].count, '6');
    goods.discount_price = '-1';assert.throws(() => model.normalizeState(raw, NOW), /物品数量必须是非负整数/);
    goods.discount_price = '3';goods.is_display_countdown = true;goods.end_time = '-62135596800';
    assert.equal(model.normalizeState(raw, NOW).shop.goods[0].available, false);
});

test('批量收获和生产按目标集合核对，栏舍或货架顺序变化不使确认失效', () => {
    const { planIdentity } = require('../src/services/ranch-operation-receipt');
    const raw = fixture();
    const coop = raw.cells.facilities[0].ranch;
    coop.animals.push({ ...coop.animals[0], animal_inst_id: 8, slot_index: 3 });
    coop.animal_count = 2;
    coop.shelves.push({ ...coop.shelves[0], slot_index: 3 });
    const all = action => planIdentity(model.planAction(action, { all: true }, raw, NOW));
    for (const action of ['harvest', 'produce']) {
        const token = all(action);
        coop.animals.reverse();
        coop.shelves.reverse();
        assert.equal(all(action), token);
        const key = action === 'harvest' ? 'can_harvest' : 'can_deliver';
        coop.animals[0][key] = false;
        assert.notEqual(all(action), token);
        coop.animals[0][key] = true;
    }
    const token = all('harvest');
    coop.shelves[0].slot_index = 4;
    assert.notEqual(all('harvest'), token);
});

test('闪耀成体的两种真实背包标记均保护装扮，手动选择与批量出售只允许普通产物', () => {
    const raw = fixture();
    const product = (uid, mark) => ({ id: '2060002', count: '1', uid, item_detail: { ranch_product: mark },
        show: { sells: [{ id: '1007', count: '2800' }] } });
    raw.bag = dto('GetBagReply', { global_scene_id: 2, physical_items: [product('101', { shine_item: '67002' }),
        product('102', { glow: { color: { id: 2, score: 70 } } }), product('103', { weight_x10: 70 })] });
    const state = model.normalizeState(raw, NOW);
    assert.deepEqual(state.inventory.map(x => x.canSell), [false, false, true]);
    assert.deepEqual(model.planAction('sell', { all: true }, raw, NOW).payload.items.map(i => i.uid), ['103']);
    assert.deepEqual(model.planAction('sell', { autoProducts: true }, raw, NOW).payload.items.map(i => i.uid), ['103']);
    const sell = uid => model.planAction('sell', { uid, itemId: '2060002', count: 1 }, raw, NOW);
    assert.equal(sell('103').payload.items[0].uid, '103');
    for (const uid of ['101', '102']) assert.throws(() => sell(uid), { code: 'RANCH_STATE_CHANGED' });
});

test('集市识别便便的公元元年空时间，锁定、过期、临期和其他负数分别扣除', () => {
    const make = (count, expire_time, locked = false) => ({ id: '7002', count, expire_time, is_locked: locked });
    const sec = Math.floor(NOW / 1000);
    const raw = fixture();
    const emptyTime = String(Date.parse('0001-01-01T00:00:00Z') / 1000);
    raw.bag.physical_items = [make(310, emptyTime), make(11, emptyTime, true), make(50, sec - 10), make(30, sec + 2),
        make(3, sec + 120), make(1, 0), make(4, -2), make(7, -1), make(9, '-62135596801')];
    raw.bag.virtual_items = [{ ...make(17, emptyTime), id: '1008' }, { ...make(19, emptyTime), id: '1007' }];
    assert.deepEqual(model.balance(raw.bag, '7002', NOW), { resourceKey: 'item:7002', state: 'known',
        total: '425', available: '314', locked: '11', expired: '100', untimed: '310' });
    for (const id of ['1007', '1008']) assert.equal(model.balance(raw.bag, id, NOW).available, '0');
    assert.equal(model.balance(raw.bag, '7002').available, '414');
    raw.bag.physical_items.push(make(1, 'invalid'));
    assert.throws(() => model.balance(raw.bag, '7002', NOW));
});

test('筛选集市商品按各自币种核算，松果用尽后继续兑换便便货架的两种限购化肥', () => {
    const { inspect } = require('../src/services/ranch-market');
    const policy = { marketAllGoods: false, marketItemIds: ['80011', '80012', '1007'], marketDiscount: 100,
        marketPerItem: 5, marketDungLimit: 1000, marketTicketLimit: 0, marketPineLimit: 400 };
    const bag = { global_scene_id: 2, physical_items: [{ id: '7002', count: 75, expire_time: '-62135596800' }],
        virtual_items: [{ id: '1008', count: 9500 }] };
    const currencies = ['7002', '1008'].map(id => ({ id, ...model.balance(bag, id, NOW) }));
    const cards = [['1008', '80011', '750', '4'], ['7002', '80011', '3', '2'], ['1008', '80012', '2850', '2'],
        ['7002', '80012', '12', '1'], ['1008', '80013', '5400', '2'], ['1008', '1007', '80', '0']];
    const goods = cards.map(([currency, reward, price, remaining], i) => ({
        available: remaining !== '0', terms: { id: String(i + 1), currency, reward, pack: '1', base: price, price, remaining },
    }));
    const state = { market: { status: 'open', goods }, currencies };
    const usage = { 'exchange:1008': '400', 'exchange:7002': '0' };
    for (const [id, expected] of [['2', 2], ['4', 1]]) {
        const order = inspect(policy, state, usage).selected.input;
        assert.equal(order.terms.currency, '7002');
        assert.deepEqual([order.goodsId, order.count], [id, expected]);
        usage['exchange:7002'] = String(Number(usage['exchange:7002']) + Number(order.terms.price) * expected);
        for (const card of goods) if (card.terms.reward === order.terms.reward) card.rewardHeld = true;
    }
    assert.equal(inspect(policy, state, usage).selected, undefined);
    assert.deepEqual(usage, { 'exchange:1008': '400', 'exchange:7002': '18' });
});

test('牧场新动物连通幼崽商店、普通与巨大产物、对应窝棚和实际解锁状态', () => {
    const rows = [
        [10030, 60017, '小熊猫', '小熊猫崽', '窝', 69], [10031, 60018, '穿山甲', '穿山甲崽', '窝', 72],
        [10032, 70013, '袋鼠', '小袋鼠', '棚', 75], [10033, 70014, '猴子', '小猴崽', '棚', 77],
        [10034, 60019, '雉鸡', '雉鸡蛋', '窝', 79], [10035, 60020, '安哥拉兔', '兔毛', '窝', 82],
        [10036, 70015, '长颈鹿', '长颈鹿崽', '棚', 85], [10037, 70016, '羚羊', '羚羊崽', '棚', 87],
    ];
    const config = require('../src/config/gameConfig');
    for (const [id, animalId, name, produce, room, level] of rows) {
        const raw = fixture();
        raw.shop = dto('ShopInfoReply', { goods_list: [{ id, item_id: animalId, item_count: 1, price: 1777, conds: [{ type: 3, param: level }] }] });
        const [card] = model.normalizeState(raw, NOW).shop.goods;
        assert.deepEqual([card.reward.name, card.requiredLevel, card.available, card.price.id, card.price.count],
            [name, String(level), false, '1007', '1777']);
        const a = card.animal;
        assert.deepEqual([card.produce.name, card.produce.count, card.product.name, card.product.count], [produce, '30', name, '1']);
        assert.equal(a.husbandry_type, room);
        assert.equal(a.max_produce_count, 2);
        assert.equal(a.giant_cub_item_id, animalId + 5000);
        assert.equal(a.byproduct_item.count, 30);
        for (const [item, label] of [[animalId, name], [a.giant_cub_item_id, '巨大' + name + '幼崽'],
            [a.product_item.id, name], [a.byproduct_item.id, produce],
            [a.product_item.id + 5000, '巨大' + name], [a.byproduct_item.id + 5000, '巨大' + produce]]) {
            assert.equal(config.getItemById(item)?.name, label);
            assert.equal(config.getItemById(item)?.catalogOnly, true);
        }
        const input = { shopId: 5, goodsId: String(id), count: 1 };
        assert.throws(() => model.planAction('buy', input, raw, NOW));
        raw.shop.goods_list[0].unlocked = true;
        assert.deepEqual(model.planAction('buy', input, raw, NOW).payload.goods_id, String(id));
        raw.shop.goods_list[0].item_id = String(animalId + 5000);
        assert.throws(() => model.planAction('buy', input, raw, NOW));
    }
});

test('经验表以外由本人的整组解锁条件给出等级下界，无货不等于未解锁', () => {
    const raw = fixture();
    const offers = model.metadata.goods.filter(x => x.shop_id === 5);
    const last = model.metadata.levels.at(-1);
    const exp = { id: '1102', count: String(last.exp + 1) };
    raw.bag.virtual_items.push(exp);
    const show = at => dto('ShopInfoReply', { goods_list: offers.map(x => ({ id: x.id, item_id: x.item_id,
        unlocked: x.ranch_level <= at, price: 30000, item_count: 1, limit_count: 3, bought_num: 3,
        conds: [{ type: 3, param: x.ranch_level }] })).reverse() });
    assert.equal(offers.length, 36);
    for (const [at, level, mark, next] of [[65, 65, '', '羊驼'], [67, 67, '羊驼', '小熊猫'],
        [72, 72, '穿山甲', '袋鼠'], [77, 77, '猴子', '雉鸡'], [84, 82, '安哥拉兔', '长颈鹿'],
        [85, 85, '长颈鹿', '羚羊'], [87, 87, '羚羊', undefined], [95, 87, '羚羊', undefined]]) {
        raw.shop = show(at);
        const state = model.normalizeState(raw, NOW);
        assert.equal(state.level, level);
        assert.equal(state.levelState, 'minimum');
        assert.equal(state.levelCub || '', mark);
        assert.equal(state.currentExp, null);
        assert.equal(state.neededExp, null);
        assert.equal(state.shop.unlocks.next?.name, next);
        assert.equal(state.shop.unlocks.total, 36);
        assert(state.shop.goods.every(x => !x.available));
    }
    for (const mutate of [list => list.pop(), list => list.push(list[0]),
        list => { list[0].item_id = '1'; }, list => { list[1].conds[0].param = '99'; },
        list => { list[1].conds = []; }, list => { list[0].conds.push(list[0].conds[0]); },
        list => { list[3].unlocked = false; }]) {
        raw.shop = show(87);
        mutate(raw.shop.goods_list);
        const state = model.normalizeState(raw, NOW);
        assert.equal(state.shop.unlocks, undefined);
        assert.equal(state.level, last.level);
        assert.equal(state.levelCub, undefined);
    }
    raw.shop = show(87);
    raw.shopId = '6';
    assert.equal(model.normalizeState(raw, NOW).level, last.level);
    raw.shopId = '5';
    exp.count = String(last.exp);
    assert.equal(model.normalizeState(raw, NOW).level, last.level);
    exp.count = String(last.exp - 1);
    const lower = model.normalizeState(raw, NOW);
    assert.equal(lower.level, last.level - 1);
    assert.equal(lower.levelState, 'known');
    assert.equal(BigInt(lower.neededExp) - BigInt(lower.currentExp), 1n);
});

test('窝、棚、牧草机的 2 至 10 级任务分别指向对应建筑，不改变牧场主等级', () => {
    const raw = fixture();
    raw.bag.virtual_items.push({ id: '1102', count: '9000000' });
    const rows = raw.tasks.task_info.growth_tasks = [];
    for (const [name, moduleType, ids] of [
        ['窝', 6, [300018, 300035, 300052, 300071, 300090, 300102, 300116, 300131, 300144]],
        ['棚', 7, [300055, 300062, 300069, 300081, 300096, 300109, 300126, 300139, 300152]],
        ['牧草机', 8, [300023, 300039, 300057, 300076, 300093, 300106, 300121, 300136, 300149]],
    ]) {
        ids.forEach((id, i) => {
            rows[0] = { id: String(id), group: '2001', task_type: 4, desc: name + (i % 2 ? '升级至' : '升至') + (i + 2) + '级',
                total_progress: String(i + 2), progress: String(i + 1), is_unlocked: true };
            const state = model.normalizeState(raw, NOW);
            const task = state.tasks.find(t => t.id === String(id));
            assert.equal(state.level, 65);
            assert.equal(state.levelCap, 90);
            assert.deepEqual([task.upgradeFacilityModuleType, task.upgradeFacilityLevel, task.ranchLevelTarget], [moduleType, i + 2, undefined]);
        });
    }
    const valid = rows[0];
    for (const patch of [{ desc: '棚升至10级' }, { task_type: 5 }, { group: '2002' }, { total_progress: '11' }, { id: '300150' }]) {
        rows[0] = { ...valid, ...patch };
        assert(!model.taskList(raw.tasks).some(x => x.upgradeFacilityModuleType || x.ranchLevelTarget));
    }
});

test('成长任务只按已解锁的有效进度抬高下界，90 级单独显示满级', () => {
    const raw = fixture();
    const exp = { id: '1102', count: '9000000' };
    raw.bag.virtual_items.push(exp);
    const levelTask = (id, goal) => ({ id: String(id), group: '2001', task_type: 4, desc: '等级提升至' + goal + '级',
        total_progress: String(goal), progress: String(goal - 1), is_unlocked: true });
    const show = (...tasks) => {
        raw.tasks.task_info.growth_tasks = tasks;
        return model.normalizeState(raw, NOW);
    };
    const ids = [300129, 300132, 300134, 300137, 300140, 300142, 300145, 300147, 300150, 300153, 300155, 300157, 300159];
    ids.forEach((id, i) => {
        const target = 66 + 2 * i;
        const task = levelTask(id, target);
        const before = show(task);
        assert.equal(before.level, target - 1);
        assert.equal(before.levelState, 'minimum');
        const done = show({ ...task, progress: String(target) });
        assert.equal(done.level, target);
        assert.equal(done.levelFromTask, true);
        assert.equal(done.levelState, target === 90 ? 'max' : 'minimum');
        assert.equal(done.currentExp, null);
        assert.equal(done.neededExp, null);
    });
    const row = levelTask(300159, 90);
    for (const patch of [{ is_claimed: true }, { is_unlocked: false }, { progress: '91' }, { task_type: 5 },
        { group: '3001' }, { total_progress: '89' }, { desc: '牧草机升至10级' }, { id: '300160' }])
        assert.equal(show({ ...row, ...patch }).level, 65);
    assert.equal(show(row, levelTask(300157, 88)).level, 65);
    delete raw.shop;
    raw.cubUnlocks = { last: { level: 82, name: '安哥拉兔' }, next: { level: 85 } };
    assert.equal(show(row).level, 82);
    assert.equal(show(levelTask(300153, 84)).level, 83);
    assert.equal(show(levelTask(300150, 82)).level, 82);
    exp.count = '5222000';
    assert.equal(show(row).level, 65);
    exp.count = '461545';
    assert.equal(show(row).level, 32);
});

test('有闪耀来源的货架副产物按当前报价出售，未把同源装扮和可放养幼崽算进去', () => {
    const raw = fixture();
    const expected = ['闪耀鸭', '闪耀鹅', '闪耀兔子', '闪耀火鸡'];
    const rows = expected.map((_, i) => {
        const id = String(1060002 + i);
        return { id, uid: String(201 + i), count: '3', item_detail: { ranch_product: {
            src_item_id: id, src_animal_id: String(60002 + i), shine_item: String(67002 + i), shine_weight: 20 + i,
        } }, show: { sells: [{ id: '1007', count: String(5 + i) }] } };
    });
    raw.bag = dto('GetBagReply', { global_scene_id: 2, physical_items: [
        ...rows, { ...rows[0], uid: '211', id: '2060002' }, { ...rows[2], uid: '212', id: '67004' },
        { ...rows[1], uid: '213', id: '60003' }, { ...rows[3], uid: '214', id: '65005' },
    ] });
    const items = model.normalizeState(raw, NOW).inventory;
    assert.deepEqual(items.filter(x => x.canSell).map(x => x.shineSource), expected);
    for (const input of [{ all: true }, { autoProducts: true }]) {
        const plan = model.planAction('sell', input, raw, NOW);
        assert.deepEqual(plan.costItems.map(x => x.shineSource), expected);
        assert.deepEqual(plan.expectedRewards.map(x => x.count), ['15', '18', '21', '24']);
        assert.deepEqual(plan.payload.items, rows.map(({ id, uid, count }) => ({ id, uid, count })));
    }
    const one = model.planAction('sell', { itemId: '1060004', uid: '203', count: 1 }, raw, NOW);
    assert.equal(one.costItems[0].shineSource, expected[2]);
    assert.equal(one.expectedRewards[0].count, '7');
});

test('闪耀副产物的来源冲突、装扮、锁定和条件价格不会绕过出售校验', () => {
    const raw = fixture();
    const product = { src_item_id: '1060004', src_animal_id: '60004', shine_item: '67004', shine_weight: 12 };
    const row = { id: '1060004', uid: '301', count: '3', item_detail: { ranch_product: product },
        show: { sells: [{ id: '1007', count: '7' }] } };
    const bad = [
        { is_locked: true }, { locked: true }, { show: {} }, { show: { sells: [{ id: '1007', count: '0' }] } },
        { show: { ...row.show, cond_sells: row.show.sells } }, { show: { ...row.show, sell_cond: [{}] } },
        { id: '2060004' }, { id: '1060003' }, { id: '67004' },
        { detail: { ranch_product: { ...product, shine_item: '67005' } } },
        ...[{ shine_item: '0' }, { shine_item: '67003' }, { src_animal_id: '60005' },
            { src_item_id: '2060004' }, { src_item_id: '0' }, { src_animal_id: '0' },
            { glow: { active: 2 } }, { glow: {} }, { shine_weight: -1 }, { shine_weight: 'bad' }]
            .map(change => ({ item_detail: { ranch_product: { ...product, ...change } } })),
    ];
    for (const change of bad) {
        raw.bag = { global_scene_id: 2, physical_items: [{ ...row, ...change }], virtual_items: [] };
        assert.equal(model.normalizeState(raw, NOW).inventory[0].canSell, false);
        for (const input of [{ autoProducts: true }, { all: true }]) {
            assert.throws(() => model.planAction('sell', input, raw, NOW), { code: 'RANCH_NO_ELIGIBLE_TARGET' });
        }
        assert.throws(() => model.planAction('sell', { uid: '301', itemId: change.id || row.id, count: 1 }, raw, NOW),
            { code: 'RANCH_STATE_CHANGED' });
    }
    raw.bag = { global_scene_id: 2, physical_items: [{ ...row, item_detail: undefined, detail: row.item_detail }],
        virtual_items: [{ ...row, uid: '303' }] };
    assert.deepEqual(model.normalizeState(raw, NOW).inventory.map(x => x.canSell), [true, false]);
});
